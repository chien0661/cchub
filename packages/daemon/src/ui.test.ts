import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, saveConfig } from '@cchub/core';
import { Fleet, RemoteNode } from './nodes.js';
import { CODE_TTL, UiAuth, uiHandler } from './ui.js';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-ui-'));
  process.env.CCHUB_HOME = home;
  const cfg = loadConfig();
  cfg.machine = 'hubm';
  cfg.hub = { host: '127.0.0.1', port: 47999, machines: {} };
  saveConfig(cfg);
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('UiAuth', () => {
  it('codes are single use and expire; sessions survive a new instance (daemon restart)', () => {
    let now = 1_000_000;
    const a = new UiAuth(undefined, () => now);
    const code = a.newCode();
    const tok = a.exchange(code)!;
    expect(tok).toBeTruthy();
    expect(a.exchange(code)).toBeUndefined();
    expect(new UiAuth(undefined, () => now).check(tok)).toBe(true);
    expect(a.check('nope')).toBe(false);
    const old = a.newCode();
    now += CODE_TTL + 1;
    expect(a.exchange(old)).toBeUndefined();
    a.logout(tok);
    expect(a.check(tok)).toBe(false);
    expect(fs.readFileSync(path.join(home, 'ui-sessions.json'), 'utf8')).not.toContain(tok);
  });
});

function fakePeer() {
  const ws = Object.assign(new EventEmitter(), { terminated: false, terminate() { this.terminated = true; } });
  return { ws, closed: false, call: async () => ({}) } as any;
}

async function serve(fleet: Fleet, auth: UiAuth) {
  const server = http.createServer(uiHandler({ fleet, log: () => {}, resources: async () => [], upgrade: async () => [] }, 'ui.test:1', auth));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  const req = (method: string, p: string, o: { cookie?: string; body?: unknown; host?: string; csrf?: boolean; origin?: string } = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const r = http.request({ port, method, path: p, headers: {
        host: o.host ?? 'ui.test:1', ...(o.cookie ? { cookie: o.cookie } : {}), ...(o.csrf !== false ? { 'x-cchub-ui': '1' } : {}),
        ...(o.origin ? { origin: o.origin } : {}), 'content-type': 'application/json' } }, (res) => {
        let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: b }));
      });
      r.on('error', reject);
      if (o.body) r.write(JSON.stringify(o.body));
      r.end();
    });
  return { server, req };
}

describe('web UI', () => {
  it('needs the right host and a login; login sets a cookie; CSRF header and origin are checked', async () => {
    const fleet = new Fleet('hubm');
    const auth = new UiAuth();
    const { server, req } = await serve(fleet, auth);
    try {
      expect((await req('GET', '/api/state', { host: 'evil.example:1' })).status).toBe(421);
      expect((await req('GET', '/api/state')).status).toBe(401);
      expect((await req('GET', '/')).status).toBe(401);
      expect((await req('GET', '/login?code=bad')).status).toBe(401);
      const login = await req('GET', `/login?code=${auth.newCode()}`);
      expect(login.status).toBe(200);
      const setCookie = String(login.headers['set-cookie']);
      expect(setCookie).toMatch(/HttpOnly; SameSite=Strict/);
      const cookie = setCookie.split(';')[0];
      expect((await req('GET', '/', { cookie })).body).toContain('<title>CCHub</title>');
      const st = JSON.parse((await req('GET', '/api/state', { cookie })).body);
      expect(st.hub).toBe('hubm');
      expect((await req('POST', '/api/machines', { cookie, csrf: false, body: { name: 'x1' } })).status).toBe(403);
      expect((await req('POST', '/api/machines', { cookie, origin: 'http://evil', body: { name: 'x1' } })).status).toBe(403);
      const add = await req('POST', '/api/machines', { cookie, origin: 'http://ui.test:1', body: { name: 'x1' } });
      expect(add.status).toBe(200);
      expect(add.headers['cache-control']).toBe('no-store');
      expect(JSON.parse(add.body).command).toMatch(/^cchub node join ws:\/\/127\.0\.0\.1:47999 x1 \S{30,}$/);
      expect(loadConfig().hub!.machines.x1).toBeTruthy();
      const listed = JSON.parse((await req('GET', '/api/state', { cookie })).body).machines.find((m: any) => m.machine === 'x1');
      expect(listed).toMatchObject({ online: false, local: false });
      expect((await req('POST', '/api/machines', { cookie, body: { name: 'x1' } })).status).toBe(409);
      expect((await req('POST', '/api/machines', { cookie, body: { name: 'Bad Name' } })).status).toBe(400);
    } finally { server.close(); }
  });

  it('rotate closes the live link; revoke closes it and forgets the machine', async () => {
    const fleet = new Fleet('hubm');
    const auth = new UiAuth();
    const { server, req } = await serve(fleet, auth);
    try {
      const cookie = String((await req('GET', `/login?code=${auth.newCode()}`)).headers['set-cookie']).split(';')[0];
      await req('POST', '/api/machines', { cookie, body: { name: 'n1' } });
      const n = fleet.add(new RemoteNode('n1'));
      n.peer = fakePeer();
      const before = loadConfig().hub!.machines.n1.tokenHash;
      expect((await req('POST', '/api/machines/n1/rotate', { cookie })).status).toBe(200);
      expect(n.peer!.ws.terminated).toBe(true);
      expect(loadConfig().hub!.machines.n1.tokenHash).not.toBe(before);
      n.peer = fakePeer();
      const peer = n.peer!;
      expect((await req('DELETE', '/api/machines/n1', { cookie })).status).toBe(200);
      expect(peer.ws.terminated).toBe(true);
      expect(fleet.nodes.has('n1')).toBe(false);
      expect(loadConfig().hub!.machines.n1).toBeUndefined();
    } finally { server.close(); }
  });
});
