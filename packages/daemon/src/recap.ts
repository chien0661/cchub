/**
 * /recap: what a long session is about, where it stands and what it waits for, so the important bits do
 * not scroll away in the topic. Built from the conversation transcript (user prompts and Claude's text,
 * no tool output) by a small headless Claude on the session's machine.
 */
import fs from 'node:fs';
import { runText } from './friendly.js';

export const RECAP_PROMPT = `You get the tail of a conversation between a person and a coding agent (Claude Code), as "User:" and "Claude:" turns. Write a recap the person reads on a phone (Telegram) to catch up after the important parts scrolled away.

Output Telegram-friendly Markdown in the language the person writes in:
- First line: the goal of the work in one sentence.
- "Status": where things stand now (done, in progress, blocked), short bullets.
- "Decisions": what was decided or agreed, with the key facts (names, numbers, versions, URLs, commands) copied exactly.
- "👉 Needs you": open questions or actions waiting for the person, each with its options; write "nothing" in the person's language if none.
- "Next": what the agent will do next, if said.
No tables, no headings bigger than bold text. Never invent anything that is not in the conversation. At most about 25 lines. Output only the recap.`;

/** User prompts and Claude's text from a transcript (JSONL), oldest first, cut to the last `maxChars`. */
export function transcriptDialogue(file: string, maxChars = 40_000): string {
  const fd = fs.openSync(file, 'r');
  let raw: string;
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 8 * 1024 * 1024); // the tail is enough; transcripts get large
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    raw = buf.toString('utf8');
  } finally { fs.closeSync(fd); }
  const turns: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line.startsWith('{')) continue;
    let d: any;
    try { d = JSON.parse(line); } catch { continue; }
    if ((d.type !== 'user' && d.type !== 'assistant') || d.isSidechain || d.isMeta) continue;
    const c = d.message?.content;
    const text = typeof c === 'string' ? c
      : Array.isArray(c) ? c.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n') : '';
    const t = text.trim();
    if (!t || /^<(command-|local-command|system-reminder)/.test(t)) continue;
    turns.push(`${d.type === 'user' ? 'User' : 'Claude'}: ${t.length > 4000 ? `${t.slice(0, 2000)}\n…\n${t.slice(-1500)}` : t}`);
  }
  let out = '';
  for (let i = turns.length - 1; i >= 0 && out.length < maxChars; i--) out = `${turns[i]}\n\n${out}`;
  return out.length > maxChars ? out.slice(out.length - maxChars) : out;
}

/**
 * What Claude wrote in the current turn before it stopped to ask (the explanation a question refers to),
 * plus the user's prompt that started the turn. Empty when the transcript has nothing usable.
 */
export function questionContext(file: string | undefined, maxChars = 900): string {
  if (!file) return '';
  let raw: string;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 2 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      raw = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
  let prompt = '';
  let said: string[] = [];
  let lastSaid = '';
  let from = ''; // the turn was started by another session's message, not by the user
  for (const line of raw.split('\n')) {
    if (!line.startsWith('{')) continue;
    let d: any;
    try { d = JSON.parse(line); } catch { continue; }
    if ((d.type !== 'user' && d.type !== 'assistant') || d.isSidechain || d.isMeta) continue;
    const c = d.message?.content;
    const text = (typeof c === 'string' ? c
      : Array.isArray(c) ? c.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n') : '').trim();
    if (!text) continue;
    // injected entries (task notifications, hook context, commands, reminders) are not the user's words
    if (/^<[a-z][\w-]*[\s>]/i.test(text)) continue;
    if (d.type === 'user') {
      // a message from another Claude session (agent-bridge, SendMessage) or a subagent's report
      const peer = /^Another Claude session sent a message:\s*<agent-message from="?([^">]*)"?>\s*([\s\S]*?)(<\/agent-message>|$)/i.exec(text);
      if (peer) {
        if (/^\[Subagent hand-back\]/i.test(peer[2].trim())) continue; // a subagent's report: Claude's own work
        from = `${peer[1] || 'another session'}: ${peer[2].trim()}`;
      } else { prompt = text; from = ''; }
      said = []; // a new turn
    } else { said.push(text); lastSaid = text; }
  }
  // the newest paragraphs that fit: the explanation right before the question matters most
  const paras = (said.length ? said.join('\n\n') : lastSaid).split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
  let ctx = '';
  for (let i = paras.length - 1; i >= 0; i--) {
    const next = ctx ? `${paras[i]}\n\n${ctx}` : paras[i];
    if (next.length > maxChars) { if (!ctx) ctx = `…${paras[i].slice(paras[i].length - maxChars)}`; else ctx = `…\n\n${ctx}`; break; }
    ctx = next;
  }
  const p = prompt.replace(/\s+/g, ' ').trim();
  const f = from.replace(/\s+/g, ' ').trim();
  return [
    p ? `🗣 You${f ? ' (earlier)' : ''}: ${p.length > 200 ? `${p.slice(0, 200)}…` : p}` : '',
    f ? `📨 From session ${f.length > 220 ? `${f.slice(0, 220)}…` : f}` : '',
    ctx ? `💬 Claude: ${ctx}` : '',
  ].filter(Boolean).join('\n');
}

export async function recapTranscript(file: string | undefined, command: string, model = 'haiku'): Promise<string> {
  if (!file || !fs.existsSync(file)) throw new Error('no conversation yet (send Claude a message first)');
  const dialogue = transcriptDialogue(file);
  if (!dialogue.trim()) throw new Error('nothing to recap yet');
  const r = await runText(RECAP_PROMPT, dialogue, { command, model, timeoutMs: 120_000 }, (x) => x.length > 20);
  if (!r) throw new Error('could not write the recap (timeout or error); try again');
  return r;
}
