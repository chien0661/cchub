import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  Tmux, bridgeName, releaseClaims, sessionRoot, launchSession, loadSessions, saveSessions, removeWorktree, findProject, externalSessions, duplicateProcesses, gitCheckout, stopProcess, projectForDir, isDir, conversationCwd, ttyOf, appendMailbox, recentMailboxIds, normalizeMode, PERMISSION_MODES, readAttachments, writeAttachments, writeRemotePeers, type BridgeMessage, type RemotePeer,
  type HubConfig, type Session, type NewSessionOptions, type ExternalSession, MODEL_ALIASES, normalizeModel } from '@cchub/core';
import { reloadSession } from './reload.js';
import { questionContext } from './recap.js';
import { BridgeWatcher, type BoardInfo, type BridgeOptions, type ClaimEvent, type PeerInfo, type PeerMessage, type RelayEvent } from './bridge.js';
import { prepareFiles, type DeliveryResult, type OutMessage } from './outbox.js';

export interface PermissionRequest {
  sessionId: string;
  toolName: string;
  toolInput: any;
  /** Resolves the held hook request. */
  resolve: (d: PermissionDecision | undefined) => void;
}

/** updatedInput replaces the tool input, e.g. AskUserQuestion answered from Telegram ({ questions, answers }). */
/** Tools that ask the user something rather than for permission: never auto-answered. */
const USER_QUESTIONS = new Set(['AskUserQuestion', 'ExitPlanMode']);
/** In bypassPermissions every permission request is allowed without asking. */
export const autoAllowed = (mode: string | undefined, tool: string | undefined) =>
  mode === 'bypassPermissions' && !USER_QUESTIONS.has(String(tool));

export type PermissionDecision = { behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message?: string };

/**
 * Remote approver (Telegram). Returns undefined to let Claude show its normal terminal prompt.
 * Must settle within the configured timeout.
 */
/** `signal` aborts when Claude stops waiting (its hook call went away): close the request wherever it is shown. */
/** `context`: what Claude said before asking (questions only), so the user knows what it is about. */
export type PermissionHandler = (s: Session, toolName: string, toolInput: any, signal?: AbortSignal, context?: string) => Promise<PermissionDecision | undefined>;

/** Sends files/text from a session to the user (Telegram topic). */
export type DeliverHandler = (s: Session, msg: OutMessage) => Promise<DeliveryResult>;

/** Body of POST /api/sessions/:id/deliver (from ~/.cchub/bin/send-to-telegram or `cchub s file`). */
export interface DeliverRequest { files?: string[]; text?: string; caption?: string; document?: boolean; silent?: boolean; cwd?: string }

export interface AdoptOptions {
  /** Stop the terminal process if it is still running (otherwise 409). */
  kill?: boolean;
  /** Also take over while Claude is in the middle of a turn (that turn is lost). */
  force?: boolean;
  /** Folder to look in when no ref is given; also used to resume a conversation id that is no longer running. */
  cwd?: string;
  title?: string;
  /** Name shown for the session (tmux session, Telegram topic) instead of the folder's project. */
  project?: string;
  /** Wait (in the background) until that Claude has been idle for a few seconds, then take over. */
  whenIdle?: boolean;
}

export interface ManagerEvents {
  session: [Session];
  removed: [Session];
  /** Claude finished a turn; text is its last reply. */
  reply: [Session, string];
  notification: [Session, { type?: string; message: string }];
  /** A session wrote to another one (or to all) through agent-bridge. */
  'peer-message': [PeerMessage];
  /** Claims were taken or released (agent-bridge locks.json). */
  'claim-event': [ClaimEvent];
  /** A mailbox line for a peer on another machine: the hub forwards it. */
  relay: [RelayEvent];
  /** A second process runs the conversation of CCHub session `id` (once per session and pid). */
  duplicate: [DuplicateEvent];
}

export interface DuplicateEvent { id: string; project: string; pid: number; cwd: string; tty?: string }

/** A new session, plus a warning when another live session works on the same repo and branch without a worktree. */
export type CreatedSession = Session & { warning?: string };

/** What a mailbox line from another machine must look like before we write it into a local mailbox. */
const SAFE_NAME = /^([a-z0-9_-]{1,64}|\*)$/i;
export const MAX_RELAY_BODY = 64 * 1024;
const clip = (v: unknown, n = 200) => (typeof v === 'string' ? v.slice(0, n) : undefined);
const MAX_SEEN = 2000;

export class SessionManager extends EventEmitter<ManagerEvents> {
  readonly tmux: Tmux;
  private sessions = new Map<string, Session>();
  permissionHandler?: PermissionHandler;
  deliverHandler?: DeliverHandler;
  /** Mailbox watcher for agent-bridge mail between sessions; runs after startBridge(). */
  readonly bridge: BridgeWatcher;
  /** Duplicate-conversation scan period (reconcile runs every 5 s). */
  dupEveryMs = 30_000;
  private readonly bypassAnswered = new Map<string, number>();
  /** Deny-rule blocks already reported per window. */
  private readonly denialsSeen = new Map<string, string[]>();
  /** Consecutive bridge checks without an agent-bridge process, per window. */
  private readonly bridgeMissing = new Map<string, number>();
  private lastBridgeScan = 0;
  /** Dialog on screen per window that no hook reports (so each one is sent to Telegram once). */
  private readonly screenDialog = new Map<string, { text: string; title: string; seen: number; notified: boolean }>();
  private lastDupScan = Date.now(); // the constructor's reconcile must not scan before anyone listens
  private dupSeen = new Set<string>();
  /** Sessions of the same projects on other machines (pushed by the hub), by project. */
  private remotePeers: (RemotePeer & { project: string })[] = [];
  /** Relayed message ids already written per mailbox root (bounded; seeded from the mailbox tail). */
  private relaySeen = new Map<string, Set<string>>();
  private remotePushedAt = new Date().toISOString();
  private gitCache = new Map<string, { at: number; v: ReturnType<typeof gitCheckout> }>();

  constructor(readonly cfg: HubConfig, bridgeOpts: Partial<BridgeOptions> = {}) {
    super();
    this.tmux = new Tmux(cfg.tmuxSocket);
    for (const s of loadSessions()) this.sessions.set(s.id, s);
    this.bridge = new BridgeWatcher({
      list: () => this.list(),
      send: (s, text) => this.tmux.sendText(s.target, text),
      dialogOpen: (s) => { try { return dialogOnScreen(this.tmux.capture(s.target, 25)); } catch { return false; } },
    }, bridgeOpts);
    this.bridge.on('peer-message', (m) => this.emit('peer-message', m));
    this.bridge.on('claim-event', (e) => this.emit('claim-event', e));
    this.bridge.on('relay', (e) => { // an oversized body is refused here, before it travels node -> hub -> node
      if (e.msg.body.length > MAX_RELAY_BODY) return this.relayFailed(e.project, e.msg, `message too long to relay (${Math.round(e.msg.body.length / 1024)} KB, max ${MAX_RELAY_BODY / 1024} KB)`);
      if (e.msg.attach?.length) { // the bytes travel with the line: agent-bridge already copied them into the inbox
        try { e = { ...e, msg: { ...e.msg, payload: readAttachments(e.dir, e.msg.id) } }; }
        catch (err: any) { return this.relayFailed(e.project, e.msg, `attachments not sent: ${err.message}`); }
      }
      this.emit('relay', e);
    });
    // watchers follow the live sessions: started with the first, stopped after the last
    this.on('session', () => { this.bridge.sync(); this.writeRemotePeerFiles(); });
    this.on('removed', () => this.bridge.sync());
    try { this.reconcile(); } catch (e: any) { console.log(new Date().toISOString(), "reconcile:", e.message); }
  }

  startBridge(): void { this.bridge.start(); }
  stopBridge(): void { this.bridge.stop(); }

  /** Peers (sessions of this machine and other agent-bridge peers) of a project, or of all projects. */
  peers(project?: string): PeerInfo[] { return this.bridge.peers(project); }

  /** Peers and active claims of a project, or of all projects. */
  board(project?: string): BoardInfo { return this.bridge.board(project); }

  /** A session that ended, was killed or was lost keeps no claims: peers would be blocked by a ghost until its TTL. */
  private releaseClaims(s: Session): void {
    try { const n = releaseClaims(sessionRoot(s), bridgeName(s.id)); if (n) console.log(new Date().toISOString(), `released ${n} claim(s) of ${s.id}`); } catch { /* the claims lapse with the dead owner */ }
  }

  /** Roots (project checkouts whose mailbox live sessions share) of live sessions of `project`. */
  private rootsOf(project: string): string[] {
    return [...new Set(this.list().filter((s) => s.status !== 'exited' && s.project === project).map((s) => sessionRoot(s)))];
  }

  /**
   * A mailbox line from another machine (sent by the hub): append it to the local mailbox of `project` with
   * origin set, so the local watcher nudges the recipient. Each id is written once per mailbox. Returns how many mailboxes got it.
   */
  relayIn(project: string, msg: BridgeMessage, origin: string): number {
    const m = msg as BridgeMessage;
    if (!m || typeof m.id !== 'string' || !/^[\w.-]{1,64}$/.test(m.id) || typeof m.body !== 'string' || m.body.length > MAX_RELAY_BODY) throw new HttpError(400, 'bad relayed message');
    if (!SAFE_NAME.test(String(m.from)) || !SAFE_NAME.test(String(m.to))) throw new HttpError(400, 'bad relayed peer name');
    let n = 0;
    for (const root of this.rootsOf(project)) {
      let seen = this.relaySeen.get(root);
      if (!seen) { seen = new Set(recentMailboxIds(root)); this.relaySeen.set(root, seen); }
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value!);
      const { id, ts, from, to, type, task, thread, files, reply_to, body } = m;
      // attachments first: when the nudge arrives, the files are already there
      const attach = Array.isArray(m.attach) && m.payload ? m.attach.map((f) => String(f).slice(0, 300)).slice(0, 50) : undefined;
      if (attach) writeAttachments(root, id, m.payload!);
      appendMailbox(root, { id, ts: clip(ts, 40) ?? new Date().toISOString(), from, to, type: clip(type, 40), task: clip(task), thread: clip(thread), files: Array.isArray(files) ? files.map((f) => String(f).slice(0, 300)).slice(0, 50) : undefined, attach, reply_to: clip(reply_to, 64), body, origin });
      n++;
    }
    return n;
  }

  /**
   * A relayed message could not be delivered (`reason`, e.g. "machine win is offline"). The sender learns about it from a
   * `failed` event in the project's events.jsonl (agent-bridge's events contract, read by bridge-notify) and a system
   * reply in its mailbox, which the watcher nudges like any message.
   */
  relayFailed(project: string, msg: BridgeMessage, reason: string): void {
    console.log(new Date().toISOString(), `relay ${msg?.id} (${msg?.from} -> ${msg?.to}) not delivered: ${reason}`);
    for (const root of this.rootsOf(project)) {
      try {
        fs.appendFileSync(path.join(root, '.agent-bridge', 'events.jsonl'), JSON.stringify({ ts: new Date().toISOString(), task: clip(msg.task) ?? '', agent: 'cchub', phase: 'peer-chat', event: 'failed', reason: `not delivered: ${reason}`.slice(0, 500), artifact: '', session: '' }) + '\n');
        if (SAFE_NAME.test(String(msg.from))) appendMailbox(root, { id: Math.random().toString(16).slice(2, 10), ts: new Date().toISOString(), from: 'cchub', to: String(msg.from), type: 'error', body: `not delivered: ${reason} (message ${msg.id} to ${msg.to})`, reply_to: msg.id } as BridgeMessage);
      } catch { /* read-only repo: the log line above is all we can do */ }
    }
  }

  /** Sessions of the same projects on other machines (from the hub): written to remote-peers.json for agent-bridge's list_peers. */
  setRemotePeers(peers: (RemotePeer & { project: string })[]): void {
    this.remotePushedAt = new Date().toISOString();
    this.remotePeers = peers.filter((p) => p && typeof p.project === 'string' && SAFE_NAME.test(String(p.name)));
    this.writeRemotePeerFiles();
  }

  private writeRemotePeerFiles(): void {
    const roots = new Map<string, string>();
    for (const s of this.list()) if (s.status !== 'exited') roots.set(sessionRoot(s), s.project);
    for (const [root, project] of roots) {
      try { writeRemotePeers(root, this.remotePeers.filter((p) => p.project === project).map(({ project: _p, ...p }) => p), this.remotePushedAt); } catch { /* read-only repo: list_peers just lacks them */ }
    }
  }

  /** Stop nudging a session about new peer messages for `minutes` (0 = unmute). */
  mute(id: string, minutes: number): { id: string; until?: string } { return this.bridge.mute(this.get(id).id, minutes); }

  list(): Session[] {
    return [...this.sessions.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  get(id: string): Session {
    const s = this.sessions.get(id) ?? [...this.sessions.values()].find((x) => x.id.startsWith(id));
    if (!s) throw new HttpError(404, `no session ${id}`);
    return s;
  }

  private persist(): void {
    saveSessions(this.list());
  }

  private update(s: Session, patch: Partial<Session>): Session {
    Object.assign(s, patch, { updatedAt: new Date().toISOString() });
    this.persist();
    this.emit('session', s);
    if (this.early.has(s.id)) this.flushEarly(s);
    return s;
  }

  create(project: string | undefined, opts: NewSessionOptions = {}): CreatedSession {
    if (opts.cwd && !isDir(opts.cwd)) throw new HttpError(400, `not a folder: ${opts.cwd}`);
    if (!project) {
      if (!opts.cwd) throw new HttpError(400, 'project or cwd is required');
      project = projectForDir(opts.cwd).name;
    } else if (!findProject(project) && !opts.cwd) throw new HttpError(404, `unknown project ${project}`);
    const warning = opts.worktree ? undefined : this.sameCheckoutWarning(opts.cwd ?? findProject(project)?.path);
    const s = launchSession(this.cfg, this.tmux, project, opts);
    this.sessions.set(s.id, s);
    this.persist();
    this.emit('session', s);
    return warning ? { ...s, warning } : s; // the warning is not part of the stored session
  }

  /** gitCheckout cached for a few seconds: create() asks about every live session. */
  private checkout(dir: string) {
    const hit = this.gitCache.get(dir);
    if (hit && Date.now() - hit.at < 3000) return hit.v;
    const v = gitCheckout(dir);
    this.gitCache.set(dir, { at: Date.now(), v });
    return v;
  }

  /** Warn (never block) when a live session without a worktree already works on this git toplevel and branch. */
  private sameCheckoutWarning(cwd: string | undefined): string | undefined {
    const here = cwd && this.checkout(cwd);
    if (!here) return undefined;
    for (const o of this.list()) {
      if (o.status === 'exited' || o.worktree) continue;
      const g = this.checkout(o.cwd);
      if (g && g.top === here.top && g.branch === here.branch) return `⚠ ${o.id} already works on ${path.basename(here.top)}@${here.branch} here; use a worktree (wt) so you don't edit the same files`;
    }
    return undefined;
  }

  /** Prompts that arrived while Claude was still starting (typing then would be lost or answer the trust dialog). */
  private early = new Map<string, string[]>();

  async send(id: string, text: string): Promise<Session & { queued?: boolean }> {
    const s = this.get(id);
    if (s.status === 'exited') throw new HttpError(409, `session ${s.id} has exited (resume it first)`);
    if (s.status === 'starting') {
      this.early.set(s.id, [...(this.early.get(s.id) ?? []), text]);
      return { ...s, queued: true };
    }
    await this.tmux.sendText(s.target, text);
    return this.update(s, { lastPrompt: text });
  }

  /** Claude is ready: type what was sent during startup, in order. */
  private flushEarly(s: Session): void {
    const list = this.early.get(s.id);
    if (!list?.length || (s.status !== 'idle' && s.status !== 'working')) return; // never into the trust or another dialog
    this.early.delete(s.id);
    void (async () => {
      for (const t of list) {
        try { await this.tmux.sendText(s.target, t); this.update(s, { lastPrompt: t }); } catch (e: any) { console.log(new Date().toISOString(), `queued prompt for ${s.id}:`, e.message); }
      }
    })();
  }

  /** Claude sessions running outside CCHub on this machine (normal terminals). */
  externals(): ExternalSession[] {
    const live = this.liveOwners();
    const dups = new Map(this.duplicates().map((d) => [d.pid, d]));
    return externalSessions().filter((e) => !live.has(e.sessionId) || dups.has(e.pid)).map((e) => dups.get(e.pid) ?? e);
  }

  /** Claude conversation id -> id of the live CCHub session that runs it. */
  private liveOwners(): Map<string, string> {
    return new Map(this.list().filter((s) => s.status !== 'exited' && s.claudeSessionId).map((s) => [s.claudeSessionId!, s.id]));
  }

  /** Outside processes running a conversation that a live CCHub session also runs (never that session's own process). */
  duplicates() { return duplicateProcesses(this.liveOwners()).map((d) => ({ ...d, tty: ttyOf(d.pid) })); }

  /** Report each (session, pid) duplicate once; forget ones that went away so a reopen is reported again. */
  scanDuplicates(): void {
    const found = this.duplicates();
    const keys = new Set(found.map((d) => `${d.duplicateOf}:${d.pid}`));
    for (const k of this.dupSeen) if (!keys.has(k)) this.dupSeen.delete(k);
    for (const d of found) {
      const k = `${d.duplicateOf}:${d.pid}`;
      if (this.dupSeen.has(k)) continue;
      this.dupSeen.add(k);
      const s = this.sessions.get(d.duplicateOf);
      if (s) this.emit('duplicate', { id: s.id, project: s.project, pid: d.pid, cwd: d.cwd, tty: d.tty });
    }
  }

  /** Stop an outside copy of a CCHub session's conversation. Refuses any pid that is not currently such a duplicate (of session `id`, when given). */
  async stopDuplicate(pid: number, id?: string): Promise<{ pid: number; id: string }> {
    const d = this.duplicates().find((x) => x.pid === pid && (!id || x.duplicateOf === this.get(id).id));
    if (!d) throw new HttpError(409, `pid ${pid} is not an outside copy of a CCHub session's conversation (any more); nothing stopped`);
    await stopProcess(pid);
    this.dupSeen.delete(`${d.duplicateOf}:${pid}`);
    return { pid, id: d.duplicateOf };
  }

  /**
   * Move a terminal Claude session into CCHub: stop the terminal process and continue the same
   * conversation (claude --resume) in a CCHub tmux window, so it shows up on Telegram and can be
   * reattached from any terminal with `cchub s attach`.
   * ref: pid or conversation id (prefix). Without ref: the session running in opts.cwd, or the
   * most recent conversation there (claude --continue).
   */
  async adopt(ref: string | undefined, opts: AdoptOptions & { whenIdle: true }): Promise<{ scheduled: true; pid: number }>;
  async adopt(ref: string | undefined, opts?: AdoptOptions): Promise<Session>;
  async adopt(ref: string | undefined, opts: AdoptOptions = {}): Promise<Session | { scheduled: true; pid: number }> {
    const ext = this.externals();
    let target: ExternalSession | undefined;
    let resume: string | undefined;
    let cwd = opts.cwd;
    if (ref) {
      target = ext.find((e) => !e.duplicateOf && (String(e.pid) === ref || e.sessionId === ref || e.sessionId.startsWith(ref)));
      const dup = !target && ext.find((e) => e.duplicateOf && (String(e.pid) === ref || e.sessionId === ref || e.sessionId.startsWith(ref)));
      if (dup) throw new HttpError(409, `${dup.sessionId.slice(0, 8)} (pid ${dup.pid}) is a second copy of CCHub session ${dup.duplicateOf}; stop it with: cchub adopt --stop-duplicate ${dup.pid}`);
      if (!target) {
        if (/^\d+$/.test(ref)) throw new HttpError(404, `no running Claude session ${ref} outside CCHub (cchub adopt -l)`);
        // a conversation that is no longer running: resume it in the folder it was started in
        // (Claude only finds a conversation from that folder), else in the given folder
        const own = conversationCwd(ref);
        if (!own && !cwd) throw new HttpError(404, `no running Claude session ${ref} outside CCHub (cchub adopt -l)`);
        if (own && isDir(own)) cwd = own;
        resume = ref;
      }
    } else {
      if (!cwd) throw new HttpError(400, 'give a pid / session id, or a folder');
      const here = ext.filter((e) => e.cwd === cwd && !e.duplicateOf);
      if (here.length > 1) throw new HttpError(409, `${here.length} Claude sessions run in ${cwd}: pick one by pid (${here.map((e) => e.pid).join(', ')})`);
      target = here[0];
    }
    if (target && opts.whenIdle) {
      void this.adoptWhenIdle(target, opts);
      return { scheduled: true, pid: target.pid };
    }
    if (target) {
      if (!opts.kill) throw new HttpError(409, `still running in a terminal (pid ${target.pid}, ${target.status ?? 'unknown'}). Exit it there, or take over with kill`);
      if (target.status === 'busy' && !opts.force) throw new HttpError(409, `Claude (pid ${target.pid}) is in the middle of a turn; wait until it is idle, or force (the current turn is lost)`);
      await stopProcess(target.pid);
      cwd = target.cwd;
      resume = target.sessionId;
    }
    if (!cwd || !isDir(cwd)) throw new HttpError(400, `folder missing: ${cwd}`);
    const already = resume && this.list().find((s) => s.claudeSessionId === resume && s.status !== 'exited');
    if (already) throw new HttpError(409, `conversation already runs as CCHub session ${already.id}`);
    const proj = opts.project ? { name: opts.project } : projectForDir(cwd);
    const s = launchSession(this.cfg, this.tmux, proj.name, {
      cwd,
      ...(resume ? { resume } : { continueLast: true }),
      claudeArgs: target?.args ?? [],
      title: opts.title ?? (target?.name ? `${target.name} (adopted)` : 'adopted'),
    });
    this.sessions.set(s.id, s);
    this.persist();
    this.emit('session', s);
    return s;
  }

  /** Used to take over the very session that asked for it, once its turn is over. */
  private async adoptWhenIdle(t: ExternalSession, opts: AdoptOptions): Promise<void> {
    const log = (m: string) => console.log(new Date().toISOString(), `adopt ${t.pid}:`, m);
    const rest = { ...opts, whenIdle: false, kill: true };
    const end = Date.now() + 60 * 60_000;
    let idleSince = 0;
    log('waiting until idle');
    try {
      while (Date.now() < end) {
        const cur = this.externals().find((e) => e.pid === t.pid && !e.duplicateOf);
        if (!cur) { await this.adopt(t.sessionId, { ...rest, cwd: t.cwd }); log('process ended; conversation resumed'); return; }
        if (cur.status === 'idle') {
          idleSince ||= Date.now();
          if (Date.now() - idleSince >= 5000) { const s = await this.adopt(String(t.pid), rest); log(`taken over as ${s.id}`); return; }
        } else idleSince = 0;
        await new Promise((r) => setTimeout(r, 1000));
      }
      log('gave up: never idle within an hour');
    } catch (e: any) {
      log(`failed: ${e.message}`);
    }
  }

  /** Send files and/or a note from the session to the user. Relative paths are from the session cwd. */
  async deliver(id: string, req: DeliverRequest): Promise<DeliveryResult> {
    const s = this.get(id);
    const inputs = (req.files ?? []).filter((f) => typeof f === 'string' && f);
    const text = typeof req.text === 'string' ? req.text.trim() : '';
    if (!inputs.length && !text) throw new HttpError(400, 'nothing to send: give files and/or a text message');
    if (!this.deliverHandler) throw new HttpError(503, 'Telegram is not set up on this machine (cchub telegram setup, or cchub node join a hub)');
    let prepared;
    try { prepared = prepareFiles(req.cwd || s.cwd, inputs, { asDocument: !!req.document }); }
    catch (e: any) { throw new HttpError(400, e.message); }
    const caption = typeof req.caption === 'string' ? req.caption.trim() || undefined : undefined;
    const r = await this.deliverHandler(s, { text: text || undefined, caption, files: prepared.files, silent: !!req.silent });
    return { ...r, notes: [...prepared.notes, ...r.notes] };
  }

  /** Raw keys, e.g. ["Escape"], ["Down","Enter"], ["1"]. */
  keys(id: string, keys: string[]): Session {
    const s = this.get(id);
    this.tmux.sendKeys(s.target, ...keys);
    return s;
  }

  interrupt(id: string): Session {
    return this.keys(id, ['Escape']);
  }

  screen(id: string, lines = 60): string {
    return this.tmux.capture(this.get(id).target, lines);
  }

  kill(id: string, opts: { removeWorktree?: boolean } = {}): Session {
    const s = this.get(id);
    this.tmux.killWindow(s.target);
    this.releaseClaims(s);
    if (opts.removeWorktree && s.worktree) removeWorktree(s.worktree.repo, s.cwd);
    this.sessions.delete(s.id);
    this.persist();
    this.emit('removed', s);
    return s;
  }

  /** Start a new window continuing the same Claude conversation (same id, same cwd). */
  /** Restart an exited session on its conversation, keeping its permission mode (or switching to `mode`). */
  resume(id: string, mode?: string, model?: string): Session {
    const old = this.get(id);
    if (!old.claudeSessionId) throw new HttpError(409, `session ${old.id} has no Claude session id yet`);
    if (old.status !== 'exited') throw new HttpError(409, `session ${old.id} is still running`);
    const permissionMode = mode ?? old.permissionMode;
    // model "default" drops --model: Claude uses the settings default again
    const useModel = model === 'default' ? undefined : (model ?? old.model);
    this.tmux.killWindow(old.target);
    const claudeArgs = [...(permissionMode ? ['--permission-mode', permissionMode] : []), ...(useModel ? ['--model', useModel] : [])];
    const s = launchSession(this.cfg, this.tmux, old.project, { resume: old.claudeSessionId, title: old.title, id: old.id, cwd: old.cwd, claudeArgs });
    const merged: Session = { ...old, permissionMode, model: useModel, target: s.target, status: 'starting', waitingFor: undefined, lostAt: undefined, updatedAt: s.updatedAt };
    this.sessions.set(old.id, merged);
    this.persist();
    this.emit('session', merged);
    return merged;
  }

  /** Switch the permission mode: Claude restarts on the same conversation (when idle, see reloadSession). */
  async setMode(id: string, input: string): Promise<Session> {
    const mode = normalizeMode(input);
    if (!mode) throw new HttpError(400, `unknown mode "${input}" (${PERMISSION_MODES.join(', ')}; bypass = bypassPermissions)`);
    try { await reloadSession({ get: (x) => this.list().find((s) => s.id === x), send: (x, t) => this.send(x, t).then(() => {}), resume: async (x) => this.resume(x, mode) }, this.get(id).id); }
    catch (e: any) { throw e instanceof HttpError ? e : new HttpError(409, e.message); }
    return this.get(id);
  }

  /** Switch the model: Claude restarts on the same conversation with --model (when idle). "default" = settings default. */
  async setModel(id: string, input: string): Promise<Session> {
    const model = input === 'default' ? 'default' : normalizeModel(input);
    if (!model) throw new HttpError(400, `bad model name "${input}" (e.g. ${MODEL_ALIASES.join(', ')}, or a full model id)`);
    try { await reloadSession({ get: (x) => this.list().find((s) => s.id === x), send: (x, t) => this.send(x, t).then(() => {}), resume: async (x) => this.resume(x, undefined, model) }, this.get(id).id); }
    catch (e: any) { throw e instanceof HttpError ? e : new HttpError(409, e.message); }
    return this.get(id);
  }

  /** Answer Claude's "trust this folder?" dialog with Yes. */
  trust(id: string): Session {
    const s = this.get(id);
    if (!TRUST_RE.test(this.tmux.capture(s.target, 40))) throw new HttpError(409, 'no trust prompt on screen');
    this.tmux.sendKeys(s.target, 'Down', 'Enter');
    return this.update(s, { status: 'starting', waitingFor: undefined });
  }

  /** Mark sessions whose tmux window vanished or whose process exited; detect startup dialogs. */
  reconcile(): void {
    if (Date.now() - this.lastDupScan >= this.dupEveryMs) {
      this.lastDupScan = Date.now();
      try { this.scanDuplicates(); } catch (e: any) { console.log(new Date().toISOString(), 'duplicate scan:', e.message); }
    }
    let wins: ReturnType<Tmux['windows']>;
    try { wins = this.tmux.windows(); } catch (e: any) {
      // the terminal multiplexer is hung or slow (psmux under load): keep every session as it is, try next round
      console.log(new Date().toISOString(), 'reconcile skipped:', e.message);
      return;
    }
    for (const s of this.sessions.values()) {
      const w = wins.get(s.target.replace(/^=/, ''));
      const gone = !w || w.dead;
      if (gone) {
        // no SessionEnd hook first: the process was killed (OOM, crash) rather than quit
        if (s.status !== 'exited') { this.update(s, { status: 'exited', waitingFor: undefined, lostAt: new Date().toISOString() }); this.releaseClaims(s); }
        continue;
      }
      // Before SessionStart fires Claude may sit on the folder-trust dialog (default answer: No).
      if (s.status === 'starting' || (s.status === 'waiting' && s.waitingFor === TRUST_MSG)) {
        const screen = this.tmux.capture(s.target, 40);
        // Claude's one-time "Bypass Permissions mode" warning (default answer: No, exit). The user chose bypass for this
        // session (/mode bypass, /new mode=…), so accept it; at most once per 10 s per window.
        if (s.status === 'starting' && s.permissionMode === 'bypassPermissions' && BYPASS_RE.test(screen) && Date.now() - (this.bypassAnswered.get(s.target) ?? 0) > 10_000) {
          this.bypassAnswered.set(s.target, Date.now());
          this.tmux.sendKeys(s.target, 'Down', 'Enter');
          console.log(new Date().toISOString(), `accepted the bypass-permissions warning for ${s.id}`);
          continue;
        }
        if (TRUST_RE.test(screen)) {
          if (s.waitingFor !== TRUST_MSG) {
            this.update(s, { status: 'waiting', waitingFor: TRUST_MSG });
            this.emit('notification', s, { type: 'trust_prompt', message: TRUST_MSG });
          }
        } else if (s.waitingFor === TRUST_MSG) {
          this.update(s, { status: 'starting', waitingFor: undefined });
        }
      }
      // A dialog no hook tells us about: at startup (bypass warning, MCP approval…) or popped up while idle
      // (Claude's own panels, e.g. "Teach auto mode…"). Tell the user once per distinct dialog.
      if (s.status === 'starting' || s.status === 'idle') this.watchDialog(s);
      if (s.status === 'working' || s.status === 'idle') this.watchDenials(s);
    }
    if (Date.now() - this.lastBridgeScan >= 60_000) {
      this.lastBridgeScan = Date.now();
      try { this.watchBridges(wins); } catch (e: any) { console.log(new Date().toISOString(), 'bridge watch:', e.message); }
    }
  }

  /** Claude refused a tool because of a deny rule (bypass mode does not lift those): tell the user once per block. */
  private watchDenials(s: Session): void {
    let screen = '';
    try { screen = this.tmux.capture(s.target, 60); } catch { return; }
    const found = parseDenials(screen);
    if (!found.length) return;
    const seen = this.denialsSeen.get(s.target) ?? [];
    for (const d of found) {
      const key = `${d.source}|${d.reason}`;
      if (seen.includes(key)) continue;
      seen.push(key);
      this.emit('notification', s, { type: 'blocked', message: `${d.reason}\n(rule from ${d.source})` });
    }
    this.denialsSeen.set(s.target, seen.slice(-30));
  }

  /**
   * agent-bridge (the MCP server sessions use to talk to each other) runs as a child of Claude. If it died, the
   * session silently can't reach its peers: report it once (twice missing in a row), until it is back.
   */
  private watchBridges(wins: Map<string, { pid?: number }>): void {
    if (process.platform === 'win32') return;
    const r = execFileSync('ps', ['-eo', 'pid=,ppid=,args='], {windowsHide: true,  encoding: 'utf8', timeout: 10_000, maxBuffer: 16 << 20 });
    const procs = parsePs(r);
    for (const s of this.sessions.values()) {
      if (s.status !== 'idle' && s.status !== 'working') continue;
      const pid = wins.get(s.target.replace(/^=/, ''))?.pid;
      const claude = pid ? procs.find((p) => p.pid === pid) : undefined;
      if (!claude || !/bridge-mcp\.json/.test(claude.args)) continue; // not launched with agent-bridge
      const ok = procs.some((p) => p.ppid === pid && /agent-bridge-server[\\/]index\.js/.test(p.args));
      const n = ok ? 0 : (this.bridgeMissing.get(s.target) ?? 0) + 1;
      this.bridgeMissing.set(s.target, n);
      if (n === 2) this.emit('notification', s, { type: 'bridge_down', message: 'agent-bridge stopped in this session: it cannot message or see its peers. /reload starts it again (same conversation).' });
    }
  }

  private watchDialog(s: Session): void {
    let screen = '';
    try { screen = this.tmux.capture(s.target, 40); } catch { return; }
    const seen = this.screenDialog.get(s.target);
    if (TRUST_RE.test(screen) || !dialogOnScreen(screen)) {
      if (seen) {
        this.screenDialog.delete(s.target);
        if (seen.notified && s.waitingFor === seen.title) this.update(s, { waitingFor: undefined });
      }
      return;
    }
    const text = dialogText(screen);
    if (seen?.text !== text) { this.screenDialog.set(s.target, { text, title: '', seen: 1, notified: false }); }
    else seen.seen++;
    const d = this.screenDialog.get(s.target)!;
    // while idle a dialog must stay two checks in a row (10 s), so a menu passing by is not reported
    if (d.notified || d.seen < (s.status === 'starting' ? 1 : 2)) return;
    d.notified = true;
    d.title = text.split('\n').map((l) => l.trim()).find((l) => l && !/^[─━-]+$/.test(l))?.slice(0, 200) ?? 'dialog';
    this.update(s, { waitingFor: d.title });
    this.emit('notification', s, { type: s.status === 'starting' ? 'startup_dialog' : 'screen_dialog', message: text });
  }

  /** Handle a Claude hook POST. Returns the JSON body to answer the hook with. */
  async hook(event: string, sessionId: string | undefined, body: any, signal?: AbortSignal): Promise<unknown> {
    const s = sessionId ? this.sessions.get(sessionId) : undefined;
    if (process.env.CCHUB_DEBUG) console.log(new Date().toISOString(), 'hook', event, sessionId ?? '-', body.notification_type ?? body.source ?? '');
    if (!s) return {}; // not a cchub session: ignore
    switch (event) {
      case 'SessionStart':
        this.update(s, { status: 'idle', claudeSessionId: body.session_id, transcriptPath: body.transcript_path });
        break;
      case 'UserPromptSubmit':
        this.update(s, { status: 'working', waitingFor: undefined, lastPrompt: body.prompt ?? s.lastPrompt });
        break;
      case 'Stop': {
        const text: string = body.last_assistant_message ?? '';
        this.update(s, { status: 'idle', waitingFor: undefined, lastMessage: text, claudeSessionId: body.session_id ?? s.claudeSessionId });
        if (text) this.emit('reply', s, text);
        break;
      }
      case 'Notification': {
        const type: string | undefined = body.notification_type;
        console.log(new Date().toISOString(), `notification ${s.id} ${type ?? '-'}: ${String(body.message ?? '').slice(0, 160)}`);
        if (type === 'idle_prompt') {
          // nothing pending any more: drop a stale "waiting for …"
          this.update(s, { status: 'idle', waitingFor: undefined });
        } else if (type !== 'auth_success' && needsUser(type, body.message)) {
          // keep the detailed text from PermissionRequest (e.g. "Bash: rm -rf x") over the generic notice
          this.update(s, { status: 'waiting', waitingFor: s.status === 'waiting' && s.waitingFor ? s.waitingFor : body.message });
        }
        this.emit('notification', s, { type, message: body.message ?? '' });
        break;
      }
      case 'SessionEnd':
        this.update(s, { status: 'exited', waitingFor: undefined, lostAt: undefined });
        this.releaseClaims(s);
        break;
      case 'PermissionRequest': {
        // Bypass means bypass: Claude still asks for some things in that mode (e.g. writes to .git or
        // .claude); allow them here. Questions to the user (AskUserQuestion, plan approval) still go out.
        if (autoAllowed(body.permission_mode ?? s.permissionMode, body.tool_name)) {
          console.log(new Date().toISOString(), `bypass ${s.id}: allowed ${describeTool(body.tool_name, body.tool_input).slice(0, 160)}`);
          return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
        }
        const what = describeTool(body.tool_name, body.tool_input);
        this.update(s, { status: 'waiting', waitingFor: what });
        if (!this.permissionHandler) return {};
        let decision: PermissionDecision | undefined;
        try {
          const context = body.tool_name === 'AskUserQuestion' ? questionContext(body.transcript_path ?? s.transcriptPath) : undefined;
          decision = await this.permissionHandler(s, body.tool_name, body.tool_input, signal, context);
        } catch {
          decision = undefined;
        }
        this.update(s, { status: decision ? 'working' : 'waiting', waitingFor: decision ? undefined : what });
        if (!decision) return {}; // fall back to the terminal dialog
        return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
      }
    }
    return {};
  }
}

/** Notifications that mean Claude is blocked on the user (known types, or new ones that say so). */
/** A Claude Code dialog (select list, permission prompt, setup screen) at the bottom of the terminal. */
export function dialogOnScreen(screen: string): boolean {
  const tail = screen.split('\n').slice(-15).join('\n');
  return /Enter to (select|confirm)|Esc to cancel|Do you want to (proceed|make this edit|create)|❯ \d+\. /.test(tail);
}

/** The dialog part of a terminal screen: last non-empty lines, borders stripped (for a Telegram message). */
export function dialogText(screen: string, max = 14): string {
  const lines = screen.split('\n').map((l) => l.replace(/[│╭╮╰╯─━┃┏┓┗┛]+/g, ' ').replace(/\s+$/, '')).filter((l) => l.trim());
  const tail = lines.slice(-max);
  const indent = Math.min(...tail.map((l) => /^\s*/.exec(l)![0].length));
  return tail.map((l) => l.slice(indent)).join('\n');
}

/** "Not run · permission denied · rule from <source>" blocks on a Claude screen, with the Reason text. */
export function parseDenials(screen: string): { source: string; reason: string }[] {
  const lines = screen.split('\n').map((l) => l.replace(/[│⎿]/g, ' ').trim());
  const out: { source: string; reason: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /permission denied · rule from (.+)$/i.exec(lines[i]);
    if (!m) continue;
    let reason = '';
    const r = lines.slice(i + 1, i + 3).findIndex((l) => l.startsWith('Reason:'));
    if (r >= 0) {
      const parts = [lines[i + 1 + r].slice(7).trim()];
      for (let j = i + 2 + r; j < lines.length && lines[j] && !/^(●|❯|✻|─)/.test(lines[j]) && parts.join(' ').length < 400; j++) parts.push(lines[j]);
      reason = parts.join(' ');
    } else {
      // no Reason line: the command is on the line(s) above, after "$ "
      const cmd = lines.slice(Math.max(0, i - 3), i).reverse().find((l) => l.startsWith('$ '));
      reason = cmd ? `Blocked: ${cmd.slice(2)}` : 'A tool call was blocked';
    }
    out.push({ source: m[1].trim(), reason: reason.slice(0, 400) });
  }
  return out;
}

export function parsePs(out: string): { pid: number; ppid: number; args: string }[] {
  return out.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] }));
}

export function needsUser(type: string | undefined, message: unknown): boolean {
  if (type === 'permission_prompt' || type === 'elicitation_dialog' || type === 'agent_needs_input') return true;
  if (type === 'idle_prompt' || type === 'auth_success') return false;
  return /approv|permission|needs your|input needed|waiting for (your )?(input|answer)/i.test(String(message ?? ''));
}

export const TRUST_MSG = 'Claude asks whether to trust this folder';
const TRUST_RE = /trust this folder/i;
const BYPASS_RE = /Bypass Permissions mode[\s\S]*Yes, I accept/;

export function describeTool(name: string, input: any): string {
  if (!input) return name;
  if (name === 'Bash') return `Bash: ${input.command}`;
  if (input.file_path) return `${name}: ${input.file_path}`;
  if (input.url) return `${name}: ${input.url}`;
  const s = JSON.stringify(input);
  return `${name}: ${s.length > 200 ? s.slice(0, 200) + '…' : s}`;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
