/**
 * Claude sessions = windows in a dedicated tmux server (`tmux -L cchub`).
 * One tmux session per project, one window per Claude session. The daemon is the
 * only writer of sessions.json; status comes from Claude hooks, not screen scraping.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.js';
import { isDir, readJson, writeJson } from './fsutil.js';
import { run } from './exec.js';
import { findProject } from './registry.js';
import type { HubConfig } from './config.js';

export type SessionStatus = 'starting' | 'idle' | 'working' | 'waiting' | 'exited';

export interface Session {
  id: string;
  project: string;
  title: string;
  cwd: string;
  /** tmux target "project:window" */
  target: string;
  worktree?: { repo: string; branch: string };
  status: SessionStatus;
  /** Claude's own session id (for --resume). */
  claudeSessionId?: string;
  transcriptPath?: string;
  lastMessage?: string;
  lastPrompt?: string;
  waitingFor?: string;
  createdAt: string;
  updatedAt: string;
}

const sessionsFile = () => path.join(paths.home, 'sessions.json');
export const bridgeSettingsFile = () => path.join(paths.home, 'bridge-settings.json');

export function loadSessions(): Session[] {
  return readJson<{ sessions: Session[] }>(sessionsFile(), { sessions: [] }).sessions;
}

export function saveSessions(list: Session[]): void {
  writeJson(sessionsFile(), { sessions: list });
}

/** tmux names can't contain '.' or ':' */
export function tmuxName(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, '-');
}

export class Tmux {
  constructor(private socket: string) {}

  run(...args: string[]) {
    return run('tmux', ['-L', this.socket, ...args]);
  }

  ok(...args: string[]): string {
    const r = this.run(...args);
    if (r.code !== 0) throw new Error(`tmux ${args[0]} failed: ${r.stderr.trim()}`);
    return r.stdout;
  }

  hasSession(name: string): boolean {
    return this.run('has-session', '-t', `=${name}`).code === 0;
  }

  /** Live windows as "session:window" -> pane pid / dead flag. */
  windows(): Map<string, { dead: boolean; command: string }> {
    const r = this.run('list-windows', '-a', '-F', '#{session_name}:#{window_name}\t#{pane_dead}\t#{pane_current_command}');
    const out = new Map<string, { dead: boolean; command: string }>();
    if (r.code !== 0) return out; // no server running
    for (const line of r.stdout.split('\n').filter(Boolean)) {
      const [t, dead, cmd] = line.split('\t');
      out.set(t, { dead: dead === '1', command: cmd });
    }
    return out;
  }

  newWindow(session: string, window: string, cwd: string, env: Record<string, string>, command: string[]): void {
    const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    if (!this.hasSession(session)) {
      this.ok('new-session', '-d', '-s', session, '-n', window, '-c', cwd, '-x', '200', '-y', '50', ...envArgs, ...command);
      // keep panes around after exit so the last screen can still be read
      this.run('set-option', '-t', session, 'remain-on-exit', 'on');
      this.run('set-option', '-t', session, 'history-limit', '20000');
      this.run('set-option', '-g', 'focus-events', 'on');
    } else {
      this.ok('new-window', '-d', '-t', `=${session}:`, '-n', window, '-c', cwd, ...envArgs, ...command);
    }
  }

  /** Paste text as one bracketed paste, then press Enter. */
  async sendText(target: string, text: string, submit = true): Promise<void> {
    const buf = `cchub-${crypto.randomBytes(4).toString('hex')}`;
    this.ok('set-buffer', '-b', buf, '--', text);
    this.ok('paste-buffer', '-p', '-d', '-b', buf, '-t', target);
    if (submit) {
      await new Promise((r) => setTimeout(r, 300));
      this.ok('send-keys', '-t', target, 'Enter');
    }
  }

  sendKeys(target: string, ...keys: string[]): void {
    this.ok('send-keys', '-t', target, ...keys);
  }

  capture(target: string, lines = 60): string {
    return this.ok('capture-pane', '-p', '-J', '-t', target, '-S', `-${lines}`).replace(/\s+$/, '');
  }

  killWindow(target: string): void {
    this.run('kill-window', '-t', target);
  }
}

/** Parse a simple .env (KEY=VALUE, optional quotes, # comments). */
export function parseEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

/**
 * Script run by every bridge hook: forwards the hook JSON to the daemon and prints the
 * daemon's answer (used for PermissionRequest decisions). Fails open: if the daemon is
 * down Claude just continues. (HTTP-type hooks are not delivered for SessionStart.)
 */
const HOOK_SCRIPT = `#!/usr/bin/env node
// Generated by CCHub. Forwards Claude hook events to the CCHub daemon.
const [event, timeoutSec] = process.argv.slice(2);
const { CCHUB_SESSION: sid, CCHUB_TOKEN: token, CCHUB_PORT: port } = process.env;
let data = '';
process.stdin.on('data', (c) => (data += c));
process.stdin.on('end', async () => {
  if (!sid || !token || !port) return;
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/hook/' + event, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'x-cchub-session': sid, 'content-type': 'application/json' },
      body: data || '{}',
      signal: AbortSignal.timeout(Number(timeoutSec || 5) * 1000),
    });
    const out = await res.json();
    if (out && Object.keys(out).length) process.stdout.write(JSON.stringify(out));
  } catch {}
});
`;

export const hookScriptFile = () => path.join(paths.home, 'bin', 'hook.mjs');

/** Hook config passed to Claude with --settings: every event is forwarded to the daemon. */
export function writeBridgeSettings(cfg: HubConfig): string {
  fs.mkdirSync(path.dirname(hookScriptFile()), { recursive: true });
  fs.writeFileSync(hookScriptFile(), HOOK_SCRIPT, { mode: 0o755 });
  const hook = (event: string, timeout: number) => [{
    hooks: [{ type: 'command', command: process.execPath, args: [hookScriptFile(), event, String(timeout)], timeout: timeout + 2 }],
  }];
  const settings = {
    hooks: {
      SessionStart: hook('SessionStart', 5),
      UserPromptSubmit: hook('UserPromptSubmit', 5),
      Notification: hook('Notification', 5),
      Stop: hook('Stop', 5),
      SessionEnd: hook('SessionEnd', 5),
      // Held open by the daemon while waiting for a remote Allow/Deny (Telegram).
      PermissionRequest: hook('PermissionRequest', cfg.telegram.permissionTimeout + 10),
    },
  };
  writeJson(bridgeSettingsFile(), settings);
  return bridgeSettingsFile();
}

export interface NewSessionOptions {
  title?: string;
  worktree?: boolean;
  /** Resume a previous Claude conversation. */
  resume?: string;
  /** Extra args for claude, e.g. ["--model", "opus"] */
  claudeArgs?: string[];
  /** Reuse an id (resume keeps the id so clients/topics stay mapped). */
  id?: string;
  /** Run in this dir instead of the project root (e.g. an existing worktree). */
  cwd?: string;
}

export function newSessionId(): string {
  return crypto.randomBytes(3).toString('hex');
}

/** Create a git worktree for the session under ~/.cchub/worktrees/<project>/<id>. */
export function createWorktree(repo: string, project: string, id: string): { dir: string; branch: string } {
  if (run('git', ['-C', repo, 'rev-parse', '--is-inside-work-tree']).code !== 0) {
    throw new Error(`${repo} is not a git repository; --worktree needs one`);
  }
  const dir = path.join(paths.home, 'worktrees', tmuxName(project), id);
  const branch = `cchub/${id}`;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const r = run('git', ['-C', repo, 'worktree', 'add', '-b', branch, dir]);
  if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim()}`);
  return { dir, branch };
}

export function removeWorktree(repo: string, dir: string): void {
  run('git', ['-C', repo, 'worktree', 'remove', '--force', dir]);
}

export function launchSession(cfg: HubConfig, tmux: Tmux, projectName: string, opts: NewSessionOptions = {}): Session {
  const project = findProject(projectName);
  if (!project) throw new Error(`unknown project "${projectName}" (cchub project ls)`);
  if (!isDir(project.path)) throw new Error(`project folder missing: ${project.path}`);
  const id = opts.id ?? newSessionId();
  let cwd = opts.cwd ?? project.path;
  let worktree: Session['worktree'];
  if (opts.worktree) {
    const wt = createWorktree(project.path, project.name, id);
    cwd = wt.dir;
    worktree = { repo: project.path, branch: wt.branch };
  }
  const settingsFile = writeBridgeSettings(cfg);
  const env = {
    ...parseEnvFile(path.join(project.path, '.env')),
    CCHUB_SESSION: id,
    CCHUB_TOKEN: cfg.token,
    CCHUB_PORT: String(cfg.port),
    CCHUB_PROJECT: project.name,
  };
  const cmd = [cfg.claudeCommand, '--settings', settingsFile, ...(opts.resume ? ['--resume', opts.resume] : []), ...(opts.claudeArgs ?? [])];
  const tSession = tmuxName(project.name);
  const window = `s-${id}`; // non-numeric so tmux never reads it as a window index
  tmux.newWindow(tSession, window, cwd, env, cmd);
  const now = new Date().toISOString();
  return {
    id, project: project.name, title: opts.title ?? `${project.name} #${id}`, cwd, target: `=${tSession}:${window}`,
    worktree, status: 'starting', claudeSessionId: opts.resume, createdAt: now, updatedAt: now,
  };
}
