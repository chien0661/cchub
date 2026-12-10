import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { authLoginCode, authLoginStart, authStatus, loginUrl } from './authlogin.js';

const haveTmux = spawnSync('tmux', ['-V']).status === 0;

function fakeClaude(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-auth-'));
  const f = path.join(dir, 'claude');
  fs.writeFileSync(f, `#!/bin/sh
if [ "$2" = status ]; then
  if [ -f ${dir}/ok ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","email":"a@b.c","loginExpiresAt":"2099-01-01T00:00:00Z"}'; else echo '{"loggedIn":false}'; fi
  exit 0
fi
echo "If the browser didn't open, visit:"
echo "https://claude.ai/oauth/authorize?code=true&state=xyz"
printf "Paste code here if prompted > "
read code
if [ "$code" = good#code ]; then touch ${dir}/ok; echo "Login successful."; exit 0; fi
echo "Invalid code"; exit 1
`, { mode: 0o755 });
  return f;
}

describe('claude sign-in from Telegram', () => {
  it('finds the sign-in URL', () => {
    expect(loginUrl('visit:\nhttps://claude.ai/oauth/authorize?a=1&b=2   \nPaste')).toBe('https://claude.ai/oauth/authorize?a=1&b=2');
    expect(loginUrl('nothing here')).toBeUndefined();
  });
  it.skipIf(!haveTmux)('runs claude auth login in tmux, returns the URL and types the code', async () => {
    const claude = fakeClaude();
    expect(authStatus(claude).loggedIn).toBe(false);
    const start = await authLoginStart(claude, 10_000);
    expect(start.url).toBe('https://claude.ai/oauth/authorize?code=true&state=xyz');
    const r = await authLoginCode('good#code', claude, 10_000);
    expect(r.ok).toBe(true);
    expect(r.status?.expiresAt).toBe('2099-01-01T00:00:00Z');
    await authLoginStart(claude, 10_000);
    const bad = await authLoginCode('nope', claude, 10_000);
    expect(bad.ok).toBe(false);
    expect(bad.screen).toContain('Invalid code');
    expect((await authLoginCode('x', claude, 1000)).screen).toContain('No sign-in in progress');
  }, 30_000);
});
