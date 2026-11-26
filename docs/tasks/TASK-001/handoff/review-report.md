# Code Review: TASK-001 - Sessions in the hub talk to each other (phase 1)

**Reviewer:** Code Review Agent
**Date:** 2026-11-26
**Branch:** feature/TASK-001-session-collab (`git diff master...HEAD`, docs excluded)
**Status:** APPROVED (re-review 2026-11-26, b323847; first pass: CHANGES_REQUESTED)

## Review Summary

- **Files Reviewed:** 13 (core `bridge.ts`, `sessions.ts`, `index.ts`; daemon `bridge.ts`, `manager.ts`, `telegram.ts`, `nodes.ts`, `hub.ts`, `link.ts`, `main.ts`, `server.ts`, `daemon.test.ts`; cli `index.ts`)
- **Issues Found:** 12
  - Critical: 1
  - Major: 4
  - Minor: 7
- **Build / tests:** `npm run build` OK; `npx vitest run packages` 74/74 passing.
- **SonarQube:** not configured (skipped). **Visual inspection:** no frontend files (skipped).
- **Code Quality:** Good structure; the defects are at the trust and cost boundaries.

Probes (scratch scripts, private tmux socket, not `-L cchub`):
- tmux 3.2a `paste-buffer -p` of a buffer containing `\e[201~\x03\x03` delivers the bytes `\e[200~…\e[201~` + raw `\x03\x03` to the pane: the embedded end-marker closes the paste and the rest arrives as keystrokes.
- `nudgeText()` keeps `\x1b`, `\x03` etc. unchanged (both in the body and in `from`).
- A session that sends to plain `claude` while it is the oldest live session gets its own message typed back to it.
- `--mcp-config=<file>` (the `=` form) does not consume following positionals in commander; argument order is fine.

---

## Critical

### Issue 1: Agent text can inject keystrokes into a Claude session (bracketed-paste breakout)
**File:** `packages/daemon/src/bridge.ts:37` (`oneLine`), `:47-48` (`nudgeText`); typed by `packages/core/src/sessions.ts:128` (`Tmux.sendText`)
**Severity:** Critical (security)
**Description:** `oneLine` only collapses `\s`. C0/C1 control characters (`\x1b`, `\x03`, `\x7f`, …) pass through, both in the inlined body (messages to plain `claude`) and in the `from` name (any line appended to `messages.jsonl`). tmux does not sanitize the buffer, so a body containing `\e[201~` ends the bracketed paste and everything after it is read by Claude Code as keystrokes.

**Failure scenario:** opencode (or any agent under prompt injection, or a cchub session itself) calls `send_message({to:"claude", body:"done\u001b[201~\u001b[Z\u001b[Z"})`. The oldest session receives Shift+Tab twice, which cycles its permission mode (for example to auto-accept edits). With `\u0003\u0003` the session quits instead, and with `\u001b` the running turn is interrupted. Verified with tmux 3.2a: the pane receives the raw `\x03\x03` after the paste ends.

**Suggestion:**
```ts
const CTRL = /[\u0000-\u001f\u007f-\u009f  ]/g;
const clean = (s: string) => String(s).replace(CTRL, ' ');
const oneLine = (s: string, n: number) => { const t = clean(s).replace(/\s+/g, ' ').trim(); ... };
const safeName = (s: string) => /^[a-z0-9_-]{1,64}$/i.test(s) ? s : 'unknown-peer';
```
Use `safeName(m.from)` in `nudgeText` (and in `peerLine`). Ideally also strip control characters in `Tmux.sendText`, since `mgr.send` from Telegram has the same exposure. Add a test asserting that no byte < 0x20 reaches `send`.

---

## Major

### Issue 2: Ping-pong between sessions is slowed but never stopped; the per-thread turn limit does not apply
**File:** `packages/daemon/src/bridge.ts:164` (rate limit); `packages/core/src/sessions.ts:291-297` (prompt)
**Severity:** Major (token cost)
**Description:** agent-bridge enforces `BRIDGE_MAX_TURNS` only when `thread` or `reply_to` is passed (`index.js:211-220`). The system prompt never asks for either, so plain `send_message` replies are unlimited. The daemon limit is a sliding window: 6 nudges per direction per 10 minutes, which resets.
**Failure scenario:** sessions A and B keep "agreeing" (each reply is more than an acknowledgement). Each nudge starts a full turn, and Stop may also trigger a friendly rewrite. That is up to 12 turns per 10 minutes, or about 72 per hour, without end. With a broadcast in an N-session project the bound is 6·N·(N−1) per 10 minutes. When the limit trips, nobody is told: it is only logged.
**Suggestion:**
- (a) Change the prompt so every answer passes `reply_to`, which makes the thread limit bind.
- (b) When the rate limit trips, auto-mute the pair until a human acts (instead of the window resetting) and post a single Telegram notice in both topics ("loop guard: a ↔ b paused, /mute 0 to resume").
- (c) Add a test for a long-running alternating exchange.

### Issue 3: A session sending to plain `claude` is nudged with its own message
**File:** `packages/daemon/src/bridge.ts:134`
**Severity:** Major
**Description:** The rule "`claude` → oldest live session" does not exclude the sender. agent-bridge rejects only `to === ME`, and its tool description itself suggests `"claude"` as a recipient.
**Failure scenario:** the oldest session sends `to: "claude"` meaning "the other Claude". The daemon types `message from claude-aa11 (sent to "claude" …): …` back into the same session, and the message never reaches the intended peer. The session may answer itself again, giving a self-loop that is bounded only by the rate limit. Verified by probe.
**Suggestion:** `rcpt = live.filter((s) => s.id !== sender?.id).sort(...).slice(0, 1)`. Alternatively, if the sender is a cchub session, treat `claude` as a broadcast to the other sessions. Add a test.

### Issue 4: Telegram mirror is unthrottled and can crowd out replies and permission prompts
**File:** `packages/daemon/src/telegram.ts:321-329`
**Severity:** Major
**Description:** Every mailbox line produces one message per involved topic: a broadcast to N sessions makes N+1 posts. Neither the rate limit nor mute applies, and nothing is deduplicated or batched. Telegram limits a group to about 20 messages per minute. `sendToSession` goes through `safe()`, which logs a 429 and **drops** the message (there is no auto-retry plugin).
**Failure scenario:** two or three sessions exchanging a burst of status messages, or a loop (Issue 2), exhaust the group budget. A permission prompt or final reply sent in the same minute is lost, and the session waits until the permission timeout.
**Suggestion:** batch mirror lines per topic, with the same ~3 s window as nudges, into one message. Cap mirror posts per topic per minute and post one summary line such as "+N more" past the cap. Skip the mirror while the pair is rate-limited, or show only a count.

### Issue 5: `.agent-bridge/` is created untracked in every project repo
**File:** `packages/core/src/sessions.ts:402` (bridge dir = `<project.path>/.agent-bridge`)
**Severity:** Major (data leak into commits)
**Description:** Phase 1 now gives the bridge to every session of every project. The library server creates `<repo>/.agent-bridge/{messages.jsonl,peers/,cursor-*.json}` without any ignore rule.
**Failure scenario:** a session (or the user) runs `git add -A` / `git add .` and commits inter-session chat, pids and cursors into the project's history. It also shows as untracked noise in `git status` everywhere.
**Suggestion:** in `launchSession`, when `mcpFile` is set, create `<root>/.agent-bridge/.gitignore` containing `*` if missing (or append `.agent-bridge/` to `.git/info/exclude`). Add a test.

---

## Minor

6. **Messages to plain `claude` are lost when dropped.** `bridge.ts:153-165`. These are not in any `claude-<id>` inbox, so a mute, the rate limit or a daemon restart (tail from end, `:98`) loses them, and only the Telegram mirror keeps them. Fix: mention in the handoff, or have the daemon re-address the line (phase 2 alias).
7. **Nudges after a daemon restart are skipped.** `bridge.ts:98`. Offsets are in memory and restart at the end of the file, so mail written while the daemon was down never produces a nudge. This affects the "reply arrives without touching a terminal" acceptance criterion around upgrades. Fix: persist offsets per root in `~/.cchub/bridge-offsets.json` and resume from them when the size is still ≥ offset.
8. **A rewritten mailbox loses lines.** `packages/core/src/bridge.ts:49`. If `messages.jsonl` is rewritten to a size ≥ the old offset (manual cleanup or compaction), reading resumes mid-file and the earlier new lines are skipped (probe: two lines lost). Fix: remember `ino`/`mtime` (or the first-line hash) and restart at 0 when the inode changes. agent-bridge itself never rewrites the file, so the risk is low.
9. **`/mute <digits>` in General can mute an arbitrary session.** `telegram.ts:735`. The prefix fallback `fleet.all().find(id.startsWith(arg))` turns `/mute 5` (meant as minutes) into "mute the first session whose id starts with 5". Fix: require ≥ 4 characters for prefix matching, and reply with the list when nothing matches exactly.
10. **Broadcasts nudge pre-bridge sessions.** `bridge.ts:133`. Live sessions started before this change, which have no agent-bridge MCP, receive "call read_inbox" for broadcasts and for `claude` routing. Fix: route only to sessions whose peer file is alive (`readPeers`), or that were launched with the bridge (store a `bridge: true` flag on the Session).
11. **Unpruned state and repeated disk reads.** `bridge.ts:62` and `sessionRoot` calls. The `sent` map never drops keys of ended sessions. `sync()` runs on every `session` event and, together with `route()`, calls `sessionRoot` → `findProject` (a registry read) for every session each time. Fix: prune `sent`/`muted` for ids that are not live in `sync()`, and cache the root per session id.
12. **The nudge overwrites `lastPrompt` anyway, and can merge with half-typed input.** The handoff says `tmux.sendText` was used so the nudge does not overwrite `lastPrompt`, but the `UserPromptSubmit` hook (`manager.ts:310`) sets `lastPrompt` from the prompt anyway. Separately, if a user is attached and half-way through typing, paste + Enter submits their partial text together with the nudge; `mgr.send` already has the same behaviour. Low impact, but the note in the handoff is inaccurate.

---

## Tests

The new tests exercise real behaviour (a real temp mailbox with fs.watch and polling, a real hub↔link WebSocket relay, and `launchSession` with a real git worktree), not just mocks. Important gaps:

- No sanitisation test for control characters or oversized `from` names (Issue 1).
- No self-route test for `claude` (Issue 3), and no long-running ping-pong or loop-guard test (Issue 2).
- `readMailbox` edge cases are untested: a partial line across two writes, truncation to 0, a missing file that appears later (the `watch()` retry).
- The hold during `starting`, and a held session that exits, are untested.
- The `SessionManager` wiring is untested: `session`/`removed` → `sync()`, and `startBridge` in `main`. Resume keeping the same identity (`claude-<id>`, same `AGENT_BRIDGE_DIR`) is also untested.
- The Telegram handlers are untested: the `fleet.on('peer-message')` mirror (with `/peers off`, quiet topics, remote machine keys), `/mute` argument parsing, and the gate that rejects non-allowed users for `/peers` and `/mute`.
- There is no end-to-end test against the real agent-bridge server: spawn `index.js` with `AGENT_NAME/AGENT_TAG/AGENT_BRIDGE_DIR`, call `send_message`, and assert the watcher routes it. This would catch format drift in the library.

## Checked and fine

- Tailing: a partial last line waits for its newline, and the offset only advances past complete lines. fs.watch and polling cannot double-deliver, because `drain` reads and advances the offset synchronously on one thread.
- A missing file is created by the server, and `poll()` attaches the watcher later.
- Hold/release: held ids are retried on every poll and every `session` event; the entry is dropped when the session exits or is muted. Batch timers fire once and clean up, and `stop()` clears everything.
- Routing for direct messages and `all`/`*` (the sender is excluded) is correct.
- `--mcp-config=<file>` / `--append-system-prompt` / `--resume` order is correct.
- The worktree env points at the main repo, and resume keeps `id` so the identity is stable.
- A missing library server means no flag, no env and no prompt section.
- `keepClaudeArgs` cannot reintroduce a variadic swallow.
- Telegram: mirror text is sent without `parse_mode` (no HTML injection); body ≤ 300 characters. `/peers` and `/mute` sit behind the `allowedUsers` middleware (commands and the `m:peers`/`m:mute` menu callbacks).
- Relay: `peer-message` node→hub uses the existing `event` channel, the payload is ≤ ~400 B, and an old hub ignores it (no `id`).

## Positive Observations

✅ Reuses agent-bridge formats instead of a second mailbox; identity is a pure function of the session id.
✅ Nudges are held during `waiting`/`starting`, and `PermissionRequest`/AskUserQuestion set `waiting`, so dialogs are protected.
✅ Batching and the per-pair limit are simple and testable; the mirror is silent.
✅ The bridge degrades cleanly when the library server is absent.

## Decision

**CHANGES_REQUESTED**

There is one critical security issue: agent-controlled text reaches tmux as keystrokes. There are also four major issues: the loop guard is not effective, sessions route to themselves, the mirror can flood Telegram and drop prompts, and `.agent-bridge/` lands in repos. All are small, local fixes.

## Next Steps

1. Sanitize nudge text and peer names, and add a test (Issue 1).
2. Make the loop guard bind (`reply_to` in the prompt, plus a hard pause and a Telegram notice when the limit trips) (Issue 2).
3. Exclude the sender from `claude` routing (Issue 3).
4. Batch or cap the Telegram mirror (Issue 4).
5. Git-ignore `.agent-bridge/` (Issue 5).
6. Add the missing tests listed above, re-run `npm run build && npx vitest run packages`, and set the status back to IN_REVIEW.

---

## Re-review (2026-11-26, commit b323847)

**Build / tests:** `npm run build` OK; `npx vitest run packages` 79/79 passing (74 + 5 new).
**Decision: APPROVED.** All Critical and Major findings are resolved; what remains is Minor.

| # | Finding | Verdict | Evidence |
|---|---|---|---|
| 1 | Control chars typed into tmux | **Fixed** | `Tmux.sendText` (`packages/core/src/sessions.ts:130`) now removes `U+0000-0008, 000B-001F, 007F-009F`. It is the only text path into tmux: its two callers are the bridge nudge and `mgr.send`, which carries Telegram prompts and `/api/sessions/:id/send`. `sendKeys` (`/keys`, Esc, trust) stays raw by design and only allowed users can reach it. `oneLine`/`safeName` additionally clean the nudge, the event and the mirror. Probe on a private tmux: input `line1\n\tcode\r\nhi\e[201~\x03\x03\e[Z tail é 🙂`, pane received `\e[200~line1\r\tcode\rhi[201~[Z tail é 🙂\e[201~`, a single bracketed paste with no stray keys. |
| 2 | Loop guard ineffective | **Fixed** | The prompt now asks for `reply_to`, so `BRIDGE_MAX_TURNS` binds. A hard cap of 20 nudges per pair per hour (both directions) pauses the pair until `/unmute` or `/mute <id> 0`. After that the pair is skipped on the `paused` check before the cap, so `pause()` runs and notifies only once per trip (test: pairMax 3 gives 3 nudges and 1 notice, and other pairs are unaffected). |
| 3 | `claude` routed to sender | **Fixed** | `bridge.ts:152` excludes the sender; if no other session is live, the message is logged and dropped. Covered by a test. |
| 4 | Mirror flood | **Fixed (mostly)** | `MirrorCoalescer` sends one post per topic per 30 s (≤ 1000 chars). Mirrors go out silently with no retry, and a 429 stops mirror posts for `retry_after`. Fake-clock test and probe confirm the batching. See Minor R2 for the 429 caveat. |
| 5 | `.agent-bridge/` untracked | **Fixed** | `ensureBridgeIgnored` appends one line to `<git-common-dir>/info/exclude`. Checked on git 2.34: the main repo returns `.git`, a subfolder project returns `../.git` (resolved against `-C root`, so correct), and a worktree returns the absolute common dir, which is the file git reads for worktrees. The unanchored pattern also matches subfolder projects. The step is idempotent and a no-op outside a repo (tested, including a clean `git status`). |
| 9, 11, 12 | Minor | Fixed / corrected | `/mute` prefix needs ≥ 4 chars; `sent`/`muted` pruned in `sync()`; handoff note corrected. |

**Regression check of the `sendText` strip for all callers:**
- Multi-line Telegram prompts keep `\n`; tmux pastes it as `\r` inside the bracketed paste, as before.
- Tabs in pasted code are kept.
- A Windows `\r\n` collapses to a single newline.
- Non-ASCII text and emoji are untouched, because the regex works on code points, not UTF-8 bytes.

The only legitimate content lost is literal C0/C1 characters (for example an ESC inside pasted ANSI-coloured output), which would have been interpreted as keystrokes anyway. No regression found.

### Remaining Minor (non-blocking)
- **R1** `telegram.ts` mirror: coalescing is per topic, not per group. With about 10 active session topics the mirror can still reach roughly 20 posts per minute. Consider a global budget.
- **R2** `mirrorPost` only backs off after **its own** 429. Real messages (`sendToSession`/`safe`) still have no retry on 429, which was already the case before this branch, and the mirror does not see their 429s. Lines taken from the coalescer while the mirror is blocked are dropped, which is acceptable for a mirror.
- **R3** `paused` and the coalescer's `topics` map are never pruned for ended sessions, and `mirrorTimer` is never cleared; both are small. The pair key uses the raw `from` while `/unmute` matches the lower-case `bridgeName`. agent-bridge always lower-cases, so this only matters for hand-written lines.
- **R4** The loop-guard notice goes to every session topic of the project with sound, once per trip. That is acceptable, but the volume is noticeable in large projects.
- Deferred from the first pass: items 6, 7, 8 and 10, plus the root cache from item 11.
- Missing tests: `readMailbox` partial/truncation/late file, the `starting` hold, Manager wiring, Telegram handlers, and an end-to-end run with the real agent-bridge `index.js`. Hand these to the Test Agent.
