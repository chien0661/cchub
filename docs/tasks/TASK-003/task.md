---
id: TASK-003
type: feature
title: Less friction from the phone (answers, modes, blocks, bridge)
status: DONE
priority: High
assigned: Claude
created: 2026-12-09
updated: 2026-12-09
branch: "feature/TASK-003-phone-friction"
jira_key: ""
tags: [telegram, permissions, agent-bridge]
affected-repos: []
refs:
  detail_design: ""
  implementation_plan: "docs/tasks/TASK-003/refs/implementation-plan.md"
  figma: ""
  confluence: ""
  jira_ticket: ""
  other: []
---

# TASK-003: Less friction from the phone

## Description

Four problems seen while using cchub from Telegram:
1. Permission requests expire after 5 min, questions after 30 min, then fall back to the terminal; the user's next message is refused ("message NOT sent").
2. The permission mode must be set with /mode on every new session.
3. A command blocked by a deny rule (even in bypass mode) is invisible to the user; Claude retried 4 times.
4. agent-bridge MCP can die inside a session (Connection closed) without anyone noticing.

## Requirements

1. Answers on Telegram wait up to 24 h by default, with reminders; a "🖥 Terminal" button hands a request back to the terminal at once.
2. A default permission mode per project (per machine), used by /new and the "start session" buttons.
3. When the screen shows "permission denied · rule from …", post the command and where the rule lives, once.
4. Detect a session whose agent-bridge server process is gone; post once with a Reload button.

## Acceptance Criteria

- [x] Default timeouts 24 h; reminder after 1 h; Terminal button on permission requests
- [x] /projmode sets/clears a project default; new sessions start in it
- [x] Deny notice posted once per distinct block
- [x] Missing agent-bridge reported once per session, cleared after reload
- [x] Tests pass

## Progress Checklist

- [x] 1 answer timeouts
- [x] 2 project default mode
- [x] 3 deny notice
- [x] 4 bridge watchdog

## Notes

Existing sessions keep the old PermissionRequest hook ceiling (1812 s) until reloaded: bridge-settings.json is read at launch.
