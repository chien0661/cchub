# Code Review: TASK-001 phase 2 — split work (claims, edit warning, /board)

**Reviewer:** Code Review Agent
**Date:** 2026-11-26
**Branches:**
- cchub `feature/TASK-001-phase2` (fb1f58f, `git diff master...HEAD`, docs excluded)
- library dev clone `task-001-phase2` (9a6c990, `git diff origin/master...HEAD`, `mcp-servers/agent-bridge-server/`)

**Status:** CHANGES_REQUESTED

## Review Summary

- **Files Reviewed:** 13 cchub + 3 library.
- **Issues Found:** 1 Major, 8 Minor, 0 Critical.
- **Build / tests:** `npm run build` OK; `npx vitest run packages` 60/60 passing.
  - With the server path absent (`CCHUB_BRIDGE_SERVER=/nonexistent`), 8 of the 12 claims tests skip.
- **SonarQube:** not configured. **Visual inspection:** no frontend files.
- **Code Quality:** Good. There is one source of truth for the claim rules, and the hook contract is right.

## Verified (probes in the scratchpad against the built code and the dev-clone `claims.mjs`)

### Hook contract (`edit-guard.mjs`)
- It exits 0 in every case: a warning, no conflict, damaged `locks.json`, missing `locks.json`, empty `AGENT_BRIDGE_DIR`, a missing claims module (as on live library 1.0.0) and garbage on stdin.
- It never writes to stderr and never emits `permissionDecision`.
- Its output uses `hookSpecificOutput.additionalContext`. The installed Claude Code 2.1.332 schema accepts `additionalContext` for PreToolUse (checked in the binary).
- **Speed:** 33–49 ms per edit (node start, an import, two small reads, no network).
- **Own identity:** `claude-<AGENT_TAG>` is lower-cased exactly as the server derives `ME`, so `AGENT_TAG=OTHER` matches owner `claude-other`.
- **Path normalization:** it is the same function in both places. The server passes `normPath(x, cwd, ROOT)` and the hook passes `normPath(file, cwd, AGENT_BRIDGE_ROOT)`. Absolute `file_path` values and relative ones with a cwd that differs from the root both resolve to the claim key.
- **Escaping:** the warning text strips control characters.

### Claims semantics
- `resource:db` never overlaps a file, and a file literally named `resource:db` does not warn.
- `./resource:x` stays a file key, `./resource:x`, and does not overlap `resource:x`.
- `resource:port` covers `resource:port:5180`.
- `resource::` and `resource:` normalize to `''` and are filtered out.
- `.` covers files and not resources.
- Worktree root vs main root: the same relative path conflicts, as the test intends. Both checkouts are merged later, so a warning is the right outcome.
- Backward compatibility: with `AGENT_BRIDGE_ROOT` unset, the root is the cwd, which is the old behaviour. `../other-repo/x` keys keep their meaning. Old `resource:db` claims keep the same string.

### Locking
- Every write to `locks.json` in `index.js` (`saveClaims` at 239, 242, 251, and in `bye`) runs inside `withLock`.
- `releaseClaims` uses the same O_EXCL `locks.json.lock` with the same 5 s stale rule. It removes only `owner`'s claims and keeps everything else untouched.
- There is no unlocked read-modify-write, so a live server cannot bring back released claims.

### Other checks
- **Locks file churn:** the server writes `locks.json` only on claim, release or exit. Claim renewals keep the same `owner|path` key, so they produce no event.
- **Telegram:** claim lines go through the phase-1 `MirrorCoalescer`, which allows one post per topic per 30 s and is gated by `/peers off` and quiet topics. `/board` and the menu button sit behind the `allowedUsers` middleware. Replies are plain text, so no HTML/Markdown injection is possible.
- **Relay:** `claim-event` crosses the link like `peer-message`, and an old hub ignores it because the event has no `id`.

---

## Major

### Issue 1: `/board` fails silently once the list passes Telegram's 4096-character limit
**File:** `packages/daemon/src/telegram.ts:149` (`boardText`), `:776-784` (`cmd('board')`)
**Severity:** Major (broken functionality)
**Description:** `boardText` joins every peer and every claim, and does not truncate `path` or `task`. General `/board` also concatenates every node. When the text exceeds 4096 characters, `ctx.reply` throws "message is too long":
- In General, `bot.catch` (`:1038`) only logs the error, so the user gets no answer at all.
- In a topic, `needSession` (`:699`) replies `❌ Bad Request: message is too long`.

In both cases the board is never shown.
**Failure scenario:** three sessions of one project each claim about 11 files with roughly 60-character paths. Measured: 30 claims give 3679 chars, 40 claims give 4899 chars. `/board` is meant to show exactly this situation, and at that point it shows nothing. A single agent with a long `task` string reaches the limit sooner.
**Suggestion:**
- Cap each field: path ≤ 80 chars, task ≤ 60 chars.
- Group the claims by owner, and above about 25 claims show `+N more (cchub board <project>)`.
- Alternatively, split long text with the existing `chunk(text, 3800)` helper (as `/screen` does).
- Add a test with about 60 claims that asserts every part is ≤ 4096 characters.

---

## Minor

2. **The claims tests skip in CI, including the one that needs no server.**
   - `packages/daemon/src/claims.test.ts:9`: the default server path is a hard-coded `/home/chiendv/...`.
   - `:80`: `describe.skipIf(!have)`.
   - `:173`: the static check "PreToolUse matcher, no `permissionDecision` in the script" sits inside the skipped block, although it does not need the server.
   - There is no `.github/workflows` today, so nothing skips in CI yet; on any other machine 8 tests skip.
   - Fix: move the static hook test out of `skipIf`, and vendor a copy of `claims.mjs` as a test fixture so that at least the hook-against-module tests always run.

3. **Expiry and a dead owner are shown as "released".**
   - `packages/daemon/src/bridge.ts:152-162`: `readClaims` drops expired claims and claims of dead owners, so `diffClaims` reports them as `🔓 … released`.
   - The probe confirmed this: a claim that expired after 1.5 s produced `🔓 T released src/a.ts`.
   - Fix: keep the raw claim list and label disappearances as `⌛ expired` or `lapsed (owner gone)` when the TTL passed or the pid is dead. Report only real removals as released.

4. **`cchub board` prints agent text raw to the user's terminal.**
   - `packages/cli/src/index.ts` (`board` action) prints `c.path` and `c.task` as they are.
   - `task` is fully agent-controlled, and `normPath` keeps ESC (probe: `src/\u001b]0;X\u0007a.ts`). An agent can set the terminal title or spoof hyperlinks; this does not inject keystrokes.
   - The phase-1 `cchub peers` label has the same issue.
   - Fix: run `oneLine` on `path`/`task`/`label` in `BridgeWatcher.board()`/`peers()`, so the API is clean for every sink.

5. **A `.` claim warns on edits outside the repo.**
   - `claims.mjs:26`: `overlap('.', '../x')` is true.
   - Once someone claims `.`, every edit outside the checkout root warns: scratchpad, memory files, sibling repos.
   - The rule predates this branch, but the hook now applies it to every edit.
   - Fix: in `overlap`, let `.` cover only keys that do not start with `../`.

6. **The daemon stalls for up to 2 s while releasing claims.**
   - `packages/core/src/bridge.ts:133,148`: `releaseClaims` busy-waits with `Atomics.wait` on the daemon's main thread, for up to 100 × 20 ms.
   - It is called from `reconcile` and from the SessionEnd hook handler (`manager.ts:294,345`).
   - This only happens while a server holds the lock, which is short in practice.
   - Fix: make it async with `setTimeout` retries, or lower the retry count.

7. **A transient tmux failure deletes the claims of live sessions.**
   - `manager.ts:294`: `Tmux.windows()` returns an empty map when `list-windows` fails. `reconcile` then marks every session lost, which was already the case before this branch, and now also deletes their claims.
   - Those claims are not re-created afterwards.
   - Fix: skip the release when `wins.size === 0` while sessions were alive, or check the owner's peer pid before releasing.

8. **`/clear` releases the session's claims.**
   - Claude Code fires SessionEnd (reason `clear`) on `/clear`, and `manager.ts:345` now releases the claims while the MCP server keeps running.
   - This is arguably right, since the model has forgotten its claims, but it is undocumented.
   - Fix: decide on the behaviour and document it, or check `body.reason !== 'clear'`.

9. **Native Claude Code worktrees are not treated as checkouts.**
   - `packages/core/src/sessions.ts:436`: `checkoutRoot` treats only `~/.cchub/worktrees/...` as a checkout.
   - An adopted session in `<repo>/.claude/worktrees/<x>` claims `.claude/worktrees/x/src/a.ts`, which never meets the main checkout's `src/a.ts`.
   - Fix: use `git -C cwd rev-parse --show-toplevel` as the root.

Also noted, not counted: there is a mixed-version asymmetry while opencode still runs agent-bridge 1.0.0. Its server treats `.` as covering `resource:` keys. This goes away once the library is synced.

## Positive Observations

✅ The claim rules live in `claims.mjs` only, and both the server and the hook import that file. Normalization cannot drift.
✅ The hook is strictly warn-only and fails closed to silence, as decided.
✅ The tests run the real server over stdio JSON-RPC against the real generated hook, which is integration testing rather than mocking.
✅ Claim lines reuse the phase-1 coalescer and gates, so they add no new spam path.

## Decision

**CHANGES_REQUESTED**

There is one Major issue: `/board`, a phase-2 deliverable, gives no answer once claims pass about 33 lines. The fix is small. The other findings are Minor; fixing items 2 and 3 alongside it is recommended.

## Next Steps
1. Cap and split the `/board` output, and add a test (Issue 1).
2. Recommended: un-skip the static hook test and vendor a `claims.mjs` fixture (item 2), and label expiry separately from release (item 3).
3. Re-run `npm run build && npx vitest run packages` and set the status back to IN_REVIEW.

## Re-review (2026-11-26, orchestrator)
I checked e6222f9. `/board` is grouped by owner, capped at 50 claims and chunked at 3800 characters in General and in topics, with a test for 70 claims. Expired claims are reported as "lost". `board` and `peers` strip control characters. Static tests no longer skip. 63/63 pass. **APPROVED → IN_TESTING.**
