import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const SKIP_DIRS = new Set(['node_modules', '.git', 'dist-cache']);

export function readJson<T = any>(file: string, fallback?: T): T {
  if (!fs.existsSync(file)) {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing file: ${file}`);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

export function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

/** Recursively list files (relative, posix separators), skipping node_modules/.git. */
export function walk(dir: string, opts: { skip?: Set<string> } = {}): string[] {
  const skip = opts.skip ?? SKIP_DIRS;
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  const rec = (abs: string, rel: string) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (skip.has(e.name)) continue;
      const a = path.join(abs, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) rec(a, r);
      else if (e.isFile()) out.push(r);
    }
  };
  rec(dir, '');
  return out.sort();
}

export function copyDir(src: string, dst: string, opts: { skip?: Set<string> } = {}): void {
  for (const rel of walk(src, opts)) {
    const to = path.join(dst, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(src, rel), to);
    fs.chmodSync(to, fs.statSync(path.join(src, rel)).mode);
  }
}

export function hashFile(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Stable hash of a directory's file names + contents (ignores node_modules/.git). */
export function hashDir(dir: string): string {
  const h = crypto.createHash('sha256');
  for (const rel of walk(dir)) {
    h.update(rel + '\0');
    h.update(fs.readFileSync(path.join(dir, rel)));
    h.update('\0');
  }
  return h.digest('hex');
}

export function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** Deep merge for settings: objects merge recursively, arrays union (order kept), scalars from `over` win. */
export function mergeSettings(base: any, over: any): any {
  if (Array.isArray(base) && Array.isArray(over)) {
    const seen = new Set(base.map((x) => JSON.stringify(x)));
    return [...base, ...over.filter((x) => !seen.has(JSON.stringify(x)))];
  }
  if (base && over && typeof base === 'object' && typeof over === 'object' && !Array.isArray(base) && !Array.isArray(over)) {
    const out: any = { ...base };
    for (const [k, v] of Object.entries(over)) out[k] = k in base ? mergeSettings(base[k], v) : v;
    return out;
  }
  return over === undefined ? base : over;
}
