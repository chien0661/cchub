/**
 * Glue to the library's agent-bridge MCP server (a per-project mailbox in <root>/.agent-bridge).
 * We reuse its file formats as they are: messages.jsonl (append-only), peers/<name>.json, locks.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.js';
import { readJson, writeJson } from './fsutil.js';
import { run } from './exec.js';
import { findProject } from './registry.js';
import type { Session } from './sessions.js';

export const bridgeMcpFile = () => path.join(paths.home, 'bridge-mcp.json');
export const bridgeServerFile = () => path.join(paths.mcpServers, 'agent-bridge-server', 'index.js');
/** Normalize/overlap rules shared by the server and the edit-warning hook (agent-bridge >= 1.1). Override: CCHUB_BRIDGE_CLAIMS. */
export const bridgeClaimsModule = () => process.env.CCHUB_BRIDGE_CLAIMS || path.join(path.dirname(bridgeServerFile()), 'claims.mjs');

/** One line of messages.jsonl. `to` is a peer name, "all" or "*". */
export interface BridgeMessage { id: string; ts: string; from: string; to: string; type?: string; body: string; thread?: string; reply_to?: string; files?: string[]; /** Files/folders sent with the message: copies are in .agent-bridge/inbox/<id>/ (agent-bridge 1.3). */ attach?: string[]; /** Attachment bytes while the fleet relays the line (never written to the mailbox). */ payload?: Attachment[]; task?: string; /** Machine the line came from (set by the fleet relay; such lines are never forwarded again). */ origin?: string }

export interface Attachment { path: string; /** base64 */ data: string }

export const MAX_ATTACH_BYTES = 50 * 1024 * 1024;
export const MAX_ATTACH_FILES = 500;
export function inboxDir(root: string, id: string): string {
  if (!/^[\w-]{1,64}$/.test(String(id))) throw new Error('bad message id for attachments');
  return path.join(bridgeDir(root), 'inbox', id);
}

/** A relative path that stays inside its folder (no "..", not absolute, no empty or NUL parts). */
export function safeRelPath(p: string): boolean {
  if (typeof p !== 'string' || !p || p.length > 500 || p.includes('\0') || p.includes('\\') || path.isAbsolute(p)) return false;
  return p.split('/').every((part) => part && part !== '.' && part !== '..');
}

/** The snapshot agent-bridge made for message `id`, as relayable attachments. Throws over the limits or when it is missing. */
export function readAttachments(root: string, id: string): Attachment[] {
  const base = inboxDir(root, id);
  if (!fs.existsSync(base)) throw new Error('attachments are missing (inbox folder gone)');
  const out: Attachment[] = [];
  let bytes = 0;
  const walk = (rel: string) => {
    const abs = rel ? path.join(base, rel) : base;
    const st = fs.lstatSync(abs);
    if (st.isDirectory()) { for (const n of fs.readdirSync(abs).sort()) walk(rel ? `${rel}/${n}` : n); return; }
    if (!st.isFile()) return;
    bytes += st.size;
    if (bytes > MAX_ATTACH_BYTES || out.length >= MAX_ATTACH_FILES) throw new Error(`attachments over ${MAX_ATTACH_BYTES >> 20} MB / ${MAX_ATTACH_FILES} files`);
    out.push({ path: rel, data: fs.readFileSync(abs).toString('base64') });
  };
  walk('');
  return out;
}

/** Write relayed attachments of message `id` into this checkout's inbox. Refuses unsafe paths and oversized payloads. */
export function writeAttachments(root: string, id: string, files: Attachment[]): number {
  if (!Array.isArray(files) || files.length > MAX_ATTACH_FILES) throw new Error('bad attachments');
  let bytes = 0;
  for (const f of files) {
    if (!f || !safeRelPath(f.path) || typeof f.data !== 'string') throw new Error(`bad attachment path ${String(f?.path).slice(0, 80)}`);
    bytes += Math.floor(f.data.length * 3 / 4);
  }
  if (bytes > MAX_ATTACH_BYTES + 4096) throw new Error('attachments too large');
  const base = inboxDir(root, id);
  for (const f of files) {
    const to = path.join(base, f.path);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, Buffer.from(f.data, 'base64'));
  }
  return files.length;
}

/** Remove inbox folders older than `days`; returns how many. */
export function pruneInbox(root: string, days = 14, now = Date.now()): number {
  const dir = path.join(bridgeDir(root), 'inbox');
  let n = 0;
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    const p = path.join(dir, name);
    try { if (now - fs.statSync(p).mtimeMs > days * 86_400_000) { fs.rmSync(p, { recursive: true, force: true }); n++; } } catch { /* raced */ }
  }
  return n;
}

/** Peer name agent-bridge derives from AGENT_NAME=claude + AGENT_TAG=<session id>. */
export const bridgeName = (sessionId: string) => `claude-${sessionId}`.toLowerCase();
/** Session id behind a `claude-<id>` peer name (undefined for opencode, plain `claude`, ...). */
export const sessionIdOfPeer = (name: string) => /^claude-(.+)$/i.exec(name)?.[1]?.toLowerCase();
export const isBroadcast = (to: string) => to === '*' || to === 'all';

export const bridgeDir = (root: string) => path.join(root, '.agent-bridge');
export const mailboxFile = (root: string) => path.join(bridgeDir(root), 'messages.jsonl');

/** Folder whose mailbox the session shares: the main repo, also for worktree sessions. */
export function sessionRoot(s: Pick<Session, 'project' | 'cwd' | 'worktree'>): string {
  return s.worktree?.repo ?? findProject(s.project)?.path ?? s.cwd;
}

/**
 * Write ~/.cchub/bridge-mcp.json for `claude --mcp-config`. Identity (AGENT_NAME, AGENT_TAG,
 * AGENT_BRIDGE_DIR) comes from each session's environment, so one file serves all sessions.
 * Absolute node path: the session's PATH may not have the daemon's node (nvm).
 * Returns undefined (and removes a stale file) when the library has no agent-bridge server.
 */
export function writeBridgeMcp(): string | undefined {
  const file = bridgeMcpFile();
  if (!fs.existsSync(bridgeServerFile())) { fs.rmSync(file, { force: true }); return undefined; }
  writeJson(file, { mcpServers: { 'agent-bridge': { command: process.execPath, args: [bridgeServerFile()] } } });
  return file;
}

/** New complete lines after byte `offset` (a partial last line waits for its newline). A shrunk file restarts at 0. */
export function readMailbox(file: string, offset: number): { msgs: BridgeMessage[]; offset: number } {
  let size: number;
  try { size = fs.statSync(file).size; } catch { return { msgs: [], offset }; }
  if (size < offset) offset = 0;
  if (size === offset) return { msgs: [], offset };
  const fd = fs.openSync(file, 'r');
  let buf: Buffer;
  try { buf = Buffer.alloc(size - offset); fs.readSync(fd, buf, 0, buf.length, offset); } finally { fs.closeSync(fd); }
  const end = buf.lastIndexOf(10) + 1; // bytes up to the last newline
  const msgs: BridgeMessage[] = [];
  for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
    try {
      const m = JSON.parse(line);
      if (m && typeof m.from === 'string' && typeof m.to === 'string' && typeof m.body === 'string') msgs.push(m);
    } catch { /* blank or damaged line */ }
  }
  return { msgs, offset: offset + end };
}

/**
 * Messages `name` has not read yet, counted exactly like agent-bridge's read_inbox (cursor = number
 * of parsed lines already read). Lets the daemon skip a nudge for mail Claude already took with
 * wait_for_message or read_inbox.
 */
export function unreadCount(root: string, name: string): number {
  let lines: string[];
  try { lines = fs.readFileSync(mailboxFile(root), 'utf8').split('\n').filter(Boolean); } catch { return 0; }
  const all = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as BridgeMessage[];
  let off = 0;
  try { off = JSON.parse(fs.readFileSync(path.join(bridgeDir(root), `cursor-${name}.json`), 'utf8')).offset || 0; } catch { /* never read */ }
  return all.slice(off).filter((m) => m.to === name || (isBroadcast(m.to) && m.from !== name)).length;
}

export const mailboxSize = (file: string): number => { try { return fs.statSync(file).size; } catch { return 0; } };

export interface BridgePeer { name: string; role?: string; label?: string; pid?: number; alive: boolean; lastSeen?: string }

/** Peers registered in a project's mailbox (agent-bridge heartbeats; `alive` = its process still exists). */
export function readPeers(root: string): BridgePeer[] {
  const dir = path.join(bridgeDir(root), 'peers');
  let files: string[];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; }
  const out: BridgePeer[] = [];
  for (const f of files) {
    // a half-written or zero-filled peer file (crash mid-write) must not take the daemon down: skip it
    let p: any;
    try { p = readJson<any>(path.join(dir, f), null); } catch { continue; }
    if (!p?.name) continue;
    let alive = false;
    if (p.pid) try { process.kill(p.pid, 0); alive = true; } catch (e: any) { alive = e.code === 'EPERM'; }
    // same rule as agent-bridge: no heartbeat for 3 min = dead, even if the pid now belongs to another program
    if (alive && p.last_seen && Date.now() - Date.parse(p.last_seen) > 3 * 60_000) alive = false;
    out.push({ name: p.name, role: p.role, label: p.label, pid: p.pid, alive, lastSeen: p.last_seen });
  }
  return out;
}

/**
 * Keep `.agent-bridge/` out of `git add -A` in a project repo without touching its .gitignore:
 * one line in <git-common-dir>/info/exclude (the common dir, so worktrees are covered). Idempotent.
 */
export function ensureBridgeIgnored(root: string): void {
  let r;
  try { r = run('git', ['-C', root, 'rev-parse', '--git-common-dir']); } catch { return; }
  if (r.code !== 0) return; // not a git repo
  const file = path.join(path.resolve(root, r.stdout.trim()), 'info', 'exclude');
  try {
    const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (cur.split('\n').some((l) => l.trim() === '.agent-bridge/')) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}.agent-bridge/\n`);
  } catch { /* read-only repo: the bridge still works */ }
}

/** A claim in locks.json (a file/dir path relative to the owner's checkout root, or a `resource:<name>` key). */
export interface BridgeClaim { path: string; owner: string; task?: string; ts?: string; expires: string }

const readLocks = (file: string): BridgeClaim[] => { try { return readJson<{ claims?: BridgeClaim[] }>(file, {}).claims ?? []; } catch { return []; } };

/** Every claim in locks.json, also expired ones and those of dead owners. */
export const readRawClaims = (root: string): BridgeClaim[] => readLocks(locksFile(root));

export const locksFile = (root: string) => path.join(bridgeDir(root), 'locks.json');

/** Claims that still count: not expired and the owner's process is alive (same rule as agent-bridge's validClaim). */
export function readClaims(root: string): BridgeClaim[] {
  const alive = new Map(readPeers(root).map((p) => [p.name, p.alive]));
  const all = readLocks(locksFile(root));
  return all.filter((c) => c && typeof c.path === 'string' && typeof c.owner === 'string' && Date.parse(c.expires) > Date.now() && alive.get(c.owner));
}

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Remove every claim of `owner` from a project's locks.json, under agent-bridge's own lock
 * (`locks.json.lock`, created O_EXCL, stale after 5 s) so a running server's read-modify-write is not
 * interleaved. Returns how many claims went. Never throws: a stuck lock only means the claims lapse
 * on their own (owner dead => invalid at once).
 */
export function releaseClaims(root: string, owner: string): number {
  const file = locksFile(root);
  if (!fs.existsSync(file)) return 0;
  const lf = file + '.lock';
  let got = false;
  for (let i = 0; i < 100 && !got; i++) {
    try { fs.writeFileSync(lf, String(process.pid), { flag: 'wx' }); got = true; }
    catch { try { if (Date.now() - fs.statSync(lf).mtimeMs > 5000) fs.unlinkSync(lf); } catch { /* raced */ } sleepSync(20); }
  }
  if (!got) return 0;
  try {
    const claims = readLocks(file);
    const keep = claims.filter((c) => c.owner !== owner);
    if (keep.length !== claims.length) fs.writeFileSync(file, JSON.stringify({ claims: keep }, null, 1));
    return claims.length - keep.length;
  } catch { return 0; } finally { try { fs.unlinkSync(lf); } catch { /* gone */ } }
}


/** Append one JSON line to a project's mailbox, the way agent-bridge's send_message does (one O_APPEND write). */
export function appendMailbox(root: string, msg: BridgeMessage): void {
  fs.mkdirSync(bridgeDir(root), { recursive: true });
  fs.appendFileSync(mailboxFile(root), JSON.stringify(msg) + '\n');
}

/** Ids of the messages in the last `bytes` of a mailbox (for relay dedup after a restart). */
export function recentMailboxIds(root: string, bytes = 256 * 1024): string[] {
  const file = mailboxFile(root);
  let size: number;
  try { size = fs.statSync(file).size; } catch { return []; }
  const start = Math.max(0, size - bytes);
  const fd = fs.openSync(file, 'r');
  let text: string;
  try { const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start); text = buf.toString('utf8'); } finally { fs.closeSync(fd); }
  const ids: string[] = [];
  for (const line of text.split('\n').slice(start ? 1 : 0)) { try { const id = JSON.parse(line)?.id; if (typeof id === 'string') ids.push(id); } catch { /* partial line */ } }
  return ids;
}

/** A session of the same project on another machine, as agent-bridge's list_peers shows it. */
export interface RemotePeer { name: string; machine: string; title?: string; status?: string; updatedAt: string }
export const remotePeersFile = (root: string) => path.join(bridgeDir(root), 'remote-peers.json');

export function readRemotePeers(root: string): RemotePeer[] {
  const j = readJson<{ peers?: RemotePeer[] }>(remotePeersFile(root), {});
  return Array.isArray(j.peers) ? j.peers : [];
}

/** Remote peers older than this are ignored by agent-bridge (the hub refreshes the push at least every minute while linked). */
export const REMOTE_PEERS_TTL_MS = 2 * 60_000;

/**
 * Write remote-peers.json atomically (tmp + rename: the MCP server reads it on every call). `pushedAt` is when the hub last
 * confirmed the list (agent-bridge ignores the file once it is older than REMOTE_PEERS_TTL_MS). Skips an identical write.
 */
export function writeRemotePeers(root: string, peers: RemotePeer[], pushedAt: string = new Date().toISOString()): boolean {
  const strip = (l: RemotePeer[]) => JSON.stringify(l.map(({ updatedAt: _u, ...p }) => p));
  const file = remotePeersFile(root);
  if (fs.existsSync(file)) {
    const cur = readJson<{ pushedAt?: string }>(file, {});
    if (strip(readRemotePeers(root)) === strip(peers) && (cur.pushedAt === pushedAt || !peers.length)) return false;
  } else if (!peers.length) return false;
  fs.mkdirSync(bridgeDir(root), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ pushedAt, peers }, null, 1));
  fs.renameSync(tmp, file);
  return true;
}

/** Git toplevel (real path) and current branch of a folder; undefined outside a repo or on a detached HEAD. */
export function gitCheckout(dir: string): { top: string; branch: string } | undefined {
  try {
    const t = run('git', ['-C', dir, 'rev-parse', '--show-toplevel']);
    if (t.code !== 0) return undefined;
    const b = run('git', ['-C', dir, 'symbolic-ref', '--short', '-q', 'HEAD']); // works before the first commit too
    if (b.code !== 0 || !b.stdout.trim()) return undefined;
    return { top: fs.realpathSync(t.stdout.trim()), branch: b.stdout.trim() };
  } catch { return undefined; }
}
