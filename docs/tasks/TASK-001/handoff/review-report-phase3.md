# Code Review: TASK-001 phase 3 — duplicates and fleet relay

**Reviewer:** Code Review Agent
**Date:** 2026-11-26
**Branches:**
- cchub `feature/TASK-001-phase3` (2180f1c + merge 96fd5c2; `git diff origin/master...HEAD`, docs excluded).
- Library dev clone `task-001-phase3` (71544d8, agent-bridge 1.2.0).

**Status:** CHANGES_REQUESTED

## Review Summary

- **Files Reviewed:** 12 cchub source files + `agent-bridge-server/index.js`.
- **Issues Found:** 1 Major, 9 Minor (no Critical).
- **Build / tests:**
  - `npm run build` OK.
  - With `CCHUB_BRIDGE_SERVER=<dev clone>`, `npx vitest run packages` gives 75/75 passing.
  - The 1.2.0 stdio test runs only because that variable is set; it skips otherwise.
- **SonarQube:** not configured. **Visual inspection:** no frontend files.

## Verified

### Duplicate stop cannot hit the wrong process
- **Re-check on the node.**
  - `dup:<machine>:<id>:<pid>` is routed to `fleet.node(machine)`.
  - `stopDuplicate` (`manager.ts:245`) runs `duplicates()` again right before killing.
  - It requires the pid to be a live process whose `~/.claude/sessions/<pid>.json` conversation equals the `claudeSessionId` of live session `id` on that machine.
- **What is never killed:**
  - any process started with CCHub's `--settings` (`viaCchub`), so no CCHub session's Claude on that machine;
  - any process whose `CCHUB_SESSION` env is the owner's (nested or background children).
- **Wrong machine:** a pid that only matches on a different machine cannot be hit, because detection and the kill are both local to the node.
- **Who can trigger it:**
  - the callback sits behind the `allowedUsers` middleware;
  - `POST /api/duplicate/stop` sits on the local daemon API like `kill`;
  - `adopt` refuses a duplicate before killing anything.
- **Detection after `/clear` or resume:** it follows `claudeSessionId`, which `SessionStart` refreshes. There is no test for that update (see the gaps below).

### `externals()` change: not a regression
- Before, a terminal process running the conversation of an *exited* CCHub session was hidden. If the user then resumed that session in CCHub, two copies ran and nothing noticed.
- Now that process is listed and adoptable, and a later resume of the old record is flagged as a duplicate.
- Live sessions' conversations show only as `⚠ duplicate` entries with a Stop button, never as "take over".

### Same repo/branch warning
- It is warn-only and never runs for worktree sessions.
- Outside git and on a detached HEAD, `gitCheckout` returns undefined, so there are no false positives.
- `.claude/worktrees` checkouts have their own toplevel, so they do not trigger it.

### Relay
- **No echo:**
  - `Fleet.relay` drops payloads that carry `origin`;
  - a receiver writes `origin` = the authenticated machine (never taken from the payload);
  - the watcher never relays or mirrors lines that have an `origin`.
- **Dedup:** by id per mailbox, seeded from a 256 KB tail, so it survives restarts.
- **Validation:** field whitelist, name regex, and a 64 KB body cap at the receiver.
- **Writes:** one `appendFileSync` (`O_APPEND`) per line, the same pattern as agent-bridge, so no interleaving on local filesystems.
- **Mirroring:** exactly one mirror per topic, which the tests assert.
- **Hub side on disconnect:** `fleet.emit('machine')` (`hub.ts:104`) re-pushes the lists, so other machines drop the departed node.

### agent-bridge 1.2.0
- A missing or damaged `remote-peers.json` changes nothing, so it is backward compatible.
- The file is written atomically (tmp + rename).

---

## Major

### Issue 1: after the link drops, a node keeps listing remote peers, and messages to them vanish silently
**Files:**
- `packages/daemon/src/link.ts:70` (`ws.on('close')`) and `:77` (`fwd` = `peer?.notify`);
- `packages/core/src/bridge.ts:193` (`writeRemotePeers` skips timestamp-only changes);
- `packages/daemon/src/nodes.ts:199` (the push signature also ignores `updatedAt`);
- library `agent-bridge-server/index.js:232` (`known`).

**Severity:** Major (silent message loss, and agents are misled).

**Description:**
1. When a node's link to the hub closes, nothing clears its `remote-peers.json`. `mgr.setRemotePeers([])` is never called.
2. agent-bridge 1.2.0 keeps listing those peers. It also suppresses the "no peer named …" warning for them, so `send_message` returns a clean `sent <id>`.
3. The node's watcher then emits `relay`, and `fwd` drops it because `peer` is undefined. There is no queue, no log and no feedback.
4. The handoff's mitigation ("entries show `updated Ns ago`") does not help:
   - `updatedAt` is the remote session's own last status change, not the time of the push;
   - both the push signature and `writeRemotePeers` ignore timestamp-only changes;
   - so an idle live peer and a ghost look the same.

**Failure scenario:** the hub restarts for an upgrade, the network blips, or the node runs `cchub node leave`.
- During that window, or forever after a leave, the node's agents see `claude-ab12 (remote: hub)` in `list_peers`.
- Their `send_message` succeeds without a warning, and the message never arrives.
- The sender waits for a reply that will not come.
- This hits the phase-3 deliverable (cross-machine messaging) in its most common failure mode.

**Suggestion:**
- In `link.ts`, call `mgr.setRemotePeers([])` on `close` (and at startup when no link is configured). The "no peer named" warning then comes back on its own, and the hub's re-push on reconnect already restores the list.
- Stamp `remote-peers.json` with the push time (`pushedAt`) and show `pushed Ns ago` (or `(offline)`) in `list_peers`.
- Log, or briefly queue, `relay` events while disconnected.
- Add a test: close the link, then assert that `remote-peers.json` is empty and `send_message` warns.

---

## Minor

2. **Long machine names break the `dup:` button.**
   - `telegram.ts:189`: `dupKeyboard` does not check Telegram's 64-byte callback-data limit.
   - With `dup:` + a 6-char id + a 7-digit pid, machine names over about 45 chars make Telegram reject the whole warning.
   - `dupSeen` has already marked it, so it is never re-sent. In `/adopt`, the rejected reply aborts the listing.
   - The hostname here is 22 chars, so this is unlikely. Fix: drop the button above 64 bytes (as `np:` does), or key the button by a short token.
3. **The cross-machine loop guard is split.**
   - Each machine counts only the nudges it delivers, so an A↔B pair on two machines gets the 20-per-hour cap on each side, about 40 in total.
   - `/unmute` clears only the machine it runs on.
   - This weakens the phase-1 guard semantics. Fix: count relayed lines at the hub, or document the behaviour.
4. **Adopting an exited session's conversation creates a second record.** `externals()` now offers a terminal copy of an exited CCHub session's conversation. Adopting it creates a new CCHub record for the same conversation while the exited one remains. Fix: resume the exited record in place, or mark the entry "(was CCHub session X)".
5. **Git runs synchronously on every create.** `manager.ts:197`: `sameCheckoutWarning` runs 2 git processes per live non-worktree session on each `create()`, on the daemon thread. Fix: cache `gitCheckout` per cwd for a few seconds.
6. **Relayed messages have few size and type limits.**
   - `bridge.ts:193` and `manager.ts:126`: the body is capped only at the receiver, so a multi-MB message travels node → hub → node before it is rejected.
   - `ts`/`type`/`task`/`thread`/`reply_to` are not type- or size-checked.
   - Fix: cap the size where `relay` is emitted, and coerce the fields to bounded strings in `relayIn`.
7. **Session ids are not qualified by machine.** `nodes.ts:212`: a direct message to `claude-<id>` goes to every machine whose live session has that 6-hex id. A collision is negligible but possible. Fix: optionally put the machine in the remote peer name.
8. **Two CCHub sessions on one conversation are never flagged.** The `viaCchub` skip means two CCHub sessions running one conversation (for example two resumes) are not detected. Only outside processes are.
9. **`stopProcess` can kill a reused pid.** It sends SIGKILL after 10 s if the pid is still alive, which could be a reused pid. This predates the branch and is negligible with a large `pid_max`.
10. **Rows in `list_peers` mix local and remote state.** `machine` and `status` are printed unsanitised; both come from config or code. Remote rows also show `updated` based on session activity (see Issue 1).

## Tests

The tests exercise real behaviour:
- fake `claude` processes with real `/proc` environ and cmdline;
- a real in-process hub and link over WebSocket with two managers and real mailboxes;
- the real agent-bridge 1.2.0 server over stdio.

Gaps that matter:
- **Link drop:** stale `remote-peers.json`, and `relay` while disconnected (Issue 1).
- **A `claudeSessionId` that changes** through `SessionStart` after `/clear` or resume, while a terminal still holds the old conversation.
- **`dup:` data length** and an over-long machine name.
- **The same session id on two machines.**
- **Without `CCHUB_BRIDGE_SERVER`,** the 1.2.0 test skips (same as phase 2).

## Positive Observations

✅ Every check that can kill a process is local and is repeated right before the kill. The session's own process is excluded in two independent ways (`--settings` and `CCHUB_SESSION`).
✅ The relay trusts only the authenticated machine for `origin`. It whitelists fields and dedups across restarts.
✅ Mirroring stays at one line per topic across machines.
✅ The test harness is real end to end.

## Decision

**CHANGES_REQUESTED**

There is one Major issue: cross-machine messages are lost silently while a node is disconnected, or after it has left. A stale `remote-peers.json` tells the agent the peer is there, and agent-bridge suppresses its warning. The fix is small and local to `link.ts`. The Minor items can follow.

## Next Steps
1. Clear the remote peers on link close, stamp the push time, log relays dropped while disconnected, and add a test (Issue 1).
2. Optional: the `dup:` length guard (2), and the relay size cap and field coercion (6).
3. Rebuild, re-run the tests with `CCHUB_BRIDGE_SERVER` set, and set the status back to IN_REVIEW.

## Re-review (2026-11-26, orchestrator)
Checked de3044e and library bb3ab6c:
- remote-peers.json is emptied on link close and at startup, carries `pushedAt`, is re-pushed every 60 s, and agent-bridge ignores it after 2 min;
- failed relays are logged, written to events.jsonl and answered with a `not delivered` reply;
- the dup button uses a short key and is re-sent;
- bodies over 64 KB are refused at the origin.
76/76 tests pass. **APPROVED -> IN_TESTING.**
