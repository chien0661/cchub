import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import * as hub from './index.js';

/** Minimal fake claude-workspace-template with the shapes the converter cares about. */
function makeTemplate(root: string, version = '2.0.0'): string {
  const t = path.join(root, 'template');
  const w = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(t, rel)), { recursive: true });
    fs.writeFileSync(path.join(t, rel), content);
  };
  w('.template-version', JSON.stringify({ version }));
  w('CLAUDE.md', '# Rules\nSee .claude/agents/manager.md and scripts/agent-mode.sh\n');
  w('PROJECT.md', '# [Your Project Name]\n');
  w('.claude/settings.json', JSON.stringify({
    permissions: { allow: ['Bash(git status:*)'] },
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node .claude/hooks/context-hook.js' }] }] },
  }));
  w('.claude/agents/manager.md', '# Manager\n');
  w('.claude/skills/task-create/SKILL.md', '---\nname: task-create\ndescription: x\n---\nRun `node .claude/skills/task-create/task-create.js`, template docs/templates/task-template.md\n');
  w('.claude/skills/task-create/task-create.js', "const u = require('../../../scripts/lib/task-utils.js');\nconst t = path.join('docs', 'templates', 'task-template.md');\n");
  w('.claude/skills/jira/SKILL.md', '---\nname: jira\ndescription: j\n---\n');
  w('.claude/skills/memory-search/SKILL.md', '---\nname: memory-search\ndescription: m\n---\n');
  w('.claude/skills/upgrade-template/SKILL.md', '---\nname: upgrade-template\ndescription: u\n---\n');
  w('.claude/hooks/context-hook.js', 'console.log("ctx")\n');
  w('scripts/agent-mode.sh', '#!/bin/bash\n. "$(dirname "$0")/lib/agent-events.sh"\n');
  w('scripts/lib/task-utils.js', 'module.exports = {}\n');
  w('scripts/lib/agent-events.sh', 'AGENT_EVENTS_ROOT="${AGENT_EVENTS_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"\n');
  w('scripts/worker-service.js', "const W = path.join(__dirname, '..', 'mcp-servers', 'claude-mem-server');\n");
  w('scripts/setup-memory.js', "const M = path.join(__dirname, '..', 'mcp-servers', 'x');\nprocess.chdir(path.join(__dirname, '..'));\n");
  w('docs/templates/task-template.md', '# {{TITLE}}\n');
  w('docs/guide/README.md', '# guide\n');
  w('mcp-servers/demo-server/index.js', 'console.log(1)\n');
  w('README.md', 'template readme\n');
  return t;
}

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-test-'));
  process.env.CCHUB_HOME = path.join(tmp, 'hub');
});

describe('library', () => {
  it('imports the template into plugins with rewritten paths and is idempotent', () => {
    const t = makeTemplate(tmp);
    const r = hub.convertTemplate(t, { installMcpDeps: false });
    expect(r.patchesMissed.filter((m) => !/sync-opencode|smart-install|save-hook|a2a|opencode-run/.test(m))).toEqual([]);
    expect(r.dropped).toEqual(['upgrade-template']);
    expect(r.plugins.map((p) => p.name).sort()).toEqual(['cw-atlassian', 'cw-core', 'cw-memory']);

    const core = path.join(hub.paths.plugins, 'cw-core');
    const skill = fs.readFileSync(path.join(core, 'skills/task-create/SKILL.md'), 'utf8');
    expect(skill).toContain('${CLAUDE_PLUGIN_ROOT}/skills/task-create/task-create.js');
    expect(skill).toContain('${CLAUDE_PLUGIN_ROOT}/templates/task-template.md');
    const js = fs.readFileSync(path.join(core, 'skills/task-create/task-create.js'), 'utf8');
    expect(js).toContain("require('../../scripts/lib/task-utils.js')");
    expect(js).toContain("path.join(__dirname, '..', '..', 'templates', 'task-template.md')");
    expect(fs.readFileSync(path.join(core, 'scripts/lib/agent-events.sh'), 'utf8')).toContain('${CLAUDE_PROJECT_DIR:-$PWD}');

    const mem = path.join(hub.paths.plugins, 'cw-memory');
    expect(fs.readFileSync(path.join(mem, 'scripts/worker-service.js'), 'utf8')).toContain(JSON.stringify(hub.paths.mcpServers));
    const hooks = JSON.parse(fs.readFileSync(path.join(mem, 'hooks/hooks.json'), 'utf8'));
    expect(hooks.hooks.SessionStart[0].hooks[0].args[0]).toBe('${CLAUDE_PLUGIN_ROOT}/hooks/context-hook.js');

    const base = JSON.parse(fs.readFileSync(path.join(hub.paths.shared, 'settings.base.json'), 'utf8'));
    expect(base.hooks).toBeUndefined();
    expect(fs.existsSync(path.join(hub.paths.mcpServers, 'demo-server/index.js'))).toBe(true);

    const again = hub.convertTemplate(t, { installMcpDeps: false });
    expect(again.plugins.every((p) => p.result === 'unchanged')).toBe(true);
  });

  it('bumps the version when plugin content changes', () => {
    const t = makeTemplate(tmp);
    hub.convertTemplate(t, { installMcpDeps: false });
    fs.appendFileSync(path.join(t, '.claude/agents/manager.md'), 'new rule\n');
    const r = hub.convertTemplate(t, { installMcpDeps: false });
    expect(r.plugins.find((p) => p.name === 'cw-core')).toMatchObject({ result: 'updated', version: '2.0.1' });
  });

  it('wraps a bare skill folder as a plugin', () => {
    hub.initLibrary();
    const s = path.join(tmp, 'my-skill');
    fs.mkdirSync(s);
    fs.writeFileSync(path.join(s, 'SKILL.md'), '---\nname: my-skill\ndescription: d\n---\n');
    const [r] = hub.addFromDir(s, { kind: 'path', location: s });
    expect(r).toMatchObject({ name: 'my-skill', result: 'added' });
    expect(fs.existsSync(path.join(hub.paths.plugins, 'my-skill/skills/my-skill/SKILL.md'))).toBe(true);
    expect(hub.readMarketplace().plugins.map((p) => p.name)).toContain('my-skill');
  });

  it('parses GitHub specs', () => {
    expect(hub.parseGithubSpec('anthropics/skills/skills/pdf@main')).toEqual({ repo: 'anthropics/skills', subdir: 'skills/pdf', ref: 'main' });
    expect(hub.parseGithubSpec('https://github.com/a/b/tree/v1/x/y')).toEqual({ repo: 'a/b', ref: 'v1', subdir: 'x/y' });
    expect(hub.parseGithubSpec('github:a/b')).toEqual({ repo: 'a/b', subdir: undefined, ref: undefined });
  });
});

describe('installer', () => {
  it('writes CLAUDE.md block, merges settings and strips legacy hooks', () => {
    hub.convertTemplate(makeTemplate(tmp), { installMcpDeps: false });
    const p = path.join(tmp, 'proj');
    fs.mkdirSync(path.join(p, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(p, 'CLAUDE.md'), 'my own notes\n');
    fs.writeFileSync(path.join(p, '.claude/settings.json'), JSON.stringify({
      permissions: { allow: ['Bash(make:*)'] },
      hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'node .claude/hooks/save-hook.js' }, { type: 'command', command: 'echo mine' }] }] },
    }));
    fs.writeFileSync(path.join(p, '.claude/settings.local.json'), JSON.stringify({
      env: { A: '1' },
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node .claude/hooks/context-hook.js' }] }] },
    }));
    const r = hub.installProject(p, { plugins: ['cw-core', 'cw-memory'], noClaude: true });
    expect(JSON.parse(fs.readFileSync(path.join(p, '.claude/settings.local.json'), 'utf8'))).toEqual({ env: { A: '1' } });
    expect(r.project.name).toBe('proj');

    const md = fs.readFileSync(path.join(p, 'CLAUDE.md'), 'utf8');
    expect(md.startsWith(hub.BLOCK_BEGIN)).toBe(true);
    expect(md).toContain('my own notes');
    hub.installProject(p, { noClaude: true }); // idempotent block
    expect(fs.readFileSync(path.join(p, 'CLAUDE.md'), 'utf8').split(hub.BLOCK_BEGIN).length).toBe(2);

    const s = JSON.parse(fs.readFileSync(path.join(p, '.claude/settings.json'), 'utf8'));
    expect(s.permissions.allow).toEqual(['Bash(git status:*)', 'Bash(make:*)']);
    expect(s.hooks.PostToolUse[0].hooks).toEqual([{ type: 'command', command: 'echo mine' }]);
    expect(s.enabledPlugins).toEqual({ 'cw-core@cchub': true, 'cw-memory@cchub': true });
    expect(s.extraKnownMarketplaces.cchub.source).toEqual({ source: 'directory', path: hub.paths.library });

    hub.installProject(p, { plugins: ['cw-core'], noClaude: true });
    expect(JSON.parse(fs.readFileSync(path.join(p, '.claude/settings.json'), 'utf8')).enabledPlugins).toEqual({ 'cw-core@cchub': true });
  });
});

describe('settings merge', () => {
  it('drops a project deny rule the library moved to ask, keeps the others', () => {
    const base = { permissions: { ask: ['Bash(curl:*)'], deny: ['Bash(rm -rf:*)'] } };
    const merged = hub.mergeSettings(base, { permissions: { deny: ['Bash(rm -rf:*)', 'Bash(curl:*)', 'Bash(my-own:*)'] } });
    hub.dropDenyMovedToAsk(merged, base);
    expect(merged.permissions).toEqual({ ask: ['Bash(curl:*)'], deny: ['Bash(rm -rf:*)', 'Bash(my-own:*)'] });
  });
});

describe('bypass settings', () => {
  it('carries the project settings without deny/ask, merged with the bridge hooks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-bp-'));
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(path.join(dir, '.claude/settings.json'), JSON.stringify({ permissions: { allow: ['Bash(ls:*)'], ask: ['Bash(curl:*)'], deny: ['Bash(rm -rf:*)'], defaultMode: 'default' }, enabledPlugins: { 'cw-core@x': true, 'cw-memory@cchub': true }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a' }] }] } }));
    fs.writeFileSync(path.join(dir, '.claude/settings.local.json'), JSON.stringify({ permissions: { deny: ['Read(./.env)'] }, env: { A: '1' } }));
    const bridge = path.join(dir, 'bridge.json');
    fs.writeFileSync(bridge, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'b' }] }] } }));
    const out = JSON.parse(fs.readFileSync(hub.bypassSettings(bridge, dir, 'ab12'), 'utf8'));
    expect(out.permissions).toEqual({ allow: ['Bash(ls:*)'] });
    expect(out.enabledPlugins).toEqual({ 'cw-core@x': true });
    expect(out.env).toEqual({ A: '1' });
    expect(out.hooks.Stop.map((h: any) => h.hooks[0].command)).toEqual(['a', 'b']);
  });
  it('folds in user settings without their rules when those have deny/ask', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-ucfg-'));
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = home;
    try {
      expect(hub.userSettingsHaveRules()).toBe(false);
      fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(curl:*)'], allow: ['Read'] }, model: 'opus' }));
      expect(hub.userSettingsHaveRules()).toBe(true);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-bp-'));
      const out = JSON.parse(fs.readFileSync(hub.bypassSettings(path.join(dir, 'none.json'), dir, 'cd34', true), 'utf8'));
      expect(out).toEqual({ permissions: { allow: ['Read'] }, model: 'opus' });
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  });
});

describe('migrator', () => {
  function legacyCopy(t: string, version: string): string {
    const parent = path.join(tmp, 'acme');
    const dst = path.join(parent, 'claude-workspace');
    fs.mkdirSync(parent, { recursive: true });
    fs.cpSync(t, dst, { recursive: true });
    fs.writeFileSync(path.join(dst, '.template-version'), JSON.stringify({ version }));
    fs.writeFileSync(path.join(dst, 'PROJECT.md'), '# Acme\n');
    fs.mkdirSync(path.join(dst, 'docs/tasks/TASK-001'), { recursive: true });
    fs.writeFileSync(path.join(dst, 'docs/tasks/TASK-001/task.md'), 'data');
    fs.writeFileSync(path.join(dst, '.claude/agents/manager.md'), '# Manager (customised)\n');
    fs.mkdirSync(path.join(dst, '.claude/skills/acme-deploy'), { recursive: true });
    fs.writeFileSync(path.join(dst, '.claude/skills/acme-deploy/SKILL.md'), 'deploy');
    return dst;
  }

  it('same version: keeps customised files as overrides, removes shared parts, keeps data', () => {
    const t = makeTemplate(tmp);
    hub.convertTemplate(t, { installMcpDeps: false });
    const dst = legacyCopy(t, '2.0.0');
    const plan = hub.planMigration(path.dirname(dst));
    expect(plan.name).toBe('acme');
    expect(plan.actions.find((a) => a.path === '.claude/agents/manager.md')?.kind).toBe('override');
    expect(plan.actions.find((a) => a.path === '.claude/skills/task-create')?.kind).toBe('remove');
    expect(plan.actions.find((a) => a.path === '.claude/skills/acme-deploy')?.kind).toBe('keep');
    expect(plan.plugins).toEqual(['cw-core', 'cw-memory']);

    const r = hub.applyMigration(plan, { noClaude: true });
    expect(fs.existsSync(r.backup)).toBe(true);
    expect(fs.existsSync(path.join(dst, 'docs/tasks/TASK-001/task.md'))).toBe(true);
    expect(fs.existsSync(path.join(dst, 'PROJECT.md'))).toBe(true);
    expect(fs.existsSync(path.join(dst, '.claude/skills/task-create'))).toBe(false);
    expect(fs.existsSync(path.join(dst, '.claude/skills/acme-deploy/SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(dst, 'scripts'))).toBe(false);
    expect(fs.existsSync(path.join(dst, 'mcp-servers'))).toBe(false);
    expect(fs.existsSync(path.join(dst, '.template-version'))).toBe(false);
    expect(fs.readFileSync(path.join(dst, 'CLAUDE.md'), 'utf8')).toContain('@PROJECT.md');
    const s = JSON.parse(fs.readFileSync(path.join(dst, '.claude/settings.json'), 'utf8'));
    expect(s.hooks).toBeUndefined();
    expect(hub.findProject('acme')?.migratedFrom?.templateVersion).toBe('2.0.0');
  });

  it('older version: modified files are replaced unless --keep', () => {
    const t = makeTemplate(tmp);
    hub.convertTemplate(t, { installMcpDeps: false });
    const dst = legacyCopy(t, '1.0.0');
    const plan = hub.planMigration(dst);
    expect(plan.actions.find((a) => a.path === '.claude/agents/manager.md')?.kind).toBe('remove');
    expect(plan.replacedModified.map((r) => r.path)).toContain('.claude/agents/manager.md');
    const kept = hub.planMigration(dst, { keep: ['manager'] });
    expect(kept.actions.find((a) => a.path === '.claude/agents/manager.md')?.kind).toBe('override');
  });
});

describe('library sync between machines', () => {
  it('stores machine paths as a token in git and expands them per machine', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-sync-'));
    const bare = path.join(root, 'shared.git');
    hub.run('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    const homeA = path.join(root, 'a'), homeB = path.join(root, 'b');
    const as = (home: string) => { process.env.CCHUB_HOME = home; };
    const agent = () => path.join(hub.paths.plugins, 'demo', 'agents', 'helper.md');
    const pluginJson = () => JSON.parse(fs.readFileSync(path.join(hub.paths.plugins, 'demo', '.claude-plugin', 'plugin.json'), 'utf8'));

    // machine A: library with an absolute path inside an agent, shared via the bare repo
    as(homeA);
    hub.initLibrary();
    const src = path.join(root, 'src');
    fs.mkdirSync(path.join(src, '.claude-plugin'), { recursive: true });
    fs.mkdirSync(path.join(src, 'agents'));
    fs.writeFileSync(path.join(src, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }));
    fs.writeFileSync(path.join(src, 'agents', 'helper.md'), `Use ${hub.paths.library}/shared/guide.md\n`);
    hub.upsertPlugin(src);
    hub.commitLibrary('add demo');
    hub.setLibraryRemote(bare);
    hub.libraryPush();
    const stored = hub.run('git', ['-C', bare, 'show', 'HEAD:plugins/demo/agents/helper.md']).stdout;
    expect(stored).toBe(`Use ${hub.LIB_TOKEN}/shared/guide.md\n`);
    expect(hub.librarySyncStatus(false)).toMatchObject({ ahead: 0, behind: 0, dirty: false });

    // machine B: clone gets its own path
    as(homeB);
    hub.libraryClone(bare);
    expect(fs.readFileSync(agent(), 'utf8')).toBe(`Use ${path.join(homeB, 'library')}/shared/guide.md\n`);
    expect(hub.librarySyncStatus(false).dirty).toBe(false);
    // edit on B and push: version is bumped
    fs.appendFileSync(agent(), 'More rules.\n');
    hub.libraryPush();
    expect(pluginJson().version).toBe('1.0.1');

    // machine A pulls: A's path, new version, nothing left dirty
    as(homeA);
    const r = hub.libraryPull();
    expect(r.changed).toBe(true);
    expect(r.plugins).toEqual(['demo@1.0.1']);
    expect(fs.readFileSync(agent(), 'utf8')).toBe(`Use ${path.join(homeA, 'library')}/shared/guide.md\nMore rules.\n`);
    expect(hub.librarySyncStatus(false)).toMatchObject({ ahead: 0, behind: 0, dirty: false });
    expect(hub.libraryPull().changed).toBe(false);
  });
});

describe('skill/agent frontmatter', () => {
  it('adds a description to known skills and agents, user-only for outward ones, and leaves others alone', () => {
    const dev = hub.addFrontmatter('skills/dev-task/SKILL.md', '# /dev-task\n');
    expect(dev).toMatch(/^---\nname: dev-task\ndescription: "Implement a task/);
    expect(dev).not.toContain('disable-model-invocation');
    expect(hub.addFrontmatter('skills\\commit-push-pr\\SKILL.md', '# x\n')).toContain('disable-model-invocation: true');
    expect(hub.addFrontmatter('agents/test.md', '# Test Agent\n')).toMatch(/^---\nname: test\ndescription: ".*instead of general-purpose/);
    expect(hub.addFrontmatter('agents/test.md', '---\nname: x\n---\nbody')).toBe('---\nname: x\n---\nbody');
    expect(hub.addFrontmatter('skills/unknown/SKILL.md', '# u')).toBe('# u');
  });
  it('adds the task workflow prompt only when asked', () => {
    expect(hub.sessionSystemPrompt({ telegram: false, tasks: true })).toContain('cw-core:code-implementation');
    expect(hub.sessionSystemPrompt({ telegram: false })).toBe('');
  });
});
