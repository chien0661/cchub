/**
 * Share the library between machines through a git remote (e.g. a private GitHub repo).
 *
 * Library files contain this machine's absolute library path (agents and docs point Claude at
 * templates/guides there). A git clean/smudge filter stores that path as LIB_TOKEN in git and
 * expands it to the local path on checkout, so every machine gets working absolute paths.
 * node_modules are not committed; they are installed after clone/pull.
 */
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.js';
import { isDir, readJson } from './fsutil.js';
import { run, git } from './exec.js';
import { bumpEditedPlugins, commitLibrary, libraryExists } from './library.js';

export const LIB_TOKEN = '@@CCHUB_LIBRARY@@';
const FILTER = 'cchubpath';
const TEXT_GLOBS = ['*.md', '*.js', '*.mjs', '*.cjs', '*.ts', '*.json', '*.sh', '*.py', '*.yaml', '*.yml', '*.txt', '*.toml'];

/** Network git calls must fail instead of waiting for a password prompt (we run headless too). */
const netEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes' });

function sedEscape(s: string): string {
  return s.replace(/[\\|&.*^$[\]]/g, '\\$&');
}

/** Filter commands for this machine's library path. */
export function pathFilterCommands(libDir = paths.library): { clean: string; smudge: string } {
  const lib = path.resolve(libDir);
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return {
    clean: `sed -e ${q(`s|${sedEscape(lib)}|${LIB_TOKEN}|g`)}`,
    smudge: `sed -e ${q(`s|${LIB_TOKEN}|${lib.replace(/[\\|&]/g, '\\$&')}|g`)}`,
  };
}

export function gitattributes(): string {
  return `# cchub: absolute library paths are stored as ${LIB_TOKEN} and expanded per machine\n${TEXT_GLOBS.map((g) => `${g} filter=${FILTER}`).join('\n')}\n`;
}

/** git -c options so a fresh clone checks files out with local paths. */
export function filterCloneArgs(libDir = paths.library): string[] {
  const f = pathFilterCommands(libDir);
  return ['-c', `filter.${FILTER}.clean=${f.clean}`, '-c', `filter.${FILTER}.smudge=${f.smudge}`];
}

/**
 * Make sure the library repo uses the path filter. On first use this re-stages every file
 * through it (git add --renormalize) so the repo content becomes machine independent.
 * Returns true when files were renormalised.
 */
export function ensurePathFilter(libDir = paths.library): boolean {
  if (!fs.existsSync(path.join(libDir, '.git'))) return false;
  const f = pathFilterCommands(libDir);
  git(libDir, 'config', `filter.${FILTER}.clean`, f.clean);
  git(libDir, 'config', `filter.${FILTER}.smudge`, f.smudge);
  const attr = path.join(libDir, '.gitattributes');
  const want = gitattributes();
  if (fs.existsSync(attr) && fs.readFileSync(attr, 'utf8') === want) return false;
  fs.writeFileSync(attr, want);
  git(libDir, 'add', '--renormalize', '.');
  return true;
}

export function libraryRemote(): string | undefined {
  const r = run('git', ['-C', paths.library, 'remote', 'get-url', 'origin']);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

export function setLibraryRemote(url: string): void {
  if (!libraryExists()) throw new Error('Library not initialised (cchub library init, import-template or clone)');
  if (libraryRemote()) git(paths.library, 'remote', 'set-url', 'origin', url);
  else git(paths.library, 'remote', 'add', 'origin', url);
}

function branch(): string {
  return run('git', ['-C', paths.library, 'rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim() || 'master';
}

function head(): string {
  return run('git', ['-C', paths.library, 'rev-parse', 'HEAD']).stdout.trim();
}

/** Commit hand edits (bumping versions of touched plugins) so they can be pushed or rebased. */
export function commitPending(message = 'library edits'): string[] {
  ensurePathFilter();
  const bumped = bumpEditedPlugins();
  const msg = bumped.length ? `${message}: ${bumped.join(', ')}` : message;
  commitLibrary(msg);
  return bumped;
}

export interface PushResult { bumped: string[]; branch: string; output: string }

export function libraryPush(): PushResult {
  if (!libraryRemote()) throw new Error('No remote. Run: cchub library remote <git-url>');
  const bumped = commitPending();
  const b = branch();
  const r = run('git', ['-C', paths.library, 'push', '-u', 'origin', b], { env: netEnv() });
  if (r.code !== 0) {
    const msg = (r.stderr || r.stdout).trim();
    if (/rejected|fetch first|non-fast-forward/.test(msg)) throw new Error('remote has newer commits: run `cchub library pull` first, then push');
    throw new Error(`git push failed: ${msg}`);
  }
  return { bumped, branch: b, output: (r.stderr || r.stdout).trim() };
}

export interface PullResult {
  changed: boolean;
  from: string;
  to: string;
  /** Files changed by the pull (relative to the library). */
  files: string[];
  /** Plugin versions after the pull, for those touched. */
  plugins: string[];
  warnings: string[];
}

export function libraryPull(): PullResult {
  if (!libraryRemote()) throw new Error('No remote. Run: cchub library remote <git-url>');
  commitPending('local edits before pull');
  const from = head();
  const r = run('git', ['-C', paths.library, '-c', 'user.name=cchub', '-c', 'user.email=cchub@localhost', 'pull', '--rebase', 'origin', branch()], { env: netEnv() });
  if (r.code !== 0) {
    run('git', ['-C', paths.library, 'rebase', '--abort']);
    throw new Error(`git pull failed (both machines edited the same files?). Resolve in ${paths.library} by hand.\n${(r.stderr || r.stdout).trim()}`);
  }
  const to = head();
  const files = from === to ? [] : run('git', ['-C', paths.library, 'diff', '--name-only', from, to]).stdout.split('\n').filter(Boolean);
  const warnings = installLibraryDeps(files);
  const touched = new Set(files.map((f) => /^plugins\/([^/]+)\//.exec(f)?.[1]).filter(Boolean) as string[]);
  const plugins = [...touched].map((n) => `${n}@${readJson<any>(path.join(paths.plugins, n, '.claude-plugin', 'plugin.json'), {}).version ?? '?'}`);
  return { changed: from !== to, from, to, files, plugins, warnings };
}

/** Clone a shared library onto a machine that has none yet. */
export function libraryClone(url: string): { warnings: string[] } {
  if (libraryExists()) throw new Error(`a library already exists at ${paths.library}`);
  if (fs.existsSync(paths.library) && fs.readdirSync(paths.library).length) throw new Error(`${paths.library} is not empty`);
  fs.mkdirSync(path.dirname(paths.library), { recursive: true });
  const r = run('git', ['clone', ...filterCloneArgs(), url, paths.library], { env: netEnv() });
  if (r.code !== 0) throw new Error(`git clone failed: ${(r.stderr || r.stdout).trim()}`);
  ensurePathFilter();
  return { warnings: installLibraryDeps() };
}

/**
 * npm ci where a package.json lives (plugins/*, mcp-servers/*) and node_modules is missing or
 * its manifest changed in `changedFiles`; build MCP servers that have a build script but no dist.
 */
export function installLibraryDeps(changedFiles?: string[]): string[] {
  const warnings: string[] = [];
  const dirs: string[] = [];
  for (const parent of [paths.plugins, paths.mcpServers]) {
    if (!isDir(parent)) continue;
    for (const d of fs.readdirSync(parent)) if (fs.existsSync(path.join(parent, d, 'package.json'))) dirs.push(path.join(parent, d));
  }
  for (const dir of dirs) {
    const rel = path.relative(paths.library, dir);
    const manifestChanged = !!changedFiles?.some((f) => f === `${rel}/package.json` || f === `${rel}/package-lock.json`);
    if (isDir(path.join(dir, 'node_modules')) && !manifestChanged) continue;
    const hasLock = fs.existsSync(path.join(dir, 'package-lock.json'));
    let r = run('npm', [hasLock ? 'ci' : 'install', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir });
    if (r.code !== 0 && hasLock) r = run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir });
    // npm may rewrite the committed lock file or create one; keep the tree clean
    if (hasLock) run('git', ['-C', paths.library, 'checkout', '--', `${rel}/package-lock.json`]);
    else fs.rmSync(path.join(dir, 'package-lock.json'), { force: true });
    if (r.code !== 0) { warnings.push(`npm install in ${rel} failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`); continue; }
    const pkg = readJson<any>(path.join(dir, 'package.json'), {});
    if (pkg.scripts?.build && !isDir(path.join(dir, 'dist'))) {
      const b = run('npm', ['run', 'build', '--silent'], { cwd: dir });
      if (b.code !== 0) warnings.push(`build of ${rel} failed`);
    }
  }
  return warnings;
}

export interface SyncStatus { remote?: string; branch: string; ahead: number; behind: number; dirty: boolean; fetchError?: string }

export function librarySyncStatus(fetch = true): SyncStatus {
  const remote = libraryRemote();
  const b = branch();
  const dirty = !!run('git', ['-C', paths.library, 'status', '--porcelain']).stdout.trim();
  if (!remote) return { branch: b, ahead: 0, behind: 0, dirty };
  let fetchError: string | undefined;
  if (fetch) {
    const f = run('git', ['-C', paths.library, 'fetch', '-q', 'origin'], { env: netEnv() });
    if (f.code !== 0) fetchError = (f.stderr || f.stdout).trim();
  }
  const c = run('git', ['-C', paths.library, 'rev-list', '--left-right', '--count', `HEAD...origin/${b}`]);
  const [ahead, behind] = c.code === 0 ? c.stdout.trim().split(/\s+/).map(Number) : [0, 0];
  return { remote, branch: b, ahead, behind, dirty, fetchError };
}
