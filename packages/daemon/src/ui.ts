/**
 * Web UI of the hub: machines (status, resources, join tokens) and the sessions of every machine.
 *
 * Bound to the hub's own address (the Tailscale IP), never 0.0.0.0. Login is a single-use link from
 * Telegram (/ui) or `cchub ui`; it sets an HttpOnly cookie whose hash is kept in ~/.cchub/ui-sessions.json
 * so daemon restarts (auto-update) keep people logged in. Node tokens appear once in a response and are
 * never logged.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { addMachine, hashToken, loadConfig, paths, readJson, removeMachine, writeJson } from '@cchub/core';
import { RemoteNode, type Fleet } from './nodes.js';
import type { Resources } from './resources.js';
import type { UpdateResult } from './selfupdate.js';
import { UI_HTML } from './uipage.js';

type Log = (...a: unknown[]) => void;

export const UI_PORT = 47823;
export const CODE_TTL = 10 * 60_000;
export const SESSION_TTL = 30 * 86_400_000;
const COOKIE = 'cchub_ui';
const MAX_SESSIONS = 20;
/** Keys the page may press in a session (dialogs: move, pick, confirm, close). */
const UI_KEYS = ['Up', 'Down', 'Enter', 'Escape', 'Tab', 'Space', '1', '2', '3', '4', '5'];

interface Stored { hash: string; created: string; seen: string }

/** Login codes (memory, single use) and browser sessions (hashed, on disk). */
export class UiAuth {
  private codes = new Map<string, number>();
  constructor(private file = () => path.join(paths.home, 'ui-sessions.json'), private now = () => Date.now()) {}

  newCode(): string {
    const code = crypto.randomBytes(24).toString('base64url');
    for (const [c, exp] of this.codes) if (exp < this.now()) this.codes.delete(c);
    this.codes.set(hashToken(code), this.now() + CODE_TTL);
    return code;
  }

  /** Trade a login code for a session token; undefined if the code is unknown, used or expired. */
  exchange(code: string): string | undefined {
    const h = hashToken(code);
    const exp = this.codes.get(h);
    this.codes.delete(h);
    if (!exp || exp < this.now()) return undefined;
    const token = crypto.randomBytes(32).toString('base64url');
    const at = new Date(this.now()).toISOString();
    const list = this.load();
    list.push({ hash: hashToken(token), created: at, seen: at });
    this.save(list.slice(-MAX_SESSIONS));
    return token;
  }

  check(token: string | undefined): boolean {
    if (!token) return false;
    const h = hashToken(token);
    const list = this.load();
    const s = list.find((x) => x.hash === h);
    if (!s) return false;
    // refresh "seen" at most once an hour to keep disk writes rare
    if (this.now() - Date.parse(s.seen) > 3_600_000) { s.seen = new Date(this.now()).toISOString(); this.save(list); }
    return true;
  }

  logout(token: string | undefined): void {
    if (!token) return;
    const h = hashToken(token);
    this.save(this.load().filter((x) => x.hash !== h));
  }

  private load(): Stored[] {
    const all = readJson<{ sessions?: Stored[] }>(this.file(), {}).sessions ?? [];
    return all.filter((x) => this.now() - Date.parse(x.seen) < SESSION_TTL);
  }
  private save(list: Stored[]) {
    writeJson(this.file(), { sessions: list });
    try { fs.chmodSync(this.file(), 0o600); } catch { /* best effort */ }
  }
}

export const uiAuth = new UiAuth();
let base: string | undefined;

/** A fresh login link, or undefined when the UI is not running on this machine. */
export function uiLoginLink(): string | undefined {
  return base ? `${base}/login?code=${uiAuth.newCode()}` : undefined;
}

export interface UiDeps {
  fleet: Fleet;
  log: Log;
  resources(): Promise<Resources[]>;
  upgrade(machine: string | undefined, force: boolean): Promise<UpdateResult[]>;
}

class UiError extends Error { constructor(readonly status: number, msg: string) { super(msg); } }

function cookieOf(req: http.IncomingMessage): string | undefined {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return v.join('=');
  }
  return undefined;
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { size += c.length; if (size > 100_000) { reject(new UiError(413, 'body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new UiError(400, 'invalid JSON')); } });
    req.on('error', reject);
  });
}

const SESSION_FIELDS = ['id', 'project', 'title', 'cwd', 'status', 'waitingFor', 'permissionMode', 'lastMessage', 'createdAt', 'updatedAt', 'worktree'] as const;
const pick = (s: any) => Object.fromEntries(SESSION_FIELDS.filter((k) => s[k] !== undefined).map((k) => [k, s[k]]));

/** The request handler (exported for tests); `host` is the "ip:port" the UI is reached at. */
export function uiHandler(deps: UiDeps, host: string, auth = uiAuth) {
  const { fleet } = deps;
  const node = (m: string) => {
    const n = fleet.nodes.get(m);
    if (!n) throw new UiError(404, `unknown machine ${m}`);
    return n;
  };
  const online = (m: string) => {
    const n = node(m);
    if (!n.online) throw new UiError(409, `${m} is offline`);
    return n;
  };

  const api: [string, RegExp, (b: any, p: string[]) => unknown][] = [
    ['GET', /^\/api\/state$/, () => {
      const hub = loadConfig().hub;
      return {
        hub: fleet.localMachine,
        joinUrl: hub ? `ws://${hub.host}:${hub.port}` : undefined,
        machines: [...fleet.nodes.values()].map((n) => ({
          machine: n.machine,
          local: n.local,
          online: n.online,
          address: n instanceof RemoteNode ? n.address : undefined,
          lastSeen: n instanceof RemoteNode ? n.lastSeen : undefined,
          addedAt: hub?.machines[n.machine]?.addedAt,
          sessions: n.sessions().map(pick),
        })).sort((a, b) => Number(b.local) - Number(a.local) || a.machine.localeCompare(b.machine)),
      };
    }],
    ['GET', /^\/api\/resources$/, () => deps.resources()],
    ['POST', /^\/api\/machines$/, (b) => {
      const name = String(b.name ?? '').trim();
      if (loadConfig().hub?.machines[name] || name === fleet.localMachine) throw new UiError(409, `${name} already exists: use "new token" on it`);
      const r = addMachine(name);
      if (!fleet.nodes.has(name)) fleet.add(new RemoteNode(name)); // listed (offline) until it joins
      deps.log(`ui: added machine ${name}`);
      return { machine: name, command: r.command };
    }],
    ['POST', /^\/api\/machines\/([^/]+)\/rotate$/, (_b, [m]) => {
      if (!loadConfig().hub?.machines[m]) throw new UiError(404, `unknown machine ${m}`);
      const r = addMachine(m);
      fleet.disconnect(m);
      deps.log(`ui: new token for ${m}, old link closed`);
      return { machine: m, command: r.command };
    }],
    ['DELETE', /^\/api\/machines\/([^/]+)$/, (_b, [m]) => {
      removeMachine(m);
      fleet.drop(m);
      deps.log(`ui: revoked ${m}`);
      return { ok: true };
    }],
    ['POST', /^\/api\/upgrade$/, (b) => deps.upgrade(b.machine ? String(b.machine) : undefined, !!b.force)],
    ['GET', /^\/api\/sessions\/([^/]+)\/([^/]+)\/screen$/, async (_b, [m, id]) => ({ text: await online(m).screen(id, 120) })],
    ['POST', /^\/api\/sessions\/([^/]+)\/([^/]+)\/send$/, async (b, [m, id]) => {
      if (typeof b.text !== 'string' || !b.text.trim()) throw new UiError(400, 'text is required');
      await online(m).send(id, b.text);
      return { ok: true };
    }],
    ['POST', /^\/api\/sessions\/([^/]+)\/([^/]+)\/keys$/, async (b, [m, id]) => {
      const keys = Array.isArray(b.keys) ? b.keys.map(String) : [];
      if (!keys.length || keys.some((k: string) => !UI_KEYS.includes(k))) throw new UiError(400, `keys: ${UI_KEYS.join(' ')}`);
      await online(m).keys(id, keys);
      return { ok: true };
    }],
    ['POST', /^\/api\/sessions\/([^/]+)\/([^/]+)\/(kill|resume|interrupt)$/, async (_b, [m, id, act]) => {
      const n = online(m);
      await (act === 'kill' ? n.kill(id) : act === 'resume' ? n.resume(id) : n.interrupt(id));
      deps.log(`ui: ${act} ${m}:${id}`);
      return { ok: true };
    }],
    ['POST', /^\/api\/sessions\/([^/]+)$/, async (b, [m]) => {
      if (!b.project) throw new UiError(400, 'project is required');
      const args = b.mode ? ['--permission-mode', String(b.mode)] : [];
      return pick(await online(m).create(String(b.project), { title: b.title || undefined, claudeArgs: args }));
    }],
    ['GET', /^\/api\/projects\/([^/]+)$/, (_b, [m]) => online(m).projects()],
  ];

  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (status: number, body: string, type: string, extra: Record<string, string> = {}) => {
      res.writeHead(status, {
        'content-type': type, 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff', ...extra,
      });
      res.end(body);
    };
    const json = (status: number, data: unknown, extra?: Record<string, string>) => send(status, JSON.stringify(data), 'application/json', extra);
    try {
      // DNS rebinding: only answer for the address we listen on
      if (req.headers.host !== host) return send(421, 'wrong host\n', 'text/plain');
      if (req.method === 'GET' && url.pathname === '/login') {
        const token = auth.exchange(url.searchParams.get('code') ?? '');
        if (!token) return send(401, page('Link đăng nhập đã hết hạn hoặc đã dùng rồi. Gõ /ui trong Telegram để lấy link mới.'), 'text/html; charset=utf-8');
        deps.log('ui: login');
        // a page, not a 302: SameSite=Strict cookies are not sent on a redirect started from another site (Telegram)
        return send(200, `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/"><script>location.replace('/')</script>`, 'text/html; charset=utf-8', {
          'set-cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL / 1000}`,
        });
      }
      const authed = auth.check(cookieOf(req));
      if (req.method === 'GET' && url.pathname === '/') {
        return send(authed ? 200 : 401, authed ? UI_HTML : page('Chưa đăng nhập. Gõ /ui trong Telegram (hoặc <code>cchub ui</code> trên hub) để nhận link đăng nhập.'), 'text/html; charset=utf-8');
      }
      if (!authed) return json(401, { error: 'not logged in' });
      if (req.method !== 'GET') {
        // CSRF: a custom header cannot be sent cross-site without a CORS preflight, which we never allow
        if (req.headers['x-cchub-ui'] !== '1') return json(403, { error: 'missing x-cchub-ui header' });
        const origin = req.headers.origin;
        if (origin && origin !== `http://${host}`) return json(403, { error: 'bad origin' });
      }
      if (req.method === 'POST' && url.pathname === '/api/logout') {
        auth.logout(cookieOf(req));
        return json(200, { ok: true }, { 'set-cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
      }
      for (const [method, re, fn] of api) {
        if (method !== req.method) continue;
        const m = re.exec(url.pathname);
        if (!m) continue;
        const body = method === 'GET' || method === 'DELETE' ? {} : await readBody(req);
        return json(200, (await fn(body, m.slice(1).map(decodeURIComponent))) ?? {});
      }
      json(404, { error: 'not found' });
    } catch (e: any) {
      json(e instanceof UiError ? e.status : /unknown machine|unknown session/.test(e.message) ? 404 : /machine name|own name|hub init/.test(e.message) ? 400 : 500, { error: e.message });
    }
  };
}

function page(text: string): string {
  return `<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CCHub</title>
<style>body{font:16px system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 16px;color:#1d2433;background:#f6f7f9}
@media (prefers-color-scheme:dark){body{color:#e6e8ee;background:#12151b}}code{font-size:14px}</style>
<h2>CCHub</h2><p>${text}</p></html>`;
}

/** Listen on the hub's address. Returns undefined when the UI is off or the hub is not configured. */
export function startUi(deps: UiDeps): Promise<http.Server | undefined> {
  const cfg = loadConfig();
  const port = cfg.uiPort ?? UI_PORT;
  if (!cfg.hub || !port) return Promise.resolve(undefined);
  const host = `${cfg.hub.host}:${port}`;
  const server = http.createServer(uiHandler(deps, host));
  return new Promise((resolve) => {
    server.on('error', (e: any) => { deps.log(`ui: cannot listen on ${host}: ${e.message}`); resolve(undefined); });
    server.listen(port, cfg.hub!.host, () => {
      base = `http://${host}`;
      deps.log(`ui: ${base}`);
      resolve(server);
    });
  });
}
