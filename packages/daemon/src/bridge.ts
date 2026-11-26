/**
 * Delivers agent-bridge mail between CCHub sessions. The MCP server only reaches Claude when
 * Claude calls read_inbox, so we tail each project's mailbox and type a short nudge into the
 * recipient's tmux (Claude Code queues typed input while it works). Nothing is ever typed while
 * a dialog is open; the nudge waits until the session leaves `waiting`.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { bridgeName, isBroadcast, mailboxFile, mailboxSize, readMailbox, readPeers, sessionIdOfPeer, sessionRoot, type BridgeMessage, type Session } from '@cchub/core';

/** A message between sessions, for Telegram: ids are CCHub session ids on this machine. */
export interface PeerMessage { from: string; to: string; body: string; project: string; fromId?: string; toIds: string[] }

export interface PeerInfo { name: string; id?: string; project: string; title?: string; status?: Session['status']; label?: string; alive: boolean; muted?: boolean }

export interface BridgeDeps {
  list(): Session[];
  /** Types text + Enter into the session's tmux window. */
  send(s: Session, text: string): Promise<unknown>;
  log?: (...a: unknown[]) => void;
}

export interface BridgeOptions {
  /** Messages for one recipient arriving within this window become one nudge. */
  batchMs: number;
  /** Fallback for missed fs.watch events, and the retry rate for held nudges. */
  pollMs: number;
  /** At most `rateMax` nudges per sender -> recipient pair per `rateWindowMs`: a ping-pong loop ends here. */
  rateMax: number;
  rateWindowMs: number;
}
const DEFAULTS: BridgeOptions = { batchMs: 3000, pollMs: 2000, rateMax: 6, rateWindowMs: 10 * 60_000 };

interface Root { dir: string; file: string; offset: number; watcher?: fs.FSWatcher }
interface Queued { from: string; to: string; body: string }

const oneLine = (s: string, n: number) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

/**
 * Text typed into the recipient. Mail addressed to plain "claude" (from opencode) is not in a
 * `claude-<id>` inbox, so its text travels inside the nudge instead of "call read_inbox".
 */
export function nudgeText(msgs: Queued[]): string {
  const direct = msgs.filter((m) => m.to !== 'claude');
  const legacy = msgs.filter((m) => m.to === 'claude');
  const parts: string[] = [];
  if (direct.length) parts.push(`${direct.length} new message(s) from ${[...new Set(direct.map((m) => m.from))].join(', ')} — call read_inbox`);
  for (const m of legacy.slice(0, 3)) parts.push(`message from ${m.from} (sent to "claude", not in your inbox): ${oneLine(m.body, 300)}`);
  if (legacy.length > 3) parts.push(`(+${legacy.length - 3} more from the same peer)`);
  return `[agent-bridge] ${parts.join(' | ')}`;
}

/** Mirror line for Telegram. */
export const peerLine = (m: Pick<PeerMessage, 'from' | 'to' | 'body'>) => `↔️ ${m.from} → ${m.to}: ${oneLine(m.body, 300)}`;

export class BridgeWatcher extends EventEmitter<{ 'peer-message': [PeerMessage] }> {
  private roots = new Map<string, Root>();
  private queue = new Map<string, Queued[]>();
  private timers = new Map<string, NodeJS.Timeout>();
  /** Recipients whose nudge is due but whose session shows a dialog. */
  private held = new Set<string>();
  private sent = new Map<string, number[]>();
  private muted = new Map<string, number>();
  private poller?: NodeJS.Timeout;
  private started = false;
  readonly opts: BridgeOptions;

  constructor(private deps: BridgeDeps, opts: Partial<BridgeOptions> = {}) {
    super();
    this.opts = { ...DEFAULTS, ...opts };
  }

  private log(...a: unknown[]) { (this.deps.log ?? console.log)(new Date().toISOString(), 'bridge:', ...a); }
  private live() { return this.deps.list().filter((s) => s.status !== 'exited'); }

  start(): void { this.started = true; this.sync(); }

  stop(): void {
    this.started = false;
    for (const r of this.roots.values()) r.watcher?.close();
    this.roots.clear();
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.queue.clear();
    this.held.clear();
    clearInterval(this.poller);
    this.poller = undefined;
  }

  /** Call when sessions appear, change status or end: (un)watches mailboxes, retries held nudges. */
  sync(): void {
    if (!this.started) return;
    const want = new Set(this.live().map((s) => sessionRoot(s)));
    for (const [dir, r] of this.roots) if (!want.has(dir)) { r.watcher?.close(); this.roots.delete(dir); }
    for (const dir of want) {
      if (this.roots.has(dir)) continue;
      const file = mailboxFile(dir);
      this.roots.set(dir, { dir, file, offset: mailboxSize(file) }); // tail from the end: old mail is not re-sent
      this.watch(this.roots.get(dir)!);
    }
    if (this.roots.size && !this.poller) { this.poller = setInterval(() => this.poll(), this.opts.pollMs); this.poller.unref(); }
    if (!this.roots.size && this.poller) { clearInterval(this.poller); this.poller = undefined; }
    for (const id of [...this.held]) this.flush(id);
  }

  private watch(r: Root): void {
    if (r.watcher || !fs.existsSync(r.file)) return; // the MCP server creates it on first start; poll() retries
    try {
      r.watcher = fs.watch(r.file, () => this.drain(r));
      r.watcher.on('error', () => { r.watcher?.close(); r.watcher = undefined; });
    } catch { /* polling covers it */ }
  }

  private poll(): void {
    for (const r of this.roots.values()) { this.watch(r); this.drain(r); }
    for (const id of [...this.held]) this.flush(id);
  }

  private drain(r: Root): void {
    const got = readMailbox(r.file, r.offset);
    r.offset = got.offset;
    for (const m of got.msgs) this.route(r.dir, m);
  }

  private route(dir: string, m: BridgeMessage): void {
    const all = this.deps.list();
    const here = all.filter((s) => sessionRoot(s) === dir);
    const live = here.filter((s) => s.status !== 'exited');
    const from = m.from.toLowerCase();
    const to = String(m.to).toLowerCase();
    const sender = here.find((s) => bridgeName(s.id) === from);
    let rcpt: Session[] = [];
    if (isBroadcast(to)) rcpt = live.filter((s) => s.id !== sender?.id);
    else if (to === 'claude') rcpt = live.slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(0, 1); // opencode -> oldest session
    else { const id = sessionIdOfPeer(to); rcpt = live.filter((s) => s.id.toLowerCase() === id); }
    if (!sender && !rcpt.length) return; // not ours (opencode <-> opencode)
    this.emit('peer-message', { from: m.from, to: m.to, body: String(m.body).slice(0, 300), project: (sender ?? rcpt[0]).project, fromId: sender?.id, toIds: rcpt.map((s) => s.id) });
    for (const s of rcpt) this.enqueue(s, { from: m.from, to, body: m.body });
  }

  private enqueue(s: Session, q: Queued): void {
    const list = this.queue.get(s.id) ?? [];
    list.push(q);
    this.queue.set(s.id, list);
    if (!this.timers.has(s.id) && !this.held.has(s.id)) this.timers.set(s.id, setTimeout(() => this.flush(s.id), this.opts.batchMs));
  }

  private flush(id: string): void {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    const msgs = this.queue.get(id);
    const s = this.live().find((x) => x.id === id);
    if (!msgs?.length || !s) { this.queue.delete(id); this.held.delete(id); return; }
    if (this.isMuted(id)) { this.log(`muted ${id}: dropped nudge for ${msgs.length} message(s)`); this.queue.delete(id); this.held.delete(id); return; }
    // `waiting` = a dialog is open; `starting` = maybe the trust dialog. Working/idle are fine.
    if (s.status === 'waiting' || s.status === 'starting') { this.held.add(id); return; }
    this.held.delete(id);
    this.queue.delete(id);
    const now = Date.now();
    const ok: Queued[] = [];
    for (const from of new Set(msgs.map((m) => m.from))) {
      const key = `${from}>${id}`;
      const stamps = (this.sent.get(key) ?? []).filter((t) => now - t < this.opts.rateWindowMs);
      if (stamps.length >= this.opts.rateMax) { this.log(`rate limit ${key}: ${stamps.length} nudges in ${this.opts.rateWindowMs / 60000} min, dropped`); this.sent.set(key, stamps); continue; }
      this.sent.set(key, [...stamps, now]);
      ok.push(...msgs.filter((m) => m.from === from));
    }
    if (!ok.length) return;
    this.deps.send(s, nudgeText(ok)).catch((e) => this.log(`nudge to ${id} failed: ${e.message}`));
  }

  private isMuted(id: string): boolean {
    const until = this.muted.get(id);
    if (until && until > Date.now()) return true;
    this.muted.delete(id);
    return false;
  }

  /** No nudges to the session for `minutes` (0 = unmute). Mail stays in its inbox. */
  mute(id: string, minutes: number): { id: string; until?: string } {
    if (!(minutes > 0)) { this.muted.delete(id); return { id }; }
    const until = Date.now() + minutes * 60_000;
    this.muted.set(id, until);
    return { id, until: new Date(until).toISOString() };
  }

  /** Live sessions (optionally of one project) with their agent-bridge identity, plus other live peers such as opencode. */
  peers(project?: string): PeerInfo[] {
    const live = this.live().filter((s) => !project || s.project === project);
    const out: PeerInfo[] = [];
    const seen = new Set<string>();
    for (const s of live) {
      const dir = sessionRoot(s);
      const name = bridgeName(s.id);
      const p = readPeers(dir).find((x) => x.name === name);
      out.push({ name, id: s.id, project: s.project, title: s.title, status: s.status, label: p?.label || undefined, alive: !!p?.alive, muted: this.isMuted(s.id) });
      if (!seen.has(dir)) {
        seen.add(dir);
        for (const o of readPeers(dir)) if (o.alive && !live.some((l) => bridgeName(l.id) === o.name)) out.push({ name: o.name, project: s.project, label: o.label || undefined, alive: true });
      }
    }
    return out;
  }
}
