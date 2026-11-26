#!/usr/bin/env node
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, paths, writeBridgeSettings } from '@cchub/core';
import { SessionManager } from './manager.js';
import { createServer, route } from './server.js';
import { Fleet, RemoteNode } from './nodes.js';
import { startHub } from './hub.js';
import { startLink, type LinkHandle } from './link.js';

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
    link = startLink({ url: cfg.link.url, token: cfg.link.token, machine: cfg.machine, permissionTimeout: cfg.telegram.permissionTimeout }, mgr, log);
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

  const server = createServer(cfg, mgr, [machines, libraryPushed]);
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

main().catch((e) => { console.error(e); process.exit(1); });
