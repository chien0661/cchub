/**
 * Hub side of the multi-machine link. Nodes dial in over WebSocket (normally via Tailscale),
 * authenticate with a per-machine token, and are exposed to the Telegram bot as RemoteNodes.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { hashToken, type HubServerConfig, type Session } from '@cchub/core';
import { RemoteNode, type Fleet, type FSession } from './nodes.js';
import { Peer } from './rpc.js';

type Log = (...a: unknown[]) => void;


function tokenOk(hub: HubServerConfig | undefined, machine: string, token: string): boolean {
  const m = hub?.machines[machine];
  if (!m || !token) return false;
  const a = Buffer.from(hashToken(token), 'hex');
  const b = Buffer.from(m.tokenHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export const PING_MS = 30_000;
/** Files up to 50 MB travel base64-encoded (+33%) inside one message. */
export const MAX_PAYLOAD = 256 << 20;

/**
 * Start listening for nodes. getHub is re-read on every connection so machines added with
 * `cchub hub add-machine` (or removed) take effect without a restart.
 */
export function startHub(getHub: () => HubServerConfig | undefined, fleet: Fleet, log: Log): Promise<http.Server> {
  const hub = getHub();
  if (!hub) throw new Error('hub not configured');
  for (const name of Object.keys(hub.machines)) if (!fleet.nodes.has(name)) fleet.add(new RemoteNode(name));

  const server = http.createServer((_req, res) => { res.writeHead(426); res.end('cchub hub: websocket only\n'); });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });

  server.on('upgrade', (req, socket, head) => {
    const machine = String(req.headers['x-cchub-machine'] ?? '').trim();
    const token = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!machine || machine === fleet.localMachine || !tokenOk(getHub(), machine, token)) {
      log(`hub: rejected connection as "${machine || '?'}" from ${req.socket.remoteAddress}`);
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => void attach(machine, ws, req.socket.remoteAddress ?? '?'));
  });

  async function attach(machine: string, ws: WebSocket, addr: string) {
    let node = fleet.nodes.get(machine);
    if (!node) node = fleet.add(new RemoteNode(machine));
    if (!(node instanceof RemoteNode)) { ws.terminate(); return; }
    const n = node;
    if (n.peer && !n.peer.closed) { log(`hub: ${machine} reconnected, dropping the old link`); n.peer.ws.terminate(); }
    const peer = new Peer(ws);
    n.peer = peer;
    n.address = addr;
    const tag = (s: Session): FSession => ({ ...s, machine });

    /** Open permission/question requests from this node, by request id. */
    const asks = new Map<string, AbortController>();
    let anon = 0;
    let alive = true;
    ws.on('pong', () => { alive = true; });
    const ping = setInterval(() => {
      if (!alive) { ws.terminate(); return; }
      alive = false;
      ws.ping();
    }, PING_MS);

    peer.handler = async (m, a) => {
      if (m === 'permission') {
        const [id, tool, input, reqId, context] = a as [string, string, any, string | undefined, string | undefined];
        const s = n.cache.get(id);
        if (!s || !fleet.permissionHandler) return null;
        const ac = new AbortController();
        const key = reqId ?? `anon-${++anon}`;
        asks.set(key, ac);
        try { return (await fleet.permissionHandler(tag(s), tool, input, ac.signal, typeof context === 'string' ? context.slice(0, 2000) : undefined)) ?? null; } finally { asks.delete(key); }
      }
      if (m === 'librarySync') return fleet.syncLibrary(machine);
      if (m === 'deliver') {
        const [id, msg] = a as [string, any];
        const s = n.cache.get(id);
        if (!s) throw new Error(`unknown session ${id}`);
        return fleet.deliver(tag(s), msg);
      }
      throw new Error(`unknown method ${m}`);
    };
    peer.on('event', (name, a) => {
      if (name === 'permission-cancel') { asks.get(String(a[0]))?.abort(); return; }
      if (name === 'claim-event') { if ((a[0] as any)?.line) fleet.emit('claim-event', machine, a[0] as any); return; }
      if (name === 'duplicate') { if ((a[0] as any)?.id) fleet.emit('duplicate', machine, a[0] as any); return; }
      if (name === 'relay') { const e = a[0] as any; if (e?.project && e.msg) fleet.relay(machine, String(e.project), e.msg); return; }
      if (name === 'peer-message') { if ((a[0] as any)?.from) fleet.emit('peer-message', machine, a[0] as any); return; }
      const s = a[0] as Session | undefined;
      if (!s?.id) return;
      if (name === 'session') { n.cache.set(s.id, s); fleet.emit('session', tag(s)); }
      else if (name === 'removed') { n.cache.delete(s.id); fleet.emit('removed', tag(s)); }
      else if (name === 'reply') { n.cache.set(s.id, s); fleet.emit('reply', tag(s), String(a[1] ?? '')); }
      else if (name === 'notification') fleet.emit('notification', tag(s), (a[1] ?? { message: '' }) as any);
    });
    peer.on('close', () => {
      // the answer can no longer reach the node (it restarts or reconnects and Claude asks again)
      for (const ac of asks.values()) ac.abort();
      asks.clear();
      clearInterval(ping);
      if (n.peer !== peer) return;
      n.peer = undefined;
      n.lastSeen = new Date().toISOString();
      log(`hub: ${machine} disconnected`);
      fleet.emit('machine', n);
    });

    try {
      const st = await peer.call<{ sessions: Session[] }>('state');
      n.cache.clear();
      for (const s of st.sessions) n.cache.set(s.id, s);
      n.lastSeen = new Date().toISOString();
      log(`hub: ${machine} connected from ${addr}, ${st.sessions.length} session(s)`);
      fleet.emit('machine', n);
      for (const s of st.sessions) fleet.emit('session', tag(s));
    } catch (e: any) {
      log(`hub: ${machine} handshake failed: ${e.message}`);
      ws.terminate();
    }
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(hub.port, hub.host, () => {
      server.off('error', reject);
      log(`hub: listening for nodes on ws://${hub.host}:${(server.address() as any).port}`);
      resolve(server);
    });
  });
}
