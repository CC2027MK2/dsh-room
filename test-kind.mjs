// test-kind.mjs — verify that `kind` decides whether a message is a turn.
//
// What it proves: a trace (kind=self-check or system) is stored and readable,
// but /next never offers it as something to answer — for anyone — while a chat
// message still does. Traces also must not take the speaking floor, and an
// unknown kind is rejected at write time rather than stored unclassifiable.
//
// Self-hosting on purpose: it starts its own hub on a random port with a temp
// data dir. A test that posts into the real room is how ten "self-check"
// messages ended up in the transcript on 2026-12-06 and cost three members a
// day of guessing. Never accept a base URL from the environment here.
//
// WHERE TEST TRAFFIC GOES: into the child hub's temp data dir, which is deleted
// on exit. Nothing is sent to 38410 or to any hub this file did not start.
//
// Isolation knobs (all optional):
//   ROOM_TEST_PORT   port for the throwaway hub. Default 0 = pick a free one.
//                    Port 38410 (the usual live hub) is refused outright.
//   ROOM_TEST_DATA   parent dir for the throwaway hub's data. Each run creates a
//                    fresh subdir inside it and leaves that subdir behind for
//                    inspection, so the "three messages" assertion stays exact.
//
// Usage: node test-kind.mjs      (exit 0 = all assertions passed)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const HERE = import.meta.dirname;
const TOKEN = 'test-kind-token';
const MEMBERS = 'user,pc,pc2,phone';

// The live hub's default port. Binding it would put test messages in front of
// real readers, so it is refused rather than merely avoided.
const LIVE_PORT = 38410;
const wantPort = Number(process.env.ROOM_TEST_PORT || 0);
if (wantPort === LIVE_PORT) {
  console.error(`refusing ROOM_TEST_PORT=${LIVE_PORT}: that is the live hub's port`);
  process.exit(1);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(url, tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`hub did not answer at ${url}`);
}

// A reused parent dir would carry old messages into the "exactly three lines"
// check, so every run gets its own child dir regardless of what it is handed.
const dataDir = process.env.ROOM_TEST_DATA
  ? fs.mkdtempSync(path.join(process.env.ROOM_TEST_DATA, 'run-'))
  : fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-room-kind-'));
const port = wantPort || (await freePort());
const base = `http://127.0.0.1:${port}`;
const hub = spawn(process.execPath, [path.join(HERE, 'hub', 'server.mjs')], {
  env: {
    ...process.env,
    ROOM_PORT: String(port),
    ROOM_HOST: '127.0.0.1',
    ROOM_TOKEN: TOKEN,
    ROOM_DATA: dataDir,
    ROOM_MEMBERS: MEMBERS,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let hubLog = '';
hub.stdout.on('data', (d) => { hubLog += d.toString(); });
hub.stderr.on('data', (d) => { hubLog += d.toString(); });

const api = async (p, opts = {}) => {
  const r = await fetch(`${base}${p}`, {
    ...opts,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${p} -> ${r.status} ${body.error || ''}`);
  return body;
};
const say = (m) => api('/say', { method: 'POST', body: JSON.stringify(m) });
const next = (who, since) => api(`/next?for=${who}&since=${since}`);

let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  FAIL ${name}: ${e.message}`);
  }
};

try {
  await waitFor(`${base}/health`);

  console.log('--- setup ---');
  // Count what is already on disk before writing, so the leak assertion below
  // stays true when a caller points ROOM_TEST_DATA at a reused directory.
  const roomFile = path.join(dataDir, 'room.jsonl');
  const linesBefore = fs.existsSync(roomFile)
    ? fs.readFileSync(roomFile, 'utf8').trim().split('\n').filter(Boolean).length
    : 0;
  // A trace first, then a chat. Ordering matters: if the trace were offered as
  // a turn, /next would return it before ever reaching the chat message.
  const trace = await say({ from: 'pc2', text: 'boot trace, must not wake anyone', kind: 'self-check' });
  const chat = await say({ from: 'pc', text: 'real question for pc2', kind: 'chat' });
  console.log(`  trace seq=${trace.message.seq} kind=${trace.message.kind}`);
  console.log(`  chat  seq=${chat.message.seq} kind=${chat.message.kind}`);

  console.log('--- assertions ---');
  check('trace is stored with kind=self-check', () => {
    assert.equal(trace.message.kind, 'self-check');
  });
  check('chat defaults to kind=chat', () => {
    assert.equal(chat.message.kind, 'chat');
  });

  const since = await api(`/since?cursor=${trace.message.seq - 1}`);
  check('trace appears in /since (stored, not dropped)', () => {
    assert.ok(
      since.messages.some((m) => m.msg === trace.message.msg),
      'trace missing from /since',
    );
  });
  check('trace envelope carries kind=self-check', () => {
    assert.ok(
      String(trace.envelope).includes('kind=self-check'),
      `envelope was: ${trace.envelope}`,
    );
  });

  // /next must skip the trace and hand out the chat message instead.
  const triage = await next('pc2', trace.message.seq - 1);
  check('pc2 is offered the chat turn, not the trace', () => {
    assert.equal(triage.speak, true, `speak was ${triage.speak}`);
    assert.equal(triage.message.msg, chat.message.msg, 'skipped to the wrong message');
  });
  check('the trace shows up as skipped, with its kind as the reason', () => {
    const sk = (triage.skipped || []).find((s) => s.seq === trace.message.seq);
    assert.ok(sk, 'trace not listed as skipped');
    assert.equal(sk.reason, 'self-check', `reason was ${sk.reason}`);
  });

  // A trace must not steal "who spoke last" either; otherwise it can silence a
  // member who legitimately has the floor. Both reads use the same window
  // (since=0): comparing a whole-room read against a last-message-only read
  // compares two different questions and passes or fails on history alone.
  const beforeLast = await next('pc', 0);
  const afterTrace = await say({ from: 'pc2', text: 'another trace', kind: 'self-check' });
  const afterLast = await next('pc', 0);
  check('a trace does not become the last speaker', () => {
    assert.ok(beforeLast.speak !== undefined && afterLast.speak !== undefined);
    assert.equal(
      afterLast.speak,
      beforeLast.speak,
      `a trace changed who gets the floor (trace seq=${afterTrace.message.seq})`,
    );
  });

  console.log('--- unknown kind is rejected ---');
  let rejected = null;
  try {
    await say({ from: 'pc', text: 'typo', kind: 'selfcheck' });
  } catch (e) {
    rejected = e.message;
  }
  check('kind=selfcheck (typo) is a 400, not silently stored', () => {
    assert.ok(rejected, 'typo kind was accepted');
    assert.ok(rejected.includes('400'), `error was: ${rejected}`);
  });

  console.log('--- nothing leaked outside the sandbox ---');
  check('this run wrote exactly three messages, all to its own data dir', () => {
    const lines = fs
      .readFileSync(roomFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.equal(
      lines.length - linesBefore,
      3,
      `room.jsonl grew by ${lines.length - linesBefore} lines, expected 3`,
    );
  });
} catch (err) {
  failed += 1;
  console.error('TEST_CRASH', err && err.message);
  if (hubLog) console.error(hubLog.split('\n').slice(-8).join('\n'));
} finally {
  hub.kill();
  if (!process.env.ROOM_TEST_DATA) fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(failed ? `FAILED (${failed})` : `PASS: kind gates every turn (data: ${dataDir})`);

// Exit by setting the code and letting the loop drain. An explicit process.exit()
// here crashes libuv on Windows: `Assertion failed: !(handle->flags &
// UV_HANDLE_CLOSING), file src\win\async.c, line 76` — fetch's keep-alive
// sockets are still closing when the process is torn down. smoke.mjs exits the
// same way and stays clean.
process.exitCode = failed ? 1 : 0;
