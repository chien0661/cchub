import fs from 'node:fs';
import path from 'node:path';
import { paths, MARKETPLACE_NAME } from './paths.js';
import { isDir, mergeSettings, readJson, writeJson } from './fsutil.js';
import { listPlugins, libraryExists } from './library.js';
import * as cli from './claudeCli.js';
import { defaultProjectName, findProject, listProjects, upsertProject, type Project } from './registry.js';

export const BLOCK_BEGIN = '<!-- cchub:begin (managed, do not edit inside) -->';
export const BLOCK_END = '<!-- cchub:end -->';

export function managedBlock(dir: string): string {
  const lines = [BLOCK_BEGIN, `@${path.join(paths.shared, 'CLAUDE.base.md')}`];
  if (fs.existsSync(path.join(dir, 'PROJECT.md'))) lines.push('@PROJECT.md');
  lines.push(BLOCK_END);
  return lines.join('\n');
}

/** Insert or refresh the managed import block at the top of CLAUDE.md, keeping project content. */
export function writeClaudeMd(dir: string, opts: { replaceBody?: boolean } = {}): void {
  const file = path.join(dir, 'CLAUDE.md');
  const block = managedBlock(dir);
  let body = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const re = new RegExp(`${escapeRe(BLOCK_BEGIN)}[\\s\\S]*?${escapeRe(BLOCK_END)}\\n?`);
  body = body.replace(re, '');
  if (opts.replaceBody) body = '';
  const header = body.trim() ? '' : '\n# Project notes\n\nProject-specific rules go below. Shared rules come from the CCHub library; project details live in PROJECT.md.\n';
  fs.writeFileSync(file, `${block}\n${header}${body ? '\n' + body.replace(/^\n+/, '') : ''}`);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function ensureProjectMd(dir: string, name: string): void {
  const file = path.join(dir, 'PROJECT.md');
  if (fs.existsSync(file)) return;
  fs.writeFileSync(file, `# ${name}\n\n## Repositories\n\n- (path) — (purpose)\n\n## Tech stack\n\n## Architecture\n\n## Conventions\n`);
}

function isLegacyHook(h: any): boolean {
  const cmd = [h?.command, ...(h?.args ?? [])].join(' ');
  return /\.claude\/hooks\//.test(cmd);
}

/** Remove hooks that pointed at the old per-project copies (now shipped by plugins). */
export function stripLegacyHooks(settings: any): number {
  let removed = 0;
  if (!settings.hooks) return 0;
  for (const [event, groups] of Object.entries<any[]>(settings.hooks)) {
    const kept = groups
      .map((g) => {
        const before = g.hooks?.length ?? 0;
        const hooks = (g.hooks ?? []).filter((h: any) => !isLegacyHook(h));
        removed += before - hooks.length;
        return { ...g, hooks };
      })
      .filter((g) => g.hooks.length > 0);
    if (kept.length) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  return removed;
}

/**
 * A rule the library now lists under `ask` (it used to be under `deny`) is taken out of the project's deny list:
 * arrays are merged as a union, so the old deny entry would otherwise stay and win over the new ask rule.
 */
export function dropDenyMovedToAsk(merged: any, base: any): void {
  const ask = new Set<string>(base?.permissions?.ask ?? []);
  const deny = merged?.permissions?.deny;
  if (!ask.size || !Array.isArray(deny)) return;
  merged.permissions.deny = deny.filter((r: string) => !ask.has(r));
}

/** Merge shared settings.base.json into the project's .claude/settings.json (project values win). */
export function syncProjectSettings(dir: string, plugins: string[]): { file: string; legacyHooksRemoved: number } {
  const file = path.join(dir, '.claude', 'settings.json');
  const project = readJson<any>(file, {});
  const base = readJson<any>(path.join(paths.shared, 'settings.base.json'), {});
  const merged = mergeSettings(base, project);
  dropDenyMovedToAsk(merged, base);
  const legacyHooksRemoved = stripLegacyHooks(merged);
  merged.extraKnownMarketplaces = {
    ...(merged.extraKnownMarketplaces ?? {}),
    [MARKETPLACE_NAME]: { source: { source: 'directory', path: paths.library } },
  };
  const enabled = { ...(merged.enabledPlugins ?? {}) };
  for (const k of Object.keys(enabled)) if (k.endsWith(`@${MARKETPLACE_NAME}`) && !plugins.includes(k.split('@')[0])) delete enabled[k];
  for (const p of plugins) enabled[`${p}@${MARKETPLACE_NAME}`] = true;
  merged.enabledPlugins = enabled;
  writeJson(file, merged);
  return { file, legacyHooksRemoved: legacyHooksRemoved + stripLegacyHooksInLocal(dir) };
}

/** settings.local.json of old copies also carries the template hooks (.claude/hooks/...). */
export function stripLegacyHooksInLocal(dir: string): number {
  const file = path.join(dir, '.claude', 'settings.local.json');
  if (!fs.existsSync(file)) return 0;
  const local = readJson<any>(file, {});
  const n = stripLegacyHooks(local);
  if (n) writeJson(file, local);
  return n;
}

export interface InstallOptions {
  name?: string;
  plugins?: string[];
  /** Don't call the claude CLI (tests / offline). Settings are still written. */
  noClaude?: boolean;
}

export interface InstallResult {
  project: Project;
  installed: string[];
  warnings: string[];
}

export function installProject(dir: string, opts: InstallOptions = {}): InstallResult {
  if (!libraryExists()) throw new Error('Library not initialised. Run: cchub library init (or cchub library import-template <dir>)');
  dir = path.resolve(dir);
  if (!isDir(dir)) throw new Error(`Not a directory: ${dir}`);
  const existing = findProject(dir);
  const name = opts.name ?? existing?.name ?? defaultProjectName(dir);
  const available = new Set(listPlugins().map((p) => p.name));
  const plugins = opts.plugins ?? existing?.plugins ?? (available.has('cw-core') ? ['cw-core'] : []);
  const unknown = plugins.filter((p) => !available.has(p));
  if (unknown.length) throw new Error(`Unknown plugin(s): ${unknown.join(', ')}. See: cchub library list`);

  const warnings: string[] = [];
  ensureProjectMd(dir, name);
  writeClaudeMd(dir);
  const { legacyHooksRemoved } = syncProjectSettings(dir, plugins);
  if (legacyHooksRemoved) warnings.push(`removed ${legacyHooksRemoved} legacy hook(s) pointing at .claude/hooks/`);

  const installed: string[] = [];
  if (!opts.noClaude) {
    if (!cli.claudeAvailable()) {
      warnings.push('claude CLI not found: settings written, run `claude plugin install <name>@cchub --scope project` later');
    } else {
      try { cli.marketplaceAdd(paths.library, dir); } catch (e: any) {
        if (!/already/i.test(e.message)) warnings.push(e.message);
      }
      const current = installedFor(dir);
      for (const p of plugins) {
        try {
          if (current.has(p)) cli.pluginUpdate(p, dir);
          else cli.pluginInstall(p, dir);
          installed.push(p);
        } catch (e: any) { warnings.push(e.message); }
      }
      for (const p of current.keys()) {
        if (!plugins.includes(p)) cli.pluginUninstall(p, dir);
      }
    }
  }

  const project = upsertProject({ name, path: dir, plugins, addedAt: existing?.addedAt ?? new Date().toISOString(), migratedFrom: existing?.migratedFrom });
  return { project, installed, warnings };
}

/** cchub plugins installed for this project dir -> installed version. */
export function installedFor(dir: string): Map<string, cli.InstalledPlugin> {
  const out = new Map<string, cli.InstalledPlugin>();
  for (const p of cli.pluginList(dir)) {
    const [name, mp] = p.id.split('@');
    if (mp !== MARKETPLACE_NAME || p.scope !== 'project') continue;
    if (p.projectPath && path.resolve(p.projectPath) !== dir) continue;
    out.set(name, p);
  }
  return out;
}

export interface PluginStatus {
  name: string;
  library: string;
  installed?: string;
  state: 'ok' | 'outdated' | 'missing' | 'error';
  errors?: string[];
}

export interface ProjectStatus {
  project: Project;
  exists: boolean;
  plugins: PluginStatus[];
  /** Project-local skills/agents that shadow a library one (customisations). */
  overrides: string[];
  /** Leftovers from the copied template that the migrator would clean. */
  legacy: string[];
}

export function projectStatus(p: Project, opts: { noClaude?: boolean } = {}): ProjectStatus {
  const exists = isDir(p.path);
  const lib = new Map(listPlugins().map((x) => [x.name, x]));
  const inst = exists && !opts.noClaude ? installedFor(p.path) : new Map<string, cli.InstalledPlugin>();
  const plugins: PluginStatus[] = p.plugins.map((name) => {
    const l = lib.get(name);
    const i = inst.get(name);
    let state: PluginStatus['state'] = 'ok';
    if (!i) state = 'missing';
    else if (i.errors?.length) state = 'error';
    else if (l && i.version !== l.version) state = 'outdated';
    return { name, library: l?.version ?? '?', installed: i?.version, state, errors: i?.errors };
  });

  const overrides: string[] = [];
  if (exists) {
    const libSkills = new Set<string>(), libAgents = new Set<string>();
    for (const name of p.plugins) {
      const d = lib.get(name)?.dir;
      if (!d) continue;
      if (isDir(path.join(d, 'skills'))) fs.readdirSync(path.join(d, 'skills')).forEach((s) => libSkills.add(s));
      if (isDir(path.join(d, 'agents'))) fs.readdirSync(path.join(d, 'agents')).forEach((s) => libAgents.add(s));
    }
    const ps = path.join(p.path, '.claude', 'skills');
    if (isDir(ps)) for (const s of fs.readdirSync(ps)) if (libSkills.has(s)) overrides.push(`skill:${s}`);
    const pa = path.join(p.path, '.claude', 'agents');
    if (isDir(pa)) for (const s of fs.readdirSync(pa)) if (libAgents.has(s)) overrides.push(`agent:${s.replace(/\.md$/, '')}`);
  }

  const legacy: string[] = [];
  if (exists) {
    for (const rel of ['.claude/hooks', 'mcp-servers', 'scripts', '.template-version']) {
      if (fs.existsSync(path.join(p.path, rel))) legacy.push(rel);
    }
  }
  return { project: p, exists, plugins, overrides, legacy };
}

export interface UpdateReport { project: string; updated: string[]; errors: string[] }

/** Refresh the marketplace once, then bring every registered project to the library versions. */
export function updateAllProjects(opts: { only?: string } = {}): UpdateReport[] {
  const mu = cli.marketplaceUpdate();
  const reports: UpdateReport[] = [];
  if (mu.code !== 0) reports.push({ project: '(marketplace)', updated: [], errors: [(mu.stderr || mu.stdout).trim()] });
  for (const p of listProjects()) {
    if (opts.only && p.name !== opts.only) continue;
    const rep: UpdateReport = { project: p.name, updated: [], errors: [] };
    if (!isDir(p.path)) { rep.errors.push(`missing dir ${p.path}`); reports.push(rep); continue; }
    syncProjectSettings(p.path, p.plugins);
    writeClaudeMd(p.path);
    for (const s of projectStatus(p).plugins) {
      if (s.state === 'ok') continue;
      const r = s.state === 'missing' ? safe(() => cli.pluginInstall(s.name, p.path)) : cli.pluginUpdate(s.name, p.path);
      if (r.code === 0) rep.updated.push(`${s.name} ${s.installed ?? '-'} -> ${s.library}`);
      else rep.errors.push(`${s.name}: ${(r.stderr || r.stdout).trim()}`);
    }
    reports.push(rep);
  }
  return reports;
}

function safe(fn: () => void): { code: number; stdout: string; stderr: string } {
  try { fn(); return { code: 0, stdout: '', stderr: '' }; } catch (e: any) { return { code: 1, stdout: '', stderr: e.message }; }
}
