/**
 * OS differences in one place. On Windows (native, no WSL) sessions run in psmux, a tmux-compatible
 * multiplexer on ConPTY (`choco install psmux`), Claude is the native claude.exe, and npm is a .cmd shim.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const isWin = process.platform === 'win32';

/** The terminal multiplexer binary: tmux, or psmux on Windows (override: CCHUB_MUX). */
export const muxBinary = (): string => process.env.CCHUB_MUX || (isWin ? 'psmux' : 'tmux');

/** npm/npx are .cmd shims on Windows: spawn needs the extension (and a shell, see needsShell). */
export const shim = (cmd: string): string => (isWin && /^(npm|npx|pnpm|yarn)$/.test(cmd) ? `${cmd}.cmd` : cmd);

/** Node >= 18.20 / 20.12 refuses to spawn .cmd/.bat without a shell (EINVAL). */
export const needsShell = (cmd: string): boolean => isWin && /\.(cmd|bat)$/i.test(cmd);

/** Quote one argument for cmd.exe when a shell is needed. */
export const winQuote = (a: string): string => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`);

/** The native installer puts claude.exe in ~/.local/bin, which is often not on PATH. */
export function defaultClaudeCommand(): string {
  if (isWin) {
    const exe = path.join(os.homedir(), '.local', 'bin', 'claude.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return 'claude';
}

/** A path for Git Bash / sh scripts: forward slashes (C:/Users/x/...). */
export const posixPath = (p: string): string => p.replace(/\\/g, '/');
