/** Runs on Windows only (CI windows-latest with psmux): the session layer without tmux or sh. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const win = process.platform === 'win32';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 20_000) {
  for (let t = 0; t < ms; t += 250) { if (f()) return true; await sleep(250); }
  return f();
}

describe.skipIf(!win)('Windows native (psmux)', () => {
  it('npm runs through its .cmd shim', async () => {
    const { run } = await import('./exec.js');
    const r = run('npm', ['--version']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toMatch(/^\d+\.\d+/);
  });

  it('starts a window from a JSON spec with env, odd args and cwd; types, pastes, sees it die', async () => {
    process.env.CCHUB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-win-'));
    const { Tmux } = await import('./sessions.js');
    const t = new Tmux(`cchubwt${process.pid}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-cwd '));
    const prog = path.join(dir, 'prog.mjs');
    // echoes its args/env/cwd, then echoes every line it reads until "quit"
    fs.writeFileSync(prog, `
      console.log('ARGS=' + JSON.stringify(process.argv.slice(2)));
      console.log('ENV=' + process.env.CCHUB_SECRET + ' CWD=' + process.cwd());
      process.stdin.setEncoding('utf8');
      let buf = '';
      process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.search(/[\\r\\n]/)) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l === 'quit') process.exit(3); if (l) console.log('GOT=' + l); } });
    `);
    const odd = ['two words', 'quote"inside', 'multi\nline', '100%', '&|<>^'];
    try {
      t.newWindow('s', 'w1', dir, { CCHUB_SECRET: 'p@ss word' }, [process.execPath, prog, ...odd]);
      expect(await until(() => t.capture('=s:w1').includes('CWD='))).toBe(true);
      const screen = t.capture('=s:w1', 200);
      expect(screen).toContain(`ARGS=${JSON.stringify(odd)}`);
      expect(screen).toContain('ENV=p@ss word');
      expect(screen.replace(/\s+/g, ' ')).toContain(`CWD=${dir}`);
      expect(fs.readdirSync(path.join(process.env.CCHUB_HOME!, 'run')).filter((f) => f.endsWith('.json'))).toEqual([]);
      const pid = t.windows().get('s:w1')?.pid;
      expect(pid).toBeGreaterThan(0);

      t.sendKeys('=s:w1', '-l', 'typed');
      t.sendKeys('=s:w1', 'Enter');
      expect(await until(() => t.capture('=s:w1').includes('GOT=typed'))).toBe(true);
      await t.sendText('=s:w1', 'pasted äö 漢字');
      expect(await until(() => t.capture('=s:w1').includes('GOT=pasted äö 漢字'))).toBe(true);

      await t.sendText('=s:w1', 'quit');
      expect(await until(() => t.windows().get('s:w1')?.dead === true)).toBe(true);
      t.killWindow('=s:w1');
      expect(await until(() => !t.windows().has('s:w1'), 10_000)).toBe(true);
    } finally {
      t.run('kill-server');
    }
  }, 90_000);

  // CI installs the native claude.exe; it shows its first-run screen without a login
  const claudeExe = path.join(os.homedir(), '.local', 'bin', 'claude.exe');
  it.skipIf(!fs.existsSync(claudeExe))('launches the real claude.exe through launchSession', async () => {
    const hub = await import('./index.js');
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-proj-'));
    hub.upsertProject({ name: 'winproj', path: repo, plugins: [], addedAt: '' });
    const cfg = { ...hub.loadConfig(), claudeCommand: hub.defaultClaudeCommand(), tmuxSocket: `cchubwl${process.pid}` };
    expect(cfg.claudeCommand).toBe(claudeExe);
    const t = new hub.Tmux(cfg.tmuxSocket);
    try {
      const s = hub.launchSession(cfg, t, 'winproj', { title: 'win e2e' });
      expect(await until(() => /Claude Code|Let's get started|trust/i.test(t.capture(s.target, 80)), 60_000)).toBe(true);
      console.log(t.capture(s.target, 80));
      expect(fs.existsSync(path.join(process.env.CCHUB_HOME!, 'bin', 'send-to-telegram.mjs'))).toBe(true);
      expect(fs.readFileSync(path.join(process.env.CCHUB_HOME!, 'bin', 'send-to-telegram'), 'utf8')).toMatch(/^#!\/bin\/sh\nexec "[A-Z]:\//);
    } finally {
      t.run('kill-server');
    }
  }, 120_000);
});
