import { spawn, spawnSync, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashToken, loadConfig, safeRelPath, saveSessions, type Session } from '@cchub/core';
import { SessionManager } from './manager.js';
import { Fleet } from './nodes.js';
import { startHub } from './hub.js';
import { startLink } from './link.js';
import { createServer } from './server.js';
import { dupData, dupText, parseDupData } from './telegram.js';

// The real agent-bridge server of the library dev clone (override: CCHUB_BRIDGE_SERVER).
const SERVER = process.env.CCHUB_BRIDGE_SERVER ?? '/home/chiendv/Workspace/ai-template/cchub-library-dev/mcp-servers/agent-bridge-server/index.js';
const have = fs.existsSync(SERVER);

const tmp = (p: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const until = async (cond: () => boolean, ms = 4000) => { for (let i = 0; i < ms / 20 && !cond(); i++) await new Promise((r) => setTimeout(r, 20)); expect(cond()).toBe(true); };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
function fakeSession(id: string, patch: Partial<Session> = {}): Session {
  const now = new Date().toISOString();
  return { id, project: 'p', title: `title ${id}`, cwd: '/tmp', target: `=nope:s-${id}`, status: 'starting', createdAt: now, updatedAt: now, ...patch };
}
function manager(sessions: Session[], bridge: Record<string, number> = {}) {
  saveSessions(sessions);
  const m = new SessionManager({ ...loadConfig(), tmuxSocket: `cchub-test-${process.pid}` }, bridge);
  for (const s of sessions) m.get(s.id).status = s.status; // the constructor's reconcile marks window-less fakes exited
  return m;
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

beforeEach(() => { process.env.CCHUB_HOME = tmp('cchub-collab-'); });

describe('duplicate conversations (same machine)', () => {
  let conf: string, work: string, bin: string;
  const procs: ChildProcess[] = [];
  beforeEach(() => {
    conf = tmp('cchub-claude-');
    work = tmp('cchub-work-');
    process.env.CLAUDE_CONFIG_DIR = conf;
    fs.mkdirSync(path.join(conf, 'sessions'));
    bin = path.join(conf, 'claude'); // the cmdline must mention "claude"
    fs.writeFileSync(bin, 'setInterval(() => {}, 1000);');
  });
  afterEach(() => { for (const p of procs.splice(0)) p.kill('SIGKILL'); delete process.env.CLAUDE_CONFIG_DIR; });
  /** A fake "claude" that sleeps; env CCHUB_SESSION marks it as a CCHub session's own process. */
  function fakeClaude(sessionId: string, cchubId?: string): number {
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.CCHUB_SESSION;
    if (cchubId) env.CCHUB_SESSION = cchubId;
    const c = spawn(process.execPath, [bin], { stdio: 'ignore', env: env as NodeJS.ProcessEnv });
    procs.push(c);
    fs.writeFileSync(path.join(conf, 'sessions', `${c.pid}.json`), JSON.stringify({ pid: c.pid, sessionId, cwd: work, status: 'idle', kind: 'interactive', startedAt: Date.now() }));
    return c.pid!;
  }

  it('reports one conversation in two processes once, not the session\'s own process, and again after a reopen', async () => {
    const m = manager([fakeSession('aa11', { status: 'idle', claudeSessionId: 'conv-1', project: 'proj' })]);
    const own = fakeClaude('conv-1', 'aa11');
    const outside = fakeClaude('conv-1');
    fakeClaude('conv-other'); // another conversation: unrelated
    const events: any[] = [];
    m.on('duplicate', (e) => events.push(e));
    m.scanDuplicates();
    m.scanDuplicates();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: 'aa11', project: 'proj', pid: outside, cwd: work });
    expect(events.some((e) => e.pid === own)).toBe(false);
    // closed and opened again: a new pid is a new report
    process.kill(outside, 'SIGKILL');
    await until(() => !alive(outside));
    m.scanDuplicates();
    const again = fakeClaude('conv-1');
    m.scanDuplicates();
    expect(events.map((e) => e.pid)).toEqual([outside, again]);
    expect(dupText(again, '/dev/pts/3')).toBe('⚠ This conversation is also open outside CCHub (pid ' + again + ', /dev/pts/3). Two copies write the same history.');
    expect(parseDupData('linux:aa11:123')).toEqual({ machine: 'linux', id: 'aa11', pid: 123 });
    expect(parseDupData('my:host:aa11:123')).toEqual({ machine: 'my:host', id: 'aa11', pid: 123 });
    expect(parseDupData('nonsense')).toBeUndefined();
    expect(Buffer.byteLength(`dup:some-machine-name:aa11bb:4194304`)).toBeLessThan(64);
    // a long machine name still gives callback data within Telegram's 64 bytes, and it parses back
    const long = 'a-very-long-machine-name-of-a-windows-laptop-in-the-office';
    const data = dupData(long, 'aa11bb', 4194304);
    expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
    expect(parseDupData(data.slice(4))).toEqual({ machine: long, id: 'aa11bb', pid: 4194304 });
  });

  it('the exit scan runs from reconcile on its own period, not at construction', () => {
    const m = manager([fakeSession('aa11', { status: 'idle', claudeSessionId: 'conv-1' })]);
    fakeClaude('conv-1');
    const events: any[] = [];
    m.on('duplicate', (e) => events.push(e));
    m.reconcile(); // too soon after start: no scan
    expect(events).toHaveLength(0);
    m.dupEveryMs = 0;
    m.get('aa11').status = 'idle';
    m.reconcile(); // (reconcile marks the window-less fake exited right after the scan)
    expect(events).toHaveLength(1);
  });

  it('stopDuplicate kills only that pid: never the own process, nor an unrelated one', async () => {
    const m = manager([fakeSession('aa11', { status: 'idle', claudeSessionId: 'conv-1' }), fakeSession('bb22', { status: 'idle', claudeSessionId: 'conv-2' })]);
    const own = fakeClaude('conv-1', 'aa11');
    const outside = fakeClaude('conv-1');
    const unrelated = fakeClaude('conv-9');
    await expect(m.stopDuplicate(own, 'aa11')).rejects.toThrow(/not an outside copy/);
    await expect(m.stopDuplicate(unrelated)).rejects.toThrow(/not an outside copy/);
    await expect(m.stopDuplicate(outside, 'bb22')).rejects.toThrow(/not an outside copy/); // a duplicate of another session
    await expect(m.stopDuplicate(999999, 'aa11')).rejects.toThrow(/not an outside copy/);
    expect([own, outside, unrelated].map(alive)).toEqual([true, true, true]);
    expect(await m.stopDuplicate(outside, 'aa11')).toEqual({ pid: outside, id: 'aa11' });
    await until(() => !alive(outside));
    expect([own, unrelated].map(alive)).toEqual([true, true]);
  });

  it('adopt -l marks the duplicate, adopt refuses it before killing anything, and the HTTP routes work', async () => {
    const m = manager([fakeSession('aa11', { status: 'idle', claudeSessionId: 'conv-1' })]);
    fakeClaude('conv-1', 'aa11');
    const outside = fakeClaude('conv-1');
    const free = fakeClaude('conv-free');
    const ext = m.externals();
    expect(ext.find((e) => e.pid === outside)).toMatchObject({ duplicateOf: 'aa11' });
    expect(ext.find((e) => e.pid === free)?.duplicateOf).toBeUndefined();
    expect(ext).toHaveLength(2); // the session's own process is not external
    await expect(m.adopt(String(outside), { kill: true, force: true })).rejects.toThrow(/second copy of CCHub session aa11.*--stop-duplicate/);
    await expect(m.adopt(undefined, { cwd: work })).rejects.toThrow(/still running/); // the duplicate is not counted as a second session in the folder (no "N sessions" error)
    expect(alive(outside)).toBe(true);
    const cfg = loadConfig();
    const srv = createServer(cfg, m);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(srv.address() as any).port}`;
    const h = { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' };
    try {
      const list = await (await fetch(`${base}/api/external`, { headers: h })).json();
      expect(list.find((e: any) => e.pid === outside).duplicateOf).toBe('aa11');
      expect((await fetch(`${base}/api/duplicate/stop`, { method: 'POST', headers: h, body: JSON.stringify({ pid: free }) })).status).toBe(409);
      expect(alive(free)).toBe(true);
      const ok = await fetch(`${base}/api/duplicate/stop`, { method: 'POST', headers: h, body: JSON.stringify({ pid: outside }) });
      expect(ok.status).toBe(200);
      await until(() => !alive(outside));
      expect(alive(free)).toBe(true);
    } finally { srv.close(); }
  });
});

describe('same repo and branch without a worktree', () => {
  const git = (cwd: string, ...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
  it('warns (does not block), except with a worktree or outside git', () => {
    const repo = tmp('cchub-repo-');
    git(repo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'x');
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init');
    fs.mkdirSync(path.join(repo, 'sub'));
    const plain = tmp('cchub-plain-');
    const m = manager([]);
    const fake = path.join(plain, 'fake-claude');
    fs.writeFileSync(fake, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    (m.cfg as any).claudeCommand = fake;
    try {
      const a = m.create(undefined, { cwd: repo });
      expect(a.warning).toBeUndefined();
      const b = m.create(undefined, { cwd: path.join(repo, 'sub') }); // same toplevel, same branch
      expect(b.warning).toBe(`⚠ ${a.id} already works on ${path.basename(repo)}@main here; use a worktree (wt) so you don't edit the same files`);
      expect(m.get(b.id)).not.toHaveProperty('warning'); // not stored
      expect(JSON.parse(fs.readFileSync(path.join(process.env.CCHUB_HOME!, 'sessions.json'), 'utf8'))).not.toContain('warning');
      const wt = m.create(undefined, { cwd: repo, worktree: true });
      expect(wt.warning).toBeUndefined(); // asked for a worktree
      const d = m.create(undefined, { cwd: repo });
      expect(d.warning).toContain(a.id); // the worktree session is not counted, the plain ones are
      m.kill(a.id); m.kill(b.id); m.kill(d.id);
      const c = m.create(undefined, { cwd: repo });
      expect(c.warning).toBeUndefined(); // only the worktree session is left: it has its own checkout
      expect(m.create(undefined, { cwd: plain }).warning).toBeUndefined();
      expect(m.create(undefined, { cwd: plain }).warning).toBeUndefined(); // not a git repo: skipped
    } finally { spawnSync('tmux', ['-L', m.cfg.tmuxSocket, 'kill-server']); }
  });
});

describe('fleet relay between a hub and a node', () => {
  async function harness() {
    const rootA = tmp('cchub-rootA-'), rootB = tmp('cchub-rootB-');
    for (const r of [rootA, rootB]) { fs.mkdirSync(path.join(r, '.agent-bridge')); fs.writeFileSync(path.join(r, '.agent-bridge', 'messages.jsonl'), ''); }
    const hubMgr = manager([fakeSession('aa11', { cwd: rootA, status: 'idle' })], { batchMs: 30, pollMs: 20 });
    const nodeMgr = manager([fakeSession('bb22', { cwd: rootB, status: 'idle', createdAt: '2026-01-01T00:00:00Z' }), fakeSession('cc33', { cwd: rootB, status: 'idle', createdAt: '2026-01-02T00:00:00Z' })], { batchMs: 30, pollMs: 20 });
    // saveSessions wrote the node's list last; the hub manager already holds its own in memory
    const nudges: [string, string][] = [];
    (hubMgr.tmux as any).sendText = async (t: string, x: string) => { nudges.push([t.split(':s-')[1], x]); };
    (nodeMgr.tmux as any).sendText = async (t: string, x: string) => { nudges.push([t.split(':s-')[1], x]); };
    const fleet = new Fleet('linux');
    fleet.attachLocal(hubMgr);
    const token = 'tok';
    const srv = await startHub(() => ({ host: '127.0.0.1', port: 0, machines: { win: { tokenHash: hashToken(token), addedAt: '' } } }), fleet, () => {});
    const link = startLink({ url: `ws://127.0.0.1:${(srv.address() as any).port}`, token, machine: 'win', permissionTimeout: 5 }, nodeMgr, () => {});
    hubMgr.startBridge(); nodeMgr.startBridge();
    await until(() => fleet.node('win').online && fleet.all().some((s) => s.id === 'cc33'));
    const topics: string[] = [];
    fleet.on('peer-message', (machine, m) => { for (const id of new Set([m.fromId, ...m.toIds])) if (id) topics.push(`${machine}:${id}`); });
    const lines = (root: string) => fs.readFileSync(path.join(root, '.agent-bridge', 'messages.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const post = (root: string, id: string, from: string, to: string, extra: object = {}) =>
      fs.appendFileSync(path.join(root, '.agent-bridge', 'messages.jsonl'), JSON.stringify({ id, ts: new Date().toISOString(), from, to, type: 'info', body: `body ${id}`, ...extra }) + '\n');
    const close = () => { hubMgr.stopBridge(); nodeMgr.stopBridge(); link.close(); srv.close(); };
    return { rootA, rootB, hubMgr, nodeMgr, fleet, nudges, topics, lines, post, close, link };
  }

  it('delivers node -> hub and hub -> node (thread fields kept, origin set), and mirrors each topic once', async () => {
    const h = await harness();
    try {
      h.post(h.rootB, 'm1', 'claude-bb22', 'claude-aa11', { thread: 't1', reply_to: 'zz' });
      await until(() => h.lines(h.rootA).some((l) => l.id === 'm1') && h.nudges.some(([id]) => id === 'aa11'));
      expect(h.lines(h.rootA).find((l) => l.id === 'm1')).toMatchObject({ from: 'claude-bb22', to: 'claude-aa11', thread: 't1', reply_to: 'zz', origin: 'win', body: 'body m1' });
      expect(h.nudges).toEqual([['aa11', '[agent-bridge] 1 new message(s) from claude-bb22 — call read_inbox']]);
      await wait(200);
      expect([...h.topics].sort()).toEqual(['linux:aa11', 'win:bb22']); // sender topic (origin side) + recipient topic (hub), once each

      h.topics.length = 0; h.nudges.length = 0;
      h.post(h.rootA, 'm2', 'claude-aa11', 'claude-bb22');
      await until(() => h.lines(h.rootB).some((l) => l.id === 'm2') && h.nudges.some(([id]) => id === 'bb22'));
      expect(h.lines(h.rootB).find((l) => l.id === 'm2')).toMatchObject({ origin: 'linux' });
      await wait(200);
      expect(h.nudges.map(([id]) => id)).toEqual(['bb22']); // not cc33
      expect([...h.topics].sort()).toEqual(['linux:aa11', 'win:bb22']);
      // a message to an id nobody runs goes nowhere
      h.post(h.rootB, 'm3', 'claude-bb22', 'claude-zz99');
      await wait(300);
      expect(h.lines(h.rootA).some((l) => l.id === 'm3')).toBe(false);
    } finally { h.close(); }
  });

  it('holds a message while the hub link is down and sends it on reconnect', async () => {
    const h = await harness();
    try {
      h.fleet.disconnect('win');
      await until(() => !h.fleet.node('win').online);
      h.post(h.rootB, 'q1', 'claude-bb22', 'claude-aa11');
      await wait(300);
      expect(h.lines(h.rootA).some((l) => l.id === 'q1')).toBe(false);
      expect(h.lines(h.rootB).some((l) => /not delivered/.test(l.body ?? ''))).toBe(false); // no failure notice for a short drop
      await until(() => h.lines(h.rootA).some((l) => l.id === 'q1'));
    } finally { h.close(); }
  });

  it('asks a question again when the hub link drops while it is open', async () => {
    const h = await harness();
    try {
      let asks = 0;
      let answer: ((d: any) => void) | undefined;
      h.fleet.permissionHandler = (_s, tool) => { asks++; return new Promise((r) => { if (asks === 2) answer = r; }); };
      const s = { id: 'bb22', machine: 'win' } as any;
      const pending = h.nodeMgr.permissionHandler!(s, 'AskUserQuestion', { questions: [] });
      await until(() => asks === 1);
      h.fleet.disconnect('win'); // hub restart: the open request is lost on the hub side
      await until(() => asks === 2, 20_000); // asked again once the node is back
      answer!({ behavior: 'allow' });
      expect(await pending).toEqual({ behavior: 'allow' });
    } finally { h.close(); }
  }, 30_000);

  it('broadcasts to the other machine and to local peers, with no echo loop', async () => {
    const h = await harness();
    try {
      h.post(h.rootB, 'b1', 'claude-bb22', 'all');
      await until(() => h.lines(h.rootA).some((l) => l.id === 'b1') && h.nudges.length >= 2);
      await wait(300);
      expect(h.nudges.map(([id]) => id).sort()).toEqual(['aa11', 'cc33']); // hub session and the node's other session, not the sender
      h.post(h.rootA, 'b2', 'claude-aa11', '*');
      await until(() => h.lines(h.rootB).some((l) => l.id === 'b2'));
      await wait(500);
      for (const id of ['b1', 'b2']) { // each id once per mailbox: relayed lines are not forwarded back
        expect(h.lines(h.rootA).filter((l) => l.id === id)).toHaveLength(1);
        expect(h.lines(h.rootB).filter((l) => l.id === id)).toHaveLength(1);
      }
      expect(h.lines(h.rootA).find((l) => l.id === 'b1').origin).toBe('win');
      expect(h.lines(h.rootB).find((l) => l.id === 'b1').origin).toBeUndefined();
      await until(() => h.nudges.length >= 4);
      expect(h.nudges.map(([id]) => id).sort()).toEqual(['aa11', 'bb22', 'cc33', 'cc33']); // b1: aa11 + cc33; b2: bb22 + cc33
      // topic lines: sender + every recipient once per message
      expect(h.topics.filter((t) => t === 'linux:aa11')).toHaveLength(2); // b1 (as recipient) + b2 (as sender)
    } finally { h.close(); }
  });

  it('carries attachments node -> hub into the recipient inbox before the line, and refuses unsafe or missing ones', async () => {
    const h = await harness();
    try {
      // what agent-bridge 1.3 does on send: snapshot into the shared inbox, then append the line with attach
      const snap = path.join(h.rootB, '.agent-bridge', 'inbox', 'f1', 'docs', 'plan');
      fs.mkdirSync(snap, { recursive: true });
      fs.writeFileSync(path.join(snap, 'plan.md'), '# plan\nstep 1');
      fs.writeFileSync(path.join(snap, 'img.bin'), Buffer.from([0, 1, 2, 255]));
      h.post(h.rootB, 'f1', 'claude-bb22', 'claude-aa11', { attach: ['docs/plan'] });
      await until(() => h.lines(h.rootA).some((l) => l.id === 'f1') && h.nudges.some(([id]) => id === 'aa11'));
      const got = path.join(h.rootA, '.agent-bridge', 'inbox', 'f1', 'docs', 'plan');
      expect(fs.readFileSync(path.join(got, 'plan.md'), 'utf8')).toBe('# plan\nstep 1');
      expect([...fs.readFileSync(path.join(got, 'img.bin'))]).toEqual([0, 1, 2, 255]);
      const line = h.lines(h.rootA).find((l) => l.id === 'f1');
      expect(line).toMatchObject({ attach: ['docs/plan'], origin: 'win' });
      expect(line.payload).toBeUndefined(); // the bytes never land in the mailbox
      await wait(200);
      expect(h.topics.length).toBeGreaterThan(0);

      // a line whose snapshot is gone: the sender hears about it, nothing travels
      const events = (root: string) => { try { return fs.readFileSync(path.join(root, '.agent-bridge', 'events.jsonl'), 'utf8'); } catch { return ''; } };
      h.post(h.rootB, 'f2', 'claude-bb22', 'claude-aa11', { attach: ['nope'] });
      await until(() => /attachments not sent/.test(events(h.rootB)));
      expect(h.lines(h.rootA).some((l) => l.id === 'f2')).toBe(false);

      // forged payload paths are refused before anything is written
      const bad = { id: 'f3', ts: '', from: 'claude-aa11', to: 'claude-bb22', body: 'x', attach: ['a'], payload: [{ path: '../../evil', data: 'eA==' }] };
      expect(() => h.nodeMgr.relayIn('p', bad as any, 'linux')).toThrow(/bad attachment/);
      expect(fs.existsSync(path.join(h.rootB, '.agent-bridge', 'evil'))).toBe(false);
      const dots = { ...bad, id: '..', payload: [{ path: 'messages.jsonl', data: 'eA==' }] };
      expect(() => h.nodeMgr.relayIn('p', dots as any, 'linux')).toThrow(/bad message id/);
      expect(h.lines(h.rootB).length).toBeGreaterThan(0); // mailbox untouched
      for (const p of ['/etc/x', 'a/../../b', 'a\\b', '']) expect(safeRelPath(p)).toBe(false);
      expect(safeRelPath('docs/tasks/TASK-1/plan.md')).toBe(true);
    } finally { h.close(); }
  });

  it('writes each id once (also across a restart) and ignores forged or bad messages', async () => {
    const h = await harness();
    try {
      const msg = { id: 'd1', ts: '', from: 'claude-aa11', to: 'claude-bb22', body: 'hi' };
      expect(h.nodeMgr.relayIn('p', msg, 'linux')).toBe(1);
      expect(h.nodeMgr.relayIn('p', msg, 'linux')).toBe(0);
      expect(h.lines(h.rootB).filter((l) => l.id === 'd1')).toHaveLength(1);
      // "restart": a manager that never saw it learns the ids from the mailbox tail
      const again = manager([fakeSession('bb22', { cwd: h.rootB, status: 'idle' })]);
      expect(again.relayIn('p', msg, 'linux')).toBe(0);
      expect(() => h.nodeMgr.relayIn('p', { ...msg, id: '../x' }, 'linux')).toThrow(/bad relayed/);
      expect(() => h.nodeMgr.relayIn('p', { ...msg, id: 'd2', from: 'a b\nc' }, 'linux')).toThrow(/bad relayed/);
      expect(() => h.nodeMgr.relayIn('p', { ...msg, id: 'd3', body: 'x'.repeat(70_000) }, 'linux')).toThrow(/bad relayed/);
      expect(h.nodeMgr.relayIn('other-project', { ...msg, id: 'd4' }, 'linux')).toBe(0); // no session of that project here
      // a payload that claims an origin is never forwarded
      const before = h.lines(h.rootB).length;
      h.fleet.relay('linux', 'p', { ...msg, id: 'd5', origin: 'x' } as any);
      await wait(200);
      expect(h.lines(h.rootB)).toHaveLength(before);
    } finally { h.close(); }
  });

  it('empties remote-peers.json on both sides when the link drops, and reports relays that cannot go (down link, offline target, oversized)', async () => {
    const h = await harness();
    try {
      const peers = (root: string) => JSON.parse(fs.readFileSync(path.join(root, '.agent-bridge', 'remote-peers.json'), 'utf8')).peers;
      const events = (root: string) => { try { return fs.readFileSync(path.join(root, '.agent-bridge', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
      await until(() => fs.existsSync(path.join(h.rootB, '.agent-bridge', 'remote-peers.json')) && peers(h.rootB).length === 1 && fs.existsSync(path.join(h.rootA, '.agent-bridge', 'remote-peers.json')) && peers(h.rootA).length === 2, 6000);
      expect(JSON.parse(fs.readFileSync(path.join(h.rootB, '.agent-bridge', 'remote-peers.json'), 'utf8')).pushedAt).toMatch(/^\d{4}-/);

      // an oversized body is refused at the origin: nothing travels, the sender is told
      h.post(h.rootB, 'big1', 'claude-bb22', 'claude-aa11', { body: 'x'.repeat(70_000) });
      await until(() => events(h.rootB).some((e) => e.event === 'failed' && /too long/.test(e.reason)));
      expect(h.lines(h.rootA).some((l) => l.id === 'big1')).toBe(false);

      h.link.close();
      await until(() => peers(h.rootB).length === 0); // node side: the hub is unreachable
      await until(() => peers(h.rootA).length === 0); // hub side: the departed machine's sessions are gone
      h.nudges.length = 0;

      // node -> hub while the link is down: logged, a failed event, and a system reply that nudges the sender
      h.post(h.rootB, 'dn1', 'claude-bb22', 'claude-aa11');
      await until(() => events(h.rootB).some((e) => e.event === 'failed' && /link to the hub is down/.test(e.reason)));
      expect(events(h.rootB).find((e) => /link to the hub/.test(e.reason))).toMatchObject({ agent: 'cchub', phase: 'peer-chat', event: 'failed', task: '' });
      await until(() => h.lines(h.rootB).some((l) => l.from === 'cchub' && l.reply_to === 'dn1'));
      const reply = h.lines(h.rootB).find((l) => l.from === 'cchub' && l.reply_to === 'dn1');
      expect(reply).toMatchObject({ to: 'claude-bb22', type: 'error' });
      expect(reply.body).toContain('not delivered');
      await until(() => h.nudges.some(([id]) => id === 'bb22'));
      expect(h.lines(h.rootA).some((l) => l.id === 'dn1')).toBe(false);

      // hub -> a machine that is offline: the hub's own sender is told
      h.post(h.rootA, 'dn2', 'claude-aa11', 'claude-bb22');
      await until(() => events(h.rootA).some((e) => e.event === 'failed' && /offline/.test(e.reason)));
      await until(() => h.lines(h.rootA).some((l) => l.from === 'cchub' && l.to === 'claude-aa11' && /offline/.test(l.body)));
    } finally { h.close(); }
  });

  it('tells each machine about the sessions on the others (remote-peers.json)', async () => {
    const h = await harness();
    try {
      const read = (root: string) => JSON.parse(fs.readFileSync(path.join(root, '.agent-bridge', 'remote-peers.json'), 'utf8')).peers;
      await until(() => fs.existsSync(path.join(h.rootA, '.agent-bridge', 'remote-peers.json')) && fs.existsSync(path.join(h.rootB, '.agent-bridge', 'remote-peers.json')), 6000);
      expect(read(h.rootB)).toEqual([expect.objectContaining({ name: 'claude-aa11', machine: 'linux', title: 'title aa11', status: 'idle' })]);
      expect(read(h.rootA).map((p: any) => p.name).sort()).toEqual(['claude-bb22', 'claude-cc33']);
      expect(read(h.rootA)[0].machine).toBe('win');
    } finally { h.close(); }
  });
});

// ---- the real server ----
class Srv {
  private proc: ChildProcessWithoutNullStreams;
  private buf = '';
  private waiters = new Map<number, (m: any) => void>();
  private n = 0;
  constructor(tag: string, dir: string, root?: string) {
    this.proc = spawn(process.execPath, [SERVER], { cwd: root, env: { ...process.env, AGENT_NAME: 'claude', AGENT_TAG: tag, AGENT_BRIDGE_DIR: dir, ...(root ? { AGENT_BRIDGE_ROOT: root } : {}) } });
    this.proc.stdout.on('data', (d) => { this.buf += d; for (let i; (i = this.buf.indexOf('\n')) >= 0;) { const l = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); try { const m = JSON.parse(l); this.waiters.get(m.id)?.(m); } catch { /* noise */ } } });
  }
  rpc(method: string, params: any = {}): Promise<any> { const id = ++this.n; return new Promise((res) => { this.waiters.set(id, res); this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); }); }
  async call(name: string, args: any = {}) { return (await this.rpc('tools/call', { name, arguments: args })).result.content[0].text as string; }
  close() { this.proc.kill('SIGKILL'); }
}

describe.skipIf(!have)('agent-bridge remote peers (needs the library dev clone: set CCHUB_BRIDGE_SERVER)', () => {
  it('takes over its name from a stale peer file whose pid now belongs to another program (after a reboot)', async () => {
    const dir = path.join(tmp('cchub-ab-'), '.agent-bridge');
    fs.mkdirSync(path.join(dir, 'peers'), { recursive: true });
    // pid of this test process: alive, but last seen days ago
    fs.writeFileSync(path.join(dir, 'peers', 'claude-st41.json'), JSON.stringify({ name: 'claude-st41', pid: process.pid, last_seen: '2026-01-01T00:00:00.000Z' }));
    const s = new Srv('st41', dir);
    try {
      const init = await s.rpc('initialize', { protocolVersion: '2024-11-05' });
      expect(init.result).toBeTruthy();
      expect(await s.call('list_peers')).toMatch(/claude-st41 \(me\)/);
    } finally { s.close(); }
  });

  it('starts over stdio as 1.3.3, lists remote peers, and sends to them without a "no peer" warning', async () => {
    const dir = path.join(tmp('cchub-ab-'), '.agent-bridge');
    const s = new Srv('aa11', dir);
    try {
      const init = await s.rpc('initialize', { protocolVersion: '2024-11-05' });
      expect(init.result.serverInfo.version).toBe('1.3.3');
      // no remote-peers.json: as before
      expect(await s.call('list_peers')).not.toContain('remote');
      expect(await s.call('send_message', { to: 'claude-zz99', body: 'x', wake: false })).toContain('no peer named "claude-zz99"');
      fs.writeFileSync(path.join(dir, 'remote-peers.json'), JSON.stringify({ peers: [{ name: 'claude-zz99', machine: 'win', title: 'fix login', status: 'working', updatedAt: new Date().toISOString() }] }));
      const list = await s.call('list_peers');
      expect(list).toMatch(/claude-aa11 \(me\)/);
      expect(list).toMatch(/claude-zz99 +\(remote: win\) +working "fix login"/);
      const sent = await s.call('send_message', { to: 'claude-zz99', body: 'hello across machines', wake: false });
      expect(sent).toMatch(/^sent [0-9a-f]+ to claude-zz99/);
      expect(sent).not.toContain('no peer named');
      // a list the daemon stopped confirming (link lost, daemon gone) is ignored: the peer is unknown again
      const peer = { name: 'claude-zz99', machine: 'win', title: 'fix login', status: 'working', updatedAt: new Date().toISOString() };
      fs.writeFileSync(path.join(dir, 'remote-peers.json'), JSON.stringify({ pushedAt: new Date(Date.now() - 3 * 60_000).toISOString(), peers: [peer] }));
      expect(await s.call('list_peers')).not.toContain('remote');
      expect(await s.call('send_message', { to: 'claude-zz99', body: 'x', wake: false })).toContain('no peer named "claude-zz99"');
      fs.writeFileSync(path.join(dir, 'remote-peers.json'), JSON.stringify({ pushedAt: new Date().toISOString(), peers: [peer] }));
      expect(await s.call('list_peers')).toContain('(remote: win)');
      fs.writeFileSync(path.join(dir, 'remote-peers.json'), '{ broken'); // a damaged file never breaks the tools
      expect(await s.call('list_peers')).toContain('claude-aa11 (me)');
    } finally { s.close(); }
  });
});

describe.skipIf(!have)('agent-bridge 1.3 attachments', () => {
  it('snapshots files and folders of the checkout into the inbox, skips .git/node_modules, refuses outside paths and empty sends', async () => {
    const root = tmp('cchub-att-');
    const dir = path.join(root, '.agent-bridge');
    fs.mkdirSync(path.join(root, 'docs', 'TASK-9', 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'TASK-9', 'plan.md'), 'plan');
    fs.writeFileSync(path.join(root, 'docs', 'TASK-9', 'node_modules', 'x.js'), 'x');
    fs.writeFileSync(path.join(root, 'notes.txt'), 'n');
    fs.mkdirSync(path.join(root, 'empty'));
    const srv = new Srv('aa11', dir, root);
    try {
      await srv.rpc('initialize', { protocolVersion: '2024-11-05' });
      const sent = await srv.call('send_message', { to: 'claude-bb22', body: 'here is the plan', wake: false, attach: ['docs/TASK-9', path.join(root, 'notes.txt')] });
      expect(sent).toMatch(/with 2 file\(s\)/);
      const id = /^sent ([0-9a-f]+)/.exec(sent)![1];
      const inbox = path.join(dir, 'inbox', id);
      expect(fs.readFileSync(path.join(inbox, 'docs', 'TASK-9', 'plan.md'), 'utf8')).toBe('plan');
      expect(fs.existsSync(path.join(inbox, 'docs', 'TASK-9', 'node_modules'))).toBe(false);
      const line = fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((l) => l.id === id);
      expect(line.attach).toEqual(['docs/TASK-9', 'notes.txt']);
      const outside = await srv.rpc('tools/call', { name: 'send_message', arguments: { to: 'claude-bb22', body: 'x', wake: false, attach: ['/etc/hostname'] } });
      expect(JSON.stringify(outside)).toMatch(/outside the checkout/);
      const empty = await srv.rpc('tools/call', { name: 'send_message', arguments: { to: 'claude-bb22', body: 'x', wake: false, attach: [path.join(root, 'empty')] } });
      expect(JSON.stringify(empty)).toMatch(/nothing to send/);
    } finally { srv.close(); }
  });
});
