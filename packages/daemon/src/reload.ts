/**
 * Reload a session: Claude quits (/exit) and starts again on the same conversation, so it loads skills,
 * plugins, MCP servers and settings afresh. Uses only send / status / resume, so it also works with
 * machines on an older cchub.
 */
import type { Session } from '@cchub/core';

export interface ReloadOps {
  get(id: string): Session | undefined;
  send(id: string, text: string): Promise<void>;
  resume(id: string): Promise<unknown>;
}

/** Why a session cannot be reloaded right now, or undefined when it can. */
export function reloadBlocker(s: Session): string | undefined {
  if (!s.claudeSessionId) return `${s.id} has no conversation yet (still starting?)`;
  if (s.status === 'working') return `${s.id} is working — wait until it is idle (or /esc first), so the current turn is not lost`;
  if (s.status === 'waiting') return `${s.id} is waiting${s.waitingFor ? ` for: ${s.waitingFor}` : ''} — answer that first`;
  if (s.status === 'starting') return `${s.id} is still starting`;
  return undefined;
}

export async function reloadSession(ops: ReloadOps, id: string, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<void> {
  const s = ops.get(id);
  if (!s) throw new Error(`no session ${id}`);
  if (s.status !== 'exited') {
    const why = reloadBlocker(s);
    if (why) throw new Error(why);
    await ops.send(id, '/exit');
    const until = Date.now() + (opts.timeoutMs ?? 30_000);
    while (ops.get(id)?.status !== 'exited') {
      if (Date.now() > until) throw new Error(`${id} did not exit within ${Math.round((opts.timeoutMs ?? 30_000) / 1000)} s — check /screen`);
      await new Promise((r) => setTimeout(r, opts.pollMs ?? 500));
    }
  }
  await ops.resume(id);
}
