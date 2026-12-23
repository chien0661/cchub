/** Claude Code's own version on a machine, and `claude update` run from Telegram or the hourly round. */
import { execFile } from 'node:child_process';
import { loadConfig } from '@cchub/core';

export interface ClaudeUpdateResult { machine?: string; before?: string; after?: string; output?: string; error?: string }

const run = (cmd: string, args: string[], timeout: number) => new Promise<{ out: string; err?: string }>((resolve) => {
  execFile(cmd, args, { encoding: 'utf8', timeout, windowsHide: true }, (e, stdout, stderr) => {
    const out = `${stdout ?? ''}${stderr ?? ''}`.trim();
    resolve({ out, err: e ? (out || e.message) : undefined });
  });
});

/** "2.1.357" from `claude --version`. */
export function parseClaudeVersion(text: string): string | undefined {
  return text.match(/\b(\d+\.\d+\.\d+)\b/)?.[1];
}

export async function claudeVersion(claude = loadConfig().claudeCommand): Promise<string | undefined> {
  return parseClaudeVersion((await run(claude, ['--version'], 30_000)).out);
}

/** Run `claude update`; running sessions keep the old version until they restart (/reload). */
export async function claudeUpdate(claude = loadConfig().claudeCommand): Promise<ClaudeUpdateResult> {
  const before = await claudeVersion(claude);
  const r = await run(claude, ['update'], 5 * 60_000);
  const after = await claudeVersion(claude);
  const output = r.out.split('\n').map((l) => l.trim()).filter(Boolean).slice(-4).join('\n').slice(0, 600);
  if (r.err && before === after) return { before, after, error: output || r.err };
  return { before, after, output };
}

export function formatClaudeUpdate(r: ClaudeUpdateResult): string {
  if (r.error) return `❌ ${r.machine}: ${r.error}`;
  if (r.before && r.after && r.before !== r.after) return `⬆️ ${r.machine}: Claude Code ${r.before} → ${r.after}`;
  return `✅ ${r.machine}: Claude Code ${r.after ?? '?'} is the latest`;
}
