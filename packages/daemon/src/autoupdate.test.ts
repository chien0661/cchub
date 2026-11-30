import { describe, expect, it } from 'vitest';
import { autoUpdateRound, TOO_OLD, type AutoNode } from './autoupdate.js';
import type { UpdateOptions, UpdateResult } from './selfupdate.js';

function node(machine: string, local: boolean, result: UpdateResult | Error, calls: [string, UpdateOptions | undefined][], online = true): AutoNode {
  return { machine, local, online, selfUpdate: async (o) => { calls.push([machine, o]); if (result instanceof Error) throw result; return result; } };
}

describe('autoUpdateRound', () => {
  it('updates quiet machines, waits for busy ones, restarts remote nodes itself and the local one via the caller', async () => {
    const calls: [string, UpdateOptions | undefined][] = [];
    const nodes = [
      node('hub', true, { from: 'a', to: 'b', commits: ['b x'] }, calls),
      node('win', false, { from: 'a', to: 'b', commits: ['b x'], restarting: true }, calls),
      node('vis', false, { from: 'a', to: 'a', commits: [] }, calls),
      node('busy', false, { from: 'a', to: 'b', commits: ['b x'] }, calls),
      node('off', false, { from: 'a', to: 'b', commits: ['b x'] }, calls, false),
    ];
    const r = await autoUpdateRound(nodes, [{ machine: 'busy', status: 'working' }, { machine: 'win', status: 'idle' }], new Map());
    expect(calls.map((c) => c[0]).sort()).toEqual(['hub', 'vis', 'win']);
    expect(calls.find((c) => c[0] === 'hub')![1]).toEqual({ restart: false, auto: true });
    expect(calls.find((c) => c[0] === 'win')![1]).toEqual({ restart: true, auto: true });
    expect(r.deferred).toEqual(['busy']);
    expect(r.report.map((x) => x.machine)).toEqual(['hub', 'win']);
    expect(r.restartLocal).toMatchObject({ machine: 'hub', to: 'b', restarting: true });
  });

  it('reports a lasting error once, again after it changes or was fixed', async () => {
    const errs = new Map<string, string>();
    let res: UpdateResult | Error = { error: 'no network' };
    const n: AutoNode = { machine: 'vis', local: false, online: true, selfUpdate: async () => { if (res instanceof Error) throw res; return res; } };
    expect((await autoUpdateRound([n], [], errs)).report).toHaveLength(1);
    expect((await autoUpdateRound([n], [], errs)).report).toHaveLength(0);
    res = new Error('unknown method selfUpdate');
    expect((await autoUpdateRound([n], [], errs)).report[0].error).toBe(TOO_OLD);
    res = { from: 'a', to: 'a', commits: [] };
    expect((await autoUpdateRound([n], [], errs)).report).toHaveLength(0);
    res = new Error('unknown method selfUpdate');
    expect((await autoUpdateRound([n], [], errs)).report).toHaveLength(1);
  });
});
