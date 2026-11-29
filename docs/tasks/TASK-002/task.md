---
id: TASK-002
type: feature
title: Sessions on different machines exchange files
status: DONE
priority: High
assigned: Unassigned
created: 2026-11-30
updated: 2026-11-30
branch: "feature/TASK-002-file-exchange"
jira_key: ""
tags: [agent-bridge, fleet, files]
affected-repos: []
refs:
  detail_design: ""
  implementation_plan: "docs/tasks/TASK-002/refs/implementation-plan.md"
  figma: ""
  confluence: ""
  jira_ticket: ""
  other: []
---

# TASK-002: Sessions on different machines exchange files

## Description

Sessions of the same project hand files to each other, including across machines of the fleet. Example: plan on the laptop (zbook), then send the plan folder to a session on a stronger machine (win) that implements it.

Builds on TASK-001 (agent-bridge mailbox + fleet relay).

## Requirements

- [x] agent-bridge `send_message` takes `attach: [paths]` (files or folders inside the sender's checkout)
- [x] Files always land in the recipient's `.agent-bridge/inbox/<message id>/`, keeping relative paths; nothing in the repo is overwritten
- [x] Works on the same machine and across machines (fleet relay carries the bytes)
- [x] Same project only (as the TASK-001 relay)
- [x] Limits: 50 MB / 500 files per message; .git and node_modules skipped; paths outside the checkout refused
- [x] Telegram mirror shows the attachments; old inbox folders pruned after 14 days

## Acceptance Criteria

- [x] A session on zbook sends `docs/tasks/TASK-X/` to a session of the same project on win; win's read_inbox shows the inbox path and the files are there
- [x] Oversized or out-of-checkout attachments are refused with a clear error; a relay failure reaches the sender
- [x] Tests for copy, limits, relay payload write and path safety

## Progress Checklist

- [x] Implementation
- [x] Code Review
- [x] Testing
- [x] Documentation

## Related Files

- **Input Specs**: `docs/tasks/TASK-002/specs/` *(DetailDesign, SRS, implementation-plan)*
- **Code**: (feature branch)
- **Tests**: `docs/tasks/TASK-002/deliveries/test-cases/`
- **Handoffs**: `docs/tasks/TASK-002/handoff/`
- **Test Report**: `docs/tasks/TASK-002/deliveries/test-reports/test-report.md`
- **API Specs**: `docs/tasks/TASK-002/deliveries/api-specs/`
- **Final Specs**: `docs/tasks/TASK-002/deliveries/final-specs/`

## Timestamps

- **Created**: 2026-11-30

## Notes

[Add any additional notes, context, or considerations here]

## Blockers

None
