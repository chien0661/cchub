/**
 * Delivers agent-bridge mail between CCHub sessions. The MCP server only reaches Claude when
 * Claude calls read_inbox, so we tail each project's mailbox and type a short nudge into the
 * recipient's tmux (Claude Code queues typed input while it works). Nothing is ever typed while
 * a dialog is open; the nudge waits until the session leaves `waiting`.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { bridgeName, isBroadcast, mailboxFile, mailboxSize, pruneInbox, readClaims, readMailbox, readRawClaims, readPeers, sessionIdOfPeer, sessionRoot, unreadCount, type BridgeClaim, type BridgeMessage, type Session } from '@cchub/core';

/** A message between sessions, for Telegram: ids are CCHub session ids on this machine. */
export interface PeerMessage { from: string; to: string; body: string; project: string; fromId?: string; toIds: string[]; /** Set for a loop-guard notice: shown as is, in the topics of `fromId` and `toIds`. */ notice?: string }

/** A mailbox line addressed to a peer that is not on this machine (or a broadcast): the hub forwards it to the machines that run the project. */
export interface RelayEvent { project: string; msg: BridgeMessage; /** Mailbox root the line was read from (where its attachments are). */ dir: string }

/** Claims were taken or released in a project: one line for the topics of `ids` (sessions on this machine). */
export interface ClaimEvent { project: string; ids: string[]; line: string }

/** An active claim for /board and `cchub board`; the owner is mapped to a session when it is one of ours. */
export interface ClaimInfo { path: string; owner: string; ownerId?: string; ownerTitle?: string; task?: string; expires: string; project: string }
export interface BoardInfo { peers: PeerInfo[]; claims: ClaimInfo[] }

export interface PeerInfo { name: string; id?: string; project: string; title?: string; status?: Session['status']; label?: string; alive: boolean; muted?: boolean }

export interface BridgeDeps {
  list(): Session[];
  /** Types text + Enter into the session's tmux window. */
  send(s: Session, text: string): Promise<unknown>;
  /** True while a Claude Code dialog is on screen (some send no notification, so status can still say idle). */
  dialogOpen?(s: Session): boolean;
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
  /** Hard cap per pair of peers, both directions together; at the cap the pair is paused until a human unmutes. */
  pairMax: number;
  pairWindowMs: number;
}
const DEFAULTS: BridgeOptions = { batchMs: 3000, pollMs: 2000, rateMax: 6, rateWindowMs: 10 * 60_000, pairMax: 20, pairWindowMs: 60 * 60_000 };

interface Root { dir: string; file: string; offset: number; watcher?: fs.FSWatcher; /** Last seen claims by owner|path, to report changes. */ claims: Map<string, BridgeClaim> }
const claimKey = (c: BridgeClaim) => `${c.owner}|${c.path}`;
interface Queued { from: string; to: string; body: string }

/**
 * Everything typed into a session passes through here. C0/C1 controls (ESC, DEL, \x9b, ...) are removed:
 * tmux pastes the text raw, so an embedded \e[201~ would end the bracketed paste and the rest would
 * arrive as keystrokes (Ctrl-C, Shift+Tab...).
 */
// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
export const oneLine = (s: string, n: number) => { const t = String(s).replace(CTRL, ' ').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
/** Peer names are [a-z0-9_-]; anything else (hand-written mailbox lines) is not echoed. */
export const safeName = (s: string) => (/^([a-z0-9_-]{1,64}|\*)$/i.test(String(s)) ? String(s) : 'unknown-peer');

/**
 * Text typed into the recipient. Mail addressed to plain "claude" (from opencode) is not in a
 * `claude-<id>` inbox, so its text travels inside the nudge instead of "call read_inbox".
 */
export function nudgeText(msgs: Queued[]): string {
  const direct = msgs.filter((m) => m.to !== 'claude');
  const legacy = msgs.filter((m) => m.to === 'claude');
  const parts: string[] = [];
  if (direct.length) parts.push(`${direct.length} new message(s) from ${[...new Set(direct.map((m) => safeName(m.from)))].join(', ')} — call read_inbox`);
  for (const m of legacy.slice(0, 3)) parts.push(`message from ${safeName(m.from)} (sent to "claude", not in your inbox): ${oneLine(m.body, 300)}`);
  if (legacy.length > 3) parts.push(`(+${legacy.length - 3} more from the same peer)`);
  return `[agent-bridge] ${parts.join(' | ')}`;
}

/** Mirror line for Telegram. */
export const peerLine = (m: Pick<PeerMessage, 'from' | 'to' | 'body'>) => `↔️ ${safeName(m.from)} → ${safeName(m.to)}: ${oneLine(m.body, 300)}`;

export class BridgeWatcher extends EventEmitter<{ 'peer-message': [PeerMessage]; 'claim-event': [ClaimEvent]; relay: [RelayEvent] }> {
  private roots = new Map<string, Root>();
  private queue = new Map<string, Queued[]>();
  private timers = new Map<string, NodeJS.Timeout>();
  /** Recipients whose nudge is due but whose session shows a dialog. */
  private held = new Set<string>();
  private sent = new Map<string, number[]>();
  private muted = new Map<string, number>();
  private pairSent = new Map<string, number[]>();
  /** Paused pairs ("a|b" sorted peer names): the loop guard tripped. */
  private paused = new Set<string>();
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
      this.roots.set(dir, { dir, file, offset: mailboxSize(file), claims: new Map(readClaims(dir).map((c) => [claimKey(c), c])) }); // tail from the end: old mail is not re-sent
      this.watch(this.roots.get(dir)!);
    }
    if (this.roots.size && !this.poller) { this.poller = setInterval(() => this.poll(), this.opts.pollMs); this.poller.unref(); }
    if (!this.roots.size && this.poller) { clearInterval(this.poller); this.poller = undefined; }
    const liveIds = new Set(this.live().map((s) => s.id));
    for (const k of this.sent.keys()) if (!liveIds.has(k.slice(k.indexOf('>') + 1))) this.sent.delete(k);
    for (const id of this.muted.keys()) if (!liveIds.has(id)) this.muted.delete(id);
    for (const id of [...this.held]) this.flush(id);
  }

  private watch(r: Root): void {
    if (r.watcher || !fs.existsSync(r.file)) return; // the MCP server creates it on first start; poll() retries
    try { const n = pruneInbox(r.dir); if (n) this.log(`pruned ${n} old inbox folder(s) in ${r.dir}`); } catch { /* best effort */ }
    try {
      r.watcher = fs.watch(r.file, () => this.drain(r));
      r.watcher.on('error', () => { r.watcher?.close(); r.watcher = undefined; });
    } catch { /* polling covers it */ }
  }

  private poll(): void {
    for (const r of this.roots.values()) { this.watch(r); this.drain(r); this.diffClaims(r); }
    for (const id of [...this.held]) this.flush(id);
  }

  private drain(r: Root): void {
    const got = readMailbox(r.file, r.offset);
    r.offset = got.offset;
    for (const m of got.msgs) this.route(r.dir, m);
  }

  /** Claims taken or released since the last poll become one line per owner (and kind) for the project's topics. */
  private diffClaims(r: Root): void {
    const now = new Map(readClaims(r.dir).map((c) => [claimKey(c), c]));
    const added = [...now].filter(([k]) => !r.claims.has(k)).map(([, c]) => c);
    const gone = [...r.claims].filter(([k]) => !now.has(k)).map(([, c]) => c);
    r.claims = now;
    if (!added.length && !gone.length) return;
    const here = this.live().filter((s) => sessionRoot(s) === r.dir);
    if (!here.length) return;
    // still in locks.json but no longer valid: the TTL passed or the owner died (not a release)
    const raw = new Set(readRawClaims(r.dir).map(claimKey));
    const who = (owner: string) => oneLine(here.find((s) => bridgeName(s.id) === owner)?.title ?? safeName(owner), 60);
    const lines: string[] = [];
    const lapsed = gone.filter((c) => raw.has(claimKey(c)));
    const released = gone.filter((c) => !raw.has(claimKey(c)));
    for (const [icon, verb, list] of [['🔒', 'claimed', added], ['🔓', 'released', released], ['⌛', 'lost (expired or owner gone)', lapsed]] as const) {
      for (const owner of new Set(list.map((c) => c.owner))) {
        const mine = list.filter((c) => c.owner === owner);
        const shown = mine.slice(0, 4).map((c) => oneLine(c.path, 80)).join(', ');
        lines.push(`${icon} ${who(owner)} ${verb} ${shown}${mine.length > 4 ? ` +${mine.length - 4} more` : ''}`);
      }
    }
    this.emit('claim-event', { project: here[0].project, ids: here.map((s) => s.id), line: lines.join('\n') });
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
    else if (to === 'claude') rcpt = live.filter((x) => x.id !== sender?.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(0, 1); // opencode -> oldest session
    else { const id = sessionIdOfPeer(to); rcpt = live.filter((s) => s.id.toLowerCase() === id); }
    if (to === 'claude' && !rcpt.length) this.log(`dropped ${m.id}: ${m.from} -> claude, no other live session`);
    // fleet relay: a peer on another machine (claude-<id> that is not here) or everyone. Lines that came from
    // another machine (origin) are never forwarded again, so a relay cannot echo.
    const peerId = sessionIdOfPeer(to);
    if (!m.origin && (isBroadcast(to) || (peerId && !here.some((s) => s.id.toLowerCase() === peerId))) && (live[0] ?? here[0])) {
      this.emit('relay', { project: (live[0] ?? here[0]).project, msg: m, dir });
    }
    if (!sender && !rcpt.length) return; // not ours (opencode <-> opencode)
    // a relayed line was already mirrored by the fleet (origin side + the hub's note for remote recipients)
    const clip = Array.isArray(m.attach) && m.attach.length ? ` 📎 ${m.attach.slice(0, 3).map((a) => oneLine(String(a), 60)).join(', ')}${m.attach.length > 3 ? ` +${m.attach.length - 3}` : ''}` : '';
    if (!m.origin) this.emit('peer-message', { from: safeName(m.from), to: safeName(m.to), body: oneLine(m.body, 300 - clip.length) + clip, project: (sender ?? rcpt[0]).project, fromId: sender?.id, toIds: rcpt.map((s) => s.id) });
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
    if (s.status === 'waiting' || s.status === 'starting' || this.deps.dialogOpen?.(s)) { this.held.add(id); return; }
    this.held.delete(id);
    this.queue.delete(id);
    const now = Date.now();
    const ok: Queued[] = [];
    for (const from of new Set(msgs.map((m) => m.from))) {
      const pair = [from, bridgeName(id)].sort().join('|');
      if (this.paused.has(pair)) { this.log(`paused pair ${pair}: dropped nudge`); continue; }
      const pairStamps = (this.pairSent.get(pair) ?? []).filter((t) => now - t < this.opts.pairWindowMs);
      if (pairStamps.length >= this.opts.pairMax) { this.pause(pair, from, s); continue; }
      const key = `${from}>${id}`;
      const stamps = (this.sent.get(key) ?? []).filter((t) => now - t < this.opts.rateWindowMs);
      if (stamps.length >= this.opts.rateMax) { this.log(`rate limit ${key}: ${stamps.length} nudges in ${this.opts.rateWindowMs / 60000} min, dropped`); this.sent.set(key, stamps); continue; }
      this.sent.set(key, [...stamps, now]);
      this.pairSent.set(pair, [...pairStamps, now]);
      ok.push(...msgs.filter((m) => m.from === from));
    }
    // mail Claude already took (wait_for_message / read_inbox) needs no nudge: it would cost a turn for nothing
    const direct = ok.filter((m) => m.to !== 'claude');
    if (direct.length && unreadCount(sessionRoot(s), bridgeName(id)) === 0) ok.splice(0, ok.length, ...ok.filter((m) => m.to === 'claude'));
    if (!ok.length) { this.log(`no nudge for ${id}: already read`); return; }
    this.deps.send(s, nudgeText(ok)).catch((e) => this.log(`nudge to ${id} failed: ${e.message}`));
  }

  /** Loop guard tripped: stop nudging the pair and tell the project's topics once. */
  private pause(pair: string, from: string, to: Session): void {
    this.paused.add(pair);
    this.pairSent.delete(pair);
    this.log(`loop guard: ${pair} paused after ${this.opts.pairMax} nudges in ${this.opts.pairWindowMs / 60000} min`);
    const dir = sessionRoot(to);
    const peers = this.live().filter((x) => sessionRoot(x) === dir).map((x) => x.id);
    const fromId = sessionIdOfPeer(from);
    this.emit('peer-message', { from: safeName(from), to: bridgeName(to.id), body: '', project: to.project, fromId: peers.includes(fromId ?? '') ? fromId : undefined, toIds: peers.filter((i) => i !== fromId),
      notice: `⚠ Paused messages between ${safeName(from)} and ${bridgeName(to.id)} (loop guard) — /unmute ${to.id}` });
  }

  private isMuted(id: string): boolean {
    const until = this.muted.get(id);
    if (until && until > Date.now()) return true;
    this.muted.delete(id);
    return false;
  }

  /** No nudges to the session for `minutes` (0 = unmute, and resume pairs paused by the loop guard). Mail stays in its inbox. */
  mute(id: string, minutes: number): { id: string; until?: string } {
    if (!(minutes > 0)) {
      this.muted.delete(id);
      const me = bridgeName(id);
      for (const p of [...this.paused]) if (p.split('|').includes(me)) { this.paused.delete(p); this.pairSent.delete(p); }
      return { id };
    }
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
      out.push({ name, id: s.id, project: s.project, title: s.title, status: s.status, label: p?.label ? oneLine(p.label, 120) : undefined, alive: !!p?.alive, muted: this.isMuted(s.id) });
      if (!seen.has(dir)) {
        seen.add(dir);
        for (const o of readPeers(dir)) if (o.alive && !live.some((l) => bridgeName(l.id) === o.name)) out.push({ name: safeName(o.name), project: s.project, label: o.label ? oneLine(o.label, 120) : undefined, alive: true });
      }
    }
    return out;
  }

  /** Peers plus the active claims of a project (or of all projects), owners mapped to session titles. */
  board(project?: string): BoardInfo {
    const live = this.live().filter((s) => !project || s.project === project);
    const claims: ClaimInfo[] = [];
    for (const dir of new Set(live.map((s) => sessionRoot(s)))) {
      const here = live.filter((s) => sessionRoot(s) === dir);
      for (const c of readClaims(dir)) {
        const o = here.find((s) => bridgeName(s.id) === c.owner);
        claims.push({ path: oneLine(c.path, 200), owner: safeName(c.owner), ownerId: o?.id, ownerTitle: o?.title ? oneLine(o.title, 80) : undefined, task: c.task ? oneLine(c.task, 120) : undefined, expires: oneLine(c.expires, 40), project: here[0].project });
      }
    }
    return { peers: this.peers(project), claims };
  }
}

/**
 * Joins mirror lines per Telegram topic into at most one post per `gapMs`, so a chatty exchange
 * cannot use up the group's message budget that replies and permission prompts need.
 */
export class MirrorCoalescer {
  private topics = new Map<string, { last: number; lines: string[] }>();
  constructor(private gapMs = 30_000, private maxChars = 1000, private now: () => number = Date.now) {}

  /** Queue a line; returns the text to post now when the topic's gap has passed. */
  add(key: string, line: string): string | undefined {
    const t = this.topics.get(key) ?? { last: -Infinity, lines: [] };
    t.lines.push(line);
    this.topics.set(key, t);
    return this.now() - t.last >= this.gapMs ? this.take(key, t) : undefined;
  }

  /** Posts whose gap has passed since they were queued. */
  due(): [string, string][] {
    const out: [string, string][] = [];
    for (const [key, t] of this.topics) if (t.lines.length && this.now() - t.last >= this.gapMs) out.push([key, this.take(key, t)]);
    return out;
  }

  private take(key: string, t: { last: number; lines: string[] }): string {
    const text = t.lines.join('\n');
    t.lines = [];
    t.last = this.now();
    return text.length > this.maxChars ? text.slice(0, this.maxChars - 1) + '…' : text;
  }
}
