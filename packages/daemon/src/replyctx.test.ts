import { describe, expect, it } from 'vitest';
import { MAX_QUOTE, replyContext, withReply } from './replyctx.js';

const bot = { is_bot: true, first_name: 'AI Agent' };
const user = { is_bot: false, first_name: 'A' };

describe('reply context', () => {
  it('plain message and the implicit forum-topic reply add nothing', () => {
    expect(replyContext({ message_id: 5, text: 'hi' })).toBeUndefined();
    expect(replyContext({ message_id: 5, message_thread_id: 3, text: 'hi', reply_to_message: { message_id: 3, forum_topic_created: {} } })).toBeUndefined();
    expect(replyContext({ message_id: 5, message_thread_id: 3, text: 'hi', reply_to_message: { message_id: 3, text: 'x' } })).toBeUndefined();
  });

  it('quotes the replied bot message before the user text', () => {
    const rc = replyContext({ message_id: 9, message_thread_id: 3, text: 'làm cái 2 đi', reply_to_message: { message_id: 7, from: bot, text: 'Chọn:\n1. A\n2. B' } });
    const out = withReply('làm cái 2 đi', rc);
    expect(out).toBe('[Replying to an earlier message from the bot (Claude or cchub):]\n> Chọn:\n> 1. A\n> 2. B\n\nlàm cái 2 đi');
  });

  it('uses the selected quote when the user quoted part of the message', () => {
    const rc = replyContext({ message_id: 9, text: 'sửa chỗ này', quote: { text: '2. B' }, reply_to_message: { message_id: 7, from: user, text: 'long\n2. B\nmore' } });
    expect(withReply('sửa chỗ này', rc)).toMatch(/^\[Replying to this part of an earlier message from the user:\]\n> 2\. B\n\nsửa chỗ này$/);
  });

  it('names a replied image, attached or not', () => {
    const rc = replyContext({ message_id: 9, text: 'lỗi này', reply_to_message: { message_id: 7, from: user, caption: 'màn hình', photo: [{ file_id: 's' }, { file_id: 'big', file_size: 10 }] } })!;
    expect(rc.media).toMatchObject({ fileId: 'big', kind: 'image' });
    expect(withReply('lỗi này', rc, '/up/p.jpg')).toContain('[That message had an image: /up/p.jpg — read it with the Read tool]');
    expect(withReply('lỗi này', rc)).toContain('could not be fetched');
  });

  it('clips very long replied messages', () => {
    const rc = replyContext({ message_id: 9, text: 'x', reply_to_message: { message_id: 7, from: bot, text: 'a'.repeat(10000) } })!;
    expect(rc.quote.length).toBeLessThanOrEqual(MAX_QUOTE + 40);
    expect(rc.quote).toContain('chars cut');
  });
});
