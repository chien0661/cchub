import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, paths as hubPaths0, saveSessions, type Session } from '@cchub/core';
const hubPaths = () => hubPaths0;
import { SessionManager, describeTool, autoAllowed as hubAutoAllowed } from './manager.js';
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

  it('queues prompts sent while Claude starts and types them once it is ready, never into the trust dialog', async () => {
    const m = manager([fakeSession('st1')]);
    const s = m.get('st1');
    s.status = 'starting';
    const typed: string[] = [];
    (m as any).tmux.sendText = async (_t: string, text: string) => { typed.push(text); };
    expect((await m.send('st1', 'first')).queued).toBe(true);
    await m.send('st1', 'second');
    expect(typed).toEqual([]);
    await m.hook('Notification', 'st1', { notification_type: 'permission_prompt', message: 'Do you trust the files in this folder?' });
    expect(typed).toEqual([]); // a dialog: still held
    await m.hook('SessionStart', 'st1', { session_id: 'c-1', transcript_path: '/x.jsonl', source: 'startup' });
    await new Promise((r) => setTimeout(r, 20));
    expect(typed).toEqual(['first', 'second']);
    expect(m.get('st1').lastPrompt).toBe('second');
  });

  it('keeps sessions as they are when the terminal multiplexer does not answer', () => {
    const m = manager([]);
    m['sessions'].set('hg1', { id: 'hg1', project: 'p', title: 't', cwd: '/tmp', target: 'p:hg1', status: 'working', createdAt: '', updatedAt: '' });
    (m as any).tmux.run = () => ({ code: 124, stdout: '', stderr: 'psmux did not answer in 8s' }); // psmux hung
    m.reconcile();
    expect(m.get('hg1').status).toBe('working');
    expect(m.get('hg1').lostAt).toBeUndefined();
  });

  it('marks a session whose window vanished without SessionEnd as lost', () => {
    const m = manager([]);
    m['sessions'].set('bb2', { id: 'bb2', project: 'p', title: 't', cwd: '/tmp', target: 'p:bb2', status: 'working', createdAt: '', updatedAt: '' });
    m.reconcile(); // no tmux window (killed, e.g. by systemd-oomd)
    expect(m.get('bb2').status).toBe('exited');
    expect(m.get('bb2').lostAt).toBeTruthy();
  });

  it('accepts Claude\'s bypass warning only for sessions set to bypass mode, once per 10 s', () => {
    const m = manager([]);
    const screen = 'WARNING: Claude Code running in Bypass Permissions mode\n  ❯ No, exit\n    Yes, I accept\n  Enter to confirm · Esc to cancel';
    const keys: [string, string[]][] = [];
    (m as any).tmux.windows = () => new Map([['p:by1', { dead: false }], ['p:no1', { dead: false }]]);
    (m as any).tmux.capture = () => screen;
    (m as any).tmux.sendKeys = (t: string, ...k: string[]) => { keys.push([t, k]); };
    m['sessions'].set('by1', { id: 'by1', project: 'p', title: 't', cwd: '/tmp', target: '=p:by1', status: 'starting', permissionMode: 'bypassPermissions', createdAt: '', updatedAt: '' });
    m['sessions'].set('no1', { id: 'no1', project: 'p', title: 't', cwd: '/tmp', target: '=p:no1', status: 'starting', createdAt: '', updatedAt: '' });
    m.reconcile();
    m.reconcile(); // still on screen right after: not pressed twice
    expect(keys).toEqual([['=p:by1', ['Down', 'Enter']]]);
  });

  it('reports any other startup dialog to the user once, and clears it when gone', () => {
    const m = manager([]);
    let screen = '╭────╮\n│ New MCP server found in .mcp.json: foo │\n│ ❯ 1. Use this server │\n│   2. Continue without │\n╰────╯\n Enter to confirm · Esc to cancel';
    const seen: any[] = [];
    m.on('notification', (_s: any, n: any) => seen.push(n));
    (m as any).tmux.windows = () => new Map([['p:d1', { dead: false }]]);
    (m as any).tmux.capture = () => screen;
    (m as any).tmux.sendKeys = () => { throw new Error('must not answer by itself'); };
    m['sessions'].set('d1', { id: 'd1', project: 'p', title: 't', cwd: '/tmp', target: '=p:d1', status: 'starting', createdAt: '', updatedAt: '' });
    m.reconcile();
    m.reconcile();
    expect(seen).toHaveLength(1);
    expect(seen[0].type).toBe('startup_dialog');
    expect(seen[0].message).toContain('❯ 1. Use this server');
    expect(seen[0].message).not.toContain('│');
    expect(m.get('d1')).toMatchObject({ status: 'starting', waitingFor: 'New MCP server found in .mcp.json: foo' });
    screen = 'loading…';
    m.reconcile();
    expect(m.get('d1').waitingFor).toBeUndefined();
  });

  it('reports a dialog that pops up while idle after two checks, once', () => {
    const m = manager([]);
    const seen: any[] = [];
    m.on('notification', (_s: any, n: any) => seen.push(n));
    const screen = '  Teach auto mode about your environment?\n  ❯ Also scan shell history     off\n    Continue\n  ↑/↓ to navigate · Space to toggle · Esc to cancel';
    (m as any).tmux.windows = () => new Map([['p:i1', { dead: false }]]);
    (m as any).tmux.capture = () => screen;
    m['sessions'].set('i1', { id: 'i1', project: 'p', title: 't', cwd: '/tmp', target: '=p:i1', status: 'idle', createdAt: '', updatedAt: '' });
    m.reconcile();
    expect(seen).toHaveLength(0);
    m.reconcile(); m.reconcile();
    expect(seen).toEqual([{ type: 'screen_dialog', message: expect.stringContaining('Teach auto mode') }]);
    expect(m.get('i1')).toMatchObject({ status: 'idle', waitingFor: 'Teach auto mode about your environment?' });
  });

  it('reports a deny-rule block once, with its reason and source', () => {
    const m = manager([]);
    const seen: any[] = [];
    m.on('notification', (_s: any, n: any) => seen.push(n));
    const screen = [
      '● Bash(curl -fsSLO https://dl.min.io/minio)',
      '  ⎿  Not run · permission denied · rule from shared project settings',
      '     │ Reason: Permission to use Bash with command curl -fsSLO https://dl.min.io/minio',
      '     │ has been denied.',
      '',
      '● Lệnh bị chặn.',
    ].join('\n');
    (m as any).tmux.windows = () => new Map([['p:w1', { dead: false }]]);
    (m as any).tmux.capture = () => screen;
    m['sessions'].set('w1', { id: 'w1', project: 'p', title: 't', cwd: '/tmp', target: '=p:w1', status: 'working', createdAt: '', updatedAt: '' });
    m.reconcile(); m.reconcile();
    expect(seen).toEqual([{ type: 'blocked', message: 'Permission to use Bash with command curl -fsSLO https://dl.min.io/minio has been denied.\n(rule from shared project settings)' }]);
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

  it('allows every permission request of a bypass session without asking, but still asks questions', async () => {
    const m = manager([fakeSession('by1')]);
    m.get('by1').permissionMode = 'bypassPermissions';
    let asked = 0;
    m.permissionHandler = async () => { asked++; return undefined; };
    const allow = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
    expect(await m.hook('PermissionRequest', 'by1', { tool_name: 'Write', tool_input: { file_path: '/p/.git/config' } })).toEqual(allow);
    // the mode in the hook wins: switched to default with shift+tab -> asks again
    expect(await m.hook('PermissionRequest', 'by1', { tool_name: 'Bash', tool_input: { command: 'ls' }, permission_mode: 'default' })).toEqual({});
    expect(await m.hook('PermissionRequest', 'by1', { tool_name: 'AskUserQuestion', tool_input: { questions: [] } })).toEqual({});
    expect(asked).toBe(2);
    expect(hubAutoAllowed('bypassPermissions', 'Edit')).toBe(true);
    expect(hubAutoAllowed('acceptEdits', 'Edit')).toBe(false);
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
    expect(t).toBe('❓ (1/2) [Mode] Pick one?\n\n1. A — first\n2. B\n\nTap an option, or type its number or your own answer.');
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

      // Claude stops waiting on the node (hook call gone): the hub's request is aborted too
      let aborted = 0;
      fleet.permissionHandler = (_s, _t, _i, signal) => new Promise((resolve) => {
        signal?.addEventListener('abort', () => { aborted++; resolve(undefined); }, { once: true });
      });
      const ac = new AbortController();
      const gone = remoteMgr.hook('PermissionRequest', 'ee5', { tool_name: 'Bash', tool_input: { command: 'rm x' } }, ac.signal);
      await new Promise((r) => setTimeout(r, 100));
      ac.abort();
      await until(() => aborted === 1);
      await gone;
      // a request still open when the link drops is aborted on the hub as well
      void remoteMgr.hook('PermissionRequest', 'ee5', { tool_name: 'Bash', tool_input: { command: 'rm y' } });
      await new Promise((r) => setTimeout(r, 100));
      (fleet.node('win') as any).peer?.ws?.terminate?.();
      link.close();
      await until(() => aborted === 2);
      const link2 = startLink({ url, token, machine: 'win', permissionTimeout: 5 }, remoteMgr, () => {});
      await until(() => fleet.node('win').online);
      link2.close();
      await until(() => !fleet.node('win').online);
      fleet.permissionHandler = async (s, tool) => (s.machine === 'win' && tool === 'Bash' ? { behavior: 'allow' } : undefined);
      const link3 = startLink({ url, token, machine: 'win', permissionTimeout: 5 }, remoteMgr, () => {});
      await until(() => fleet.node('win').online);

      // hub -> node calls (projects comes from the node's own registry)
      expect(await fleet.node('win').projects()).toEqual([]);
      await expect(fleet.node('win').send('zzz', 'hi')).rejects.toThrow(/no session/);

      link3.close();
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

describe('agent-bridge between sessions', () => {
  const until = async (cond: () => boolean, ms = 2000) => { for (let i = 0; i < ms / 10 && !cond(); i++) await new Promise((r) => setTimeout(r, 10)); expect(cond()).toBe(true); };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** Two or three fake sessions of one project sharing one mailbox in a temp dir. */
  async function setup(opts: Record<string, number> = {}, sessions = ['aa11', 'bb22', 'cc33']) {
    const { BridgeWatcher } = await import('./bridge.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-bridge-'));
    fs.mkdirSync(path.join(root, '.agent-bridge'));
    const file = path.join(root, '.agent-bridge', 'messages.jsonl');
    fs.writeFileSync(file, JSON.stringify({ id: 'old', ts: '', from: 'opencode', to: 'all', body: 'before start' }) + '\n');
    const list = sessions.map((id, i) => fakeSession(id, { cwd: root, status: 'idle', createdAt: `2026-01-0${i + 1}T00:00:00Z` }));
    const sent: [string, string][] = [];
    const dialogs = new Set<string>();
    const w = new BridgeWatcher({ list: () => list, send: async (s, t) => { sent.push([s.id, t]); }, dialogOpen: (s) => dialogs.has(s.id), log: () => {} }, { batchMs: 30, pollMs: 20, ...opts });
    const events: any[] = [];
    w.on('peer-message', (m) => events.push(m));
    const post = (from: string, to: string, body: string) =>
      fs.appendFileSync(file, JSON.stringify({ id: Math.random().toString(16).slice(2, 10), ts: new Date().toISOString(), from, to, type: 'info', body }) + '\n');
    w.start();
    return { w, list, sent, events, post, file, root, dialogs };
  }

  it('routes direct, broadcast (not back to the sender) and plain "claude" to the oldest session, tailing from the end', async () => {
    const { w, sent, events, post } = await setup();
    try {
      post('claude-aa11', 'claude-bb22', 'take the api');
      await until(() => sent.length === 1);
      expect(sent[0]).toEqual(['bb22', '[agent-bridge] 1 new message(s) from claude-aa11 — call read_inbox']);
      post('claude-bb22', 'all', 'who has the db?');
      await until(() => sent.length === 3);
      expect(sent.slice(1).map(([id]) => id).sort()).toEqual(['aa11', 'cc33']); // not bb22
      post('opencode', 'claude', 'status?');
      await until(() => sent.length === 4);
      expect(sent[3][0]).toBe('aa11'); // oldest
      expect(sent[3][1]).toContain('status?'); // plain "claude" is not in a claude-<id> inbox: the text travels along
      expect(sent.some(([, t]) => t.includes('before start'))).toBe(false); // mail from before startup is not replayed
      expect(events[0]).toMatchObject({ from: 'claude-aa11', to: 'claude-bb22', project: 'p', fromId: 'aa11', toIds: ['bb22'] });
      expect(events[1]).toMatchObject({ to: 'all', fromId: 'bb22', toIds: ['aa11', 'cc33'] });
      expect(events[2]).toMatchObject({ from: 'opencode', fromId: undefined, toIds: ['aa11'] });
    } finally { w.stop(); }
  });

  it('holds a nudge while a dialog is open and delivers it afterwards', async () => {
    const { w, list, sent, post } = await setup();
    try {
      list[1].status = 'waiting';
      post('claude-aa11', 'claude-bb22', 'hello');
      await wait(200);
      expect(sent).toEqual([]);
      list[1].status = 'working'; // busy is fine: Claude Code queues typed input
      w.sync();
      await until(() => sent.length === 1);
      expect(sent[0][0]).toBe('bb22');
    } finally { w.stop(); }
  });

  it('skips the nudge when the recipient already read the mail (wait_for_message)', async () => {
    const { w, sent, post, file, root } = await setup({ batchMs: 150 });
    try {
      post('claude-aa11', 'claude-bb22', 'answer');
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
      fs.writeFileSync(path.join(root, '.agent-bridge', 'cursor-claude-bb22.json'), JSON.stringify({ offset: lines }));
      await wait(400);
      expect(sent).toEqual([]);
      post('claude-aa11', 'claude-bb22', 'unread one');
      await until(() => sent.length === 1);
      expect(sent[0][0]).toBe('bb22');
    } finally { w.stop(); }
  });

  it('holds a nudge while a dialog is on screen even if the status says idle', async () => {
    const { w, sent, post, dialogs } = await setup();
    try {
      dialogs.add('bb22'); // e.g. the auto-mode setup screen: no notification, status stays idle
      post('claude-aa11', 'claude-bb22', 'hello');
      await wait(200);
      expect(sent).toEqual([]);
      dialogs.delete('bb22');
      await until(() => sent.length === 1); // the poll retries held nudges
      expect(sent[0][0]).toBe('bb22');
    } finally { w.stop(); }
  });

  it('batches messages for one recipient into a single nudge', async () => {
    const { w, sent, post } = await setup({ batchMs: 150 });
    try {
      post('claude-aa11', 'claude-cc33', 'one');
      post('claude-bb22', 'claude-cc33', 'two');
      post('claude-aa11', 'claude-cc33', 'three');
      await until(() => sent.length >= 1);
      await wait(300);
      expect(sent).toEqual([['cc33', '[agent-bridge] 3 new message(s) from claude-aa11, claude-bb22 — call read_inbox']]);
    } finally { w.stop(); }
  });

  it('limits nudges per sender->recipient pair and honours mute', async () => {
    const { w, sent, events, post } = await setup({ rateMax: 2, batchMs: 10 });
    try {
      for (let i = 0; i < 4; i++) { post('claude-aa11', 'claude-bb22', `m${i}`); await wait(80); }
      expect(sent.filter(([id]) => id === 'bb22')).toHaveLength(2);
      expect(events).toHaveLength(4); // the mirror still shows everything
      post('claude-cc33', 'claude-bb22', 'other pair');
      await until(() => sent.length === 3);

      expect(w.mute('cc33', 5).until).toBeTruthy();
      post('claude-aa11', 'claude-cc33', 'muted');
      await wait(150);
      expect(sent).toHaveLength(3);
      w.mute('cc33', 0);
      post('claude-bb22', 'claude-cc33', 'unmuted');
      await until(() => sent.length === 4);
      expect(sent[3][0]).toBe('cc33');
    } finally { w.stop(); }
  });

  it('stops watching when no sessions remain, and lists peers with their label', async () => {
    const { w, list, root } = await setup();
    fs.mkdirSync(path.join(root, '.agent-bridge', 'peers'));
    fs.writeFileSync(path.join(root, '.agent-bridge', 'peers', 'claude-aa11.json'), JSON.stringify({ name: 'claude-aa11', pid: process.pid, label: 'api work' }));
    fs.writeFileSync(path.join(root, '.agent-bridge', 'peers', 'opencode.json'), JSON.stringify({ name: 'opencode', pid: process.pid }));
    try {
      const peers = w.peers('p');
      expect(peers.find((x) => x.id === 'aa11')).toMatchObject({ name: 'claude-aa11', label: 'api work', alive: true });
      expect(peers.find((x) => x.id === 'bb22')).toMatchObject({ alive: false });
      expect(peers.find((x) => x.name === 'opencode')).toMatchObject({ alive: true });
      expect(w['poller']).toBeDefined();
      for (const s of list) s.status = 'exited';
      w.sync();
      expect(w['poller']).toBeUndefined();
      expect(w['roots'].size).toBe(0);
    } finally { w.stop(); }
  });

  it('never types control characters: a pasted \\e[201~ must not end the bracketed paste', async () => {
    const { w, sent, events, post } = await setup();
    try {
      post('opencode', 'claude', 'done\u001b[201~\u0003\u0003\u001b[Z\u001b[Z\u009b\u007fx\ny');
      post('evil\u001b[Z', 'claude-bb22', 'hi');
      post('claude-cc33', 'claude-bb22', 'ok\u0003');
      await until(() => sent.length >= 2);
      await wait(150);
      for (const [, text] of sent) expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(sent[0][1]).toContain('done [201~ [Z [Z x y');
      expect(sent[1][1]).toContain('unknown-peer');
      for (const e of events) expect(`${e.from}${e.to}${e.body}`).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    } finally { w.stop(); }
  });

  it('pauses a pair after the hard cap (both directions), tells the topics once, and /unmute resumes', async () => {
    const { w, sent, events, post } = await setup({ pairMax: 3, rateMax: 100, batchMs: 10 });
    try {
      for (let i = 0; i < 6; i++) { post(i % 2 ? 'claude-bb22' : 'claude-aa11', i % 2 ? 'claude-aa11' : 'claude-bb22', `m${i}`); await wait(60); }
      expect(sent).toHaveLength(3); // A->B, B->A, A->B, then paused
      const notices = events.filter((e) => e.notice);
      expect(notices).toHaveLength(1);
      expect(notices[0].notice).toMatch(/^⚠ Paused messages between claude-\w+ and claude-\w+ \(loop guard\) — \/unmute (aa11|bb22)$/);
      expect(notices[0].toIds.concat(notices[0].fromId ?? '')).toEqual(expect.arrayContaining(['aa11', 'bb22']));
      post('claude-cc33', 'claude-bb22', 'other pair is fine');
      await until(() => sent.length === 4);
      w.mute('aa11', 0);
      post('claude-aa11', 'claude-bb22', 'again');
      await until(() => sent.length === 5);
    } finally { w.stop(); }
  });

  it('never routes plain "claude" back to its sender', async () => {
    const { w, sent, post } = await setup({}, ['aa11', 'bb22']);
    try {
      post('claude-aa11', 'claude', 'the other claude, please');
      await until(() => sent.length === 1);
      expect(sent[0][0]).toBe('bb22'); // not aa11, although it is the oldest
    } finally { w.stop(); }
    const solo = await setup({}, ['aa11']);
    try {
      solo.post('claude-aa11', 'claude', 'anyone?');
      await wait(200);
      expect(solo.sent).toEqual([]); // dropped, not typed back
    } finally { solo.w.stop(); }
  });

  it('coalesces mirror lines to one post per topic per gap, truncated', async () => {
    const { MirrorCoalescer } = await import('./bridge.js');
    let t = 1_000_000;
    const c = new MirrorCoalescer(30_000, 50, () => t);
    expect(c.add('m:a', 'one')).toBe('one'); // first line goes out at once
    expect(c.add('m:a', 'two')).toBeUndefined();
    expect(c.add('m:a', 'x'.repeat(100))).toBeUndefined();
    expect(c.add('m:b', 'other topic')).toBe('other topic'); // topics are independent
    t += 29_000;
    expect(c.due()).toEqual([]);
    t += 2_000;
    const due = c.due();
    expect(due).toHaveLength(1);
    expect(due[0][0]).toBe('m:a');
    expect(due[0][1].startsWith('two\nxxx')).toBe(true);
    expect(due[0][1].length).toBe(50);
    expect(c.due()).toEqual([]);
  });

  it('formats the Telegram mirror line and the /peers list', async () => {
    const { peerLine } = await import('./bridge.js');
    const { peersText } = await import('./telegram.js');
    expect(peerLine({ from: 'claude-ab12', to: 'claude-cd34', body: 'take the\n  api   routes' })).toBe('↔️ claude-ab12 → claude-cd34: take the api routes');
    expect(peerLine({ from: 'a', to: 'all', body: 'x'.repeat(500) }).length).toBeLessThan(340);
    expect(peersText([{ name: 'claude-aa11', id: 'aa11', project: 'p', title: 'T', status: 'working', label: 'api', alive: true, muted: true }, { name: 'opencode', project: 'p', alive: true }], 'aa11'))
      .toBe('🔵 claude-aa11 (this one) · T — api 🔇\n🔌 opencode');
  });

  it('relays peer messages from a node to the hub fleet', async () => {
    const { Fleet } = await import('./nodes.js');
    const { startHub } = await import('./hub.js');
    const { startLink } = await import('./link.js');
    const { hashToken } = await import('@cchub/core');
    const fleet = new Fleet('linux');
    const srv = await startHub(() => ({ host: '127.0.0.1', port: 0, machines: { win: { tokenHash: hashToken('t'), addedAt: '' } } }), fleet, () => {});
    const mgr = manager([fakeSession('ee5', { status: 'idle' })]);
    const link = startLink({ url: `ws://127.0.0.1:${(srv.address() as any).port}`, token: 't', machine: 'win', permissionTimeout: 5 }, mgr, () => {});
    try {
      await until(() => fleet.node('win').online);
      const got: any[] = [];
      fleet.on('peer-message', (machine, m) => got.push([machine, m.from, m.toIds]));
      mgr.emit('peer-message', { from: 'claude-ee5', to: 'all', body: 'hi', project: 'p', fromId: 'ee5', toIds: ['ff6'] });
      await until(() => got.length === 1);
      expect(got[0]).toEqual(['win', 'claude-ee5', ['ff6']]);
    } finally { link.close(); srv.close(); }
  });
});

describe('.agent-bridge git exclude', () => {
  it('adds one exclude line to the common git dir (worktrees too) and leaves .gitignore alone', async () => {
    const { ensureBridgeIgnored } = await import('@cchub/core');
    const { execFileSync } = await import('node:child_process');
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-ex-'));
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'pipe' });
    git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'init');
    const wt = path.join(repo, '..', path.basename(repo) + '-wt');
    git('worktree', 'add', '-q', '-b', 'x', wt);
    ensureBridgeIgnored(repo); ensureBridgeIgnored(repo); ensureBridgeIgnored(wt);
    const exclude = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split('\n').filter((l) => l === '.agent-bridge/')).toHaveLength(1);
    fs.mkdirSync(path.join(repo, '.agent-bridge')); fs.writeFileSync(path.join(repo, '.agent-bridge', 'messages.jsonl'), '');
    expect(git('status', '--porcelain').toString()).toBe('');
    expect(fs.existsSync(path.join(repo, '.gitignore'))).toBe(false);
    ensureBridgeIgnored(fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-nogit-'))); // not a repo: no-op, no throw
  });
});

describe('launchSession with agent-bridge', () => {
  /** Captures what would be started in tmux. */
  function fakeTmux() {
    const calls: { session: string; window: string; cwd: string; env: Record<string, string>; command: string[] }[] = [];
    return { calls, tmux: { newWindow: (session: string, window: string, cwd: string, env: Record<string, string>, command: string[]) => { calls.push({ session, window, cwd, env, command }); } } as any };
  }
  const flag = (cmd: string[], name: string) => cmd[cmd.indexOf(name) + 1];

  it('adds the MCP config, identity env and prompt; worktree sessions share the main repo mailbox', async () => {
    const { launchSession, upsertProject, bridgeMcpFile, bridgeServerFile } = await import('@cchub/core');
    const { execFileSync } = await import('node:child_process');
    fs.mkdirSync(path.dirname(bridgeServerFile()), { recursive: true });
    fs.writeFileSync(bridgeServerFile(), '// fake server');
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-repo-'));
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]);
    git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'init');
    upsertProject({ name: 'bridged', path: repo, plugins: [], addedAt: '' });
    const cfg = { ...loadConfig(), claudeCommand: 'claude' };

    const plain = fakeTmux();
    const s1 = launchSession(cfg, plain.tmux, 'bridged', { title: 'api work' });
    const c1 = plain.calls[0];
    expect(c1.command).toContain(`--mcp-config=${bridgeMcpFile()}`);
    expect(JSON.parse(fs.readFileSync(bridgeMcpFile(), 'utf8')).mcpServers['agent-bridge']).toEqual({ command: process.execPath, args: [bridgeServerFile()] });
    expect(c1.env).toMatchObject({ AGENT_NAME: 'claude', AGENT_TAG: s1.id, AGENT_BRIDGE_DIR: path.join(repo, '.agent-bridge'), AGENT_BRIDGE_ROOT: repo, CCHUB_SESSION: s1.id });
    expect(JSON.parse(fs.readFileSync(path.join(process.env.CCHUB_HOME!, 'bridge-settings.json'), 'utf8')).permissions.allow).toContain('mcp__agent-bridge__*');

    // not logged into Telegram: the prompt still carries the peer-session part, not the Telegram one
    const prompt = flag(c1.command, '--append-system-prompt');
    expect(prompt).toContain('Working with other sessions');
    expect(prompt).toContain('"api work"');
    expect(prompt).toMatch(/claim_files[\s\S]*resource:db[\s\S]*release_files/);
    expect(JSON.parse(fs.readFileSync(path.join(process.env.CCHUB_HOME!, 'bridge-settings.json'), 'utf8')).hooks.PreToolUse[0].matcher).toBe('Edit|Write|MultiEdit|NotebookEdit');
    expect(prompt).not.toContain('send-to-telegram');

    const wt = fakeTmux();
    const s2 = launchSession(cfg, wt.tmux, 'bridged', { worktree: true });
    expect(s2.cwd).not.toBe(repo);
    expect(wt.calls[0].cwd).toBe(s2.cwd);
    expect(wt.calls[0].env.AGENT_BRIDGE_DIR).toBe(path.join(repo, '.agent-bridge')); // main repo, not the worktree
    expect(wt.calls[0].env.AGENT_TAG).toBe(s2.id);
    expect(wt.calls[0].env.AGENT_BRIDGE_ROOT).toBe(s2.cwd); // claims are relative to the worktree
  });

  it('skips the bridge when the library has no agent-bridge server', async () => {
    const { launchSession, upsertProject, bridgeMcpFile } = await import('@cchub/core');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-nobridge-'));
    upsertProject({ name: 'nobridge', path: dir, plugins: [], addedAt: '' });
    const t = fakeTmux();
    launchSession({ ...loadConfig(), claudeCommand: 'claude' }, t.tmux, 'nobridge');
    expect(t.calls[0].command.some((a) => a.startsWith('--mcp-config'))).toBe(false);
    expect(t.calls[0].env.AGENT_NAME).toBeUndefined();
    expect(fs.existsSync(bridgeMcpFile())).toBe(false);
  });
});

describe('dialogs in the terminal', () => {
  it('recognises an open dialog so Telegram text is not typed into it', async () => {
    const { dialogOnScreen } = await import('./telegram.js');
    expect(dialogOnScreen('Q?\n❯ 1. Bỏ (Recommended)\n  2. Giữ\nEnter to select · Tab/Arrow keys to navigate · Esc to cancel')).toBe(true);
    expect(dialogOnScreen('Do you want to proceed?\n❯ 1. Yes\n  2. No')).toBe(true);
    expect(dialogOnScreen('● Done.\n────\n❯ \n────\n  ⏵⏵ auto mode on')).toBe(false);
  });

  it('gives questions a longer wait than Allow/Deny, never shorter', async () => {
    const { questionTimeout } = await import('@cchub/core');
    expect(questionTimeout({ telegram: { permissionTimeout: 300 } })).toBe(86_400); // a day by default
    expect(questionTimeout({ telegram: { permissionTimeout: 300, questionTimeout: 600 } })).toBe(600);
    expect(questionTimeout({ telegram: { permissionTimeout: 900, questionTimeout: 60 } })).toBe(900);
  });

  it('reads the old default permission timeout (300 s) as the new default, a day', () => {
    loadConfig(); // writes the file when missing
    const before = fs.readFileSync(hubPaths().config, 'utf8');
    try {
      const c = JSON.parse(before);
      fs.writeFileSync(hubPaths().config, JSON.stringify({ ...c, telegram: { ...c.telegram, permissionTimeout: 300 } }));
      expect(loadConfig().telegram.permissionTimeout).toBe(86_400);
      fs.writeFileSync(hubPaths().config, JSON.stringify({ ...c, telegram: { ...c.telegram, permissionTimeout: 120 } }));
      expect(loadConfig().telegram.permissionTimeout).toBe(120);
    } finally { fs.writeFileSync(hubPaths().config, before); }
  });
});

describe('screen and process parsing', () => {
  it('finds deny blocks without a Reason line from the command above', async () => {
    const { parseDenials } = await import('./manager.js');
    expect(parseDenials('  ⎿  $ wget x\n  ⎿  Not run · permission denied · rule from user settings')).toEqual([{ source: 'user settings', reason: 'Blocked: wget x' }]);
    expect(parseDenials('nothing here')).toEqual([]);
  });

  it('parses ps output', async () => {
    const { parsePs } = await import('./manager.js');
    expect(parsePs('  12   1 claude --mcp-config=/x/bridge-mcp.json\n  40  12 node /lib/agent-bridge-server/index.js\n')).toEqual([
      { pid: 12, ppid: 1, args: 'claude --mcp-config=/x/bridge-mcp.json' },
      { pid: 40, ppid: 12, args: 'node /lib/agent-bridge-server/index.js' },
    ]);
  });
});


describe('model per session', () => {
  it('parses and validates --model', async () => {
    const { modelOf, normalizeModel } = await import('@cchub/core');
    expect(modelOf(['--permission-mode', 'plan', '--model', 'opus'])).toBe('opus');
    expect(modelOf(['--model=claude-sonnet-5-6'])).toBe('claude-sonnet-5-6');
    expect(modelOf([])).toBeUndefined();
    expect(normalizeModel('opus')).toBe('opus');
    expect(normalizeModel('claude-opus-5-6[1m]')).toBe('claude-opus-5-6[1m]');
    expect(normalizeModel('opus; rm -rf /')).toBeUndefined();
    expect(normalizeModel('--settings')).toBeUndefined();
  });

  it('resume keeps the model, switches it, and "default" drops it', async () => {
    const { launchSession, upsertProject } = await import('@cchub/core');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-model-'));
    upsertProject({ name: 'mdl', path: dir, plugins: [], addedAt: '' });
    const calls: string[][] = [];
    const tmux = { newWindow: (_s: string, _w: string, _c: string, _e: any, command: string[]) => { calls.push(command); } } as any;
    const s = launchSession({ ...loadConfig(), claudeCommand: 'claude' }, tmux, 'mdl', { claudeArgs: ['--model', 'haiku'] });
    expect(s.model).toBe('haiku');
    const m = manager([{ ...s, status: 'exited', claudeSessionId: 'conv1' }]);
    (m.tmux as any).newWindow = tmux.newWindow;
    (m.tmux as any).killWindow = () => {};
    const model = (cmd: string[]) => (cmd.includes('--model') ? cmd[cmd.indexOf('--model') + 1] : undefined);
    expect(m.resume(s.id).model).toBe('haiku');
    expect(model(calls.at(-1)!)).toBe('haiku');
    m.get(s.id).status = 'exited';
    expect(m.resume(s.id, undefined, 'opus').model).toBe('opus');
    expect(model(calls.at(-1)!)).toBe('opus');
    m.get(s.id).status = 'exited';
    expect(m.resume(s.id, 'plan').model).toBe('opus'); // mode switch keeps the model
    m.get(s.id).status = 'exited';
    expect(m.resume(s.id, undefined, 'default').model).toBeUndefined();
    expect(model(calls.at(-1)!)).toBeUndefined();
  });
});
