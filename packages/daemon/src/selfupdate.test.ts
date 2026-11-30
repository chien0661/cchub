import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatUpdate, selfUpdate } from './selfupdate.js';

const tmp = (p: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' }).trim();
const pkg = (build: string) => JSON.stringify({ name: 'x', version: '1.0.0', private: true, scripts: { build } });

function setup() {
  const base = tmp('cchub-upd-');
  const origin = path.join(base, 'origin.git'), dev = path.join(base, 'dev'), machine = path.join(base, 'machine');
  git(base, 'init', '-q', '--bare', '-b', 'master', origin);
  git(base, 'clone', '-q', origin, dev);
  fs.writeFileSync(path.join(dev, 'package.json'), pkg('node -e "require(\'fs\').writeFileSync(\'built.txt\', \'ok\')"'));
  fs.writeFileSync(path.join(dev, 'a.txt'), '1');
  git(dev, 'add', '.'); git(dev, 'commit', '-qm', 'first'); git(dev, 'push', '-q', 'origin', 'HEAD:master');
  git(base, 'clone', '-q', origin, machine);
  const push = (file: string, text: string, msg: string) => { fs.writeFileSync(path.join(dev, file), text); git(dev, 'commit', '-qam', msg); git(dev, 'push', '-q', 'origin', 'HEAD:master'); };
  return { dev, machine, push };
}

describe('selfUpdate', () => {
  it('reports up to date, then pulls + builds new commits (installing when package.json changed)', async () => {
    const h = setup();
    const same = await selfUpdate({ root: h.machine, restart: false });
    expect(same.error).toBeUndefined();
    expect(same.commits).toEqual([]);
    expect(formatUpdate({ ...same, machine: 'win' })).toMatch(/^✔ win: up to date/);

    h.push('a.txt', '2', 'change a');
    const r = await selfUpdate({ root: h.machine, restart: false });
    expect(r.error).toBeUndefined();
    expect(r.commits).toHaveLength(1);
    expect(r.installed).toBe(false);
    expect(fs.readFileSync(path.join(h.machine, 'built.txt'), 'utf8')).toBe('ok');
    expect(formatUpdate({ ...r, machine: 'win' })).toMatch(/✅ win: \w+ → \w+ \(1 commit\(s\)\)\n  • \w+ change a/);
  }, 60_000);

  it('rolls back when the new version does not build, and refuses local changes', async () => {
    const h = setup();
    const before = git(h.machine, 'rev-parse', '--short', 'HEAD');
    h.push('package.json', pkg('node -e "process.exit(1)"'), 'broken build');
    const r = await selfUpdate({ root: h.machine, restart: false });
    expect(r.error).toMatch(/build of \w+ failed, rolled back to/);
    expect(git(h.machine, 'rev-parse', '--short', 'HEAD')).toBe(before);

    fs.writeFileSync(path.join(h.machine, 'a.txt'), 'local edit');
    const dirty = await selfUpdate({ root: h.machine, restart: false });
    expect(dirty.error).toMatch(/local changes/);
    expect(formatUpdate({ ...dirty, machine: 'zbook' })).toMatch(/^❌ zbook: local changes/);
  }, 60_000);

  it('auto mode quietly skips a checkout someone works in (other branch or local changes)', async () => {
    const h = setup();
    h.push('a.txt', '2', 'change a');
    fs.writeFileSync(path.join(h.machine, 'a.txt'), 'local edit');
    expect(await selfUpdate({ root: h.machine, restart: false, auto: true })).toEqual({ skipped: 'local changes' });
    git(h.machine, 'checkout', '-q', 'a.txt');
    git(h.machine, 'checkout', '-q', '-b', 'feature');
    expect(await selfUpdate({ root: h.machine, restart: false, auto: true })).toEqual({ skipped: 'on branch feature' });
    git(h.machine, 'checkout', '-q', 'master');
    const r = await selfUpdate({ root: h.machine, restart: false, auto: true });
    expect(r.commits).toHaveLength(1);
  }, 60_000);

  it('force stashes local changes and goes back to master', async () => {
    const h = setup();
    h.push('a.txt', '2', 'change a');
    git(h.machine, 'checkout', '-q', '-b', 'feature');
    fs.writeFileSync(path.join(h.machine, 'a.txt'), 'local edit');
    const r = await selfUpdate({ root: h.machine, restart: false, force: true });
    expect(r.error).toBeUndefined();
    expect(r.commits).toHaveLength(1);
    expect(r.forced).toEqual(['local changes stashed (git stash list)', 'switched feature → master']);
    expect(fs.readFileSync(path.join(h.machine, 'a.txt'), 'utf8')).toBe('2');
    expect(git(h.machine, 'stash', 'list')).toMatch(/cchub upgrade force .* \(was on feature\)/);
    expect(formatUpdate({ ...r, machine: 'win' })).toMatch(/⚠ switched feature → master$/);
  }, 60_000);
});
