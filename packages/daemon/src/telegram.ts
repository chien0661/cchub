/**
 * Telegram bridge: one bot, one forum supergroup, one topic per Claude session.
 *  - text in a session topic  -> typed into that Claude session
 *  - Claude's final reply     -> posted in the topic
 *  - permission requests      -> Allow / Deny buttons (falls back to the terminal on timeout)
 *  - AskUserQuestion          -> one message per question with a button per option (or a text reply)
 *  - files from the session    -> photos / videos / documents in the topic (send-to-telegram, /get)
 * Only users in config.telegram.allowedUsers are obeyed.
 * Sessions may live on this machine or on nodes connected to the hub (see nodes.ts).
 */
import { mainPane, tidyScreen } from './screen.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { Bot, InlineKeyboard, InputFile, type CommandContext, type Context } from 'grammy';
import { ipv4Agent, normalizeMode, normalizeModel, MODEL_ALIASES, MODEL_VERSIONS, modelLabel, PERMISSION_MODES, questionTimeout, loadConfig, paths, readJson, saveConfig, writeJson, type HubConfig, type Session } from '@cchub/core';
import { describeTool, dialogOnScreen, dialogText, needsUser, TRUST_MSG, type PermissionDecision } from './manager.js';
import { keyOf, splitKey, type Fleet, type FSession, type NodeApi, type ProjectInfo } from './nodes.js';
import { chunkMarkdown, mdToTelegramHtml } from './tgformat.js';
import { formatAlert, formatUsage, usageAlerts, type PlanUsage } from './usage.js';
import { formatResources, type Resources } from './resources.js';
import { reloadBlocker, reloadSession } from './reload.js';
import { formatUpdate, noticeFile, scheduleRestart } from './selfupdate.js';
import { autoUpdateRound } from './autoupdate.js';
import { formatClaudeUpdate, type ClaudeUpdateResult } from './claudeupdate.js';
import type { AuthStatus } from './authlogin.js';
import { formatTaskDetail, formatTaskList, formatTaskSummary, parseTaskArgs, STATUS_ICON, taskIdOfCommand } from './taskview.js';
import { MirrorCoalescer, peerLine, type BoardInfo, type PeerInfo } from './bridge.js';
import { limiter, rewriteReply, worthRewriting } from './friendly.js';
import { replyContext, withReply } from './replyctx.js';
import { uiLoginLink } from './ui.js';
import { MAX_CAPTION, planDelivery, type DeliveryResult, type OutFile, type OutKind, type OutMessage } from './outbox.js';

type Log = (...a: unknown[]) => void;

interface TgState {
  topics: Record<string, number>;
  /** Rewrite long replies for the phone (default on). */
  friendly?: boolean;
  /** topics with easy-to-read replies on while they are off everywhere */
  easy?: string[];
  /** Session keys whose replies are posted as written. */
  plain?: string[];
  /** Mirror messages between sessions into topics (default on); false = everywhere off. */
  peers?: boolean;
  /** Session keys whose topic does not get the mirror. */
  quiet?: string[];
  /** Default permission mode per project, "<machine>:<project>" -> mode, used when the bot starts a session. */
  projectModes?: Record<string, string>;
  /** Session key -> lostAt already reported, so a kill is announced once (also across restarts). */
  lost?: Record<string, string>;
}
const stateFile = () => path.join(paths.home, 'telegram.json');
/** Topic keys are "<machine>:<id>"; older state used bare ids for this machine. */
function loadState(localMachine: string): TgState {
  const st = readJson<TgState>(stateFile(), { topics: {} });
  for (const k of Object.keys(st.topics)) {
    if (!k.includes(':')) { st.topics[`${localMachine}:${k}`] = st.topics[k]; delete st.topics[k]; }
  }
  return st;
}
const saveState = (s: TgState) => writeJson(stateFile(), s);

/** One question of an AskUserQuestion tool call. */
export interface Question { question: string; header?: string; multiSelect?: boolean; options?: { label: string; description?: string }[] }
interface QuestionState { key: string; sig: string; options: string[]; multi: boolean; selected: Set<number>; messageId?: number; answer: (a: string | undefined) => void; close: (note: string) => void }

/** A typed answer to a question: option numbers ("2", "1,3") pick those options, anything else is a free answer. */
export function typedAnswer(text: string, options: string[], multi: boolean): string {
  const t = text.trim();
  const nums = /^\d+(\s*[,;\s]\s*\d+)*$/.test(t) ? t.split(/[,;\s]+/).map(Number) : [];
  if (nums.length && nums.every((n) => n >= 1 && n <= options.length) && (multi || nums.length === 1)) return [...new Set(nums)].sort((a, b) => a - b).map((n) => options[n - 1]).join(', ');
  return t;
}

/** "Q2: allow" / "q1 2" -> code and the rest. */
export function codedAnswer(text: string): { code: string; rest: string } | undefined {
  const m = /^\s*[Qq](\d{1,3})\s*[:.)\-–]?\s+([\s\S]+)$/.exec(text) ?? /^\s*[Qq](\d{1,3})\s*[:.)\-–]\s*([\s\S]+)$/.exec(text);
  return m ? { code: `Q${m[1]}`, rest: m[2].trim() } : undefined;
}

/** Identifies a request so a retry of the same one (same tool, same input) can replace the old message. */
export function requestSig(tool: string, input: unknown): string {
  return crypto.createHash('sha1').update(tool + '\0' + JSON.stringify(input ?? null)).digest('hex');
}

/** Room for one message: Telegram allows 4096 characters; keep space for the "waiting: Q1, Q2" line. */
export const QUESTION_ROOM = 3800;
/** Shorten the context (never the question or its options) so the whole message fits. */
export function fitContext(context: string, room: number): string {
  if (!context || room < 80) return '';
  return context.length <= room ? context : `${context.slice(0, room - 1)}…`;
}

export function questionText(q: Question, prefix = '', context = ''): string {
  let opts = (q.options ?? []).map((o, j) => `${j + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`).join('\n');
  const hint = q.multiSelect ? 'Tap the options you want, then ✅ Done. Or type the numbers (1,3) or your own answer.' : 'Tap an option, or type its number or your own answer.';
  let head = `❓ ${prefix}${q.header ? `[${q.header}] ` : ''}${q.question}`;
  if (head.length + opts.length + hint.length + 4 > QUESTION_ROOM) { // huge: shorten descriptions first, then the question
    opts = (q.options ?? []).map((o, j) => `${j + 1}. ${o.label}${o.description ? ` — ${o.description.slice(0, 160)}` : ''}`).join('\n').slice(0, 2400);
    head = head.slice(0, Math.max(200, QUESTION_ROOM - opts.length - hint.length - 6));
  }
  const body = `${head}\n\n${opts}\n\n${hint}`;
  const ctx = fitContext(context, QUESTION_ROOM - body.length - 2);
  return ctx ? `${ctx}\n\n${body}` : body;
}

/** The list of all questions of a set, sent before the first one. */
export function questionsOverview(qs: Question[], context = '', codes: string[] = []): string {
  const list = qs.map((q, i) => `${codes[i] ?? `${i + 1}.`} ${q.header ? `[${q.header}] ` : ''}${q.question.length > 300 ? `${q.question.slice(0, 300)}…` : q.question}`).join('\n').slice(0, 2600);
  const body = `📋 Claude has ${qs.length} questions for you; they come one at a time below:\n${list}`;
  const ctx = fitContext(context, QUESTION_ROOM - body.length - 2);
  return ctx ? `${ctx}\n\n${body}` : body;
}

function questionKeyboard(id: string, st: QuestionState): InlineKeyboard {
  const kb = new InlineKeyboard();
  st.options.forEach((o, j) => kb.text(`${st.multi ? (st.selected.has(j) ? '☑ ' : '☐ ') : ''}${j + 1}. ${o}`.slice(0, 64), `q:${id}:${j}`).row());
  if (st.multi) kb.text('✅ Done', `q:${id}:done`);
  kb.text('↩ Terminal', `q:${id}:term`);
  return kb;
}

const MAX = 3900;
const ICON: Record<Session['status'], string> = { starting: '⏳', idle: '🟢', working: '🔵', waiting: '🟠', exited: '⚫' };

/** Split long text on line boundaries into Telegram-sized chunks. */
export function chunk(text: string, max = MAX): string[] {
  const out: string[] = [];
  let cur = '';
  for (const line of text.split('\n')) {
    if (line.length > max) {
      if (cur) { out.push(cur); cur = ''; }
      for (let i = 0; i < line.length; i += max) out.push(line.slice(i, i + max));
      continue;
    }
    if (cur.length + line.length + 1 > max) { out.push(cur); cur = line; }
    else cur = cur ? `${cur}\n${line}` : line;
  }
  if (cur) out.push(cur);
  return out;
}

export { dialogOnScreen } from './manager.js';

/** Shown when typing "/" (or the Menu button) in every chat. */
export const BOT_COMMANDS = [
  { command: 'menu', description: '📋 All commands as buttons' },
  { command: 'sessions', description: 'List sessions and their state' },
  { command: 'new', description: 'Start Claude: /new [machine:]<project> [wt] [mode=plan] [model=opus]' },
  { command: 'usage', description: 'Claude plan usage (5h / week)' },
  { command: 'ui', description: '🌐 Web UI login link (machines, tokens, sessions)' },
  { command: 'login', description: 'Claude sign-in: status, or /login [machine] to sign in again' },
  { command: 'upgrade', description: 'Upgrade cchub everywhere (git pull, build, restart) · /upgrade force' },
  { command: 'claudeupdate', description: 'Update Claude Code on every machine · /claudeupdate <machine>' },
  { command: 'res', description: 'CPU, RAM and disk of every machine' },
  { command: 'tasks', description: 'Tasks of this project (or all projects), grouped by status' },
  { command: 'projmode', description: 'Default permission mode for new sessions of this project' },
  { command: 'compact', description: 'Compact this session\'s context: /compact [focus]' },
  { command: 'screen', description: 'Terminal screen of this session [lines]' },
  { command: 'status', description: 'State of this session' },
  { command: 'esc', description: 'Interrupt Claude (Esc)' },
  { command: 'keys', description: 'Send keys: /keys Down Enter' },
  { command: 'get', description: 'Send me a file: /get <path> [doc]' },
  { command: 'friendly', description: 'Easy-to-read replies on/off (here or everywhere)' },
  { command: 'peers', description: 'Sessions of this project; /peers on|off = show their chat' },
  { command: 'board', description: 'Sessions of this project and what they have claimed' },
  { command: 'unmute', description: 'Resume session-to-session nudges: /unmute <id>' },
  { command: 'mute', description: 'Stop session-to-session nudges: /mute <id> [minutes]' },
  { command: 'trust', description: 'Answer Yes to "trust this folder"' },
  { command: 'resume', description: 'Restart an exited session' },
  { command: 'mode', description: 'Permission mode: /mode bypass|acceptEdits|auto|plan|default' },
  { command: 'model', description: 'Model of this session: /model opus|sonnet|haiku|fable|default' },
  { command: 'recap', description: 'Catch up: goal, status, decisions, what needs you (pinned)' },
  { command: 'pending', description: 'Open questions/approvals waiting for you, with links' },
  { command: 'reload', description: 'Restart Claude on the same conversation (reload skills/plugins/MCP)' },
  { command: 'kill', description: 'End this session' },
  { command: 'projects', description: 'Registered projects' },
  { command: 'machines', description: 'Connected machines' },
  { command: 'adopt', description: 'Take over a Claude running in a terminal' },
  { command: 'libsync', description: 'Pull the shared library everywhere' },
  { command: 'whoami', description: 'Your Telegram user id' },
  { command: 'bind', description: 'Use this forum group for topics' },
  { command: 'help', description: 'Help' },
];

export const HELP = `CCHub bot
  /menu — every command as buttons (session controls inside a topic)
In the General topic:
  /machines — connected machines
  /usage — Claude plan usage (5h session, week) on every machine — works in any topic
  /login — Claude sign-in state of every machine; /login <machine> (or in a session topic: that machine) signs in again: open the link, then send the code here
  /res — CPU, RAM, swap and disk use of every machine — works in any topic
  /ui — one-time login link to the web UI (open it with Tailscale on)
  /upgrade — upgrade cchub on every machine (git pull, build, restart the daemon; sessions keep running)
  /upgrade force — same, but a checkout with local changes or on another branch is stashed and switched to master
  /claudeupdate [machine] — update Claude Code itself (claude update) on every machine; also runs with the hourly auto update
    (also runs by itself every hour on machines with no busy session; telegram.autoUpdate in config.json = minutes, 0 = off)
  /libsync — pull the shared library on every machine
  /projects — registered projects (all machines)
  /sessions — sessions and their state
  /new [machine:]<project> [wt] [mode=default|auto|plan|acceptEdits] [model=opus|sonnet|haiku|fable] — start Claude (wt = git worktree)
In a session topic:
  just type — sent to Claude
  /screen [lines] — current terminal screen
  /compact [focus] — compact Claude's context (when it is idle)
  /esc — interrupt (Esc)     /keys <k…> — raw keys (e.g. /keys Down Enter)
  /trust — answer Yes to "trust this folder"
  /peers [on|off] — sessions of this project; show or hide their messages to each other
  /board — peers plus the files and resources they have claimed
  /mute <id> [minutes] — stop nudges between sessions (0 = unmute)
  /unmute <id> — resume them, also after the loop guard paused a pair
  /get <path> [doc] — send me a file from the session (photo/video inline; doc = as a file)
In General:
  /adopt — Claude sessions running in normal terminals; take one over so it runs here (and in tmux)
  /resume — restart an exited session   /kill — end it
  /mode [bypass|acceptEdits|auto|plan|default] — switch permission mode (restarts on the same conversation)
  /model [opus|sonnet|haiku|fable|default] — switch this session's model (restarts on the same conversation)
  /recap — short catch-up of a long session (goal, status, decisions, what needs you), pinned at the top
  /pending — questions and approvals still waiting for you, with links (open ones are also pinned)
  Answering: tap the buttons, or type — "2" picks option 2, "Q2: allow" / "Q3: 1,3" answers that request, a reply to a question answers it. Open ones move back to the bottom when newer messages push them up.
  /tasks [project] [all|done|todo|<status>|bug|high] [by type|priority] — tasks grouped by status; tap an id to change status or start a session on it
  /projmode [mode|off] — default mode for new sessions of this project (also: /projmode machine:project mode)
  /reload — Claude quits and resumes the same conversation, loading skills/plugins/MCP again (when idle)
Setup:
  /whoami — your Telegram user id
  /bind — use this forum group for session topics`;

/** /peers listing. `self` marks the session of the topic it is typed in. */
export function peersText(list: PeerInfo[], self?: string): string {
  if (!list.length) return 'No sessions here yet.';
  return list.map((p) => `${p.id ? ICON[p.status ?? 'idle'] : '🔌'} ${p.name}${p.id === self ? ' (this one)' : ''}${p.title ? ` · ${p.title}` : ''}${p.label && p.label !== p.title ? ` — ${p.label}` : ''}${p.muted ? ' 🔇' : ''}${p.id && !p.alive ? ' (bridge not started)' : ''}`).join('\n');
}

/** /board: peers, then claims grouped by owner (owner = session title when it is a CCHub session). At most `max` claims are listed. */
export function boardText(b: BoardInfo, self?: string, max = 50): string {
  const hhmm = (iso: string) => { const d = new Date(iso); return isNaN(+d) ? iso : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  if (!b.claims.length) return `${peersText(b.peers, self)}\n\nClaims\nNo claims.`;
  const shown = b.claims.slice(0, max);
  const lines: string[] = [];
  for (const owner of new Set(shown.map((c) => c.owner))) {
    const mine = shown.filter((c) => c.owner === owner);
    const first = mine[0];
    lines.push(`🔒 ${first.ownerTitle ? `${first.ownerTitle} (${owner})` : owner}${first.task ? ` · ${first.task.slice(0, 60)}` : ''} · until ${hhmm(first.expires)}`);
    for (const c of mine) lines.push(`   ${c.path.slice(0, 80)}${c.task && c.task !== first.task ? ` · ${c.task.slice(0, 60)}` : ''}`);
  }
  if (b.claims.length > max) lines.push(`…and ${b.claims.length - max} more (cchub board for all)`);
  return `${peersText(b.peers, self)}\n\nClaims\n${lines.join('\n')}`;
}

/** Bots on api.telegram.org cannot download larger files. */
/** A failed send, said so the user knows whether to send again. */
export function sendError(msg: string, machine: string): string {
  if (/no answer in \d+s/.test(msg)) return `⚠ ${machine} did not answer in time. Your message may still arrive: check with /screen before sending it again.`;
  if (/did not answer in \d+s/.test(msg)) return `⚠ The terminal (tmux/psmux) on ${machine} is not responding, so your message was NOT sent. Try again in a moment; if it keeps failing, /reload the session.`;
  return `❌ ${msg}`;
}

export const CLOUD_MAX_DOWNLOAD = 20 * 1024 * 1024;
/** A local Bot API server downloads up to 2 GB; files to another machine also cross the hub link. */
export const LOCAL_MAX_DOWNLOAD = 2000 * 1024 * 1024;
export const REMOTE_MAX_UPLOAD = 180 * 1024 * 1024; // base64 inside the 256 MB link frame

/** Why a file of `size` bytes cannot reach the session, or undefined when it can. */
export function fileTooBig(size: number | undefined, local: boolean, remote: boolean): string | undefined {
  if (!size) return undefined;
  const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
  if (!local && size > CLOUD_MAX_DOWNLOAD) {
    return `File is ${mb(size)}: Telegram lets bots download at most 20 MB. Options:\n`
      + '• send a download link (Google Drive, OneDrive…) and ask Claude to fetch it\n'
      + '• split it (7-Zip "split to volumes" 19M) and send the parts\n'
      + '• or set up a local Telegram Bot API server on the hub for files up to 2 GB (README: "File lớn hơn 20 MB").';
  }
  if (size > LOCAL_MAX_DOWNLOAD) return `File is ${mb(size)}: over the 2 GB limit for bots.`;
  if (remote && size > REMOTE_MAX_UPLOAD) return `File is ${mb(size)}: too big to pass to another machine through the hub (max ${mb(REMOTE_MAX_UPLOAD)}). Send a download link instead.`;
  return undefined;
}

/** Download a Telegram file (over IPv4) into memory; the session's machine stores it. */
async function downloadFile(bot: Bot, token: string, fileId: string, name?: string): Promise<{ name: string; data: Buffer }> {
  const tg = loadConfig().telegram;
  const f = await bot.api.getFile(fileId);
  if (!f.file_path) throw new Error('Telegram did not return a file path (files over 20 MB cannot be downloaded by bots)');
  if (path.isAbsolute(f.file_path)) {
    // local Bot API server (--local): the file is already on this machine
    const p = tg.apiFiles && f.file_path.startsWith(tg.apiFiles.from) ? tg.apiFiles.to + f.file_path.slice(tg.apiFiles.from.length) : f.file_path;
    return { name: name ?? path.basename(p), data: await fs.promises.readFile(p) };
  }
  const root = (tg.apiRoot ?? 'https://api.telegram.org').replace(/\/$/, '');
  const url = `${root}/file/bot${token}/${f.file_path}`;
  const get = url.startsWith('https:') ? https.get : http.get;
  const data = await new Promise<Buffer>((resolve, reject) => {
    get(url, url.startsWith('https:') ? { agent: ipv4Agent } : {}, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`download failed: HTTP ${res.statusCode}`)); }
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => resolve(Buffer.concat(parts)));
      res.on('error', reject);
    }).on('error', reject);
  });
  return { name: name ?? path.basename(f.file_path), data };
}

/** Topic warning for a second process on a CCHub session's conversation. */
export const dupText = (pid: number, where: string) => `⚠ This conversation is also open outside CCHub (pid ${pid}, ${where}). Two copies write the same history.`;
/** Callback data dup:<machine>:<id>:<pid> (≤ 64 bytes; parsed from the right). */
const dupTokens = new Map<string, { machine: string; id: string; pid: number }>();
/** Callback data stays within Telegram's 64 bytes: a long machine name goes through a short in-memory key. */
export function dupData(machine: string, id: string, pid: number): string {
  const direct = `dup:${machine}:${id}:${pid}`;
  if (Buffer.byteLength(direct) <= 64) return direct;
  const key = `~${pid}-${id}`;
  dupTokens.set(key, { machine, id, pid });
  if (dupTokens.size > 200) dupTokens.delete(dupTokens.keys().next().value!);
  return `dup:${key}`;
}
export const dupKeyboard = (machine: string, id: string, pid: number) => new InlineKeyboard().text('🛑 Stop the outside copy', dupData(machine, id, pid));
export function parseDupData(rest: string): { machine: string; id: string; pid: number } | undefined {
  if (rest.startsWith('~')) return dupTokens.get(rest);
  const i = rest.lastIndexOf(':');
  const pid = Number(rest.slice(i + 1));
  const { machine, id } = splitKey(rest.slice(0, i));
  return i > 0 && Number.isInteger(pid) && pid > 0 && machine && id ? { machine, id, pid } : undefined;
}

function ago(iso?: string): string {
  if (!iso) return 'never';
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
}

/** Pull Claude's latest narration line and the spinner/elapsed line out of a screen capture. */
export function progressFromScreen(screen: string): { note?: string; elapsed?: string } {
  const lines = screen.split('\n').map((l) => l.trim()).filter(Boolean);
  let note: string | undefined;
  let elapsed: string | undefined;
  for (const l of lines) {
    // "● Some narration" but not tool calls like "● Bash(...)" / "● Read 1 file"
    if (/^● /.test(l) && !/^● [A-Z][A-Za-z]+(\(|\s\d)/.test(l)) note = l.slice(2).replace(/\s*·\s*summary$/, '');
    const m = /^[^\w\s❯⎿│─]\s+\S.*?\((\d+[hms][^·)]*)/.exec(l);
    if (m && /…/.test(l)) elapsed = m[1].trim();
  }
  return { note, elapsed };
}

export async function startTelegram(cfg: HubConfig, fleet: Fleet, log: Log): Promise<Bot> {
  // node-fetch (used by grammY on Node) accepts an agent: force IPv4, see core/net.ts
  const apiRoot = cfg.telegram.apiRoot?.replace(/\/$/, '');
  const bot = new Bot(cfg.telegram.token!, { client: { ...(apiRoot ? { apiRoot } : {}), baseFetchConfig: { ...(apiRoot?.startsWith('http:') ? {} : { agent: ipv4Agent }), compress: true } as any } });
  const me = await bot.api.getMe();
  const state = loadState(fleet.localMachine);
  saveState(state);
  const pending = new Map<string, { key: string; sig: string; resolve: (d: PermissionDecision | undefined) => void; close: (note: string) => void; messageId?: number; label: string }>();
  /** Open AskUserQuestion questions; answer(undefined) hands the question back to the terminal. */
  const questions = new Map<string, QuestionState>();
  const waitingOnTelegram = (key: string) => [...pending.values(), ...questions.values()].some((p) => p.key === key);
  const GONE = '↩ Closed: Claude is no longer waiting for this (answered in the terminal, cancelled, or the connection dropped and it was asked again).';
  const AGAIN = '↪ Asked again below (the connection to the session was interrupted). Answer the new message.';
  /** Close open requests of a session (all, or only those with signature `sig`) without answering them. */
  function closeRequests(key: string, note: string, sig?: string): void {
    for (const r of [...pending.values(), ...questions.values()]) if (r.key === key && (sig === undefined || r.sig === sig)) r.close(note);
  }

  /** Open requests by topic: numbered Q1, Q2… and kept at the bottom of the topic. */
  interface OpenReq { id: string; s: FSession; key: string; code: string; at: number; render: () => { text: string; kb: InlineKeyboard }; msg: () => number | undefined; setMsg: (m: number) => void; typed: (text: string) => string | undefined }
  const openReqs = new Map<string, OpenReq>();
  const codeCounter = new Map<string, number>();
  const openIn = (key: string) => [...openReqs.values()].filter((r) => r.key === key).sort((a, b) => a.at - b.at);
  const lastCodeAt = new Map<string, number>();
  /** Q1, Q2…: back to Q1 only after the topic had nothing open for 10 minutes (a question set keeps counting). */
  function newCode(key: string): string {
    if (!openIn(key).length && Date.now() - (lastCodeAt.get(key) ?? 0) > 10 * 60_000) codeCounter.set(key, 0);
    const n = (codeCounter.get(key) ?? 0) + 1;
    codeCounter.set(key, n);
    lastCodeAt.set(key, Date.now());
    return `Q${n}`;
  }
  /** "⏳ Waiting: Q1, Q2" when more than one request is open in the topic. */
  const waitingLine = (key: string) => { const l = openIn(key); return l.length > 1 ? `\n\n⏳ Waiting for you here: ${l.map((r) => r.code).join(', ')}. Answer by tapping, or type "${l[l.length - 1].code}: …".` : ''; };
  /** Ids of the bot's messages per topic (newest last), to tell whether an open request is still at the bottom. */
  const sentIn = new Map<number, number[]>();
  const reqMsgIds = new Set<number>();
  const repostTimers = new Map<number, { timer: NodeJS.Timeout; first: number }>();

  const allowed = (id?: number) => !!id && loadConfig().telegram.allowedUsers.includes(id);
  const chatId = () => loadConfig().telegram.chatId;
  const keyForThread = (thread?: number) => thread ? Object.entries(state.topics).find(([, t]) => t === thread)?.[0] : undefined;
  const sessionForThread = (thread?: number) => { const k = keyForThread(thread); return k ? fleet.find(k) : undefined; };
  const nodeOf = (s: FSession): NodeApi => fleet.node(s.machine);
  const label = (s: FSession) => (s.machine === fleet.localMachine ? '' : `[${s.machine}] `);

  const safe = async <T>(what: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try { return await fn(); } catch (e: any) { log(`telegram ${what}:`, e.description ?? e.message); return undefined; }
  };

  async function sendToSession(s: FSession, text: string, extra: Record<string, unknown> = {}) {
    const chat = chatId();
    const thread = state.topics[keyOf(s)];
    if (!chat || !thread) return undefined;
    return safe('send', () => bot.api.sendMessage(chat, text, { message_thread_id: thread, ...extra } as any));
  }
  /** Move a topic's open requests below newer messages: send a fresh copy, delete the old one. */
  async function repostOpen(key: string, thread: number, notify = false): Promise<void> {
    const list = openIn(key);
    if (!list.length) return;
    const ids = sentIn.get(thread) ?? [];
    const lastOther = Math.max(0, ...ids.filter((id) => !reqMsgIds.has(id)));
    const firstReq = Math.min(...list.map((r) => r.msg() ?? 0));
    if (!notify && firstReq > lastOther) return; // already the newest messages
    const chat = chatId();
    for (const r of list) {
      const old = r.msg();
      const { text, kb } = r.render();
      const m = await sendToSession(r.s, notify ? `⏰ Still waiting · ${text}` : text, { reply_markup: kb, disable_notification: !notify });
      if (!m || !openReqs.has(r.id)) { if (m && chat) void bot.api.deleteMessage(chat, m.message_id).catch(() => {}); continue; }
      reqMsgIds.add(m.message_id);
      r.setMsg(m.message_id);
      pin(m.message_id);
      if (old && chat) {
        unpin(old);
        reqMsgIds.delete(old);
        await bot.api.deleteMessage(chat, old).catch(() => bot.api.editMessageText(chat, old, `${text.split('\n')[0]}\n\n⬇ Moved down: answer the copy below.`).catch(() => {}));
      }
    }
  }
  /** After the bot posts in a topic with open requests, move them back to the bottom once the topic is quiet. */
  function scheduleRepost(thread: number): void {
    const key = keyForThread(thread);
    if (!key || !openIn(key).length) return;
    const t = repostTimers.get(thread);
    const first = t?.first ?? Date.now();
    if (t) clearTimeout(t.timer);
    const wait = Math.max(0, Math.min(8_000, first + 60_000 - Date.now())); // 8 s of quiet, at most a minute late
    const timer = setTimeout(() => { repostTimers.delete(thread); void repostOpen(key, thread).catch((e) => log('telegram repost:', e.message)); }, wait);
    timer.unref?.();
    repostTimers.set(thread, { timer, first });
  }
  bot.api.config.use(async (prev, method, payload, signal) => {
    const res = await prev(method, payload, signal);
    const thread = (payload as any)?.message_thread_id;
    if (res.ok && thread && /^send/.test(method) && method !== 'sendChatAction') {
      const r: any = res.result;
      const id = Array.isArray(r) ? r[r.length - 1]?.message_id : r?.message_id;
      if (id) {
        const l = sentIn.get(thread) ?? [];
        l.push(id);
        if (l.length > 50) l.splice(0, l.length - 50);
        sentIn.set(thread, l);
        // a request's own message is registered right after this returns: look again a tick later
        setImmediate(() => { if (!reqMsgIds.has(id)) scheduleRepost(thread); });
      }
    }
    return res;
  });

  /** Pinned messages stay at the top of the topic, so open questions do not scroll away (needs "Pin messages"). */
  const pin = (msgId: number | undefined) => { const c = chatId(); if (c && msgId) void bot.api.pinChatMessage(c, msgId, { disable_notification: true }).catch(() => {}); };
  const unpin = (msgId: number | undefined) => { const c = chatId(); if (c && msgId) void bot.api.unpinChatMessage(c, msgId).catch(() => {}); };
  /** Link to a message in a topic (private supergroup links). */
  const msgLink = (thread: number | undefined, msgId: number | undefined) => {
    const c = chatId();
    return c && msgId ? `https://t.me/c/${String(c).replace(/^-100/, '')}/${thread ? `${thread}/` : ''}${msgId}` : undefined;
  };

  /** `last` (e.g. buttons) goes on the final message only. */
  /** Post a long text in parts; returns the id of the first message sent. */
  async function postLong(s: FSession, text: string, prefix = '', extra: Record<string, unknown> = {}, last: Record<string, unknown> = {}): Promise<number | undefined> {
    const chat = chatId();
    const thread = state.topics[keyOf(s)];
    if (!chat || !thread) return;
    if (text.length > MAX * 4) {
      const d = await safe('document', () => bot.api.sendDocument(chat, new InputFile(Buffer.from(text), `reply-${s.id}.md`), { message_thread_id: thread, caption: `${prefix}(long reply attached)`, ...last }));
      return d?.message_id;
    }
    let first: number | undefined;
    // Markdown -> Telegram HTML; if Telegram rejects the HTML, the same part goes out as plain text
    const parts = chunkMarkdown(text, MAX);
    for (let i = 0; i < parts.length; i++) {
      const head = i === 0 ? prefix : '';
      const opts = i === parts.length - 1 ? { ...extra, ...last } : extra;
      const ok = await sendToSession(s, head + mdToTelegramHtml(parts[i]), { ...opts, parse_mode: 'HTML', link_preview_options: { is_disabled: true } })
        ?? await sendToSession(s, head + parts[i], opts);
      first ??= ok?.message_id;
    }
    return first;
  }

  const creating = new Map<string, Promise<number | undefined>>();
  async function ensureTopic(s: FSession): Promise<number | undefined> {
    const chat = chatId();
    const key = keyOf(s);
    if (!chat) return undefined;
    if (state.topics[key]) return state.topics[key];
    if (s.status === 'exited') return undefined;
    if (!creating.has(key)) {
      creating.set(key, (async () => {
        const t = await safe('createForumTopic', () => bot.api.createForumTopic(chat, `${label(s)}${s.project} · ${s.title}`.slice(0, 128)));
        if (!t) return undefined;
        state.topics[key] = t.message_thread_id;
        saveState(state);
        await sendToSession(s, `${ICON[s.status]} Session ${s.id} — ${s.project}${label(s) ? ` on ${s.machine}` : ''}\n${s.cwd}${s.worktree ? `\nbranch ${s.worktree.branch}` : ''}\n\nType here to talk to Claude. /screen /esc /kill`);
        return t.message_thread_id;
      })().finally(() => creating.delete(key)));
    }
    return creating.get(key);
  }

  // ---------- events from sessions ----------
  const lastStatus = new Map<string, Session['status']>();
  fleet.on('session', async (s) => {
    await ensureTopic(s);
    const prev = lastStatus.get(keyOf(s));
    lastStatus.set(keyOf(s), s.status);
    // Claude finished its turn or exited: nothing it asked can still be waiting
    if ((s.status === 'idle' || s.status === 'exited') && waitingOnTelegram(keyOf(s))) closeRequests(keyOf(s), GONE);
    if (s.status === 'exited' && s.lostAt) await reportLost(s);
    else if (prev && prev !== 'exited' && s.status === 'exited') await sendToSession(s, '⚫ Session exited. /resume to continue the conversation, /kill to close.');
    if (prev === 'exited' && s.status === 'starting') await sendToSession(s, '⏳ Resuming…');
  });
  /** A session killed from outside (usually systemd-oomd when RAM ran out): say so once, offer Resume. */
  async function reportLost(s: FSession): Promise<void> {
    const key = keyOf(s);
    if (!s.lostAt || state.lost?.[key] === s.lostAt || !state.topics[key]) return;
    (state.lost ??= {})[key] = s.lostAt;
    saveState(state);
    const at = new Date(s.lostAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    await sendToSession(s, `💥 Session was killed at ${at} without Claude exiting — usually ${s.machine} ran out of RAM. The conversation is saved; tap Resume to continue where it stopped.`,
      { reply_markup: new InlineKeyboard().text('▶️ Resume', `resume:${key}`) });
  }

  // ---------- progress while Claude works: typing indicator + one self-updating status message ----------
  const progress = new Map<string, { startedAt: number; lastEdit: number; messageId?: number; text?: string }>();
  const PROGRESS_EVERY = 120_000;
  let progressBusy = false;
  const progressTimer = setInterval(async () => {
    const chat = chatId();
    if (!chat || progressBusy) return;
    progressBusy = true;
    try { await progressTick(chat); } finally { progressBusy = false; }
  }, 5000);
  progressTimer.unref();
  async function progressTick(chat: number) {
    for (const s of fleet.all()) {
      const key = keyOf(s);
      const thread = state.topics[key];
      if (!thread) continue;
      // also catches sessions found dead when this daemon (re)started, before any status change event
      if (s.status === 'exited' && s.lostAt) void reportLost(s);
      if (s.status !== 'working' || !nodeOf(s).online) { progress.delete(key); continue; }
      let p = progress.get(key);
      if (!p) { p = { startedAt: Date.now(), lastEdit: Date.now() }; progress.set(key, p); }
      void bot.api.sendChatAction(chat, 'typing', { message_thread_id: thread }).catch(() => {});
      if (Date.now() - p.lastEdit < PROGRESS_EVERY) continue;
      p.lastEdit = Date.now();
      let info: { note?: string; elapsed?: string } = {};
      try { info = progressFromScreen(await nodeOf(s).screen(s.id, 40)); } catch { /* window gone / offline */ }
      const mins = Math.round((Date.now() - p.startedAt) / 60000);
      const text = `⏳ Working${info.elapsed ? ` (${info.elapsed})` : mins ? ` (${mins}m+)` : ''}${info.note ? `\n${info.note.slice(0, 500)}` : ''}\n/screen for details, /esc to interrupt`;
      if (text === p.text) continue;
      p.text = text;
      if (p.messageId) {
        const ok = await safe('edit progress', () => bot.api.editMessageText(chat, p!.messageId!, text));
        if (ok) continue;
      }
      const m = await sendToSession(s, text, { disable_notification: true });
      if (m) p.messageId = m.message_id;
    }
  }

  fleet.on('reply', (s, text) => {
    const p = progress.get(keyOf(s));
    progress.delete(keyOf(s));
    const chat = chatId();
    if (p?.messageId && chat) void safe('delete progress', () => bot.api.deleteMessage(chat, p.messageId!));
    // one chain per session so a quick reply never overtakes one being rewritten
    const key = keyOf(s);
    const next = (replyChain.get(key) ?? Promise.resolve()).then(() => postReply(s, text)).catch((e) => log('telegram reply:', e.message));
    replyChain.set(key, next);
    void next.then(() => { if (replyChain.get(key) === next) replyChain.delete(key); });
  });

  // ---------- messages between sessions (agent-bridge): one silent line in the topic of each side ----------
  const mirror = new MirrorCoalescer();
  let mirrorBlockedUntil = 0;
  /** Lowest priority: no retry. On a 429 mirror posts stop for the time Telegram asks, so replies and permission prompts get the budget. */
  async function mirrorPost(key: string, text: string) {
    const chat = chatId();
    const thread = state.topics[key];
    if (!chat || !thread || Date.now() < mirrorBlockedUntil) return;
    try { await bot.api.sendMessage(chat, text, { message_thread_id: thread, disable_notification: true } as any); }
    catch (e: any) {
      if (e.error_code === 429) mirrorBlockedUntil = Date.now() + (e.parameters?.retry_after ?? 30) * 1000;
      log('telegram mirror dropped:', e.description ?? e.message);
    }
  }
  const mirrorTimer = setInterval(() => { for (const [key, text] of mirror.due()) void mirrorPost(key, text); }, 5000);
  mirrorTimer.unref();
  // claims taken/released: one coalesced line per topic, never a post per claim
  fleet.on('claim-event', (machine, e) => {
    if (state.peers === false) return;
    for (const id of e.ids) {
      const key = `${machine}:${id}`;
      if (state.quiet?.includes(key) || !fleet.find(key)) continue;
      const out = mirror.add(key, e.line);
      if (out) void mirrorPost(key, out);
    }
  });
  // the same conversation open in a second process: tell the topic, offer to stop the outside copy
  fleet.on('duplicate', (machine, d) => {
    const s = fleet.find(`${machine}:${d.id}`);
    if (!s) return;
    void (async () => { // the topic may not exist yet or Telegram may fail: try again a few times
      for (let i = 0; i < 4; i++) {
        if (await sendToSession(s, dupText(d.pid, d.tty ?? d.cwd), { reply_markup: dupKeyboard(machine, d.id, d.pid) })) { log(`duplicate: ${machine}:${d.id} also open in pid ${d.pid}, warned`); return; }
        await new Promise((r) => setTimeout(r, 15_000));
      }
    })();
  });
  fleet.on('peer-message', (machine, m) => {
    if (m.notice) { // loop guard: always shown, with sound
      for (const id of new Set([m.fromId, ...m.toIds])) { const s = id && fleet.find(`${machine}:${id}`); if (s) void sendToSession(s, m.notice); }
      return;
    }
    if (state.peers === false) return;
    const line = peerLine(m);
    // the recipients' topics, plus one line in the sender's
    for (const id of new Set([m.fromId, ...m.toIds])) {
      const key = id && `${machine}:${id}`;
      if (!key || state.quiet?.includes(key) || !fleet.find(key)) continue;
      const out = mirror.add(key, line);
      if (out) void mirrorPost(key, out);
    }
  });

  // ---------- friendly replies: a small Claude rewrites long replies for the phone ----------
  const replyChain = new Map<string, Promise<void>>();
  const originals = new Map<string, { key: string; text: string }>();
  const rewriteSlot = limiter(2);
  // off by default: Claude's own words, exactly; /friendly turns the rewrite on (a topic or everywhere)
  const friendlyOn = (s: FSession) => !state.plain?.includes(keyOf(s)) && (state.friendly === true || !!state.easy?.includes(keyOf(s)));
  async function postReply(s: FSession, text: string): Promise<void> {
    if (!friendlyOn(s) || !worthRewriting(text)) { await postLong(s, text, '🤖 '); return; }
    const chat = chatId();
    const thread = state.topics[keyOf(s)];
    const typing = () => { if (chat && thread) void bot.api.sendChatAction(chat, 'typing', { message_thread_id: thread }).catch(() => {}); };
    typing();
    const tick = setInterval(typing, 4500);
    let r: string | undefined;
    try {
      r = await rewriteSlot(() => rewriteReply(text, { command: cfg.claudeCommand, model: cfg.telegram.friendlyModel ?? 'haiku' }));
    } finally { clearInterval(tick); }
    if (!r) { log(`friendly rewrite skipped for ${keyOf(s)}; posting the original`); await postLong(s, text, '🤖 '); return; }
    const id = crypto.randomBytes(5).toString('hex');
    originals.set(id, { key: keyOf(s), text });
    if (originals.size > 300) originals.delete(originals.keys().next().value!);
    await postLong(s, r, '🤖 ', {}, { reply_markup: new InlineKeyboard().text('📄 Full reply', `raw:${id}`) });
  }
  /** Buttons to answer a terminal dialog from the phone (same callbacks as /menu). */
  const dialogKeys = () => new InlineKeyboard()
    .text('🖥 Screen', 'm:screen').text('↵ Enter', 'k:Enter').text('⎋ Esc', 'k:Escape').row()
    .text('↑', 'k:Up').text('↓', 'k:Down').text('1', 'k:1').text('2', 'k:2').text('3', 'k:3').row()
    .text('␣ Space', 'k:Space').text('⇥ Tab', 'k:Tab').text('4', 'k:4').text('5', 'k:5');
  /** A remote control under /screen: keys go to the terminal, then the message shows the new screen. */
  const screenKeys = () => new InlineKeyboard()
    .text('↑', 'sk:Up').text('↓', 'sk:Down').text('←', 'sk:Left').text('→', 'sk:Right').row()
    .text('⇞ PgUp', 'sk:PageUp').text('⇟ PgDn', 'sk:PageDown').text('↵ Enter', 'sk:Enter').text('⎋ Esc', 'sk:Escape').row()
    .text('1', 'sk:1').text('2', 'sk:2').text('3', 'sk:3').text('4', 'sk:4').text('⇥ Tab', 'sk:Tab').text('␣', 'sk:Space').row()
    .text('🔄 Refresh', 'sk:refresh');
  const screenMessage = (id: string, screen: string) => {
    const open = dialogOnScreen(screen);
    // a dialog: show just the main pane, from the last thing Claude said, so the question is what you see
    let text = (open ? mainPane(screen) : tidyScreen(screen)) || '(empty)';
    if (open) { const at = text.lastIndexOf('\n● '); if (at > 0 && text.length - at < 3400) text = text.slice(at + 1); }
    if (text.length > 3400) text = `…${text.slice(text.length - 3400)}`;
    const dialog = open ? '🟠 Dialog open: ↑ ↓ pick · ← → other question · ↵ Enter confirm · ⎋ Esc close. (side panels hidden: /screen raw)' : 'Keys below go to the terminal; the screen refreshes after each one. To answer Claude, just type in this topic.';
    return `🖥 ${id} · ${new Date().toTimeString().slice(0, 8)}\n\n${text}\n\n${dialog}`;
  };
  const escHtml = (t: string) => t.slice(0, 3000).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
  const pre = (t: string) => `<pre>${t.slice(0, 3000).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!))}</pre>`;
  const lastNotice = new Map<string, { text: string; at: number }>();
  fleet.on('notification', async (s, n) => {
    if (n.type === 'trust_prompt') {
      await ensureTopic(s);
      await sendToSession(s, `🟠 ${TRUST_MSG}.\n${s.cwd}`, { reply_markup: new InlineKeyboard().text('✅ Trust', `trust:${keyOf(s)}`).text('🛑 Kill', `kill:${keyOf(s)}`) });
      return;
    }
    if (n.type === 'blocked') {
      await ensureTopic(s);
      const msg = String(n.message ?? '');
      const src = /rule from ([^)\n]+)\)?$/.exec(msg)?.[1] ?? '';
      const where = /shared project/.test(src) ? `.claude/settings.json of the project (cchub library: shared/settings.base.json)`
        : /local project/.test(src) ? '.claude/settings.local.json of the project'
        : /user/.test(src) ? '~/.claude/settings.json on that machine' : src;
      await sendToSession(s, `⛔ Claude was blocked by a deny rule:\n${pre(msg)}\nDeny rules apply in every mode, bypass too. The rule is in ${where} (permissions.deny). Remove it there, or run the command yourself.`, { parse_mode: 'HTML' });
      return;
    }
    if (n.type === 'bridge_down') {
      await ensureTopic(s);
      await sendToSession(s, `🔌 ${n.message}`, { reply_markup: new InlineKeyboard().text('🔄 Reload', 'm:reload') });
      return;
    }
    if (n.type === 'startup_dialog' || n.type === 'screen_dialog') {
      await ensureTopic(s);
      const head = n.type === 'startup_dialog' ? 'Claude is asking something before it starts' : 'Claude opened a dialog in the terminal';
      await sendToSession(s, `🟠 ${head}:\n\n${escHtml(String(n.message ?? ''))}\n\nPick with ↑ ↓ then ↵ Enter (or press the option number); ⎋ Esc closes it.`, { reply_markup: dialogKeys(), parse_mode: 'HTML' });
      return;
    }
    if (!needsUser(n.type, n.message)) return;
    // handled by the PermissionRequest / question buttons while they are open
    if (n.type === 'permission_prompt' && waitingOnTelegram(keyOf(s))) return;
    const text = n.type === 'permission_prompt' ? (s.waitingFor ?? n.message) : n.message;
    const prev = lastNotice.get(keyOf(s));
    if (prev && prev.text === text && Date.now() - prev.at < 10 * 60_000) return; // same dialog, already told
    lastNotice.set(keyOf(s), { text, at: Date.now() });
    await sendToSession(s, `🟠 ${text}\nClaude is waiting on a dialog in the terminal. Look with Screen, answer with the keys below, or type a reply.`, { reply_markup: dialogKeys() });
  });
  async function closeTopic(key: string) {
    const chat = chatId();
    const thread = state.topics[key];
    if (chat && thread) {
      await safe('send', () => bot.api.sendMessage(chat, '✖ Session closed.', { message_thread_id: thread }));
      await safe('closeForumTopic', () => bot.api.closeForumTopic(chat, thread));
    }
    delete state.topics[key];
    lastStatus.delete(key);
    saveState(state);
  }
  fleet.on('removed', (s) => closeTopic(keyOf(s)));

  // machines coming and going
  const offlineTimers = new Map<string, NodeJS.Timeout>();
  const announcedOffline = new Set<string>();
  fleet.on('machine', async (n) => {
    const chat = chatId();
    if (n.online) {
      clearTimeout(offlineTimers.get(n.machine));
      offlineTimers.delete(n.machine);
      if (announcedOffline.delete(n.machine) && chat) await safe('send', () => bot.api.sendMessage(chat, `🖥 ${n.machine} is back online.`));
      // sessions closed while the machine was away
      const live = new Set(n.sessions().map((s) => s.id));
      for (const key of Object.keys(state.topics)) {
        const k = splitKey(key);
        if (k.machine === n.machine && !live.has(k.id)) await closeTopic(key);
      }
    } else if (!offlineTimers.has(n.machine)) {
      // brief network blips are not worth a message
      offlineTimers.set(n.machine, setTimeout(async () => {
        offlineTimers.delete(n.machine);
        if (n.online || !chatId()) return;
        announcedOffline.add(n.machine);
        await safe('send', () => bot.api.sendMessage(chatId()!, `🖥 ${n.machine} went offline. Its sessions keep running there; they reconnect when it is back.`));
      }, 60_000));
    }
  });

  /**
   * Remind about an open request (reply to its message) after 1 h, then every 4 h, until stop() is called.
   * Answers wait up to a day, so a request seen once and forgotten would otherwise block the session silently.
   */
  function remindLater(s: FSession, messageId: () => number | undefined): () => void {
    let timer: NodeJS.Timeout;
    const tick = (delay: number) => {
      timer = setTimeout(() => {
        const thread = state.topics[keyOf(s)];
        const id = messageId();
        if (thread) void repostOpen(keyOf(s), thread, true).catch(() => {});
        else void sendToSession(s, '⏰ Claude is still waiting for your answer above.', id ? { reply_parameters: { message_id: id, allow_sending_without_reply: true } } : {});
        tick(4 * 3600_000);
      }, delay);
      timer.unref();
    };
    tick(3600_000);
    return () => clearTimeout(timer);
  }

  // ---------- remote permission approvals ----------
  fleet.permissionHandler = (s, tool, input, signal, context) => {
    if (!chatId() || !state.topics[keyOf(s)]) return Promise.resolve(undefined);
    if (signal?.aborted) return Promise.resolve(undefined);
    // the same request again (Claude's hook retried after a daemon restart): the old message is dead
    const sig = requestSig(tool, input);
    closeRequests(keyOf(s), AGAIN, sig);
    if (tool === 'AskUserQuestion' && Array.isArray(input?.questions) && input.questions.length) return askQuestions(s, input, sig, signal, context);
    return askPermission(s, tool, input, sig, signal);
  };

  /** Ask each question in turn; all answered -> allow with { questions, answers }, else back to the terminal. */
  async function askQuestions(s: FSession, input: any, sig: string, signal?: AbortSignal, context?: string): Promise<PermissionDecision | undefined> {
    const qs: Question[] = input.questions;
    const deadline = Date.now() + questionTimeout(loadConfig()) * 1000; // per question set, longer than Allow/Deny: questions need thought
    const answers: Record<string, string> = {};
    // several questions: list them all first (with what Claude said), then ask one by one
    const codes = qs.map(() => newCode(keyOf(s))); // the set's codes up front, so the list and the questions match
    if (qs.length > 1) await sendToSession(s, questionsOverview(qs, context ?? '', codes), { disable_notification: true });
    for (const [i, q] of qs.entries()) {
      if (signal?.aborted) return undefined;
      const a = await askQuestion(s, q, qs.length > 1 ? `(${i + 1}/${qs.length}) ` : '', deadline, sig, signal, qs.length > 1 ? '' : context ?? '', codes[i]);
      if (a === undefined) return undefined;
      answers[q.question] = a;
    }
    return { behavior: 'allow', updatedInput: { ...input, answers } };
  }

  function askQuestion(s: FSession, q: Question, prefix: string, deadline: number, sig: string, signal?: AbortSignal, context = '', code = newCode(keyOf(s))): Promise<string | undefined> {
    return new Promise((resolve) => {
      const id = crypto.randomBytes(4).toString('hex');
      const text = questionText(q, `${code} · ${prefix}`, context);
      const finish = (a: string | undefined, note: string) => {
        const st = questions.get(id);
        if (!st) return;
        questions.delete(id);
        openReqs.delete(id);
        if (st.messageId) reqMsgIds.delete(st.messageId);
        clearTimeout(timer);
        stopReminder();
        signal?.removeEventListener('abort', onAbort);
        unpin(st.messageId);
        resolve(a);
        if (st.messageId) void safe('edit', () => bot.api.editMessageText(chatId()!, st.messageId!, `${text}\n\n${note}`));
      };
      const timer = setTimeout(() => finish(undefined, '⌛ No answer in time — asked in the terminal instead.'), Math.max(1000, deadline - Date.now()));
      let stopReminder = () => {};
      const onAbort = () => finish(undefined, GONE);
      signal?.addEventListener('abort', onAbort, { once: true });
      const st: QuestionState = {
        key: keyOf(s),
        sig,
        close: (note) => finish(undefined, note),
        options: (q.options ?? []).map((o) => String(o.label)),
        multi: !!q.multiSelect,
        selected: new Set(),
        answer: (a) => finish(a, a === undefined ? '↩ Answer it in the terminal.' : `✅ ${a}`),
      };
      questions.set(id, st);
      openReqs.set(id, {
        id, s, key: st.key, code, at: Date.now(),
        render: () => ({ text: `${text}${waitingLine(st.key)}`, kb: questionKeyboard(id, st) }),
        msg: () => st.messageId,
        setMsg: (m) => { st.messageId = m; },
        typed: (t) => { st.answer(typedAnswer(t, st.options, st.multi)); return undefined; },
      });
      stopReminder = remindLater(s, () => st.messageId);
      void sendToSession(s, `${text}${waitingLine(st.key)}`, { reply_markup: questionKeyboard(id, st) }).then((m) => { if (m && questions.get(id)) { st.messageId = m.message_id; reqMsgIds.add(m.message_id); pin(m.message_id); } });
    });
  }

  function askPermission(s: FSession, tool: string, input: any, sig: string, signal?: AbortSignal) { return new Promise<PermissionDecision | undefined>((resolve) => {
    const id = crypto.randomBytes(4).toString('hex');
    const label = tool === 'ExitPlanMode' && typeof input?.plan === 'string'
      ? `ExitPlanMode — approve this plan?\n\n${input.plan.length > 3500 ? input.plan.slice(0, 3500) + '…' : input.plan}`
      : describeTool(tool, input);
    const timeoutSec = loadConfig().telegram.permissionTimeout;
    const timer = setTimeout(() => finish(undefined, '⌛ No answer in time — asked in the terminal instead.'), timeoutSec * 1000);
    const stopReminder = remindLater(s, () => pending.get(id)?.messageId);
    const finish = (d: PermissionDecision | undefined, note: string) => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      openReqs.delete(id);
      if (p.messageId) reqMsgIds.delete(p.messageId);
      clearTimeout(timer);
      stopReminder();
      signal?.removeEventListener('abort', onAbort);
      unpin(p.messageId);
      resolve(d);
      if (p.messageId) void safe('edit', () => bot.api.editMessageText(chatId()!, p.messageId!, `${p.label}\n\n${note}`));
    };
    const onAbort = () => finish(undefined, GONE);
    signal?.addEventListener('abort', onAbort, { once: true });
    const code = newCode(keyOf(s));
    pending.set(id, { key: keyOf(s), sig, close: (note) => finish(undefined, note), resolve: (d) => finish(d, d === undefined ? '🖥 Answer it in the terminal.' : d.behavior === 'allow' ? '✅ Allowed' : '❌ Denied'), label: `🔐 ${code} · ${label}` });
    const kb = () => new InlineKeyboard().text('✅ Allow', `perm:${id}:allow`).text('❌ Deny', `perm:${id}:deny`).text('🖥 Terminal', `perm:${id}:term`);
    openReqs.set(id, {
      id, s, key: keyOf(s), code, at: Date.now(),
      render: () => ({ text: `🔐 ${code} · ${label}${waitingLine(keyOf(s))}`, kb: kb() }),
      msg: () => pending.get(id)?.messageId,
      setMsg: (m) => { const p = pending.get(id); if (p) p.messageId = m; },
      typed: (t) => {
        const p = pending.get(id);
        if (!p) return undefined;
        if (/^(allow|ok|yes|y|có|co|được|duoc|đồng ý|dong y|✅)$/i.test(t.trim())) { p.resolve({ behavior: 'allow' }); return undefined; }
        if (/^(deny|no|n|không|khong|từ chối|tu choi|❌)$/i.test(t.trim())) { p.resolve({ behavior: 'deny', message: 'Denied from Telegram' }); return undefined; }
        return `${code} is a permission request: answer "${code}: allow" or "${code}: deny".`;
      },
    });
    void sendToSession(s, `🔐 ${code} · ${label}${waitingLine(keyOf(s))}`, { reply_markup: kb() })
      .then((m) => { const p = pending.get(id); if (p && m) { p.messageId = m.message_id; reqMsgIds.add(m.message_id); pin(m.message_id); } });
  }); }

  // ---------- files from sessions (send-to-telegram, /get) ----------
  const asInput = (f: OutFile) => new InputFile(f.data ? Buffer.from(f.data, 'base64') : f.path!, f.name);
  async function sendFile(chat: number, thread: number, f: OutFile, caption: string | undefined, silent: boolean): Promise<OutKind> {
    const base = { message_thread_id: thread, caption, disable_notification: silent };
    const as = async (kind: OutKind) => {
      if (kind === 'photo') await bot.api.sendPhoto(chat, asInput(f), base);
      else if (kind === 'video') await bot.api.sendVideo(chat, asInput(f), { ...base, supports_streaming: true });
      else if (kind === 'animation') await bot.api.sendAnimation(chat, asInput(f), base);
      else if (kind === 'audio') await bot.api.sendAudio(chat, asInput(f), base);
      else await bot.api.sendDocument(chat, asInput(f), base);
    };
    try { await as(f.kind); return f.kind; } catch (e) {
      // e.g. a tall full-page screenshot (PHOTO_INVALID_DIMENSIONS): still deliver it, as a file
      if (f.kind === 'document') throw e;
      await as('document');
      return 'document';
    }
  }

  async function deliver(s: FSession, msg: OutMessage): Promise<DeliveryResult> {
    const chat = chatId();
    const thread = chat ? await ensureTopic(s) : undefined;
    if (!chat || !thread) throw new Error('this session has no Telegram topic (is the bot bound to a group? /bind)');
    const r: DeliveryResult = { sent: [], errors: [], notes: [] };
    const silent = !!msg.silent;
    const err = (e: any) => String(e?.description ?? e?.message ?? e);
    if (msg.text) await postLong(s, msg.text, '🤖 ', { disable_notification: silent });
    let caption = msg.caption;
    if (caption && caption.length > MAX_CAPTION) { await postLong(s, caption, '', { disable_notification: silent }); caption = undefined; }
    for (const batch of planDelivery(msg.files)) {
      if (batch.length > 1) {
        try {
          await bot.api.sendMediaGroup(chat, batch.map((f, i) => ({
            type: f.kind as 'photo' | 'video' | 'document',
            media: asInput(f),
            caption: i === 0 ? caption : undefined,
            ...(f.kind === 'video' ? { supports_streaming: true } : {}),
          })) as any, { message_thread_id: thread, disable_notification: silent });
          for (const f of batch) r.sent.push({ name: f.name, as: f.kind });
          caption = undefined;
          continue;
        } catch (e) {
          r.notes.push(`album failed (${err(e)}), sent one by one`);
        }
      }
      for (const f of batch) {
        try {
          r.sent.push({ name: f.name, as: await sendFile(chat, thread, f, caption, silent) });
          caption = undefined;
        } catch (e) {
          r.errors.push(`${f.name}: ${err(e)}`);
        }
      }
    }
    log(`telegram: ${keyOf(s)} sent ${r.sent.length} file(s)${msg.text ? ' + text' : ''}${r.errors.length ? `, ${r.errors.length} failed` : ''}`);
    return r;
  }
  fleet.deliverHandler = deliver;

  // ---------- inbound ----------
  type Handler = (ctx: Context) => unknown;
  const handlers = new Map<string, Handler>();
  const cmd = (name: string, h: (ctx: CommandContext<Context>) => unknown) => { handlers.set(name, h as Handler); bot.command(name, h); };
  bot.command('whoami', (ctx) => ctx.reply(`Your Telegram user id: ${ctx.from?.id}\nAdd it with: cchub telegram allow ${ctx.from?.id}`));

  // Our own "pinned a message" notices only add noise to the topic: remove them (needs "Delete messages").
  bot.on('message:pinned_message', async (ctx, next) => {
    if (ctx.from?.id === me.id) { await ctx.deleteMessage().catch(() => {}); return; }
    await next();
  });

  // Everything below requires an allowed user.
  bot.use(async (ctx, next) => {
    if (!allowed(ctx.from?.id)) {
      if (ctx.from?.id === me.id) return; // our own service messages (e.g. topic created)
      if (ctx.from?.username === 'GroupAnonymousBot') {
        // anonymous admins have no user id, so we cannot check the allowlist
        if (ctx.message?.text?.startsWith('/')) await ctx.reply('Turn off "Remain anonymous" in your admin rights for this group, otherwise I cannot tell who you are.').catch(() => {});
        return;
      }
      if (ctx.from) log(`telegram: ignored user ${ctx.from.id} (${ctx.from.username ?? ''})`);
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'Not allowed' }).catch(() => {});
      return;
    }
    await next();
  });

  cmd('bind', async (ctx) => {
    if (ctx.chat.type !== 'supergroup' || !(ctx.chat as any).is_forum) return ctx.reply('Use /bind in a supergroup with Topics enabled (bot must be admin with "Manage topics").');
    const c = loadConfig();
    c.telegram.chatId = ctx.chat.id;
    saveConfig(c);
    const live = fleet.all().filter((s) => s.status !== 'exited');
    await ctx.reply(`Bound. New sessions get a topic here. ${live.length} running session(s) will get topics now.`);
    for (const s of live) await ensureTopic(s);
  });


  const nodes = () => [...fleet.nodes.values()].sort((a, b) => Number(b.local) - Number(a.local) || a.machine.localeCompare(b.machine));
  const multi = () => fleet.nodes.size > 1;
  /** Projects per online machine (offline machines are skipped). */
  async function allProjects(): Promise<{ node: NodeApi; projects: ProjectInfo[]; error?: string }[]> {
    return Promise.all(nodes().filter((n) => n.online).map(async (node) => {
      try { return { node, projects: await node.projects() }; } catch (e: any) { return { node, projects: [], error: e.message }; }
    }));
  }

  cmd('machines', (ctx) => ctx.reply(nodes().map((n) => {
    const count = n.sessions().filter((s) => s.status !== 'exited').length;
    const where = n.local ? ' (hub, this machine)' : '';
    const seen = n.online ? '' : ` — offline, last seen ${ago((n as any).lastSeen)}`;
    return `${n.online ? '🟢' : '⚫'} ${n.machine}${where} — ${count} running session(s)${seen}`;
  }).join('\n') + (multi() ? '' : '\n\nAdd a machine on the hub: cchub hub add-machine <name>')));

  cmd('libsync', async (ctx) => {
    await ctx.reply('🔄 Pulling the shared library on every machine…');
    const results = await fleet.syncLibrary();
    return ctx.reply(results.map((r) => `${r.ok ? '✅' : '❌'} ${r.machine}: ${r.summary}`).join('\n') || 'No machines.');
  });

  cmd('projects', async (ctx) => {
    const groups = await allProjects();
    const lines: string[] = [];
    for (const g of groups) {
      if (multi()) lines.push(`🖥 ${g.node.machine}${g.error ? ` — ❌ ${g.error}` : ''}`);
      for (const p of g.projects) lines.push(`${multi() ? '  ' : ''}• ${p.name} — ${p.plugins.join(', ') || 'no plugins'}`);
    }
    for (const n of nodes()) if (!n.online) lines.push(`⚫ ${n.machine} — offline`);
    return ctx.reply(lines.length ? lines.join('\n') : 'No projects. Add one with: cchub project add <dir>');
  });

  cmd('sessions', (ctx) => {
    const lines: string[] = [];
    for (const n of nodes()) {
      const list = n.sessions();
      if (!list.length) continue;
      if (multi()) lines.push(`🖥 ${n.machine}${n.online ? '' : ' (offline)'}`);
      for (const s of list) lines.push(`${multi() ? '  ' : ''}${ICON[s.status]} ${s.id} ${s.project} — ${s.title}${s.waitingFor ? `\n    ⚠ ${s.waitingFor}` : ''}`);
    }
    return ctx.reply(lines.length ? lines.join('\n') : 'No sessions. /new <project>');
  });

  /** Claude args for a new session: the explicit mode, else the project's default (/projmode). */
  const projectModeKey = (machine: string, project: string) => `${machine}:${project}`;
  const modeArgs = (machine: string, project: string, explicit?: string): string[] => {
    const m = explicit ?? state.projectModes?.[projectModeKey(machine, project)];
    return m ? ['--permission-mode', m] : [];
  };

  cmd('new', async (ctx) => {
    const args = ctx.match.split(/\s+/).filter(Boolean);
    const target = args.find((a) => !a.includes('=') && a !== 'wt');
    if (!target) return ctx.reply('Usage: /new [machine:]<project> [wt] [mode=default]');
    const rawMode = args.find((a) => a.startsWith('mode='))?.slice(5);
    const mode = rawMode ? normalizeMode(rawMode) : undefined;
    if (rawMode && !mode) return ctx.reply(`Unknown mode "${rawMode}". Use: ${PERMISSION_MODES.join(', ')} (bypass = bypassPermissions)`);
    const rawModel = args.find((a) => a.startsWith('model='))?.slice(6);
    const model = rawModel ? normalizeModel(rawModel) : undefined;
    if (rawModel && !model) return ctx.reply(`Bad model "${rawModel}". Use ${MODEL_ALIASES.join(', ')} or a full model id.`);
    const [machine, project] = target.includes(':') ? target.split(':', 2) : [undefined, target];
    try {
      let node: NodeApi;
      if (machine) node = fleet.node(machine);
      else {
        const hits = (await allProjects()).filter((g) => g.projects.some((p) => p.name === project)).map((g) => g.node);
        if (!hits.length) {
          const off = nodes().filter((n) => !n.online).map((n) => n.machine);
          return ctx.reply(`❌ No online machine has project "${project}".${off.length ? ` Offline: ${off.join(', ')}.` : ''} /projects`);
        }
        if (hits.length > 1) return ctx.reply(`"${project}" exists on ${hits.map((n) => n.machine).join(', ')}. Use /new <machine>:${project}`);
        node = hits[0];
      }
      const claudeArgs = [...modeArgs(node.machine, project, mode), ...(model ? ['--model', model] : [])];
      const s = await node.create(project, { worktree: args.includes('wt'), claudeArgs });
      const modeName = claudeArgs[0] === '--permission-mode' ? claudeArgs[1] : undefined;
      await ctx.reply(`⏳ Started ${s.id} for ${project}${multi() ? ` on ${node.machine}` : ''}${modeName ? ` in ${modeName} mode` : ''}${model ? ` on ${model}` : ''}. Look for its topic.${s.warning ? `\n${s.warning}` : ''}`);
    } catch (e: any) {
      await ctx.reply(`❌ ${e.message}`);
    }
  });

  // ctx.msg: the command message, or the message holding a tapped menu button
  const inSession = (ctx: Context): FSession | undefined => sessionForThread(ctx.msg?.message_thread_id);
  /** Reply explaining why this topic has no reachable session; true if handled. */
  const explainMissing = async (ctx: Context): Promise<boolean> => {
    const key = keyForThread(ctx.msg?.message_thread_id);
    if (!key) return false;
    const { machine } = splitKey(key);
    const n = fleet.nodes.get(machine);
    await ctx.reply(n && !n.online ? `⚫ ${machine} is offline. Its sessions keep running there; try again when it reconnects.` : 'This session no longer exists. /sessions');
    return true;
  };
  const needSession = async (ctx: Context, fn: (s: FSession, n: NodeApi) => Promise<unknown> | unknown) => {
    const s = inSession(ctx);
    if (!s) { if (!(await explainMissing(ctx))) await ctx.reply('Use this inside a session topic.'); return; }
    const n = nodeOf(s);
    if (!n.online) { await explainMissing(ctx); return; }
    try { await fn(s, n); } catch (e: any) { await ctx.reply(`❌ ${e.message}`); }
  };

  cmd('screen', (ctx) => needSession(ctx, async (s, node) => {
    // "/screen 60" = more lines; "/screen raw" = the terminal exactly as it is (monospace)
    const args = String(ctx.match ?? '').trim().split(/\s+/);
    const raw = args.includes('raw');
    const n = Math.min(Number(args.find((a) => /^\d+$/.test(a))) || 40, 200);
    const screen = await node.screen(s.id, n);
    if (raw) {
      const text = screen.split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').replace(/\n{3,}/g, '\n\n');
      for (const part of chunk(text || '(empty)', 3800)) await ctx.reply('```\n' + part.replace(/```/g, "'''") + '\n```', { parse_mode: 'Markdown' }).catch(() => ctx.reply(part));
      return;
    }
    // one message you can drive: every key press refreshes it in place
    await ctx.reply(screenMessage(s.id, screen), { link_preview_options: { is_disabled: true }, reply_markup: screenKeys() });
  }));
  cmd('esc', (ctx) => needSession(ctx, async (s, n) => { await n.interrupt(s.id); return ctx.reply('⎋ Esc sent'); }));
  cmd('compact', (ctx) => needSession(ctx, async (s, n) => {
    if (s.status !== 'idle') return ctx.reply(`⏳ ${s.id} is ${s.status} — compact when it is idle (or /esc first).`);
    const focus = String(ctx.match ?? '').replace(/[\r\n]+/g, ' ').trim();
    await n.send(s.id, `/compact${focus ? ` ${focus}` : ''}`);
    return ctx.reply(`🗜 Compacting ${s.id}'s context${focus ? ` (focus: ${focus})` : ''}… Claude replies here when it is done.`);
  }));
  cmd('keys', (ctx) => needSession(ctx, async (s, n) => {
    const keys = ctx.match.split(/\s+/).filter(Boolean);
    if (!keys.length) return ctx.reply('Usage: /keys Down Enter   (tmux key names: Enter Escape Up Down Tab C-c 1 2 …)');
    await n.keys(s.id, keys);
    return ctx.reply(`⌨ ${keys.join(' ')}`);
  }));
  // ---------- usage alerts in General (state survives restarts, so nothing is announced twice) ----------
  const alertsFile = path.join(paths.home, 'usage-alerts.json');
  const alertState = readJson<Record<string, number>>(alertsFile, {});
  async function usageAlertTick() {
    const chat = chatId();
    const thresholds = loadConfig().telegram.usageAlerts ?? [80, 95];
    if (!chat || !thresholds.length) return;
    for (const n of nodes().filter((x) => x.online)) {
      let u: PlanUsage;
      try { u = await n.usage(); } catch { continue; }
      if (u.error) continue;
      for (const a of usageAlerts(n.machine, u.limits, thresholds, alertState, u.account)) {
        await safe('usage alert', () => bot.api.sendMessage(chat, formatAlert(a, multi()), { disable_notification: a.kind === 'reset' }));
      }
    }
    writeJson(alertsFile, alertState);
  }
  const usageTimer = setInterval(() => void usageAlertTick().catch((e) => log('usage alerts:', e.message)), 10 * 60_000);
  usageTimer.unref();
  setTimeout(() => void usageAlertTick().catch(() => {}), 60_000).unref();

  cmd('friendly', async (ctx) => {
    const arg = String(ctx.match ?? '').trim().toLowerCase();
    const want = arg === 'on' ? true : arg === 'off' ? false : undefined;
    const s = inSession(ctx);
    if (s) {
      const key = keyOf(s);
      const on = want ?? !friendlyOn(s);
      state.plain = (state.plain ?? []).filter((k) => k !== key);
      state.easy = (state.easy ?? []).filter((k) => k !== key);
      (on ? state.easy : state.plain).push(key);
      saveState(state);
      return ctx.reply(on ? '✨ Long replies in this topic are rewritten to be easy to read (📄 Full reply shows the original).' : '📝 Replies in this topic are posted exactly as Claude wrote them.');
    }
    const on = want ?? state.friendly !== true;
    state.friendly = on;
    saveState(state);
    return ctx.reply(on ? '✨ Long replies are rewritten by a small model in every topic (📄 Full reply shows the original; /friendly off inside a topic to skip it).' : '📝 Replies are posted exactly as Claude wrote them, everywhere.');
  });

  cmd('peers', async (ctx) => {
    const arg = String(ctx.match ?? '').trim().toLowerCase();
    const s = inSession(ctx);
    if (arg === 'on' || arg === 'off') {
      const on = arg === 'on';
      if (s) {
        const key = keyOf(s);
        state.quiet = (state.quiet ?? []).filter((k) => k !== key);
        if (!on) state.quiet.push(key);
        else if (state.peers === false) return ctx.reply('Session-to-session messages are hidden everywhere; turn them on with /peers on in General.');
      } else state.peers = on;
      saveState(state);
      return ctx.reply(on ? `↔️ Messages between sessions are shown ${s ? 'in this topic' : 'in every topic'}.` : `🔕 Messages between sessions are hidden ${s ? 'in this topic' : 'everywhere'} (they still reach the sessions).`);
    }
    if (s) return needSession(ctx, async (s2, n) => ctx.reply(`👥 ${s2.project}\n${peersText(await n.peers(s2.project), s2.id)}`));
    const out: string[] = [];
    for (const n of nodes().filter((x) => x.online)) {
      try { const l = await n.peers(); if (l.length) out.push(`${multi() ? `[${n.machine}] ` : ''}${peersText(l)}`); } catch (e: any) { out.push(`❌ ${n.machine}: ${e.message}`); }
    }
    return ctx.reply(out.join('\n\n') || 'No running sessions.');
  });

  /** Replies longer than Telegram's limit arrive in parts instead of failing. */
  const replyLong = async (ctx: Context, text: string) => { for (const part of chunk(text, 3800)) await ctx.reply(part); };

  cmd('board', async (ctx) => {
    const s = inSession(ctx);
    if (s) return needSession(ctx, async (s2, n) => replyLong(ctx, `📌 ${s2.project}\n${boardText(await n.board(s2.project), s2.id)}`));
    const out: string[] = [];
    for (const n of nodes().filter((x) => x.online)) {
      try { const b = await n.board(); if (b.peers.length || b.claims.length) out.push(`${multi() ? `[${n.machine}] ` : ''}${boardText(b)}`); } catch (e: any) { out.push(`❌ ${n.machine}: ${e.message}`); }
    }
    return replyLong(ctx, out.join('\n\n') || 'No running sessions.');
  });

  cmd('mute', async (ctx) => {
    const args = String(ctx.match ?? '').trim().split(/\s+/).filter(Boolean);
    const here = inSession(ctx);
    let s = args[0] && !(here && args.length === 1 && /^\d{1,4}$/.test(args[0])) ? fleet.find(args[0].includes(':') ? args[0] : `${fleet.localMachine}:${args[0]}`) ?? (args[0].length >= 4 ? fleet.all().find((x) => x.id.startsWith(args[0])) : undefined) : undefined;
    if (s) args.shift(); else s = here;
    if (!s) return ctx.reply('Usage: /mute <session id> [minutes]  (0 = unmute; inside a topic the id is optional)');
    const minutes = args[0] === undefined ? 30 : Number(args[0]);
    if (!(minutes >= 0)) return ctx.reply('Usage: /mute <session id> [minutes]');
    try {
      await nodeOf(s).mute(s.id, minutes);
      return ctx.reply(minutes > 0 ? `🔇 ${s.id} is not nudged about messages from other sessions for ${minutes} min (they wait in its inbox).` : `🔔 ${s.id} gets nudges again.`);
    } catch (e: any) { return ctx.reply(`❌ ${e.message}`); }
  });

  cmd('unmute', (ctx) => { (ctx as any).match = `${String(ctx.match ?? '').trim()} 0`.trim(); return handlers.get('mute')!(ctx as any); });

  cmd('usage', async (ctx) => {
    const list = nodes().filter((n) => n.online);
    const results = await Promise.all(list.map(async (n): Promise<PlanUsage> => {
      try { return { ...(await n.usage()), machine: multi() ? n.machine : undefined }; }
      catch (e: any) { return { machine: n.machine, limits: [], error: e.message, fetchedAt: new Date().toISOString() }; }
    }));
    const off = nodes().filter((n) => !n.online).map((n) => `⚫ ${n.machine} — offline`);
    return ctx.reply([...results.map((u) => formatUsage(u)), ...off].join('\n\n'));
  });

  let updating = false;
  cmd('upgrade', async (ctx) => {
    if (updating) return ctx.reply('⏳ An upgrade is already running.');
    updating = true;
    try {
      const force = /^force$/i.test(String(ctx.match ?? '').trim());
      await ctx.reply(`⏳ Upgrading cchub on ${nodes().map((n) => n.machine).join(', ')}: git pull, build, restart${force ? ' (force: local changes stashed, back to master)' : ''}. Claude sessions keep running…`);
      const results = await fleet.updateAll({ force });
      const local = results.find((r) => r.machine === fleet.localMachine);
      const restart = !!local && !local.error && !!local.commits?.length;
      await replyLong(ctx, results.map(formatUpdate).join('\n\n') + (restart ? `\n\n🔄 ${fleet.localMachine} (this bot) restarts now; back in a few seconds.` : ''));
      if (restart) {
        try { writeJson(noticeFile(), { chat: ctx.chat!.id, thread: ctx.message?.message_thread_id ?? (ctx as any).callbackQuery?.message?.message_thread_id, text: `✅ ${fleet.localMachine} restarted on ${local!.to}.` }); } catch { /* the notice is a nicety */ }
        scheduleRestart();
      }
    } finally { updating = false; }
  });

  // ---------- Claude Code itself: `claude update` on every machine (sessions pick it up on restart) ----------
  async function claudeUpdateAll(only?: string): Promise<ClaudeUpdateResult[]> {
    const targets = nodes().filter((n) => n.online && (!only || n.machine === only));
    return Promise.all(targets.map(async (n): Promise<ClaudeUpdateResult> => {
      try { return { ...(await n.claudeUpdate()), machine: n.machine }; }
      catch (e: any) { return { machine: n.machine, error: /unknown method/.test(e.message) ? 'cchub there is too old for this: /upgrade first' : e.message }; }
    }));
  }
  cmd('claudeupdate', async (ctx) => {
    const only = String(ctx.match ?? '').trim() || undefined;
    if (only && !nodes().some((n) => n.machine === only)) return ctx.reply(`Unknown machine "${only}". Machines: ${nodes().map((n) => n.machine).join(', ')}`);
    const names = nodes().filter((n) => n.online && (!only || n.machine === only)).map((n) => n.machine);
    if (!names.length) return ctx.reply('No online machine.');
    await ctx.reply(`⏳ claude update on ${names.join(', ')}…`);
    const results = await claudeUpdateAll(only);
    const changed = results.some((r) => r.before && r.after && r.before !== r.after);
    await replyLong(ctx, results.map(formatClaudeUpdate).join('\n') + (changed ? '\n\nRunning sessions keep the old version until they restart: /reload in a session topic (when it is idle).' : ''));
  });

  // ---------- automatic updates: every machine, when its sessions are quiet; news goes to General ----------
  const updateErrors = new Map<string, string>();
  async function autoUpdateTick() {
    const minutes = loadConfig().telegram.autoUpdate ?? 60;
    if (!minutes || updating) return;
    updating = true;
    try {
      const round = await autoUpdateRound(nodes(), fleet.all(), updateErrors);
      if (loadConfig().telegram.autoClaudeUpdate !== false) {
        const cc = (await claudeUpdateAll()).filter((r) => !r.error && r.before && r.after && r.before !== r.after);
        const chat = chatId();
        if (cc.length && chat) await safe('claude update', () => bot.api.sendMessage(chat, `${cc.map(formatClaudeUpdate).join('\n')}\nSessions get it when they restart (/reload).`, { disable_notification: true }));
      }
      if (round.deferred.length) log('auto update: busy, next round:', round.deferred.join(', '));
      const chat = chatId();
      if (round.report.length && chat) {
        const tail = round.restartLocal ? `\n\n🔄 ${fleet.localMachine} (this bot) restarts now; back in a few seconds.` : '';
        await safe('auto update', () => bot.api.sendMessage(chat, `⬆️ Auto update\n\n${round.report.map(formatUpdate).join('\n\n')}${tail}`, { disable_notification: !round.report.some((r) => r.error) }));
      }
      if (round.restartLocal) {
        if (chat) try { writeJson(noticeFile(), { chat, text: `✅ ${fleet.localMachine} restarted on ${round.restartLocal.to}.` }); } catch { /* nicety */ }
        scheduleRestart();
      }
    } finally { updating = false; }
  }
  const scheduleAutoUpdate = (first: boolean) => {
    const minutes = loadConfig().telegram.autoUpdate ?? 60;
    setTimeout(() => { void autoUpdateTick().catch((e) => log('auto update:', e.message)).finally(() => scheduleAutoUpdate(false)); }, first ? 5 * 60_000 : Math.max(5, minutes || 60) * 60_000).unref();
  };
  scheduleAutoUpdate(true);

  // ---------- Claude sign-in: /login, the code comes back as the next message in that topic ----------
  const logins = new Map<string, { machine: string; at: number }>();
  const LOGIN_TTL = 15 * 60_000;
  const loginKey = (ctx: Context) => `${ctx.chat?.id}:${ctx.msg?.message_thread_id ?? (ctx as any).callbackQuery?.message?.message_thread_id ?? 0}`;
  const daysLeft = (iso?: string) => iso ? Math.floor((Date.parse(iso) - Date.now()) / 86_400_000) : undefined;
  const authLine = (machine: string, a: AuthStatus) => {
    if (a.error || !a.loggedIn) return `🔴 ${machine} — not signed in${a.error ? `: ${a.error}` : ''}`;
    const d = daysLeft(a.expiresAt);
    const when = a.expiresAt ? ` · expires ${new Date(a.expiresAt).toLocaleDateString('vi-VN')}${d !== undefined ? ` (${d < 0 ? 'expired' : `${d} day(s) left`})` : ''}` : '';
    return `${d !== undefined && d <= 3 ? '🟡' : '🟢'} ${machine} — ${a.email ?? a.method ?? 'signed in'}${when}`;
  };
  const authOf = async (n: NodeApi): Promise<AuthStatus> => {
    if (!n.online) return { loggedIn: false, error: 'offline' };
    try { return await n.authStatus(); } catch (e: any) { return { loggedIn: false, error: /unknown method/i.test(e.message) ? 'cchub too old there: /upgrade' : e.message }; }
  };
  const loginKeyboard = (machines: string[]) => {
    const kb = new InlineKeyboard();
    machines.forEach((m, i) => { kb.text(`🔑 Sign in ${m}`, `li:${m}`); if (i % 2) kb.row(); });
    return kb;
  };
  async function startLogin(ctx: Context, machine: string) {
    const n = fleet.nodes.get(machine);
    if (!n) return ctx.reply(`Unknown machine: ${machine}`);
    if (!n.online) return ctx.reply(`⚫ ${machine} is offline.`);
    await ctx.reply(`⏳ Starting claude auth login on ${machine}…`);
    let r;
    try { r = await n.authLogin(); } catch (e: any) { return ctx.reply(`❌ ${/unknown method/i.test(e.message) ? `cchub on ${machine} is too old: /upgrade first` : e.message}`); }
    if (!r.url) return ctx.reply(`❌ ${r.error ?? 'no sign-in link'}${r.screen ? `\n${pre(r.screen)}` : ''}`, { parse_mode: 'HTML' });
    logins.set(loginKey(ctx), { machine, at: Date.now() });
    return ctx.reply(`🔑 Sign in Claude on <b>${machine}</b>:\n1. Open this link and sign in with the account to use there:\n${r.url}\n2. Copy the code the page shows and send it here as your next message (within 15 min).`, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
  }
  async function finishLogin(ctx: Context, machine: string, code: string) {
    await ctx.react('👀').catch(() => {});
    try {
      const r = await fleet.node(machine).authCode(code);
      if (r.ok) return ctx.reply(`✅ ${authLine(machine, r.status!)}\nSessions on ${machine} use the new sign-in; if one still says it is logged out, /reload it.`);
      return ctx.reply(`❌ Sign-in on ${machine} did not finish:\n${pre(r.screen)}\nTry again: /login ${machine}`, { parse_mode: 'HTML' });
    } catch (e: any) { return ctx.reply(`❌ ${e.message}`); }
  }
  cmd('login', async (ctx) => {
    const arg = String(ctx.match ?? '').trim();
    const s = inSession(ctx);
    if (arg && arg !== 'status') return startLogin(ctx, arg);
    if (!arg && s) return startLogin(ctx, s.machine);
    if (!arg && !multi()) return startLogin(ctx, fleet.localMachine);
    const list = nodes();
    const lines = await Promise.all(list.map(async (n) => authLine(n.machine, await authOf(n))));
    return ctx.reply(`Claude sign-in\n${lines.join('\n')}\n\nSign in again with a button or /login <machine>.`, { reply_markup: loginKeyboard(list.filter((n) => n.online).map((n) => n.machine)) });
  });
  // warn in General when a machine's sign-in is about to expire (once per machine and expiry date)
  const authWarned = new Set<string>();
  async function authTick() {
    const chat = chatId();
    if (!chat) return;
    for (const n of nodes().filter((x) => x.online)) {
      const a = await authOf(n);
      if (a.error === 'offline' || a.error?.includes('too old')) continue;
      const d = daysLeft(a.expiresAt);
      if (a.loggedIn && (d === undefined || d > 3)) continue;
      const key = `${n.machine}:${a.loggedIn ? a.expiresAt : 'out'}`;
      if (authWarned.has(key)) continue;
      authWarned.add(key);
      await safe('auth warning', () => bot.api.sendMessage(chat, `⚠️ Claude sign-in\n${authLine(n.machine, a)}\nSign in again before it ends:`, { reply_markup: loginKeyboard([n.machine]) }));
    }
  }
  setTimeout(() => void authTick().catch((e) => log('auth check:', e.message)), 10 * 60_000).unref();
  setInterval(() => void authTick().catch((e) => log('auth check:', e.message)), 6 * 3600_000).unref();

  cmd('ui', async (ctx) => {
    const url = uiLoginLink();
    if (!url) return ctx.reply('Web UI is off: it runs on the hub after `cchub hub init` (uiPort not 0).');
    return ctx.reply(`🌐 <a href="${url}">Open CCHub web UI</a>\nOne-time link, valid 10 minutes. Needs Tailscale on this device.\n<code>${url}</code>`, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
  });

  cmd('res', async (ctx) => {
    const results = await Promise.all(nodes().map(async (n): Promise<Resources> => {
      if (!n.online) return { machine: n.machine, error: 'offline' } as Resources;
      try { return { ...(await n.resources()), machine: n.machine }; }
      catch (e: any) { return { machine: n.machine, error: /unknown method/.test(e.message) ? 'cchub there is too old — update it (git pull, build, restart)' : e.message } as Resources; }
    }));
    return replyLong(ctx, results.map(formatResources).join('\n\n'));
  });

  cmd('adopt', async (ctx) => {
    const groups = await Promise.all(nodes().filter((n) => n.online).map(async (n) => {
      try { return { n, list: await n.externals() }; } catch (e: any) { return { n, list: [], error: e.message as string }; }
    }));
    let any = false;
    for (const g of groups) {
      if (g.error) await ctx.reply(`❌ ${g.n.machine}: ${g.error}`);
      for (const e of g.list) {
        any = true;
        const busy = e.status === 'busy';
        const where = multi() ? `[${g.n.machine}] ` : '';
        if (e.duplicateOf) {
          await ctx.reply(`⚠ ${where}duplicate of ${e.duplicateOf}: ${e.name ?? e.sessionId.slice(0, 8)} — ${e.status ?? '?'}\n${e.tty ?? e.cwd}\npid ${e.pid}, started ${ago(e.startedAt)}\n\nThis conversation also runs as CCHub session ${e.duplicateOf}. Two copies write the same history.`,
            { reply_markup: dupKeyboard(g.n.machine, e.duplicateOf, e.pid) });
          continue;
        }
        await ctx.reply(
          `💻 ${where}${e.name ?? e.sessionId.slice(0, 8)} — ${e.status ?? '?'}\n${e.cwd}\npid ${e.pid}, started ${ago(e.startedAt)}${e.args.length ? `\n${e.args.join(' ')}` : ''}` +
          `\n\nTake over: the terminal copy is stopped and the same conversation continues here + in tmux (cchub s attach).${busy ? '\n⚠ It is working right now; taking over loses the current turn.' : ''}`,
          { reply_markup: new InlineKeyboard().text(busy ? '⚠ Take over anyway' : '📥 Take over', `adopt:${g.n.machine}:${e.pid}`) },
        );
      }
    }
    if (!any) await ctx.reply('No Claude sessions running outside CCHub.');
  });

  cmd('get', (ctx) => needSession(ctx, async (s, n) => {
    let p = ctx.match.trim();
    if (!p) return ctx.reply('Usage: /get <path> [doc]\nPath is relative to the session folder, e.g. /get test-results/report.html or /get demo.mp4');
    const asDoc = /\s+doc$/i.test(p);
    if (asDoc) p = p.replace(/\s+doc$/i, '');
    await bot.api.sendChatAction(ctx.chat!.id, 'upload_document', { message_thread_id: ctx.msg?.message_thread_id }).catch(() => {});
    const { file, notes } = await n.fetchFile(s.id, p, asDoc);
    const r = await deliver(s, { files: [file] });
    const extra = [...notes, ...r.notes, ...r.errors.map((e) => `❌ ${e}`)];
    if (extra.length) await ctx.reply(extra.join('\n'));
  }));
  cmd('trust', (ctx) => needSession(ctx, async (s, n) => { await n.trust(s.id); return ctx.reply('✅ Trusted'); }));
  cmd('resume', (ctx) => needSession(ctx, (s, n) => n.resume(s.id)));
  cmd('mode', (ctx) => needSession(ctx, async (s, n) => {
    const want = String(ctx.match ?? '').trim();
    if (!want) {
      const kb = new InlineKeyboard().text('🔓 bypass', 'md:bypassPermissions').text('✏️ acceptEdits', 'md:acceptEdits').row()
        .text('🤖 auto', 'md:auto').text('📝 plan', 'md:plan').text('🛡 default', 'md:default');
      return ctx.reply(`🔐 ${s.id} permission mode: ${s.permissionMode ?? 'default (from settings)'}\nSwitch (Claude restarts on the same conversation, when idle):`, { reply_markup: kb });
    }
    const mode = normalizeMode(want);
    if (!mode) return ctx.reply(`Unknown mode "${want}". Use: ${PERMISSION_MODES.join(', ')} (bypass = bypassPermissions)`);
    const why = s.status === 'exited' ? undefined : reloadBlocker(s);
    if (why) return ctx.reply(`⏳ ${why}.`);
    await ctx.reply(`🔄 ${s.id} → ${mode}${mode === 'bypassPermissions' ? ' ⚠ Claude runs every tool without asking (edits, shell commands)' : ''}. Restarting on the same conversation…`);
    let done: Session;
    try { done = await n.setMode(s.id, mode); }
    catch (e: any) {
      if (!/unknown method/.test(e.message)) throw e;
      return ctx.reply(`❌ cchub on ${s.machine} is too old for /mode — update it there.`);
    }
    return ctx.reply(`✅ ${s.id} runs in ${done.permissionMode ?? mode} mode. It is starting; type when it is idle (/status).`);
  }));
  /** Last recap message per session, so a new one replaces it at the top of the topic. */
  const recaps = new Map<string, number>();
  cmd('recap', (ctx) => needSession(ctx, async (s, n) => {
    await ctx.reply('⏳ Writing a recap of this session…');
    let text: string;
    try { text = await n.recap(s.id); }
    catch (e: any) { return ctx.reply(/unknown method/.test(e.message) ? `❌ cchub on ${s.machine} is too old for /recap — /upgrade first.` : `❌ ${e.message}`); }
    const id = await postLong(s, text, '📌 Recap\n\n');
    if (id) { unpin(recaps.get(keyOf(s))); recaps.set(keyOf(s), id); pin(id); }
  }));
  cmd('pending', async (ctx) => {
    const here = inSession(ctx);
    const open = [...pending.values(), ...questions.values()].filter((r) => !here || r.key === keyOf(here));
    if (!open.length) return ctx.reply(here ? '✅ Nothing waiting for you in this session.' : '✅ Nothing waiting for you.');
    const lines = open.map((r) => {
      const thread = state.topics[r.key];
      const label = 'label' in r ? r.label : '❓ question';
      const link = msgLink(thread, r.messageId);
      return `• ${here ? '' : `${r.key}: `}${String(label).split('\n')[0].slice(0, 90)}${link ? `\n  ${link}` : ''}`;
    });
    return ctx.reply(`⏳ Waiting for you (${open.length}):\n${lines.join('\n')}`, { link_preview_options: { is_disabled: true } });
  });
  cmd('model', (ctx) => needSession(ctx, async (s, n) => {
    const want = String(ctx.match ?? '').trim();
    if (!want || /^(all|more|list)$/i.test(want)) {
      // one full-width button per model: whole names, every version, newest first within each family
      const latest = new Set<string>();
      for (const v of MODEL_VERSIONS) { const f = v.label.split(' ')[0]; if (![...latest].some((x) => x.startsWith(f))) latest.add(v.label); }
      const alias = (v: { id: string; label: string }) => (latest.has(v.label) ? v.label.split(' ')[0].toLowerCase() : '');
      const current = (v: { id: string; label: string }) => s.model === v.id || (!!s.model && s.model === alias(v));
      const icon: Record<string, string> = { Fable: '🌟', Opus: '🟣', Sonnet: '🔵', Haiku: '🟢' };
      const kb = new InlineKeyboard();
      for (const v of MODEL_VERSIONS) {
        const fam = v.label.split(' ')[0];
        kb.text(`${current(v) ? '✅ ' : `${icon[fam] ?? '⚪'} `}${v.label}${latest.has(v.label) ? '  (newest)' : ''}`, `mdl:${v.id}`).row();
      }
      kb.text(`${s.model ? '⚙️ ' : '✅ '}Default (from settings)`, 'mdl:default');
      return ctx.reply(`🧠 Model of ${s.id}: ${modelLabel(s.model)}\nTap one to switch. Claude restarts on the same conversation once it is idle; only this session changes.\nOther ids: /model claude-opus-4-7`, { reply_markup: kb });
    }
    const model = /^(default|off|reset)$/i.test(want) ? 'default' : normalizeModel(want);
    if (!model) return ctx.reply(`Bad model "${want}". Use ${MODEL_ALIASES.join(', ')}, default, or a full model id.`);
    if ((s.model ?? 'default') === model) return ctx.reply(`🧠 ${s.id} already runs on ${modelLabel(model)}.`);
    const why = s.status === 'exited' ? undefined : reloadBlocker(s);
    if (why) return ctx.reply(`⏳ ${why}.`);
    await ctx.reply(`🔄 ${s.id} → ${model === 'default' ? 'default model' : modelLabel(model)}. Restarting on the same conversation…`);
    let done: Session;
    try { done = await n.setModel(s.id, model); }
    catch (e: any) {
      if (!/unknown method/.test(e.message)) throw e;
      return ctx.reply(`❌ cchub on ${s.machine} is too old for /model — /upgrade first.`);
    }
    return ctx.reply(`✅ ${s.id} runs on ${modelLabel(done.model)}. It is starting; type when it is idle (/status).`);
  }));
  cmd('projmode', async (ctx) => {
    const args = String(ctx.match ?? '').trim().split(/\s+/).filter(Boolean);
    const here = inSession(ctx);
    let machine: string, project: string;
    if (here && !(args.length === 2 || args[0]?.includes(':'))) { machine = here.machine; project = here.project; }
    else {
      const target = args.shift();
      if (!target) return ctx.reply('Usage, in a session topic: /projmode [mode|off]\nAnywhere: /projmode [machine:]<project> [mode|off]');
      [machine, project] = target.includes(':') ? target.split(':', 2) as [string, string] : [fleet.localMachine, target];
    }
    const key = projectModeKey(machine, project);
    const name = `${project}${multi() ? ` on ${machine}` : ''}`;
    const want = args[0];
    if (!want) {
      if (Buffer.byteLength(`pm:${key}|bypassPermissions`) > 64) { // Telegram's limit for button data
        return ctx.reply(`🔐 New sessions of ${name} start in: ${state.projectModes?.[key] ?? 'the settings default'}\nChange: /projmode ${key} <mode|off>`);
      }
      const kb = new InlineKeyboard().text('🔓 bypass', `pm:${key}|bypassPermissions`).text('✏️ acceptEdits', `pm:${key}|acceptEdits`).row()
        .text('🤖 auto', `pm:${key}|auto`).text('📝 plan', `pm:${key}|plan`).text('🛡 default', `pm:${key}|default`).row().text('✖ No default', `pm:${key}|off`);
      return ctx.reply(`🔐 New sessions of ${name} start in: ${state.projectModes?.[key] ?? 'the settings default (no project default)'}\nChange:`, { reply_markup: kb });
    }
    if (/^(off|none|clear)$/i.test(want)) {
      if (state.projectModes) delete state.projectModes[key];
      saveState(state);
      return ctx.reply(`✖ ${name}: no default mode; new sessions follow the project settings.`);
    }
    const mode = normalizeMode(want);
    if (!mode) return ctx.reply(`Unknown mode "${want}". Use: ${PERMISSION_MODES.join(', ')} (bypass = bypassPermissions), or off`);
    state.projectModes = { ...(state.projectModes ?? {}), [key]: mode };
    saveState(state);
    const switchHere = here && here.machine === machine && here.project === project && here.permissionMode !== mode;
    return ctx.reply(`✅ New sessions of ${name} start in ${mode} mode${mode === 'bypassPermissions' ? ' (deny rules in the project settings still apply)' : ''}.${switchHere ? `\nThis session is in ${here!.permissionMode ?? 'default'} mode:` : ''}`,
      switchHere ? { reply_markup: new InlineKeyboard().text(`🔄 Switch this session to ${mode}`, `md:${mode}`) } : {});
  });
  cmd('reload', (ctx) => needSession(ctx, async (s, n) => {
    const why = s.status === 'exited' ? undefined : reloadBlocker(s);
    if (why) return ctx.reply(`⏳ ${why}.`);
    await ctx.reply(`🔄 Reloading ${s.id}: Claude quits and continues the same conversation with skills, plugins and MCP loaded again…`);
    await reloadSession({ get: (id) => n.sessions().find((x) => x.id === id), send: (id, t) => n.send(id, t), resume: (id) => n.resume(id) }, s.id);
    return ctx.reply(`✅ ${s.id} restarted on the same conversation. It is starting; type when it is idle (/status).`);
  }));
  cmd('kill', (ctx) => needSession(ctx, (s, n) => n.kill(s.id)));
  cmd('status', (ctx) => needSession(ctx, (s) => ctx.reply(`${ICON[s.status]} ${s.status}${s.waitingFor ? ` — ${s.waitingFor}` : ''}\n${s.machine}: ${s.cwd}${s.permissionMode ? `\nmode: ${s.permissionMode}` : ''}`)));

  // ---------- /menu: every command as a button ----------
  /** Commands that need an argument: a tap explains how to type them. */
  const HINT: Record<string, string> = {
    keys: '⌨ /keys <keys…> — e.g. /keys Down Enter, /keys 2, /keys C-c',
    get: '📎 /get <path> [doc] — e.g. /get test-results/report.html',
  };
  function menuFor(ctx: Context): { text: string; kb: InlineKeyboard } {
    const s = inSession(ctx);
    const kb = new InlineKeyboard();
    if (s) {
      kb.text('🖥 Screen', 'm:screen').text('ℹ️ Status', 'm:status').row()
        .text('⎋ Esc', 'm:esc').text('✅ Trust folder', 'm:trust').row()
        .text('📎 Get file', 'm:get').text('⌨ Keys', 'm:keys').row()
        .text('👥 Peers', 'm:peers').text('📌 Board', 'm:board').row()
        .text('🔇 Mute 30m', 'm:mute').text('🗜 Compact', 'm:compact').row()
        .text('↵ Enter', 'k:Enter').text('↑', 'k:Up').text('↓', 'k:Down').text('1', 'k:1').text('2', 'k:2').text('3', 'k:3').row()
        .text('▶️ Resume', 'm:resume').text('🔄 Reload', 'm:reload').text('🔐 Mode', 'm:mode').text('🛑 Kill', 'm:killask').row()
        .text(friendlyOn(s) ? '📝 Plain replies' : '✨ Easy replies', 'm:friendly')
        .text('📊 Usage', 'm:usage').row().text('📋 All sessions', 'm:sessions').text('💻 Resources', 'm:res');
      return { text: `${ICON[s.status]} ${s.project} · ${s.title} (${s.id}${label(s) ? ` on ${s.machine}` : ''}) — ${s.status}${s.waitingFor ? `\n⚠ ${s.waitingFor}` : ''}\nType normally to talk to Claude.`, kb };
    }
    kb.text('📋 Sessions', 'm:sessions').text('➕ New session', 'm:newpick').row()
      .text('📁 Projects', 'm:projects').text('🖥 Machines', 'm:machines').row()
      .text('📊 Usage', 'm:usage').text('📥 Adopt terminal', 'm:adopt').row()
      .text('💻 Resources', 'm:res').text('🔄 Sync library', 'm:libsync').row().text('⬆️ Upgrade cchub', 'm:upgrade').text('❓ Help', 'm:help');
    return { text: 'CCHub — tap a command. In a session topic, /menu shows that session\'s controls.', kb };
  }
  const showMenu = (ctx: Context) => { const m = menuFor(ctx); return ctx.reply(m.text, { reply_markup: m.kb }); };
  cmd('menu', showMenu);
  cmd('start', showMenu);
  cmd('help', (ctx) => ctx.reply(HELP, { reply_markup: menuFor(ctx).kb }));

  /** A tapped menu button: run the same handler as the typed command. */
  async function runMenu(ctx: Context, name: string): Promise<void> {
    if (HINT[name]) { await ctx.reply(HINT[name]); return; }
    if (name === 'killask') {
      const s = inSession(ctx);
      if (!s) { await ctx.reply('Use this inside a session topic.'); return; }
      await ctx.reply(`🛑 End session ${s.id} (${s.project})?`, { reply_markup: new InlineKeyboard().text('🛑 Yes, kill it', `kill:${keyOf(s)}`) });
      return;
    }
    if (name === 'newpick') {
      const groups = await allProjects();
      const kb = new InlineKeyboard();
      let n = 0;
      for (const g of groups) for (const p of g.projects) {
        const data = `np:${g.node.machine}:${p.name}`;
        if (data.length > 64) continue;
        kb.text(`${multi() ? `[${g.node.machine}] ` : ''}${p.name}`.slice(0, 60), data).row();
        n++;
      }
      await ctx.reply(n ? '➕ Start Claude in which project? (worktree / mode: type /new <project> wt mode=plan)' : 'No projects. Add one with: cchub project add <dir>', n ? { reply_markup: kb } : {});
      return;
    }
    const h = handlers.get(name);
    if (!h) return;
    (ctx as any).match = '';
    await h(ctx);
  }

  bot.on('callback_query:data', async (ctx) => {
    const data = ctx.callbackQuery.data;
    const kind = data.slice(0, data.indexOf(':'));
    const rest = data.slice(kind.length + 1);
    const [id, action] = rest.split(':');
    // trust/kill carry a session key "<machine>:<id>" (older buttons: bare id on this machine)
    const target = () => {
      const s = fleet.find(rest.includes(':') ? rest : `${fleet.localMachine}:${rest}`);
      if (!s) throw new Error('session not found');
      return { s, n: nodeOf(s) };
    };
    try {
      if (kind === 'li') {
        await ctx.answerCallbackQuery();
        await startLogin(ctx, rest);
        return;
      }
      if (kind === 'm') {
        await ctx.answerCallbackQuery();
        await runMenu(ctx, rest);
        return;
      }
      if (kind === 'tl') { // project button of the /tasks summary
        const t = taskTokens.get(rest);
        await ctx.answerCallbackQuery();
        if (!t) return ctx.reply('Expired — /tasks again.');
        (ctx as any).match = `${t.machine}:${t.project}`;
        return handlers.get('tasks')!(ctx as any);
      }
      if (kind === 'tk') { // task detail buttons: s=<STATUS> | new | send
        const t = taskTokens.get(id);
        if (!t) return ctx.answerCallbackQuery({ text: 'Expired — open the task again' });
        const node = fleet.node(t.machine);
        if (action.startsWith('s=')) {
          try {
            const done = await node.setTaskStatus(t.project, t.id, action.slice(2));
            await ctx.answerCallbackQuery({ text: `${t.id} → ${done.status}` });
            return showTask(ctx, t, t.id);
          } catch (e: any) { return ctx.answerCallbackQuery({ text: `❌ ${tooOld(e, t.machine)}`.slice(0, 190), show_alert: true }); }
        }
        const [task] = await node.tasks(t.project, t.id).catch(() => []);
        const prompt = `/dev-task ${t.id}`;
        if (action === 'new') {
          await ctx.answerCallbackQuery({ text: 'Starting…' });
          const created = await node.create(t.project, { title: `${t.id} ${task?.title ?? ''}`.trim().slice(0, 60), claudeArgs: modeArgs(t.machine, t.project) });
          await node.send(created.id, prompt);
          return ctx.reply(`⏳ Started ${created.id} on ${t.id}: it runs ${prompt} as soon as Claude is ready. Look for its topic.${created.warning ? `\n${created.warning}` : ''}`);
        }
        if (action === 'send') {
          const here = inSession(ctx);
          if (!here) return ctx.answerCallbackQuery({ text: 'Not a session topic' });
          await node.send(here.id, prompt);
          await ctx.answerCallbackQuery({ text: 'Sent' });
          return ctx.reply(`📨 ${prompt} sent to ${here.id}.`);
        }
        return ctx.answerCallbackQuery();
      }
      if (kind === 'pm') { // a /projmode button: "<machine>:<project>|<mode>"
        await ctx.answerCallbackQuery();
        const [key, mode] = [rest.slice(0, rest.lastIndexOf('|')), rest.slice(rest.lastIndexOf('|') + 1)];
        (ctx as any).match = `${key} ${mode}`;
        await handlers.get('projmode')!(ctx as any);
        return;
      }
      if (kind === 'mdl') { // a /model button
        await ctx.answerCallbackQuery();
        (ctx as any).match = rest;
        await handlers.get('model')!(ctx as any);
        return;
      }
      if (kind === 'md') { // a /mode button: same as typing /mode <mode> in this topic
        await ctx.answerCallbackQuery();
        (ctx as any).match = rest;
        await handlers.get('mode')!(ctx as any);
        return;
      }
      if (kind === 'raw') {
        const o = originals.get(rest);
        const s = o && fleet.find(o.key);
        if (!o || !s) return ctx.answerCallbackQuery({ text: 'Original no longer available' });
        await ctx.answerCallbackQuery();
        await postLong(s, o.text, '📄 ');
        return;
      }
      // keys under a dialog notice or a /screen view: send, then show the new screen in that message
      const msgText = ctx.callbackQuery.message && 'text' in ctx.callbackQuery.message ? ctx.callbackQuery.message.text ?? '' : '';
      if (kind === 'sk' || (kind === 'k' && /^(🟠|⚠ Your message was NOT sent|🖥)/u.test(msgText))) {
        const s = inSession(ctx);
        if (!s) return ctx.answerCallbackQuery({ text: 'Session not found' });
        const node = nodeOf(s);
        if (rest !== 'refresh') { await node.keys(s.id, [rest]); await new Promise((r) => setTimeout(r, 800)); }
        await ctx.answerCallbackQuery({ text: rest === 'refresh' ? '🔄' : `⌨ ${rest}` });
        const screen = await node.screen(s.id, 60).catch(() => '');
        await ctx.editMessageText(screenMessage(s.id, screen), { link_preview_options: { is_disabled: true }, reply_markup: screenKeys() }).catch(() => {});
        return;
      }
      if (kind === 'k') {
        const s = inSession(ctx);
        if (!s) return ctx.answerCallbackQuery({ text: 'Session not found' });
        await nodeOf(s).keys(s.id, [rest]);
        return ctx.answerCallbackQuery({ text: `⌨ ${rest}` });
      }
      if (kind === 'np') {
        const { machine, id: project } = splitKey(rest);
        await ctx.answerCallbackQuery({ text: `Starting ${project}…` });
        const s = await fleet.node(machine).create(project, { claudeArgs: modeArgs(machine, project) });
        await ctx.reply(`⏳ Started ${s.id} for ${project}${multi() ? ` on ${machine}` : ''}. Look for its topic.${s.warning ? `\n${s.warning}` : ''}`);
        return;
      }
      if (kind === 'perm') {
        const p = pending.get(id);
        if (!p) return ctx.answerCallbackQuery({ text: 'Already answered or expired' });
        if (action === 'term') { p.resolve(undefined); return ctx.answerCallbackQuery({ text: 'Answer it in the terminal' }); }
        p.resolve(action === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: 'Denied from Telegram' });
        return ctx.answerCallbackQuery({ text: action === 'allow' ? 'Allowed' : 'Denied' });
      }
      if (kind === 'q') {
        const st = questions.get(id);
        if (!st) return ctx.answerCallbackQuery({ text: 'Already answered or expired' });
        if (action === 'term') { st.answer(undefined); return ctx.answerCallbackQuery({ text: 'Answer it in the terminal' }); }
        if (action === 'done') {
          if (!st.selected.size) return ctx.answerCallbackQuery({ text: 'Pick at least one option' });
          st.answer([...st.selected].sort((a, b) => a - b).map((j) => st.options[j]).join(', '));
          return ctx.answerCallbackQuery({ text: 'Sent' });
        }
        const j = Number(action);
        if (!Number.isInteger(j) || j < 0 || j >= st.options.length) return ctx.answerCallbackQuery();
        if (st.multi) {
          if (st.selected.has(j)) st.selected.delete(j); else st.selected.add(j);
          await ctx.editMessageReplyMarkup({ reply_markup: questionKeyboard(id, st) });
          return ctx.answerCallbackQuery();
        }
        st.answer(st.options[j]);
        return ctx.answerCallbackQuery({ text: st.options[j].slice(0, 190) });
      }
      if (kind === 'adopt') {
        const { machine, id: pid } = splitKey(rest);
        await ctx.answerCallbackQuery({ text: 'Taking over…' });
        try {
          const s = await fleet.node(machine).adopt(pid, { kill: true, force: true });
          await ctx.editMessageReplyMarkup().catch(() => {});
          await ctx.reply(`📥 Now session ${s.id} (${s.project}). Look for its topic; in a terminal: cchub s attach ${s.id}`);
        } catch (e: any) { await ctx.reply(`❌ ${e.message}`); }
        return;
      }
      if (kind === 'dup') {
        const d = parseDupData(rest);
        if (!d) return ctx.answerCallbackQuery({ text: 'Bad button' });
        await ctx.answerCallbackQuery({ text: 'Stopping…' });
        try {
          await fleet.node(d.machine).stopDuplicate(d.pid, d.id); // the node re-checks that pid is still a duplicate of that session
          await ctx.editMessageReplyMarkup().catch(() => {});
          await ctx.reply(`🛑 Stopped the outside copy (pid ${d.pid}). Session ${d.id} continues here.`);
        } catch (e: any) { await ctx.reply(`❌ ${e.message}`); }
        return;
      }
      if (kind === 'trust') { const { s, n } = target(); await n.trust(s.id); await ctx.editMessageReplyMarkup(); return ctx.answerCallbackQuery({ text: 'Trusted' }); }
      if (kind === 'resume') {
        const { s, n } = target();
        if (s.status !== 'exited') return ctx.answerCallbackQuery({ text: 'Already running' });
        await n.resume(s.id); await ctx.editMessageReplyMarkup().catch(() => {}); return ctx.answerCallbackQuery({ text: 'Resuming…' });
      }
      if (kind === 'kill') { const { s, n } = target(); await n.kill(s.id); return ctx.answerCallbackQuery({ text: 'Killed' }); }
      return ctx.answerCallbackQuery();
    } catch (e: any) {
      return ctx.answerCallbackQuery({ text: e.message.slice(0, 190) });
    }
  });

  // Photos / files (optionally with a caption): save them and point Claude at the file.
  /** The user's text plus what they replied to (quoted), with the replied image/file uploaded to the session's machine. */
  async function replyText(m: any, text: string, s: FSession, node: NodeApi): Promise<string> {
    const rc = replyContext(m);
    let saved: string | undefined;
    if (rc?.media && !fileTooBig(rc.media.size, !!loadConfig().telegram.apiRoot, s.machine !== fleet.localMachine)) {
      try {
        const f = await downloadFile(bot, cfg.telegram.token!, rc.media.fileId, rc.media.name);
        saved = await node.upload(s.id, f.name, f.data);
      } catch (e: any) { log(`reply media for ${s.id}: ${e.message}`); }
    }
    return withReply(text, rc, saved);
  }

  bot.on(['message:photo', 'message:document'], async (ctx) => {
    const s = inSession(ctx);
    if (!s) { if (!(await explainMissing(ctx))) await ctx.reply('Send files inside a session topic.'); return; }
    const node = nodeOf(s);
    if (!node.online) return explainMissing(ctx);
    if (s.status === 'exited') return ctx.reply('Session has exited. /resume first.');
    try {
      const m = ctx.message;
      const file = m.photo ? m.photo[m.photo.length - 1] : m.document!;
      const tooBig = fileTooBig(file.file_size, !!loadConfig().telegram.apiRoot, s.machine !== fleet.localMachine);
      if (tooBig) { await ctx.reply(`⚠️ ${tooBig}`); return; }
      const f = await downloadFile(bot, cfg.telegram.token!, file.file_id, m.document?.file_name ?? (m.photo ? 'photo.jpg' : undefined));
      const saved = await node.upload(s.id, f.name, f.data);
      const kind = m.photo ? 'an image' : 'a file';
      const text = `${m.caption?.trim() || `(no caption — look at ${kind} I sent)`}\n\n[The user attached ${kind} from Telegram: ${saved} — read it with the Read tool]`;
      await node.send(s.id, await replyText(m, text, s, node));
      await ctx.react('👀').catch(() => {});
    } catch (e: any) {
      await ctx.reply(`❌ ${e.message}`);
    }
  });

  // ---------- /tasks: the project's docs/tasks, grouped; tap an id for details, status and sessions ----------
  /** Project last listed per topic, so /t_task_012 knows where to look outside a session topic. */
  const taskContext = new Map<number, { machine: string; project: string }>();
  /** Button tokens -> task (callback data is limited to 64 bytes). */
  const taskTokens = new Map<string, { machine: string; project: string; id: string }>();
  const taskToken = (machine: string, project: string, id: string) => {
    const t = crypto.randomBytes(4).toString('hex');
    taskTokens.set(t, { machine, project, id });
    if (taskTokens.size > 500) taskTokens.delete(taskTokens.keys().next().value!);
    return t;
  };
  const threadOf = (ctx: Context) => ctx.msg?.message_thread_id ?? 0;
  const projectLabel = (machine: string, project: string) => `${project}${multi() ? ` (${machine})` : ''}`;
  const tooOld = (e: any, machine: string) => /unknown method/.test(e?.message ?? '') ? `cchub on ${machine} is too old for tasks — it updates itself within the hour, or /upgrade` : e?.message;

  cmd('tasks', async (ctx) => {
    const words = String(ctx.match ?? '').trim().split(/\s+/).filter(Boolean);
    const here = inSession(ctx);
    let target: { machine: string; project: string } | undefined;
    const projects = await allProjects();
    const first = words[0];
    if (first) {
      const [m, p] = first.includes(':') ? first.split(':', 2) : [undefined, first];
      const hits = projects.filter((g) => (!m || g.node.machine === m) && g.projects.some((x) => x.name === p));
      if (hits.length === 1) { target = { machine: hits[0].node.machine, project: p }; words.shift(); }
      else if (hits.length > 1) return ctx.reply(`"${p}" exists on ${hits.map((g) => g.node.machine).join(', ')}. Use /tasks <machine>:${p}`);
    }
    if (!target && here) target = { machine: here.machine, project: here.project };
    const { filter, group } = parseTaskArgs(words);
    if (!target) { // General: one line per project
      const rows: { label: string; tasks: any[]; machine: string; project: string }[] = [];
      await Promise.all(projects.flatMap((g) => g.projects.map(async (p) => {
        try { rows.push({ label: projectLabel(g.node.machine, p.name), tasks: await g.node.tasks(p.name), machine: g.node.machine, project: p.name }); }
        catch (e: any) { rows.push({ label: `${projectLabel(g.node.machine, p.name)} ⚠ ${tooOld(e, g.node.machine)}`, tasks: [], machine: g.node.machine, project: p.name }); }
      })));
      rows.sort((a, b) => a.label.localeCompare(b.label));
      const kb = new InlineKeyboard();
      rows.filter((r) => r.tasks.length).forEach((r, i) => { kb.text(`📋 ${r.label}`, `tl:${taskToken(r.machine, r.project, '')}`); if (i % 2) kb.row(); });
      return ctx.reply(formatTaskSummary(rows), { reply_markup: kb });
    }
    const node = fleet.node(target.machine);
    let tasks;
    try { tasks = await node.tasks(target.project); } catch (e: any) { return ctx.reply(`❌ ${tooOld(e, target.machine)}`); }
    taskContext.set(threadOf(ctx), target);
    const text = formatTaskList(projectLabel(target.machine, target.project), tasks, node.sessions().filter((x) => x.project === target!.project), filter, group);
    return replyLong(ctx, text);
  });

  async function showTask(ctx: Context, where: { machine: string; project: string }, id: string) {
    const node = fleet.node(where.machine);
    let t;
    try { [t] = await node.tasks(where.project, id); } catch (e: any) { return ctx.reply(`❌ ${tooOld(e, where.machine)}`); }
    if (!t) return ctx.reply(`❌ ${id} not found in ${where.project}. /tasks`);
    const tok = taskToken(where.machine, where.project, id);
    const kb = new InlineKeyboard();
    const statuses = ['IN_PROGRESS', 'IN_REVIEW', 'IN_TESTING', 'BLOCKED', 'TODO', 'DONE'].filter((x) => x !== t.status);
    statuses.forEach((st, i) => { kb.text(`${STATUS_ICON[st]} ${st.replace('IN_', '').toLowerCase()}`, `tk:${tok}:s=${st}`); if (i === 2) kb.row(); });
    kb.row().text('▶ New session on it', `tk:${tok}:new`);
    const here = inSession(ctx);
    if (here && here.machine === where.machine && here.project === where.project && here.status !== 'exited') kb.text('📨 Give to this session', `tk:${tok}:send`);
    return ctx.reply(formatTaskDetail(projectLabel(where.machine, where.project), t, node.sessions().filter((x) => x.project === where.project)), { reply_markup: kb });
  }

  bot.hears(/^\/t_(task|bug|debt)_\d{3,}/i, async (ctx) => {
    const id = taskIdOfCommand(ctx.message?.text ?? '');
    if (!id) return;
    const here = inSession(ctx);
    const where = here ? { machine: here.machine, project: here.project } : taskContext.get(threadOf(ctx));
    if (!where) return ctx.reply('Which project? List it first: /tasks <project>');
    return showTask(ctx, where, id);
  });

  bot.on('message:text', async (ctx) => {
    const login = logins.get(loginKey(ctx));
    if (login && !ctx.message.text.startsWith('/')) {
      logins.delete(loginKey(ctx));
      if (Date.now() - login.at < LOGIN_TTL) return finishLogin(ctx, login.machine, ctx.message.text);
    }
    const s = inSession(ctx);
    if (!s) {
      if (await explainMissing(ctx)) return;
      if (ctx.chat.id === chatId() || ctx.chat.type === 'private') await ctx.reply('Not a session topic. /sessions, /new <project>, /help');
      return;
    }
    const node = nodeOf(s);
    if (!node.online) return explainMissing(ctx);
    if (s.status === 'exited') return ctx.reply('Session has exited. /resume first.');
    if (s.waitingFor === TRUST_MSG) return ctx.reply('Claude is waiting for the folder-trust answer: /trust');
    // Answers to open requests: "Q2: …" picks one; a reply to a request's message answers that one;
    // otherwise plain text answers the oldest open question (option numbers pick options).
    const open = openIn(keyOf(s));
    if (open.length) {
      const coded = codedAnswer(ctx.message.text);
      const replyTo = ctx.message.reply_to_message?.message_id;
      const target = coded ? open.find((r) => r.code === coded.code) : replyTo ? open.find((r) => r.msg() === replyTo) : undefined;
      if (coded && !target) return ctx.reply(`❌ ${coded.code} is not waiting. Open here: ${open.map((r) => r.code).join(', ')}`);
      const r = target ?? open.find((x) => questions.has(x.id));
      if (r) {
        const err = r.typed(coded ? coded.rest : ctx.message.text);
        if (err) return ctx.reply(err);
        await ctx.react('👀').catch(() => {});
        return;
      }
    }
    // A dialog open in the terminal (question handed back, permission prompt...) would take this text as
    // its answer: keystrokes pick options and Enter submits. Hold it and offer the keys instead.
    // any status: Claude Code also opens dialogs that send no notification (e.g. auto-mode setup after a turn)
    const screen = s.status === 'starting' ? '' : await node.screen(s.id, 40).catch(() => '');
    if (screen && dialogOnScreen(screen)) {
      // a bare option number picks it in the terminal dialog; show the result
      if (/^[1-9]$/.test(ctx.message.text.trim())) {
        await node.keys(s.id, [ctx.message.text.trim()]);
        await new Promise((r) => setTimeout(r, 800));
        const now = await node.screen(s.id, 60).catch(() => '');
        return ctx.reply(screenMessage(s.id, now), { link_preview_options: { is_disabled: true }, reply_markup: screenKeys() });
      }
      return ctx.reply(`⚠ Your message was NOT sent: Claude is waiting on this dialog (typing would go into it):\n\n${escHtml(dialogText(screen))}\n\nAnswer with the buttons (↑ ↓ ↵, numbers, ⎋ Esc to close it) or send just the option number, then send your message again.`, { reply_markup: dialogKeys(), parse_mode: 'HTML' });
    }
    try {
      const r: any = await node.send(s.id, await replyText(ctx.message, ctx.message.text, s, node));
      await ctx.react('👀').catch(() => {});
      if (r?.queued) await ctx.reply('⏳ Claude is still starting; your message is queued and goes in as soon as it is ready.');
    } catch (e: any) {
      await ctx.reply(sendError(e.message, s.machine));
    }
  });

  bot.catch((e) => log('telegram error:', e.message));
  await bot.api.setMyCommands(BOT_COMMANDS).catch((e) => log('telegram setMyCommands:', e.description ?? e.message));
  // keep updates that arrived while the daemon was restarting (Telegram holds them ~24h)
  // after /update restarted this machine: say so where it was asked
  const notice = readJson<{ chat?: number; thread?: number; text?: string } | null>(noticeFile(), null);
  if (notice?.chat && notice.text) {
    try { fs.unlinkSync(noticeFile()); } catch { /* gone */ }
    void bot.api.sendMessage(notice.chat, notice.text, notice.thread ? { message_thread_id: notice.thread } : {}).catch(() => {});
  }
  // A failed getUpdates (409: another machine polls this bot, network...) must not take the daemon down: retry.
  void (async () => {
    let conflict = false;
    for (;;) {
      try {
        await bot.start({ drop_pending_updates: false, onStart: () => { conflict = false; log(`telegram: @${me.username} polling, chat ${chatId() ?? '(not bound: /bind in a forum group)'}`); } });
        return; // bot.stop()
      } catch (e: any) {
        const is409 = e?.error_code === 409;
        if (!(is409 && conflict)) log(is409 ? 'telegram: another machine is polling this bot (409); only one hub may run it. Retrying every 30s' : `telegram polling failed: ${e?.message ?? e}; retrying in 30s`);
        conflict = is409;
        await new Promise((r) => setTimeout(r, 30_000));
      }
    }
  })();
  return bot;
}
