/**
 * Telegram text for /tasks: a project's tasks grouped by status (or type / priority), a summary across projects,
 * and one task in detail. Task ids become tappable commands: TASK-012 -> /t_task_012.
 */
import type { TaskInfo } from '@cchub/core';

export const STATUS_ICON: Record<string, string> = {
  IN_PROGRESS: '🔨', IN_REVIEW: '👀', CLARIFICATION_NEEDED: '❓', IN_TESTING: '🧪', DOCUMENTING: '📚', BLOCKED: '⛔', TODO: '📝', DONE: '✅',
};
const STATUS_ORDER = Object.keys(STATUS_ICON);
const PRIO_ICON: Record<string, string> = { high: '🔴', medium: '🟡', low: '⚪' };
const TYPE_ICON: Record<string, string> = { feature: '✨', bug: '🐞', debt: '🧹' };

export type GroupBy = 'status' | 'type' | 'priority';
/** Which tasks to list: active = everything but DONE (DONE only counted). */
export type TaskFilter = 'active' | 'all' | 'done' | string;

/** A session working on a task: its title or last prompt names the task id. */
export interface TaskSession { id: string; status: string; title?: string; lastPrompt?: string }

export const taskCommand = (id: string) => `/t_${id.toLowerCase().replace('-', '_')}`;
/** "/t_task_012" -> "TASK-012" */
export function taskIdOfCommand(text: string): string | undefined {
  const m = /^\/t_(task|bug|debt)_(\d{3,})(?:@\w+)?\b/i.exec(text.trim());
  return m ? `${m[1].toUpperCase()}-${m[2]}` : undefined;
}

export function sessionsOn(id: string, sessions: TaskSession[]): TaskSession[] {
  const re = new RegExp(`\\b${id.replace('-', '-?')}\\b`, 'i');
  return sessions.filter((s) => s.status !== 'exited' && (re.test(s.title ?? '') || re.test(s.lastPrompt ?? '')));
}

const SESSION_ICON: Record<string, string> = { working: '◐', waiting: '⚠', idle: '●', starting: '…' };

function line(t: TaskInfo, sessions: TaskSession[], showStatus: boolean): string {
  const on = sessionsOn(t.id, sessions).map((s) => `${SESSION_ICON[s.status] ?? '•'}${s.id}`).join(' ');
  const title = t.title.length > 60 ? `${t.title.slice(0, 59)}…` : t.title;
  const icons = `${PRIO_ICON[t.priority?.toLowerCase() ?? ''] ?? ''}${TYPE_ICON[t.type?.toLowerCase() ?? ''] ?? ''}`;
  return `${taskCommand(t.id)} ${showStatus ? STATUS_ICON[t.status] ?? '' : ''}${icons} ${title}${on ? `  ← ${on}` : ''}`;
}

export function parseTaskArgs(words: string[]): { filter: TaskFilter; group: GroupBy } {
  let filter: TaskFilter = 'active';
  let group: GroupBy = 'status';
  for (const w of words.map((x) => x.toLowerCase())) {
    if (w === 'type' || w === 'priority' || w === 'status') group = w;
    else if (w === 'by') continue;
    else filter = w;
  }
  return { filter, group };
}

function matches(t: TaskInfo, filter: TaskFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'active') return t.status !== 'DONE';
  if (filter === 'done') return t.status === 'DONE';
  const f = filter.toUpperCase().replace(/-/g, '_');
  const st = STATUS_ORDER.find((s) => s === f || s.startsWith(f));
  if (st) return t.status === st;
  return t.type?.toLowerCase() === filter || t.priority?.toLowerCase() === filter || !!t.tags?.some((x) => x.toLowerCase() === filter);
}

export function formatTaskList(label: string, tasks: TaskInfo[], sessions: TaskSession[], filter: TaskFilter = 'active', group: GroupBy = 'status'): string {
  if (!tasks.length) return `📋 ${label}: no tasks (docs/tasks). Create one with /task-create in a session.`;
  const shown = tasks.filter((t) => matches(t, filter));
  const keyOf = (t: TaskInfo) => group === 'status' ? t.status : group === 'type' ? (t.type ?? 'other') : (t.priority ?? 'none');
  const groups = new Map<string, TaskInfo[]>();
  for (const t of shown) groups.set(keyOf(t), [...(groups.get(keyOf(t)) ?? []), t]);
  const order = group === 'status' ? STATUS_ORDER : group === 'priority' ? ['High', 'Medium', 'Low'] : ['feature', 'bug', 'debt'];
  const keys = [...groups.keys()].sort((a, b) => ((order.indexOf(a) + 1) || 99) - ((order.indexOf(b) + 1) || 99) || a.localeCompare(b));
  const head = `📋 ${label} · ${tasks.length} task(s)${filter !== 'active' ? ` · ${filter}` : ''}${group !== 'status' ? ` · by ${group}` : ''}`;
  const out = [head];
  for (const k of keys) {
    const list = groups.get(k)!;
    const icon = group === 'status' ? STATUS_ICON[k] ?? '•' : group === 'type' ? TYPE_ICON[k.toLowerCase()] ?? '•' : PRIO_ICON[k.toLowerCase()] ?? '•';
    out.push('', `${icon} ${k} (${list.length})`, ...list.map((t) => line(t, sessions, group !== 'status')));
  }
  const done = tasks.filter((t) => t.status === 'DONE').length;
  if (filter === 'active' && done) out.push('', `✅ DONE (${done}) — /tasks done`);
  if (!shown.length) out.push('', 'Nothing matches.');
  out.push('', 'Tap an id for details · /tasks all|done|todo|<status>|bug|high · by type|priority');
  return out.join('\n');
}

export function formatTaskSummary(rows: { label: string; tasks: TaskInfo[] }[]): string {
  const out = ['📋 Tasks per project'];
  for (const r of rows) {
    const counts = STATUS_ORDER.map((s) => [s, r.tasks.filter((t) => t.status === s).length] as const).filter(([, n]) => n);
    out.push(`${r.label}: ${counts.length ? counts.map(([s, n]) => `${STATUS_ICON[s]}${n}`).join(' ') : 'no tasks'}`);
  }
  out.push('', 'Open a project with the buttons, or /tasks <project>.');
  return out.join('\n');
}

export function formatTaskDetail(label: string, t: TaskInfo, sessions: TaskSession[]): string {
  const on = sessionsOn(t.id, sessions);
  return [
    `${STATUS_ICON[t.status] ?? '•'} ${t.id}: ${t.title}`,
    `${label} · ${t.status}${t.priority ? ` · ${PRIO_ICON[t.priority.toLowerCase()] ?? ''}${t.priority}` : ''}${t.type ? ` · ${TYPE_ICON[t.type.toLowerCase()] ?? ''}${t.type}` : ''}`,
    [t.assigned && t.assigned !== 'Unassigned' ? `👤 ${t.assigned}` : '', t.branch ? `🌿 ${t.branch}` : '', t.updated ? `🕒 ${t.updated}` : ''].filter(Boolean).join(' · '),
    on.length ? `Sessions on it: ${on.map((s) => `${SESSION_ICON[s.status] ?? '•'}${s.id} ${s.title ?? ''}`.trim()).join(', ')}` : '',
    t.description ? `\n${t.description.length > 900 ? `${t.description.slice(0, 899)}…` : t.description}` : '',
  ].filter(Boolean).join('\n');
}
