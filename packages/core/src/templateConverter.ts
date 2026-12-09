/**
 * Converts the legacy "claude-workspace-template" (copied into every project) into
 * CCHub library plugins. Mapping and path rewrites are declared below so a newer
 * template version can be re-imported with `cchub library import-template <dir>`.
 */
import { addFrontmatter } from './skillMeta.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paths } from './paths.js';
import { copyDir, isDir, readJson, walk, writeJson } from './fsutil.js';
import { initLibrary, libraryExists, upsertPlugin, commitLibrary, type AddResult } from './library.js';
import { run } from './exec.js';

interface PluginSpec {
  name: string;
  description: string;
  skills: string[];
  agents?: 'all';
  /** Files/dirs under template `scripts/` to include (relative). */
  scripts?: string[] | 'rest';
  templates?: boolean;
  hooks?: Record<string, string[]>; // event -> hook script basenames (from .claude/hooks)
  npmDeps?: Record<string, string>;
}

export const PLUGIN_SPECS: PluginSpec[] = [
  {
    name: 'cw-core',
    description: 'Multi-agent task workflow: agents, task skills, review/test/docs, opencode integration',
    skills: ['auto-build', 'commit-push-pr', 'complete-task', 'dev-task', 'md-to-pdf', 'opencode', 'publish-lesson-learn',
      'review-code', 'task-create', 'task-plan', 'task-status', 'test-task', 'update-document'],
    agents: 'all',
    scripts: 'rest',
    templates: true,
    hooks: { UserPromptSubmit: ['bridge-notify.js'] },
    npmDeps: { yaml: '^2.4.0' },
  },
  {
    name: 'cw-atlassian',
    description: 'Jira and Confluence skills',
    skills: ['jira', 'confluence'],
  },
  {
    name: 'cw-memory',
    description: 'Persistent memory: claude-mem hooks and memory skills',
    skills: ['memory-clear', 'memory-export', 'memory-search', 'setup-memory'],
    scripts: ['worker-service.js', 'setup-memory.js'],
    hooks: {
      SessionStart: ['context-hook.js'],
      PostToolUse: ['save-hook.js'],
      SessionEnd: ['summary-hook.js', 'cleanup-hook.js'],
    },
  },
];

/** Skills replaced by CCHub itself (or only meaningful inside the template repo). */
export const DROPPED_SKILLS = ['project-setup', 'upgrade-template', 'release'];
/** Template scripts that are not shipped (template maintenance / tests / one-off migrations). */
const EXCLUDED_SCRIPTS = [/^migrations\//, /^migrate-/, /^test-/];

interface Patch { file: RegExp; find: string | RegExp; replace: string; note: string; /** generic patch that need not match */ optional?: boolean }

/** Code patches so scripts find project data in the cwd and their siblings in the plugin. */
export const PATCHES: Patch[] = [
  {
    // Memory hooks call a worker that is often unreachable (office-only IP); without a timeout
    // every tool call waits ~10s for the TCP connect to fail. Cap each fetch.
    file: /^(hooks\/[^/]+|skills\/memory-[^/]+\/[^/]+)\.js$/,
    find: /^('use strict';\n|"use strict";\n|#!.*\n)?/,
    replace: "$1// cchub: bound network calls so an unreachable worker can't stall Claude\n{ const f = globalThis.fetch; if (f) globalThis.fetch = (u, o = {}) => f(u, { signal: AbortSignal.timeout(Number(process.env.CCHUB_HOOK_FETCH_TIMEOUT || 1500)), ...o }); }\n",
    note: 'fetch timeout in memory hooks',
    optional: true,
  },
  {
    // .claude/skills/x/ -> project root is ../../..; in a plugin skills/x/ -> plugin root is ../..
    file: /^skills\/[^/]+\/[^/]+\.(c|m)?js$/,
    find: /(['"])\.\.\/\.\.\/\.\.\/scripts\//g,
    replace: '$1../../scripts/',
    note: 'skill scripts require plugin scripts/',
  },
  {
    file: /skills\/task-create\/task-create\.js$/,
    find: "path.join('docs', 'templates', 'task-template.md')",
    replace: "(fs.existsSync(path.join('docs', 'templates', 'task-template.md')) ? path.join('docs', 'templates', 'task-template.md') : path.join(__dirname, '..', '..', 'templates', 'task-template.md'))",
    note: 'task template: project override, else plugin copy',
  },
  {
    file: /hooks\/smart-install\.js$/,
    find: "path.join(process.cwd(), 'scripts', 'worker-service.js')",
    replace: "path.join(__dirname, '..', 'scripts', 'worker-service.js')",
    note: 'worker-service lives in the plugin',
  },
  {
    file: /hooks\/save-hook\.js$/,
    find: "path.join(process.cwd(), '.claude', 'hooks', 'save-hook-debug.log')",
    replace: "path.join(process.env.CLAUDE_PLUGIN_DATA || require('os').tmpdir(), 'save-hook-debug.log')",
    note: 'debug log out of the project tree',
  },
  {
    file: /scripts\/worker-service\.js$/,
    find: "path.join(__dirname, '..', 'mcp-servers',",
    replace: "path.join(process.env.CCHUB_MCP_DIR || __CCHUB_MCP_DIR__,",
    note: 'MCP servers are shared at library/mcp-servers (plugins run from a cache copy, so use an absolute path)',
  },
  {
    file: /scripts\/setup-memory\.js$/,
    find: "path.join(__dirname, '..', 'mcp-servers',",
    replace: "path.join(process.env.CCHUB_MCP_DIR || __CCHUB_MCP_DIR__,",
    note: 'MCP servers are shared at library/mcp-servers (plugins run from a cache copy, so use an absolute path)',
  },
  {
    file: /scripts\/setup-memory\.js$/,
    find: "process.chdir(path.join(__dirname, '..'));",
    replace: "process.chdir(process.env.CLAUDE_PROJECT_DIR || process.cwd());",
    note: 'operate on the project, not the plugin',
  },
  {
    file: /scripts\/sync-opencode\.js$/,
    find: "const root = path.resolve(__dirname, '..');",
    replace: "const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();\nconst PLUGIN_ROOT = path.resolve(__dirname, '..');",
    note: 'project root = cwd',
  },
  {
    file: /scripts\/sync-opencode\.js$/,
    find: "const AGENTS = path.join(root, '.claude/agents');",
    replace: "const AGENTS = fs.existsSync(path.join(root, '.claude/agents')) ? path.join(root, '.claude/agents') : path.join(PLUGIN_ROOT, 'agents');",
    note: 'agents come from the plugin unless the project overrides them',
  },
  {
    file: /scripts\/sync-opencode\.js$/,
    find: "const SK = path.join(root, '.claude/skills');",
    replace: "const SK = path.join(PLUGIN_ROOT, 'skills');",
    note: 'skills come from the plugin',
  },
  {
    file: /scripts\/sync-opencode\.js$/,
    find: 'Read and follow the skill at .claude/skills/${d}/SKILL.md exactly',
    replace: 'Read and follow the skill at ${path.join(SK, d, "SKILL.md")} exactly',
    note: 'absolute skill path for opencode',
  },
  {
    file: /\.sh$/,
    find: /^ROOT="\$\(cd "\$\(dirname "\$0"\)\/\.\." && pwd\)"$/m,
    replace: 'PLUGIN_ROOT="$(cd "$(dirname "$0")/.." && pwd)"\nROOT="${CLAUDE_PROJECT_DIR:-$PWD}"',
    note: 'split plugin root from project root',
    optional: true,
  },
  {
    file: /\.sh$/,
    find: /"\$ROOT\/scripts\//g,
    replace: '"$PLUGIN_ROOT/scripts/',
    note: 'sibling scripts live in the plugin',
    optional: true,
  },
  {
    file: /scripts\/opencode-run\.sh$/,
    find: '[ -f "$ROOT/.claude/agents/$ROLE.md" ] && PROMPT="Act as the $ROLE agent: first read .claude/agents/$ROLE.md and follow it. $PROMPT"',
    replace: 'AGENT_MD="$ROOT/.claude/agents/$ROLE.md"; [ -f "$AGENT_MD" ] || AGENT_MD="$PLUGIN_ROOT/agents/$ROLE.md"\n[ -f "$AGENT_MD" ] && PROMPT="Act as the $ROLE agent: first read $AGENT_MD and follow it. $PROMPT"',
    note: 'agents from plugin',
  },
  {
    file: /scripts\/lib\/agent-events\.sh$/,
    find: '$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)',
    replace: '${CLAUDE_PROJECT_DIR:-$PWD}',
    note: 'events live in the project',
  },
  {
    file: /scripts\/lib\/a2a-client\.mjs$/,
    find: "new URL('../..', import.meta.url).pathname",
    replace: '(process.env.CLAUDE_PROJECT_DIR || process.cwd())',
    note: 'project root = cwd',
  },
  {
    file: /scripts\/a2a-run\.mjs$/,
    find: "if (fs.existsSync(path.join(ROOT, `.claude/agents/${role}.md`))) prompt = `Act as the ${role} agent: first read .claude/agents/${role}.md and follow it. ${prompt}`;",
    replace: "{ let AGENT_MD = path.join(ROOT, `.claude/agents/${role}.md`); if (!fs.existsSync(AGENT_MD)) AGENT_MD = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'agents', `${role}.md`); if (fs.existsSync(AGENT_MD)) prompt = `Act as the ${role} agent: first read ${AGENT_MD} and follow it. ${prompt}`; }",
    note: 'agents from plugin',
  },
];

export interface ConvertReport {
  templateVersion: string;
  plugins: AddResult[];
  patchesApplied: string[];
  patchesMissed: string[];
  dropped: string[];
  unmappedSkills: string[];
  mcpServers: string[];
  warnings: string[];
}

/** Rewrite project-relative references in markdown so they point into the plugin/library. */
export function rewriteMarkdown(text: string, ctx: { pluginRoot: string; scriptsInPlugin: Set<string>; agentsInPlugin: boolean }): string {
  const R = ctx.pluginRoot;
  let t = text;
  t = t.replace(/(?<![\w/.$}-])\.claude\/skills\/([\w-]+)\//g, `${R}/skills/$1/`);
  if (ctx.agentsInPlugin) t = t.replace(/(?<![\w/.$}-])\.claude\/agents\/([\w-]+\.md)/g, `${R}/agents/$1`);
  t = t.replace(/(?<![\w/.$}-])docs\/templates\//g, `${R}/templates/`);
  t = t.replace(/(?<![\w/.$}-])docs\/guide\//g, `${paths.shared}/docs/guide/`);
  t = t.replace(/(?<![\w/.$}-])scripts\/([\w./-]+)/g, (m, rest: string) => {
    const clean = rest.replace(/[.,;:)]+$/, '');
    const top = clean.split('/')[0];
    return ctx.scriptsInPlugin.has(clean) || ctx.scriptsInPlugin.has(top) || ctx.scriptsInPlugin.has(`${top}/`) ? `${R}/scripts/${rest}` : m;
  });
  return t;
}

/** Applies patches; records which patches had targets / hits so misses can be reported across all plugins. */
function applyPatches(pluginDir: string, report: ConvertReport, seen: { targeted: Set<number>; hit: Set<number> }): void {
  const files = walk(pluginDir);
  PATCHES.forEach((p, idx) => {
    const targets = files.filter((f) => p.file.test(f));
    if (!targets.length) return;
    seen.targeted.add(idx);
    for (const rel of targets) {
      const abs = path.join(pluginDir, rel);
      const before = fs.readFileSync(abs, 'utf8');
      const replacement = p.replace.split('__CCHUB_MCP_DIR__').join(JSON.stringify(paths.mcpServers));
      const after = typeof p.find === 'string' ? before.split(p.find).join(replacement) : before.replace(p.find, replacement);
      if (after !== before) {
        fs.writeFileSync(abs, after);
        seen.hit.add(idx);
        report.patchesApplied.push(`${path.basename(pluginDir)}/${rel}: ${p.note}`);
      }
    }
  });
}

function hooksJson(spec: PluginSpec): any {
  const hooks: any = {};
  for (const [event, scripts] of Object.entries(spec.hooks ?? {})) {
    hooks[event] = [{
      hooks: scripts.map((s) => ({ type: 'command', command: 'node', args: [`\${CLAUDE_PLUGIN_ROOT}/hooks/${s}`] })),
    }];
  }
  return { description: `${spec.name} hooks (generated by CCHub)`, hooks };
}

export function convertTemplate(templateDir: string, opts: { installMcpDeps?: boolean } = {}): ConvertReport {
  templateDir = path.resolve(templateDir);
  const claudeDir = path.join(templateDir, '.claude');
  if (!isDir(path.join(claudeDir, 'skills'))) throw new Error(`${templateDir} does not look like claude-workspace-template (.claude/skills missing)`);
  if (!libraryExists()) initLibrary();

  const tv = readJson<any>(path.join(templateDir, '.template-version'), { version: 'unknown' });
  const report: ConvertReport = {
    templateVersion: tv.version, plugins: [], patchesApplied: [], patchesMissed: [],
    dropped: [], unmappedSkills: [], mcpServers: [], warnings: [],
  };

  const allSkills = fs.readdirSync(path.join(claudeDir, 'skills')).filter((d) => isDir(path.join(claudeDir, 'skills', d)));
  const mapped = new Set(PLUGIN_SPECS.flatMap((s) => s.skills));
  report.dropped = allSkills.filter((s) => DROPPED_SKILLS.includes(s));
  report.unmappedSkills = allSkills.filter((s) => !mapped.has(s) && !DROPPED_SKILLS.includes(s));

  const allScripts = walk(path.join(templateDir, 'scripts')).filter((f) => !EXCLUDED_SCRIPTS.some((re) => re.test(f)));
  const claimed = new Set(PLUGIN_SPECS.flatMap((s) => (Array.isArray(s.scripts) ? s.scripts : [])));

  const seen = { targeted: new Set<number>(), hit: new Set<number>() };
  for (const spec of PLUGIN_SPECS) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `cchub-${spec.name}-`));
    try {
      // skills (+ unmapped ones go to cw-core so nothing is lost)
      const skills = spec.name === 'cw-core' ? [...spec.skills, ...report.unmappedSkills] : spec.skills;
      for (const s of skills) {
        const src = path.join(claudeDir, 'skills', s);
        if (isDir(src)) copyDir(src, path.join(tmp, 'skills', s));
        else report.warnings.push(`skill ${s} not in template`);
      }
      if (spec.agents === 'all' && isDir(path.join(claudeDir, 'agents'))) {
        for (const f of fs.readdirSync(path.join(claudeDir, 'agents'))) {
          if (f.endsWith('.md') && f !== 'README.md') {
            fs.mkdirSync(path.join(tmp, 'agents'), { recursive: true });
            fs.copyFileSync(path.join(claudeDir, 'agents', f), path.join(tmp, 'agents', f));
          }
        }
      }
      const scriptList = spec.scripts === 'rest' ? allScripts.filter((f) => !claimed.has(f)) : (spec.scripts ?? []);
      for (const f of scriptList) {
        const src = path.join(templateDir, 'scripts', f);
        if (!fs.existsSync(src)) { report.warnings.push(`script ${f} not in template`); continue; }
        const dst = path.join(tmp, 'scripts', f);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        fs.chmodSync(dst, fs.statSync(src).mode);
      }
      if (spec.templates && isDir(path.join(templateDir, 'docs', 'templates'))) {
        copyDir(path.join(templateDir, 'docs', 'templates'), path.join(tmp, 'templates'));
      }
      if (spec.hooks) {
        const present: Record<string, string[]> = {};
        for (const [event, scripts] of Object.entries(spec.hooks)) {
          for (const s of scripts) {
            if (!fs.existsSync(path.join(claudeDir, 'hooks', s))) { report.warnings.push(`hook ${s} not in template, skipped`); continue; }
            fs.mkdirSync(path.join(tmp, 'hooks'), { recursive: true });
            fs.copyFileSync(path.join(claudeDir, 'hooks', s), path.join(tmp, 'hooks', s));
            (present[event] ??= []).push(s);
          }
        }
        // smart-install is a helper used by the memory hooks
        if (spec.name === 'cw-memory' && fs.existsSync(path.join(claudeDir, 'hooks', 'smart-install.js'))) {
          fs.copyFileSync(path.join(claudeDir, 'hooks', 'smart-install.js'), path.join(tmp, 'hooks', 'smart-install.js'));
        }
        if (Object.keys(present).length) writeJson(path.join(tmp, 'hooks', 'hooks.json'), hooksJson({ ...spec, hooks: present }));
      }
      if (spec.npmDeps) {
        writeJson(path.join(tmp, 'package.json'), { name: spec.name, private: true, dependencies: spec.npmDeps });
        // Lock in the staging dir so re-imports compare equal; node_modules is installed in the library below.
        const existingLock = path.join(paths.plugins, spec.name, 'package-lock.json');
        if (fs.existsSync(existingLock)) fs.copyFileSync(existingLock, path.join(tmp, 'package-lock.json'));
        run('npm', ['install', '--package-lock-only', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: tmp });
      }

      // markdown rewrites
      const scriptsInPlugin = new Set<string>(scriptList);
      for (const f of scriptList) scriptsInPlugin.add(f.split('/')[0]);
      for (const rel of walk(tmp).filter((f) => f.endsWith('.md'))) {
        const abs = path.join(tmp, rel);
        // ${CLAUDE_PLUGIN_ROOT} is substituted in skills; agents and other docs get the absolute library path.
        const root = rel.startsWith('skills/') ? '${CLAUDE_PLUGIN_ROOT}' : path.join(paths.plugins, spec.name);
        const before = fs.readFileSync(abs, 'utf8');
        const after = addFrontmatter(rel, rewriteMarkdown(before, { pluginRoot: root, scriptsInPlugin, agentsInPlugin: spec.agents === 'all' }));
        if (after !== before) fs.writeFileSync(abs, after);
      }
      applyPatches(tmp, report, seen);

      writeJson(path.join(tmp, '.claude-plugin', 'plugin.json'), {
        name: spec.name,
        version: tv.version && tv.version !== 'unknown' ? tv.version : '0.1.0',
        description: spec.description,
      });
      const res = upsertPlugin(tmp, { kind: 'template', location: templateDir }, { description: spec.description });
      report.plugins.push(res);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    if (spec.npmDeps && !isDir(path.join(paths.plugins, spec.name, 'node_modules'))) {
      const r = run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: path.join(paths.plugins, spec.name) });
      if (r.code !== 0) report.warnings.push(`npm ci in ${spec.name} failed: ${(r.stderr || r.stdout).trim()}`);
    }
  }

  for (const idx of seen.targeted) {
    if (!seen.hit.has(idx) && !PATCHES[idx].optional) report.patchesMissed.push(`${PATCHES[idx].file.source}: ${PATCHES[idx].note}`);
  }

  // shared rules, settings, guide docs
  fs.mkdirSync(paths.shared, { recursive: true });
  if (fs.existsSync(path.join(templateDir, 'CLAUDE.md'))) {
    const md = rewriteMarkdown(fs.readFileSync(path.join(templateDir, 'CLAUDE.md'), 'utf8'), {
      pluginRoot: path.join(paths.plugins, 'cw-core'),
      scriptsInPlugin: new Set(allScripts.map((f) => f.split('/')[0]).concat(allScripts)),
      agentsInPlugin: true,
    });
    fs.writeFileSync(path.join(paths.shared, 'CLAUDE.base.md'), `<!-- Managed by CCHub (from template ${tv.version}). Edit in ~/.cchub/library/shared, not in projects. -->\n${md}`);
  }
  const settings = readJson<any>(path.join(claudeDir, 'settings.json'), {});
  delete settings.hooks; // hooks ship in plugins now
  delete settings.$schema;
  writeJson(path.join(paths.shared, 'settings.base.json'), settings);
  if (isDir(path.join(templateDir, 'docs', 'guide'))) {
    fs.rmSync(path.join(paths.shared, 'docs', 'guide'), { recursive: true, force: true });
    copyDir(path.join(templateDir, 'docs', 'guide'), path.join(paths.shared, 'docs', 'guide'));
  }
  for (const f of ['.mcp.json.example', '.env.example']) {
    if (fs.existsSync(path.join(templateDir, f))) fs.copyFileSync(path.join(templateDir, f), path.join(paths.shared, f));
  }

  // MCP servers: one shared copy, built once
  const mcpSrc = path.join(templateDir, 'mcp-servers');
  if (isDir(mcpSrc)) {
    for (const name of fs.readdirSync(mcpSrc).filter((d) => isDir(path.join(mcpSrc, d)))) {
      const dst = path.join(paths.mcpServers, name);
      fs.rmSync(dst, { recursive: true, force: true });
      copyDir(path.join(mcpSrc, name), dst);
      report.mcpServers.push(name);
      if (opts.installMcpDeps !== false && fs.existsSync(path.join(dst, 'package.json'))) {
        const hasLock = fs.existsSync(path.join(dst, 'package-lock.json'));
        let r = run('npm', [hasLock ? 'ci' : 'install', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dst });
        if (r.code !== 0 && hasLock) {
          // Lock file out of sync with package.json (seen in the template): fall back to a normal install.
          report.warnings.push(`mcp-servers/${name}: package-lock.json out of sync, used npm install`);
          r = run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dst });
        }
        if (r.code !== 0) report.warnings.push(`npm install in mcp-servers/${name} failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
        const pkg = readJson<any>(path.join(dst, 'package.json'));
        if (pkg.scripts?.build && !isDir(path.join(dst, 'dist'))) {
          const b = run('npm', ['run', 'build', '--silent'], { cwd: dst });
          if (b.code !== 0) report.warnings.push(`build of mcp-servers/${name} failed`);
        }
      }
    }
  }

  commitLibrary(`import claude-workspace-template ${tv.version}`);
  return report;
}
