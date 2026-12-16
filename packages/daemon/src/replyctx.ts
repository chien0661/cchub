/**
 * Telegram replies: when the user replies to (or quotes) an earlier message, Claude gets only the
 * new text unless we pass the replied-to message along. This turns the reply into a quoted block
 * in front of the user's text, and names any image/file in it so the hub can attach it too.
 */

export const MAX_QUOTE = 3000;

export interface ReplyMedia { fileId: string; name: string; kind: 'image' | 'file'; size?: number }
export interface ReplyContext { header: string; quote: string; media?: ReplyMedia }

/** Minimal shape of the Telegram Message fields we read (grammy's Message fits it). */
interface Msg {
  message_id: number;
  message_thread_id?: number;
  text?: string;
  caption?: string;
  from?: { is_bot?: boolean; first_name?: string };
  forum_topic_created?: unknown;
  photo?: { file_id: string; file_size?: number }[];
  document?: { file_id: string; file_name?: string; file_size?: number };
  video?: unknown; voice?: unknown; audio?: unknown; sticker?: unknown;
  reply_to_message?: Msg;
  quote?: { text: string };
}

function clip(text: string, max = MAX_QUOTE): string {
  if (text.length <= max) return text;
  const half = Math.floor((max - 20) / 2);
  return `${text.slice(0, half)}\n[… ${text.length - 2 * half} chars cut …]\n${text.slice(-half)}`;
}

/** What the user replied to, or undefined for a plain message (incl. the implicit reply to a forum topic's root). */
export function replyContext(msg: Msg): ReplyContext | undefined {
  const r = msg.reply_to_message;
  if (!r) return undefined;
  // in forum topics every message "replies" to the topic-creation message
  if (r.forum_topic_created || (msg.message_thread_id && r.message_id === msg.message_thread_id)) return undefined;
  const who = r.from?.is_bot ? 'an earlier message from the bot (Claude or cchub)' : 'an earlier message from the user';
  const picked = msg.quote?.text?.trim();
  const body = (picked || r.text || r.caption || '').trim();
  let media: ReplyMedia | undefined;
  if (r.photo?.length) {
    const p = r.photo[r.photo.length - 1];
    media = { fileId: p.file_id, name: 'replied-photo.jpg', kind: 'image', size: p.file_size };
  } else if (r.document) {
    media = { fileId: r.document.file_id, name: r.document.file_name ?? 'replied-file', kind: 'file', size: r.document.file_size };
  }
  const other = r.video ? '(a video)' : r.voice || r.audio ? '(an audio message)' : r.sticker ? '(a sticker)' : '';
  if (!body && !media && !other) return undefined;
  const header = `[Replying to ${picked ? 'this part of ' : ''}${who}:]`;
  return { header, quote: clip(body || other), media };
}

/** The text sent to Claude: quoted context, a note about attached media, then the user's text. */
export function withReply(text: string, ctx: ReplyContext | undefined, savedMedia?: string): string {
  if (!ctx) return text;
  const lines = [ctx.header];
  if (ctx.quote) lines.push(ctx.quote.split('\n').map((l) => `> ${l}`).join('\n'));
  if (ctx.media) {
    lines.push(savedMedia
      ? `[That message had ${ctx.media.kind === 'image' ? 'an image' : 'a file'}: ${savedMedia} — read it with the Read tool]`
      : `[That message had ${ctx.media.kind === 'image' ? 'an image' : 'a file'} that could not be fetched]`);
  }
  return `${lines.join('\n')}\n\n${text}`;
}
