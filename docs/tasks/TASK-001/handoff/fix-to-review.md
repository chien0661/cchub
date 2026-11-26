# Handoff: fix -> review (TASK-001, phase 1, round 2)

Build OK; `npx vitest run packages`: 79 passing (74 + 5 new). `--mcp-config=<file>` form from aff7db1 kept.

| Finding | Fix | Test |
|---|---|---|
| 1 Critical: control chars typed into tmux | `oneLine` strips C0/C1 (+U+2028/9) from body; `safeName` (`[a-z0-9_-]{1,64}` or `*`) for `from`/`to` in nudge, event and mirror; `Tmux.sendText` also strips controls except `\n`/`\t` (covers Telegram `mgr.send`) | "never types control characters" (`\e[201~`, `\x03`, `\x1b[Z`, `\x9b`, DEL, hostile sender name) |
| 2 Major: loop guard | (a) prompt asks for `send_message(reply_to=<id>)`; (b) hard cap 20 nudges/pair/hour, both directions; at the cap the pair is paused and one `notice` peer-message (`⚠ Paused messages between a and b (loop guard) — /unmute a`) goes to the project's topics; (c) `/unmute [id]` and `/mute <id> 0` clear pauses | "pauses a pair after the hard cap" (pairMax 3: 3 nudges, 1 notice, other pair unaffected, unmute resumes) |
| 3 Major: `claude` routed to sender | oldest live session excluding the sender; none left -> logged and dropped | "never routes plain claude back to its sender" |
| 4 Major: mirror flood | `MirrorCoalescer`: per topic, 1 post/30 s, lines joined, 1000 chars; only sender + recipient topics; `mirrorPost` has no retry and stops mirroring for `retry_after` on 429; notices bypass the coalescer | "coalesces mirror lines" (fake clock) |
| 5 Major: `.agent-bridge/` untracked | `ensureBridgeIgnored(root)` appends `.agent-bridge/` once to `<git-common-dir>/info/exclude` (worktree-safe), called from `launchSession`; `.gitignore` untouched | ".agent-bridge git exclude" (idempotent, worktree, clean `git status`, non-repo no-op) |
| 9 Minor | `/mute` id prefix needs >= 4 chars | covered by manual reading only |
| 11 Minor | `sent`/`muted` pruned for non-live ids in `sync()` | - |
| 12 Minor | Note corrected: `UserPromptSubmit` sets `lastPrompt` anyway; a nudge can merge with half-typed input (same as `mgr.send`) | - |

## Deferred (Minor)
- 6 mail to plain `claude` is lost on mute/rate-limit/restart (still in the Telegram mirror).
- 7 offsets not persisted across daemon restarts.
- 8 mailbox rewritten to a larger size (no inode check).
- 10 broadcasts also reach sessions started before the bridge existed.
- 11 root cache (`sessionRoot` registry reads per call).
- Missing tests not added: readMailbox partial/truncation/late file, `starting` hold, Manager wiring, Telegram handlers, end-to-end with the real agent-bridge `index.js`.
