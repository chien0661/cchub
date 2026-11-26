import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, saveSessions, type Session } from '@cchub/core';
import { SessionManager, describeTool } from './manager.js';
import { chunk, progressFromScreen, questionText } from './telegram.js';
import { createServer } from './server.js';

function fakeSession(id: string, patch: Partial<Session> = {}): Session {
  const now = new Date().toISOString();
  return { id, project: 'p', title: 't', cwd: '/tmp', target: `=nope:s-${id}`, status: 'starting', createdAt: now, updatedAt: now, ...patch };
}

beforeEach(() => {
  process.env.CCHUB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-d-'));
});

function manager(sessions: Session[]) {
  saveSessions(sessions);
  const cfg = { ...loadConfig(), tmuxSocket: `cchub-test-${process.pid}` };
  return new SessionManager(cfg);
}

describe('SessionManager.hook', () => {
  it('tracks status from hook events and emits replies', async () => {
    const m = manager([fakeSession('aa1')]);
    const s = m.get('aa1');
    // no tmux window -> reconcile marked it exited; pretend it's alive
    s.status = 'starting';
    const replies: string[] = [];
    m.on('reply', (_s, t) => replies.push(t));
    await m.hook('SessionStart', 'aa1', { session_id: 'claude-1', transcript_path: '/x.jsonl', source: 'startup' });
    expect(m.get('aa1')).toMatchObject({ status: 'idle', claudeSessionId: 'claude-1' });
    await m.hook('UserPromptSubmit', 'aa1', { prompt: 'hi' });
    expect(m.get('aa1').status).toBe('working');
    await m.hook('Stop', 'aa1', { last_assistant_message: 'done!' });
    expect(m.get('aa1')).toMatchObject({ status: 'idle', lastMessage: 'done!' });
    expect(replies).toEqual(['done!']);
    await m.hook('SessionEnd', 'aa1', {});
    expect(m.get('aa1').status).toBe('exited');
    expect(m.get('aa1').lostAt).toBeUndefined(); // Claude quit on its own: not "killed"
  });

  it('marks a session whose window vanished without SessionEnd as lost', () => {
    const m = manager([]);
    m['sessions'].set('bb2', { id: 'bb2', project: 'p', title: 't', cwd: '/tmp', target: 'p:bb2', status: 'working', createdAt: '', updatedAt: '' });
    m.reconcile(); // no tmux window (killed, e.g. by systemd-oomd)
    expect(m.get('bb2').status).toBe('exited');
    expect(m.get('bb2').lostAt).toBeTruthy();
  });

  it('ignores hooks from sessions it does not own', async () => {
    const m = manager([]);
    expect(await m.hook('Stop', 'zzz', { last_assistant_message: 'x' })).toEqual({});
    expect(await m.hook('Stop', undefined, {})).toEqual({});
  });

  it('returns a PermissionRequest decision from the remote handler', async () => {
    const m = manager([fakeSession('bb2')]);
    m.get('bb2').status = 'working';
    let asked = '';
    m.permissionHandler = async (_s, tool, input) => { asked = describeTool(tool, input); return { behavior: 'allow' }; };
    const out = await m.hook('PermissionRequest', 'bb2', { tool_name: 'Bash', tool_input: { command: 'ls -la' } });
    expect(asked).toBe('Bash: ls -la');
    expect(out).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    expect(m.get('bb2').status).toBe('working');
  });

  it('falls back to the terminal prompt when nobody answers', async () => {
    const m = manager([fakeSession('cc3')]);
    m.permissionHandler = async () => undefined;
    const out = await m.hook('PermissionRequest', 'cc3', { tool_name: 'Write', tool_input: { file_path: '/a/b.txt' } });
    expect(out).toEqual({});
    expect(m.get('cc3')).toMatchObject({ status: 'waiting', waitingFor: 'Write: /a/b.txt' });
    // the later generic notification must not overwrite the detailed text
    await m.hook('Notification', 'cc3', { notification_type: 'permission_prompt', message: 'Claude needs your permission' });
    expect(m.get('cc3').waitingFor).toBe('Write: /a/b.txt');
  });

  it('passes AskUserQuestion answers back as updatedInput', async () => {
    const m = manager([fakeSession('dd4')]);
    const input = { questions: [{ question: 'Which DB?', header: 'DB', multiSelect: false, options: [{ label: 'Postgres' }, { label: 'MySQL' }] }] };
    m.permissionHandler = async (_s, tool, inp) => (tool === 'AskUserQuestion' ? { behavior: 'allow', updatedInput: { ...inp, answers: { 'Which DB?': 'Postgres' } } } : undefined);
    const out: any = await m.hook('PermissionRequest', 'dd4', { tool_name: 'AskUserQuestion', tool_input: input });
    expect(out.hookSpecificOutput.decision).toEqual({ behavior: 'allow', updatedInput: { ...input, answers: { 'Which DB?': 'Postgres' } } });
  });
});

describe('questionText', () => {
  it('lists the question with numbered options and a hint', () => {
    const t = questionText({ question: 'Pick one?', header: 'Mode', options: [{ label: 'A', description: 'first' }, { label: 'B' }] }, '(1/2) ');
    expect(t).toBe('❓ (1/2) [Mode] Pick one?\n\n1. A — first\n2. B\n\nTap an option, or reply with text for another answer.');
    expect(questionText({ question: 'Many?', multiSelect: true, options: [{ label: 'x' }] })).toContain('then ✅ Done');
  });
});

describe('server', () => {
  it('rejects requests without the token and routes with it', async () => {
    const m = manager([fakeSession('dd4')]);
    const cfg = loadConfig();
    const srv = createServer(cfg, m);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as any).port;
    try {
      const bad = await fetch(`http://127.0.0.1:${port}/api/sessions`);
      expect(bad.status).toBe(401);
      const ok = await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers: { authorization: `Bearer ${cfg.token}` } });
      expect((await ok.json()).map((s: Session) => s.id)).toEqual(['dd4']);
      const hook = await fetch(`http://127.0.0.1:${port}/hook/Stop`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.token}`, 'x-cchub-session': 'dd4', 'content-type': 'application/json' },
        body: JSON.stringify({ last_assistant_message: 'hey' }),
      });
      expect(hook.status).toBe(200);
      expect(m.get('dd4').lastMessage).toBe('hey');
      const missing = await fetch(`http://127.0.0.1:${port}/api/sessions/nope`, { headers: { authorization: `Bearer ${cfg.token}` } });
      expect(missing.status).toBe(404);
    } finally {
      srv.close();
    }
  });
});

describe('chunk', () => {
  it('splits on lines and hard-wraps long lines', () => {
    expect(chunk('a\nb', 10)).toEqual(['a\nb']);
    expect(chunk('aaaa\nbbbb\ncccc', 9)).toEqual(['aaaa\nbbbb', 'cccc']);
    expect(chunk('x'.repeat(25), 10)).toEqual(['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)]);
  });
});

describe('progressFromScreen', () => {
  it('extracts the latest narration and elapsed time, skipping tool calls', () => {
    const screen = [
      '● Bash(cd ../app && pytest)',
      '  ⎿  172 passed',
      '● Read 1 file (ctrl+o to expand)',
      '● Lỗi test vừa rồi nằm ở menu nhắc nhở, không liên quan. · summary',
      '* Perusing… (13m 39s · ↓ 16.7k tokens)',
      '❯ ',
    ].join('\n');
    expect(progressFromScreen(screen)).toEqual({ note: 'Lỗi test vừa rồi nằm ở menu nhắc nhở, không liên quan.', elapsed: '13m 39s' });
    expect(progressFromScreen('nothing here')).toEqual({ note: undefined, elapsed: undefined });
  });
});

describe('hub <-> node link', () => {
  it('authenticates nodes, mirrors their sessions and relays permission requests', async () => {
    const { Fleet } = await import('./nodes.js');
    const { startHub } = await import('./hub.js');
    const { startLink } = await import('./link.js');
    const { hashToken } = await import('@cchub/core');
    const token = 'secret-token';
    const hubCfg = { host: '127.0.0.1', port: 0, machines: { win: { tokenHash: hashToken(token), addedAt: '' } } };
    const fleet = new Fleet('linux');
    const srv = await startHub(() => hubCfg, fleet, () => {});
    const url = `ws://127.0.0.1:${(srv.address() as any).port}`;
    const remoteMgr = manager([fakeSession('ee5')]);
    remoteMgr.get('ee5').status = 'idle';
    const until = async (cond: () => boolean) => { for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20)); expect(cond()).toBe(true); };

    // wrong token: rejected, never shows up online
    const logs: string[] = [];
    const bad = startLink({ url, token: 'nope', machine: 'win', permissionTimeout: 5 }, remoteMgr, (...a) => logs.push(a.join(' ')));
    await until(() => logs.some((l) => /401/.test(l)));
    expect(fleet.node('win').online).toBe(false);
    bad.close();

    const link = startLink({ url, token, machine: 'win', permissionTimeout: 5 }, remoteMgr, () => {});
    try {
      await until(() => fleet.node('win').online && fleet.all().some((s) => s.id === 'ee5'));
      expect(fleet.find('win:ee5')).toMatchObject({ machine: 'win', project: 'p' });

      const replies: string[] = [];
      fleet.on('reply', (s, t) => replies.push(`${s.machine}:${s.id}:${t}`));
      await remoteMgr.hook('Stop', 'ee5', { last_assistant_message: 'from windows' });
      await until(() => replies.length === 1);
      expect(replies[0]).toBe('win:ee5:from windows');

      fleet.permissionHandler = async (s, tool) => (s.machine === 'win' && tool === 'Bash' ? { behavior: 'allow' } : undefined);
      const out = await remoteMgr.hook('PermissionRequest', 'ee5', { tool_name: 'Bash', tool_input: { command: 'ls' } });
      expect(out).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });

      // hub -> node calls (projects comes from the node's own registry)
      expect(await fleet.node('win').projects()).toEqual([]);
      await expect(fleet.node('win').send('zzz', 'hi')).rejects.toThrow(/no session/);

      link.close();
      await until(() => !fleet.node('win').online);
      await expect(fleet.node('win').send('ee5', 'hi')).rejects.toThrow(/offline/);
      // node without hub: permission falls back to the terminal
      expect(await remoteMgr.hook('PermissionRequest', 'ee5', { tool_name: 'Bash', tool_input: { command: 'ls' } })).toEqual({});
    } finally {
      link.close();
      srv.close();
    }
  });
});

describe('outbound files', () => {
  it('picks a Telegram kind and groups files into albums', async () => {
    const { fileKind, planDelivery } = await import('./outbox.js');
    expect(fileKind('a.PNG', 1000)).toBe('photo');
    expect(fileKind('a.png', 11 * 1024 * 1024)).toBe('document');
    expect(fileKind('a.png', 1000, true)).toBe('document');
    expect(fileKind('demo.mp4', 1000)).toBe('video');
    expect(fileKind('x.gif', 1000)).toBe('animation');
    expect(fileKind('report.html', 1000)).toBe('document');
    const f = (name: string, kind: any) => ({ name, kind, size: 1 });
    const plan = planDelivery([f('1.png', 'photo'), f('r.html', 'document'), f('2.mp4', 'video'), f('x.gif', 'animation'), f('j.xml', 'document')]);
    expect(plan.map((b) => b.map((x) => x.name))).toEqual([['1.png', '2.mp4'], ['r.html', 'j.xml'], ['x.gif']]);
    const many = planDelivery(Array.from({ length: 12 }, (_, i) => f(`${i}.png`, 'photo')));
    expect(many.map((b) => b.length)).toEqual([10, 2]);
  });

  it('delivers files from the session script through the daemon', async () => {
    const { writeBridgeSettings, sendScriptFile } = await import('@cchub/core');
    const { execFileSync } = await import('node:child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-files-'));
    fs.writeFileSync(path.join(dir, 'shot.png'), 'png-bytes');
    fs.writeFileSync(path.join(dir, 'report.html'), '<html>');
    const m = manager([fakeSession('ff6', { cwd: dir })]);
    const cfg = loadConfig();
    writeBridgeSettings(cfg);
    const got: any[] = [];
    m.deliverHandler = async (_s, msg) => { got.push(msg); return { sent: msg.files.map((x) => ({ name: x.name, as: x.kind })), errors: [], notes: [] }; };
    const srv = createServer(cfg, m);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    // scripts read the daemon's token + port from config.json (nothing secret in the environment)
    const { saveConfig } = await import('@cchub/core');
    saveConfig({ ...cfg, port: (srv.address() as any).port });
    const env = { ...process.env, CCHUB_SESSION: 'ff6', CCHUB_TOKEN: '', CCHUB_PORT: '' };
    const runScript = (args: string[]) => new Promise<{ code: number; out: string }>((resolve) => {
      import('node:child_process').then(({ execFile }) => execFile(sendScriptFile(), args, { cwd: dir, env }, (e, stdout, stderr) => resolve({ code: (e as any)?.code ?? 0, out: stdout + stderr })));
    });
    try {
      const ok = await runScript(['-c', '12 passed', 'shot.png', 'report.html']);
      expect(ok.code).toBe(0);
      expect(ok.out).toContain('sent shot.png (photo)');
      expect(got[0]).toMatchObject({ caption: '12 passed', files: [{ name: 'shot.png', kind: 'photo', path: path.join(dir, 'shot.png') }, { name: 'report.html', kind: 'document' }] });

      const note = await runScript(['-m', 'halfway there']);
      expect(note.code).toBe(0);
      expect(got[1]).toMatchObject({ text: 'halfway there', files: [] });

      const missing = await runScript(['nope.png']);
      expect(missing.code).toBe(1);
      expect(missing.out).toMatch(/no such file/);
      expect(got.length).toBe(2);
    } finally {
      srv.close();
    }
    // outside a CCHub session the script refuses instead of guessing
    expect(() => execFileSync(sendScriptFile(), ['x.png'], { env: { PATH: process.env.PATH }, stdio: 'pipe' })).toThrow();
    // Claude may run it without a permission prompt
    const settings = JSON.parse(fs.readFileSync(path.join(process.env.CCHUB_HOME!, 'bridge-settings.json'), 'utf8'));
    expect(settings.permissions.allow).toContain(`Bash(${sendScriptFile()}:*)`);
  });

  it('relays files from a node to the hub bot, with the bytes inline', async () => {
    const { Fleet } = await import('./nodes.js');
    const { startHub } = await import('./hub.js');
    const { startLink } = await import('./link.js');
    const { hashToken } = await import('@cchub/core');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-relay-'));
    fs.writeFileSync(path.join(dir, 'a.png'), 'hello');
    const hubCfg = { host: '127.0.0.1', port: 0, machines: { win: { tokenHash: hashToken('t'), addedAt: '' } } };
    const fleet = new Fleet('linux');
    const srv = await startHub(() => hubCfg, fleet, () => {});
    const remoteMgr = manager([fakeSession('gg7', { cwd: dir })]);
    remoteMgr.get('gg7').status = 'idle';
    const link = startLink({ url: `ws://127.0.0.1:${(srv.address() as any).port}`, token: 't', machine: 'win', permissionTimeout: 5 }, remoteMgr, () => {});
    try {
      for (let i = 0; i < 100 && !fleet.find('win:gg7'); i++) await new Promise((r) => setTimeout(r, 20));
      let seen: any;
      fleet.deliverHandler = async (s, msg) => { seen = { key: `${s.machine}:${s.id}`, msg }; return { sent: [{ name: 'a.png', as: 'photo' }], errors: [], notes: [] }; };
      const r = await remoteMgr.deliver('gg7', { files: ['a.png'] });
      expect(r.sent).toEqual([{ name: 'a.png', as: 'photo' }]);
      expect(seen.key).toBe('win:gg7');
      expect(seen.msg.files[0].path).toBeUndefined();
      expect(Buffer.from(seen.msg.files[0].data, 'base64').toString()).toBe('hello');
      // /get on a node: the hub receives the bytes
      const fetched = await fleet.node('win').fetchFile('gg7', 'a.png');
      expect(Buffer.from(fetched.file.data!, 'base64').toString()).toBe('hello');
      await expect(fleet.node('win').fetchFile('gg7', '../nope.png')).rejects.toThrow(/no such file/);
    } finally {
      link.close();
      srv.close();
    }
  });
});

describe('adopting terminal sessions', () => {
  it('keeps only the flags that describe how Claude runs', async () => {
    const { keepClaudeArgs } = await import('@cchub/core');
    expect(keepClaudeArgs(['--permission-mode=bypassPermissions', '--model', 'opus', '-r', 'abc', 'fix the bug', '--settings', 'x.json', '--dangerously-skip-permissions']))
      .toEqual(['--permission-mode', 'bypassPermissions', '--model', 'opus', '--dangerously-skip-permissions']);
  });

  it('finds the folder a conversation was started in', async () => {
    const { conversationCwd } = await import('@cchub/core');
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-claude-'));
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = conf;
    try {
      fs.mkdirSync(path.join(conf, 'projects', '-work-app'), { recursive: true });
      fs.writeFileSync(path.join(conf, 'projects', '-work-app', 'abc-123.jsonl'), '{"type":"summary"}\n{"type":"user","cwd":"/work/app"}\n');
      expect(conversationCwd('abc-123')).toBe('/work/app');
      expect(conversationCwd('nope')).toBeUndefined();
      expect(conversationCwd('../x')).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  });

  it('finds a terminal Claude, stops it and resumes the conversation in tmux', { timeout: 30_000 }, async () => {
    const { spawn, spawnSync } = await import('node:child_process');
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-claude-'));
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-work-'));
    process.env.CLAUDE_CONFIG_DIR = conf;
    fs.mkdirSync(path.join(conf, 'sessions'));
    // a fake "claude" process that lives until killed
    const bin = path.join(conf, 'claude');
    fs.writeFileSync(bin, 'setInterval(() => {}, 1000);');
    const child = spawn(process.execPath, [bin, '--model', 'haiku'], { stdio: 'ignore' });
    const exited = new Promise((r) => child.on('exit', r));
    const write = (pid: number, sessionId: string, status: string) =>
      fs.writeFileSync(path.join(conf, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: work, status, kind: 'interactive', name: 'work-1', startedAt: Date.now() }));
    write(child.pid!, 'conv-123', 'busy');
    write(999999, 'conv-dead', 'idle'); // stale file of a process that is gone
    const m = manager([]);
    const fake = path.join(conf, 'fake-claude');
    fs.writeFileSync(fake, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    (m.cfg as any).claudeCommand = fake;
    try {
      const ext = m.externals();
      expect(ext.map((e) => e.sessionId)).toEqual(['conv-123']);
      expect(ext[0].args).toEqual(['--model', 'haiku']);
      await expect(m.adopt(undefined, { cwd: work })).rejects.toThrow(/still running/);
      await expect(m.adopt(String(child.pid), { kill: true })).rejects.toThrow(/middle of a turn/);
      write(child.pid!, 'conv-123', 'idle');
      const s = await m.adopt(String(child.pid), { kill: true });
      await exited;
      expect(s).toMatchObject({ cwd: work, claudeSessionId: 'conv-123', status: 'starting', project: `ext-${path.basename(work)}` });
      const cmd = spawnSync('tmux', ['-L', m.cfg.tmuxSocket, 'list-windows', '-a', '-F', '#{window_name}']).stdout.toString();
      expect(cmd).toContain(`s-${s.id}`);
      // the conversation is now owned by CCHub: no longer listed as external
      expect(m.externals()).toEqual([]);

      // a background job adopting itself: waits until its turn is over
      const bg = spawn(process.execPath, [bin], { stdio: 'ignore' });
      fs.writeFileSync(path.join(conf, 'sessions', `${bg.pid}.json`), JSON.stringify({ pid: bg.pid, sessionId: 'conv-bg', cwd: work, status: 'busy', kind: 'bg', name: 'job' }));
      const r = await m.adopt(String(bg.pid), { whenIdle: true, project: 'cchub' });
      expect(r).toEqual({ scheduled: true, pid: bg.pid });
      await new Promise((res) => setTimeout(res, 1500));
      expect(m.list().some((x) => x.claudeSessionId === 'conv-bg')).toBe(false); // still busy
      fs.writeFileSync(path.join(conf, 'sessions', `${bg.pid}.json`), JSON.stringify({ pid: bg.pid, sessionId: 'conv-bg', cwd: work, status: 'idle', kind: 'bg', name: 'job' }));
      for (let i = 0; i < 100 && !m.list().some((x) => x.claudeSessionId === 'conv-bg'); i++) await new Promise((res) => setTimeout(res, 100));
      expect(m.list().find((x) => x.claudeSessionId === 'conv-bg')).toMatchObject({ project: 'cchub', cwd: work });
      expect(bg.exitCode !== null || bg.signalCode !== null).toBe(true);
    } finally {
      child.kill('SIGKILL');
      delete process.env.CLAUDE_CONFIG_DIR;
      spawnSync('tmux', ['-L', m.cfg.tmuxSocket, 'kill-server']);
    }
  });
});

describe('usage', () => {
  it('labels limits and renders bars with reset times', async () => {
    const { parseUsage, formatUsage } = await import('./usage.js');
    const now = Date.parse('2026-11-24T19:00:00Z');
    const limits = parseUsage({ limits: [
      { kind: 'session', percent: 45, severity: 'normal', resets_at: '2026-11-24T23:30:00Z' },
      { kind: 'weekly_all', percent: 85, severity: 'normal', resets_at: '2026-11-27T09:00:00Z' },
      { kind: 'weekly_scoped', percent: 0, scope: { model: { display_name: 'Fable' } } },
    ] });
    expect(limits.map((l) => l.label)).toEqual(['Session (5h)', 'Week · all models', 'Week · Fable']);
    const text = formatUsage({ plan: 'team · max_5x', limits, fetchedAt: '' }, now);
    expect(text).toContain('🟢 Session (5h)\n   ▓▓▓▓▓░░░░░ 45%\n   resets in 4h30');
    expect(text).toContain('🟠 Week · all models');
    // older API shape
    expect(parseUsage({ five_hour: { utilization: 10, resets_at: null }, seven_day: { utilization: 3 } }).map((l) => l.percent)).toEqual([10, 3]);
    expect(formatUsage({ limits: [], error: 'boom', fetchedAt: '' })).toContain('❌ boom');
    expect(formatUsage({ plan: 'max', account: 'me@x.y', limits: [], fetchedAt: '' }).split('\n').slice(0, 2)).toEqual(['📊 Claude usage — max', '👤 me@x.y']);
  });
});

describe('bot command list', () => {
  it('follows Telegram rules and covers every documented command', async () => {
    const { BOT_COMMANDS, HELP } = await import('./telegram.js');
    for (const c of BOT_COMMANDS) {
      expect(c.command).toMatch(/^[a-z0-9_]{1,32}$/);
      expect(c.description.length).toBeGreaterThan(0);
      expect(c.description.length).toBeLessThanOrEqual(256);
    }
    const listed = new Set(BOT_COMMANDS.map((c) => c.command));
    for (const m of HELP.matchAll(/(?:^|\s)\/([a-z]+)/gm)) expect(listed.has(m[1])).toBe(true);
  });
});

describe('session launch', () => {
  it('passes env (project .env secrets) through a temp file, never the command line', async () => {
    const { spawnSync } = await import('node:child_process');
    const { upsertProject, shellQuote } = await import('@cchub/core');
    expect(shellQuote(`it's`)).toBe(`'it'\\''s'`);
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-proj-'));
    fs.writeFileSync(path.join(proj, '.env'), `SECRET_KEY="s3cr3t it's"\n`);
    upsertProject({ name: 'envtest', path: proj, plugins: [], addedAt: '' });
    const out = path.join(proj, 'seen.txt');
    const fake = path.join(proj, 'fake-claude');
    fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s|%s' "$CCHUB_SESSION" "$SECRET_KEY" > ${out}\nsleep 30\n`, { mode: 0o755 });
    const m = manager([]);
    (m.cfg as any).claudeCommand = fake;
    try {
      const s = m.create('envtest');
      for (let i = 0; i < 50 && !fs.existsSync(out); i++) await new Promise((r) => setTimeout(r, 100));
      expect(fs.readFileSync(out, 'utf8')).toBe(`${s.id}|s3cr3t it's`);
      const cmdline = spawnSync('tmux', ['-L', m.cfg.tmuxSocket, 'list-windows', '-a', '-F', '#{pane_start_command}']).stdout.toString();
      expect(cmdline).not.toContain('s3cr3t');
      expect(fs.readdirSync(path.join(process.env.CCHUB_HOME!, 'run'))).toEqual([]); // sourced and deleted
    } finally {
      spawnSync('tmux', ['-L', m.cfg.tmuxSocket, 'kill-server']);
    }
  });
});

describe('telegram formatting', () => {
  it('turns Markdown into Telegram HTML', async () => {
    const { mdToTelegramHtml } = await import('./tgformat.js');
    expect(mdToTelegramHtml('## Kết quả\n**12 passed**, `npm test` <ok> & *done*\n- a [link](https://x.y/?a=1&b=2)'))
      .toBe('<b>Kết quả</b>\n<b>12 passed</b>, <code>npm test</code> &lt;ok&gt; &amp; <i>done</i>\n• a <a href="https://x.y/?a=1&amp;b=2">link</a>');
    expect(mdToTelegramHtml('```ts\nconst a = 1 < 2;\n**not bold**\n```')).toBe('<pre><code class="language-ts">const a = 1 &lt; 2;\n**not bold**</code></pre>');
    expect(mdToTelegramHtml('| Test | Kết quả |\n|---|:--:|\n| login | **pass** |')).toBe('<pre>Test  │ Kết quả\n──────┼────────\nlogin │ pass</pre>');
    expect(mdToTelegramHtml('| Link | Nội dung |\n|---|---|\n| http://100.97.29.125:5191/reports-hub.html | Bản vẽ **báo cáo** |\n| http://x:1 | a |'))
      .toBe('<b>http://100.97.29.125:5191/reports-hub.html</b>\n<i>Nội dung</i>: Bản vẽ <b>báo cáo</b>\n\n<b>http://x:1</b>\n<i>Nội dung</i>: a');
    expect(mdToTelegramHtml('> note\n> two')).toBe('<blockquote>note\ntwo</blockquote>');
    expect(mdToTelegramHtml('a_b_c and 2*3*4')).toBe('a_b_c and 2*3*4');
  });

  it('chunks Markdown without breaking code fences', async () => {
    const { chunkMarkdown } = await import('./tgformat.js');
    const md = ['intro', '```js', ...Array.from({ length: 30 }, (_, i) => `line ${i}`), '```', 'outro'].join('\n');
    const parts = chunkMarkdown(md, 120);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(120);
      expect((p.match(/^```/gm) ?? []).length % 2).toBe(0); // every chunk has balanced fences
    }
    expect(parts.join('\n').replace(/\n```\n```js/g, '')).toBe(md);
  });

  it('knows which notifications need the user', async () => {
    const { needsUser } = await import('./manager.js');
    expect(needsUser('permission_prompt', '')).toBe(true);
    expect(needsUser('idle_prompt', 'Claude is waiting for your input')).toBe(false);
    expect(needsUser('peer_message', 'A message from another session needs your approval')).toBe(true);
    expect(needsUser('something', 'compacted')).toBe(false);
  });
});

describe('usage alerts', () => {
  it('announces each threshold once and a reset afterwards', async () => {
    const { usageAlerts, formatAlert } = await import('./usage.js');
    const st: Record<string, number> = {};
    const at = (p: number) => usageAlerts('zbook', [{ label: 'Session (5h)', percent: p, resetsAt: '2026-11-24T23:30:00Z' }], [80, 95], st).map((a) => `${a.kind}:${a.threshold}`);
    expect(at(50)).toEqual([]);
    expect(at(82)).toEqual(['up:80']);
    expect(at(85)).toEqual([]);
    expect(at(97)).toEqual(['up:95']);
    expect(at(99)).toEqual([]);
    expect(at(3)).toEqual(['reset:0']);
    expect(at(4)).toEqual([]);
    const [a] = usageAlerts('win', [{ label: 'Week · all models', percent: 96 }], [80, 95], {});
    expect(formatAlert(a, true)).toBe('🔴 Week · all models (win) at 96% of the plan limit.');
    const [b] = usageAlerts('win', [{ label: 'Session (5h)', percent: 84 }], [80, 95], {}, 'me@x.y');
    expect(formatAlert(b, false)).toBe('🟠 Session (5h) at 84% of the plan limit.\n👤 me@x.y');
  });
});

describe('friendly replies', () => {
  it('rewrites only long or tabular replies and checks the result', async () => {
    const { worthRewriting, keepsLinks, rewriteReply, limiter } = await import('./friendly.js');
    expect(worthRewriting('Done.')).toBe(false);
    expect(worthRewriting('| a | b |\n|---|---|\n| 1 | 2 |')).toBe(true);
    expect(worthRewriting('x'.repeat(600))).toBe(true);
    expect(keepsLinks('see http://a.b/c, ok', 'link: http://a.b/c')).toBe(true);
    expect(keepsLinks('see http://a.b/c', 'link dropped')).toBe(false);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-friendly-'));
    const good = path.join(dir, 'good');
    fs.writeFileSync(good, '#!/bin/sh\necho "Done. Everything passed at http://x.y/r"\n', { mode: 0o755 });
    const original = `Long story ${'blah '.repeat(150)} at http://x.y/r`;
    expect(await rewriteReply(original, { command: good, model: 'haiku' })).toBe('Done. Everything passed at http://x.y/r');
    const lossy = path.join(dir, 'lossy');
    fs.writeFileSync(lossy, '#!/bin/sh\necho "Done. Everything passed, no link here"\n', { mode: 0o755 });
    expect(await rewriteReply(original, { command: lossy, model: 'haiku' })).toBeUndefined();
    const failing = path.join(dir, 'failing');
    fs.writeFileSync(failing, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect(await rewriteReply(original, { command: failing, model: 'haiku' })).toBeUndefined();
    expect(await rewriteReply(original, { command: path.join(dir, 'missing'), model: 'haiku' })).toBeUndefined();
    const slow = path.join(dir, 'slow');
    fs.writeFileSync(slow, '#!/bin/sh\nsleep 5\necho late\n', { mode: 0o755 });
    expect(await rewriteReply(original, { command: slow, model: 'haiku', timeoutMs: 300 })).toBeUndefined();

    const run = limiter(1);
    const order: number[] = [];
    await Promise.all([1, 2, 3].map((n) => run(async () => { order.push(n); await new Promise((r) => setTimeout(r, 20)); order.push(-n); })));
    expect(order).toEqual([1, -1, 2, -2, 3, -3]);
  });
});
