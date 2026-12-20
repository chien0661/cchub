/**
 * Friendly replies: a small, fast Claude (headless `claude -p`, no tools, no settings) rewrites a
 * session's final reply for someone reading it on a phone. The original stays one tap away, and
 * anything unexpected (timeout, error, odd output) falls back to the original.
 */
import { spawn } from 'node:child_process';

export const FRIENDLY_PROMPT = `You rewrite a coding agent's reply so the person reading it on a phone (Telegram) understands it at a glance. You only rewrite; you have no other context.

Output Telegram-friendly Markdown in the same language as the reply:
- Start with one line saying the outcome or where things stand.
- Then the essentials as short bullets; group by topic with a bold label when there are several topics.
- If the reply asks the reader something or needs them to act, end with a "👉" section (its label in the reply's language, e.g. "👉 Cần bạn:" / "👉 Needs you:") listing each question or action plainly, with the options when there are any.
- No tables. No headings bigger than bold text. No code blocks except for commands the reader must run.

Keep every fact the reader needs: numbers, results, URLs, file names, commands, accounts and passwords, decisions, open questions. Copy URLs, commands and identifiers exactly. Never add information, guesses or advice that is not in the reply. Drop internal detail the reader does not need (tool names, process ids, the agent's own scratch files) unless the reply asks the reader to use it. Shorter than the original when possible, never much longer. Output only the rewritten reply.`;

/** Replies shorter than this (and without a table) are already easy to read. */
export const FRIENDLY_MIN = 500;

export function worthRewriting(text: string): boolean {
  return text.length >= FRIENDLY_MIN || /^\s*\|.*\|\s*$/m.test(text);
}

/** Every URL in the original must survive the rewrite (they are what the reader taps). */
export function keepsLinks(original: string, rewritten: string): boolean {
  const urls = original.match(/https?:\/\/[^\s)<>`|*]+/g) ?? [];
  return urls.every((u) => rewritten.includes(u.replace(/[.,;:]+$/, '')));
}

export interface FriendlyOptions { command: string; model: string; timeoutMs?: number }

export function rewriteReply(text: string, opts: FriendlyOptions): Promise<string | undefined> {
  return runText(FRIENDLY_PROMPT, text, opts, (r) => r.length > 20 && r.length < text.length * 1.5 + 200 && keepsLinks(text, r));
}

/** Headless Claude with no tools, no settings, no session: `system` applied to `text`; undefined on anything odd. */
export function runText(system: string, text: string, opts: FriendlyOptions, sane: (r: string) => boolean = (r) => r.length > 0): Promise<string | undefined> {
  return new Promise((resolve) => {
    const args = ['-p', '--model', opts.model, '--tools', '', '--strict-mcp-config', '--setting-sources', '',
      '--disable-slash-commands', '--no-session-persistence', '--system-prompt', system];
    let done = false;
    const finish = (r: string | undefined) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    let child: ReturnType<typeof spawn>;
    try {
      // own process group, so a timeout also stops anything it started
      child = spawn(opts.command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], detached: true, env: { ...process.env, CCHUB_SESSION: '' } });
    } catch { return resolve(undefined); }
    const timer = setTimeout(() => {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      finish(undefined);
    }, opts.timeoutMs ?? 60_000);
    const out: Buffer[] = [];
    child.stdout!.on('data', (c: Buffer) => out.push(c));
    child.on('error', () => finish(undefined));
    child.on('close', (code) => {
      const r = Buffer.concat(out).toString('utf8').trim();
      finish(code === 0 && sane(r) ? r : undefined);
    });
    child.stdin!.on('error', () => {});
    child.stdin!.end(text);
  });
}

/** At most `n` rewrites at once; the rest wait their turn (replies keep their order per session). */
export function limiter(n: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((r) => queue.push(r));
    active++;
    try { return await fn(); } finally { active--; queue.shift()?.(); }
  };
}
