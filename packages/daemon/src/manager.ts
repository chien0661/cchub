import { EventEmitter } from 'node:events';
import {
  Tmux, bridgeName, releaseClaims, sessionRoot, launchSession, loadSessions, saveSessions, removeWorktree, findProject, externalSessions, stopProcess, projectForDir, isDir, conversationCwd,
  type HubConfig, type Session, type NewSessionOptions, type ExternalSession,
} from '@cchub/core';
import { BridgeWatcher, type BoardInfo, type ClaimEvent, type PeerInfo, type PeerMessage } from './bridge.js';
import { prepareFiles, type DeliveryResult, type OutMessage } from './outbox.js';

export interface PermissionRequest {
  sessionId: string;
  toolName: string;
  toolInput: any;
  /** Resolves the held hook request. */
  resolve: (d: PermissionDecision | undefined) => void;
}

/** updatedInput replaces the tool input, e.g. AskUserQuestion answered from Telegram ({ questions, answers }). */
export type PermissionDecision = { behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message?: string };

/**
 * Remote approver (Telegram). Returns undefined to let Claude show its normal terminal prompt.
 * Must settle within the configured timeout.
 */
export type PermissionHandler = (s: Session, toolName: string, toolInput: any) => Promise<PermissionDecision | undefined>;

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
}

export class SessionManager extends EventEmitter<ManagerEvents> {
  readonly tmux: Tmux;
  private sessions = new Map<string, Session>();
  permissionHandler?: PermissionHandler;
  deliverHandler?: DeliverHandler;
  /** Mailbox watcher for agent-bridge mail between sessions; runs after startBridge(). */
  readonly bridge: BridgeWatcher;

  constructor(readonly cfg: HubConfig) {
    super();
    this.tmux = new Tmux(cfg.tmuxSocket);
    for (const s of loadSessions()) this.sessions.set(s.id, s);
    this.bridge = new BridgeWatcher({ list: () => this.list(), send: (s, text) => this.tmux.sendText(s.target, text) });
    this.bridge.on('peer-message', (m) => this.emit('peer-message', m));
    this.bridge.on('claim-event', (e) => this.emit('claim-event', e));
    // watchers follow the live sessions: started with the first, stopped after the last
    this.on('session', () => this.bridge.sync());
    this.on('removed', () => this.bridge.sync());
    this.reconcile();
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
    return s;
  }

  create(project: string | undefined, opts: NewSessionOptions = {}): Session {
    if (opts.cwd && !isDir(opts.cwd)) throw new HttpError(400, `not a folder: ${opts.cwd}`);
    if (!project) {
      if (!opts.cwd) throw new HttpError(400, 'project or cwd is required');
      project = projectForDir(opts.cwd).name;
    } else if (!findProject(project) && !opts.cwd) throw new HttpError(404, `unknown project ${project}`);
    const s = launchSession(this.cfg, this.tmux, project, opts);
    this.sessions.set(s.id, s);
    this.persist();
    this.emit('session', s);
    return s;
  }

  async send(id: string, text: string): Promise<Session> {
    const s = this.get(id);
    if (s.status === 'exited') throw new HttpError(409, `session ${s.id} has exited (resume it first)`);
    await this.tmux.sendText(s.target, text);
    return this.update(s, { lastPrompt: text });
  }

  /** Claude sessions running outside CCHub on this machine (normal terminals). */
  externals(): ExternalSession[] {
    return externalSessions(new Set(this.list().map((s) => s.claudeSessionId).filter((x): x is string => !!x)));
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
      target = ext.find((e) => String(e.pid) === ref || e.sessionId === ref || e.sessionId.startsWith(ref));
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
      const here = ext.filter((e) => e.cwd === cwd);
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
        const cur = this.externals().find((e) => e.pid === t.pid);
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
  resume(id: string): Session {
    const old = this.get(id);
    if (!old.claudeSessionId) throw new HttpError(409, `session ${old.id} has no Claude session id yet`);
    if (old.status !== 'exited') throw new HttpError(409, `session ${old.id} is still running`);
    this.tmux.killWindow(old.target);
    const s = launchSession(this.cfg, this.tmux, old.project, { resume: old.claudeSessionId, title: old.title, id: old.id, cwd: old.cwd });
    const merged: Session = { ...old, target: s.target, status: 'starting', waitingFor: undefined, lostAt: undefined, updatedAt: s.updatedAt };
    this.sessions.set(old.id, merged);
    this.persist();
    this.emit('session', merged);
    return merged;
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
    const wins = this.tmux.windows();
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
        if (TRUST_RE.test(screen)) {
          if (s.waitingFor !== TRUST_MSG) {
            this.update(s, { status: 'waiting', waitingFor: TRUST_MSG });
            this.emit('notification', s, { type: 'trust_prompt', message: TRUST_MSG });
          }
        } else if (s.waitingFor === TRUST_MSG) {
          this.update(s, { status: 'starting', waitingFor: undefined });
        }
      }
    }
  }

  /** Handle a Claude hook POST. Returns the JSON body to answer the hook with. */
  async hook(event: string, sessionId: string | undefined, body: any): Promise<unknown> {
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
        const what = describeTool(body.tool_name, body.tool_input);
        this.update(s, { status: 'waiting', waitingFor: what });
        if (!this.permissionHandler) return {};
        let decision: PermissionDecision | undefined;
        try {
          decision = await this.permissionHandler(s, body.tool_name, body.tool_input);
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
export function needsUser(type: string | undefined, message: unknown): boolean {
  if (type === 'permission_prompt' || type === 'elicitation_dialog' || type === 'agent_needs_input') return true;
  if (type === 'idle_prompt' || type === 'auth_success') return false;
  return /approv|permission|needs your|input needed|waiting for (your )?(input|answer)/i.test(String(message ?? ''));
}

export const TRUST_MSG = 'Claude asks whether to trust this folder';
const TRUST_RE = /trust this folder/i;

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
