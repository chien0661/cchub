import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { guardScriptFile, loadConfig, releaseClaims, saveSessions, writeBridgeSettings, type Session } from '@cchub/core';

// The real agent-bridge server of the library dev clone (override: CCHUB_BRIDGE_SERVER).
const SERVER = process.env.CCHUB_BRIDGE_SERVER ?? '/home/chiendv/Workspace/ai-template/cchub-library-dev/mcp-servers/agent-bridge-server/index.js';
const CLAIMS = path.join(path.dirname(SERVER), 'claims.mjs');
const have = fs.existsSync(SERVER) && fs.existsSync(CLAIMS);

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const fakeSession = (id: string, patch: Partial<Session> = {}): Session => {
  const now = new Date().toISOString();
  return { id, project: 'p', title: 't', cwd: '/tmp', target: `=nope:s-${id}`, status: 'idle', createdAt: now, updatedAt: now, ...patch };
};

beforeEach(() => { process.env.CCHUB_HOME = tmp('cchub-c-'); });

/** A real agent-bridge server over stdio JSON-RPC. */
class Peer {
  private proc: ChildProcessWithoutNullStreams;
  private buf = '';
  private waiters = new Map<number, (m: any) => void>();
  private n = 0;
  constructor(tag: string, readonly dir: string, cwd: string, root?: string) {
    this.proc = spawn(process.execPath, [SERVER], { cwd, env: { ...process.env, AGENT_NAME: 'claude', AGENT_TAG: tag, AGENT_BRIDGE_DIR: dir, ...(root ? { AGENT_BRIDGE_ROOT: root } : {}) } });
    this.proc.stdout.on('data', (d) => {
      this.buf += d;
      for (let i; (i = this.buf.indexOf('\n')) >= 0;) { const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); try { const m = JSON.parse(line); this.waiters.get(m.id)?.(m); } catch { /* noise */ } }
    });
  }
  rpc(method: string, params: any = {}): Promise<any> {
    const id = ++this.n;
    return new Promise((res) => { this.waiters.set(id, res); this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  }
  async init() { await this.rpc('initialize', { protocolVersion: '2024-11-05' }); }
  async call(name: string, args: any) { const r = await this.rpc('tools/call', { name, arguments: args }); return { text: r.result.content[0].text as string, error: !!r.result.isError }; }
  close() { this.proc.kill('SIGKILL'); }
}

/** The generated PreToolUse hook script, run as the identity `tag`. */
function runGuard(tag: string | undefined, dir: string, root: string | undefined, input: unknown) {
  process.env.CCHUB_BRIDGE_CLAIMS = CLAIMS;
  writeBridgeSettings(loadConfig());
  const r = spawnSync(process.execPath, [guardScriptFile()], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    env: { PATH: process.env.PATH, ...(tag ? { AGENT_TAG: tag } : {}), AGENT_BRIDGE_DIR: dir, ...(root ? { AGENT_BRIDGE_ROOT: root } : {}) }, encoding: 'utf8',
  });
  return { out: r.stdout, code: r.status };
}
const pre = (file: string, key: 'file_path' | 'notebook_path' = 'file_path') => ({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { [key]: file } });

describe.skipIf(!have)('claims module (needs the agent-bridge 1.1 dev clone: set CCHUB_BRIDGE_SERVER)', () => {
  it('keeps resource: keys opaque and apart from files', async () => {
    const m = await import(CLAIMS);
    expect(m.normPath('resource:port:5180', '/x', '/x')).toBe('resource:port:5180');
    expect(m.normPath('resource:db:', '/x')).toBe('resource:db');
    expect(m.overlap('resource:port', 'resource:port:5180')).toBe(true);
    expect(m.overlap('resource:port:5180', 'resource:port')).toBe(true);
    expect(m.overlap('resource:port:5180', 'resource:port:5181')).toBe(false);
    expect(m.overlap('resource:port', 'resource:portal')).toBe(false);
    expect(m.overlap('resource:db', 'resource:db')).toBe(true);
    expect(m.overlap('resource:db', '.')).toBe(false);
    expect(m.overlap('.', 'resource:db')).toBe(false);
    expect(m.overlap('resource:db', 'src/resource:db')).toBe(false);
    expect(m.overlap('.', 'src/a.ts')).toBe(true);
  });
  it('normalizes against AGENT_BRIDGE_ROOT, and against the cwd when unset (as before)', async () => {
    const m = await import(CLAIMS);
    expect(m.normPath('src/a.ts', '/main/api', '/main')).toBe('api/src/a.ts');
    expect(m.normPath('/main/web/b.ts', '/main/api', '/main')).toBe('web/b.ts');
    expect(m.normPath('../other-repo/x.ts', '/main/api')).toBe('../other-repo/x.ts');
    expect(m.normPath('/main/api/', '/main/api')).toBe('.');
    expect(m.normPath('/main/resource:db', '/main')).toBe('./resource:db'); // a file, not the resource
  });
});

describe.skipIf(!have)('edit-warning hook against the real agent-bridge server (needs the agent-bridge 1.1 dev clone: set CCHUB_BRIDGE_SERVER)', () => {
  async function owner(tag = 'aa11', cwdSub = '') {
    const root = fs.realpathSync(tmp('cchub-root-'));
    fs.mkdirSync(path.join(root, 'src', 'sub'), { recursive: true });
    const dir = path.join(root, '.agent-bridge');
    const p = new Peer(tag, dir, path.join(root, cwdSub), root);
    await p.init();
    return { root, dir, p };
  }
  /** First attempt: denied with the reason (Claude learns before the edit). Never "allow". */
  const expectWarn = (out: string, file: string, owner: string, task: string) => {
    const j = JSON.parse(out);
    expect(Object.keys(j)).toEqual(['hookSpecificOutput']);
    expect(j.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(j.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(j.hookSpecificOutput.permissionDecisionReason).toMatch(new RegExp(`^⚠ ${file.replace(/[.]/g, '\\.')} is claimed by ${owner} \\(${task}\\) until \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z\\. Not edited yet\\.`));
  };
  /** A retry of the same file within 10 minutes passes, with a reminder only. */
  const expectRetryPasses = (out: string) => {
    const j = JSON.parse(out);
    expect(Object.keys(j.hookSpecificOutput).sort()).toEqual(['additionalContext', 'hookEventName']);
    expect(j.hookSpecificOutput.additionalContext).toContain('edited anyway');
  };

  it('warns another session about an absolute path claimed through the real server', async () => {
    const { root, dir, p } = await owner();
    try {
      expect((await p.call('claim_files', { paths: ['src/a.ts'], task: 'TASK-9' })).error).toBe(false);
      const r = runGuard('bb22', dir, root, pre(path.join(root, 'src', 'a.ts')));
      expect(r.code).toBe(0);
      expectWarn(r.out, 'src/a.ts', 'claude-aa11', 'TASK-9');
      expectRetryPasses(runGuard('bb22', dir, root, pre(path.join(root, 'src', 'a.ts'))).out);
      // a file inside a claimed directory, and a notebook
      await p.call('claim_files', { paths: ['src/sub'], task: 'TASK-9' });
      expectWarn(runGuard('bb22', dir, root, pre(path.join(root, 'src', 'sub', 'deep', 'n.ipynb'), 'notebook_path')).out, 'src/sub/deep/n.ipynb', 'claude-aa11', 'TASK-9');
      // my own claim and an unrelated file stay silent
      expect(runGuard('aa11', dir, root, pre(path.join(root, 'src', 'a.ts'))).out).toBe('');
      expect(runGuard('bb22', dir, root, pre(path.join(root, 'src', 'other.ts'))).out).toBe('');
    } finally { p.close(); }
  });

  it('a claim made from a worktree root still conflicts with the same file in the main checkout', async () => {
    const { root, dir } = await owner('zz99'); // owner() only to get a main root and dir
    const wt = fs.realpathSync(tmp('cchub-wt-'));
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
    const inWt = new Peer('aa11', dir, path.join(wt, 'src'), wt); // session in the worktree, cwd below its root
    await inWt.init();
    try {
      await inWt.call('claim_files', { paths: ['a.ts'], task: 'wt' }); // relative to cwd = src/
      // the main-root session edits <main>/src/a.ts: its key is src/a.ts too
      expectWarn(runGuard('bb22', dir, root, pre(path.join(root, 'src', 'a.ts'))).out, 'src/a.ts', 'claude-aa11', 'wt');
    } finally { inWt.close(); }
  });

  it('a resource: claim never warns on a file edit, and conflicts only with resources', async () => {
    const { root, dir, p } = await owner();
    const q = new Peer('bb22', dir, root, root);
    await q.init();
    try {
      expect((await p.call('claim_files', { paths: ['resource:db', 'resource:port:5180'], task: 'T' })).error).toBe(false);
      for (const f of ['src/a.ts', 'db', 'resource:db', 'src/resource:db']) expect(runGuard('bb22', dir, root, pre(path.join(root, f))).out).toBe('');
      expect((await q.call('claim_files', { paths: ['resource:port'] })).text).toMatch(/refused.*claude-aa11/s);
      expect((await q.call('claim_files', { paths: ['resource:port:5181', 'src/a.ts'] })).error).toBe(false);
      expect((await p.call('claim_files', { paths: ['.'], task: 'all' })).error).toBe(true); // `.` collides with q's src/a.ts, but not through resources
    } finally { p.close(); q.close(); }
  });

  it('ignores expired claims, dead owners and claims of this very session', async () => {
    const { root, dir, p } = await owner();
    try {
      await p.call('claim_files', { paths: ['src/a.ts'], task: 'T' });
      const file = path.join(dir, 'locks.json');
      const claims = JSON.parse(fs.readFileSync(file, 'utf8')).claims;
      const target = pre(path.join(root, 'src', 'a.ts'));
      // expired
      fs.writeFileSync(file, JSON.stringify({ claims: claims.map((c: any) => ({ ...c, expires: new Date(Date.now() - 1000).toISOString() })) }));
      expect(runGuard('bb22', dir, root, target).out).toBe('');
      // owner process dead
      fs.writeFileSync(file, JSON.stringify({ claims }));
      expect(runGuard('bb22', dir, root, target).out).not.toBe('');
      p.close();
      await new Promise((r) => setTimeout(r, 300));
      fs.writeFileSync(path.join(dir, 'peers', 'claude-aa11.json'), JSON.stringify({ name: 'claude-aa11', pid: 2 ** 22 + 12345 }));
      expect(runGuard('bb22', dir, root, target).out).toBe('');
    } finally { p.close(); }
  });

  it('stays silent on bad input, missing env or a missing module', async () => {
    const { root, dir, p } = await owner();
    try {
      await p.call('claim_files', { paths: ['src/a.ts'] });
      expect(runGuard('bb22', dir, root, 'not json')).toEqual({ out: '', code: 0 });
      expect(runGuard('bb22', dir, root, { tool_input: {} })).toEqual({ out: '', code: 0 });
      expect(runGuard(undefined, dir, root, pre(path.join(root, 'src', 'a.ts')))).toEqual({ out: '', code: 0 });
      process.env.CCHUB_BRIDGE_CLAIMS = '/nonexistent/claims.mjs';
      writeBridgeSettings(loadConfig());
      const r = spawnSync(process.execPath, [guardScriptFile()], { input: JSON.stringify(pre(path.join(root, 'src', 'a.ts'))), env: { PATH: process.env.PATH, AGENT_TAG: 'bb22', AGENT_BRIDGE_DIR: dir }, encoding: 'utf8' });
      expect([r.stdout, r.status]).toEqual(['', 0]);
    } finally { p.close(); }
  });
});

describe('edit-warning hook registration (no server needed)', () => {
  it('registers PreToolUse for the editing tools only, with no permission decision in the script', async () => {
    process.env.CCHUB_BRIDGE_CLAIMS = '/any/claims.mjs'; // static check: the module need not exist
    const file = writeBridgeSettings(loadConfig());
    const h = JSON.parse(fs.readFileSync(file, 'utf8')).hooks.PreToolUse;
    expect(h).toHaveLength(1);
    expect(h[0].matcher).toBe('Edit|Write|MultiEdit|NotebookEdit');
    expect(h[0].hooks[0].args).toEqual([guardScriptFile()]);
    const script = fs.readFileSync(guardScriptFile(), 'utf8');
    expect(script).not.toMatch(/permissionDecision:\s*'(allow|ask)'/); // deny once at most, never auto-allow
    expect(script).not.toMatch(/exit\(2\)|exitCode\s*=\s*2/);
  });
});

describe('releasing claims of a dead session', () => {
  const claim = (owner: string, p: string) => ({ path: p, owner, task: '', ts: '', expires: new Date(Date.now() + 3600_000).toISOString() });
  function project() {
    const root = tmp('cchub-rel-');
    fs.mkdirSync(path.join(root, '.agent-bridge'));
    const locks = path.join(root, '.agent-bridge', 'locks.json');
    fs.writeFileSync(locks, JSON.stringify({ claims: [claim('claude-aa11', 'a.ts'), claim('claude-bb22', 'b.ts'), claim('claude-aa11', 'resource:db')] }));
    return { root, locks, read: () => JSON.parse(fs.readFileSync(locks, 'utf8')).claims.map((c: any) => `${c.owner}:${c.path}`) };
  }

  it('releaseClaims removes only the owner\'s claims, under the lock file, and waits for a held lock', () => {
    const { root, locks, read } = project();
    expect(releaseClaims(root, 'claude-aa11')).toBe(2);
    expect(read()).toEqual(['claude-bb22:b.ts']);
    expect(fs.existsSync(locks + '.lock')).toBe(false);
    expect(releaseClaims(root, 'claude-aa11')).toBe(0);
    expect(releaseClaims(tmp('cchub-none-'), 'x')).toBe(0); // no locks.json
    fs.writeFileSync(locks + '.lock', '1'); // a stale lock (older than 5 s) is taken over
    fs.utimesSync(locks + '.lock', new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));
    expect(releaseClaims(root, 'claude-bb22')).toBe(1);
  });

  it('SessionEnd and a lost session release the claims; others keep theirs', async () => {
    const { SessionManager } = await import('./manager.js');
    const { root, read } = project();
    const cfg = { ...loadConfig(), tmuxSocket: `cchub-test-${process.pid}` };
    saveSessions([fakeSession('aa11', { cwd: root }), fakeSession('bb22', { cwd: root })]);
    const m = new SessionManager(cfg); // no tmux windows: reconcile finds both lost ...
    expect(read()).toEqual([]); // ... and releases their claims
    // SessionEnd path: claims written again while the session is alive again
    const { root: r2, locks, read: read2 } = project();
    const s = m.get('aa11');
    Object.assign(s, { cwd: r2, status: 'idle' });
    await m.hook('SessionEnd', 'aa11', {});
    expect(read2()).toEqual(['claude-bb22:b.ts']);
    expect(fs.existsSync(locks)).toBe(true);
  });
});

describe('claims on the board', () => {
  const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
  const until = async (cond: () => boolean, ms = 3000) => { for (let i = 0; i < ms / 10 && !cond(); i++) await new Promise((r) => setTimeout(r, 10)); expect(cond()).toBe(true); };

  it('reports claims and releases as one line per owner, and lists them on /board', async () => {
    const { BridgeWatcher, MirrorCoalescer } = await import('./bridge.js');
    const { boardText } = await import('./telegram.js');
    const root = tmp('cchub-board-');
    const dir = path.join(root, '.agent-bridge');
    fs.mkdirSync(path.join(dir, 'peers'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'messages.jsonl'), '');
    for (const n of ['claude-aa11', 'claude-bb22']) fs.writeFileSync(path.join(dir, 'peers', `${n}.json`), JSON.stringify({ name: n, pid: process.pid }));
    const list = [fakeSession('aa11', { cwd: root, title: 'api work' }), fakeSession('bb22', { cwd: root, title: 'web' })];
    const w = new BridgeWatcher({ list: () => list, send: async () => {}, log: () => {} }, { pollMs: 20 });
    const events: any[] = [];
    w.on('claim-event', (e) => events.push(e));
    const write = (claims: any[]) => fs.writeFileSync(path.join(dir, 'locks.json'), JSON.stringify({ claims }));
    const c = (owner: string, p: string, task = '') => ({ path: p, owner, task, ts: '', expires: iso(3600_000) });
    write([c('claude-bb22', 'old.ts')]); // before start: no event
    w.start();
    try {
      write([c('claude-bb22', 'old.ts'), c('claude-aa11', 'src/a.ts', 'TASK-1'), c('claude-aa11', 'resource:db', 'TASK-1'), c('claude-aa11', 'resource:port:5180', 'TASK-1')]);
      await until(() => events.length === 1);
      expect(events[0].ids.sort()).toEqual(['aa11', 'bb22']);
      expect(events[0].line).toBe('🔒 api work claimed src/a.ts, resource:db, resource:port:5180'); // one line for three claims
      const b = w.board('p');
      expect(b.claims.map((x) => [x.path, x.ownerId, x.ownerTitle, x.task])).toContainEqual(['src/a.ts', 'aa11', 'api work', 'TASK-1']);
      expect(b.peers.map((x) => x.name).sort()).toEqual(['claude-aa11', 'claude-bb22']);
      const text = boardText(b, 'aa11');
      expect(text).toContain('claude-aa11 (this one)');
      expect(text).toMatch(/🔒 api work \(claude-aa11\) · TASK-1 · until \d\d:\d\d\n {3}src\/a\.ts\n {3}resource:db/);
      expect(w.board('other').claims).toEqual([]);

      write([c('claude-bb22', 'old.ts')]);
      await until(() => events.length === 2);
      expect(events[1].line).toBe('🔓 api work released src/a.ts, resource:db, resource:port:5180');

      // an owner that dies is reported as lost, without any file change
      fs.writeFileSync(path.join(dir, 'peers', 'claude-bb22.json'), JSON.stringify({ name: 'claude-bb22', pid: 2 ** 22 + 999 }));
      await until(() => events.length === 3);
      expect(events[2].line).toBe('⌛ web lost (expired or owner gone) old.ts');
    } finally { w.stop(); }

    // posted through the coalescer: events of one topic within the gap are one post
    let t = 0;
    const mc = new MirrorCoalescer(30_000, 1000, () => t);
    expect(mc.add('m:aa11', events[0].line)).toBe(events[0].line);
    expect(mc.add('m:aa11', events[1].line)).toBeUndefined();
    expect(mc.add('m:aa11', events[2].line)).toBeUndefined();
    t = 31_000;
    expect(mc.due()).toEqual([['m:aa11', `${events[1].line}\n${events[2].line}`]]);
  });

  it('has the /board command and menu button, and the /api/board route', async () => {
    const { BOT_COMMANDS, HELP } = await import('./telegram.js');
    expect(BOT_COMMANDS.map((x) => x.command)).toContain('board');
    expect(HELP).toContain('/board');
    const { createServer } = await import('./server.js');
    const { SessionManager } = await import('./manager.js');
    saveSessions([]);
    const mgr = new SessionManager({ ...loadConfig(), tmuxSocket: `cchub-test-${process.pid}` });
    expect(mgr.board()).toEqual({ peers: [], claims: [] });
    expect(typeof createServer).toBe('function');
  });
});

describe('board output', () => {
  it('stays within Telegram limits with 60+ claims, grouped by owner, with a "more" line', async () => {
    const { boardText, chunk } = await import('./telegram.js');
    const claims = Array.from({ length: 70 }, (_, i) => ({ path: `packages/some/deep/dir/${'x'.repeat(100)}${i}.ts`, owner: i % 2 ? 'claude-aa11' : 'claude-bb22', ownerTitle: i % 2 ? 'api' : 'web', task: 'T'.repeat(200), expires: new Date(Date.now() + 3600_000).toISOString(), project: 'p' }));
    const text = boardText({ peers: [], claims }, undefined);
    expect(text).toContain('…and 20 more (cchub board for all)');
    expect(text.match(/🔒/g)).toHaveLength(2); // one header per owner
    for (const part of chunk(text, 3800)) expect(part.length).toBeLessThanOrEqual(4096);
    expect(boardText({ peers: [], claims: claims.slice(0, 3) }, undefined)).not.toContain('more');
  });

  it('cleans agent-written text in board() and peers()', async () => {
    const { BridgeWatcher } = await import('./bridge.js');
    const root = tmp('cchub-clean-');
    const dir = path.join(root, '.agent-bridge');
    fs.mkdirSync(path.join(dir, 'peers'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'messages.jsonl'), '');
    fs.writeFileSync(path.join(dir, 'peers', 'claude-aa11.json'), JSON.stringify({ name: 'claude-aa11', pid: process.pid, label: 'x\u001b]0;pwn\u0007y' }));
    fs.writeFileSync(path.join(dir, 'locks.json'), JSON.stringify({ claims: [{ path: 'src/\u001b]0;X\u0007a.ts', owner: 'claude-aa11', task: 'a\u001b[2Jb', expires: new Date(Date.now() + 60_000).toISOString() }] }));
    const w = new BridgeWatcher({ list: () => [fakeSession('aa11', { cwd: root })], send: async () => {}, log: () => {} });
    const b = w.board();
    // eslint-disable-next-line no-control-regex
    expect(JSON.stringify(b)).not.toMatch(/\\u00[01][0-9a-f]|\\u007f/);
    expect(b.claims[0].task).toBe('a [2Jb');
  });

  it('reports an expired claim or a dead owner as lost, not released', async () => {
    const { BridgeWatcher } = await import('./bridge.js');
    const root = tmp('cchub-lapse-');
    const dir = path.join(root, '.agent-bridge');
    fs.mkdirSync(path.join(dir, 'peers'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'messages.jsonl'), '');
    fs.writeFileSync(path.join(dir, 'peers', 'claude-aa11.json'), JSON.stringify({ name: 'claude-aa11', pid: process.pid }));
    const locks = path.join(dir, 'locks.json');
    const c = (p: string, ms: number) => ({ path: p, owner: 'claude-aa11', task: '', expires: new Date(Date.now() + ms).toISOString() });
    fs.writeFileSync(locks, JSON.stringify({ claims: [c('a.ts', 400), c('b.ts', 3600_000)] }));
    const w = new BridgeWatcher({ list: () => [fakeSession('aa11', { cwd: root, title: 'api' })], send: async () => {}, log: () => {} }, { pollMs: 20 });
    const events: any[] = [];
    w.on('claim-event', (e) => events.push(e));
    w.start();
    try {
      for (let i = 0; i < 300 && !events.length; i++) await new Promise((r) => setTimeout(r, 10));
      expect(events[0].line).toBe('⌛ api lost (expired or owner gone) a.ts');
      fs.writeFileSync(locks, JSON.stringify({ claims: [] })); // a real release
      for (let i = 0; i < 300 && events.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
      expect(events[1].line).toBe('🔓 api released b.ts');
    } finally { w.stop(); }
  });
});

