// Smoke test of the daemon on this machine (used by the Windows CI job): start it in a temp CCHUB_HOME,
// create a session of a temp project through the API, read its screen, stop everything.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-smoke-'));
process.env.CCHUB_HOME = home;
const port = 47900 + Math.floor(Math.random() * 50);
const token = 'smoke-token';
const sock = `cchubsmoke${process.pid}`;
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ machine: 'smoke', port, token, tmuxSocket: sock, telegram: { allowedUsers: [] } }));
const core = await import(new URL('../packages/core/dist/index.js', import.meta.url).href);
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-smoke-proj-'));
core.upsertProject({ name: 'smokeproj', path: repo, plugins: [], addedAt: '' });

const log = fs.openSync(path.join(home, 'daemon.log'), 'a');
const daemon = spawn(process.execPath, [new URL('../packages/daemon/dist/main.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')], { env: process.env, stdio: ['ignore', log, log] });
const api = async (method, p, body) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${JSON.stringify(j)}`);
  return j;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = false;
try {
  for (let i = 0; i < 60; i++) { try { await api('GET', '/api/health'); break; } catch { await sleep(500); } }
  console.log('health', await api('GET', '/api/health'));
  const s = await api('POST', '/api/sessions', { project: 'smokeproj', title: 'smoke' });
  console.log('session', s.id, s.target, s.status);
  let text = '';
  for (let i = 0; i < 60 && !/Claude Code|get started|trust/i.test(text); i++) { await sleep(1000); text = (await api('GET', `/api/sessions/${s.id}/screen?lines=60`)).text; }
  console.log(text.split('\n').slice(-25).join('\n'));
  ok = /Claude Code|get started|trust/i.test(text);
  await api('POST', `/api/sessions/${s.id}/send`, { text: 'hello' }).then(() => console.log('send ok'), (e) => console.log('send:', e.message));
} catch (e) {
  console.log('ERROR', e.message);
} finally {
  daemon.kill();
  spawn(core.muxBinary(), ['-L', sock, 'kill-server']);
  console.log('--- daemon.log ---\n' + fs.readFileSync(path.join(home, 'daemon.log'), 'utf8').slice(-3000));
}
process.exit(ok ? 0 : 1);
