# Implementation Plan: TASK-002

**Task:** Sessions on different machines exchange files
**Date:** 2026-11-30
**Status:** confirmed 2026-11-30

**Decisions (user, 2026-11-30):**
1. Received files always go to `.agent-bridge/inbox/<message id>/` (never written into the repo directly).
2. Same project only.
3. No Telegram command; sessions send files themselves (the user asks them in chat).

## Approach

The sender's agent-bridge copies the attachments into the project's shared `.agent-bridge/inbox/<id>/` when it sends. This is a snapshot, and it is enough on one machine, because sessions of one project share that folder. For a recipient on another machine, the daemon reads that snapshot when it relays the line. The bytes travel with the relayed message through the hub, and the target daemon writes them into its own `inbox/<id>/` before it appends the line.

## Components

| Component | Change |
|---|---|
| library `agent-bridge-server/index.js` (1.3.0) | `send_message.attach`. Validate the paths (inside ROOT or the cwd, realpath), copy them (skip .git and node_modules, at most 50 MB / 500 files), write `attach: [...]` on the line. `read_inbox` shows the local inbox path. Update the tool description. |
| `core/src/bridge.ts` | Add `attach?: string[]` to BridgeMessage. Add inbox helpers: `inboxDir`, `readAttachments` (dir → [{path, data}]), `writeAttachments` (path-safe), `pruneInbox`. |
| `daemon/src/bridge.ts` | RelayEvent carries the mailbox `dir`. Add 📎 to the mirror text. Prune the inbox on watch start. |
| `daemon/src/manager.ts` | Relay: attach the payload, failing over the limit. relayIn: write the payload, then append the line with `attach`. |
| `daemon/src/nodes.ts` | Longer timeout for relayIn. |
| `core/src/sessions.ts` | One system-prompt line: hand plans to another machine with `send_message(attach=[...])`. |
| tests | Copy and limits (library) as daemon tests: relay payload round trip, path traversal refused, prune. |

## Notes
- A node on an older cchub (win today) drops the payload silently, so update win.
- The 256 MB ws maxPayload covers 50 MB base64.
