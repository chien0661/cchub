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

# Phase 2 (2026-11-26)

**Automated:** 63/63 pass, including the real agent-bridge 1.1.0 server + the generated hook.

**Live check (zbook, Haiku sessions):**
| Check | Result |
|---|---|
| A claims `README.md` + `resource:db` through agent-bridge | ✅ in locks.json |
| `cchub board` lists both claims with owner title and expiry | ✅ |
| Killing A releases its claims (daemon log "released 2 claim(s)") | ✅ |
| B edits A's file: warn-only `additionalContext` arrived only AFTER the edit | ❌ → user chose "deny the first attempt, allow a retry within 10 min" |
| After the change, B's Edit of a claimed file is stopped with the reason and the file stays untouched | ✅ |

# Phase 3 (2026-11-26)
**Automated:** 76/76 pass.

**Live check (zbook, Haiku session f5a60f and an outside `claude --resume` of the same conversation):**
| Check | Result |
|---|---|
| `cchub adopt -l` marks the outside copy `⚠ duplicate of f5a60f` | ✅ |
| `cchub adopt --stop-duplicate <pid>` stops only the outside copy; the CCHub session stays | ✅ |
| Within 30 s Telegram gets the warning with 🛑 button (daemon log "duplicate: … warned", added in PR #20) | ✅ |
| Fleet relay | unit/harness only (only one machine in the fleet) |
