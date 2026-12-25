import { describe, expect, it } from 'vitest';
import { tidyScreen } from './screen.js';

describe('tidyScreen', () => {
  it('shows side-by-side panes one after the other, without the divider', () => {
    const screen = [
      '☐ Định dạng  ☐ Ký duyệt  ✔ Submit',
      '',
      'Tệp Word nên trình bày thế nào?',
      '',
      '❯ 1. Giống hệt bản PDF hiện có          │ Bản Word sao y bản PDF: cùng bố cục, cùng',
      '  2. Trình bày khác                     │ font, cùng bảng. Người dùng sửa trực tiếp',
      '  3. Chỉ vá giao diện, ghi tài liệu     │ trong Word rồi xuất lại.',
      '                                        │',
      '                                        │ Ưu: quen thuộc. Nhược: khó tự động hoá.',
      '',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n');
    const out = tidyScreen(screen);
    expect(out).not.toContain('│');
    const [left, right] = out.split('┈┈┈┈┈┈┈┈');
    expect(left).toContain('❯ 1. Giống hệt bản PDF hiện có\n  2. Trình bày khác');
    expect(left).toContain('Enter to select');
    // the preview pane's wrapped lines are joined back into a sentence
    expect(right).toContain('Bản Word sao y bản PDF: cùng bố cục, cùng font, cùng bảng.');
    expect(right).toContain('Ưu: quen thuộc.');
  });

  it('drops box borders and rules, keeps options on their own lines', () => {
    const screen = [
      '╭──────────────────────────────────────╮',
      '│ Do you want to proceed?              │',
      '│ ❯ 1. Yes                             │',
      '│   2. No                              │',
      '╰──────────────────────────────────────╯',
      '────────────────────────────────────────',
    ].join('\n');
    expect(tidyScreen(screen)).toBe('Do you want to proceed?\n❯ 1. Yes\n  2. No');
  });
});
