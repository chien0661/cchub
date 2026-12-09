---
id: TASK-004
type: feature
title: /tasks — list and manage project tasks from Telegram
status: DONE
priority: High
assigned: Claude
created: 2026-12-09
updated: 2026-12-09
branch: "feature/TASK-004-tasks"
jira_key: ""
tags: [telegram, tasks]
affected-repos: []
refs:
  detail_design: ""
  implementation_plan: ""
  figma: ""
  confluence: ""
  jira_ticket: ""
  other: []
---

# TASK-004: /tasks — list and manage project tasks from Telegram

## Description

The user wants to see the tasks (docs/tasks, cw-core format) of every project grouped by status, and manage several tasks at once from the phone.

## Requirements

- `/tasks` in General: one line per project and machine with counts per status, a button per project.
- `/tasks [machine:]project [filter] [by type|priority]` (in a session topic the project is implied): tasks grouped by status; filters active (default), all, done, a status, a type, a priority or a tag.
- Each id is a tappable command (`/t_task_012`) opening the task: details, sessions working on it, buttons to change status, start a new session on it (`/dev-task ID`), or give it to the session of the topic.
- Works for projects on other machines (node methods `tasks`, `setTaskStatus`).

## Acceptance Criteria

- [x] Summary, list, filters, grouping
- [x] Detail with status buttons (frontmatter + dashboard regenerated)
- [x] New session / give to this session
- [x] Remote machines
- [x] Tests (taskview.test.ts)

## Notes

Status buttons set the status directly (no transition rules): the user decides. Sessions are linked to a task when their title or last prompt names its id; "New session on it" titles the session with the id.
