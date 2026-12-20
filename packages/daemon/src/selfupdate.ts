/**
 * Update cchub itself: git pull (fast-forward only) in the checkout the daemon runs from, npm install when
 * dependencies changed, build, then restart the daemon. A failed build rolls the checkout back and rebuilds,
 * so the machine keeps running the old version. Claude sessions (tmux) are not touched.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths } from '@cchub/core';

export interface UpdateResult {
  machine?: string;
  from?: string;
  to?: string;
  /** New commits (one line each, newest first, at most 10). */
  commits?: string[];
  installed?: boolean;
  restarting?: boolean;
  /** Auto update left this machine alone (not on master/main, local changes); not an error. */
  skipped?: string;
  /** Force: what was done to the checkout first (local changes stashed, branch switched). */
  forced?: string[];
  error?: string;
}

/** Checkout root: packages/daemon/dist/selfupdate.js -> ../../.. */
export const repoRoot = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function run(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // .cmd shims (npm on Windows) only start through a shell
    execFile(cmd, args, { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 16 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, shell: /\.cmd$/i.test(cmd) }, (err, stdout, stderr) => {
      if (err) {
        const tail = `${stdout}\n${stderr}`.trim().split('\n').slice(-8).join('\n');
        reject(new Error(`${cmd} ${args.join(' ')} failed${tail ? `:\n${tail}` : ''}`));
      } else resolve(String(stdout).trim());
    });
  });
}

const npm = () => (process.platform === 'win32' ? 'npm.cmd' : 'npm');

export interface UpdateOptions {
  root?: string;
  restart?: boolean;
  /** Periodic update: quietly skip a checkout that is on another branch or has local changes (someone works there). */
  auto?: boolean;
  /** /upgrade force: stash local changes (kept in `git stash list`) and switch to master/main before pulling. */
  force?: boolean;
}

export async function selfUpdate(opts: UpdateOptions = {}): Promise<UpdateResult> {
  const root = opts.root ?? repoRoot();
  const git = (...a: string[]) => run('git', a, root, 120_000);
  try {
    if (!fs.existsSync(path.join(root, '.git'))) throw new Error(`${root} is not a git checkout; update it by hand`);
    let branch = await git('rev-parse', '--abbrev-ref', 'HEAD');
    const forced: string[] = [];
    if (opts.force) {
      if (await git('status', '--porcelain', '--untracked-files=no')) {
        await git('-c', 'user.name=cchub', '-c', 'user.email=cchub@localhost', 'stash', 'push', '-m', `cchub upgrade force ${new Date().toISOString()} (was on ${branch})`);
        forced.push(`local changes stashed (git stash list)`);
      }
      if (!/^(master|main)$/.test(branch)) {
        const main = (await git('rev-parse', '--verify', '--quiet', 'refs/heads/master').then(() => 'master', () => 'main'));
        await git('checkout', '--quiet', main);
        forced.push(`switched ${branch} → ${main}`);
        branch = main;
      }
    }
    if (opts.auto && !/^(master|main)$/.test(branch)) return { skipped: `on branch ${branch}` };
    if (branch === 'HEAD') throw new Error('the checkout is on a detached HEAD; check out master first');
    const dirty = await git('status', '--porcelain', '--untracked-files=no');
    if (dirty && opts.auto) return { skipped: 'local changes' };
    if (dirty) throw new Error(`local changes in ${root}, not pulling:\n${dirty.split('\n').slice(0, 5).join('\n')}`);
    const from = await git('rev-parse', '--short', 'HEAD');
    await git('pull', '--ff-only', '--quiet');
    const to = await git('rev-parse', '--short', 'HEAD');
    if (from === to) return { from, to, commits: [], forced: forced.length ? forced : undefined };
    const commits = (await git('log', '--format=%h %s', '-n', '10', `${from}..${to}`)).split('\n').filter(Boolean);
    const changed = (await git('diff', '--name-only', from, to)).split('\n');
    const installed = changed.some((f) => /(^|\/)package(-lock)?\.json$/.test(f));
    try {
      if (installed) await run(npm(), ['install', '--no-audit', '--no-fund'], root, 15 * 60_000);
      await run(npm(), ['run', 'build'], root, 10 * 60_000);
    } catch (e: any) {
      // keep the machine on a version that builds
      await git('reset', '--hard', from).catch(() => {});
      await run(npm(), ['run', 'build'], root, 10 * 60_000).catch(() => {});
      throw new Error(`build of ${to} failed, rolled back to ${from}: ${e.message}`);
    }
    const r: UpdateResult = { from, to, commits, installed, restarting: opts.restart !== false, forced: forced.length ? forced : undefined };
    if (r.restarting) scheduleRestart();
    return r;
  } catch (e: any) {
    return { error: e.message };
  }
}

/**
 * Restart the daemon shortly (so the current reply still goes out). Under systemd (Restart=on-failure) a
 * non-zero exit is enough; a detached daemon starts its replacement first, which waits for the port.
 */
export function scheduleRestart(delayMs = 1500): void {
  setTimeout(() => {
    if (process.env.INVOCATION_ID) process.exit(75);
    const log = fs.openSync(path.join(paths.home, 'daemon.log'), 'a');
    // a detached node waits 2 s (this process lets go of the port), then becomes the new daemon
    // `node -e code file`: file is process.argv[1] of the new daemon, as for `node file`
    const start = "setTimeout(() => import(require('node:url').pathToFileURL(process.argv[1]).href), 2000)";
    spawn(process.execPath, ['-e', start, process.argv[1]], { detached: true, stdio: ['ignore', log, log], env: process.env, windowsHide: true }).unref();
    process.exit(0);
  }, delayMs).unref();
}

/** One block per machine, short lines for a phone. */
export function formatUpdate(r: UpdateResult): string {
  const name = r.machine ?? 'this machine';
  if (r.error) return `❌ ${name}: ${r.error}`;
  const forced = (r.forced ?? []).map((f) => `  ⚠ ${f}`);
  if (!r.commits?.length) return [`✔ ${name}: up to date (${r.to})`, ...forced].join('\n');
  return [
    `✅ ${name}: ${r.from} → ${r.to} (${r.commits.length}${r.commits.length >= 10 ? '+' : ''} commit(s))${r.installed ? ' · dependencies installed' : ''}${r.restarting ? ' · restarting' : ''}`,
    ...r.commits.slice(0, 5).map((c) => `  • ${c.length > 70 ? `${c.slice(0, 69)}…` : c}`),
    ...forced,
  ].join('\n');
}

/** Shown in Telegram after the hub restarted itself. */
export const noticeFile = () => path.join(paths.home, 'update-notice.json');
