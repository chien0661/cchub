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
