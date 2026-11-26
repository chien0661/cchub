# Handoff: TASK-001 → Test Agent

**From**: Code Review Agent
**To**: Test Agent
**Status**: IN_TESTING
**Decision**: APPROVED

## Summary
I re-reviewed phase 1 (agent-bridge messaging between cchub sessions) at commit b323847. The Critical finding (control characters typed into tmux) and the four Major findings (loop guard, self-route, mirror flood, `.agent-bridge/` in git) are fixed and covered by tests. The build passes and 79/79 tests pass.

## Key Findings (Minor, for awareness)
- The mirror is coalesced per topic but has no group-wide budget. Normal replies still have no retry on Telegram 429 (this predates the branch).
- `paused`, the coalescer map and `mirrorTimer` are not pruned or cleared.
- Deferred:
  - mail to plain `claude` is lost on mute, rate limit or restart;
  - mailbox offsets are not persisted across daemon restarts;
  - an inode change on the mailbox is not detected;
  - broadcasts also nudge sessions started before the bridge.

## Focus Areas for Testing
- **Live check (plan step 14):** two sessions of one project. One messages the other while it is busy, and the reply arrives without touching a terminal. Both topics show `↔️ a → b`, coalesced, and `/peers off` hides it. `/mute` and `/unmute` work.
- **Loop guard:** force an exchange past 20 nudges per pair per hour. Expect exactly one `⚠ Paused …` notice, then no more nudges until `/unmute <id>`.
- **Dialog safety:** while a session shows a permission or AskUserQuestion dialog (`waiting`) or the trust dialog (`starting`), its nudge is held and delivered after the dialog closes.
- **Hostile text:** a message to `claude` whose body contains `\u001b[201~\u0003\u0003\u001b[Z` must not interrupt the session, quit it or change its permission mode.
- **Telegram prompts:** multi-line text and code containing tabs are still typed correctly.
- **Worktrees and git:** a worktree session shares the main repo mailbox, and `.agent-bridge/` stays out of `git status` in both the repo and the worktree.
- **Automated tests still missing:**
  - `readMailbox` partial line, truncation and a file that appears late;
  - the hold while a session is `starting`;
  - SessionManager wiring (`session` → `sync`) and resume keeping the same identity;
  - Telegram mirror, `/mute` and `/unmute` parsing, and the allowed-users gate;
  - an end-to-end test that spawns the real agent-bridge `index.js`.
