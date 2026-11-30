import { describe, expect, it } from 'vitest';
import type { Session } from '@cchub/core';
import { reloadBlocker, reloadSession } from './reload.js';

const sess = (patch: Partial<Session> = {}): Session => ({ id: 'ab12', project: 'p', title: 't', cwd: '/tmp', target: 'x', status: 'idle', claudeSessionId: 'conv', createdAt: '', updatedAt: '', ...patch });

function fake(s: Session, exitsAfterMs = 30) {
  const log: string[] = [];
  return {
    log,
    ops: {
      get: () => s,
      send: async (_id: string, t: string) => { log.push(`send ${t}`); if (t === '/exit') setTimeout(() => { s.status = 'exited'; }, exitsAfterMs); },
      resume: async () => { log.push('resume'); s.status = 'starting'; },
    },
  };
}

describe('reload', () => {
  it('exits an idle session, waits for it, then resumes the same conversation', async () => {
    const s = sess();
    const f = fake(s);
    await reloadSession(f.ops, 'ab12', { pollMs: 5 });
    expect(f.log).toEqual(['send /exit', 'resume']);
    expect(s.status).toBe('starting');
  });

  it('just resumes an exited session', async () => {
    const f = fake(sess({ status: 'exited' }));
    await reloadSession(f.ops, 'ab12', { pollMs: 5 });
    expect(f.log).toEqual(['resume']);
  });

  it('refuses busy, waiting, starting and conversation-less sessions without touching them', async () => {
    for (const p of [{ status: 'working' }, { status: 'waiting', waitingFor: 'Bash: ls' }, { status: 'starting' }, { claudeSessionId: undefined }] as Partial<Session>[]) {
      const f = fake(sess(p));
      await expect(reloadSession(f.ops, 'ab12', { pollMs: 5 })).rejects.toThrow();
      expect(f.log).toEqual([]);
    }
    expect(reloadBlocker(sess({ status: 'waiting', waitingFor: 'Bash: ls' }))).toMatch(/Bash: ls/);
    expect(reloadBlocker(sess())).toBeUndefined();
  });

  it('gives up (no resume) when Claude does not exit in time', async () => {
    const f = fake(sess(), 10_000);
    await expect(reloadSession(f.ops, 'ab12', { timeoutMs: 50, pollMs: 5 })).rejects.toThrow(/did not exit/);
    expect(f.log).toEqual(['send /exit']);
  });
});

describe('permission mode', async () => {
  const { normalizeMode, permissionModeOf } = await import('@cchub/core');
  it('understands short names and command lines', () => {
    expect(normalizeMode('bypass')).toBe('bypassPermissions');
    expect(normalizeMode('BypassPermissions')).toBe('bypassPermissions');
    expect(normalizeMode('acceptedits')).toBe('acceptEdits');
    expect(normalizeMode('auto')).toBe('auto');
    expect(normalizeMode('root')).toBeUndefined();
    expect(permissionModeOf(['--model', 'opus', '--permission-mode', 'plan'])).toBe('plan');
    expect(permissionModeOf(['--permission-mode=auto'])).toBe('auto');
    expect(permissionModeOf(['--dangerously-skip-permissions'])).toBe('bypassPermissions');
    expect(permissionModeOf([])).toBeUndefined();
  });
});
