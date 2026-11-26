# Handoff: TASK-001 → Code Implementation Agent

**From**: Code Review Agent
**To**: Code Implementation Agent
**Status**: IN_PROGRESS
**Decision**: CHANGES_REQUESTED

## Summary
Phase 1 builds, and all 74 tests pass. The review found one critical security issue and four major issues, so changes are needed before testing. The full details are in `review-report.md`.

## Required Changes
- **Critical: control characters reach tmux.** `packages/daemon/src/bridge.ts:37,47-48`. `oneLine`/`nudgeText` keep `\x1b`, `\x03` etc. in the inlined body and in `from`. A body containing `\e[201~` ends the bracketed paste, and everything after it is typed as keys: Ctrl-C quits the session, and Shift+Tab changes its permission mode. This was verified on tmux 3.2a.
  - Fix: strip `[\u0000-\u001f\u007f-\u009f  ]`.
  - Validate peer names with `/^[a-z0-9_-]{1,64}$/`.
  - Consider also sanitizing in `Tmux.sendText`.
  - Add a test.
- **Major: the loop guard does not bind.** `packages/daemon/src/bridge.ts:164`, `packages/core/src/sessions.ts:291-297`. `BRIDGE_MAX_TURNS` only applies with `thread`/`reply_to`, and the prompt never asks for them. The per-pair window resets, so ping-pong continues at about 72 turns per hour.
  - Fix: tell sessions to answer with `reply_to`.
  - When the limit trips, pause the pair until a human acts, and post one Telegram notice.
  - Add a test.
- **Major: a session sending to `claude` is nudged with its own message.** `packages/daemon/src/bridge.ts:134`. Exclude the sender from the "oldest live session" choice, and add a test.
- **Major: the Telegram mirror is unthrottled.** `packages/daemon/src/telegram.ts:321-329`. A broadcast makes N+1 posts per message, and the group limit is about 20 per minute. `safe()` drops messages on 429, so replies and permission prompts can be lost. Fix: batch per topic (~3 s), cap posts per minute with a "+N more" line, and honour the rate-limit state.
- **Major: `.agent-bridge/` is untracked in every project repo.** `packages/core/src/sessions.ts:402`. Inter-session chat can be committed by `git add -A`. Fix: write `.agent-bridge/.gitignore` (`*`) or add an entry to `.git/info/exclude` when the bridge is enabled, and add a test.
- **Minor issues (optional in this round, see the report, items 6-12):**
  - messages to `claude` are lost on mute or restart;
  - offsets are not persisted across daemon restarts;
  - an inode change on the mailbox is not detected;
  - `/mute <digits>` matches an id prefix;
  - broadcasts nudge sessions started without the bridge;
  - the `sent` map is not pruned, and the registry is read repeatedly;
  - the handoff's `lastPrompt` note is inaccurate.
- **Tests to add:**
  - sanitisation;
  - the self-route;
  - `readMailbox` partial line, truncation and late file;
  - the hold in `starting`;
  - Manager wiring (`session` → `sync`) and resume identity;
  - the Telegram mirror, `/peers off` and `/mute` parsing;
  - one end-to-end test that spawns the real agent-bridge `index.js`.
