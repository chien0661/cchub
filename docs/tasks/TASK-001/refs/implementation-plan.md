# Implementation Plan: TASK-001

**Task:** Sessions in the hub talk to each other and split work
**Date:** 2026-11-26
**Status:** confirmed 2026-11-26

**Decisions (user, 2026-11-26):**
0. Revised in phase 2 testing: a PreToolUse warning only reaches Claude after the edit, so the FIRST attempt on another session's file is denied with the reason, and a retry within 10 minutes goes through. It warns first and never locks.
1. Editing a path claimed by another session only **warns**; there is no block mode by default.
2. opencode messages to `claude` go to the project's oldest live cchub session.
3. Phase 1 first, through `/dev-task` → `/review-code` → PR. Phases 2 and 3 are separate PRs.
**Based on:** GitHub issue #15, `~/.cchub/library/mcp-servers/agent-bridge-server/index.js`, `plugins/cw-core/hooks/bridge-notify.js`, `scripts/bridge-listen.sh`, the cchub daemon (manager, telegram, nodes)

---

## Approach

Reuse **agent-bridge** instead of building a second mailbox. It already has a per-project mailbox (`.agent-bridge/messages.jsonl`), unique peer identities with heartbeats, a turn limit per thread, and `claim_files` / `release_files` with expiry and owner-death cleanup.

cchub adds what agent-bridge lacks:
1. **Wiring:** every cchub session starts with the bridge MCP, a stable identity (`claude-<cchub id>`) and a shared bridge directory for the project.
2. **Delivery:** agent-bridge only reaches Claude when Claude calls `read_inbox` or when the user types. The daemon watches the mailbox and types a short nudge into the recipient's tmux.
   - Claude Code queues input that arrives while it is busy, so a nudge reaches a busy session too.
   - A session showing a dialog gets its nudge only after the dialog closes.
3. **Visibility:** each message is mirrored to Telegram, and there are `/peers`, `/board` and `/mute`.
4. **Guard rails:** a rate limit per pair of sessions, a hook warning before editing claimed files, and cleanup of claims when a session dies.
5. **Duplicate detection**, and later a **cross-machine relay**.

## Components

| Component | Action | Notes |
|-----------|--------|-------|
| `packages/core/src/sessions.ts` | modify | `launchSession`: add `--mcp-config ~/.cchub/bridge-mcp.json`. Env: `AGENT_NAME=claude`, `AGENT_TAG=<id>`, `AGENT_BRIDGE_DIR=<project root>/.agent-bridge`, where worktrees use the main repo root so they share one mailbox. Allow `mcp__agent-bridge__*` in bridge-settings. Add a "Working with other sessions" section to the system prompt. |
| `packages/core/src/bridge.ts` | create | Paths and identity helpers. Read and write the mailbox, claims and peers. `ownerOf(path)` and `releaseAll(owner)`. |
| `packages/daemon/src/bridge.ts` | create | `BridgeWatcher`: one `fs.watch` + tail per active project mailbox. It resolves the recipient (`claude-<id>`, `all` / `*`), queues messages while the recipient shows a dialog, nudges via `mgr.sendText`, emits `peer-message` for Telegram, applies the rate limit and mute, and releases claims on SessionEnd or a lost session. |
| `packages/daemon/src/manager.ts` | modify | Start and stop watchers with sessions. Release claims on exit or kill. Detect duplicates: one `claudeSessionId` running in a second process, or the same repo and branch without a worktree. |
| `packages/core/src/sessions.ts` (hook script) | modify | A PreToolUse hook for Edit/Write/MultiEdit/NotebookEdit. It reads `locks.json` directly (no network) and warns through `additionalContext` when the path is owned by another live peer. Optional block mode: `config.bridge.enforceClaims`. |
| `packages/daemon/src/telegram.ts` | modify | Mirror `↔️ a → b: …` (short, collapsed) into both topics. Commands: `/peers [on\|off]`, `/board` (peers + claims of this project), `/mute <id> [min]`. Warn about duplicates with a Stop button. |
| `packages/daemon/src/nodes.ts`, `hub.ts`, `link.ts` | modify (phase 3) | Relay mailbox lines between machines for projects with the same name. |
| `packages/cli/src/index.ts` | modify | `cchub peers [project]` and `cchub board [project]`. `adopt -l` shows "⚠ duplicate of <id>". |
| `packages/daemon/src/daemon.test.ts` | modify | Tests (see Steps). |
| `README.md` | modify | A "Sessions working together" section. |

## Implementation Steps

**Phase 1: talk (same machine)**
1. Add the `core/bridge.ts` helpers and write `~/.cchub/bridge-mcp.json`. It points at the library's agent-bridge server with the daemon's absolute node path and is generated like `bridge-settings.json`.
2. `launchSession`: add the MCP config, identity env, bridge dir, permissions and the system prompt section. The prompt tells Claude to:
   - call `set_identity` with the session title when it starts;
   - call `list_peers` before large or shared work;
   - `send_message` to agree on a split;
   - keep messages short, and not reply to plain acknowledgements.
3. Daemon `BridgeWatcher`: tail the mailbox, nudge the recipient, mirror the message to Telegram, apply the rate limit (e.g. ≤ 6 nudges per pair per 10 min) and `/mute`.
4. Telegram `/peers` and the CLI `cchub peers`.
5. Tests:
   - A fake mailbox line nudges the right session, and a broadcast skips the sender.
   - A message held while a dialog is open is delivered afterwards.
   - The rate limit and mute work.
   - The Telegram mirror text is right.

**Phase 2: split work**
6. Treat `resource:<name>` claims (db, ports, preview) as opaque keys. Check how agent-bridge's `normPath` treats them, and adjust the server if needed. The server lives in the library, which needs a library version bump.
7. Release a session's claims on SessionEnd, kill or lost.
8. Add the PreToolUse warning hook, with optional enforce mode.
9. Telegram `/board`, plus a one-line note in the project's topics on claim and release.
10. Tests: a conflicting claim is refused with the owner's name, claims are released on kill, and the hook warns (and blocks in enforce mode).

**Phase 3: duplicates and fleet**
11. Duplicate conversation detection in reconcile and in `externals()`. Post a Telegram warning with a Stop button, and show the mark in `adopt -l`.
12. Warn about the same repo and branch without a worktree on `/new` and on create.
13. Cross-machine relay through the hub. Projects with the same name share one logical mailbox, and the hub forwards lines tagged with their origin to avoid echoes.
14. README, then a live check with two medizen sessions.

## Dependencies

- agent-bridge MCP server from the cchub library. No new npm packages.
- Claude Code `--mcp-config` (it adds to the project's MCP servers; `--strict-mcp-config` is not used).

## Risks / Notes

- **Token cost:** every nudge starts a turn in the recipient. Mitigations:
  - short nudges ("2 messages from claude-ab12 · read_inbox");
  - messages batched per recipient within ~3 s;
  - the rate limit, the turn limit (agent-bridge `BRIDGE_MAX_TURNS`, default 6) and the prompt rule against replying to acknowledgements.
- **Typing into a busy session:** this relies on Claude Code queueing input. Never type while a dialog is open; hold the nudge until the session is idle or working.
- **Projects already running agent-bridge with opencode** (medizen has `.agent-bridge/`):
  - identities change from `claude` to `claude-<id>`;
  - opencode messages to `claude` must still reach someone, so the daemon routes `to: "claude"` to the project's oldest live cchub session;
  - the existing bridge-notify hook stays compatible.
- **Worktree sessions** share the main repo's bridge dir. `claim_files` paths are relative to that root.
- **Native Claude Code peer messages** are not removed. cchub sessions are told to prefer agent-bridge, and native held messages still show on Telegram with dialog keys.
- **Order of work:** phase 1 delivers the most value alone. Phases 2 and 3 can be separate PRs.
