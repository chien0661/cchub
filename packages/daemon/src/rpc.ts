/**
 * Minimal JSON-RPC over one WebSocket, usable from both ends:
 *   {t:'req', id, m, a}  -> {t:'res', id, r} | {t:'res', id, e}
 *   {t:'evt', n, a}         fire-and-forget event
 */
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

type Msg =
  | { t: 'req'; id: number; m: string; a?: unknown[] }
  | { t: 'res'; id: number; r?: unknown; e?: string }
  | { t: 'evt'; n: string; a?: unknown[] };

export class Peer extends EventEmitter<{ event: [string, unknown[]]; close: [] }> {
  private seq = 0;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** Serves requests from the other side. */
  handler?: (method: string, args: unknown[]) => unknown;
  closed = false;

  constructor(readonly ws: WebSocket) {
    super();
    ws.on('message', (d) => void this.onMessage(String(d)));
    ws.on('close', () => {
      this.closed = true;
      for (const w of this.waiting.values()) { clearTimeout(w.timer); w.reject(new Error('link closed')); }
      this.waiting.clear();
      this.emit('close');
    });
  }

  call<T = unknown>(m: string, a: unknown[] = [], timeoutMs = 30_000): Promise<T> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('link closed'));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`${m}: no answer in ${Math.round(timeoutMs / 1000)}s`)); }, timeoutMs);
      this.waiting.set(id, { resolve, reject, timer });
      this.send({ t: 'req', id, m, a });
    });
  }

  notify(n: string, ...a: unknown[]): void {
    if (!this.closed && this.ws.readyState === WebSocket.OPEN) this.send({ t: 'evt', n, a });
  }

  private send(msg: Msg): void {
    try { this.ws.send(JSON.stringify(msg)); } catch { /* socket closing */ }
  }

  private async onMessage(raw: string): Promise<void> {
    let msg: Msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.t === 'res') {
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      clearTimeout(w.timer);
      if (msg.e !== undefined) w.reject(new Error(msg.e)); else w.resolve(msg.r);
    } else if (msg.t === 'evt') {
      this.emit('event', msg.n, msg.a ?? []);
    } else if (msg.t === 'req') {
      try {
        if (!this.handler) throw new Error('no handler');
        const r = await this.handler(msg.m, msg.a ?? []);
        this.send({ t: 'res', id: msg.id, r: r === undefined ? null : r });
      } catch (e: any) {
        this.send({ t: 'res', id: msg.id, e: e?.message ?? String(e) });
      }
    }
  }
}
