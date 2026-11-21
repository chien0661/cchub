import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paths, MARKETPLACE_NAME } from './paths.js';
import { copyDir, hashDir, isDir, readJson, writeJson } from './fsutil.js';
import { ensurePathFilter } from './librarySync.js';
import { git, run } from './exec.js';

export interface MarketplaceEntry {
  name: string;
  source: string | Record<string, unknown>;
  description?: string;
  version?: string;
}

export interface Marketplace {
  name: string;
  owner: { name: string; email?: string };
  description?: string;
  plugins: MarketplaceEntry[];
}

/** Where a library plugin came from, so `library update` can re-sync it. */
export interface PluginOrigin {
  kind: 'path' | 'github' | 'template' | 'local';
  /** path: absolute dir; github: owner/repo */
  location: string;
  subdir?: string;
  ref?: string;
  /** For marketplace sources: which plugin inside it. */
  pluginInSource?: string;
}

export interface PluginInfo {
  name: string;
  version: string;
  description?: string;
  dir: string;
  origin?: PluginOrigin;
}

const ORIGINS_FILE = () => path.join(paths.library, 'origins.json');
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

export function libraryExists(): boolean {
  return fs.existsSync(paths.marketplaceJson);
}

export function initLibrary(): void {
  fs.mkdirSync(paths.plugins, { recursive: true });
  fs.mkdirSync(paths.shared, { recursive: true });
  fs.mkdirSync(paths.mcpServers, { recursive: true });
  if (!fs.existsSync(paths.marketplaceJson)) {
    const mp: Marketplace = {
      name: MARKETPLACE_NAME,
      owner: { name: os.userInfo().username },
      description: 'CCHub shared library (skills, agents, hooks, MCP)',
      plugins: [],
    };
    writeJson(paths.marketplaceJson, mp);
  }
  const base = path.join(paths.shared, 'CLAUDE.base.md');
  if (!fs.existsSync(base)) fs.writeFileSync(base, '# Shared rules (managed by CCHub)\n');
  const sb = path.join(paths.shared, 'settings.base.json');
  if (!fs.existsSync(sb)) writeJson(sb, {});
  if (!fs.existsSync(ORIGINS_FILE())) writeJson(ORIGINS_FILE(), {});
  const gi = path.join(paths.library, '.gitignore');
  if (!fs.existsSync(gi)) fs.writeFileSync(gi, 'node_modules/\n*.log\n');
  if (!fs.existsSync(path.join(paths.library, '.git'))) {
    git(paths.library, 'init', '-q', '-b', 'main');
    commitLibrary('init library');
  }
}

function ensureLibrary(): void {
  if (!libraryExists()) throw new Error(`Library not initialised. Run: cchub library init`);
}

export function readMarketplace(): Marketplace {
  ensureLibrary();
  return readJson<Marketplace>(paths.marketplaceJson);
}

function writeMarketplace(mp: Marketplace): void {
  mp.plugins.sort((a, b) => a.name.localeCompare(b.name));
  writeJson(paths.marketplaceJson, mp);
}

function readOrigins(): Record<string, PluginOrigin> {
  return readJson(ORIGINS_FILE(), {});
}

export function listPlugins(): PluginInfo[] {
  const mp = readMarketplace();
  const origins = readOrigins();
  return mp.plugins.map((e) => {
    const dir = typeof e.source === 'string' ? path.join(paths.library, e.source) : '';
    const manifest = dir ? readJson<any>(path.join(dir, '.claude-plugin', 'plugin.json'), {}) : {};
    return {
      name: e.name,
      version: manifest.version ?? e.version ?? '0.0.0',
      description: manifest.description ?? e.description,
      dir,
      origin: origins[e.name],
    };
  });
}

export function getPlugin(name: string): PluginInfo | undefined {
  return listPlugins().find((p) => p.name === name);
}

function bumpPatch(v: string): string {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  if (!m) return '0.1.0';
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

/** Hash of a plugin dir with the manifest's `version` neutralised, so version-only diffs don't count. */
function contentHash(dir: string): string {
  const mf = path.join(dir, '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(mf)) return hashDir(dir);
  const orig = fs.readFileSync(mf, 'utf8');
  try {
    const m = JSON.parse(orig);
    delete m.version;
    fs.writeFileSync(mf, JSON.stringify(m));
    return hashDir(dir);
  } finally {
    fs.writeFileSync(mf, orig);
  }
}

export type UpsertResult = 'added' | 'updated' | 'unchanged';

/**
 * Put a fully-formed plugin directory (must contain .claude-plugin/plugin.json) into the library.
 * Bumps the patch version when content changed so Claude Code picks the update up.
 */
export function upsertPlugin(srcDir: string, origin?: PluginOrigin, opts: { description?: string } = {}): { name: string; result: UpsertResult; version: string } {
  ensureLibrary();
  const manifest = readJson<any>(path.join(srcDir, '.claude-plugin', 'plugin.json'));
  const name: string = manifest.name;
  if (!NAME_RE.test(name)) throw new Error(`Invalid plugin name "${name}" (kebab-case required)`);
  const dst = path.join(paths.plugins, name);
  const existed = isDir(dst);

  let result: UpsertResult = 'added';
  let version: string = manifest.version ?? '0.1.0';
  if (existed) {
    const oldVersion = readJson<any>(path.join(dst, '.claude-plugin', 'plugin.json'), {}).version ?? '0.1.0';
    if (contentHash(srcDir) === contentHash(dst)) {
      result = 'unchanged';
      version = oldVersion;
    } else {
      result = 'updated';
      // Respect an upstream version that moved forward; otherwise bump ours.
      version = manifest.version && manifest.version !== oldVersion && newer(manifest.version, oldVersion) ? manifest.version : bumpPatch(oldVersion);
    }
  }

  if (result !== 'unchanged') {
    fs.rmSync(dst, { recursive: true, force: true });
    copyDir(srcDir, dst);
    const mfPath = path.join(dst, '.claude-plugin', 'plugin.json');
    const mf = readJson<any>(mfPath);
    mf.version = version;
    writeJson(mfPath, mf);
  }

  const mp = readMarketplace();
  const entry: MarketplaceEntry = { name, source: `./plugins/${name}`, description: opts.description ?? manifest.description };
  const idx = mp.plugins.findIndex((p) => p.name === name);
  if (idx >= 0) mp.plugins[idx] = { ...mp.plugins[idx], ...entry };
  else mp.plugins.push(entry);
  writeMarketplace(mp);

  if (origin) {
    const o = readOrigins();
    o[name] = origin;
    writeJson(ORIGINS_FILE(), o);
  }
  return { name, result, version };
}

function newer(a: string, b: string): boolean {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
}

export function removePlugin(name: string): void {
  const mp = readMarketplace();
  mp.plugins = mp.plugins.filter((p) => p.name !== name);
  writeMarketplace(mp);
  fs.rmSync(path.join(paths.plugins, name), { recursive: true, force: true });
  const o = readOrigins();
  delete o[name];
  writeJson(ORIGINS_FILE(), o);
}

/** Classify a source directory. */
export function detectSource(dir: string): 'plugin' | 'marketplace' | 'skill' | 'bundle' {
  if (fs.existsSync(path.join(dir, '.claude-plugin', 'plugin.json'))) return 'plugin';
  if (fs.existsSync(path.join(dir, '.claude-plugin', 'marketplace.json'))) return 'marketplace';
  if (fs.existsSync(path.join(dir, 'SKILL.md'))) return 'skill';
  if (['skills', 'agents', 'commands', 'hooks'].some((d) => isDir(path.join(dir, d))) || isDir(path.join(dir, '.claude'))) return 'bundle';
  throw new Error(`Don't know how to import ${dir}: no plugin.json, marketplace.json, SKILL.md or skills/agents/commands dirs`);
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'plugin';
}

/** Build a temporary plugin dir that wraps a bare skill folder or a .claude-style bundle. */
function wrapAsPlugin(dir: string, kind: 'skill' | 'bundle', name: string): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-wrap-'));
  if (kind === 'skill') {
    copyDir(dir, path.join(tmp, 'skills', name));
  } else {
    const root = isDir(path.join(dir, '.claude')) && !['skills', 'agents', 'commands'].some((d) => isDir(path.join(dir, d))) ? path.join(dir, '.claude') : dir;
    for (const sub of ['skills', 'agents', 'commands', 'hooks']) {
      if (isDir(path.join(root, sub))) copyDir(path.join(root, sub), path.join(tmp, sub));
    }
    if (fs.existsSync(path.join(dir, '.mcp.json'))) fs.copyFileSync(path.join(dir, '.mcp.json'), path.join(tmp, '.mcp.json'));
  }
  writeJson(path.join(tmp, '.claude-plugin', 'plugin.json'), { name, version: '0.1.0', description: `Imported from ${dir}` });
  return tmp;
}

export interface AddResult { name: string; result: UpsertResult; version: string }

/** Import plugins from a local directory (plugin, marketplace, skill folder, or .claude bundle). */
export function addFromDir(dir: string, origin: PluginOrigin, opts: { name?: string; only?: string[] } = {}): AddResult[] {
  dir = path.resolve(dir);
  const kind = detectSource(dir);
  if (kind === 'plugin') {
    return [upsertPlugin(dir, origin)];
  }
  if (kind === 'marketplace') {
    const mp = readJson<Marketplace>(path.join(dir, '.claude-plugin', 'marketplace.json'));
    const out: AddResult[] = [];
    for (const e of mp.plugins) {
      if (opts.only && !opts.only.includes(e.name)) continue;
      if (typeof e.source !== 'string') {
        // External source (github/npm/...): reference it as-is, no local copy.
        const lib = readMarketplace();
        const i = lib.plugins.findIndex((p) => p.name === e.name);
        if (i >= 0) lib.plugins[i] = e; else lib.plugins.push(e);
        writeMarketplace(lib);
        out.push({ name: e.name, result: i >= 0 ? 'updated' : 'added', version: e.version ?? '' });
        continue;
      }
      const pdir = path.join(dir, e.source);
      let src = pdir;
      if (!fs.existsSync(path.join(pdir, '.claude-plugin', 'plugin.json'))) src = wrapAsPlugin(pdir, 'bundle', e.name);
      out.push(upsertPlugin(src, { ...origin, pluginInSource: e.name }, { description: e.description }));
    }
    return out;
  }
  const name = slug(opts.name ?? path.basename(dir));
  const tmp = wrapAsPlugin(dir, kind, name);
  try {
    return [upsertPlugin(tmp, origin)];
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Parse "owner/repo[/sub/dir][@ref]" or a full GitHub URL. */
export function parseGithubSpec(spec: string): { repo: string; subdir?: string; ref?: string } {
  let s = spec.replace(/^github:/, '').replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '');
  let ref: string | undefined;
  const at = s.lastIndexOf('@');
  if (at > 0) { ref = s.slice(at + 1); s = s.slice(0, at); }
  // Support /tree/<ref>/<subdir> URLs
  const tree = /^([^/]+\/[^/]+)\/tree\/([^/]+)(?:\/(.*))?$/.exec(s);
  if (tree) return { repo: tree[1], ref: ref ?? tree[2], subdir: tree[3] || undefined };
  const parts = s.split('/').filter(Boolean);
  if (parts.length < 2) throw new Error(`Bad GitHub spec: ${spec}`);
  return { repo: `${parts[0]}/${parts[1]}`, subdir: parts.slice(2).join('/') || undefined, ref };
}

/** Clone or fast-forward a GitHub repo into ~/.cchub/sources and return its local path. */
export function syncGithub(repo: string, ref?: string): string {
  const dir = path.join(paths.sources, repo.replace('/', '__'));
  const url = `https://github.com/${repo}.git`;
  if (!isDir(path.join(dir, '.git'))) {
    fs.mkdirSync(paths.sources, { recursive: true });
    const r = run('git', ['clone', '-q', '--depth', '50', url, dir]);
    if (r.code !== 0) throw new Error(`git clone ${url} failed: ${r.stderr}`);
  } else {
    run('git', ['-C', dir, 'fetch', '-q', '--tags', 'origin']);
  }
  if (ref) {
    const r = run('git', ['-C', dir, 'checkout', '-q', ref]);
    if (r.code !== 0) {
      run('git', ['-C', dir, 'fetch', '-q', '--depth', '50', 'origin', ref]);
      const r2 = run('git', ['-C', dir, 'checkout', '-q', 'FETCH_HEAD']);
      if (r2.code !== 0) throw new Error(`Cannot checkout ${ref} in ${repo}: ${r2.stderr}`);
    }
  } else {
    run('git', ['-C', dir, 'reset', '-q', '--hard', 'origin/HEAD']);
  }
  return dir;
}

export function addFromGithub(spec: string, opts: { name?: string; only?: string[] } = {}): AddResult[] {
  const { repo, subdir, ref } = parseGithubSpec(spec);
  const local = syncGithub(repo, ref);
  const dir = subdir ? path.join(local, subdir) : local;
  if (!isDir(dir)) throw new Error(`${subdir} not found in ${repo}`);
  return addFromDir(dir, { kind: 'github', location: repo, subdir, ref }, { name: opts.name ?? (subdir ? path.basename(subdir) : repo.split('/')[1]), only: opts.only });
}

/** Re-sync every plugin that has an upstream origin (github or path). Returns per-plugin results. */
export function updateFromOrigins(): AddResult[] {
  const origins = readOrigins();
  const results: AddResult[] = [];
  const synced = new Map<string, string>();
  for (const [name, o] of Object.entries(origins)) {
    try {
      let base: string;
      if (o.kind === 'github') {
        const key = `${o.location}@${o.ref ?? ''}`;
        base = synced.get(key) ?? syncGithub(o.location, o.ref);
        synced.set(key, base);
      } else if (o.kind === 'path') {
        base = o.location;
      } else continue; // template/local plugins are edited in place
      const dir = o.subdir ? path.join(base, o.subdir) : base;
      const res = addFromDir(dir, o, { name, only: o.pluginInSource ? [o.pluginInSource] : undefined });
      results.push(...res);
    } catch (e: any) {
      results.push({ name, result: 'unchanged', version: `error: ${e.message}` });
    }
  }
  return results;
}

/** Bump versions of plugins edited by hand in the library (detected via git status). */
export function bumpEditedPlugins(): string[] {
  const out = run('git', ['-C', paths.library, 'status', '--porcelain', '--', 'plugins']).stdout;
  const names = new Set<string>();
  for (const line of out.split('\n')) {
    const m = /plugins\/([^/]+)\//.exec(line);
    if (m) names.add(m[1]);
  }
  const bumped: string[] = [];
  for (const name of names) {
    const mf = path.join(paths.plugins, name, '.claude-plugin', 'plugin.json');
    if (!fs.existsSync(mf)) continue;
    const diff = run('git', ['-C', paths.library, 'diff', 'HEAD', '--', `plugins/${name}/.claude-plugin/plugin.json`]).stdout;
    if (/^[+-]\s*"version"/m.test(diff)) continue; // already bumped by hand
    const m = readJson<any>(mf);
    m.version = bumpPatch(m.version ?? '0.1.0');
    writeJson(mf, m);
    bumped.push(`${name}@${m.version}`);
  }
  return bumped;
}

export function commitLibrary(message: string): boolean {
  ensurePathFilter(paths.library);
  git(paths.library, 'add', '-A');
  const st = run('git', ['-C', paths.library, 'status', '--porcelain']).stdout.trim();
  if (!st) return false;
  const r = run('git', ['-C', paths.library, '-c', 'user.name=cchub', '-c', 'user.email=cchub@localhost', 'commit', '-q', '-m', message]);
  if (r.code !== 0) throw new Error(`git commit failed: ${r.stderr}`);
  return true;
}

export function libraryLog(n = 20): string {
  return run('git', ['-C', paths.library, 'log', `-${n}`, '--format=%h %ad %s', '--date=short']).stdout;
}
