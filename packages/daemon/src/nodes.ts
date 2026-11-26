/**
 * A Fleet is every machine the Telegram bot controls. Each machine is a NodeApi:
 *  - LocalNode wraps this daemon's SessionManager
 *  - RemoteNode proxies a node connected to the hub over a WebSocket (see hub.ts / link.ts)
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { listProjects, paths, type ExternalSession, type NewSessionOptions, type Session } from '@cchub/core';
import type { BoardInfo, ClaimEvent, PeerInfo, PeerMessage } from './bridge.js';
import type { AdoptOptions, PermissionDecision, SessionManager } from './manager.js';
import type { Peer } from './rpc.js';
import { runLibraryPull, type PullSummary } from './libsync.js';
import { planUsage, type PlanUsage } from './usage.js';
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
  create(project: string, opts?: NewSessionOptions): Promise<Session>;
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
  /** Claude plan usage of the account logged in on that machine. */
  usage(): Promise<PlanUsage>;
  /** Sessions (and other agent-bridge peers) of a project on that machine. */
  peers(project?: string): Promise<PeerInfo[]>;
  /** Peers and active claims of a project on that machine. */
  board(project?: string): Promise<BoardInfo>;
  /** Stop peer-message nudges to a session for `minutes` (0 = unmute). */
  mute(id: string, minutes: number): Promise<{ id: string; until?: string }>;
}

/** Methods a hub may invoke on a node over the link. */
export const NODE_METHODS = ['projects', 'create', 'send', 'keys', 'interrupt', 'screen', 'kill', 'resume', 'trust', 'upload', 'libraryPull', 'fetchFile', 'externals', 'adopt', 'usage', 'peers', 'board', 'mute'] as const;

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
  async peers(project?: string) { return this.mgr.peers(project); }
  async board(project?: string) { return this.mgr.board(project); }
  async mute(id: string, minutes: number) { return this.mgr.mute(id, minutes); }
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
  create(project: string, opts: NewSessionOptions = {}) { return this.call<Session>('create', [project, opts]); }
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
  peers(project?: string) { return this.call<PeerInfo[]>('peers', [project]); }
  board(project?: string) { return this.call<BoardInfo>('board', [project]); }
  mute(id: string, minutes: number) { return this.call<{ id: string; until?: string }>('mute', [id, minutes]); }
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
  /** A remote machine connected or disconnected. */
  machine: [NodeApi];
}

export type FleetDeliverHandler = (s: FSession, msg: OutMessage) => Promise<DeliveryResult>;

export type FleetPermissionHandler = (s: FSession, toolName: string, toolInput: any) => Promise<PermissionDecision | undefined>;

export class Fleet extends EventEmitter<FleetEvents> {
  readonly nodes = new Map<string, NodeApi>();
  permissionHandler?: FleetPermissionHandler;
  /** Set by the Telegram bot: sends a session's files/notes to its topic. */
  deliverHandler?: FleetDeliverHandler;

  constructor(readonly localMachine: string) { super(); }

  add<T extends NodeApi>(n: T): T { this.nodes.set(n.machine, n); return n; }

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
    const tag = (s: Session): FSession => ({ ...s, machine: this.localMachine });
    mgr.on('session', (s) => this.emit('session', tag(s)));
    mgr.on('removed', (s) => this.emit('removed', tag(s)));
    mgr.on('reply', (s, t) => this.emit('reply', tag(s), t));
    mgr.on('notification', (s, x) => this.emit('notification', tag(s), x));
    mgr.on('peer-message', (m) => this.emit('peer-message', this.localMachine, m));
    mgr.on('claim-event', (e) => this.emit('claim-event', this.localMachine, e));
    mgr.permissionHandler = (s, tool, input) => this.permissionHandler ? this.permissionHandler(tag(s), tool, input) : Promise.resolve(undefined);
    mgr.deliverHandler = (s, msg) => this.deliver(tag(s), msg);
    return n;
  }
}
