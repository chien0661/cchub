/**
 * Claude sessions = windows in a dedicated tmux server (`tmux -L cchub`).
 * One tmux session per project, one window per Claude session. The daemon is the
 * only writer of sessions.json; status comes from Claude hooks, not screen scraping.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MARKETPLACE_NAME, paths } from './paths.js';
import { isDir, mergeSettings, readJson, writeJson } from './fsutil.js';
import { run } from './exec.js';
import { isWin, muxBinary, posixPath } from './platform.js';
import { findProject, listProjects } from './registry.js';
import { questionTimeout, type HubConfig } from './config.js';
import { bridgeClaimsModule, bridgeDir, ensureBridgeIgnored, writeBridgeMcp } from './bridge.js';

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
  /** Set when the window died without Claude ending the session (killed, e.g. out of memory). */
  lostAt?: string;
  /** Claude's --permission-mode at launch; kept across resume / reload. */
  permissionMode?: string;
  /** Claude's --model at launch (alias like opus/sonnet or a full id); kept across resume / reload. */
  model?: string;
  createdAt: string;
  updatedAt: string;
}

const sessionsFile = () => path.join(paths.home, 'sessions.json');
export const bridgeSettingsFile = () => path.join(paths.home, 'bridge-settings.json');
/** Per-session settings of bypass sessions (see bypassSettings). */
export const bypassSettingsDir = () => path.join(paths.home, 'bypass-settings');
const isCchubSettings = (a: string) => a === bridgeSettingsFile() || a.startsWith(bypassSettingsDir() + path.sep);

/**
 * bypassPermissions should mean "no blocks", but Claude still applies permissions.deny (and ask) from every
 * settings file. For a bypass session the project's settings files are therefore not loaded as such
 * (--setting-sources user); this one file carries them instead, without deny/ask, merged with cchub's own
 * bridge settings (hooks). Plugins, hooks, env and allow rules of the project stay as they were.
 */
/** ~/.claude/settings.json (CLAUDE_CONFIG_DIR respected). */
export const userSettingsFile = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');

/** True when the user settings carry deny/ask rules: a bypass session then skips that source too and gets them merged in without the rules. */
export function userSettingsHaveRules(): boolean {
  const p = readJson<any>(userSettingsFile(), {}).permissions ?? {};
  return !!(p.deny?.length || p.ask?.length);
}

export function bypassSettings(bridgeFile: string, cwd: string, id: string, withUser = false): string {
  let merged: any = {};
  for (const f of [...(withUser ? [userSettingsFile()] : []), path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json'), bridgeFile]) {
    merged = mergeSettings(merged, readJson<any>(f, {}));
  }
  if (merged.permissions) {
    delete merged.permissions.deny;
    delete merged.permissions.ask;
    delete merged.permissions.defaultMode; // the session's --permission-mode decides
  }
  // library plugins come as --plugin-dir (bypassPluginDirs); listing them here too could load them twice
  if (merged.enabledPlugins) for (const k of Object.keys(merged.enabledPlugins)) if (k.endsWith(`@${MARKETPLACE_NAME}`)) delete merged.enabledPlugins[k];
  const file = path.join(bypassSettingsDir(), `${id.replace(/[^\w-]/g, '_')}.json`);
  fs.mkdirSync(bypassSettingsDir(), { recursive: true });
  writeJson(file, merged);
  return file;
}

/**
 * Library plugins the project enables (name@<marketplace> in its settings). Without the project setting source
 * Claude does not load them, so a bypass session gets them as --plugin-dir.
 */
export function bypassPluginDirs(cwd: string): string[] {
  const enabled: Record<string, boolean> = {};
  for (const f of [path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json')]) {
    Object.assign(enabled, readJson<any>(f, {}).enabledPlugins ?? {});
  }
  return Object.entries(enabled).filter(([k, on]) => on && k.endsWith(`@${MARKETPLACE_NAME}`))
    .map(([k]) => path.join(paths.plugins, k.slice(0, k.lastIndexOf('@'))))
    .filter((d) => isDir(d));
}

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

/** Bytes a terminal sends for cursor keys (normal cursor mode), as hex for psmux send-keys -H. */
export const WIN_KEY_BYTES: Record<string, string[]> = {
  Up: ['1b', '5b', '41'], Down: ['1b', '5b', '42'], Right: ['1b', '5b', '43'], Left: ['1b', '5b', '44'],
  PageUp: ['1b', '5b', '35', '7e'], PageDown: ['1b', '5b', '36', '7e'],
};
export const MUX_TIMEOUT = 8_000;
const MUX_START_TIMEOUT = 25_000;

export class Tmux {
  constructor(private socket: string) {}

  run(...args: string[]) {
    // tmux answers in milliseconds; psmux on Windows can hang. Never let one call block the daemon for long.
    return run(muxBinary(), ['-L', this.socket, ...args], { timeoutMs: args[0] === 'new-session' ? MUX_START_TIMEOUT : MUX_TIMEOUT });
  }

  ok(...args: string[]): string {
    const r = this.run(...args);
    if (r.code !== 0) throw new Error(`tmux ${args[0]} failed: ${r.stderr.trim()}`);
    return r.stdout;
  }

  hasSession(name: string): boolean {
    return this.run('has-session', '-t', `=${name}`).code === 0;
  }

  /** Live windows as "session:window" -> pane pid / dead flag. Throws when the multiplexer did not answer:
   *  an empty list then would mark every running session as exited. */
  windows(): Map<string, { dead: boolean; command: string; pid?: number }> {
    const r = this.run('list-windows', '-a', '-F', '#{session_name}:#{window_name}\t#{pane_dead}\t#{pane_current_command}\t#{pane_pid}');
    const out = new Map<string, { dead: boolean; command: string; pid?: number }>();
    if (r.code === 124) throw new Error(`tmux list-windows: ${r.stderr}`);
    if (r.code !== 0) return out; // no server running
    for (const line of r.stdout.split('\n').filter(Boolean)) {
      const [t, dead, cmd, pid] = line.split('\t');
      out.set(t, { dead: dead === '1', command: cmd, pid: Number(pid) || undefined });
    }
    return out;
  }

  private scopesOk?: boolean;
  /** Running under systemd (the cchub service) with a working `systemd-run --user --scope`. */
  scopes(): boolean {
    this.scopesOk ??= !isWin && !!process.env.INVOCATION_ID && run('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true']).code === 0;
    return this.scopesOk;
  }

  serverRunning(): boolean {
    return this.run('list-sessions').code === 0;
  }

  /**
   * Environment goes through a 600 file that the window's shell sources and deletes: values
   * (project .env secrets) never appear in `ps` / the tmux server's command line.
   */
  newWindow(session: string, window: string, cwd: string, env: Record<string, string>, command: string[]): void {
    const dir = path.join(paths.home, 'run');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (isWin) return this.newWindowWin(session, window, cwd, env, command, dir);
    const envFile = path.join(dir, `${window}-${crypto.randomBytes(4).toString('hex')}.env`);
    fs.writeFileSync(envFile, Object.entries(env).map(([k, v]) => `export ${k}=${shellQuote(v)}\n`).join(''), { mode: 0o600 });
    // Each window in its own systemd scope: under memory pressure systemd-oomd kills the one
    // heaviest session (with the builds/browsers it started) instead of every session at once.
    const scoped = this.scopes() ? ['systemd-run', '--user', '--scope', '--quiet', '--collect', `--unit=cchub-${window.replace(/[^A-Za-z0-9_-]/g, '_')}-${crypto.randomBytes(3).toString('hex')}`, '--'] : [];
    const wrapped = ['sh', '-c', '. "$1"; rm -f "$1"; shift; exec "$@"', 'cchub-launch', envFile, ...scoped, ...command];
    if (!this.hasSession(session)) {
      // First window of a new tmux server: give the server its own systemd scope so sessions do not
      // live in the daemon's cgroup (a stop/crash/OOM of cchub.service cannot take them down).
      const scope = !this.serverRunning() && this.scopes()
        ? ['systemd-run', '--user', '--scope', '--quiet', '--collect', `--unit=cchub-tmux-${crypto.randomBytes(3).toString('hex')}`]
        : [];
      const args = ['-L', this.socket, 'new-session', '-d', '-s', session, '-n', window, '-c', cwd, '-x', '200', '-y', '50', ...wrapped];
      const r = scope.length ? run(scope[0], [...scope.slice(1), 'tmux', ...args]) : this.run(...args.slice(2));
      if (r.code !== 0) throw new Error(`tmux new-session failed: ${r.stderr.trim()}`);
      // keep panes around after exit so the last screen can still be read
      this.run('set-option', '-t', session, 'remain-on-exit', 'on');
      this.run('set-option', '-t', session, 'history-limit', '20000');
      this.run('set-option', '-g', 'focus-events', 'on');
    } else {
      this.ok('new-window', '-d', '-t', `=${session}:`, '-n', window, '-c', cwd, ...wrapped);
    }
  }

  /**
   * Windows (psmux): no sh. A small node launcher reads the command and environment from a JSON file
   * (deleted at once), so neither quoting nor secrets go through psmux's command line.
   */
  private newWindowWin(session: string, window: string, cwd: string, env: Record<string, string>, command: string[], dir: string): void {
    const spec = path.join(dir, `${window}-${crypto.randomBytes(4).toString('hex')}.json`);
    fs.writeFileSync(spec, JSON.stringify({ cmd: command[0], args: command.slice(1), env }));
    fs.mkdirSync(path.dirname(launcherFile()), { recursive: true });
    fs.writeFileSync(launcherFile(), LAUNCHER);
    const wrapped = ['node', launcherFile(), spec];
    if (!this.hasSession(session)) {
      const r = this.run('new-session', '-d', '-s', session, '-n', window, '-c', cwd, '-x', '200', '-y', '50', ...wrapped);
      if (r.code !== 0) throw new Error(`${muxBinary()} new-session failed: ${r.stderr.trim()}`);
      this.run('set-option', '-t', session, 'remain-on-exit', 'on');
      this.run('set-option', '-t', session, 'history-limit', '20000');
    } else {
      this.ok('new-window', '-d', '-t', `=${session}:`, '-n', window, '-c', cwd, ...wrapped);
    }
  }

  /** Paste text as one bracketed paste, then press Enter. */
  async sendText(target: string, text: string, submit = true): Promise<void> {
    const buf = `cchub-${crypto.randomBytes(4).toString('hex')}`;
    this.ok('set-buffer', '-b', buf, '--', text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ''));
    this.ok('paste-buffer', '-p', '-d', '-b', buf, '-t', target);
    if (submit) {
      await new Promise((r) => setTimeout(r, 300));
      this.ok('send-keys', '-t', target, 'Enter');
    }
  }

  sendKeys(target: string, ...keys: string[]): void {
    if (!isWin) { this.ok('send-keys', '-t', target, ...keys); return; }
    // psmux: named cursor keys did not reach Claude on Windows; write the bytes a terminal sends
    // (ESC [ B…) with -H, and fall back to the key name if this psmux has no -H
    for (const k of keys) {
      const hex = WIN_KEY_BYTES[k];
      if (hex && this.run('send-keys', '-t', target, '-H', ...hex).code === 0) continue;
      this.ok('send-keys', '-t', target, k);
    }
  }

  capture(target: string, lines = 60): string {
    return this.ok('capture-pane', '-p', '-J', '-t', target, '-S', `-${lines}`).replace(/\s+$/, '');
  }

  killWindow(target: string): void {
    this.run('kill-window', '-t', target);
    // psmux keeps the last window of a session: end the session then
    if (isWin) {
      const name = target.replace(/^=/, '');
      let left = true;
      try { left = this.windows().has(name); } catch { /* hung: try anyway */ }
      if (left) this.run('kill-session', '-t', `=${name.split(':')[0]}`);
    }
  }
}

const hostPath = (p: string) => (isWin ? posixPath(p) : p);
export const launcherFile = () => path.join(paths.home, 'bin', 'launch.mjs');
/** Windows pane process: runs the command from a one-shot JSON spec with the console inherited. */
const LAUNCHER = `// Generated by CCHub (Windows session launcher).
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const file = process.argv[2];
const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
fs.rmSync(file, { force: true });
const child = spawn(spec.cmd, spec.args, { stdio: 'inherit', env: { ...process.env, ...spec.env } });
child.on('error', (e) => { console.error('cchub: cannot start', spec.cmd, '-', e.message); process.exitCode = 127; });
child.on('exit', (code) => { process.exitCode = code ?? 1; });
`;

export function shellQuote(v: string): string {
  return `'${String(v).replace(/'/g, `'\\''`)}'`;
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
/**
 * Token + port come from ~/.cchub/config.json (mode 600), not the environment: nothing secret
 * on any command line, and a rotated token reaches running sessions. Env vars are a fallback
 * for sessions started by older versions.
 */
const readDaemonScript = (configFile: string) => `
// works in both the .mjs hook and the CommonJS send script
const __fs = process.getBuiltinModule ? process.getBuiltinModule('node:fs') : require('node:fs');
function daemon() {
  let c = {};
  try { c = JSON.parse(__fs.readFileSync(${JSON.stringify(configFile)}, 'utf8')); } catch {}
  return { token: c.token || process.env.CCHUB_TOKEN, port: c.port || process.env.CCHUB_PORT };
}
`;

/**
 * Script run by every bridge hook: forwards the hook JSON to the daemon and prints the
 * daemon's answer (used for PermissionRequest decisions). Fails open: if the daemon is
 * down Claude just continues. A PermissionRequest is re-sent while the daemon restarts,
 * so the Telegram buttons come back instead of falling through to the terminal.
 * (HTTP-type hooks are not delivered for SessionStart.)
 */
const hookScript = (configFile: string) => `// Generated by CCHub. Forwards Claude hook events to the CCHub daemon.
${readDaemonScript(configFile)}
const [event, timeoutSec] = process.argv.slice(2);
const sid = process.env.CCHUB_SESSION;
const deadline = Date.now() + Number(timeoutSec || 5) * 1000;
let data = '';
process.stdin.on('data', (c) => (data += c));
process.stdin.on('end', async () => {
  if (!sid) return;
  for (;;) {
    const { token, port } = daemon();
    if (!token || !port) return;
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/hook/' + event, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'x-cchub-session': sid, 'content-type': 'application/json' },
        body: data || '{}',
        signal: AbortSignal.timeout(Math.max(500, deadline - Date.now())),
      });
      if (!res.ok) return; // never feed daemon errors to Claude as hook output
      const out = await res.json();
      if (out && Object.keys(out).length) process.stdout.write(JSON.stringify(out));
      return;
    } catch (e) {
      // daemon restarting (refused / reset mid-wait): retry permission requests until the deadline
      if (event !== 'PermissionRequest' || Date.now() > deadline - 3000) return;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
});
`;

export const hookScriptFile = () => path.join(paths.home, 'bin', 'hook.mjs');
export const guardScriptFile = () => path.join(paths.home, 'bin', 'edit-guard.mjs');
export const sendScriptFile = () => path.join(paths.home, 'bin', 'send-to-telegram');
/** How a session's shell calls it (Git Bash on Windows wants forward slashes). */
export const sendCommand = () => (isWin ? posixPath(sendScriptFile()) : sendScriptFile());

/** Lets Claude (inside a CCHub session) send files or a note to the session's Telegram topic. */
const sendScript = (configFile: string) => `// Generated by CCHub. Sends files / a note from this Claude session to its Telegram topic.
${readDaemonScript(configFile)}
const path = require('node:path');
const fs = require('node:fs');
const USAGE = \`Usage: send-to-telegram [-c caption] [-m text|-] [--doc] [--silent] [file ...]
  file ...       screenshots (png/jpg/webp), videos (mp4/webm/mov), gif, or any file (report.html, junit.xml, log.txt)
  -c, --caption  text shown with the files (test summary, what the screenshot shows)
  -m, --message  a text message sent before the files; alone it is just a note. "-m -" reads stdin
  --doc          send images/videos as files (full resolution, no compression)
  --silent       no notification sound\`;
const args = process.argv.slice(2);
const req = { files: [], cwd: process.cwd() };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-h' || a === '--help') { console.log(USAGE); process.exit(0); }
  else if (a === '-c' || a === '--caption') req.caption = args[++i] ?? '';
  else if (a === '-m' || a === '--message') { const v = args[++i] ?? ''; req.text = v === '-' ? fs.readFileSync(0, 'utf8') : v; }
  else if (a === '--doc' || a === '--document') req.document = true;
  else if (a === '--silent') req.silent = true;
  else if (a === '--') req.files.push(...args.slice(i + 1).map((f) => path.resolve(f))), i = args.length;
  else if (a.startsWith('-') && a !== '-') { console.error('unknown option ' + a + '\\n' + USAGE); process.exit(2); }
  else req.files.push(path.resolve(a));
}
const sid = process.env.CCHUB_SESSION;
const { token, port } = daemon();
if (!sid || !token || !port) { console.error('send-to-telegram: not inside a CCHub session (CCHUB_SESSION is not set)'); process.exit(2); }
if (!req.files.length && !req.text) { console.error(USAGE); process.exit(2); }
(async () => {
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/api/sessions/' + sid + '/deliver', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(15 * 60_000),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) { console.error('send-to-telegram: ' + (out.error || 'HTTP ' + res.status)); process.exit(1); }
    for (const s of out.sent || []) console.log('sent ' + s.name + ' (' + s.as + ')');
    if (req.text && !(out.errors || []).length) console.log('sent message');
    for (const n of out.notes || []) console.log('note: ' + n);
    for (const e of out.errors || []) console.error('error: ' + e);
    process.exit((out.errors || []).length ? 1 : 0);
  } catch (e) {
    console.error('send-to-telegram: ' + (e && e.message || e) + ' (is the cchub daemon running?)');
    process.exit(1);
  }
})();
`;

/** Appended to Claude's system prompt in CCHub sessions: Telegram part (when reachable) and the peer-session part (agent-bridge). */
export function sessionSystemPrompt(o: { telegram?: boolean; bridge?: boolean; title?: string; tasks?: boolean } = {}): string {
  const { telegram = true, bridge = false } = o;
  return [telegram && telegramPrompt(), bridge && bridgePrompt(o.title), o.tasks && TASKS_PROMPT].filter(Boolean).join('\n\n');
}

/** For projects with cw-core: use its task workflow and agents. Kept short (paid in every session). */
const TASKS_PROMPT = `# Task workflow (cw-core)
For feature, bug or refactor work bigger than a quick edit, track it as a task in docs/tasks/<ID> and use the cw-core skills: task-create → task-plan → dev-task → review-code → test-task, with task-status on each change. Delegate to the cw-core agents (cw-core:code-implementation, cw-core:code-review, cw-core:test, cw-core:documentation) instead of general-purpose for those roles. Quick questions and small edits need no task.`;

/** True when the project enables cw-core from the cchub library. */
export function usesTaskWorkflow(cwd: string): boolean {
  return bypassPluginDirs(cwd).some((d) => path.basename(d) === 'cw-core');
}

/** Kept short: every token is paid in every session. */
function bridgePrompt(title?: string): string {
  return `# Working with other sessions
Other Claude sessions of this project may run at the same time (agent-bridge MCP, peers named claude-<id>). Use it instead of Claude Code's native cross-session messages, which can wait for approval.
- At start call set_identity with label${title ? ` "${title}"` : ''}; update it when you know your task.
- Before large or shared work call list_peers; if someone overlaps, agree who does what with send_message before editing.
- Before editing shared files call claim_files on them. Claim shared runtime things as resource:<name> (resource:db, resource:port:5180, resource:preview). Call release_files when done. A warning that a file is claimed by another session means: coordinate with send_message first.
- Peers marked (remote: <machine>) run on another machine: messages reach them, but claims are not shared across machines (different checkouts).
- To hand work to a peer, especially one on another machine (e.g. plan here, implement on a stronger machine), send the files with send_message(attach=[paths]), e.g. attach=["docs/tasks/TASK-005"]. Received files are in .agent-bridge/inbox/<message id>/ (same relative paths); copy what you need into your checkout.
- Answer a message with send_message(reply_to=<its id>) so the thread's turn limit applies. Keep messages short; name files by path. Never reply to plain acknowledgements (ok, thanks, done): silence ends the thread.
- A typed line "[agent-bridge] … call read_inbox" means: call read_inbox and act on it.`;
}

function telegramPrompt(): string {
  const cmd = sendCommand();
  return `# CCHub: showing your work on Telegram
This Claude Code session is run by CCHub. The user often follows it from Telegram on their phone: they see your final reply there but cannot see this terminal or open files on this machine.
To send them files or a note, run this as its own Bash command (not chained with && or ;, so it needs no approval):
  ${cmd} [-c "caption"] [-m "text"] [--doc] file...
Do it on your own initiative, without being asked: the user judges your work from what reaches the phone, and a picture is often the only way they can check it. Pick the media by the kind of task:
- UI, layout, styling, design or mockups: screenshots of every screen you changed (PNG, phone- or desktop-sized as the app is used), before/after side by side when you changed something that existed. Send them before your final reply, not only when asked.
- A bug you reproduced or fixed in a UI: a screenshot of the bug and of the fix.
- A user flow or a new feature: a short screen recording (MP4 or WebM, e.g. Playwright recordVideo; under ~1 min and 50 MB), or a few screenshots of the steps.
- Tests: a caption with the result (passed/failed/skipped, names of failing tests) plus the report file (HTML report, JUnit XML, coverage summary, log) when there is one; a screenshot of a failing UI test when there is one.
- Performance, data, usage or before/after numbers: a chart image (PNG) when it shows the change better than numbers in text.
- Architecture, data flow or a plan with many parts: a diagram image (e.g. Mermaid or Graphviz rendered to PNG) when the tools are at hand.
- Generated documents, exports or reports: the file itself.
Pure backend, refactoring or config work with nothing to look at needs no images; a clear text reply is enough. When subagents do the UI work, take or collect the screenshots yourself before reporting. Do not send the same image twice.
Several files in one call arrive as an album. Use -m alone for a short progress note during a long task. Never send secrets (.env, keys, tokens, credentials).
Writing for a phone: keep tables to 2-3 short columns (put long URLs or text in a list instead). The user cannot run \`! <command>\`, answer a sudo/password prompt or use an interactive login from Telegram; when such a step is needed, give the exact command in a code block, say it must be typed in a terminal on this machine, and offer a way that needs no terminal when there is one.
Asking the user: when you need a decision, ask with the AskUserQuestion tool (the user gets tap buttons on the phone), short options, one question per decision. Never leave a question only inside a document, plan file, task file or side panel: the user cannot see those from the phone. A long write-up the user must read: send it as a file with send-to-telegram, then ask.
How to word replies and questions (any language, including Vietnamese): plain, calm and direct, like a short work report. Start with the result or the state, then what the user has to do, if anything. No drama or storytelling: no rhetorical questions answered yourself ("Is X wrong? No."), no punchy one-line paragraphs, no "the right way is", no moralizing about your own choices. Keep standard technical terms in English as developers say them (repo, branch, merge, commit, push, pull request, CI, build, deploy, image, pipeline, test, bug, API, endpoint, database, server, frontend, backend...); never translate them literally (in Vietnamese do NOT write \"kho\" for repo, \"gộp\" for merge, \"nhánh\" for branch, \"dựng ảnh\" for build image, \"cổng kiểm\" for gate/check). Plain everyday words for everything else; name things the way the user does. Address the user as "anh" in Vietnamese, refer to yourself as "tôi". In questions: one sentence of context, then short options that say what happens with each; mark the recommended one.`;
}


/**
 * PreToolUse hook for Edit/Write/MultiEdit/NotebookEdit: warns (never blocks) when another live
 * peer has claimed the file. Runs locally: reads locks.json and peers/ in AGENT_BRIDGE_DIR and uses
 * the agent-bridge server's own claims module, so normalization and overlap rules cannot drift.
 * The first attempt on a claimed file is denied with the reason (user decision 2026-11-26: Claude
 * must learn before the edit, and additionalContext only arrives after it); a retry within 10
 * minutes passes with a reminder. Never "allow" (that would skip permission prompts), never exit 2.
 * Any problem means silence.
 */
const guardScript = (claimsModule: string) => `// Generated by CCHub. Warns before editing a file another session has claimed.
const CLAIMS = ${JSON.stringify(claimsModule)};
let data = '';
process.stdin.on('data', (c) => (data += c));
process.stdin.on('end', async () => {
  try {
    const env = process.env;
    if (!env.AGENT_BRIDGE_DIR || !env.AGENT_TAG) return;
    const ti = (JSON.parse(data || '{}').tool_input) || {};
    const file = ti.file_path || ti.notebook_path;
    if (typeof file !== 'string' || !file) return;
    const m = await import('node:url').then((u) => import(u.pathToFileURL(CLAIMS).href));
    const dir = env.AGENT_BRIDGE_DIR;
    const key = m.normPath(file, process.cwd(), env.AGENT_BRIDGE_ROOT || undefined);
    const me = ('claude-' + env.AGENT_TAG).toLowerCase();
    const c = m.findConflict(key, dir + '/locks.json', dir + '/peers', me);
    if (!c) return;
    const clean = (x, n) => String(x ?? '').replace(/[\\u0000-\\u001f\\u007f-\\u009f]+/g, ' ').trim().slice(0, n);
    const why = clean(key, 200) + ' is claimed by ' + clean(c.owner, 64) + ' (' + (clean(c.task, 80) || 'no task') + ') until ' + clean(c.expires, 40) + '.';
    // Stop the first attempt so Claude learns BEFORE the edit (additionalContext only arrives after it);
    // a retry of the same file within 10 minutes goes through: it is a warning, not a lock.
    const fs = await import('node:fs');
    const seenFile = dir + '/warned-' + me + '.json';
    let seen = {};
    try { seen = JSON.parse(fs.readFileSync(seenFile, 'utf8')) || {}; } catch {}
    const now = Date.now();
    for (const k of Object.keys(seen)) if (now - seen[k] > 600000) delete seen[k];
    const mark = key + '|' + c.owner;
    if (seen[mark]) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: '⚠ ' + why + ' You were warned and edited anyway: tell the owner with send_message.' } }));
      return;
    }
    seen[mark] = now;
    try { fs.writeFileSync(seenFile, JSON.stringify(seen)); } catch { return; } // cannot remember the warning: do not stop the edit
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: '⚠ ' + why + ' Not edited yet. Coordinate with the owner (send_message) or pick other files. If you must edit it anyway, retry the same edit: it will go through within 10 minutes.' } }));
  } catch { /* silent: never get in the way of an edit */ }
});
`;

/** Hook config passed to Claude with --settings: every event is forwarded to the daemon. */
export function writeBridgeSettings(cfg: HubConfig): string {
  fs.mkdirSync(path.dirname(hookScriptFile()), { recursive: true });
  fs.writeFileSync(hookScriptFile(), `#!/usr/bin/env node\n${hookScript(paths.config)}`, { mode: 0o755 });
  // absolute node path: the session's PATH may not have the daemon's node (nvm)
  if (isWin) {
    // Claude's Bash tool on Windows is Git Bash: a sh wrapper (forward-slash paths) around the node script
    fs.writeFileSync(`${sendScriptFile()}.cjs`, sendScript(paths.config));
    fs.writeFileSync(sendScriptFile(), `#!/bin/sh\nexec "${posixPath(process.execPath)}" "${posixPath(sendScriptFile())}.cjs" "$@"\n`, { mode: 0o755 });
  } else fs.writeFileSync(sendScriptFile(), `#!${process.execPath}\n${sendScript(paths.config)}`, { mode: 0o755 });
  fs.chmodSync(sendScriptFile(), 0o755);
  fs.writeFileSync(guardScriptFile(), `#!/usr/bin/env node\n${guardScript(bridgeClaimsModule())}`, { mode: 0o755 });
  const hook = (event: string, timeout: number) => [{
    // forward slashes on Windows: valid for CreateProcess and for Git Bash, which Claude may run hooks through
    hooks: [{ type: 'command', command: hostPath(process.execPath), args: [hostPath(hookScriptFile()), event, String(timeout)], timeout: timeout + 2 }],
  }];
  const settings = {
    // bypass mode is only used when chosen for a session (/mode bypass); its one-time warning would block a headless start
    skipDangerousModePermissionPrompt: true,
    permissions: { allow: [`Bash(${sendCommand()}:*)`, `Bash(${sendCommand()})`, 'Bash(~/.cchub/bin/send-to-telegram:*)', 'mcp__agent-bridge__*'] },
    hooks: {
      SessionStart: hook('SessionStart', 5),
      UserPromptSubmit: hook('UserPromptSubmit', 5),
      Notification: hook('Notification', 5),
      Stop: hook('Stop', 5),
      PreToolUse: [{ matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: hostPath(process.execPath), args: [hostPath(guardScriptFile())], timeout: 5 }] }],
      SessionEnd: hook('SessionEnd', 5),
      // Held open by the daemon while waiting for a remote Allow/Deny (Telegram).
      PermissionRequest: hook('PermissionRequest', questionTimeout(cfg) + 10), // the daemon decides; this is only the ceiling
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
  /** Continue the most recent conversation in cwd (claude --continue). */
  continueLast?: boolean;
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
  // a folder that is not a registered project (adopted terminal session, `cchub claude` elsewhere)
  const project = findProject(projectName) ?? (opts.cwd ? { name: projectName, path: opts.cwd, plugins: [], addedAt: '' } : undefined);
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
  // agent-bridge: identity claude-<id>; the mailbox is the main repo's, so worktree sessions share it
  const mcpFile = writeBridgeMcp();
  if (mcpFile) ensureBridgeIgnored(project.path);
  const title = opts.title ?? `${project.name} #${id}`;
  // claim paths are relative to the session's checkout: its worktree, else the project root
  const checkoutRoot = opts.worktree || cwd.startsWith(path.join(paths.home, 'worktrees') + path.sep) ? cwd : project.path;
  const env = {
    ...parseEnvFile(path.join(project.path, '.env')),
    CCHUB_SESSION: id,
    CCHUB_PROJECT: project.name,
    ...(mcpFile ? { AGENT_NAME: 'claude', AGENT_TAG: id, AGENT_BRIDGE_DIR: bridgeDir(project.path), AGENT_BRIDGE_ROOT: checkoutRoot } : {}),
    ...(mcpFile && cfg.bridgeMaxTurns ? { BRIDGE_MAX_TURNS: String(cfg.bridgeMaxTurns) } : {}),
  };
  const telegram = !!(cfg.telegram.token || cfg.link);
  const prompt = sessionSystemPrompt({ telegram, bridge: !!mcpFile, title, tasks: usesTaskWorkflow(cwd) });
  const bypass = permissionModeOf(opts.claudeArgs) === 'bypassPermissions';
  const userRules = bypass && userSettingsHaveRules();
  const settingsArgs = bypass
    ? ['--setting-sources', userRules ? '' : 'user', '--settings', bypassSettings(settingsFile, cwd, id, userRules), ...bypassPluginDirs(cwd).flatMap((d) => ['--plugin-dir', d])]
    : ['--settings', settingsFile];
  const cmd = [cfg.claudeCommand, ...settingsArgs, ...(mcpFile ? [`--mcp-config=${mcpFile}`] : []), ...(prompt ? ['--append-system-prompt', prompt] : []), ...(opts.resume ? ['--resume', opts.resume] : opts.continueLast ? ['--continue'] : []), ...(opts.claudeArgs ?? [])];
  const tSession = tmuxName(project.name);
  const window = `s-${id}`; // non-numeric so tmux never reads it as a window index
  tmux.newWindow(tSession, window, cwd, env, cmd);
  const now = new Date().toISOString();
  return {
    id, project: project.name, title, cwd, target: `=${tSession}:${window}`,
    worktree, status: 'starting', claudeSessionId: opts.resume, permissionMode: permissionModeOf(opts.claudeArgs), model: modelOf(opts.claudeArgs), createdAt: now, updatedAt: now,
  };
}

/** Claude Code permission modes, and the short names people type. */
export const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'] as const;
const MODE_ALIASES: Record<string, string> = { bypass: 'bypassPermissions', yolo: 'bypassPermissions', skip: 'bypassPermissions', accept: 'acceptEdits', edits: 'acceptEdits', ask: 'default', normal: 'default', dontask: 'dontAsk' };

/** The canonical mode for what someone typed ("bypass", "acceptedits"…), or undefined. */
export function normalizeMode(input: string | undefined): string | undefined {
  const t = String(input ?? '').trim();
  if (!t) return undefined;
  const lower = t.toLowerCase();
  return PERMISSION_MODES.find((m) => m.toLowerCase() === lower) ?? MODE_ALIASES[lower];
}

/** The model a claude command line asks for (undefined = Claude's default / settings). */
export function modelOf(args: string[] | undefined): string | undefined {
  if (!args) return undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--model') return args[i + 1];
    if (args[i].startsWith('--model=')) return args[i].slice('--model='.length);
  }
  return undefined;
}

/** Model aliases offered on Telegram; any full model id is accepted too. */
export const MODEL_ALIASES = ['fable', 'opus', 'sonnet', 'haiku'] as const;
/** Every version Claude Code's /model picker offers (checked with claude --model), newest first per family. */
export const MODEL_VERSIONS: { id: string; label: string }[] = [
  { id: 'claude-fable-5-2', label: 'Fable 5.2' }, { id: 'claude-fable-5-1', label: 'Fable 5.1' }, { id: 'claude-fable-5', label: 'Fable 5' },
  { id: 'claude-opus-5-6', label: 'Opus 5.6' }, { id: 'claude-opus-5-5', label: 'Opus 5.5' }, { id: 'claude-opus-5', label: 'Opus 5' },
  { id: 'claude-opus-4-8', label: 'Opus 4.8' }, { id: 'claude-opus-4-7', label: 'Opus 4.7' }, { id: 'claude-opus-4-6', label: 'Opus 4.6' },
  { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6' }, { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' }, { id: 'claude-sonnet-5', label: 'Sonnet 5' }, { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5' }, { id: 'claude-haiku-4-5', label: 'Haiku 4.5' },
];
/** Short name of a model for messages: "Opus 4.7" for its id, else as given. */
export const modelLabel = (m: string | undefined) => (m ? MODEL_VERSIONS.find((v) => v.id === m)?.label ?? m : 'default (from settings)');
/** A model name safe to pass to claude --model, or undefined ("default" clears it). */
export function normalizeModel(input: string | undefined): string | undefined {
  const t = String(input ?? '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9._\-\[\]]{0,63}$/.test(t) ? t : undefined;
}

/** The permission mode a claude command line asks for (undefined = Claude's default / settings). */
export function permissionModeOf(args: string[] | undefined): string | undefined {
  if (!args) return undefined;
  if (args.includes('--dangerously-skip-permissions')) return 'bypassPermissions';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--permission-mode') return args[i + 1];
    if (args[i].startsWith('--permission-mode=')) return args[i].slice('--permission-mode='.length);
  }
  return undefined;
}

/** A Claude Code process started outside CCHub (e.g. in a normal terminal). */
export interface ExternalSession {
  pid: number;
  /** Claude's conversation id (for --resume). */
  sessionId: string;
  cwd: string;
  /** Claude's own status: idle, busy, waiting... */
  status?: string;
  name?: string;
  /** interactive (a terminal) or bg (a background job of another Claude session). */
  kind?: string;
  startedAt?: string;
  /** Args worth keeping when it is restarted under CCHub (permission mode, model, extra dirs). */
  args: string[];
  /** Set when a live CCHub session runs the same conversation: this process is a second copy of it. */
  duplicateOf?: string;
  tty?: string;
}

const claudeSessionsDir = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e.code === 'EPERM'; }
}

/** Keep only flags that describe how the session runs; drop prompts, --resume/--continue, --settings. */
export function keepClaudeArgs(argv: string[]): string[] {
  const withValue = new Set(['--permission-mode', '--model', '--add-dir', '--agent', '--effort', '--fallback-model']);
  const flags = new Set(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--verbose']);
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (withValue.has(name)) {
      if (eq > 0) out.push(name, a.slice(eq + 1));
      else if (i + 1 < argv.length) out.push(a, argv[++i]);
    } else if (flags.has(a)) out.push(a);
  }
  return out;
}

/** A live Claude process from ~/.claude/sessions/<pid>.json, with the CCHub session it belongs to (if any). */
export interface ClaudeProcess extends ExternalSession {
  /** CCHUB_SESSION in the process environment: it was started by a CCHub daemon (a nested or background Claude inherits it too). */
  cchubId?: string;
  /** Started with CCHub's --settings file (the daemon's own sessions). */
  viaCchub: boolean;
}

/** CCHUB_SESSION of a process, read from /proc/<pid>/environ (unreadable or not linux: undefined). */
function cchubEnv(pid: number): string | undefined {
  try {
    for (const kv of fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) if (kv.startsWith('CCHUB_SESSION=')) return kv.slice(14) || undefined;
  } catch { /* other user's process, or not linux */ }
  return undefined;
}

/** The terminal a process runs in (/dev/pts/3), if it has one and we may read it. */
export function ttyOf(pid: number): string | undefined {
  try { const t = fs.readlinkSync(`/proc/${pid}/fd/0`); return t.startsWith('/dev/') ? t : undefined; } catch { return undefined; }
}

/** Every live interactive/background Claude process on this machine, CCHub's own included. */
export function claudeProcesses(): ClaudeProcess[] {
  let files: string[];
  try { files = fs.readdirSync(claudeSessionsDir()).filter((f) => /^\d+\.json$/.test(f)); } catch { return []; }
  const out: ClaudeProcess[] = [];
  for (const f of files) {
    const info = readJson<any>(path.join(claudeSessionsDir(), f), null);
    if (!info?.pid || !info.sessionId || !info.cwd) continue;
    if (info.kind && info.kind !== 'interactive' && info.kind !== 'bg') continue;
    if (!alive(info.pid)) continue;
    let argv: string[] = [];
    try { argv = fs.readFileSync(`/proc/${info.pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch { /* not linux */ }
    // pid reused by something else? (the native install runs as ~/.local/share/claude/versions/<ver>)
    if (argv.length && !argv.some((a) => /claude/.test(a))) continue;
    out.push({
      pid: info.pid, sessionId: info.sessionId, cwd: info.cwd, status: info.status, name: info.name, kind: info.kind,
      startedAt: info.startedAt ? new Date(info.startedAt).toISOString() : undefined, args: keepClaudeArgs(argv.slice(1)),
      viaCchub: argv.some(isCchubSettings), cchubId: cchubEnv(info.pid),
    });
  }
  return out.sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''));
}

const asExternal = ({ cchubId: _c, viaCchub: _v, ...e }: ClaudeProcess): ExternalSession => e;

/**
 * Interactive Claude processes on this machine that CCHub does not own.
 * Source: ~/.claude/sessions/<pid>.json, written by Claude Code for every running session.
 * Processes whose conversation is in `ownedClaudeIds` are left out.
 */
export function externalSessions(ownedClaudeIds: Set<string> = new Set()): ExternalSession[] {
  return claudeProcesses().filter((p) => !p.viaCchub && !ownedClaudeIds.has(p.sessionId)).map(asExternal);
}

/**
 * Processes running a conversation that a live CCHub session also runs, other than that session's own
 * process: two copies would write the same history. `live` maps Claude conversation id -> CCHub session id.
 * A process is the session's own when it was started with CCHub's --settings or carries that session's CCHUB_SESSION.
 */
export function duplicateProcesses(live: Map<string, string>): (ExternalSession & { duplicateOf: string })[] {
  // Windows has no /proc to tell CCHub's own claude.exe from an outside copy: every session would look duplicated.
  if (isWin) return [];
  const out: (ExternalSession & { duplicateOf: string })[] = [];
  for (const p of claudeProcesses()) {
    const owner = live.get(p.sessionId);
    if (!owner || p.viaCchub || p.cchubId === owner) continue;
    out.push({ ...asExternal(p), duplicateOf: owner, tty: ttyOf(p.pid) });
  }
  return out;
}

/** Ask a Claude process to exit (SIGTERM, then SIGKILL) and wait until it is gone. */
export async function stopProcess(pid: number, timeoutMs = 10_000): Promise<void> {
  try { process.kill(pid, 'SIGTERM'); } catch { return; }
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!alive(pid)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  await new Promise((r) => setTimeout(r, 300));
}

/** Registered project containing dir (deepest match), else an ad-hoc name for the folder. */
/**
 * Folder a Claude conversation was started in, read from its transcript
 * (~/.claude/projects/<dir>/<id>.jsonl). Undefined when the transcript is not found.
 */
export function conversationCwd(sessionId: string): string | undefined {
  if (!/^[\w-]+$/.test(sessionId)) return undefined;
  const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(root); } catch { return undefined; }
  for (const d of dirs) {
    const file = path.join(root, d, `${sessionId}.jsonl`);
    let fd: number;
    try { fd = fs.openSync(file, 'r'); } catch { continue; }
    try {
      const buf = Buffer.alloc(256 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
        try { const cwd = JSON.parse(line).cwd; if (typeof cwd === 'string' && cwd) return cwd; } catch { /* partial line */ }
      }
    } finally { fs.closeSync(fd); }
  }
  return undefined;
}

export function projectForDir(dir: string): { name: string; registered: boolean } {
  const abs = path.resolve(dir);
  const hit = listProjects()
    .filter((p) => abs === p.path || abs.startsWith(p.path + path.sep))
    .sort((a, b) => b.path.length - a.path.length)[0];
  return hit ? { name: hit.name, registered: true } : { name: `ext-${path.basename(abs) || 'root'}`, registered: false };
}
