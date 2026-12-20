#!/usr/bin/env node
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, paths, writeBridgeSettings } from '@cchub/core';
import { SessionManager } from './manager.js';
import { createServer, route } from './server.js';
import { HttpError } from './manager.js';
import { Fleet, RemoteNode } from './nodes.js';
import { startHub } from './hub.js';
import { readResources, type Resources } from './resources.js';
import { scheduleRestart, selfUpdate } from './selfupdate.js';
import { startLink, type LinkHandle } from './link.js';
import { startUi, uiLoginLink } from './ui.js';

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

async function main() {
  dns.setDefaultResultOrder('ipv4first');
  const cfg = loadConfig();
  writeBridgeSettings(cfg);
  const mgr = new SessionManager(cfg);
  const fleet = new Fleet(cfg.machine);
  let link: LinkHandle | undefined;

  if (cfg.link?.url) {
    // Node of a remote hub: the hub runs the Telegram bot for us.
    link = startLink({ url: cfg.link.url, token: cfg.link.token, machine: cfg.machine, permissionTimeout: cfg.telegram.permissionTimeout, questionTimeout: cfg.telegram.questionTimeout }, mgr, log);
    if (cfg.telegram.token) log('telegram: not started here, this machine is a node of', cfg.link.url);
  } else {
    fleet.attachLocal(mgr);
    if (cfg.hub) {
      try { await startHub(() => loadConfig().hub, fleet, log); }
      catch (e: any) { log(`hub: cannot listen on ${cfg.hub.host}:${cfg.hub.port}: ${e.message}`); }
    }
    try {
      const tg = await import('./telegram.js').catch(() => null);
      if (tg && cfg.telegram.token) await tg.startTelegram(cfg, fleet, log);
    } catch (e: any) {
      log('telegram disabled:', e.message);
    }
  }

  const machines = route('GET', '/api/machines', () => {
    if (link) return { role: 'node', machine: cfg.machine, hub: cfg.link!.url, connected: link.connected() };
    return {
      role: cfg.hub ? 'hub' : 'standalone',
      machine: cfg.machine,
      machines: [...fleet.nodes.values()].map((n) => ({
        machine: n.machine,
        local: n.local,
        online: n.online,
        sessions: n.sessions().length,
        address: n instanceof RemoteNode ? n.address : undefined,
        lastSeen: n instanceof RemoteNode ? n.lastSeen : undefined,
      })),
    };
  });

  // `cchub library push` ran on this machine: the other machines should pull
  const libraryPushed = route('POST', '/api/library/pushed', async () => {
    if (link) return { results: await link.call('librarySync', [], 12 * 60_000) };
    return { results: await fleet.syncLibrary(cfg.machine) };
  });

  // the CLI on the hub can reach sessions/projects of other machines in the fleet
  const remote = (m: string) => {
    const n = fleet.nodes.get(m);
    if (!n) throw new HttpError(404, `unknown machine ${m} (cchub hub machines)`);
    if (!n.online) throw new HttpError(409, `${m} is offline`);
    return n;
  };
  const fleetProjects = route('GET', '/api/fleet/:machine/projects', (_r, _b, p) => remote(p.machine).projects());
  const fleetSessions = route('GET', '/api/fleet/:machine/sessions', (_r, _b, p) => remote(p.machine).sessions());
  const fleetScreen = route('GET', '/api/fleet/:machine/sessions/:id/screen', async (r, _b, p) => {
    const lines = Number(new URL(r.url ?? '', 'http://x').searchParams.get('lines')) || 60;
    return { screen: await remote(p.machine).screen(p.id, Math.min(lines, 500)) };
  });
  const fleetCreate = route('POST', '/api/fleet/:machine/sessions', (_r, b, p) => {
    if (!b.project) throw new HttpError(400, 'project is required');
    return remote(p.machine).create(String(b.project), { title: b.title, worktree: !!b.worktree, claudeArgs: b.claudeArgs });
  });

  // update cchub: on a hub every machine (this one last), on a node just this one
  const upgradeAll = async (force: boolean) => {
    if (link) { const r = await selfUpdate({ restart: true, force }); return [{ ...r, machine: cfg.machine }]; }
    const results = await fleet.updateAll({ force });
    const local = results.find((r) => r.machine === cfg.machine);
    if (local && !local.error && local.commits?.length) { local.restarting = true; scheduleRestart(); }
    return results;
  };
  const update = route('POST', '/api/upgrade', (_r, body) => upgradeAll(!!body?.force));

  // CPU / memory / disk of every machine (just this one on a node)
  const readAll = async () => {
    const list = link ? [fleet.nodes.get(cfg.machine) ?? null] : [...fleet.nodes.values()];
    return Promise.all(list.map(async (n): Promise<Resources> => {
      if (!n) return { ...(await readResources()), machine: cfg.machine };
      if (!n.online) return { machine: n.machine, error: 'offline' } as Resources;
      try { return { ...(await n.resources()), machine: n.machine }; }
      catch (e: any) { return { machine: n.machine, error: /unknown method/.test(e.message) ? 'cchub there is too old — update it' : e.message } as Resources; }
    }));
  };
  const resources = route('GET', '/api/resources', readAll);

  // web UI (hub only): machines, join tokens, sessions
  const uiLink = route('POST', '/api/ui/link', () => {
    const url = uiLoginLink();
    if (!url) throw new HttpError(409, link ? 'the web UI runs on the hub, not on a node' : 'web UI is off: needs `cchub hub init` (and uiPort not 0)');
    return { url };
  });
  if (!link && cfg.hub) {
    await startUi({
      fleet, log,
      resources: readAll,
      upgrade: async (machine, force) => {
        if (!machine) return upgradeAll(force);
        const n = fleet.nodes.get(machine);
        if (!n) throw new HttpError(404, `unknown machine ${machine}`);
        if (n.local) { const r = await selfUpdate({ restart: false, force }); if (!r.error && r.commits?.length) { r.restarting = true; scheduleRestart(); } return [{ ...r, machine }]; }
        return [{ ...(await n.selfUpdate({ restart: true, force })), machine }];
      },
    });
  }

  const server = createServer(cfg, mgr, [uiLink, machines, libraryPushed, fleetProjects, fleetSessions, fleetScreen, fleetCreate, resources, update]);
  server.listen(cfg.port, '127.0.0.1', () => log(`cchub daemon "${cfg.machine}" on 127.0.0.1:${cfg.port}, ${mgr.list().length} session(s)`));
  server.on('error', (e: any) => {
    log(e.code === 'EADDRINUSE' ? `port ${cfg.port} in use: another daemon running?` : e.message);
    process.exit(1);
  });

  mgr.startBridge();
  const timer = setInterval(() => { try { mgr.reconcile(); } catch (e: any) { log('reconcile:', e.message); } }, 5000);
  const pidFile = path.join(paths.home, 'daemon.pid');
  fs.writeFileSync(pidFile, String(process.pid));
  const stop = () => {
    clearInterval(timer);
    mgr.stopBridge();
    link?.close();
    try { fs.unlinkSync(pidFile); } catch { /* ignore */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

// one stray promise (a Telegram or network call) must not take every session's daemon down
process.on('unhandledRejection', (e: any) => log('unhandled rejection:', e?.stack ?? e));

main().catch((e) => { console.error(e); process.exit(1); });
