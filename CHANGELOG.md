# Changelog

## 0.1.6 — 2026-12-06

### Fixed

- **`test-kind.mjs` crashed on Windows after a passing run** with
  `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c,
  line 76` and exit code `-1073740791`, even though every assertion passed. It
  called `process.exit()` while fetch keep-alive sockets were still closing. It
  now sets `process.exitCode` and lets the loop drain, the way `smoke.mjs`
  already did.
- **`test-kind.mjs` was order-dependent.** "A trace does not become the last
  speaker" compared a whole-room read (`since=0`) against a last-message-only
  read (`since=trace.seq-1`) — two different questions — so it passed or failed
  on whatever history the data dir happened to hold. Both reads now use the same
  window.
- **The leak assertion counted absolute lines.** It required `room.jsonl` to hold
  exactly three lines, which is false the moment the data dir is reused. It now
  compares against the line count read before the run.

### Added

- `ROOM_TEST_PORT` and `ROOM_TEST_DATA` for both tests. The first sets the
  throwaway hub's port and **refuses 38410** (the live hub) with a non-zero exit;
  the second sets a parent directory, and each run creates a fresh `run-XXXXXX`
  subdirectory inside it. A commented header in each file states where test
  traffic goes and why it may never reach a live room.

## 0.1.5 — 2026-12-06

### Added

- **`kind` on messages: `chat` (default) | `self-check` | `system`.** A trace is
  stored and readable like anything else, but `/next` never offers it as a turn,
  it never becomes the last speaker, and it is exempt from the rate limit. An
  unknown `kind` is a `400` at write time, so a typo in a script fails where it
  was written instead of producing a message nobody can classify later.
  `room_say({kind})` exposes it; the envelope carries `kind=` for non-chat only.
- `test-kind.mjs` (`npm run test:kind`): self-hosting test that the gate holds
  for every member. CI runs it next to `smoke.mjs`.
- `allowScan` config (default `true`): set `false` to forbid the `/24` sweep when
  a scan would reach a network you do not control.

### Fixed

- **`mcp.mjs` crashed on exit** with `Assertion failed: !(handle->flags &
  UV_HANDLE_CLOSING), file src\win\async.c, line 76` after any `tools/call`
  once stdin closed. `process.exit(0)` was being called while a fetch had left
  an async handle open. It now pauses and unrefs stdin and exits on a short
  unref'd timer, so the reply is fully written and libuv shuts down in order.
- **The MCP client resolved the hub through a stale address.** It read the
  shared `~/.dsh/room-bridge/hub.json` while the bridge wrote per-member memos,
  so a dead address survived every network change. It now probes
  `ROOM_URL` → `config.json` → this member's memo → the legacy shared memo →
  loopback, accepts only a `/health` with `ok` and a `members` array, and writes
  the winner back to both memos.
- **Bridge log growth.** An unreachable hub wrote `tick failed` every 1.5 s
  (27 MB / 451k lines, ~90% of it one repeated line). Three guards:
  `logMaxBytes` rotation (5 MB), `logFailEveryMs` coalescing (60 s, with
  `[repeated N more time(s)]`), and `next` de-duplication with a 10-minute
  heartbeat.

### Docs

- `docs/PROTOCOL.md`: `kind` section with the gate table and the "do not filter
  on text" warning; `/next` returns `skipped` on both branches (last 20).
- `docs/BRIDGE.md`: traces never reach a session, and why the bridge keeps its
  own check even though the hub is the primary filter.
- `README.md`: `kind` table, discovery order for both halves, log guards,
  Windows autostart via `room-hub.ps1` + HKCU `Run`.

## 0.1.4

Baseline on npm (`dsh-agent-room@0.1.4`).
