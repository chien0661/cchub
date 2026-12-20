---
id: TASK-006
type: feature
title: Web UI on the hub (machines, join tokens, sessions)
status: IN_REVIEW
priority: High
assigned: Claude
created: 2026-12-21
updated: 2026-12-21
branch: "feat/web-ui"
jira_key: ""
tags: [ui, hub, fleet]
affected-repos: []
refs:
  detail_design: ""
  implementation_plan: ""
  figma: ""
  confluence: ""
  jira_ticket: ""
  other: []
---

# TASK-006: Web UI on the hub (machines, join tokens, sessions)

## Description
A web page on the hub to manage the fleet from a phone or browser: machines (status, resources), adding a
machine (token + join command), rotating/revoking tokens, upgrading, and the sessions of every machine.

## Decisions
- Separate HTTP server (`ui.ts`), hub only, bound to the hub's Tailscale IP (`cfg.hub.host`), port 47823
  (`ui.port` in config). Never 0.0.0.0. It calls the fleet in process; the 127.0.0.1 API is untouched.
- Login: `/ui` in Telegram (or `cchub ui`) gives a single-use link valid 10 min; it sets an HttpOnly,
  SameSite=Strict cookie (30 days). Sessions are stored hashed in ~/.cchub/ui-sessions.json so restarts
  (auto-update) keep them. POSTs check Origin/Host; responses are `no-store`.
- Node tokens are shown once in the page, never sent to Telegram or logged.
- Token logic moved to core (`addMachine`, `removeMachine`); revoke/rotate also drop the live link.

## Acceptance
- [x] Code expiry + single use, 401 without cookie, CSRF/host checks, rotate/revoke terminate the node link (tests)
- [x] Demo hub + node on zbook: login link -> cookie, add machine -> node joined with the shown command, new bypass session from the page, trust dialog answered with the key buttons; phone-width screenshots
- [ ] Running on the real hub (zenlab) after its update
