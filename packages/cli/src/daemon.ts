import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { loadConfig, paths, type Session } from '@cchub/core';

/** systemd Environment= value, quoted: PATH on WSL contains spaces (Program Files). */
const sdq = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;

/** Small client for the daemon REST API. */
export async function api<T = any>(method: string, pathname: string, body?: unknown): Promise<T> {
  const cfg = loadConfig();
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${cfg.port}${pathname}`, {
      method,
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('daemon is not running (cchub daemon start | cchub daemon install)');
  }
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data as T;
}

export async function daemonRunning(): Promise<boolean> {
  try { await api('GET', '/api/health'); return true; } catch { return false; }
}

export function daemonEntry(): string {
  const require = createRequire(import.meta.url);
  try {
    return require.resolve('@cchub/daemon');
  } catch {
    // monorepo layout fallback
    return path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'daemon', 'dist', 'main.js');
  }
}

const UNIT = 'cchub.service';
const unitPath = () => path.join(os.homedir(), '.config', 'systemd', 'user', UNIT);

/** Write + enable a systemd user unit that keeps the daemon running. */
export function installService(): string {
  const node = process.execPath;
  const entry = daemonEntry();
  if (!fs.existsSync(entry)) throw new Error(`daemon not built: ${entry} (npm run build)`);
  const unit = `[Unit]
Description=CCHub daemon (Claude Code sessions + Telegram)
After=network-online.target

[Service]
Type=simple
ExecStart=${node} ${entry}
Restart=on-failure
RestartSec=3
# Only stop the daemon on restart: tmux and the Claude sessions it started must keep running.
KillMode=process
Environment=${sdq(`PATH=${process.env.PATH}`)}
Environment=${sdq(`HOME=${os.homedir()}`)}
${process.env.CCHUB_HOME ? `Environment=CCHUB_HOME=${process.env.CCHUB_HOME}\n` : ''}
[Install]
WantedBy=default.target
`;
  fs.mkdirSync(path.dirname(unitPath()), { recursive: true });
  fs.writeFileSync(unitPath(), unit);
  const sh = (...a: string[]) => spawnSync('systemctl', ['--user', ...a], { stdio: 'inherit' });
  sh('daemon-reload');
  sh('enable', '--now', UNIT);
  // keep user services running without an open login session
  spawnSync('loginctl', ['enable-linger', os.userInfo().username], { stdio: 'ignore' });
  return unitPath();
}

export function uninstallService(): void {
  spawnSync('systemctl', ['--user', 'disable', '--now', UNIT], { stdio: 'inherit' });
  try { fs.unlinkSync(unitPath()); } catch { /* ignore */ }
  spawnSync('systemctl', ['--user', 'daemon-reload']);
}

export function serviceInstalled(): boolean {
  return fs.existsSync(unitPath());
}

export function stopService(): void {
  spawnSync('systemctl', ['--user', 'stop', UNIT], { stdio: 'inherit' });
}

export function restartService(): void {
  spawnSync('systemctl', ['--user', 'restart', UNIT], { stdio: 'inherit' });
}

/** Start the daemon detached (without systemd). */
export function startDetached(): number {
  const logFile = path.join(paths.home, 'daemon.log');
  fs.mkdirSync(paths.home, { recursive: true });
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [daemonEntry()], { detached: true, stdio: ['ignore', out, out], env: process.env });
  child.unref();
  return child.pid ?? 0;
}

export function stopDetached(): boolean {
  const pidFile = path.join(paths.home, 'daemon.pid');
  if (!fs.existsSync(pidFile)) return false;
  try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGTERM'); return true; } catch { return false; }
}

export function tmuxAttach(s: Session): never {
  const cfg = loadConfig();
  // works from inside another tmux too (different server; tmux refuses unless TMUX is unset)
  const env = { ...process.env };
  delete env.TMUX;
  const r = spawnSync('tmux', ['-L', cfg.tmuxSocket, 'attach', '-t', s.target], { stdio: 'inherit', env });
  process.exit(r.status ?? 0);
}

export function statusIcon(st: Session['status']): string {
  return { starting: '…', idle: '●', working: '◐', waiting: '⚠', exited: '○' }[st] ?? '?';
}
