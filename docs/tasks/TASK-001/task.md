---
id: TASK-001
type: feature
title: Sessions in the hub talk to each other and split work
status: IN_PROGRESS
priority: High
assigned: Unassigned
created: 2026-11-26
updated: 2026-11-26
branch: "feature/TASK-001-session-collab"
jira_key: ""
tags: [sessions, telegram, agent-bridge]
affected-repos: []
refs:
  detail_design: ""
  implementation_plan: "docs/tasks/TASK-001/refs/implementation-plan.md"
  figma: ""
  confluence: ""
  jira_ticket: ""
  other: ["https://github.com/chien0661/cchub/issues/15"]
---

# TASK-001: Sessions in the hub talk to each other and split work

## Description

Sessions in the hub can message each other. Sessions of the same project agree on who does what, so they do not edit the same files, do not both use one DB or preview server, and do not repeat each other's work. The user follows and steps in from Telegram.

Background: GitHub issue #15.
- 2026-11-26: two copies of the medizen conversation ran at once (a terminal copy and cchub 7c8a69) without knowing about each other.
- Claude Code's native peer messages get held for approval when the two sessions run different permission modes (dce010).

The library already has **agent-bridge**: an MCP server (`~/.cchub/library/mcp-servers/agent-bridge-server`) with `list_peers`, `send_message`, `read_inbox`, `wait_for_message`, `claim_files`, `release_files` and `set_identity`. It also limits turns per thread and keeps a per-project mailbox in `.agent-bridge/`. It was built for Claude ↔ opencode and is not wired into Claude sessions yet. This task reuses it instead of building a second mailbox.

## Requirements

- [x] Every cchub session gets the agent-bridge MCP and a unique identity (its cchub id), so peers of the same project see each other in `list_peers` with title, state and current task.
- [x] A message to a busy or idle session is delivered: the daemon watches the mailbox and nudges the recipient in tmux, either when it is idle or at its next Stop. No message waits for a manual approval.
- [x] Each cross-session message shows in both Telegram topics (`↔️ a → b: …`), and `/peers off` turns this off.
- [x] Loop guard: a turn limit per thread (agent-bridge `BRIDGE_MAX_TURNS`), a rate limit per pair of sessions, and `/mute <id>`.
- [x] Work split: `claim_files` before editing shared paths. Shared resources (DB, ports, preview servers) are claimed as `resource:<name>`. Claims are released when the session exits or is killed.
- [x] A PreToolUse hook warns (it does not block by default) when Edit or Write touches a path claimed by another live session.
- [x] `/board` in a topic shows the project's claims and peers. Claims and releases are summarised in the project's topics.
- [ ] Duplicate detection: two processes on one conversation, or two sessions on one repo and branch without a worktree, produce a warning on Telegram and in `adopt -l` / `/adopt`.
- [ ] Cross-machine (phase 3): the hub relays bridge messages between nodes of the same project.

## Acceptance Criteria

- [ ] Two sessions of one project see each other and exchange a message while one of them is busy; the reply arrives without the user touching a terminal.
- [ ] Both topics show the exchange; `/peers off` hides it.
- [x] A second claim on an owned path is refused with the owner's name; killing the owner frees it.
- [x] Editing a path claimed by another session prints a warning in that session.
- [ ] Opening one conversation twice is reported on Telegram within a minute.
- [ ] Tests cover routing, delivery while busy, loop guard, claim/expiry and the hook; README updated.

## Progress Checklist

- [x] Implementation (phase 1)
- [x] Code Review
- [ ] Testing
- [ ] Documentation

## Related Files

- **Input Specs**: `docs/tasks/TASK-001/specs/` *(DetailDesign, SRS, implementation-plan)*
- **Code**: (feature branch)
- **Tests**: `docs/tasks/TASK-001/deliveries/test-cases/`
- **Handoffs**: `docs/tasks/TASK-001/handoff/`
- **Test Report**: `docs/tasks/TASK-001/deliveries/test-reports/test-report.md`
- **API Specs**: `docs/tasks/TASK-001/deliveries/api-specs/`
- **Final Specs**: `docs/tasks/TASK-001/deliveries/final-specs/`

## Timestamps

- **Created**: 2026-11-26

## Notes

- 2026-11-26: Phase 1 tested and merged (see deliveries/test-reports/test-report.md). Phase 2 (claims, resource: keys, edit guard deny-once, /board) tested and merged. Phase 3 (duplicates, fleet relay) remains.
- 2026-11-26: Phase 2 implemented (claims, edit warning hook, /board, release on death); IN_REVIEW. Needs agent-bridge 1.1.0 from the library branch task-001-phase2.

Phase 1 (talk) implemented on this branch; phases 2 (split work) and 3 (duplicates, fleet) remain, as separate PRs.
- Loop guard: the per-thread turn limit is agent-bridge's own `BRIDGE_MAX_TURNS` (default 6); cchub adds the per-pair rate limit and `/mute`.
- Acceptance criteria are not ticked: they need a live check with two real sessions (plan step 14).

## Blockers

None
