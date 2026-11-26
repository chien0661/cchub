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

/** One line of messages.jsonl. `to` is a peer name, "all" or "*". */
export interface BridgeMessage { id: string; ts: string; from: string; to: string; type?: string; body: string; thread?: string }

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
    const p = readJson<any>(path.join(dir, f), null);
    if (!p?.name) continue;
    let alive = false;
    if (p.pid) try { process.kill(p.pid, 0); alive = true; } catch (e: any) { alive = e.code === 'EPERM'; }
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
