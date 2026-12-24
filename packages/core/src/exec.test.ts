import { describe, expect, it } from 'vitest';
import { run } from './exec.js';

describe('run', () => {
  it('gives up on a hung command instead of blocking for good', () => {
    const t = Date.now();
    const r = run(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 300 });
    expect(Date.now() - t).toBeLessThan(5000);
    expect(r.code).toBe(124);
    expect(r.stderr).toMatch(/did not answer in/);
  });
});
