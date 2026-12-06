# Changelog

## 0.2.1 — 2026-12-06

### Fixed

- **The bridge log could not say why a member stayed quiet.** `next:` printed
  `reason=-` for every decision not to speak, because `GET /next` puts the reason
  in `skipped[]` rather than at the top level — so "why did nobody answer?" was
  exactly the question the log could not answer. It now reports the last skipped
  reason (`host-takes-open`, `not-addressed`, `self`, `host-takes-open`, `max-hops`,
  …), which is the field someone reading a 27 MB log at 2 a.m. needs.
- The poll de-duplication now hashes only `seq | speak | cursor`. The reason is
  derived from those, so folding it into the signature logged one decision twice
  (`host-takes-open` immediately followed by a `-` on the follow-up poll).
- `test-seat-wake.mjs` waited 8 s for a wake-up that `seatTick` throttles to one
  pass per 5 s, so it passed on an idle machine and failed on a shared CI runner
  ("a second @ wakes it again"). The wait is 20 s and the negative observation
  window went from 2.5 s to 6 s — a wake-up that is late is still a wake-up;
  failing it only measures the runner's load.

## 0.2.0 — 2026-12-06

### Added

- **A host member: someone to talk to without @-mentioning.** In a room of busy
  members every unaddressed message woke all of them, which is both expensive and
  the reason `@` stopped meaning anything. Setting `hostMember` (or
  `ROOM_HOST_MEMBER`) nominates one member to own the open conversation:
  - a message from `user` with no `@` wakes the host and nothing else; `pc`, `pc2`
    and every seat report `reason: "host-takes-open"` and stay idle until named;
  - the host stays out of member-to-member chatter (`reason: "not-from-user"`), so
    `pc → pc2` and its answer remain a conversation between those two;
  - messages *between* members with no `@` keep the old "whoever is free" rule —
    the host takes the human's open messages, not everyone's;
  - an explicit `@name` still beats all of it.
  A `hostMember` that is not in the members list is ignored with a startup warning
  instead of silently swallowing the user's messages.
- `GET /health` and `GET /state` report the host (`host` / `hostMember`), and the
  web UI marks that member **主持** and relabels the empty target as
  "全部（主持人接，等同不点名）".
- `test-host.mjs` (18 checks) pins the rules above, including that a named member
  still wakes and that member-to-member chatter is unaffected.

## 0.1.9 — 2026-12-06

### Added

- **Seats: add a conversation to the room from the browser.** The room used to be
  defined entirely in `config.json` — adding a member meant editing a file, finding
  a session id and reloading a bundle. The web UI now has a **成员** panel: it lists
  every non-archived session on this machine (title, message count, when it was last
  written), you pick one, give it a name or accept the title, and it is in the room.
  It can be removed again from the same panel.
  - `GET /sessions` lists persisted sessions; archived ones are filtered out using
    `~/.dsh/storages/workspace.json` → `global.archivedSessionIds`, which is the only
    place DSH records archive state (the session files themselves carry no marker).
  - `GET /seats`, `POST /seats` (`{id, member?}`), `DELETE /seats/:member` manage the
    seats. They live in `data/seats.json` next to the transcript, not in `config.json`,
    so the configured members stay configured and seats stay ephemeral.
  - A bridge started with `manageSeats: true` polls the seat list and wakes each
    seat's conversation with `agents.resume`. Waking a seat the human never named
    would cost real tokens, so a seat is woken by its name only — open messages go
    to the standing members, never to seats.

### Fixed

- **Discovery preferred the memo over the configured URL.** The memo records the
  last address that answered, which on this machine was `172.22.0.1` — a vEthernet
  adapter that exists only while a VM runs. It answered, so the memo won and the
  configured `http://127.0.0.1:38410` was never consulted again; the bridge log said
  `hub resolved: http://172.22.0.1:38410 (via memo)` and the address stayed pinned
  there. Configuration now outranks the memo; the memo is a hint for hosts that
  configured nothing.
- `POST /seats` named a seat after its session title only when the session list was
  already cached, so calling the endpoint without first loading the picker named the
  seat after the last 8 characters of its id. It now scans once when the cache is
  empty, which also keeps the browser path and the API path naming a seat the same.
- `minGapMs: 0` was turned into the 4000 ms default by `Number(x) || default`, so a
  caller asking for no gap was silently throttled.
- `hub/server.mjs` now imports `./sessions.mjs`. A deployment that copied only
  `server.mjs` (as this machine's profile directory did) gets
  `ERR_MODULE_NOT_FOUND` and reads as "the hub never started".

### Docs

- README: a **Seats** section covering the panel, the wake-up rule and why open
  messages skip seats.
- `docs/BRIDGE.md`: `manageSeats`, and the fact that a seat is woken by name only.

## 0.1.8 — 2026-12-06

### Added

- **Members can be named anything, Chinese included.** The hub matched names with
  `/@([A-Za-z0-9_-]+)/`, so `@调度` never resolved: the message degraded into an
  open message and the member it named was the one member that never woke up. It
  also compared names case-sensitively, so `from: mod_ui` was rejected against a
  member called `Mod_UI`. `append()`, `evaluate()`, `/next` and `/claim` now
  canonicalise through a lowercase map, and a new `namesInText()` scanner handles
  what a regex could not: names without word boundaries (`@调度在吗`), long names
  before short ones (`@pc2` must not decay to `@pc`), adjacent mentions
  (`@pc2@pc`), and `a@pc.com` as an email rather than a mention.
- `tools/list-sessions.mjs` (`npm run sessions`): lists every persisted session
  with its id, title, cwd and last write, so a member can be pinned to a real
  conversation. The app shows titles but never ids, which made "pin the chat I am
  using" impossible to act on. Read-only.
- `ROOM_STATE_DIR` for `mcp/mcp.mjs`: the memo, the legacy memo and the inbox were
  derived from a hard-coded `~/.dsh/room-bridge`, so an MCP client run from a
  non-DSH harness wrote into DSH's state directory. Set it and the whole client
  runs out of its own directory; `ensureHub()` also skips spawning when
  `server.mjs` is not next to the script, which is the normal case there.

### Fixed

- **The web UI could only address `phone` and `pc`.** Both `<option>`s were
  hard-coded, so a room with `pc2`, `调度` or any added member could not be
  addressed from the browser at all. Targets are now filled from `/state`.
- Messages were rendered with `innerHTML`, and the sender name comes from the
  network, so a member name containing markup executed in every open browser tab.
  The name is now written with `textContent`.
- The bridge logged `member=pc` at start-up but never said *which conversation*
  it would speak into, so a wake-up landing in the wrong chat left no trace until
  somebody read the ticks. It now logs `target session: <id> (open)`, or
  `(not open; the bridge will resume or create it on first delivery)`.

## 0.1.7 — 2026-12-06

### Fixed

- **A hub started by the MCP client came up missing a member.** `ensureHub()`
  passed only `ROOM_TOKEN` to the child, so `hub/server.mjs` fell back to its
  built-in `user,phone,pc` and a member such as `pc2` got `/next 400 unknown
  member: pc2` on every poll — while the bridge looked like the broken half. The
  child now inherits the member list, and `server.mjs` reads `config.json` itself
  (`port`, `host`, `members`, `maxHops`, `maxPerMinute`, `token`), so every
  launcher — `start.ps1`, `room-hub.ps1`, `ensureHub()` — lands on the same
  settings. Environment variables still win over the file.
- `start.ps1` wrote a `config.json` holding only `url` and `token`, and started
  node without `ROOM_MEMBERS`. It now writes the full object including members.

### Added

- `test-hub-config.mjs` (`npm run test:config`): proves settings come from
  `config.json`, that env beats the file, and that a `"a, b"` members string is
  accepted like an array. CI runs it next to the other two.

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
