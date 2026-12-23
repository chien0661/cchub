import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { transcriptDialogue } from './recap.js';

describe('transcriptDialogue', () => {
  it('keeps user prompts and Claude text, drops tool traffic, side chains and meta', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-recap-')), 't.jsonl');
    const lines = [
      { type: 'user', message: { content: 'deploy TASK-480 lên zenlab' } },
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Đang deploy.' }, { type: 'tool_use', name: 'Bash' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'huge output' }] } },
      { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'subagent chatter' }] } },
      { type: 'user', isMeta: true, message: { content: 'meta' } },
      { type: 'user', message: { content: '<command-name>/model</command-name>' } },
      { type: 'api-request', params: {} },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Xong: image v2 chạy.' }] } },
    ];
    fs.writeFileSync(f, 'partial line\n' + lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    expect(transcriptDialogue(f)).toBe('User: deploy TASK-480 lên zenlab\n\nClaude: Đang deploy.\n\nClaude: Xong: image v2 chạy.\n\n');
    expect(transcriptDialogue(f, 30).length).toBeLessThanOrEqual(30);
  });
});
