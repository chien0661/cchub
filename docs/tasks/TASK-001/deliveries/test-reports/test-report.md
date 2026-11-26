# Test Report: TASK-001 (phase 1)

**Date:** 2026-11-26 · **Commit under test:** cc3883b + no-redundant-nudge fix

## Automated
`npx vitest run packages`: 80/80 pass. This includes the bridge routing, the hold while a dialog is open, batching, the rate limit and loop-guard pause, control-character stripping, the mirror coalescer, the git exclude, the node→hub relay, and the new "already read" skip.

## Live check (zbook, two Haiku sessions in a scratch git repo)
| Check | Result |
|---|---|
| Both sessions register in agent-bridge as `claude-0fe54b` and `claude-8d1c1d` | ✅ |
| A sends to B while B runs a 30 s bash loop; B gets the nudge queued, replies after the loop with `reply_to` | ✅ |
| A receives the reply through `wait_for_message` | ✅ |
| `.agent-bridge/` stays out of `git status` | ✅ |
| A redundant nudge reached A after it had already taken the reply with `wait_for_message`, wasting a turn | ❌ → fixed: the daemon now checks the recipient's read cursor before nudging (test added) |

## Notes
- At 10:49 systemd-oomd killed the old shared tmux scope (467 processes; RAM is 7.6 GB). Sessions now run in their own scopes (PR #12), so an OOM takes only the heaviest one. Keep live tests small on this machine.
- The Telegram mirror, `/peers`, `/mute` and `/unmute` were not exercised live; they are covered by unit tests.
