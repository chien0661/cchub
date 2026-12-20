/**
 * What a machine is using right now: CPU (sampled over a short window), memory, swap, disks.
 * Linux reads /proc and `df`; elsewhere it falls back to what node:os knows.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

export interface DiskUse { mount: string; total: number; used: number }
export interface Resources {
  machine?: string;
  host: string;
  platform: string;
  cpus: number;
  /** Busy CPU over the sample, 0–100. */
  cpuPercent: number;
  load: number[];
  memTotal: number;
  /** Memory programs can still get (MemAvailable on Linux, free + cache). */
  memAvailable: number;
  swapTotal: number;
  swapFree: number;
  disks: DiskUse[];
  uptime: number;
  /** cchub sessions on the machine (filled by the caller). */
  sessions?: number;
  error?: string;
}

const ticks = () => os.cpus().reduce((a, c) => {
  const t = c.times;
  return { idle: a.idle + t.idle, total: a.total + t.idle + t.user + t.nice + t.sys + t.irq };
}, { idle: 0, total: 0 });

function meminfo(): Record<string, number> {
  try {
    const out: Record<string, number> = {};
    for (const l of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
      const m = /^(\w+):\s+(\d+)\s*kB/.exec(l);
      if (m) out[m[1]] = Number(m[2]) * 1024;
    }
    return out;
  } catch { return {}; }
}

const SKIP_FS = /^(tmpfs|devtmpfs|squashfs|overlay|efivarfs|ramfs|proc|sysfs|cgroup2?|none|udev|shm|snapfuse|fuse\.snapfuse)$/;

/** Real filesystems from `df` (one line per device, the shortest mount wins; small ones like /boot are dropped). */
export function parseDf(out: string): DiskUse[] {
  const byDev = new Map<string, DiskUse>();
  for (const line of out.trim().split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 7) continue;
    const [dev, type, size, used] = f;
    const mount = f.slice(6).join(' ');
    if (SKIP_FS.test(type) || /^\/(snap|boot|run|sys|proc|dev)(\/|$)/.test(mount) || mount.startsWith('/usr/lib/wsl') || mount.startsWith('/mnt/wsl') || mount === '/init') continue;
    const total = Number(size) * 1024;
    if (!(total >= 2 ** 30)) continue; // under 1 GB: not interesting
    const d = { mount, total, used: Number(used) * 1024 };
    const prev = byDev.get(dev);
    if (!prev || mount.length < prev.mount.length) byDev.set(dev, d);
  }
  return [...byDev.values()].sort((a, b) => a.mount.localeCompare(b.mount));
}

function disks(): DiskUse[] {
  try {
    return parseDf(execFileSync('df', ['-kPT'], {windowsHide: true,  encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch (e: any) {
    // df exits non-zero when one mount fails (e.g. a stale network drive) but still prints the rest
    if (typeof e?.stdout === 'string' && e.stdout) return parseDf(e.stdout);
    try {
      const s = fs.statfsSync(os.homedir());
      return [{ mount: os.homedir(), total: s.blocks * s.bsize, used: (s.blocks - s.bfree) * s.bsize }];
    } catch { return []; }
  }
}

export async function readResources(sampleMs = 500): Promise<Resources> {
  const a = ticks();
  await new Promise((r) => setTimeout(r, sampleMs));
  const b = ticks();
  const busy = b.total - a.total > 0 ? (1 - (b.idle - a.idle) / (b.total - a.total)) * 100 : 0;
  const mi = meminfo();
  return {
    host: os.hostname(),
    platform: `${os.platform()} ${os.release()}`,
    cpus: os.cpus().length,
    cpuPercent: Math.round(Math.max(0, Math.min(100, busy))),
    load: os.loadavg().map((x) => Math.round(x * 100) / 100),
    memTotal: mi.MemTotal ?? os.totalmem(),
    memAvailable: mi.MemAvailable ?? os.freemem(),
    swapTotal: mi.SwapTotal ?? 0,
    swapFree: mi.SwapFree ?? 0,
    disks: disks(),
    uptime: os.uptime(),
  };
}

const gb = (n: number) => `${(n / 2 ** 30).toFixed(n >= 100 * 2 ** 30 ? 0 : 1)}G`;
const dot = (pct: number) => (pct >= 90 ? '🔴' : pct >= 75 ? '🟠' : '🟢');
const bar = (pct: number) => { const n = Math.round(pct / 10); return '▰'.repeat(n) + '▱'.repeat(10 - n); };
const pctOf = (used: number, total: number) => (total > 0 ? Math.round((used / total) * 100) : 0);

function uptimeText(s: number): string {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

/** Plain text for Telegram / the terminal; short lines so it reads on a phone. */
export function formatResources(r: Resources): string {
  const name = r.machine ?? r.host;
  if (r.error) return `⚠️ ${name}: ${r.error}`;
  const memUsed = r.memTotal - r.memAvailable;
  const mem = pctOf(memUsed, r.memTotal);
  const lines = [
    `🖥 ${name}${r.machine && r.host !== r.machine ? ` (${r.host})` : ''} · up ${uptimeText(r.uptime)}${r.sessions !== undefined ? ` · ${r.sessions} session(s)` : ''}`,
    `${dot(r.cpuPercent)} CPU  ${bar(r.cpuPercent)} ${r.cpuPercent}% of ${r.cpus} cores · load ${r.load.map((x) => x.toFixed(1)).join(' ')}`,
    `${dot(mem)} RAM  ${bar(mem)} ${mem}% · ${gb(memUsed)}/${gb(r.memTotal)} (${gb(r.memAvailable)} free)`,
  ];
  if (r.swapTotal > 0) {
    const sw = pctOf(r.swapTotal - r.swapFree, r.swapTotal);
    lines.push(`${dot(sw)} Swap ${bar(sw)} ${sw}% · ${gb(r.swapTotal - r.swapFree)}/${gb(r.swapTotal)}`);
  }
  for (const d of r.disks) {
    const p = pctOf(d.used, d.total);
    lines.push(`${dot(p)} Disk ${d.mount}  ${bar(p)} ${p}% · ${gb(d.total - d.used)} free of ${gb(d.total)}`);
  }
  return lines.join('\n');
}
