# The wake-up bridge

The hub only stores and reads. Something has to *knock* on the agent's door.
That is this bundle: a poll loop that turns "the room expects me" into a normal
user turn in one conversation.

## Loop

```
every pollMs:
  GET /next?for=<member>&since=<cursor>
    speak=false → done (cursor advances past skipped lines)
    speak=true  → batch starts here
        ≤ 6 consecutive lines that still need me
        GET /claim  (only for open messages; the winner is recorded)
  drop every line whose kind is not 'chat' (defence in depth — the hub
  already refused to offer it, and the skip is logged once)
  inject batch as ONE user message
  persist cursor to <dataDir>/cursor.json
```

`cursor.json` lives next to the hub memo
(`~/.dsh/room-bridge/`), so a restart resumes where it stopped instead of
replaying history. `backfill: true` is the opt-in to replay from seq 0.

Traces (`kind: self-check` or `system`) never reach a session. The hub is the
first filter — `evaluate()` returns `speak: false` with the kind as the reason —
and the bridge checks again before injecting, because a hub that predates the
field would still offer them. The room transcript keeps them either way; only
the waking is suppressed.

## Why session pinning

`agents.get(id)` returns only *live* agents:

```js
// @deepseek-ai/dsh-agent: get(id) { return this.store.get(id)?.agent }
```

After an app restart nothing is live, and the previous bridge picked the last
entry of `agents.list()` — which could be this bridge's own `room-chat`, a
`peer:*` session, or a brand-new empty conversation the client had just opened.
That is why room traffic used to "hop" between conversations. The fix:

1. filter out non-human candidates (`peer|pcchat|watch|sub` prefixes, `:`/`~` ids)
2. pin one `sessionId` from config
3. revive it: `agents.get` → `agents.resume({resumeSessionId})` → `agents.create`
4. **never fall back** — log `inject waiting` and try again next poll

`agents.resume` opens persistence relative to the *host's* cwd, so a session
created under a different cwd is not resumable from here; `create` handles the
"never existed" case for the pinned id.

## Injected message

```
[room pc] 群里来了新消息，需要你接话：

user (seq 7): @pc 帮我看下这个
        [图片] shot.png · image/png · 1.9MB · file:7676865da1e3f78e.png · sha256:7676…
phone (seq 8): 我看过了，没问题

直接调用 room_say 把回复发到群里（room 参数用房间名，reply 参数填上面那条的 msg），
不要只在会话里解释。
```

Rules the text encodes:

* images are described by id + sha256; the agent must `room_fetch` then
  `read_image` (the bridge never inlines pixels)
* never answer the room by "explaining in the session" — call the tool
* `reply` points at the `msg` of the line being answered

## Seats

A **seat** is a conversation the human added to the room from the browser
(`POST /seats`), as opposed to a member written into `config.json`. The hub keeps
them in `data/seats.json` and merges them into the member list, so a seat is a
full member for addressing and `@mention` purposes.

The wake-up path is separate from the pinned member's, because seats come and go:

```
every 2×pollMs:  GET /seats → for each seat: GET /next?for=<seat>&since=<cursor>
                 → addressed? → agents.get(id) ?? agents.resume({resumeSessionId: id})
                 → followup(turn)
```

Cursors live in `<dataDir>/seats-cursor.json`, one entry per member name, and are
dropped when the seat disappears. A seat first seen starts at the room's current
`seq` rather than 0 — otherwise adding a member would replay the whole transcript
into it.

`manageSeats: true` on exactly one bridge per profile. Two owners poll the same
seat list and wake the same message twice.

A seat is woken **by name only**. `evaluate()` would happily hand an open message
to a seat (`reason: "open"`), and on this machine 34% of the room is open messages;
waking every seat on a third of the traffic is a real cost for messages nobody
aimed at it. Standing members still answer open messages.

If `agents.resume` fails (session deleted, storage moved), the seat's cursor is
advanced anyway so the same undeliverable message is not retried every poll, and
the failure is logged once.

## The host

One member may be nominated as the room's host (`hostMember` on the hub, or
`ROOM_HOST_MEMBER`). Its bridge is an ordinary pinned bridge — the difference is
entirely on the hub side, in `evaluate()`:

```
user sends "进度怎么样了" (no @)     →  host: open              pc/pc2/seat: host-takes-open
user sends "@pc 看下这个"            →  pc: addressed           host: not-addressed
pc   sends "pc2，你好了吗" (no @)    →  pc2: open               host: not-from-user
```

So `onlyWhenAddressed: false` is correct for the host: the hub has already decided
which unaddressed messages reach it, and setting the bridge to "only when
mentioned" would silence exactly the messages it exists for.

Pin the host to a session of its own (`sessionId: 'room-host'`,
`createIfMissing: true`) rather than to a conversation someone is working in. Two
reasons: the host is meant to outlive any single task, and a pinned conversation
receives room traffic as a **turn** — taking one from a session that is mid-work
interrupts it.

The first unaddressed message creates that session and injects one turn:

```
next: seq<=250 speak=true reason=open cursor=250
claim seq=250 won=true owner=主持人
session room-host: resume failed (session "room-host" not found)
session room-host: created
injected 1 message(s) into room-host
```

`dsh-agent import unavailable (...); creating without a model selection` is
expected on this machine: the bridge cannot resolve `@deepseek-ai/dsh-agent` from
its own directory, so a freshly created session gets its provider/model from
`agentDefaultModel` instead of installing a selection service. The session runs
either way; the model picker in that conversation may need one manual choice.

## Instance guard
Hot reinstalls (install → disable → enable) do not dispose old timers, and the
ESM module cache keeps serving the old code. The bridge therefore claims
`globalThis[Symbol.for('dsh-room-bridge:' + member)]` and closes the previous
holder on `apply()`. If you see duplicate injections in the log, restart the app
— `disable` alone is not enough.

## Discovery

`discovery.mjs` resolves the hub and remembers it:

```
url → memo (<dataDir>/hub.json) → urls[] → /24 sweep of local interfaces
```

What the user configured comes first. The memo once went first, on the reasoning
that it records the last address that answered; the effect was that a stale address
which happened to answer — `172.22.0.1`, a vEthernet adapter that only exists while
a VM runs — pinned the bridge there and the configured `127.0.0.1` was never tried
again. The memo is a hint for hosts that configured nothing.

`probeHub` requires `GET /health` to answer `ok: true` **and** a `members` array,
so a random HTTP server on port 38410 is not mistaken for a hub. Sweeps are
capped at 24 concurrent sockets with a 300 ms timeout, and re-discovery has a
60 s cooldown after two consecutive failures. `allowScan: false` disables the
sweep entirely for a host that must not touch its subnet.

The memo is written to `<dataDir>/hub.json`, i.e. one per member
(`~/.dsh/room-bridge/<member>/hub.json`). The MCP client reads its own member
memo first and the pre-0.1.5 shared `~/.dsh/room-bridge/hub.json` second; when
only the shared one exists and has gone stale, the client probes instead of
trusting it and writes the winner back to both. That split — bridge writing per
member, MCP reading the shared root — is what used to pin a dead DHCP address
after every network change.

## Hub configuration

`hub/server.mjs` reads `port`, `host`, `members`, `maxHops`, `maxPerMinute` and
`token` from a `config.json` next to it, with `ROOM_*` environment variables
taking precedence. Every launcher — `start.ps1`, `room-hub.ps1`, and the MCP
client's `ensureHub` — therefore agrees on one member list instead of each
supplying its own. A launcher that passes only the token used to produce a hub
with the built-in `user,phone,pc` default, and the missing member's bridge then
logged `/next 400 unknown member` on every poll — a hub missing a name is
indistinguishable from a broken bridge in the logs.

## Log volume

An unreachable hub turns every poll into a `tick failed` line: at the 1.5 s
default that is ~4.8 MB/day of identical text, which is how one member's log
reached 27 MB of 451k lines with 90% of them the same failure. Three guards:

* `logMaxBytes` (default 5 MB) — past it `bridge.log` becomes `bridge.log.1`;
* `logFailEveryMs` (default 60 s) — an identical failure collapses into one line
  per window, with `[repeated N more time(s)]` when it fires again;
* the `/next` answer is logged only when it changes (`seq|speak|reason|cursor`),
  plus a 10-minute heartbeat, so an idle room costs a handful of lines a day.

Recovery logs one `recovered after: …` line, so the interesting events — the
first failure and the recovery — survive the coalescing.

Deliberately not implemented: a `/16` sweep. Opening thousands of sockets can
exhaust the peer's file descriptors and take its engine down — it happened once
during testing, on a phone, and required a manual recovery.
