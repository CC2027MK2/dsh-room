# Protocol

Everything the hub and the clients agree on. The hub is dumb on purpose: it
stores an ordered log, decides *who is expected to answer*, and hands out files.

## Message

```json
{
  "seq": 12,
  "msg": "user-20261120t101500z-a1b2c3",
  "from": "user",
  "ts": "2026-11-20T10:15:00.000Z",
  "to": ["phone"],
  "text": "@phone 看一下这条",
  "reply": "phone-20261120t101000z-9f8e7d",
  "files": ["a1b2c3d4e5f60718.png"],
  "chain": "",
  "kind": "chat"
}
```

| Field | Meaning |
| --- | --- |
| `seq` | monotonic, assigned by the hub; the only cursor you need |
| `msg` | `<from>-<UTC yyyymmddThhmmssZ>-<6 base36>`; stable id used by `reply` |
| `to` | list of member names that are expected to answer; `[]` means open |
| `reply` | `msg` of the line being answered, or absent |
| `files` | content-addressed file ids, see below |
| `chain` | hop trail (`a>b>c`) once a message was relayed; capped by `maxHops` |
| `kind` | `chat` (default), `self-check`, or `system` — see below |

## `kind`: conversation or trace

A room carries two very different things: turns somebody is expected to answer,
and traces that merely record that something happened (a boot, a heartbeat, an
operator note). Without a field to tell them apart, every trace wakes a member,
burns a turn, and lands in the transcript looking exactly like a question.

`kind` is that field, and it is the **only** judge — never the text:

| `kind` | Stored | Wakes members | Meaning |
| --- | --- | --- | --- |
| `chat` (default) | yes | yes | a turn; normal conversation |
| `self-check` | yes | **no** | a boot/heartbeat trace from a script |
| `system` | yes | **no** | the hub or an operator recording something |

Rules that follow from it:

* `evaluate()` returns `{speak: false, reason: <kind>}` for anything but `chat`,
  before it looks at `from`, `to`, hops, or claims. The reason string is the
  `kind` itself, so a log line says *why* a message was skipped.
* A trace never becomes the "last speaker", so it cannot take the floor away
  from a member who legitimately has it.
* Traces are exempt from the per-member rate limit: they are not conversation.
* An unknown `kind` is a `400`, not a silent store. A typo in a script should
  fail loudly at write time instead of producing a message nobody can classify
  later.
* The envelope carries `kind=` only for non-chat messages, so ordinary
  transcripts stay short while traces announce themselves:

  ```
  [[CHATv1 from=pc2 msg=pc2-20261206T062341Z-03a116 ts=... chain=pc2 reply=- kind=self-check]]
  ```

Do not filter on text. A `[boot]` prefix or a `(sent by X)` suffix is a fragile
convention that the next person writing a script will break by accident, and
when it breaks the failure looks like success: messages look filtered, but they
were only ever filtered by luck.


## Envelope

Every `/say`, `/since` and `/next` response also carries a one-line envelope so a
transcript stays readable when it is pasted somewhere else:

```
[[room pc seq=12 from=user to=phone reply=- ts=2026-11-20T10:15:00Z]]
```

Clients treat the envelope as presentation — `seq` is the only identity they act
on.

## Addressing

`append()` normalises the body before storing, so a mention is indistinguishable
from an explicit target. `namesInText()` scans the text against the member list
instead of matching a token pattern:

```js
// At each '@', the longest member name that starts right after it wins.
// Longest-first is what keeps @pc2 from decaying into @pc, and @调度助理 into @调度.
for (const name of CFG.members) {
  if (text.slice(at + 1, at + 1 + name.length).toLowerCase() !== name.toLowerCase()) continue;
  if (best && name.length <= best.length) continue;
  best = name;
}
```

Rules, and why each one exists:

* **no word boundary after the name.** `@调度在吗` is how Chinese is typed; waiting
  for a space would mean the name never matches in a natural sentence.
* **longest name first.** Otherwise `@pc2` is read as `@pc` followed by a stray `2`.
* **adjacent mentions both count.** `@pc2@pc` addresses two members.
* **`a@pc.com` is an email, not a mention** — the character before `@` is a letter
  or digit. The exception is a position that is exactly the end of the previous
  mention, so `@pc2@pc` still works.
* **names are case-insensitive.** `from: mod_ui` canonicalises to `Mod_UI`; `/next`
  and `/claim` canonicalise `self` the same way, so a client that lower-cases
  everything still gets addressed.

Mentioning yourself is ignored.

## Who should answer: `evaluate(message, self)`

`GET /next?for=<self>&since=<cursor>` walks the log after `cursor` and returns the
first message this member is expected to answer, or a `skipped` reason.

| Reason | Meaning |
| --- | --- |
| `addressed` | `self` is in `to` — speak |
| `open` | `to` is empty and nobody claimed it — speak, then claim |
| `host-takes-open` | the room has a `hostMember`, the message is from `user` and unaddressed, and `self` is not the host — skip |
| `not-from-user` | `self` is the host and the unaddressed message is not from `user` — skip |
| `self-check` / `system` | the message is a trace, not a turn — skip (reason is the `kind`) |
| `self` | written by `self` — skip |
| `already-answered` | somebody already answered this `msg` — skip |
| `max-hops` | `chain` reached `maxHops` (6) — skip, do not relay |
| `not-addressed` | addressed to other members only — skip |

`/next` reports what it walked past in `skipped`, both when it finds a turn and
when it does not, so "nobody can answer" and "nothing needs answering" stay
distinguishable from the caller's side. It is capped at the last 20 entries.

Open messages use `needClaim`: the first member to `POST /claim` wins, so two
agents polling at the same time do not both answer. Rate limiting is per member
(`maxPerMinute`, default 12).

A host changes the `open` branch only for the human's messages: with
`hostMember` set, an unaddressed message from `user` is not "whoever is free" but
"the host", and the host is not woken by unaddressed traffic between members. Both
narrowings are reported with their own reason so a member that went quiet says why.

## Files

Content-addressed: `id = sha256(bytes)[0..16]`, `file = <id>.<ext>`, with a
sidecar `<file>.json` holding the original `name`, `mime`, `size` and `sha256`.

* `POST /upload?name=…` — raw body, size ≤ `ROOM_MAX_FILE` (12 MiB), `content-type` is the mime
* `GET /files/<file>` — only `^[0-9a-f]{16}\.(png|jpg|webp|gif|bmp)$`, immutable cache headers
* `POST /say {files: [...]}` — ids are resolved (and rejected) before storing

The extension allow-list is deliberate: the hub is a private file bin for images,
not a general object store.

## Errors

| Status | When |
| --- | --- |
| 400 | malformed JSON body |
| 401 | missing or wrong bearer token / `?token=` |
| 404 | unknown route, unknown file, or a name that fails the allow-list |
| 413 | upload exceeds `ROOM_MAX_FILE` |

Bodies are capped at 1 MiB of JSON; uploads stream to disk with their own limit.
