# Fix -> Review: TASK-001 phase 3

Fixes for `review-report-phase3.md`. Build OK; 76/76 tests pass with `CCHUB_BRIDGE_SERVER` set. Nothing pushed.

## Major 1 (lost relays after a link drop): fixed
- `link.ts`: `setRemotePeers([])` at start and on link close. The hub already drops a departed machine in its re-push (asserted for the hub-side file). `Fleet.attachLocal` also clears a stale list at start.
- `remote-peers.json` carries `pushedAt`. The hub re-pushes every 60 s (`Fleet` refresh timer, unref'd). Library agent-bridge 1.2.0 ignores a list older than 2 min (falls back to file mtime when `pushedAt` is missing), so "no peer named" returns.
- Undeliverable relays (link down, target machine offline, push rejected, body over 64 KB) -> log + `failed` event in the project's `events.jsonl` (`{ts,task,agent:'cchub',phase:'peer-chat',event:'failed',reason,artifact,session}`) + a system mailbox reply `{from:'cchub',to:<sender>,type:'error',reply_to,body:'not delivered: ...'}`, which the watcher nudges. New node method `relayFailed` (hub tells the origin node).
- Tests: link close empties both sides' files; down-link, offline-target and oversized relays surface the failure; real server ignores a stale file and warns.

## Minor
- 2 fixed: `dup:` data over 64 bytes uses a short in-memory key; the warning is re-sent (4 tries, 15 s apart) when the post fails. Test added.
- 6 fixed: body cap at the origin; `ts/type/task/thread/reply_to/files` coerced to bounded strings in `relayIn`.
- 5 fixed: `gitCheckout` cached 3 s.
- 10 fixed: machine/status clipped in `list_peers`.
- 3 documented in README (split loop guard).
- Deferred: 4 (exited-session adopt record), 7 (id qualified by machine), 8 (two CCHub sessions on one conversation), 9 (pid reuse, predates branch); tests for `claudeSessionId` change and the same id on two machines.
