# Handoff: TASK-001 (phase 2) → Code Implementation Agent

**From**: Code Review Agent
**To**: Code Implementation Agent
**Status**: IN_PROGRESS
**Decision**: CHANGES_REQUESTED

## Summary
The hook contract, the claim semantics and the locking are all correct. Build OK, and 60/60 tests pass. One Major issue remains: `/board` gives no answer once its text passes Telegram's 4096-character limit. The details are in `review-report-phase2.md`.

## Required Changes
- **Major:** `packages/daemon/src/telegram.ts:149,776-784`.
  - Problem: `boardText` neither caps nor splits its output. About 33 claims with 60-char paths exceed 4096 characters, `ctx.reply` throws, and `bot.catch` only logs it.
  - Fix:
    - cap `path` at 80 chars and `task` at 60 chars;
    - group the claims by owner, and above about 25 show `+N more`;
    - or split the reply with `chunk(text, 3800)`.
  - Add a test that builds about 60 claims and checks that every part is ≤ 4096 characters.

## Recommended in the same round (Minor)
- `claims.test.ts:9,80,173`:
  - move the static "no permissionDecision / PreToolUse matcher" test out of `skipIf`;
  - vendor a `claims.mjs` fixture so the hook tests run on any machine;
  - drop the hard-coded `/home/...` default.
- `daemon/src/bridge.ts:152-162`: report expiry and dead owners as `⌛ expired` / `lapsed`, not `🔓 released`.
- Clean `path`/`task`/`label` with `oneLine` in `BridgeWatcher.board()`/`peers()`, so `cchub board` does not print raw ESC sequences.
- Other Minor items, which may be deferred:
  - `.` claims cover `../` paths (`claims.mjs:26`);
  - the `Atomics.wait` stall in `releaseClaims`;
  - a transient tmux failure releases the claims of live sessions (`manager.ts:294`);
  - `/clear` releases claims;
  - native `.claude/worktrees` checkouts are not treated as checkout roots (`sessions.ts:436`).
