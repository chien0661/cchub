# Fix -> Review: TASK-001 phase 2

Fixed from review-report-phase2.md:
1. Major: `/board` replies are split with `chunk(text, 3800)` (General and topics). `boardText` groups claims by owner, caps path (80) and task (60) and lists at most 50 claims, then "…and N more (cchub board for all)". Test with 70 claims.
2. Minor: a claim that left the valid set but is still in locks.json (expired TTL, dead owner) is reported as `⌛ <who> lost (expired or owner gone)`; real removals stay `🔓 released`. Test.
3. Minor: `BridgeWatcher.board()` and `peers()` clean agent text with `oneLine`; `cchub board` and `cchub peers` also strip control characters. Test.
4. Minor: the static hook-registration test no longer depends on the dev clone. Server-dependent describes say so in their names. No vendored copy of `claims.mjs` (it would duplicate the source of truth) and no CI workflow.

Deferred (unchanged): `.` claim warns for paths outside the repo (`claims.mjs`), up-to-2 s release stall (`releaseClaims`), a tmux hiccup or `/clear` releasing claims, native `.claude/worktrees` not treated as a checkout root.

Result: build clean, 63 tests pass. Status IN_REVIEW.
