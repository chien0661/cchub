/**
 * Periodic self update, run by the hub (or a standalone daemon): every machine whose sessions are all quiet pulls,
 * builds and restarts itself. Busy machines wait for the next round, so a restart never cuts a hook or a pending
 * permission answer. Only news is reported: an update that happened, or an error not reported before.
 */
import type { UpdateOptions, UpdateResult } from './selfupdate.js';

export interface AutoNode {
  machine: string;
  local: boolean;
  online: boolean;
  selfUpdate(opts?: UpdateOptions): Promise<UpdateResult>;
}

/** States in which a daemon restart could lose something (a hook in flight, a dialog answer, a queued prompt). */
const BUSY = new Set(['working', 'waiting', 'starting']);

export const TOO_OLD = 'cchub there is too old to update itself; once, on that machine: git pull && npm run build, then restart the daemon';

export interface AutoRound {
  /** Results worth posting (updated, or a new error). */
  report: UpdateResult[];
  /** The local machine pulled a new version and must restart (the caller does it after posting). */
  restartLocal?: UpdateResult;
  /** Machines left for the next round because a session is busy. */
  deferred: string[];
}

/**
 * One round. `lastError` (machine -> error text already reported) is updated in place, so a lasting problem
 * (no network, old version) is posted once and again only when it changes or after it was fixed.
 */
export async function autoUpdateRound(nodes: AutoNode[], sessions: { machine: string; status: string }[], lastError: Map<string, string>): Promise<AutoRound> {
  const busy = new Set(sessions.filter((s) => BUSY.has(s.status)).map((s) => s.machine));
  const out: AutoRound = { report: [], deferred: [] };
  const todo = nodes.filter((n) => n.online);
  for (const n of todo) if (busy.has(n.machine)) out.deferred.push(n.machine);
  const results = await Promise.all(todo.filter((n) => !busy.has(n.machine)).map(async (n): Promise<[AutoNode, UpdateResult]> => {
    try { return [n, { ...(await n.selfUpdate({ restart: !n.local, auto: true })), machine: n.machine }]; }
    catch (e: any) { return [n, { machine: n.machine, error: /unknown method/.test(e.message) ? TOO_OLD : e.message }]; }
  }));
  for (const [n, r] of results) {
    if (r.error) {
      if (lastError.get(n.machine) !== r.error) { lastError.set(n.machine, r.error); out.report.push(r); }
      continue;
    }
    lastError.delete(n.machine);
    if (!r.commits?.length) continue; // up to date or skipped
    if (n.local) { r.restarting = true; out.restartLocal = r; }
    out.report.push(r);
  }
  return out;
}
