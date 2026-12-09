/**
 * Frontmatter for template skills and agents. The template's SKILL.md and agent files have none, and
 * without a `description` Claude Code hides a skill from the model (only a typed /command runs it) and
 * lists an agent as "Agent from <plugin> plugin", so the model never picks them. Added on import when
 * the file has no frontmatter of its own.
 */

interface Meta { description: string; userOnly?: boolean }

const SKILLS: Record<string, Meta> = {
  'task-create': { description: 'Create a tracked task folder docs/tasks/<ID> (task.md + dashboard) for a feature, bug or tech-debt item. Use when the user asks for new work bigger than a quick edit, or names a TASK/BUG/DEBT id that does not exist yet.' },
  'task-plan': { description: 'Plan a task: gather requirements and write docs/tasks/<ID>/implementation-plan.md. Use after task-create, or when the user asks to plan or design a task before coding.' },
  'dev-task': { description: 'Implement a task (code + unit tests) following docs/tasks/<ID>/implementation-plan.md, then move it to review. Use when the user asks to implement, code or fix a TASK/BUG/DEBT id or the task in progress.' },
  'review-code': { description: "Review a task's code against its plan, coding rules and security; writes the review report and moves the task on or back. Use after dev-task, or when the user asks to review a task." },
  'test-task': { description: 'Write and run API/integration/E2E tests for a task and record the results. Use after review passes, or when the user asks to test a task.' },
  'task-status': { description: "Change a task's status (TODO, IN_PROGRESS, IN_REVIEW, IN_TESTING, BLOCKED, DONE…) and regenerate docs/tasks/dashboard.md. Use whenever a task's state changes or the user asks for it." },
  'update-document': { description: 'Update API, feature and functional-design docs for a task. Use when a task reaches documentation or the user asks to document a task.' },
  'auto-build': { description: "Build, test, lint, run, clean or install the project with the commands in PROJECT.md. Use when you need to build the project or run its tests." },
  'opencode': { description: 'Work with an opencode peer session: status, delegate a task phase, read its inbox. Use when the user mentions opencode or asks to delegate work to it.' },
  // outward or long-running actions: only when the user types them
  'complete-task': { description: 'Run a task end to end (plan → code → review → test → docs → commit/push). Only when the user asks to complete a task.', userOnly: true },
  'commit-push-pr': { description: 'Commit, push and open a pull request for a task. Only when the user asks.', userOnly: true },
  'publish-lesson-learn': { description: 'Publish a lesson learned to Confluence. Only when the user asks.', userOnly: true },
  'md-to-pdf': { description: 'Convert a Markdown file to PDF (PlantUML rendered via plantuml.com). Only when the user asks.', userOnly: true },
};

const AGENTS: Record<string, string> = {
  'code-implementation': "Implements a task's code and unit tests from docs/tasks/<ID>/implementation-plan.md and the project's coding rules. Use instead of general-purpose for writing or changing production code for a task.",
  'code-review': "Reviews a task's code changes against its plan, coding rules and security, and writes the review report. Use instead of general-purpose for code review.",
  'test': 'Creates and runs automated tests (API, integration, business rules, E2E) for a task and reports the results. Use instead of general-purpose for writing or running tests.',
  'documentation': 'Writes and updates API, feature and functional-design docs for a task. Use instead of general-purpose for documentation work.',
  'manager': 'Orchestrates the task workflow: reads docs/tasks/dashboard.md and dispatches the implementation, review, test and documentation agents by task status. Use to drive several tasks through the workflow.',
};

const quote = (s: string) => JSON.stringify(s);

/** `rel` is the path inside the plugin, e.g. skills/dev-task/SKILL.md or agents/test.md. */
export function addFrontmatter(file: string, text: string): string {
  const rel = file.replace(/\\/g, '/');
  if (text.startsWith('---\n')) return text;
  const skill = rel.match(/^skills\/([^/]+)\/SKILL\.md$/);
  if (skill && SKILLS[skill[1]]) {
    const m = SKILLS[skill[1]];
    return `---\nname: ${skill[1]}\ndescription: ${quote(m.description)}\n${m.userOnly ? 'disable-model-invocation: true\n' : ''}---\n\n${text}`;
  }
  const agent = rel.match(/^agents\/([^/]+)\.md$/);
  if (agent && AGENTS[agent[1]]) return `---\nname: ${agent[1]}\ndescription: ${quote(AGENTS[agent[1]])}\n---\n\n${text}`;
  return text;
}
