import { describe, expect, it } from 'vitest';
import { fileTooBig } from './telegram.js';

const MB = 1024 * 1024;
describe('fileTooBig', () => {
  it('stops files over 20 MB on api.telegram.org with a way out', () => {
    expect(fileTooBig(19 * MB, false, true)).toBeUndefined();
    expect(fileTooBig(undefined, false, false)).toBeUndefined();
    const why = fileTooBig(80 * MB, false, false)!;
    expect(why).toMatch(/80 MB.*20 MB/);
    expect(why).toMatch(/link/);
  });
  it('allows big files with a local Bot API server, within the hub link for other machines', () => {
    expect(fileTooBig(80 * MB, true, false)).toBeUndefined();
    expect(fileTooBig(80 * MB, true, true)).toBeUndefined();
    expect(fileTooBig(500 * MB, true, false)).toBeUndefined();
    expect(fileTooBig(500 * MB, true, true)).toMatch(/another machine/);
    expect(fileTooBig(2100 * MB, true, false)).toMatch(/2 GB/);
  });
});

import { sendError } from './telegram.js';
describe('sendError', () => {
  it('tells a hub timeout from a hung terminal', () => {
    expect(sendError('send: no answer in 30s', 'win-native')).toMatch(/may still arrive/);
    expect(sendError('tmux set-buffer failed: psmux did not answer in 8s', 'win-native')).toMatch(/NOT sent/);
    expect(sendError('boom', 'x')).toBe('❌ boom');
  });
});
