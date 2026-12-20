/**
 * Tasks of a project, as the cw-core task skills keep them: docs/tasks/<ID>/task.md with YAML frontmatter
 * (id, type, title, status, priority, assigned, updated, branch …) and docs/tasks/dashboard.md generated from them.
 * Read for /tasks on Telegram; the status can be changed from there too.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.js';

export const TASK_STATUSES = ['IN_PROGRESS', 'IN_REVIEW', 'CLARIFICATION_NEEDED', 'IN_TESTING', 'DOCUMENTING', 'BLOCKED', 'TODO', 'DONE'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export interface TaskInfo {
  id: string;
  title: string;
  status: string;
  type?: string;
  priority?: string;
  assigned?: string;
  branch?: string;
  created?: string;
  updated?: string;
  tags?: string[];
  /** First lines of the Description section (detail view). */
  description?: string;
}

const ID_RE = /^(TASK|BUG|DEBT)-\d{3,}$/;
const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, '$2');

/** Flat `key: value` lines of the frontmatter (nested blocks like refs are skipped). */
export function parseTaskFile(text: string): TaskInfo | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return undefined;
  const fm: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) fm[kv[1]] = kv[2];
  }
  if (!fm.id || !fm.title) return undefined;
  const desc = /^##\s+Description\s*\n([\s\S]*?)(?=\n##\s|$)/m.exec(m[2])?.[1].trim();
  const tags = fm.tags ? unquote(fm.tags).replace(/^\[|\]$/g, '').split(',').map((t) => unquote(t)).filter(Boolean) : undefined;
  return {
    id: unquote(fm.id),
    title: unquote(fm.title),
    status: unquote(fm.status ?? 'TODO').toUpperCase(),
    type: fm.type ? unquote(fm.type) : undefined,
    priority: fm.priority ? unquote(fm.priority) : undefined,
    assigned: fm.assigned ? unquote(fm.assigned) : undefined,
    branch: fm.branch ? unquote(fm.branch) || undefined : undefined,
    created: fm.created ? unquote(fm.created) : undefined,
    updated: fm.updated ? unquote(fm.updated) : undefined,
    tags: tags?.length ? tags : undefined,
    description: desc ? desc.slice(0, 1200) : undefined,
  };
}

const tasksDir = (projectDir: string) => path.join(projectDir, 'docs', 'tasks');

export function listTasks(projectDir: string): TaskInfo[] {
  const dir = tasksDir(projectDir);
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: TaskInfo[] = [];
  for (const n of names) {
    if (!ID_RE.test(n)) continue;
    try {
      const t = parseTaskFile(fs.readFileSync(path.join(dir, n, 'task.md'), 'utf8'));
      if (t) out.push({ ...t, description: undefined });
    } catch { /* not a task folder */ }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}

export function getTask(projectDir: string, id: string): TaskInfo | undefined {
  if (!ID_RE.test(id)) return undefined;
  try { return parseTaskFile(fs.readFileSync(path.join(tasksDir(projectDir), id, 'task.md'), 'utf8')); } catch { return undefined; }
}

/** Set status (and `updated`) in the frontmatter, then regenerate dashboard.md with the cw-core script when present. */
export function setTaskStatus(projectDir: string, id: string, status: string): TaskInfo {
  status = status.toUpperCase();
  if (!(TASK_STATUSES as readonly string[]).includes(status)) throw new Error(`unknown status ${status} (${TASK_STATUSES.join(', ')})`);
  if (!ID_RE.test(id)) throw new Error(`bad task id ${id}`);
  const file = path.join(tasksDir(projectDir), id, 'task.md');
  if (!fs.existsSync(file)) throw new Error(`${id} not found in ${projectDir}`);
  const text = fs.readFileSync(file, 'utf8');
  const end = text.indexOf('\n---', 4);
  if (!text.startsWith('---') || end < 0) throw new Error(`${id}: task.md has no frontmatter`);
  const today = new Date().toISOString().slice(0, 10);
  let head = text.slice(0, end);
  head = /^status:.*$/m.test(head) ? head.replace(/^status:.*$/m, `status: ${status}`) : `${head}\nstatus: ${status}`;
  head = /^updated:.*$/m.test(head) ? head.replace(/^updated:.*$/m, `updated: ${today}`) : head;
  fs.writeFileSync(file, head + text.slice(end));
  regenerateDashboard(projectDir);
  return getTask(projectDir, id)!;
}

function regenerateDashboard(projectDir: string): void {
  const utils = path.join(paths.plugins, 'cw-core', 'scripts', 'lib', 'task-utils.js');
  if (!fs.existsSync(utils)) return;
  try {
    execFileSync(process.execPath, ['-e', `require(${JSON.stringify(utils)}).regenerateIndexFile()`], {windowsHide: true,  cwd: projectDir, timeout: 30_000, stdio: 'ignore' });
  } catch { /* the dashboard is a convenience */ }
}
