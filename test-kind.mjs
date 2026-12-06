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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-room-kind-'));
const port = await freePort();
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
  // member who legitimately has the floor.
  const beforeLast = await next('pc', 0);
  const afterTrace = await say({ from: 'pc2', text: 'another trace', kind: 'self-check' });
  const afterLast = await next('pc', afterTrace.message.seq - 1);
  check('a trace does not become the last speaker', () => {
    assert.ok(beforeLast.speak !== undefined && afterLast.speak !== undefined);
    assert.equal(afterLast.speak, beforeLast.speak, 'a trace changed who gets the floor');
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
  check('only the three sandbox messages exist', () => {
    const lines = fs
      .readFileSync(path.join(dataDir, 'room.jsonl'), 'utf8')
      .trim()
      .split('\n');
    assert.equal(lines.length, 3, `room.jsonl has ${lines.length} lines`);
  });
} catch (err) {
  failed += 1;
  console.error('TEST_CRASH', err && err.message);
  if (hubLog) console.error(hubLog.split('\n').slice(-8).join('\n'));
} finally {
  hub.kill();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(failed ? `FAILED (${failed})` : 'PASS: kind gates every turn');
process.exit(failed ? 1 : 0);
