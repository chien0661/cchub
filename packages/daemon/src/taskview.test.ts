import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { listTasks, getTask, setTaskStatus } from '@cchub/core';
import { formatTaskDetail, formatTaskList, formatTaskSummary, parseTaskArgs, taskCommand, taskIdOfCommand } from './taskview.js';

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cchub-tasks-'));
  const add = (id: string, status: string, extra = '') => {
    fs.mkdirSync(path.join(dir, 'docs/tasks', id), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs/tasks', id, 'task.md'),
      `---\nid: ${id}\ntype: ${id.startsWith('BUG') ? 'bug' : 'feature'}\ntitle: "Title of ${id}"\nstatus: ${status}\npriority: High\nassigned: Unassigned\nupdated: 2026-01-01\nbranch: ""\ntags: [a, b]\nrefs:\n  figma: ""\n${extra}---\n\n# ${id}\n\n## Description\n\nDoes things.\n\n## Requirements\n\nx\n`);
  };
  add('TASK-001', 'DONE'); add('TASK-002', 'IN_PROGRESS'); add('BUG-003', 'TODO'); add('TASK-010', 'IN_REVIEW');
  fs.mkdirSync(path.join(dir, 'docs/tasks/notes')); // not a task
  return dir;
}

describe('tasks', () => {
  it('lists and reads tasks from docs/tasks', () => {
    const dir = project();
    const all = listTasks(dir);
    expect(all.map((t) => `${t.id}:${t.status}`)).toEqual(['BUG-003:TODO', 'TASK-001:DONE', 'TASK-002:IN_PROGRESS', 'TASK-010:IN_REVIEW']);
    expect(all[0]).toMatchObject({ title: 'Title of BUG-003', type: 'bug', priority: 'High', tags: ['a', 'b'], branch: undefined });
    expect(getTask(dir, 'TASK-002')?.description).toBe('Does things.');
    expect(getTask(dir, '../x')).toBeUndefined();
  });

  it('changes the status and the updated date, keeping the rest', () => {
    const dir = project();
    const t = setTaskStatus(dir, 'BUG-003', 'in_progress');
    expect(t.status).toBe('IN_PROGRESS');
    expect(t.updated).toBe(new Date().toISOString().slice(0, 10));
    expect(fs.readFileSync(path.join(dir, 'docs/tasks/BUG-003/task.md'), 'utf8')).toContain('## Requirements');
    expect(() => setTaskStatus(dir, 'BUG-003', 'NOPE')).toThrow(/unknown status/);
  });

  it('formats lists grouped by status with tappable ids and the sessions on them', () => {
    const tasks = listTasks(project());
    const text = formatTaskList('app', tasks, [{ id: 'ab12', status: 'working', title: 'TASK-002 Title' }]);
    expect(text).toContain('🔨 IN_PROGRESS (1)\n/t_task_002 🔴✨ Title of TASK-002  ← ◐ab12');
    expect(text.indexOf('IN_PROGRESS')).toBeLessThan(text.indexOf('IN_REVIEW'));
    expect(text).toContain('✅ DONE (1) — /tasks done');
    expect(text).not.toContain('/t_task_001');
    expect(formatTaskList('app', tasks, [], 'done')).toContain('/t_task_001');
    expect(formatTaskList('app', tasks, [], 'bug')).toContain('/t_bug_003');
    expect(formatTaskList('app', tasks, [], 'all', 'type')).toMatch(/✨ feature \(3\)/);
    expect(formatTaskSummary([{ label: 'app', tasks }])).toContain('app: 🔨1 👀1 📝1 ✅1');
    expect(formatTaskDetail('app', getTask(project(), 'TASK-002')!, [])).toContain('Does things.');
  });

  it('maps ids to commands and back, and parses arguments', () => {
    expect(taskCommand('BUG-042')).toBe('/t_bug_042');
    expect(taskIdOfCommand('/t_bug_042@my_bot')).toBe('BUG-042');
    expect(taskIdOfCommand('hello')).toBeUndefined();
    expect(parseTaskArgs(['todo', 'by', 'type'])).toEqual({ filter: 'todo', group: 'type' });
  });
});
