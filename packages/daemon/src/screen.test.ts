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

describe('mainPane', () => {
  it('keeps the dialog of the left pane and drops the side panel', async () => {
    const { mainPane } = await import('./screen.js');
    const screen = [
      '● Hỏi nốt bốn câu.                    │ TASK-663 — Nút Tải về Word',
      '  Ask  Quyền đọc gen ✔   Xoá hồ sơ    │ Việc này đã có nền sẵn',
      '  ❯ 1. Tự huỷ yêu cầu                 │ Hệ thống đã sinh được tệp Word',
      '    2. Không cho xoá                  │ Máy chủ đã có sẵn thư viện',
      '  ↑/↓ to navigate · enter to select   │ ↓ 20 more',
    ].join('\n');
    const out = mainPane(screen);
    expect(out).toContain('❯ 1. Tự huỷ yêu cầu');
    expect(out).not.toContain('TASK-663');
  });
});
