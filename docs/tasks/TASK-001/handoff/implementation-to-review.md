# Handoff: implementation -> review (TASK-001, phase 1)

## Summary
Every cchub session now starts with the library's agent-bridge MCP and the identity `claude-<session id>`; sessions of one project share the main repo's `.agent-bridge/` mailbox (worktrees included). The daemon tails each active mailbox and types a short nudge into the recipient's tmux, mirrors each message to Telegram, and applies a rate limit and `/mute`. Phases 2 (claims, hook, `/board`) and 3 (duplicates, fleet relay) are not part of this change.

## Files changed
- `packages/core/src/bridge.ts` (new): paths, identity (`bridgeName`, `sessionIdOfPeer`), `writeBridgeMcp()`, mailbox tail (`readMailbox`), `readPeers`, `sessionRoot`.
- `packages/core/src/sessions.ts`: `launchSession` adds `--mcp-config`, `AGENT_NAME/AGENT_TAG/AGENT_BRIDGE_DIR`; `mcp__agent-bridge__*` allowed; `sessionSystemPrompt({telegram, bridge, title})` with a compact "Working with other sessions" part.
- `packages/daemon/src/bridge.ts` (new): `BridgeWatcher` (routing, batching, hold while dialog, rate limit, mute, peers list), `nudgeText`, `peerLine`.
- `packages/daemon/src/manager.ts`: owns the watcher; `startBridge/stopBridge/peers/mute`; `peer-message` event.
- `packages/daemon/src/nodes.ts`, `link.ts`, `hub.ts`: `peers`/`mute` node methods; `peer-message` relayed node -> hub -> Fleet.
- `packages/daemon/src/main.ts`, `server.ts`: start/stop watcher; `GET /api/peers?project=`, `POST /api/sessions/:id/mute`.
- `packages/daemon/src/telegram.ts`: mirror, `/peers [on|off]`, `/mute <id> [min]`, BOT_COMMANDS, HELP, session `/menu` buttons.
- `packages/cli/src/index.ts`: `cchub peers [project]`.
- `packages/daemon/src/daemon.test.ts`: 9 new tests.

## How to test
- `npm run build && npx vitest run packages` (74 passing, baseline 65 + 9).
- Live (not done, needs a daemon restart which was out of scope): start two sessions of one project, ask one to `send_message` the other while it is busy, check both topics show `↔️ a → b: ...`, `/peers off` hides it, `/mute <id>` stops nudges, `cchub peers <project>`.

## Review focus
1. **Typing into tmux** (`BridgeWatcher.flush`): held while status is `waiting` or `starting` (the plan names only `waiting`; `starting` added because of the folder-trust dialog). Uses `tmux.sendText` directly, not `mgr.send`, so `lastPrompt` is not overwritten by nudges.
2. **Plain `claude` (opencode -> claude)**: the message is not in a `claude-<id>` inbox (`forMe` in agent-bridge matches `m.to === ME`), so `read_inbox` would not show it. The nudge therefore carries the message text inline (<= 300 chars). Phase 2 could instead make agent-bridge treat `claude` as an alias, or the daemon could rewrite the line.
3. **Rate limit** counts nudges, not messages, per `from>to` pair in a sliding 10 min window (in memory, resets on daemon restart). Dropped nudges stay in the inbox.
4. **Tail from the end** on watcher start: mail written while the daemon was down is not nudged. Offsets are in memory.
5. **Roots**: sessions are grouped by `sessionRoot()` (worktree repo, else registered project path, else cwd) and must match the `AGENT_BRIDGE_DIR` computed in `launchSession` (`project.path`). Sessions started before this change have no bridge env; they appear in `/peers` with "(bridge not started)".
6. **Mirror scope**: `/peers off` in a topic hides that topic only; in General it hides everywhere (same idea as `/friendly`). Mirror goes to sender and recipient topics, silent.
7. `--mcp-config` is variadic in Claude Code; it is followed by `--append-system-prompt`, so it does not swallow other args. Worth a check against the installed claude.
8. A project's own `.mcp.json` that already defines `agent-bridge` (medizen) is not overridden by name logic here; both use the same env.

## Notes for phase 2
- agent-bridge `claim_files` paths are relative to the process cwd (a worktree for worktree sessions), while the mailbox is the main repo's. `resource:<name>` handling in `normPath` needs a library change (not done: library untouched).
- `list_peers` shows `label` from `set_identity`; sessions only set it if Claude follows the prompt.
