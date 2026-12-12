---
id: TASK-005
type: feature
title: Windows native node (no WSL)
status: IN_REVIEW
priority: High
assigned: Claude
created: 2026-12-12
updated: 2026-12-12
branch: "feat/windows-native"
jira_key: ""
tags: [windows, platform]
affected-repos: []
refs:
  detail_design: ""
  implementation_plan: ""
  figma: ""
  confluence: ""
  jira_ticket: ""
  other: []
---

# TASK-005: Windows native node (no WSL)

## Description
The win machine's WSL went read-only (EROFS) and took its session down. Run cchub directly on Windows as a
fleet node, without WSL.

## Decisions
- Terminal: psmux (tmux-compatible, ConPTY, `-L` servers, survives the caller). Verified on windows-latest:
  new-session/new-window with -c/-e, remain-on-exit + pane_dead, capture-pane -J -S, send-keys -l and named
  keys, set-buffer/paste-buffer -p, has-session, kill-window (the last window needs kill-session).
- Pane command: `node ~/.cchub/bin/launch.mjs <spec.json>`; the spec (cmd, args, env) is deleted on read, so
  no quoting through psmux and no secrets on a command line.
- Service: Task Scheduler logon task running a hidden .vbs; restarts after updates by the daemon itself.
- Git Bash paths (send-to-telegram wrapper, hook command) use forward slashes.
- Not on Windows yet: adopt/externals, duplicate scan, agent-bridge watchdog (ps based).

## Acceptance
- [x] CI `windows`: psmux layer, npm .cmd shim, real claude.exe via launchSession, daemon smoke (API -> session -> screen)
- [ ] Real machine joined as a node, logged-in Claude session driven from Telegram (hooks reach the daemon)
