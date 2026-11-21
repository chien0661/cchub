/**
 * Migrates a project that contains a copied claude-workspace-template to CCHub:
 * shared parts are removed (they now come from library plugins), project data is kept,
 * customised skills/agents are kept as project overrides. Always backs up first.
 */
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.js';
import { hashDir, hashFile, isDir, readJson, walk, writeJson } from './fsutil.js';
import { listPlugins } from './library.js';
import { run } from './exec.js';
import { DROPPED_SKILLS, PLUGIN_SPECS, rewriteMarkdown } from './templateConverter.js';
import { installProject, writeClaudeMd, type InstallResult } from './installer.js';
import { defaultProjectName, findProject, upsertProject } from './registry.js';

export type Action =
  | { kind: 'remove'; path: string; reason: string }
  | { kind: 'keep'; path: string; reason: string }
  | { kind: 'override'; path: string; reason: string; diff?: string }
  | { kind: 'replace-claude-md'; path: string; reason: string }
  | { kind: 'rewrite-mcp'; path: string; reason: string; servers: string[] };

export interface MigrationPlan {
  dir: string;
  name: string;
  legacyVersion: string;
  templateVersion: string;
  templateDir: string;
  sameVersion: boolean;
  plugins: string[];
  actions: Action[];
  /** Skills/agents that differ from the template but will be replaced by the library version. */
  replacedModified: { path: string; diff: string }[];
}

export interface PlanOptions {
  name?: string;
  /** Skill/agent names to keep as project overrides even when the copy is older than the template. */
  keep?: string[];
  /** Keep every modified skill/agent as an override, regardless of version. */
  keepAllModified?: boolean;
  plugins?: string[];
}

/** Template root files that only matter inside the template repo itself. */
const TEMPLATE_ONLY_FILES = ['README.md', 'CHANGELOG.md', 'MAINTAINER.md', 'LICENSE', '.env.example', '.mcp.json.example',
  '.claude/SETTINGS_README.md', '.claude/settings.local.json.example', '.claude/agents/README.md', 'docs/README.md'];
const TEMPLATE_DIRS = ['deployment', 'docs/guide', 'docs/templates'];

function templateDirFromLibrary(): string {
  const origin = listPlugins().find((p) => p.name === 'cw-core')?.origin;
  if (!origin || origin.kind !== 'template') throw new Error('cw-core was not imported from a template. Run: cchub library import-template <template-dir>');
  return origin.location;
}

function diffOf(a: string, b: string, max = 4000): string {
  const r = run('diff', ['-ru', '--exclude=node_modules', a, b]);
  const out = r.stdout.trim();
  return out.length > max ? out.slice(0, max) + `\n... (${out.length - max} more chars)` : out;
}

function same(a: string, b: string): boolean {
  if (!fs.existsSync(a) || !fs.existsSync(b)) return false;
  if (isDir(a) !== isDir(b)) return false;
  return isDir(a) ? hashDir(a) === hashDir(b) : hashFile(a) === hashFile(b);
}

/** Directory to migrate: accepts the project root or its claude-workspace folder. */
export function resolveLegacyDir(dir: string): string {
  dir = path.resolve(dir);
  if (fs.existsSync(path.join(dir, '.template-version'))) return dir;
  const nested = path.join(dir, 'claude-workspace');
  if (fs.existsSync(path.join(nested, '.template-version'))) return nested;
  throw new Error(`No .template-version in ${dir} (or ${nested}): not a claude-workspace copy`);
}

export function planMigration(dirIn: string, opts: PlanOptions = {}): MigrationPlan {
  const dir = resolveLegacyDir(dirIn);
  const tdir = templateDirFromLibrary();
  const legacyVersion = readJson<any>(path.join(dir, '.template-version')).version ?? 'unknown';
  const templateVersion = readJson<any>(path.join(tdir, '.template-version'), { version: 'unknown' }).version;
  const sameVersion = legacyVersion === templateVersion;
  const keep = new Set(opts.keep ?? []);
  const actions: Action[] = [];
  const replacedModified: MigrationPlan['replacedModified'] = [];

  const libSkills = new Set(PLUGIN_SPECS.flatMap((s) => s.skills));
  const decide = (rel: string, tpl: string, label: string) => {
    const abs = path.join(dir, rel);
    if (same(abs, tpl)) { actions.push({ kind: 'remove', path: rel, reason: 'identical to template, now from library' }); return; }
    if (!fs.existsSync(tpl)) { actions.push({ kind: 'keep', path: rel, reason: 'not in template (project-specific)' }); return; }
    const diff = diffOf(tpl, abs);
    if (opts.keepAllModified || keep.has(label) || sameVersion) {
      actions.push({ kind: 'override', path: rel, reason: sameVersion ? 'customised (same template version)' : 'kept by request', diff });
    } else {
      actions.push({ kind: 'remove', path: rel, reason: `differs from template ${templateVersion} (copy is ${legacyVersion}); replaced by library, diff in report` });
      replacedModified.push({ path: rel, diff });
    }
  };

  // skills
  const sk = path.join(dir, '.claude', 'skills');
  if (isDir(sk)) {
    for (const s of fs.readdirSync(sk).filter((x) => isDir(path.join(sk, x)))) {
      const rel = `.claude/skills/${s}`;
      if (DROPPED_SKILLS.includes(s)) actions.push({ kind: 'remove', path: rel, reason: 'replaced by CCHub' });
      else if (libSkills.has(s)) decide(rel, path.join(tdir, rel), s);
      else actions.push({ kind: 'keep', path: rel, reason: 'project-specific skill' });
    }
  }
  // agents
  const ag = path.join(dir, '.claude', 'agents');
  if (isDir(ag)) {
    for (const f of fs.readdirSync(ag).filter((x) => x.endsWith('.md') && x !== 'README.md')) {
      decide(`.claude/agents/${f}`, path.join(tdir, '.claude', 'agents', f), f.replace(/\.md$/, ''));
    }
  }
  // hooks: always provided by plugins now; customisations are reported, not kept active
  const hk = path.join(dir, '.claude', 'hooks');
  if (isDir(hk)) {
    for (const f of fs.readdirSync(hk)) {
      const rel = `.claude/hooks/${f}`;
      const tpl = path.join(tdir, rel);
      if (f.endsWith('.log')) { actions.push({ kind: 'remove', path: rel, reason: 'hook log file' }); continue; }
      if (same(path.join(dir, rel), tpl) || !fs.existsSync(tpl)) {
        actions.push(fs.existsSync(tpl) ? { kind: 'remove', path: rel, reason: 'hook now from plugin' } : { kind: 'keep', path: rel, reason: 'project-specific hook' });
      } else {
        actions.push({ kind: 'remove', path: rel, reason: 'hook now from plugin (local changes saved in report/backup)' });
        replacedModified.push({ path: rel, diff: diffOf(tpl, path.join(dir, rel)) });
      }
    }
  }
  // scripts: remove template ones, keep anything else
  for (const rel of walk(path.join(dir, 'scripts')).map((f) => `scripts/${f}`)) {
    const tpl = path.join(tdir, rel);
    if (same(path.join(dir, rel), tpl)) actions.push({ kind: 'remove', path: rel, reason: 'template script, now in plugin' });
    else if (fs.existsSync(tpl) && !sameVersion) actions.push({ kind: 'remove', path: rel, reason: `older template script (${legacyVersion}), now in plugin` });
    else actions.push({ kind: 'keep', path: rel, reason: fs.existsSync(tpl) ? 'customised script' : 'project script' });
  }
  // MCP servers: shared copy in the library
  const mcpDir = path.join(dir, 'mcp-servers');
  const moved: string[] = [];
  if (isDir(mcpDir)) {
    for (const s of fs.readdirSync(mcpDir).filter((x) => isDir(path.join(mcpDir, x)))) {
      if (isDir(path.join(paths.mcpServers, s))) {
        actions.push({ kind: 'remove', path: `mcp-servers/${s}`, reason: 'shared at library/mcp-servers' });
        moved.push(s);
      } else actions.push({ kind: 'keep', path: `mcp-servers/${s}`, reason: 'not in library' });
    }
  }
  if (moved.length && fs.existsSync(path.join(dir, '.mcp.json'))) {
    actions.push({ kind: 'rewrite-mcp', path: '.mcp.json', reason: 'point servers at library/mcp-servers', servers: moved });
  }
  // template-only files and dirs
  for (const rel of TEMPLATE_ONLY_FILES) {
    if (!fs.existsSync(path.join(dir, rel))) continue;
    actions.push(same(path.join(dir, rel), path.join(tdir, rel)) || !sameVersion
      ? { kind: 'remove', path: rel, reason: 'template file' }
      : { kind: 'keep', path: rel, reason: 'differs from template' });
  }
  for (const rel of TEMPLATE_DIRS) {
    if (!isDir(path.join(dir, rel))) continue;
    if (same(path.join(dir, rel), path.join(tdir, rel)) || (rel !== 'docs/templates' && !sameVersion)) {
      actions.push({ kind: 'remove', path: rel, reason: 'template docs, now in library' });
    } else actions.push({ kind: 'keep', path: rel, reason: rel === 'docs/templates' ? 'customised templates (used as project override)' : 'differs from template' });
  }
  // root package.json from the template (only dependency: yaml)
  const pkg = readJson<any>(path.join(dir, 'package.json'), null as any);
  if (pkg && (pkg.name === 'template-ai-team' || pkg.name === 'claude-workspace-template')) {
    for (const rel of ['package.json', 'package-lock.json', 'node_modules']) {
      if (fs.existsSync(path.join(dir, rel))) actions.push({ kind: 'remove', path: rel, reason: 'template package (deps now in plugin)' });
    }
  }
  // CLAUDE.md
  if (fs.existsSync(path.join(dir, 'CLAUDE.md'))) {
    const isTemplate = same(path.join(dir, 'CLAUDE.md'), path.join(tdir, 'CLAUDE.md')) || !sameVersion;
    actions.push(isTemplate
      ? { kind: 'replace-claude-md', path: 'CLAUDE.md', reason: 'template rules now imported from library' }
      : { kind: 'keep', path: 'CLAUDE.md', reason: 'customised; library import block will be prepended (check for duplicated rules)' });
  }
  if (fs.existsSync(path.join(dir, '.template-version'))) actions.push({ kind: 'remove', path: '.template-version', reason: 'tracked by CCHub registry' });

  // plugins to enable
  let plugins = opts.plugins;
  if (!plugins) {
    plugins = ['cw-core'];
    const settings = readJson<any>(path.join(dir, '.claude', 'settings.json'), {});
    if (JSON.stringify(settings.hooks ?? {}).includes('context-hook')) plugins.push('cw-memory');
    const mcp = readJson<any>(path.join(dir, '.mcp.json'), {});
    const atlassianMcp = Object.keys(mcp.mcpServers ?? {}).some((k) => k.startsWith('atlassian'));
    const atlassianEdited = actions.some((a) => /skills\/(jira|confluence)$/.test(a.path) && a.kind !== 'remove')
      || replacedModified.some((r) => /skills\/(jira|confluence)$/.test(r.path));
    if (atlassianMcp || atlassianEdited) plugins.push('cw-atlassian');
  }
  const name = opts.name ?? findProject(dir)?.name ?? defaultProjectName(dir);
  return { dir, name, legacyVersion, templateVersion, templateDir: tdir, sameVersion, plugins, actions, replacedModified };
}

/** Make a kept override work without the deleted project scripts/ dir. */
function patchOverride(abs: string): void {
  const plugin = (sub: string) => {
    const owner = PLUGIN_SPECS.find((s) => s.skills.includes(sub))?.name ?? 'cw-core';
    return path.join(paths.plugins, owner);
  };
  const skillName = /\.claude\/skills\/([^/]+)/.exec(abs)?.[1];
  const root = plugin(skillName ?? '');
  const scriptsInPlugin = new Set(walk(path.join(root, 'scripts')).flatMap((f) => [f, f.split('/')[0]]));
  const files = isDir(abs) ? walk(abs).map((f) => path.join(abs, f)) : [abs];
  for (const f of files) {
    const t = fs.readFileSync(f, 'utf8');
    let out = t;
    if (f.endsWith('.md')) out = rewriteMarkdown(t, { pluginRoot: root, scriptsInPlugin, agentsInPlugin: false });
    if (f.endsWith('.js') || f.endsWith('.mjs')) out = t.split("'../../../scripts/").join(`'${root}/scripts/`);
    if (out !== t) fs.writeFileSync(f, out);
  }
}

export interface MigrationResult {
  plan: MigrationPlan;
  backup: string;
  report: string;
  install?: InstallResult;
}

export function renderPlan(plan: MigrationPlan): string {
  const lines = [
    `# Migration of ${plan.name}`,
    ``,
    `- Folder: ${plan.dir}`,
    `- Copy version: ${plan.legacyVersion}, library template: ${plan.templateVersion}${plan.sameVersion ? '' : ' (copy is older: modified files are replaced by the library unless --keep)'}`,
    `- Plugins: ${plan.plugins.join(', ')}`,
    ``,
  ];
  const group = (k: Action['kind'], title: string) => {
    const xs = plan.actions.filter((a) => a.kind === k);
    if (!xs.length) return;
    lines.push(`## ${title} (${xs.length})`, '');
    for (const a of xs) lines.push(`- \`${a.path}\` — ${a.reason}`);
    lines.push('');
  };
  group('override', 'Kept as project overrides');
  group('replace-claude-md', 'Replaced by library import');
  group('rewrite-mcp', 'Rewritten');
  group('keep', 'Kept as is');
  group('remove', 'Removed');
  if (plan.replacedModified.length) {
    lines.push(`## Local changes replaced by the library (review these)`, '');
    for (const r of plan.replacedModified) lines.push(`### ${r.path}`, '', '```diff', r.diff || '(binary or empty diff)', '```', '');
  }
  const ov = plan.actions.filter((a): a is Extract<Action, { kind: 'override' }> => a.kind === 'override' && !!a.diff);
  if (ov.length) {
    lines.push(`## Override diffs (template -> project)`, '');
    for (const a of ov) lines.push(`### ${a.path}`, '', '```diff', a.diff!, '```', '');
  }
  return lines.join('\n');
}

export function applyMigration(plan: MigrationPlan, opts: { noClaude?: boolean } = {}): MigrationResult {
  const dir = plan.dir;
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  fs.mkdirSync(paths.backups, { recursive: true });
  const backup = path.join(paths.backups, `${plan.name}-${ts}.tgz`);
  const tar = run('tar', ['czf', backup, '--exclude=node_modules', '-C', path.dirname(dir), path.basename(dir)]);
  if (tar.code !== 0) throw new Error(`backup failed, nothing changed: ${tar.stderr}`);

  const report = path.join(paths.backups, `${plan.name}-${ts}.md`);
  fs.writeFileSync(report, renderPlan(plan));

  for (const a of plan.actions) {
    const abs = path.join(dir, a.path);
    if (a.kind === 'remove') fs.rmSync(abs, { recursive: true, force: true });
    else if (a.kind === 'override') patchOverride(abs);
    else if (a.kind === 'rewrite-mcp') {
      const mcp = readJson<any>(abs);
      for (const srv of Object.values<any>(mcp.mcpServers ?? {})) {
        srv.args = (srv.args ?? []).map((x: string) => {
          const m = /^(?:\.\/)?mcp-servers\/([^/]+)\/(.*)$/.exec(x);
          return m && a.servers.includes(m[1]) ? path.join(paths.mcpServers, m[1], m[2]) : x;
        });
      }
      writeJson(abs, mcp);
    }
  }
  // tidy empty dirs left behind
  for (const rel of ['scripts', '.claude/hooks', '.claude/agents', '.claude/skills', 'mcp-servers', 'docs/templates']) {
    pruneEmptyDirs(path.join(dir, rel));
  }
  if (plan.actions.some((a) => a.kind === 'replace-claude-md')) writeClaudeMd(dir, { replaceBody: true });

  const install = installProject(dir, { name: plan.name, plugins: plan.plugins, noClaude: opts.noClaude });
  upsertProject({ ...install.project, migratedFrom: { templateVersion: plan.legacyVersion, at: new Date().toISOString(), backup } });
  return { plan, backup, report, install };
}

/** Remove empty directories bottom-up (including `dir` itself if it ends up empty). */
function pruneEmptyDirs(dir: string): boolean {
  if (!isDir(dir)) return false;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) pruneEmptyDirs(path.join(dir, e.name));
  }
  if (fs.readdirSync(dir).length === 0) { fs.rmdirSync(dir); return true; }
  return false;
}

/** Undo a migration from its backup tarball (restores the folder as it was). */
export function restoreBackup(backup: string, targetParent: string): void {
  const r = run('tar', ['xzf', backup, '-C', targetParent]);
  if (r.code !== 0) throw new Error(`restore failed: ${r.stderr}`);
}
