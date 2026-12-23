import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeUpdate, formatClaudeUpdate, parseClaudeVersion } from './claudeupdate.js';

/** A fake `claude`: --version prints the version in a file; update bumps it (or fails). */
function fakeClaude(start: string, mode: 'bump' | 'same' | 'fail') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-cc-'));
  const ver = path.join(dir, 'v');
  fs.writeFileSync(ver, start);
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "$(cat ${ver}) (Claude Code)"; exit 0; fi
if [ "$1" = "update" ]; then
  ${mode === 'bump' ? `echo "Updating..."; echo "2.2.0" > ${ver}; echo "Successfully updated to 2.2.0"` : mode === 'same' ? 'echo "Claude Code is up to date (2.1.0)"' : 'echo "network error" >&2; exit 1'}
fi
`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

describe('claude update', () => {
  it('parses the version', () => {
    expect(parseClaudeVersion('2.1.357 (Claude Code)')).toBe('2.1.357');
    expect(parseClaudeVersion('nothing')).toBeUndefined();
  });
  it.skipIf(process.platform === 'win32')('reports an update, no change, and a failure', async () => {
    const up = await claudeUpdate(fakeClaude('2.1.0', 'bump'));
    expect(up).toMatchObject({ before: '2.1.0', after: '2.2.0' });
    expect(formatClaudeUpdate({ ...up, machine: 'zbook' })).toBe('⬆️ zbook: Claude Code 2.1.0 → 2.2.0');
    const same = await claudeUpdate(fakeClaude('2.1.0', 'same'));
    expect(formatClaudeUpdate({ ...same, machine: 'win' })).toBe('✅ win: Claude Code 2.1.0 is the latest');
    const bad = await claudeUpdate(fakeClaude('2.1.0', 'fail'));
    expect(bad.error).toMatch(/network error/);
  });
});
