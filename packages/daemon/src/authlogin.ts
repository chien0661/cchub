/**
 * Claude sign-in from Telegram: `claude auth login` runs in a tmux window on the machine, the URL it
 * prints goes to the user, and the code the user pastes back is typed into it. A separate tmux socket
 * keeps the window away from session reconcile.
 */
import { spawnSync } from 'node:child_process';
import { isWin, loadConfig, muxBinary } from '@cchub/core';

export interface AuthStatus { loggedIn: boolean; email?: string; expiresAt?: string; method?: string; error?: string }
export interface LoginStart { url?: string; error?: string; screen?: string }
export interface LoginResult { ok: boolean; screen: string; status?: AuthStatus }

const SOCKET = 'cchub-auth';
const NAME = 'login';
const tmux = (...args: string[]) => spawnSync(muxBinary(), ['-L', SOCKET, ...args], {windowsHide: true,  encoding: 'utf8' });
const screen = () => tmux('capture-pane', '-p', '-J', '-t', NAME, '-S', '-100').stdout ?? '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const tail = (s: string, n = 12) => s.split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-n).join('\n');

export function authStatus(claude = loadConfig().claudeCommand): AuthStatus {
  const r = spawnSync(claude, ['auth', 'status'], {windowsHide: true,  encoding: 'utf8', timeout: 30_000 });
  try {
    const j = JSON.parse(r.stdout);
    return { loggedIn: !!j.loggedIn, email: j.email, expiresAt: j.loginExpiresAt, method: j.authMethod };
  } catch {
    return { loggedIn: false, error: (r.stderr || r.stdout || r.error?.message || 'claude auth status failed').trim().slice(0, 300) };
  }
}

/** The sign-in URL in `claude auth login` output (wrapped lines are joined by capture-pane -J). */
export function loginUrl(text: string): string | undefined {
  return text.match(/https:\/\/\S*oauth\/authorize\S*/)?.[0];
}

export async function authLoginStart(claude = loadConfig().claudeCommand, waitMs = 25_000): Promise<LoginStart> {
  tmux('kill-server');
  // BROWSER=true: never open a browser on this machine; the user signs in on their phone.
  const ps = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const r = isWin
    ? tmux('new-session', '-d', '-s', NAME, '-x', '400', '-y', '50', 'powershell', '-NoProfile', '-Command', `& ${ps(claude)} auth login; Write-Output "[cchub-exit $LASTEXITCODE]"; Start-Sleep 900`)
    : tmux('new-session', '-d', '-s', NAME, '-x', '400', '-y', '50', `BROWSER=true ${sh(claude)} auth login; echo "[cchub-exit $?]"; sleep 900`);
  if (r.status !== 0) return { error: (r.stderr || 'tmux failed').trim() };
  for (let t = 0; t < waitMs; t += 500) {
    await sleep(500);
    const s = screen();
    const url = loginUrl(s);
    if (url) return { url };
    if (/\[cchub-exit \d+\]/.test(s)) return { error: 'claude auth login exited', screen: tail(s) };
  }
  const s = screen();
  tmux('kill-server');
  return { error: 'no sign-in URL appeared', screen: tail(s) };
}

export async function authLoginCode(code: string, claude = loadConfig().claudeCommand, waitMs = 60_000): Promise<LoginResult> {
  if (tmux('has-session', '-t', NAME).status !== 0) return { ok: false, screen: 'No sign-in in progress: start it again with /login.' };
  tmux('send-keys', '-t', NAME, '-l', code.trim());
  tmux('send-keys', '-t', NAME, 'Enter');
  let s = '';
  for (let t = 0; t < waitMs; t += 500) {
    await sleep(500);
    s = screen();
    const m = s.match(/\[cchub-exit (\d+)\]/);
    if (m) {
      tmux('kill-server');
      const status = authStatus(claude);
      return { ok: m[1] === '0' && status.loggedIn, screen: tail(s.replace(/\[cchub-exit \d+\]/, '')), status };
    }
  }
  return { ok: false, screen: tail(s) + '\n(still waiting: send the code again or /login to restart)' };
}

export function authLoginCancel(): void { tmux('kill-server'); }
