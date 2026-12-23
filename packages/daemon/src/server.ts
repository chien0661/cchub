import http from 'node:http';
import crypto from 'node:crypto';
import { listProjects, projectStatus, type HubConfig } from '@cchub/core';
import { HttpError, type SessionManager } from './manager.js';
import { planUsage } from './usage.js';
import { reloadSession } from './reload.js';

type Handler = (req: http.IncomingMessage, body: any, params: Record<string, string>, url: URL) => Promise<unknown> | unknown;
interface Route { method: string; re: RegExp; keys: string[]; handler: Handler }

function route(method: string, pattern: string, handler: Handler): Route {
  const keys: string[] = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  return { method, re, keys, handler };
}

function readBody(req: http.IncomingMessage, limit = 2_000_000): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function createServer(cfg: HubConfig, mgr: SessionManager, extra: Route[] = []): http.Server {
  const sse = new Set<http.ServerResponse>();
  const broadcast = (type: string, data: unknown) => {
    const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sse) res.write(msg);
  };
  mgr.on('session', (s) => broadcast('session', s));
  mgr.on('removed', (s) => broadcast('removed', { id: s.id }));
  mgr.on('reply', (s, text) => broadcast('reply', { id: s.id, text }));
  mgr.on('notification', (s, n) => broadcast('notification', { id: s.id, ...n }));

  const routes: Route[] = [
    route('GET', '/api/health', () => ({ ok: true, pid: process.pid, sessions: mgr.list().length })),
    route('GET', '/api/projects', () => listProjects()),
    route('GET', '/api/projects/:name/status', (_r, _b, p) => {
      const proj = listProjects().find((x) => x.name === p.name);
      if (!proj) throw new HttpError(404, `unknown project ${p.name}`);
      return projectStatus(proj);
    }),
    route('GET', '/api/sessions', () => mgr.list()),
    route('POST', '/api/sessions', (_r, b) => {
      if (!b.project && !b.cwd) throw new HttpError(400, 'project or cwd is required');
      return mgr.create(b.project, { title: b.title, worktree: !!b.worktree, claudeArgs: b.claudeArgs, cwd: b.cwd });
    }),
    route('GET', '/api/usage', (_r, _b, _p, u) => planUsage(u.searchParams.get('fresh') ? 0 : 60_000)),
    route('GET', '/api/peers', (_r, _b, _p, u) => mgr.peers(u.searchParams.get('project') || undefined)),
    route('GET', '/api/board', (_r, _b, _p, u) => mgr.board(u.searchParams.get('project') || undefined)),
    route('POST', '/api/sessions/:id/mute', (_r, b, p) => mgr.mute(p.id, Number(b.minutes ?? 30))),
    route('GET', '/api/external', () => mgr.externals()),
    route('POST', '/api/duplicate/stop', (_r, b) => {
      if (!Number.isInteger(b.pid)) throw new HttpError(400, 'pid is required');
      return mgr.stopDuplicate(b.pid, b.id ? String(b.id) : undefined);
    }),
    route('POST', '/api/adopt', (_r, b) => mgr.adopt(b.ref ? String(b.ref) : undefined, { kill: !!b.kill, force: !!b.force, cwd: b.cwd, title: b.title, project: b.project, whenIdle: !!b.whenIdle })),
    route('GET', '/api/sessions/:id', (_r, _b, p) => mgr.get(p.id)),
    route('POST', '/api/sessions/:id/mode', (_r, b, p) => mgr.setMode(p.id, String(b.mode ?? ''))),
    route('POST', '/api/sessions/:id/reload', async (_r, _b, p) => {
      try { await reloadSession({ get: (id) => mgr.list().find((x) => x.id === id), send: (id, t) => mgr.send(id, t).then(() => {}), resume: async (id) => mgr.resume(id) }, mgr.get(p.id).id); }
      catch (e: any) { throw e instanceof HttpError ? e : new HttpError(409, e.message); }
      return mgr.get(p.id);
    }),
    route('GET', '/api/sessions/:id/screen', (_r, _b, p, u) => ({ text: mgr.screen(p.id, Number(u.searchParams.get('lines') ?? 60)) })),
    route('POST', '/api/sessions/:id/send', (_r, b, p) => {
      if (typeof b.text !== 'string' || !b.text) throw new HttpError(400, 'text is required');
      return mgr.send(p.id, b.text);
    }),
    route('POST', '/api/sessions/:id/deliver', (_r, b, p) => mgr.deliver(p.id, b)),
    route('POST', '/api/sessions/:id/keys', (_r, b, p) => mgr.keys(p.id, Array.isArray(b.keys) ? b.keys : [])),
    route('POST', '/api/sessions/:id/interrupt', (_r, _b, p) => mgr.interrupt(p.id)),
    route('POST', '/api/sessions/:id/resume', (_r, _b, p) => mgr.resume(p.id)),
    route('POST', '/api/sessions/:id/trust', (_r, _b, p) => mgr.trust(p.id)),
    route('DELETE', '/api/sessions/:id', (_r, _b, p, u) => mgr.kill(p.id, { removeWorktree: u.searchParams.get('worktree') === 'remove' })),
    route('POST', '/hook/:event', (req, b, p) => {
      const sid = String(req.headers['x-cchub-session'] ?? '').trim() || undefined;
      // Claude gave up on the hook (answered in the terminal, cancelled, exited): stop asking elsewhere
      const ac = new AbortController();
      const onClose = () => ac.abort();
      req.socket.once('close', onClose);
      return Promise.resolve(mgr.hook(p.event, sid, b, ac.signal)).finally(() => req.socket.off('close', onClose));
    }),
    ...extra,
  ];

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    try {
      const auth = String(req.headers.authorization ?? '');
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : url.searchParams.get('token') ?? '';
      if (!safeEqual(token, cfg.token)) return json(401, { error: 'unauthorized' });

      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        res.write(`event: hello\ndata: ${JSON.stringify({ sessions: mgr.list() })}\n\n`);
        sse.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
        req.on('close', () => { clearInterval(ping); sse.delete(res); });
        return;
      }
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);
        return json(200, (await r.handler(req, body, params, url)) ?? {});
      }
      json(404, { error: 'not found' });
    } catch (e: any) {
      json(e instanceof HttpError ? e.status : 500, { error: e.message });
    }
  });
}

export { route, type Route };
