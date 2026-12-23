#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { Command } from 'commander';
import * as hub from '@cchub/core';
import * as d from './daemon.js';

const program = new Command();
program.name('cchub').description('Manage many Claude Code projects from one shared library').version('0.1.0');

const c = {
  ok: (s: string) => `\x1b[32m${s}\x1b[0m`,
  warn: (s: string) => `\x1b[33m${s}\x1b[0m`,
  err: (s: string) => `\x1b[31m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
};

function act<T extends any[]>(fn: (...a: T) => void | Promise<void>) {
  return async (...a: T) => {
    try { await fn(...a); } catch (e: any) { console.error(c.err(`error: ${e.message}`)); process.exit(1); }
  };
}

const printAdds = (rs: hub.AddResult[]) => {
  for (const r of rs) console.log(`  ${r.result === 'unchanged' ? c.dim(r.result.padEnd(9)) : c.ok(r.result.padEnd(9))} ${r.name}@${r.version}`);
};

// ---------------- library ----------------
const lib = program.command('library').alias('lib').description('Shared library of plugins (skills, agents, hooks, MCP)');

lib.command('init').description('Create ~/.cchub/library').action(act(() => {
  hub.initLibrary();
  console.log(c.ok(`library ready at ${hub.paths.library}`));
}));

lib.command('list').alias('ls').description('List plugins in the library').action(act(() => {
  const ps = hub.listPlugins();
  if (!ps.length) return console.log('library is empty');
  for (const p of ps) {
    const o = p.origin ? c.dim(` [${p.origin.kind}: ${p.origin.location}${p.origin.subdir ? '/' + p.origin.subdir : ''}${p.origin.ref ? '@' + p.origin.ref : ''}]`) : '';
    console.log(`${p.name.padEnd(24)} ${p.version.padEnd(10)} ${p.description ?? ''}${o}`);
  }
}));

lib.command('add <source>')
  .description('Import from GitHub (owner/repo[/subdir][@ref] or URL) or a local folder (plugin, marketplace, skill folder, or .claude bundle)')
  .option('-n, --name <name>', 'plugin name when wrapping a bare skill/bundle')
  .option('--only <names>', 'comma-separated plugin names when the source is a marketplace')
  .action(act((source: string, o: { name?: string; only?: string }) => {
    if (!hub.libraryExists()) hub.initLibrary();
    const only = o.only?.split(',').map((s) => s.trim());
    const local = source.startsWith('.') || source.startsWith('/') || source.startsWith('~');
    const rs = local
      ? hub.addFromDir(source.replace(/^~/, process.env.HOME ?? '~'), { kind: 'path', location: path.resolve(source.replace(/^~/, process.env.HOME ?? '~')) }, { name: o.name, only })
      : hub.addFromGithub(source, { name: o.name, only });
    printAdds(rs);
    if (hub.commitLibrary(`add ${source}`)) console.log(c.dim('committed to library'));
  }));

lib.command('remove <plugin>').alias('rm').description('Remove a plugin from the library').action(act((name: string) => {
  const users = hub.listProjects().filter((p) => p.plugins.includes(name));
  if (users.length) throw new Error(`still used by: ${users.map((p) => p.name).join(', ')}`);
  hub.removePlugin(name);
  hub.commitLibrary(`remove ${name}`);
  console.log(c.ok(`removed ${name}`));
}));

lib.command('import-template <dir>')
  .description('Convert claude-workspace-template into library plugins (re-run after template changes)')
  .option('--no-mcp-deps', 'skip npm install/build of MCP servers')
  .action(act((dir: string, o: { mcpDeps: boolean }) => {
    const r = hub.convertTemplate(dir, { installMcpDeps: o.mcpDeps });
    console.log(`template ${r.templateVersion}:`);
    printAdds(r.plugins);
    console.log(`  MCP servers: ${r.mcpServers.join(', ') || '-'}`);
    console.log(`  dropped skills (replaced by cchub): ${r.dropped.join(', ') || '-'}`);
    if (r.unmappedSkills.length) console.log(c.warn(`  unmapped skills put in cw-core: ${r.unmappedSkills.join(', ')}`));
    console.log(`  ${r.patchesApplied.length} path patches applied`);
    for (const m of r.patchesMissed) console.log(c.warn(`  patch did not match (template changed?): ${m}`));
    for (const w of r.warnings) console.log(c.warn(`  ${w}`));
  }));

lib.command('update')
  .description('Pull upstream sources, bump versions of hand-edited plugins, commit, then update all projects')
  .option('--no-projects', 'only update the library')
  .action(act((o: { projects: boolean }) => {
    const bumped = hub.bumpEditedPlugins();
    if (bumped.length) console.log(`hand-edited: ${bumped.join(', ')}`);
    printAdds(hub.updateFromOrigins().filter((r) => r.result !== 'unchanged' || r.version.startsWith('error')));
    if (hub.commitLibrary('library update')) console.log(c.dim('committed to library'));
    if (o.projects) printUpdate(hub.updateAllProjects());
  }));

lib.command('log').description('Library change history').action(act(() => { process.stdout.write(hub.libraryLog()); }));

// sharing the library between machines (git remote, e.g. a private GitHub repo)
lib.command('remote [url]').description('Show or set the git remote used to share the library').action(act((url?: string) => {
  if (url) { hub.setLibraryRemote(url); hub.commitPending(); console.log(c.ok(`remote: ${url}`)); console.log('next: cchub library push'); }
  else console.log(hub.libraryRemote() ?? c.warn('no remote (cchub library remote <git-url>)'));
}));

lib.command('push').description('Commit library edits and push them; online machines then pull')
  .option('--no-notify', 'do not ask other machines to pull')
  .action(act(async (o: { notify: boolean }) => {
    const r = hub.libraryPush();
    if (r.bumped.length) console.log(`hand-edited: ${r.bumped.join(', ')}`);
    console.log(c.ok(`pushed ${r.branch} -> ${hub.libraryRemote()}`));
    if (!o.notify) return;
    try {
      const res = await d.api('POST', '/api/library/pushed', { from: hub.loadConfig().machine });
      for (const m of res.results ?? []) console.log(`  ${m.ok ? c.ok('✓') : c.err('✗')} ${m.machine}: ${m.summary}`);
    } catch (e: any) { console.log(c.dim(`could not notify other machines (${e.message}); they get it with \`cchub library pull\` or /libsync`)); }
  }));

function printPull(r: hub.PullResult) {
  if (!r.changed) { console.log('library already up to date'); return; }
  console.log(c.ok(`library ${r.from.slice(0, 7)} -> ${r.to.slice(0, 7)} (${r.files.length} file(s))`));
  if (r.plugins.length) console.log(`  plugins: ${r.plugins.join(', ')}`);
  for (const w of r.warnings) console.log(c.warn(`  ${w}`));
}

lib.command('pull').description('Pull the shared library, install its dependencies, update all projects')
  .option('--no-projects', 'only update the library')
  .action(act((o: { projects: boolean }) => {
    const r = hub.libraryPull();
    printPull(r);
    if (o.projects && r.changed) printUpdate(hub.updateAllProjects());
  }));

lib.command('clone <url>').description('Set up this machine from a shared library repo').action(act((url: string) => {
  const r = hub.libraryClone(url);
  console.log(c.ok(`library cloned to ${hub.paths.library}`));
  for (const w of r.warnings) console.log(c.warn(`  ${w}`));
  console.log(`plugins: ${hub.listPlugins().map((p) => `${p.name}@${p.version}`).join(', ')}`);
  console.log('next: cchub project add <dir> -p cw-core');
}));

lib.command('status').description('Library sync state (fetches the remote)').action(act(() => {
  const st = hub.librarySyncStatus();
  if (!st.remote) return console.log(`not shared ${c.dim('(cchub library remote <git-url>)')}${st.dirty ? c.warn(', has uncommitted edits') : ''}`);
  console.log(`remote:  ${st.remote} (${st.branch})`);
  if (st.fetchError) console.log(c.warn(`fetch failed: ${st.fetchError}`));
  console.log(`state:   ${st.ahead ? c.warn(`${st.ahead} to push`) : ''}${st.ahead && st.behind ? ', ' : ''}${st.behind ? c.warn(`${st.behind} to pull`) : ''}${!st.ahead && !st.behind ? c.ok('in sync') : ''}${st.dirty ? c.warn(' + uncommitted edits') : ''}`);
}));

// ---------------- projects ----------------
const proj = program.command('project').alias('p').description('Projects that use the library');

proj.command('add [dir]')
  .description('Register a folder and install library plugins into it (project scope)')
  .option('-n, --name <name>', 'project name (default: folder name)')
  .option('-p, --plugins <list>', 'comma-separated plugins (default: cw-core)')
  .option('--no-claude', 'only write settings, do not call the claude CLI')
  .action(act((dir: string | undefined, o: { name?: string; plugins?: string; claude: boolean }) => {
    const r = hub.installProject(dir ?? process.cwd(), { name: o.name, plugins: o.plugins === undefined ? undefined : o.plugins.split(',').map((s) => s.trim()).filter(Boolean), noClaude: !o.claude });
    console.log(c.ok(`${r.project.name} -> ${r.project.path}`));
    console.log(`  plugins: ${r.project.plugins.join(', ')}${r.installed.length ? '' : c.dim(' (settings only)')}`);
    for (const w of r.warnings) console.log(c.warn(`  ${w}`));
    console.log(c.dim('  open the folder with `claude` once and accept the trust prompt so project plugins load'));
  }));

proj.command('plugins <project> <list>')
  .description('Set the plugins of a project, e.g. `cchub p plugins medizen cw-core,cw-memory`')
  .action(act((name: string, list: string) => {
    const p = hub.findProject(name);
    if (!p) throw new Error(`unknown project ${name}`);
    const r = hub.installProject(p.path, { plugins: list.split(',').map((s) => s.trim()) });
    console.log(c.ok(`${r.project.name}: ${r.project.plugins.join(', ')}`));
    for (const w of r.warnings) console.log(c.warn(`  ${w}`));
  }));

proj.command('list').alias('ls').description('List projects').action(act(() => {
  for (const p of hub.listProjects()) console.log(`${p.name.padEnd(24)} ${p.plugins.join(',').padEnd(36)} ${c.dim(p.path)}`);
}));

proj.command('remove <project>').alias('rm').description('Unregister a project (files are left untouched)').action(act((n: string) => {
  console.log(hub.removeProject(n) ? c.ok(`unregistered ${n}`) : c.warn(`not found: ${n}`));
}));

program.command('status [project]')
  .description('Show plugin versions, drift, overrides and legacy leftovers per project')
  .action(act((only?: string) => {
    const ps = hub.listProjects().filter((p) => !only || p.name === only);
    if (!ps.length) return console.log('no projects registered (cchub project add <dir> / cchub import <dir>)');
    for (const p of ps) {
      const s = hub.projectStatus(p);
      console.log(`\n${c.ok(p.name)} ${c.dim(p.path)}${s.exists ? '' : c.err(' (missing)')}`);
      for (const x of s.plugins) {
        const tag = x.state === 'ok' ? c.ok('ok') : x.state === 'outdated' ? c.warn('outdated') : c.err(x.state);
        console.log(`  ${x.name.padEnd(16)} ${(x.installed ?? '-').padEnd(10)} lib ${x.library.padEnd(10)} ${tag}${x.errors?.length ? ' ' + x.errors.join('; ') : ''}`);
      }
      if (s.overrides.length) console.log(`  overrides: ${s.overrides.join(', ')}`);
      if (s.legacy.length) console.log(c.warn(`  legacy leftovers: ${s.legacy.join(', ')} (cchub import ${p.path} --dry-run)`));
    }
  }));

function printUpdate(rs: hub.UpdateReport[]) {
  for (const r of rs) {
    const head = r.errors.length ? c.err(r.project) : r.updated.length ? c.ok(r.project) : c.dim(r.project);
    console.log(`${head}${r.updated.length ? ': ' + r.updated.join(', ') : r.errors.length ? '' : ' up to date'}`);
    for (const e of r.errors) console.log(c.err(`  ${e}`));
  }
}

program.command('update [project]').description('Bring projects to the current library versions').action(act((only?: string) => {
  printUpdate(hub.updateAllProjects({ only }));
}));

program.command('import <dir>')
  .description('Migrate a project containing a copied claude-workspace to CCHub (backs up first)')
  .option('--dry-run', 'only print the plan')
  .option('-n, --name <name>', 'project name')
  .option('-k, --keep <names>', 'comma-separated skills/agents to keep as project overrides')
  .option('--keep-all-modified', 'keep every modified skill/agent as an override')
  .option('-p, --plugins <list>', 'plugins to enable (default: detected)')
  .option('--no-claude', 'do not call the claude CLI')
  .action(act((dir: string, o: any) => {
    const plan = hub.planMigration(dir, {
      name: o.name,
      keep: o.keep?.split(',').map((s: string) => s.trim()),
      keepAllModified: o.keepAllModified,
      plugins: o.plugins?.split(',').map((s: string) => s.trim()),
    });
    const count = (k: string) => plan.actions.filter((a) => a.kind === k).length;
    console.log(`${c.ok(plan.name)} ${c.dim(plan.dir)}`);
    console.log(`  copy ${plan.legacyVersion} -> library template ${plan.templateVersion}; plugins: ${plan.plugins.join(', ')}`);
    console.log(`  remove ${count('remove')}, keep ${count('keep')}, overrides ${count('override')}, CLAUDE.md ${count('replace-claude-md') ? 'replaced' : 'kept'}`);
    for (const a of plan.actions.filter((a) => a.kind === 'override')) console.log(`  override: ${a.path}`);
    if (plan.replacedModified.length) console.log(c.warn(`  ${plan.replacedModified.length} locally changed file(s) will be replaced by the library: ${plan.replacedModified.map((r) => r.path.split('/').pop()).join(', ')}`));
    if (o.dryRun) {
      console.log(c.dim('\n' + hub.renderPlan(plan).split('\n').filter((l: string) => l.startsWith('- `')).join('\n')));
      console.log(c.dim('\n(dry run, nothing changed; use --keep <name> to keep a changed skill)'));
      return;
    }
    const r = hub.applyMigration(plan, { noClaude: !o.claude });
    console.log(c.ok(`  migrated. backup: ${r.backup}`));
    console.log(`  report: ${r.report}`);
    for (const w of r.install?.warnings ?? []) console.log(c.warn(`  ${w}`));
  }));


// ---------------- daemon ----------------
const dm = program.command('daemon').description('Background service that owns Claude sessions (tmux) and the Telegram bot');
dm.command('install').description('Install + start as a systemd user service (survives logout/reboot)').action(act(() => {
  const f = d.installService();
  console.log(c.ok(`installed ${f}`));
}));
dm.command('uninstall').description('Stop and remove the systemd user service').action(act(() => { d.uninstallService(); console.log('removed'); }));
dm.command('start').description('Start in the background (systemd if installed, else detached)').action(act(async () => {
  if (await d.daemonRunning()) return console.log('already running');
  if (d.serviceInstalled()) d.restartService(); else console.log(`started pid ${d.startDetached()} (log: ${hub.paths.home}/daemon.log)`);
}));
dm.command('stop').action(act(() => {
  if (d.serviceInstalled()) return d.stopService();
  console.log(d.stopDetached() ? 'stopped' : 'not running');
}));
dm.command('restart').action(act(async () => {
  if (d.serviceInstalled()) return d.restartService();
  d.stopDetached(); await new Promise((r) => setTimeout(r, 800)); console.log(`started pid ${d.startDetached()}`);
}));
dm.command('status').action(act(async () => {
  try { const h = await d.api('GET', '/api/health'); console.log(c.ok(`running pid ${h.pid}, ${h.sessions} session(s)`)); }
  catch { console.log(c.warn('not running')); }
}));
dm.command('run').description('Run in the foreground (debug)').action(act(async () => { await import(d.daemonEntry()); }));

// ---------------- sessions ----------------
const ss = program.command('session').alias('s').description('Claude sessions (each one is a tmux window)');

const printSession = (s: hub.Session) => {
  const st = s.status === 'waiting' ? c.warn(s.status) : s.status === 'exited' ? c.dim(s.status) : s.status === 'working' ? c.ok(s.status) : s.status;
  console.log(`${d.statusIcon(s.status)} ${s.id}  ${s.project.padEnd(20)} ${st.padEnd(9)} ${c.dim(s.title)}${s.worktree ? c.dim(' [' + s.worktree.branch + ']') : ''}`);
  if (s.waitingFor) console.log(c.warn(`    waiting: ${s.waitingFor}`));
};

ss.command('new <project>').description('Start Claude in a new tmux window for the project')
  .option('-w, --worktree', 'run in a new git worktree (project must be a git repo)')
  .option('-t, --title <title>')
  .option('-a, --attach', 'attach right away')
  .option('-m, --message <text>', 'first prompt to send once Claude is ready')
  .option('--mode <mode>', 'Claude permission mode (default, acceptEdits, plan, auto, bypassPermissions)')
  .option('--model <model>', 'Claude model')
  .option('-M, --machine <machine>', 'start it on another machine of the fleet (run on the hub)')
  .action(act(async (project: string, o: any) => {
    const claudeArgs = [...(o.mode ? ['--permission-mode', o.mode] : []), ...(o.model ? ['--model', o.model] : [])];
    if (o.machine) {
      const r = await d.api<hub.Session & { warning?: string }>('POST', `/api/fleet/${encodeURIComponent(o.machine)}/sessions`, { project, worktree: o.worktree, title: o.title, claudeArgs });
      printSession(r);
      if (r.warning) console.log(c.warn(r.warning));
      console.log(c.dim(`  on ${o.machine}; its Telegram topic opens shortly`));
      return;
    }
    const s = await d.api<hub.Session & { warning?: string }>('POST', '/api/sessions', { project, worktree: o.worktree, title: o.title, claudeArgs });
    printSession(s);
    if (s.warning) console.log(c.warn(s.warning));
    if (o.message) {
      for (let i = 0; i < 60; i++) {
        const cur = await d.api<hub.Session>('GET', `/api/sessions/${s.id}`);
        if (cur.status !== 'starting') break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      await d.api('POST', `/api/sessions/${s.id}/send`, { text: o.message });
      console.log(c.dim('  prompt sent'));
    }
    if (o.attach) d.tmuxAttach(s);
  }));

ss.command('list').alias('ls').action(act(async () => {
  const list = await d.api<hub.Session[]>('GET', '/api/sessions');
  if (!list.length) return console.log('no sessions');
  list.forEach(printSession);
}));

ss.command('send <id> <text...>').description('Type a prompt into the session').action(act(async (id: string, text: string[]) => {
  await d.api('POST', `/api/sessions/${id}/send`, { text: text.join(' ') });
}));

ss.command('keys <id> <keys...>').description('Send raw tmux keys, e.g. `cchub s keys ab12 Down Enter`').action(act(async (id: string, keys: string[]) => {
  await d.api('POST', `/api/sessions/${id}/keys`, { keys });
}));

ss.command('screen <id>').option('-n, --lines <n>', 'lines of scrollback', '40').action(act(async (id: string, o: any) => {
  console.log((await d.api('GET', `/api/sessions/${id}/screen?lines=${o.lines}`)).text);
}));

ss.command('file <id> [files...]').description('Send files and/or a note to the session\'s Telegram topic')
  .option('-c, --caption <text>', 'caption for the files')
  .option('-m, --message <text>', 'text message (sent before the files)')
  .option('--doc', 'send images/videos as files (no compression)')
  .action(act(async (id: string, files: string[], o: any) => {
    const r = await d.api('POST', `/api/sessions/${id}/deliver`, { files: files.map((f) => path.resolve(f)), caption: o.caption, text: o.message, document: !!o.doc });
    for (const s of r.sent) console.log(c.ok(`sent ${s.name} (${s.as})`));
    for (const n of r.notes) console.log(c.dim(`note: ${n}`));
    for (const e of r.errors) console.log(c.warn(`error: ${e}`));
  }));

ss.command('attach <id>').description('Attach your terminal to the session (detach: Ctrl-b d)').action(act(async (id: string) => {
  d.tmuxAttach(await d.api<hub.Session>('GET', `/api/sessions/${id}`));
}));

ss.command('interrupt <id>').description('Press Esc in the session').action(act(async (id: string) => { await d.api('POST', `/api/sessions/${id}/interrupt`); }));
ss.command('trust <id>').description('Answer Yes to Claude\'s "trust this folder" dialog').action(act(async (id: string) => {
  printSession(await d.api('POST', `/api/sessions/${id}/trust`));
}));
ss.command('resume <id>').description('Restart an exited session, continuing its conversation').action(act(async (id: string) => {
  printSession(await d.api('POST', `/api/sessions/${id}/resume`));
}));
ss.command('mode <id> <mode>').description('Switch permission mode (default, acceptEdits, plan, auto, bypass); Claude restarts on the same conversation').action(act(async (id: string, mode: string) => {
  printSession(await d.api('POST', `/api/sessions/${id}/mode`, { mode }));
}));
ss.command('reload <id>').description('Claude quits and resumes the same conversation (loads skills/plugins/MCP again)').action(act(async (id: string) => {
  printSession(await d.api('POST', `/api/sessions/${id}/reload`));
}));
ss.command('kill <id>').option('--remove-worktree', 'also delete its git worktree').action(act(async (id: string, o: any) => {
  await d.api('DELETE', `/api/sessions/${id}${o.removeWorktree ? '?worktree=remove' : ''}`);
  console.log(`killed ${id}`);
}));

// ---------------- terminal sessions <-> cchub ----------------
const ask = async (q: string): Promise<boolean> => {
  if (!process.stdin.isTTY) return false;
  const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(q);
  rl.close();
  return /^y(es)?$/i.test(a.trim());
};

program.command('adopt [ref]')
  .description('Move a Claude session running in a normal terminal into CCHub (Telegram + tmux). ref: pid or session id; none = the session in this folder, or its last conversation')
  .option('-l, --list', 'list Claude sessions running outside CCHub')
  .option('-k, --kill', 'stop the terminal process without asking')
  .option('-f, --force', 'take over even while Claude is in the middle of a turn')
  .option('--stop-duplicate <pid>', 'stop an outside copy of a conversation that a CCHub session already runs (see the ⚠ duplicate lines of --list)')
  .option('-t, --title <title>')
  .option('-p, --project <name>', 'name for the session (tmux, Telegram topic) instead of the folder\'s project')
  .option('--when-idle', 'take over in the background once that Claude finishes its turn (e.g. a session adopting itself)')
  .option('--no-attach', 'do not attach this terminal afterwards')
  .action(act(async (ref: string | undefined, o: any) => {
    if (o.stopDuplicate) {
      const pid = Number(o.stopDuplicate);
      if (!Number.isInteger(pid) || pid <= 0) throw new Error('--stop-duplicate needs a pid (cchub adopt -l)');
      const r = await d.api<{ pid: number; id: string }>('POST', '/api/duplicate/stop', { pid });
      return console.log(`stopped pid ${r.pid}, the outside copy of CCHub session ${r.id}`);
    }
    if (o.list) {
      const list = await d.api<hub.ExternalSession[]>('GET', '/api/external');
      if (!list.length) return console.log('no Claude sessions outside CCHub');
      for (const e of list) {
        console.log(`${String(e.pid).padEnd(8)} ${(e.status ?? '?').padEnd(8)} ${(e.kind ?? '').padEnd(11)} ${e.sessionId.slice(0, 8)}  ${e.cwd}${e.args.length ? c.dim('  ' + e.args.join(' ')) : ''}${e.duplicateOf ? c.warn(`  ⚠ duplicate of ${e.duplicateOf}`) : ''}`);
        if (e.duplicateOf) console.log(c.dim(`         two copies write the same history: cchub adopt --stop-duplicate ${e.pid}`));
      }
      return;
    }
    const body = { ref, cwd: process.cwd(), kill: !!o.kill, force: !!o.force, title: o.title, project: o.project, whenIdle: !!o.whenIdle };
    if (o.whenIdle) {
      if (!ref) throw new Error('--when-idle needs a pid or session id');
      const r = await d.api('POST', '/api/adopt', body);
      if (r.scheduled) return console.log(`scheduled: pid ${r.pid} is taken over once it has been idle for 5s (see journalctl --user -u cchub)`);
      printSession(r);
      return;
    }
    let s: hub.Session;
    try {
      s = await d.api<hub.Session>('POST', '/api/adopt', body);
    } catch (e: any) {
      if (!/still running|middle of a turn/.test(e.message)) throw e;
      console.log(c.warn(e.message));
      if (!(await ask('Stop it there and continue the conversation in CCHub? [y/N] '))) return;
      s = await d.api<hub.Session>('POST', '/api/adopt', { ...body, kill: true, force: true });
    }
    printSession(s);
    console.log(c.dim(`  on Telegram: its own topic; in any terminal: cchub s attach ${s.id} (detach: Ctrl-b d)`));
    if (o.attach) d.tmuxAttach(s);
  }));

program.command('peers [project]').description('Sessions of a project and how to reach them (agent-bridge)')
  .action(act(async (project?: string) => {
    const list = await d.api<any[]>('GET', `/api/peers${project ? `?project=${encodeURIComponent(project)}` : ''}`);
    if (!list.length) return console.log('no running sessions');
    for (const p of list) {
      console.log(`${p.id ? d.statusIcon(p.status) : '🔌'} ${plain(p.name).padEnd(18)} ${plain(p.project).padEnd(18)} ${c.dim(plain(p.title))}${p.label && p.label !== p.title ? ` — ${plain(p.label)}` : ''}${p.muted ? c.warn(' muted') : ''}${p.id && !p.alive ? c.dim(' (bridge not started)') : ''}`);
    }
  }));

// agent-written text must not reach the terminal raw (escape sequences)
// eslint-disable-next-line no-control-regex
const plain = (x: unknown) => String(x ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');

program.command('board [project]').description('Sessions of a project and the files/resources they have claimed (agent-bridge)')
  .action(act(async (project?: string) => {
    const b = await d.api<any>('GET', `/api/board${project ? `?project=${encodeURIComponent(project)}` : ''}`);
    if (!b.peers.length) return console.log('no running sessions');
    for (const p of b.peers) console.log(`${p.id ? d.statusIcon(p.status) : '🔌'} ${plain(p.name).padEnd(18)} ${plain(p.project).padEnd(18)} ${c.dim(plain(p.title))}${p.label && p.label !== p.title ? ` — ${plain(p.label)}` : ''}`);
    console.log(b.claims.length ? '' : c.dim('\nno claims'));
    for (const k of b.claims) console.log(`🔒 ${plain(k.path).padEnd(32)} ${k.ownerTitle ? `${plain(k.ownerTitle)} (${plain(k.owner)})` : plain(k.owner)}${k.task ? ` · ${plain(k.task)}` : ''} ${c.dim(`until ${new Date(k.expires).toLocaleTimeString()}`)}`);
  }));

program.command('usage').description('Claude plan usage on this machine (same numbers as /usage in Claude)').action(act(async () => {
  const { formatUsage } = await import('@cchub/daemon/dist/usage.js' as any).catch(() => ({ formatUsage: null as any }));
  const u = await d.api('GET', '/api/usage?fresh=1');
  console.log(formatUsage ? formatUsage(u) : JSON.stringify(u, null, 2));
}));

program.command('claude [args...]').alias('cc')
  .description('Start Claude in this folder as a CCHub session (Telegram + tmux) and attach. Extra args go to claude, after --')
  .option('-t, --title <title>')
  .option('--no-attach', 'start in the background')
  .action(act(async (args: string[], o: any) => {
    const s = await d.api<hub.Session & { warning?: string }>('POST', '/api/sessions', { cwd: process.cwd(), title: o.title, claudeArgs: args ?? [] });
    printSession(s);
    if (s.warning) console.log(c.warn(s.warning));
    if (o.attach) d.tmuxAttach(s);
  }));

// ---------------- telegram ----------------
const tg = program.command('telegram').alias('tg').description('Telegram bot: one forum topic per session');

async function restartIfRunning() {
  if (await d.daemonRunning()) {
    if (d.serviceInstalled()) d.restartService();
    else { d.stopDetached(); await new Promise((r) => setTimeout(r, 800)); d.startDetached(); }
    console.log(c.dim('daemon restarted'));
  } else console.log(c.dim('start the daemon: cchub daemon install (or cchub daemon start)'));
}

tg.command('setup <token>').description('Save the bot token from @BotFather (checked with getMe)').action(act(async (token: string) => {
  let r: any;
  try { r = await hub.getJsonIpv4(`https://api.telegram.org/bot${token}/getMe`); }
  catch (e: any) { throw new Error(`cannot reach api.telegram.org: ${e.message}`); }
  if (!r.ok) throw new Error(`token rejected by Telegram: ${r.description ?? 'unknown error'}`);
  const cfg = hub.loadConfig();
  cfg.telegram.token = token;
  hub.saveConfig(cfg);
  console.log(c.ok(`bot @${r.result.username} saved`));
  console.log(`next:
  1. DM @${r.result.username} with /whoami, then: cchub telegram allow <your id>
  2. Create a Telegram group, enable Topics, add the bot as admin with "Manage topics"
  3. In the group send /bind`);
  await restartIfRunning();
}));

tg.command('allow <userId>').description('Allow a Telegram user id to control sessions').action(act(async (id: string) => {
  const cfg = hub.loadConfig();
  const n = Number(id);
  if (!Number.isInteger(n)) throw new Error('user id must be a number (get it with /whoami)');
  if (!cfg.telegram.allowedUsers.includes(n)) cfg.telegram.allowedUsers.push(n);
  hub.saveConfig(cfg);
  console.log(c.ok(`allowed: ${cfg.telegram.allowedUsers.join(', ')}`));
}));

tg.command('deny <userId>').description('Remove a user id').action(act(async (id: string) => {
  const cfg = hub.loadConfig();
  cfg.telegram.allowedUsers = cfg.telegram.allowedUsers.filter((x) => x !== Number(id));
  hub.saveConfig(cfg);
  console.log(`allowed: ${cfg.telegram.allowedUsers.join(', ') || '(nobody)'}`);
}));

tg.command('timeout <seconds>').description('How long to wait for Allow/Deny before asking in the terminal').action(act(async (sec: string) => {
  const cfg = hub.loadConfig();
  cfg.telegram.permissionTimeout = Math.max(10, Number(sec) || 86_400);
  hub.saveConfig(cfg);
  console.log(`permission timeout ${cfg.telegram.permissionTimeout}s (applies to new sessions)`);
  await restartIfRunning();
}));

tg.command('usage-alerts <list>').description('Percentages that trigger a usage alert in General, e.g. 80,95 (or "off")').action(act(async (list: string) => {
  const cfg = hub.loadConfig();
  const vals = list === 'off' ? [] : list.split(',').map((x) => Number(x.trim())).filter((x) => x > 0 && x <= 100);
  if (list !== 'off' && !vals.length) throw new Error('give percentages like 80,95 or "off"');
  cfg.telegram.usageAlerts = vals;
  hub.saveConfig(cfg);
  console.log(vals.length ? `usage alerts at ${vals.join('%, ')}%` : 'usage alerts off');
}));

tg.command('local-api <url>')
  .description('Use a local Telegram Bot API server (files up to 2 GB), e.g. http://127.0.0.1:8081; "off" for api.telegram.org')
  .option('--files <from=to>', 'where its files are on this machine when it runs in Docker, e.g. /var/lib/telegram-bot-api=/srv/tg-bot-api')
  .action(act(async (url: string, o: { files?: string }) => {
    const cfg = hub.loadConfig();
    const token = cfg.telegram.token;
    if (!token) throw new Error('no bot token yet (cchub telegram setup <token>)');
    if (url === 'off') {
      // log out from the local server so api.telegram.org accepts the bot again
      if (cfg.telegram.apiRoot) await fetch(`${cfg.telegram.apiRoot.replace(/\/$/, '')}/bot${token}/logOut`, { method: 'POST' }).catch(() => {});
      delete cfg.telegram.apiRoot; delete cfg.telegram.apiFiles;
      hub.saveConfig(cfg);
      console.log(c.ok('using api.telegram.org again (it may refuse the bot for up to 10 minutes after the switch)'));
      return restartIfRunning();
    }
    const root = url.replace(/\/$/, '');
    let me: any;
    try { me = await (await fetch(`${root}/bot${token}/getMe`)).json(); } catch (e: any) { throw new Error(`cannot reach ${root}: ${e.message}`); }
    if (!me?.ok) throw new Error(`local server refused the bot: ${me?.description ?? 'unknown error'}`);
    if (!cfg.telegram.apiRoot) {
      // a bot must log out of api.telegram.org before a local server may serve it
      const r: any = await hub.getJsonIpv4(`https://api.telegram.org/bot${token}/logOut`).catch((e: any) => ({ ok: false, description: e.message }));
      if (!r.ok && !/logged out|Unauthorized/i.test(String(r.description))) console.log(c.warn(`logOut from api.telegram.org: ${r.description}`));
    }
    cfg.telegram.apiRoot = root;
    if (o.files) {
      const [from, to] = o.files.split('=');
      if (!from || !to) throw new Error('--files must look like /path/in/container=/path/on/host');
      cfg.telegram.apiFiles = { from, to };
    }
    hub.saveConfig(cfg);
    console.log(c.ok(`bot @${me.result.username} now uses ${root}: files up to 2 GB`));
    await restartIfRunning();
  }));

tg.command('status').action(act(() => {
  const t = hub.loadConfig().telegram;
  console.log(`token:   ${t.token ? 'set' : c.warn('not set (cchub telegram setup <token>)')}`);
  console.log(`group:   ${t.chatId ?? c.warn('not bound (/bind in a forum group)')}`);
  console.log(`allowed: ${t.allowedUsers.join(', ') || c.warn('nobody (cchub telegram allow <id>)')}`);
  console.log(`permission timeout: ${t.permissionTimeout}s`);
  console.log(`bot api: ${t.apiRoot ?? 'api.telegram.org (files ≤ 20 MB; cchub telegram local-api for more)'}`);
}));

// ---------------- multi-machine: hub / node ----------------
function tailscaleIp(): string | undefined {
  try { return execFileSync('tailscale', ['ip', '-4'], { encoding: 'utf8' }).trim().split('\n')[0] || undefined; }
  catch { return undefined; }
}
const checkMachineName = hub.checkMachineName;

const hb = program.command('hub').description('This machine runs the Telegram bot for other machines (nodes dial in)');
hb.command('init').description('Accept node connections (default: on the Tailscale IP)')
  .option('--host <ip>', 'address to listen on (default: tailscale ip -4)')
  .option('--port <n>', 'port', String(hub.HUB_PORT))
  .option('--name <machine>', 'name of this machine')
  .action(act(async (o: { host?: string; port: string; name?: string }) => {
    const cfg = hub.loadConfig();
    if (cfg.link) throw new Error(`this machine is a node of ${cfg.link.url}; run: cchub node leave`);
    const host = o.host ?? tailscaleIp();
    if (!host) throw new Error('no Tailscale IP found: install/login Tailscale, or pass --host <ip>');
    if (o.name) { checkMachineName(o.name); cfg.machine = o.name; }
    checkMachineName(cfg.machine);
    cfg.hub = { host, port: Number(o.port) || hub.HUB_PORT, machines: cfg.hub?.machines ?? {} };
    hub.saveConfig(cfg);
    console.log(c.ok(`hub "${cfg.machine}" listens on ws://${host}:${cfg.hub.port}`));
    console.log(`next: cchub hub add-machine <name>   (prints the join command for that machine)`);
    await restartIfRunning();
  }));
hb.command('add-machine <name>').description('Create a token for a machine and print its join command')
  .action(act((name: string) => {
    const r = hub.addMachine(name);
    console.log(c.ok(`${r.replaced ? 'new token for' : 'added'} ${name}`) + (r.replaced ? c.dim(' (the old token no longer works after a daemon restart)') : ''));
    console.log(`on ${name} run (shown once, keep it secret):\n\n  ${r.command}\n`);
  }));
hb.command('remove-machine <name>').description('Revoke a machine').action(act(async (name: string) => {
  hub.removeMachine(name);
  console.log(`removed ${name}`);
  await restartIfRunning();
}));
hb.command('projects <machine>').description('Projects registered on a machine of the fleet').action(act(async (machine: string) => {
  const list = await d.api<{ name: string; plugins?: string[] }[]>('GET', `/api/fleet/${encodeURIComponent(machine)}/projects`);
  if (!list.length) return console.log(c.dim(`no projects on ${machine} (there: cchub project add <dir>)`));
  for (const p of list) console.log(`${p.name.padEnd(24)} ${c.dim((p.plugins ?? []).join(','))}`);
}));
hb.command('machines').alias('ls').description('Machines and whether they are connected').action(act(async () => {
  const cfg = hub.loadConfig();
  let live: any;
  try { live = await d.api('GET', '/api/machines'); } catch { /* daemon down */ }
  if (live?.role === 'node') return console.log(`this machine (${live.machine}) is a node of ${live.hub}: ${live.connected ? c.ok('connected') : c.warn('not connected')}`);
  if (!cfg.hub) console.log(c.dim('hub not enabled (cchub hub init)'));
  const rows: any[] = live?.machines ?? [{ machine: cfg.machine, local: true, online: true }, ...Object.keys(cfg.hub?.machines ?? {}).map((m) => ({ machine: m }))];
  for (const m of rows) {
    const st = m.local ? c.ok('hub') : m.online ? c.ok('online') : live ? c.warn('offline') : c.dim('?');
    console.log(`${m.machine.padEnd(24)} ${st.padEnd(16)} ${m.sessions ?? ''}${m.sessions !== undefined ? ' session(s)' : ''}${m.address ? c.dim(' ' + m.address) : ''}${!m.online && m.lastSeen ? c.dim(' last seen ' + m.lastSeen) : ''}`);
  }
}));

program.command('upgrade').description('Upgrade cchub on every machine of the fleet (git pull, build, restart daemons)')
  .option('-f, --force', 'stash local changes and switch to master where needed').action(act(async (o: { force?: boolean }) => {
  console.log(c.dim('git pull + build on every machine, this can take a few minutes…'));
  const list = await d.api<any[]>('POST', '/api/upgrade', { force: !!o.force });
  const { formatUpdate } = await import('@cchub/daemon/dist/selfupdate.js' as any);
  console.log(list.map(formatUpdate).join('\n\n'));
}));

program.command('ui').description('Print a one-time login link to the web UI (hub)').action(act(async () => {
  const r = await d.api<{ url: string }>('POST', '/api/ui/link');
  console.log(`${r.url}\n${c.dim('single use, valid 10 minutes')}`);
}));

program.command('res').alias('resources').description('CPU, RAM, swap and disk use of every machine').action(act(async () => {
  const list = await d.api<any[]>('GET', '/api/resources');
  const { formatResources } = await import('@cchub/daemon/dist/resources.js' as any);
  console.log(list.map(formatResources).join('\n\n'));
}));

const nd = program.command('node').description('Connect this machine to a hub (the hub runs Telegram)');
nd.command('join <url> <name> <token>').description('Join a hub with the command printed by `cchub hub add-machine`')
  .action(act(async (url: string, name: string, token: string) => {
    checkMachineName(name);
    if (!/^wss?:\/\//.test(url)) throw new Error('url must start with ws:// or wss://');
    const cfg = hub.loadConfig();
    if (cfg.hub) throw new Error('this machine is a hub; remove "hub" from ~/.cchub/config.json first');
    cfg.machine = name;
    cfg.link = { url, token };
    hub.saveConfig(cfg);
    console.log(c.ok(`joined ${url} as ${name}`));
    if (!(await d.daemonRunning()) && !d.serviceInstalled()) {
      console.log('installing the daemon service…');
      console.log(c.ok(`installed ${d.installService()}`));
    } else await restartIfRunning();
    await new Promise((r) => setTimeout(r, 2500));
    try {
      const st = await d.api('GET', '/api/machines');
      console.log(st.connected ? c.ok('connected to the hub') : c.warn('not connected yet: check `journalctl --user -u cchub -f`'));
    } catch { console.log(c.warn('daemon not reachable yet')); }
  }));
nd.command('leave').description('Disconnect from the hub').action(act(async () => {
  const cfg = hub.loadConfig();
  if (!cfg.link) return console.log('not a node');
  delete cfg.link;
  hub.saveConfig(cfg);
  console.log('left the hub');
  await restartIfRunning();
}));
nd.command('status').action(act(async () => {
  const cfg = hub.loadConfig();
  if (!cfg.link) return console.log(cfg.hub ? `this machine is the hub "${cfg.machine}"` : 'standalone (not a node)');
  try {
    const st = await d.api('GET', '/api/machines');
    console.log(`${cfg.machine} -> ${cfg.link.url}: ${st.connected ? c.ok('connected') : c.warn('not connected')}`);
  } catch { console.log(`${cfg.machine} -> ${cfg.link.url}: ${c.warn('daemon not running')}`); }
}));

program.parseAsync();
