/**
 * Run `cchub library pull` in a child process (it calls git, npm and the claude CLI, which would
 * block the daemon's event loop if done in-process).
 */
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export interface PullSummary { machine?: string; ok: boolean; summary: string; output: string }

const cliEntry = () => fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url));
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

export function runLibraryPull(timeoutMs = 10 * 60_000): Promise<PullSummary> {
  return new Promise((resolve) => {
    execFile(process.execPath, [cliEntry(), 'library', 'pull'], {windowsHide: true,  timeout: timeoutMs, maxBuffer: 4 << 20, env: process.env }, (err, stdout, stderr) => {
      const output = strip(`${stdout}${stderr}`).trim();
      const lines = output.split('\n').filter(Boolean);
      const summary = err ? (lines.find((l) => l.startsWith('error:')) ?? err.message) : (lines[0] ?? 'done');
      resolve({ ok: !err, summary: summary.slice(0, 300), output: output.slice(-3000) });
    });
  });
}
