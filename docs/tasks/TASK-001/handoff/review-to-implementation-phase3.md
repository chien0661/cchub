# Handoff: TASK-001 (phase 3) → Code Implementation Agent

**From**: Code Review Agent
**To**: Code Implementation Agent
**Status**: IN_PROGRESS
**Decision**: CHANGES_REQUESTED

## Summary
Duplicate detection and stop are safe:
- the node re-checks the pid right before killing;
- a session's own Claude process is never a target;
- only allowed users can trigger it.

The relay has no echo and dedups correctly. Build OK, and 75/75 tests pass. One Major issue remains; the details are in `review-report-phase3.md`.

## Required Changes
- **Major: after a link drop, the node keeps a stale `remote-peers.json` and loses messages silently.**
  - Where: `packages/daemon/src/link.ts:70,77`; `packages/core/src/bridge.ts:193`; `packages/daemon/src/nodes.ts:199`; library `agent-bridge-server/index.js:232`.
  - What happens:
    - On link close, `remote-peers.json` is never cleared.
    - agent-bridge 1.2.0 keeps listing those peers and suppresses the "no peer named" warning.
    - The node's `relay` event is dropped by `peer?.notify` with no log.
    - `updated Ns ago` reflects session activity, not freshness.
  - Fix:
    - call `mgr.setRemotePeers([])` on `close` (and at startup when no link is configured);
    - stamp the push time in the file, and show it (or `offline`) in `list_peers`;
    - log, or briefly queue, relays while disconnected;
    - add a test: link closed → `remote-peers.json` is empty and `send_message` warns.

## Recommended (Minor)
- `telegram.ts:189`: guard `dup:` callback data to ≤ 64 bytes; otherwise the warning is rejected once and never re-sent.
- Cap the relay size at emit time (`bridge.ts:193`), and coerce `ts`/`type`/`task`/`thread`/`reply_to` to bounded strings in `relayIn` (`manager.ts:126`).
- Document or unify the split cross-machine loop guard.
- Cache `gitCheckout` in `sameCheckoutWarning`.
- Add tests:
  - `claudeSessionId` changing after `/clear` or resume;
  - the same id on two machines.
