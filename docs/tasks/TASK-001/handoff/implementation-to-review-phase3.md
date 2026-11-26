# Implementation -> Review: TASK-001 phase 3 (duplicates, fleet)

Branch `feature/TASK-001-phase3` (cchub) + `task-001-phase3` in the library dev clone. Nothing pushed. `origin/master` (hotfix PR #18) was merged in; no conflicts, both behaviours kept.

## Library (agent-bridge 1.2.0)
- `list_peers` adds entries from `<bridge dir>/remote-peers.json` as `name  (remote: <machine>)  status "title"  updated Ns ago`; `send_message` to a remote name gives no "no peer named" warning. A missing or damaged file changes nothing. package.json + serverInfo 1.2.0.

## cchub
- `core/sessions.ts`: `claudeProcesses()` (raw lister: viaCchub from `--settings`, `cchubId` from `/proc/<pid>/environ`), `duplicateProcesses()`, `ttyOf()`; `externalSessions()` keeps its behaviour. `ExternalSession.duplicateOf/tty`. One prompt line: claims are not shared across machines.
- `core/bridge.ts`: `appendMailbox`, `recentMailboxIds`, `RemotePeer`, `writeRemotePeers` (tmp+rename, skips unchanged), `gitCheckout` (`symbolic-ref`, realpath toplevel); `BridgeMessage.origin`.
- `daemon/manager.ts`: `scanDuplicates()` (own method; reconcile calls it every 30 s, not at construction; key session:pid, forgotten when gone), `duplicates()`, `stopDuplicate(pid, id?)` (rechecks, refuses own process / unrelated pid), `externals()` now lists conversations CCHub also runs, marked `duplicateOf`; `adopt` refuses a duplicate BEFORE killing and ignores duplicates when picking by folder; `create()` returns `warning` (not stored); `relayIn()` (field whitelist, name/size checks, dedup by id, bounded seen-set seeded from the mailbox tail); `setRemotePeers()`. Constructor takes bridge options (tests).
- `daemon/bridge.ts`: emits `relay` for `claude-<id>` not in this root, or broadcast, only for lines without `origin`; no `peer-message` for lines with `origin`.
- `nodes.ts/hub.ts/link.ts`: NodeApi `stopDuplicate`, `relayIn`, `setRemotePeers` (in `NODE_METHODS`); events `duplicate`, `relay`. `Fleet.relay()` routes to the owning machine / all other machines with the project; origin is the authenticated machine, payloads carrying `origin` are dropped. `Fleet.pushRemotePeers()` (debounced, diffed, re-sent on reconnect, online nodes only).
- Mirror decision: the receiver stays silent; the hub emits one `peer-message` for the remote recipients' topics. Each topic gets exactly one line (asserted).
- Telegram: duplicate warning + `dup:<machine>:<id>:<pid>` button; `/adopt` shows duplicates with the stop button; `/new` and `np:` replies include the warning. CLI: `adopt --stop-duplicate <pid>`, `adopt -l` marks, `s new` / `claude` print the warning. `POST /api/duplicate/stop`.

## Tests: 75 pass (baseline 63; +10 in `collab.test.ts`, +2 from the merged hotfix)
Duplicates (once / not repeated / reopen, own process never listed or killed, stop kills only that pid, adopt -l mark + adopt refusal + HTTP routes, reconcile period), repo/branch warning (worktree exception, non-git), relay over the real in-process hub + node (both directions, broadcast, no echo, dedup incl. restart, bad input, forged origin, one mirror per topic, remote-peers.json), real agent-bridge 1.2.0 over stdio (skips when the dev clone is absent).

## Notes for review
- Claims are not relayed (documented in the prompt and README).
- Remote-peers file is refreshed on fleet changes only; if the hub dies it stays stale (entries show `updated Ns ago`).
- The live library still has agent-bridge 1.0.0/1.1.0: merge the library branch and `cchub libsync`; old nodes ignore the new methods (hub logs it).
- Not done: plan step 14 live check with two real sessions; `git branch` difference without a shared toplevel is not a conflict (different checkouts).
