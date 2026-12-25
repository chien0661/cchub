/**
 * A Fleet is every machine the Telegram bot controls. Each machine is a NodeApi:
 *  - LocalNode wraps this daemon's SessionManager
 *  - RemoteNode proxies a node connected to the hub over a WebSocket (see hub.ts / link.ts)
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeName, loadConfig, findProject, getTask, isBroadcast, listProjects, listTasks, paths, sessionIdOfPeer, setTaskStatus, type BridgeMessage, type ExternalSession, type NewSessionOptions, type RemotePeer, type Session, type TaskInfo } from '@cchub/core';
import { oneLine, type BoardInfo, type ClaimEvent, type PeerInfo, type PeerMessage, type RelayEvent } from './bridge.js';
import type { AdoptOptions, CreatedSession, DuplicateEvent, PermissionDecision, SessionManager } from './manager.js';
import type { Peer } from './rpc.js';
import { runLibraryPull, type PullSummary } from './libsync.js';
import { planUsage, type PlanUsage } from './usage.js';
import { readResources, type Resources } from './resources.js';
import { selfUpdate, type UpdateOptions, type UpdateResult } from './selfupdate.js';
import { recapTranscript } from './recap.js';
import { claudeUpdate, claudeVersion, type ClaudeUpdateResult } from './claudeupdate.js';
import { authLoginCode, authLoginStart, authStatus, type AuthStatus, type LoginResult, type LoginStart } from './authlogin.js';
import { prepareFiles, type DeliveryResult, type OutFile, type OutMessage } from './outbox.js';

export type FSession = Session & { machine: string };
export interface ProjectInfo { name: string; plugins: string[] }

/** Stable key of a session across machines: "<machine>:<id>". */
export const keyOf = (s: { machine: string; id: string }) => `${s.machine}:${s.id}`;
export function splitKey(key: string): { machine: string; id: string } {
  const i = key.lastIndexOf(':');
  return { machine: key.slice(0, i), id: key.slice(i + 1) };
}

export interface NodeApi {
  readonly machine: string;
  readonly local: boolean;
  readonly online: boolean;
  sessions(): Session[];
  projects(): Promise<ProjectInfo[]>;
  /** Tasks of a project on that machine (docs/tasks), or one with its description. */
  tasks(project: string, id?: string): Promise<TaskInfo[]>;
  setTaskStatus(project: string, id: string, status: string): Promise<TaskInfo>;
  /** The session; `warning` is set when another live session works on the same repo and branch without a worktree. */
  create(project: string, opts?: NewSessionOptions): Promise<CreatedSession>;
  send(id: string, text: string): Promise<void>;
  keys(id: string, keys: string[]): Promise<void>;
  interrupt(id: string): Promise<void>;
  screen(id: string, lines?: number): Promise<string>;
  kill(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  trust(id: string): Promise<void>;
  /** Store a file for a session on that machine; returns its path there. data: bytes or base64. */
  upload(id: string, name: string, data: Buffer | string): Promise<string>;
  /** git pull the shared library on that machine and update its projects. */
  libraryPull(): Promise<PullSummary>;
  /** Read a file on that machine (relative to the session cwd) to send it to the user. */
  fetchFile(id: string, file: string, asDocument?: boolean): Promise<{ file: OutFile; notes: string[] }>;
  /** Claude sessions running in normal terminals on that machine. */
  externals(): Promise<ExternalSession[]>;
  /** Move a terminal session into CCHub (see SessionManager.adopt). */
  adopt(ref: string | undefined, opts?: AdoptOptions): Promise<Session>;
  /** Stop an outside process that runs the conversation of CCHub session `id`; refuses any other pid. */
  stopDuplicate(pid: number, id?: string): Promise<{ pid: number; id: string }>;
  /** Write a relayed bridge message (from machine `origin`) into the local mailbox of `project`; returns how many mailboxes took it. */
  relayIn(project: string, msg: BridgeMessage, origin: string): Promise<number>;
  /** A relayed message could not be delivered: tell its sender (events.jsonl + mailbox reply) on that machine. */
  relayFailed(project: string, msg: BridgeMessage, reason: string): Promise<void>;
  /** Sessions of the same projects on other machines, for agent-bridge's list_peers. */
  setRemotePeers(peers: (RemotePeer & { project: string })[]): Promise<void>;
  /** Claude plan usage of the account logged in on that machine. */
  usage(): Promise<PlanUsage>;
  /** Claude sign-in state of that machine. */
  authStatus(): Promise<AuthStatus>;
  claudeVersion(): Promise<string | undefined>;
  /** Short catch-up summary of session `id` from its transcript. */
  recap(id: string): Promise<string>;
  claudeUpdate(): Promise<ClaudeUpdateResult>;
  /** Start `claude auth login` there; returns the sign-in URL. */
  authLogin(): Promise<LoginStart>;
  /** Type the code from the sign-in page into the running login. */
  authCode(code: string): Promise<LoginResult>;
  /** git pull + build cchub on that machine; restarts its daemon when something changed (restart !== false). */
  selfUpdate(opts?: UpdateOptions): Promise<UpdateResult>;
  /** Switch a session's permission mode (Claude restarts on the same conversation). */
  setMode(id: string, mode: string): Promise<Session>;
  setModel(id: string, model: string): Promise<Session>;
  /** CPU, memory and disk use of that machine. */
  resources(): Promise<Resources>;
  /** Sessions (and other agent-bridge peers) of a project on that machine. */
  peers(project?: string): Promise<PeerInfo[]>;
  /** Peers and active claims of a project on that machine. */
  board(project?: string): Promise<BoardInfo>;
  /** Stop peer-message nudges to a session for `minutes` (0 = unmute). */
  mute(id: string, minutes: number): Promise<{ id: string; until?: string }>;
}

/** Methods a hub may invoke on a node over the link. */
export const NODE_METHODS = ['projects', 'tasks', 'setTaskStatus', 'create', 'send', 'keys', 'interrupt', 'screen', 'kill', 'resume', 'trust', 'upload', 'libraryPull', 'fetchFile', 'externals', 'adopt', 'usage', 'resources', 'setMode', 'setModel', 'selfUpdate', 'authStatus', 'claudeVersion', 'claudeUpdate', 'recap', 'authLogin', 'authCode', 'peers', 'board', 'mute', 'stopDuplicate', 'relayIn', 'relayFailed', 'setRemotePeers'] as const;

function projectDir(name: string): string {
  const p = findProject(name);
  if (!p) throw new Error(`no project ${name} on this machine`);
  return p.path;
}

export function saveUpload(sessionId: string, name: string, data: Buffer): string {
  const dir = path.join(paths.home, 'uploads', sessionId.replace(/[^\w-]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `${Date.now()}-${path.basename(name).replace(/[^\w.\-]+/g, '_') || 'file'}`);
  fs.writeFileSync(dest, data);
  return dest;
}

export class LocalNode implements NodeApi {
  readonly local = true;
  readonly online = true;
  constructor(readonly machine: string, readonly mgr: SessionManager) {}
  sessions() { return this.mgr.list(); }
  async projects() { return listProjects().map((p) => ({ name: p.name, plugins: p.plugins })); }
  async create(project: string, opts: NewSessionOptions = {}) { return this.mgr.create(project, opts); }
  async tasks(project: string, id?: string) {
    const dir = projectDir(project);
    if (!id) return listTasks(dir);
    const t = getTask(dir, id);
    return t ? [t] : [];
  }
  async setTaskStatus(project: string, id: string, status: string) { return setTaskStatus(projectDir(project), id, status); }
  async send(id: string, text: string) { await this.mgr.send(id, text); }
  async keys(id: string, keys: string[]) { this.mgr.keys(id, keys); }
  async interrupt(id: string) { this.mgr.interrupt(id); }
  async screen(id: string, lines = 60) { return this.mgr.screen(id, lines); }
  async kill(id: string) { this.mgr.kill(id); }
  async resume(id: string) { this.mgr.resume(id); }
  async trust(id: string) { this.mgr.trust(id); }
  async upload(id: string, name: string, data: Buffer | string) {
    const s = this.mgr.get(id);
    return saveUpload(s.id, name, Buffer.isBuffer(data) ? data : Buffer.from(data, 'base64'));
  }
  libraryPull() { return runLibraryPull(); }
  async fetchFile(id: string, file: string, asDocument = false) {
    const s = this.mgr.get(id);
    const r = prepareFiles(s.cwd, [file], { asDocument });
    return { file: r.files[0], notes: r.notes };
  }
  async externals() { return this.mgr.externals(); }
  adopt(ref: string | undefined, opts: AdoptOptions = {}) { return this.mgr.adopt(ref, { ...opts, whenIdle: false }) as Promise<Session>; }
  usage() { return planUsage(); }
  async authStatus() { return authStatus(); }
  claudeVersion() { return claudeVersion(); }
  recap(id: string) { const s = this.mgr.get(id); return recapTranscript(s.transcriptPath, loadConfig().claudeCommand, loadConfig().telegram.friendlyModel ?? 'haiku'); }
  claudeUpdate() { return claudeUpdate(); }
  authLogin() { return authLoginStart(); }
  authCode(code: string) { return authLoginCode(code); }
  setMode(id: string, mode: string) { return this.mgr.setMode(id, mode); }
  setModel(id: string, model: string) { return this.mgr.setModel(id, model); }
  selfUpdate(opts: UpdateOptions = {}) { return selfUpdate({ ...opts, root: undefined }); }
  async resources() { return { ...(await readResources()), sessions: this.mgr.list().filter((s) => s.status !== 'exited').length }; }
  async peers(project?: string) { return this.mgr.peers(project); }
  async board(project?: string) { return this.mgr.board(project); }
  async mute(id: string, minutes: number) { return this.mgr.mute(id, minutes); }
  stopDuplicate(pid: number, id?: string) { return this.mgr.stopDuplicate(pid, id); }
  async relayIn(project: string, msg: BridgeMessage, origin: string) { return this.mgr.relayIn(project, msg, origin); }
  async relayFailed(project: string, msg: BridgeMessage, reason: string) { this.mgr.relayFailed(project, msg, reason); }
  async setRemotePeers(peers: (RemotePeer & { project: string })[]) { this.mgr.setRemotePeers(peers); }
}

export class RemoteNode implements NodeApi {
  readonly local = false;
  peer?: Peer;
  readonly cache = new Map<string, Session>();
  lastSeen?: string;
  address?: string;
  constructor(readonly machine: string) {}
  get online() { return !!this.peer && !this.peer.closed; }
  sessions() { return [...this.cache.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)); }
  private call<T>(m: string, a: unknown[], timeoutMs?: number): Promise<T> {
    if (!this.online) return Promise.reject(new Error(`machine ${this.machine} is offline`));
    return this.peer!.call<T>(m, a, timeoutMs);
  }
  projects() { return this.call<ProjectInfo[]>('projects', []); }
  tasks(project: string, id?: string) { return this.call<TaskInfo[]>('tasks', [project, id]); }
  setTaskStatus(project: string, id: string, status: string) { return this.call<TaskInfo>('setTaskStatus', [project, id, status]); }
  create(project: string, opts: NewSessionOptions = {}) { return this.call<CreatedSession>('create', [project, opts]); }
  async send(id: string, text: string) { await this.call('send', [id, text]); }
  async keys(id: string, keys: string[]) { await this.call('keys', [id, keys]); }
  async interrupt(id: string) { await this.call('interrupt', [id]); }
  screen(id: string, lines = 60) { return this.call<string>('screen', [id, lines]); }
  async kill(id: string) { await this.call('kill', [id]); }
  async resume(id: string) { await this.call('resume', [id]); }
  async trust(id: string) { await this.call('trust', [id]); }
  upload(id: string, name: string, data: Buffer | string) {
    return this.call<string>('upload', [id, name, Buffer.isBuffer(data) ? data.toString('base64') : data], 120_000);
  }
  libraryPull() { return this.call<PullSummary>('libraryPull', [], 11 * 60_000); }
  fetchFile(id: string, file: string, asDocument = false) {
    return this.call<{ file: OutFile; notes: string[] }>('fetchFile', [id, file, asDocument], 11 * 60_000);
  }
  externals() { return this.call<ExternalSession[]>('externals', []); }
  adopt(ref: string | undefined, opts: AdoptOptions = {}) { return this.call<Session>('adopt', [ref, opts], 60_000); }
  usage() { return this.call<PlanUsage>('usage', [], 30_000); }
  authStatus() { return this.call<AuthStatus>('authStatus', [], 40_000); }
  claudeVersion() { return this.call<string | undefined>('claudeVersion', [], 40_000); }
  recap(id: string) { return this.call<string>('recap', [id], 150_000); }
  claudeUpdate() { return this.call<ClaudeUpdateResult>('claudeUpdate', [], 6 * 60_000); }
  authLogin() { return this.call<LoginStart>('authLogin', [], 60_000); }
  authCode(code: string) { return this.call<LoginResult>('authCode', [code], 90_000); }
  resources() { return this.call<Resources>('resources', [], 30_000); }
  setMode(id: string, mode: string) { return this.call<Session>('setMode', [id, mode], 60_000); }
  setModel(id: string, model: string) { return this.call<Session>('setModel', [id, model], 60_000); }
  selfUpdate(opts: UpdateOptions = {}) { return this.call<UpdateResult>('selfUpdate', [opts], 30 * 60_000); }
  peers(project?: string) { return this.call<PeerInfo[]>('peers', [project]); }
  board(project?: string) { return this.call<BoardInfo>('board', [project]); }
  mute(id: string, minutes: number) { return this.call<{ id: string; until?: string }>('mute', [id, minutes]); }
  stopDuplicate(pid: number, id?: string) { return this.call<{ pid: number; id: string }>('stopDuplicate', [pid, id], 30_000); }
  relayIn(project: string, msg: BridgeMessage, origin: string) { return this.call<number>('relayIn', [project, msg, origin], msg.payload ? 5 * 60_000 : undefined); }
  async relayFailed(project: string, msg: BridgeMessage, reason: string) { await this.call('relayFailed', [project, msg, reason]); }
  async setRemotePeers(peers: (RemotePeer & { project: string })[]) { await this.call('setRemotePeers', [peers]); }
}

export interface FleetEvents {
  session: [FSession];
  removed: [FSession];
  reply: [FSession, string];
  notification: [FSession, { type?: string; message: string }];
  /** A session wrote to another through agent-bridge; ids in the message are on `machine`. */
  'peer-message': [string, PeerMessage];
  /** Claims taken or released in a project; ids are on `machine`. */
  'claim-event': [string, ClaimEvent];
  /** A second process runs the conversation of a session; id is on `machine`. */
  duplicate: [string, DuplicateEvent];
  /** A remote machine connected or disconnected. */
  machine: [NodeApi];
}

export type FleetDeliverHandler = (s: FSession, msg: OutMessage) => Promise<DeliveryResult>;

export type FleetPermissionHandler = (s: FSession, toolName: string, toolInput: any, signal?: AbortSignal, context?: string) => Promise<PermissionDecision | undefined>;

export class Fleet extends EventEmitter<FleetEvents> {
  readonly nodes = new Map<string, NodeApi>();
  permissionHandler?: FleetPermissionHandler;
  /** Set by the Telegram bot: sends a session's files/notes to its topic. */
  deliverHandler?: FleetDeliverHandler;

  private pushed = new Map<string, string>();
  private pushTimer?: NodeJS.Timeout;

  constructor(readonly localMachine: string, refreshMs = 60_000) {
    super();
    // the nodes ignore a remote-peers list that is not re-confirmed within ~2 minutes
    const refresh = setInterval(() => { this.pushed.clear(); void this.pushRemotePeers(); }, refreshMs);
    refresh.unref();
    // every machine's list_peers should know the project's sessions elsewhere: refresh (debounced) when sessions or machines change
    const later = () => { clearTimeout(this.pushTimer); this.pushTimer = setTimeout(() => void this.pushRemotePeers(), 500); this.pushTimer.unref(); };
    this.on('session', later);
    this.on('removed', later);
    this.on('machine', (n) => { this.pushed.delete(n.machine); later(); }); // a reconnected node may have restarted: push again
  }

  /** Send each online machine the live sessions of the OTHER machines (changed lists only). */
  async pushRemotePeers(): Promise<void> {
    const online = [...this.nodes.values()].filter((n) => n.online);
    for (const k of this.pushed.keys()) if (!online.some((n) => n.machine === k)) this.pushed.delete(k);
    await Promise.all(online.map(async (n) => {
      const peers = online.filter((o) => o.machine !== n.machine).flatMap((o) => o.sessions()
        .filter((s) => s.status !== 'exited')
        .map((s) => ({ name: bridgeName(s.id), project: s.project, machine: o.machine, title: oneLine(s.title ?? '', 80), status: s.status, updatedAt: s.updatedAt })));
      const sig = JSON.stringify(peers.map(({ updatedAt: _u, ...p }) => p));
      if (this.pushed.get(n.machine) === sig) return;
      this.pushed.set(n.machine, sig);
      try { await n.setRemotePeers(peers); } catch (e: any) { console.log(new Date().toISOString(), `remote peers for ${n.machine}: ${e.message}`); }
    }));
  }

  /**
   * A mailbox line `msg` of `project` written on machine `from` addresses a peer elsewhere. Forward it to every OTHER online
   * machine that runs the project: only the owner of claude-<id> for a direct message, all of them for a broadcast. The
   * receiving node dedups by id and writes it with origin = `from` (never trusted from the payload). Each remote recipient's
   * topic gets its mirror line here, since the receiver's watcher stays silent for relayed lines.
   */
  relay(from: string, project: string, msg: BridgeMessage): void {
    if (!msg || msg.origin) return; // already relayed once: never again
    const to = String(msg.to).toLowerCase();
    const id = sessionIdOfPeer(to);
    for (const n of this.nodes.values()) {
      if (n.machine === from) continue;
      const rcpt = n.sessions().filter((s) => s.project === project && s.status !== 'exited' && (isBroadcast(to) || s.id.toLowerCase() === id));
      if (!rcpt.length) continue;
      if (!n.online) { this.relayFailed(from, project, msg, `machine ${n.machine} is offline`); continue; }
      n.relayIn(project, msg, from).then((count) => {
        const clip = msg.attach?.length ? ` 📎 ${msg.attach.length} file/folder(s)` : '';
        if (count) this.emit('peer-message', n.machine, { from: String(msg.from), to: String(msg.to), body: oneLine(msg.body, 300) + clip, project, toIds: rcpt.map((s) => s.id) });
      }).catch((e) => this.relayFailed(from, project, msg, `${n.machine}: ${e.message}`));
    }
  }

  /**
   * Update cchub everywhere: the other machines first (each restarts itself), this machine last without
   * restarting, so the caller can report before it restarts (see scheduleRestart).
   */
  async updateAll(opts: { force?: boolean } = {}): Promise<UpdateResult[]> {
    const remote = [...this.nodes.values()].filter((n) => !n.local);
    const results = await Promise.all(remote.map(async (n): Promise<UpdateResult> => {
      if (!n.online) return { machine: n.machine, error: 'offline' };
      try { return { ...(await n.selfUpdate({ restart: true, force: opts.force })), machine: n.machine }; }
      catch (e: any) {
        return { machine: n.machine, error: /unknown method/.test(e.message) ? 'cchub there is too old to update itself; once, on that machine: git pull && npm run build, then restart the daemon' : e.message };
      }
    }));
    const local = [...this.nodes.values()].find((n) => n.local);
    if (local) results.push({ ...(await local.selfUpdate({ restart: false, force: opts.force })), machine: local.machine });
    return results;
  }

  /** Tell the sender's machine that a relay failed (best effort: if that machine is gone too, only the log remains). */
  private relayFailed(from: string, project: string, msg: BridgeMessage, reason: string): void {
    console.log(new Date().toISOString(), `relay ${msg.id} from ${from} not delivered: ${reason}`);
    const origin = this.nodes.get(from);
    if (!origin?.online) return;
    origin.relayFailed(project, { ...msg, payload: undefined }, reason).catch((e) => console.log(new Date().toISOString(), `relay failure notice to ${from} failed: ${e.message}`));
  }

  add<T extends NodeApi>(n: T): T { this.nodes.set(n.machine, n); return n; }
  /** Close a remote machine's live link (its token was revoked or replaced); it must reconnect with a valid token. */
  disconnect(machine: string): boolean {
    const n = this.nodes.get(machine);
    if (!(n instanceof RemoteNode) || !n.peer) return false;
    n.peer.ws.terminate();
    return true;
  }
  /** Forget a remote machine (revoked): close its link and remove it from the fleet. */
  drop(machine: string): void {
    const n = this.nodes.get(machine);
    if (!(n instanceof RemoteNode)) return;
    this.disconnect(machine);
    this.nodes.delete(machine);
    this.emit('machine', n);
  }

  node(machine: string): NodeApi {
    const n = this.nodes.get(machine);
    if (!n) throw new Error(`unknown machine ${machine}`);
    return n;
  }

  all(): FSession[] {
    return [...this.nodes.values()].flatMap((n) => n.sessions().map((s) => ({ ...s, machine: n.machine })));
  }

  find(key: string): FSession | undefined {
    const { machine, id } = splitKey(key);
    const n = this.nodes.get(machine);
    const s = n?.sessions().find((x) => x.id === id);
    return s && { ...s, machine };
  }

  /**
   * Library changed on the remote (pushed by machine `from`): every other online machine pulls.
   * The pushing machine already has the change.
   */
  async syncLibrary(from?: string): Promise<PullSummary[]> {
    const targets = [...this.nodes.values()].filter((n) => n.machine !== from);
    return Promise.all(targets.map(async (n): Promise<PullSummary> => {
      if (!n.online) return { machine: n.machine, ok: false, summary: 'offline (run cchub library pull there later)', output: '' };
      try { return { ...(await n.libraryPull()), machine: n.machine }; }
      catch (e: any) { return { machine: n.machine, ok: false, summary: e.message, output: '' }; }
    }));
  }

  deliver(s: FSession, msg: OutMessage): Promise<DeliveryResult> {
    if (!this.deliverHandler) return Promise.reject(new Error('the Telegram bot is not running on the hub'));
    return this.deliverHandler(s, msg);
  }

  /** Register this daemon's own sessions and route their events through the fleet. */
  attachLocal(mgr: SessionManager): LocalNode {
    const n = this.add(new LocalNode(this.localMachine, mgr));
    mgr.setRemotePeers([]); // clear a list left by an earlier run
    const tag = (s: Session): FSession => ({ ...s, machine: this.localMachine });
    mgr.on('session', (s) => this.emit('session', tag(s)));
    mgr.on('removed', (s) => this.emit('removed', tag(s)));
    mgr.on('reply', (s, t) => this.emit('reply', tag(s), t));
    mgr.on('notification', (s, x) => this.emit('notification', tag(s), x));
    mgr.on('peer-message', (m) => this.emit('peer-message', this.localMachine, m));
    mgr.on('claim-event', (e) => this.emit('claim-event', this.localMachine, e));
    mgr.on('duplicate', (e) => this.emit('duplicate', this.localMachine, e));
    mgr.on('relay', (e: RelayEvent) => this.relay(this.localMachine, e.project, e.msg));
    mgr.permissionHandler = (s, tool, input, signal, context) => this.permissionHandler ? this.permissionHandler(tag(s), tool, input, signal, context) : Promise.resolve(undefined);
    mgr.deliverHandler = (s, msg) => this.deliver(tag(s), msg);
    return n;
  }
}
