/**
 * Node side of the multi-machine link: dial out to the hub, keep reconnecting, serve its
 * requests with the local SessionManager and forward session events / permission requests.
 * Without the hub everything keeps working locally (CLI, tmux; permissions fall back to the terminal).
 */
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { questionTimeout, type Session } from '@cchub/core';
import type { PermissionDecision, SessionManager } from './manager.js';
import { LocalNode, NODE_METHODS } from './nodes.js';
import { Peer } from './rpc.js';
import { MAX_PAYLOAD, PING_MS } from './hub.js';
import { inlineFiles, type DeliveryResult } from './outbox.js';

type Log = (...a: unknown[]) => void;

export interface LinkOptions {
  url: string;
  token: string;
  machine: string;
  /** Seconds the hub may take to answer a permission request (its Allow/Deny timeout). */
  permissionTimeout: number;
  questionTimeout?: number;
}

export interface LinkHandle {
  connected(): boolean;
  /** Call a hub method (e.g. 'librarySync'). */
  call<T>(method: string, args: unknown[], timeoutMs?: number): Promise<T>;
  close(): void;
}

/** How long a message between sessions waits for the hub link before the sender is told it failed. */
export const RELAY_HOLD_MS = 5 * 60_000;
const RELAY_QUEUE_MAX = 200;

export function startLink(opts: LinkOptions, mgr: SessionManager, log: Log): LinkHandle {
  const local = new LocalNode(opts.machine, mgr);
  mgr.setRemotePeers([]); // a list left by an earlier run is stale until the hub confirms it
  let peer: Peer | undefined;
  let stopped = false;
  let delay = 1000;
  let retry: NodeJS.Timeout | undefined;
  let lastError = '';
  /** Relays held while the link is down; sent on reconnect, failed back to the sender after RELAY_HOLD_MS. */
  let queued: { e: any; at: number }[] = [];

  const connect = () => {
    if (stopped) return;
    const ws = new WebSocket(opts.url, {
      headers: { authorization: `Bearer ${opts.token}`, 'x-cchub-machine': opts.machine },
      maxPayload: MAX_PAYLOAD,
      handshakeTimeout: 10_000,
    });
    let watchdog: NodeJS.Timeout | undefined;
    const feed = () => { clearTimeout(watchdog); watchdog = setTimeout(() => ws.terminate(), PING_MS * 2.5); };

    ws.on('open', () => {
      delay = 1000;
      lastError = '';
      const p = new Peer(ws);
      peer = p;
      feed();
      log(`link: connected to hub ${opts.url} as "${opts.machine}"`);
      const held = queued;
      queued = [];
      for (const q of held) p.notify('relay', q.e);
      if (held.length) log(`link: sent ${held.length} message(s) held while the hub was unreachable`);
      p.handler = async (m, a) => {
        if (m === 'state') return { sessions: mgr.list() };
        if (!(NODE_METHODS as readonly string[]).includes(m)) throw new Error(`unknown method ${m}`);
        const r = await (local as any)[m](...a);
        // the hub has no access to this machine's disk: send the bytes
        if (m === 'fetchFile') return { ...r, file: inlineFiles({ files: [r.file] }).files[0] };
        return r;
      };
    });
    ws.on('ping', feed);
    ws.on('error', (e) => {
      if (e.message !== lastError) log(`link: ${e.message}${/401/.test(e.message) ? ' (wrong token or machine name: cchub node join …)' : ''}`);
      lastError = e.message;
    });
    ws.on('close', () => {
      clearTimeout(watchdog);
      if (peer?.ws === ws) { peer = undefined; mgr.setRemotePeers([]); log('link: disconnected from hub, retrying'); } // no hub: remote peers are unreachable, so list_peers must not show them
      if (!stopped) { retry = setTimeout(connect, delay); delay = Math.min(delay * 2, 30_000); }
    });
  };

  const fwd = (name: string) => (...a: unknown[]) => peer?.notify(name, ...a);
  mgr.on('session', fwd('session'));
  mgr.on('removed', fwd('removed'));
  mgr.on('reply', fwd('reply'));
  mgr.on('notification', fwd('notification'));
  mgr.on('peer-message', fwd('peer-message'));
  mgr.on('claim-event', fwd('claim-event'));
  mgr.on('duplicate', fwd('duplicate'));
  mgr.on('relay', (e) => {
    if (peer && !peer.closed) return peer.notify('relay', e);
    if (stopped) return mgr.relayFailed(e.project, e.msg, 'the link to the hub is down');
    // the link drops for seconds on restarts/updates: hold the message and send it when it is back
    if (queued.length >= RELAY_QUEUE_MAX) return mgr.relayFailed(e.project, e.msg, 'the link to the hub is down (too many messages waiting)');
    queued.push({ e, at: Date.now() });
  });
  const expire = setInterval(() => {
    const old = queued.filter((q) => Date.now() - q.at > RELAY_HOLD_MS);
    if (!old.length) return;
    queued = queued.filter((q) => !old.includes(q));
    for (const q of old) mgr.relayFailed(q.e.project, q.e.msg, `the link to the hub has been down for ${RELAY_HOLD_MS / 60_000} minutes`);
  }, 15_000);
  expire.unref();
  /** The open link, waiting up to `ms` for it to come back (hub restarts and updates drop it for seconds). */
  const livePeer = async (ms: number, signal?: AbortSignal): Promise<Peer | undefined> => {
    const until = Date.now() + ms;
    while (!stopped && !signal?.aborted) {
      if (peer && !peer.closed) return peer;
      if (Date.now() > until) return undefined;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return undefined;
  };
  mgr.permissionHandler = async (s: Session, tool: string, input: any, signal?: AbortSignal, context?: string) => {
    const timeoutMs = (questionTimeout({ telegram: { permissionTimeout: opts.permissionTimeout, questionTimeout: opts.questionTimeout } }) + 5) * 1000;
    const reqId = crypto.randomBytes(6).toString('hex');
    let current: Peer | undefined;
    signal?.addEventListener('abort', () => current?.notify('permission-cancel', reqId), { once: true });
    // if the link drops while the question is open (hub restart), ask again once it is back instead of
    // leaving the question in the terminal only; give up after the relay hold time without a hub
    for (let attempt = 0; attempt < 20; attempt++) {
      current = await livePeer(attempt === 0 ? 15_000 : RELAY_HOLD_MS, signal);
      if (!current) return undefined;
      try {
        const d = await current.call<PermissionDecision | null>('permission', [s.id, tool, input, reqId, context], timeoutMs);
        return d ?? undefined;
      } catch (e: any) {
        if (signal?.aborted || !/link closed/.test(String(e?.message))) return undefined;
        log(`link: ${tool} request for ${s.id} interrupted by a link drop; asking again when the hub is back`);
      }
    }
    return undefined;
  };

  mgr.deliverHandler = (s: Session, msg) => {
    if (!peer) return Promise.reject(new Error('not connected to the hub right now; try again later'));
    return peer.call<DeliveryResult>('deliver', [s.id, inlineFiles(msg)], 11 * 60_000);
  };

  connect();
  return {
    connected: () => !!peer && !peer.closed,
    call: <T>(m: string, a: unknown[], t?: number) => peer ? peer.call<T>(m, a, t) : Promise.reject(new Error('not connected to the hub')),
    close() { stopped = true; clearTimeout(retry); clearInterval(expire); peer?.ws.close(); },
  };
}
