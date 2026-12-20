import { execFileSync, spawnSync } from 'node:child_process';
import { needsShell, shim, winQuote } from './platform.js';

export interface RunResult { code: number; stdout: string; stderr: string }

export function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): RunResult {
  const bin = shim(cmd);
  const shell = needsShell(bin);
  const r = spawnSync(bin, shell ? args.map(winQuote) : args, { cwd: opts.cwd, env: opts.env ?? process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell, timeout: opts.timeoutMs, killSignal: 'SIGKILL', windowsHide: true });
  // a hung child must not freeze the daemon (spawnSync blocks the event loop): report it as a failure
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') return { code: 124, stdout: r.stdout ?? '', stderr: `${cmd} did not answer in ${Math.round((opts.timeoutMs ?? 0) / 1000)}s` };
  if (r.error) throw r.error;
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export function runOk(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const r = run(cmd, args, opts);
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.code}): ${r.stderr || r.stdout}`);
  return r.stdout;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
