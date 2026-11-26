# Implementation -> Review: TASK-001 phase 2 (split work)

Branch `feature/TASK-001-phase2` (cchub) + `task-001-phase2` in the library dev clone `cchub-library-dev`. Nothing pushed.

## Decision followed
Editing a path claimed by another session only WARNS. There is no enforce mode and no `permissionDecision` anywhere.

## Library (agent-bridge 1.1.0) — `mcp-servers/agent-bridge-server/`
- `claims.mjs` (new): `normPath(x, cwd, root)`, `overlap`, `validClaim`, `findConflict`. Single source of truth: `index.js` imports it and the hook loads it by absolute path.
- `resource:<name>` keys are opaque (not path-normalized), overlap only with the same key or a `:`-boundary prefix, never with files; `.` does not cover them. A file literally named `resource:x` normalizes to `./resource:x`.
- `AGENT_BRIDGE_ROOT`: paths are resolved against `process.cwd()`, then made relative to it. Unset = cwd (unchanged; `../other-repo/x` keeps its meaning).
- Tool descriptions mention `resource:`. package.json 1.1.0. Server still lists 7 tools.

## cchub
- `core/sessions.ts`: `AGENT_BRIDGE_ROOT` (worktree dir, else project root); prompt section updated; `edit-guard.mjs` generated next to `hook.mjs`; `PreToolUse` (matcher `Edit|Write|MultiEdit|NotebookEdit`) in bridge-settings.
- `core/bridge.ts`: `bridgeClaimsModule()` (env override `CCHUB_BRIDGE_CLAIMS`), `readClaims`, `releaseClaims` (same `locks.json.lock` protocol as agent-bridge).
- `daemon/manager.ts`: releases claims on SessionEnd, kill and lost; `board()`.
- `daemon/bridge.ts`: `diffClaims` in the poll -> `claim-event` (one line per owner and kind); `board()`.
- Plumbing: link/hub/nodes forward `claim-event`; node method `board`; `GET /api/board`; CLI `cchub board [project]`.
- `telegram.ts`: `/board`, `boardText`, menu button, BOT_COMMANDS/HELP; claim lines go through `MirrorCoalescer` (gated by `/peers off` and quiet topics like the mirror).

## Tests (60 pass; baseline 48)
`packages/daemon/src/claims.test.ts` (12): claims module rules; real server over stdio JSON-RPC + real generated hook (exact warning JSON, dir claim, notebook, own claim, worktree vs main root, resource never warns, expired / dead owner silent, bad input silent); release on SessionEnd and lost; claim events, board, coalescing. `daemon.test.ts` extended for env, prompt and settings.
Server path: `CCHUB_BRIDGE_SERVER` (default: dev clone); tests skip if absent.

## Notes for review
- Hook cost: one node start + dynamic import + two small file reads; no network.
- Phase 1 minors left alone: 6, 7, 8, 10, R1-R4 (each more than a few lines).
- The live `~/.cchub/library` still has agent-bridge 1.0.0 (no `claims.mjs`): the hook is then silent, and `AGENT_BRIDGE_ROOT` is ignored. Merge the library branch and `cchub libsync` before relying on it.
