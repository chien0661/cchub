/**
 * Outbound files: Claude (via ~/.cchub/bin/send-to-telegram) or the user (/get) sends images,
 * videos and reports from a session's machine to its Telegram topic.
 *
 * The session's machine prepares the files (resolve, check size, pick a Telegram kind, convert
 * odd video formats to MP4 when ffmpeg is installed); the hub's Telegram bot delivers them.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { paths } from '@cchub/core';

export type OutKind = 'photo' | 'video' | 'animation' | 'audio' | 'document';

export interface OutFile {
  name: string;
  kind: OutKind;
  size: number;
  /** Local path (same machine as the bot), or */
  path?: string;
  /** base64 bytes (file travelled from a node). */
  data?: string;
}

export interface OutMessage {
  /** Plain text sent before the files (progress note, test summary...). */
  text?: string;
  /** Caption for the files (put on the first one when short enough). */
  caption?: string;
  files: OutFile[];
  silent?: boolean;
}

export interface DeliveryResult {
  sent: { name: string; as: OutKind }[];
  errors: string[];
  notes: string[];
}

/** Bot API upload limit (sendDocument/sendVideo); photos are capped lower. */
export const MAX_FILE = 50 * 1024 * 1024;
export const MAX_PHOTO = 10 * 1024 * 1024;
export const MAX_CAPTION = 1024;

const PHOTO = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const VIDEO = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi']);
const AUDIO = new Set(['.mp3', '.m4a']);

export function fileKind(name: string, size: number, asDocument = false): OutKind {
  if (asDocument) return 'document';
  const ext = path.extname(name).toLowerCase();
  if (PHOTO.has(ext)) return size <= MAX_PHOTO ? 'photo' : 'document';
  if (ext === '.gif') return 'animation';
  if (VIDEO.has(ext)) return 'video';
  if (AUDIO.has(ext)) return 'audio';
  return 'document';
}

/** Group files the way Telegram allows: 2-10 photos/videos together, or 2-10 documents together. */
export function planDelivery(files: OutFile[]): OutFile[][] {
  const batches: OutFile[][] = [];
  const visual = files.filter((f) => f.kind === 'photo' || f.kind === 'video');
  const docs = files.filter((f) => f.kind === 'document');
  const single = files.filter((f) => f.kind === 'animation' || f.kind === 'audio');
  for (const group of [visual, docs]) {
    for (let i = 0; i < group.length; i += 10) batches.push(group.slice(i, i + 10));
  }
  for (const f of single) batches.push([f]);
  return batches;
}

/** Only a hit is cached: installing ffmpeg later works without restarting the daemon. */
let ffmpegFound = false;
function ffmpeg(): string | null {
  if (!ffmpegFound) ffmpegFound = spawnSync('ffmpeg', ['-version'], {windowsHide: true,  stdio: 'ignore' }).status === 0;
  return ffmpegFound ? 'ffmpeg' : null;
}

/** Telegram plays MP4 (H.264) inline; other containers are converted when ffmpeg is available. */
function toMp4(src: string, notes: string[]): string | undefined {
  const bin = ffmpeg();
  if (!bin) {
    notes.push(`${path.basename(src)}: sent as a file (install ffmpeg so videos are converted to MP4 and play inline)`);
    return undefined;
  }
  const dir = path.join(paths.home, 'outbox');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `${Date.now()}-${path.basename(src, path.extname(src))}.mp4`);
  const r = spawnSync(bin, ['-y', '-loglevel', 'error', '-i', src, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
    '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-movflags', '+faststart', '-c:a', 'aac', dest],
  { encoding: 'utf8', timeout: 10 * 60_000, windowsHide: true });
  if (r.status !== 0 || !fs.existsSync(dest)) {
    notes.push(`${path.basename(src)}: MP4 conversion failed, sent as a file (${(r.stderr || r.error?.message || '').trim().slice(0, 200)})`);
    return undefined;
  }
  return dest;
}

/** Delete converted files older than a day. */
function cleanOutbox(): void {
  const dir = path.join(paths.home, 'outbox');
  try {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (Date.now() - fs.statSync(p).mtimeMs > 86_400_000) fs.rmSync(p, { force: true });
    }
  } catch { /* no outbox yet */ }
}

export function expandHome(p: string): string {
  return p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

/**
 * Resolve and check files on this machine. Relative paths are taken from `cwd`.
 * Throws with a message Claude/the user can act on (missing file, too large...).
 */
export function prepareFiles(cwd: string, inputs: string[], opts: { asDocument?: boolean } = {}): { files: OutFile[]; notes: string[] } {
  cleanOutbox();
  const notes: string[] = [];
  const files: OutFile[] = [];
  for (const raw of inputs) {
    const p = path.resolve(cwd, expandHome(String(raw)));
    let st: fs.Stats;
    try { st = fs.statSync(p); } catch { throw new Error(`no such file: ${p}`); }
    if (!st.isFile()) throw new Error(`not a file: ${p}`);
    if (!st.size) throw new Error(`empty file: ${p}`);
    let file: OutFile = { name: path.basename(p), path: p, size: st.size, kind: fileKind(p, st.size, opts.asDocument) };
    if (file.kind === 'video' && !/\.(mp4|m4v)$/i.test(p)) {
      const mp4 = toMp4(p, notes);
      file = mp4
        ? { name: path.basename(p).replace(/\.[^.]+$/, '.mp4'), path: mp4, size: fs.statSync(mp4).size, kind: 'video' }
        : { ...file, kind: 'document' };
    }
    if (file.size > MAX_FILE) {
      throw new Error(`${file.name} is ${(file.size / 1048576).toFixed(1)} MB; Telegram bots can send at most 50 MB per file (compress it, shorten the video or split it)`);
    }
    files.push(file);
  }
  return { files, notes };
}

/** Inline the bytes so the message can travel over the hub link. */
export function inlineFiles(msg: OutMessage): OutMessage {
  return { ...msg, files: msg.files.map((f) => (f.data || !f.path ? f : { ...f, path: undefined, data: fs.readFileSync(f.path).toString('base64') })) };
}

export function formatResult(r: DeliveryResult): string {
  const lines = r.sent.map((s) => `sent ${s.name} (${s.as})`);
  lines.push(...r.notes.map((n) => `note: ${n}`), ...r.errors.map((e) => `error: ${e}`));
  return lines.join('\n');
}
