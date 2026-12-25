import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { codedAnswer, questionText, questionsOverview, typedAnswer } from './telegram.js';
import { questionContext } from './recap.js';

describe('answers typed in a topic', () => {
  it('reads Q codes', () => {
    expect(codedAnswer('Q2: allow')).toEqual({ code: 'Q2', rest: 'allow' });
    expect(codedAnswer('q1 2')).toEqual({ code: 'Q1', rest: '2' });
    expect(codedAnswer('Q3-giữ nháp')).toEqual({ code: 'Q3', rest: 'giữ nháp' });
    expect(codedAnswer('Quá tốt')).toBeUndefined();
    expect(codedAnswer('Q2')).toBeUndefined();
  });
  it('turns option numbers into the options', () => {
    const o = ['Giữ nháp', 'Bỏ nháp', 'Khác'];
    expect(typedAnswer('2', o, false)).toBe('Bỏ nháp');
    expect(typedAnswer('1,3', o, true)).toBe('Giữ nháp, Khác');
    expect(typedAnswer('1,3', o, false)).toBe('1,3'); // single choice: not a pick
    expect(typedAnswer('7', o, false)).toBe('7');
    expect(typedAnswer('làm cái thứ 2 nhưng nhỏ hơn', o, false)).toBe('làm cái thứ 2 nhưng nhỏ hơn');
  });
});

describe('question messages', () => {
  it('put the context first and list a set up front', () => {
    const q = { question: 'Keep drafts?', header: 'Drafts', options: [{ label: 'Keep' }, { label: 'Drop' }] };
    const t = questionText(q, 'Q1 · ', '💬 Claude: the editor saves drafts today');
    expect(t.indexOf('💬 Claude')).toBe(0);
    expect(t).toContain('❓ Q1 · [Drafts] Keep drafts?');
    const o = questionsOverview([q, { question: 'Which color?' }], '💬 Claude: x');
    expect(o).toContain('2 questions');
    expect(o).toContain('1. [Drafts] Keep drafts?');
    expect(o).toContain('2. Which color?');
  });
});

describe('long questions', () => {
  it('stay under the Telegram limit and keep every option', () => {
    const q = { question: 'Q? '.repeat(300), options: Array.from({ length: 4 }, (_, i) => ({ label: `Option ${i + 1}`, description: 'detail '.repeat(150) })) };
    const t = questionText(q, 'Q1 · ', 'context '.repeat(1000));
    expect(t.length).toBeLessThanOrEqual(3800);
    for (let i = 1; i <= 4; i++) expect(t).toContain(`${i}. Option ${i}`);
    expect(t).toContain('Tap an option');
    const short = questionText({ question: 'Ok?', options: [{ label: 'Yes' }] }, '', 'context '.repeat(1000));
    expect(short.length).toBeLessThanOrEqual(3800);
    expect(short.endsWith('Tap an option, or type its number or your own answer.')).toBe(true);
  });
});

describe('questionContext', () => {
  it('ignores injected entries such as background task notices', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qc-')), 't.jsonl');
    const line = (o: object) => JSON.stringify(o) + '\n';
    fs.writeFileSync(f,
      line({ type: 'user', message: { content: 'chạy tiếp đi' } }) +
      line({ type: 'assistant', message: { content: [{ type: 'text', text: 'TASK-020 có 4 câu cần bạn chốt.' }] } }) +
      line({ type: 'user', message: { content: '<task-notification> <task-id>a1</task-id> done' } }) +
      line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Agent xong. Câu đầu tiên về nháp.' }] } }));
    const c = questionContext(f);
    expect(c).toContain('🗣 You: chạy tiếp đi');
    expect(c).toContain('TASK-020 có 4 câu');
    expect(c).toContain('Câu đầu tiên về nháp');
    expect(c).not.toContain('task-notification');
  });

  it('takes what Claude said in the current turn and the prompt that started it', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qc-')), 't.jsonl');
    const line = (o: object) => JSON.stringify(o) + '\n';
    fs.writeFileSync(f,
      line({ type: 'user', message: { content: 'old prompt' } }) +
      line({ type: 'assistant', message: { content: [{ type: 'text', text: 'old answer' }] } }) +
      line({ type: 'user', message: { content: 'thêm trang đăng nhập' } }) +
      line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Có hai cách làm: A dùng OTP, B dùng mật khẩu.' }, { type: 'tool_use', name: 'AskUserQuestion' }] } }) +
      line({ type: 'user', isSidechain: true, message: { content: 'subagent noise' } }) +
      line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }));
    const c = questionContext(f);
    expect(c).toContain('🗣 You: thêm trang đăng nhập');
    expect(c).toContain('💬 Claude: Có hai cách làm');
    expect(c).not.toContain('old answer');
    expect(questionContext('/nope.jsonl')).toBe('');
  });
});

describe('questionContext with messages from other sessions', () => {
  it('labels a peer message instead of calling it the user, and skips subagent reports', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { questionContext } = await import('./recap.js');
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qc-')), 't.jsonl');
    const e = (type: string, text: string) => JSON.stringify({ type, message: { role: type, content: text } });
    fs.writeFileSync(f, [
      e('user', 'làm báo cáo ADN đi'),
      e('assistant', 'Đang làm.'),
      e('user', 'Another Claude session sent a message:\n<agent-message from="claude-c69e5d">\nCần xuất Word cho phiếu kết quả\n</agent-message>'),
      e('user', 'Another Claude session sent a message:\n<agent-message from="a5ffb9dd">\n[Subagent hand-back] report text\n</agent-message>'),
      e('assistant', 'Trước khi làm, tôi cần anh chọn định dạng.'),
    ].join('\n'));
    const ctx = questionContext(f);
    expect(ctx).toContain('🗣 You (earlier): làm báo cáo ADN đi');
    expect(ctx).toContain('📨 From session claude-c69e5d: Cần xuất Word cho phiếu kết quả');
    expect(ctx).not.toContain('Subagent');
    expect(ctx).toContain('💬 Claude: Trước khi làm, tôi cần anh chọn định dạng.');
  });
});
