/**
 * Plan usage (the numbers behind Claude Code's /usage): read the OAuth token Claude Code keeps in
 * ~/.claude/.credentials.json and ask api.anthropic.com/api/oauth/usage. Read-only: the token is
 * never refreshed here (that would rotate Claude Code's own credentials); a running Claude does it.
 */
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { ipv4Agent } from '@cchub/core';

export interface UsageLimit { label: string; percent: number; resetsAt?: string; severity?: string; active?: boolean }
export interface PlanUsage {
  machine?: string;
  plan?: string;
  /** Claude account the numbers belong to (e-mail). */
  account?: string;
  limits: UsageLimit[];
  extra?: string;
  error?: string;
  fetchedAt: string;
}

const credentialsFile = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), '.credentials.json');

function getJson(url: string, headers: Record<string, string>): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers, agent: ipv4Agent, timeout: 15_000 }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }); } catch { resolve({ status: res.statusCode ?? 0, body: text }); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/** Turn the API answer into labelled limits (newer `limits` array, else five_hour / seven_day). */
export function parseUsage(body: any): UsageLimit[] {
  if (Array.isArray(body?.limits) && body.limits.length) {
    return body.limits.map((l: any): UsageLimit => {
      const model = l.scope?.model?.display_name;
      const label = l.kind === 'session' ? 'Session (5h)'
        : l.kind === 'weekly_all' ? 'Week · all models'
        : l.kind === 'weekly_scoped' ? `Week · ${model ?? l.scope?.surface ?? 'scoped'}`
        : String(l.kind ?? 'limit').replace(/_/g, ' ');
      return { label, percent: Number(l.percent ?? 0), resetsAt: l.resets_at ?? undefined, severity: l.severity, active: !!l.is_active };
    });
  }
  const out: UsageLimit[] = [];
  const add = (label: string, x: any) => { if (x && typeof x.utilization === 'number') out.push({ label, percent: x.utilization, resetsAt: x.resets_at ?? undefined }); };
  add('Session (5h)', body?.five_hour);
  add('Week · all models', body?.seven_day);
  add('Week · Opus', body?.seven_day_opus);
  add('Week · Sonnet', body?.seven_day_sonnet);
  return out;
}

/** E-mail of the account Claude Code is logged in with (kept in .claude.json next to the config). */
export function accountEmail(): string | undefined {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  const file = dir ? path.join(dir, '.claude.json') : path.join(os.homedir(), '.claude.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).oauthAccount?.emailAddress || undefined; } catch { return undefined; }
}

let cache: { at: number; value: PlanUsage } | undefined;

export async function planUsage(maxAgeMs = 60_000): Promise<PlanUsage> {
  if (cache && Date.now() - cache.at < maxAgeMs) return cache.value;
  const fetchedAt = new Date().toISOString();
  const account = accountEmail();
  let oauth: any;
  try { oauth = JSON.parse(fs.readFileSync(credentialsFile(), 'utf8')).claudeAiOauth; } catch { /* no file */ }
  if (!oauth?.accessToken) return { account, limits: [], fetchedAt, error: 'Claude is not logged in with a subscription on this machine (no ~/.claude/.credentials.json)' };
  const plan = [oauth.subscriptionType, String(oauth.rateLimitTier ?? '').replace(/^default_claude_/, '')].filter(Boolean).join(' · ') || undefined;
  if (oauth.expiresAt && oauth.expiresAt < Date.now()) {
    return { plan, account, limits: [], fetchedAt, error: 'login token expired; it refreshes the next time Claude runs on this machine' };
  }
  try {
    const r = await getJson('https://api.anthropic.com/api/oauth/usage', {
      authorization: `Bearer ${oauth.accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'user-agent': 'cchub',
      accept: 'application/json',
    });
    if (r.status !== 200) return { plan, account, limits: [], fetchedAt, error: `usage API answered HTTP ${r.status}` };
    const ex = r.body?.extra_usage;
    const extra = ex?.is_enabled ? `Extra usage: ${ex.used_credits ?? 0}${ex.monthly_limit ? ` / ${ex.monthly_limit}` : ''} ${ex.currency ?? ''}`.trim() : undefined;
    const value: PlanUsage = { plan, account, limits: parseUsage(r.body), extra, fetchedAt };
    cache = { at: Date.now(), value };
    return value;
  } catch (e: any) {
    return { plan, account, limits: [], fetchedAt, error: `usage API: ${e.message}` };
  }
}

function bar(pct: number, width = 10): string {
  const n = Math.max(0, Math.min(width, Math.round((pct / 100) * width)));
  return '▓'.repeat(n) + '░'.repeat(width - n);
}

function untilText(iso: string, now: number): string {
  const ms = Date.parse(iso) - now;
  if (!(ms > 0)) return 'now';
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h${String(m % 60).padStart(2, '0')}` : `${Math.round(h / 24)}d`;
}

function clock(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())} ${p(d.getDate())}/${p(d.getMonth() + 1)}`;
}

export interface UsageAlert { machine: string; account?: string; label: string; percent: number; threshold: number; resetsAt?: string; kind: 'up' | 'reset' }

/**
 * Compare fresh limits with what was announced before (state: "<machine>|<label>" -> highest
 * threshold announced, mutated). New alerts when a higher threshold is crossed; a "reset" when a
 * limit that was alerted drops back under the lowest threshold.
 */
export function usageAlerts(machine: string, limits: UsageLimit[], thresholds: number[], state: Record<string, number>, account?: string): UsageAlert[] {
  const ts = [...thresholds].sort((a, b) => a - b);
  if (!ts.length) return [];
  const out: UsageAlert[] = [];
  for (const l of limits) {
    const key = `${machine}|${l.label}`;
    const prev = state[key] ?? 0;
    const hit = ts.filter((t) => l.percent >= t).pop() ?? 0;
    if (hit > prev) out.push({ machine, account, label: l.label, percent: l.percent, threshold: hit, resetsAt: l.resetsAt, kind: 'up' });
    else if (prev > 0 && l.percent < ts[0]) out.push({ machine, account, label: l.label, percent: l.percent, threshold: 0, resetsAt: l.resetsAt, kind: 'reset' });
    state[key] = hit > prev || l.percent < ts[0] ? hit : prev;
  }
  return out;
}

export function formatAlert(a: UsageAlert, showMachine: boolean, now = Date.now()): string {
  const where = showMachine ? ` (${a.machine})` : '';
  const who = a.account ? `\n👤 ${a.account}` : '';
  if (a.kind === 'reset') return `🟢 ${a.label}${where} has reset: ${Math.round(a.percent)}% used.${who}`;
  const icon = a.threshold >= 95 ? '🔴' : '🟠';
  const reset = a.resetsAt ? ` Resets in ${untilText(a.resetsAt, now)} (${clock(a.resetsAt)}).` : '';
  return `${icon} ${a.label}${where} at ${Math.round(a.percent)}% of the plan limit.${reset}${who}`;
}

export function formatUsage(u: PlanUsage, now = Date.now()): string {
  const head = `📊 ${u.machine ? `${u.machine}` : 'Claude usage'}${u.plan ? ` — ${u.plan}` : ''}${u.account ? `\n👤 ${u.account}` : ''}`;
  if (u.error) return `${head}\n❌ ${u.error}`;
  const lines = u.limits.map((l) => {
    const icon = l.severity && l.severity !== 'normal' ? (l.percent >= 100 ? '🔴' : '🟠') : l.percent >= 95 ? '🔴' : l.percent >= 80 ? '🟠' : '🟢';
    const reset = l.resetsAt ? `\n   resets in ${untilText(l.resetsAt, now)} (${clock(l.resetsAt)})` : '';
    return `${icon} ${l.label}\n   ${bar(l.percent)} ${Math.round(l.percent)}%${reset}`;
  });
  if (u.extra) lines.push(`💳 ${u.extra}`);
  return [head, ...(lines.length ? lines : ['(no limits reported)'])].join('\n');
}
