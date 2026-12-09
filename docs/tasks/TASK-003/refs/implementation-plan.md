# Implementation Plan: TASK-003

**Task:** Less friction from the phone
**Date:** 2026-12-09
**Based on:** problems seen in the cchub Telegram topics (bazan question, ADN MinIO block, agent-bridge Connection closed)

## Approach

1. Timeouts: defaults permissionTimeout = questionTimeout = 86400 s (hook ceiling follows). Reminders every few hours as a reply to the open request. Permission messages get a "🖥 Terminal" button (questions already have one).
2. Project mode: hub-side map in telegram state (`projectModes[machine:project]`), passed as `--permission-mode` when the bot creates a session. `/projmode [mode|off]` in a session topic (buttons like /mode).
3. Deny notice: manager.reconcile scans the screen of working/idle sessions for `permission denied · rule from <source>` + `Reason:` line; emits a `blocked` notification once per distinct text per window.
4. Bridge watchdog: every 60 s the manager lists `node …agent-bridge-server/index.js` processes and their parents (ps); an idle/working session whose pane pid has no such child for two checks in a row emits `bridge_down` once; it resets when the child is back.

## Components

| Component | Action |
|-----------|--------|
| core/config.ts | defaults 86400 |
| daemon/telegram.ts | reminders, Terminal button, /projmode, notices for blocked / bridge_down |
| daemon/manager.ts | deny scan, bridge watchdog |
| tests | manager tests for deny + bridge, telegram helper tests |

## Risks / Notes

- Claude's hook timeout of 24 h: the terminal shows a running hook meanwhile; the Terminal button releases it.
- ps parsing is Linux/WSL/macOS; Windows-native nodes skip the watchdog.
