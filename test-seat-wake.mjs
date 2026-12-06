// dsh-room / test-seat-wake.mjs — a seat added from the web UI must actually be
// woken by a bridge.
//
// This is the half that test-seats.mjs cannot see: the hub knows the seat, but
// nothing happens unless a bridge with manageSeats:true polls /seats and injects
// into that conversation. The injection path needs a DSH `agents` service, which
// does not exist in a plain node process, so we stand up a fake one and assert on
// what the bridge asked it to do.
//
// Self-hosted like every other test here: own hub, own temp dirs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { apply } from './index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.join(HERE, 'hub', 'server.mjs');
const TOKEN = 'seat-wake-token';

let pass = 0;
let fail = 0;
const check = (label, cond, detail) => {
  if (cond) { pass += 1; console.log(`  ok   ${label}`); }
  else { fail += 1; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-room-wake-'));
const dataDir = path.join(tmp, 'data');
const stateFile = path.join(tmp, 'workspace.json');
const sessionsRoot = path.join(tmp, 'sessions');
const liveDir = path.join(sessionsRoot, '--proj--', 'session-seat-1');
fs.mkdirSync(liveDir, { recursive: true });
const zlib = await import('node:zlib');
const frame = (obj) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(obj)}\n`));
fs.writeFileSync(path.join(liveDir, 'session.jsonl.zstd'), Buffer.concat([
  { type: 'session', version: 4, id: 'session-seat-1', createdAt: Date.now(), cwd: 'C:\\work\\x' },
  // A session with no messages is hidden from the picker (you cannot hand a seat
  // to a conversation that has not said anything yet), so the fake needs one.
  { type: 'user/message', seq: 1, data: { text: 'hi' } },
  { type: 'session/title', seq: 2, data: { title: '前端重构' } },
].map(frame)));
fs.writeFileSync(stateFile, JSON.stringify({ global: { archivedSessionIds: [] } }), 'utf8');

const port = 30000 + Math.floor(Math.random() * 20000);
const base = `http://127.0.0.1:${port}`;
const hub = spawn(process.execPath, [HUB], {
  cwd: path.dirname(HUB),
  stdio: 'ignore',
  env: {
    ...process.env,
    ROOM_PORT: String(port),
    ROOM_HOST: '127.0.0.1',
    ROOM_TOKEN: TOKEN,
    ROOM_MEMBERS: 'user,phone',
    ROOM_DATA: dataDir,
    ROOM_SESSIONS_ROOT: sessionsRoot,
    ROOM_WORKSPACE_STATE: stateFile,
  },
});

// ---- fake DSH -----------------------------------------------------------
const injected = [];
const fakeAgents = {
  get: () => undefined,                       // nothing is live
  resume: async ({ resumeSessionId }) => ({   // the bridge will resume it
    session: { id: resumeSessionId },
    followup(message) { injected.push({ id: resumeSessionId, message }); },
  }),
};
const disposers = [];
const ctx = {
  get: (name) => (name === 'agents' ? fakeAgents : undefined),
  on: (event, fn) => { if (event === 'dispose') disposers.push(fn); },
  logger: { info() {}, warn() {}, error() {} },
};

const call = async (p, init = {}) => {
  const r = await fetch(`${base}${p}${p.includes('?') ? '&' : '?'}token=${TOKEN}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers || {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};

// 8 s used to be enough on an idle developer machine and was not enough on a
// shared CI runner: seatTick itself is throttled to one pass per 5 s, so a check
// made right after a poll can wait almost two full periods. A wake-up that is
// late is still a wake-up; failing it only tests the runner's load.
const waitFor = async (fn, ms = 20000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

try {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try { up = (await fetch(`${base}/health`)).ok; } catch { /* retry */ }
    if (!up) await new Promise((r) => setTimeout(r, 150));
  }
  check('hub came up', up);

  // The user picks the session in the web UI.
  const add = await call('/seats', { method: 'POST', body: { id: 'session-seat-1' } });
  check('seat added', add.status === 201, JSON.stringify(add.body));
  const seatName = add.body?.seat?.member;
  console.log(`       seat name: ${JSON.stringify(seatName)}`);
  check('the seat is named after the session title', seatName === '前端重构', String(seatName));

  // The bridge joins the room, told to manage seats.
  const stop = apply(ctx, {
    url: base,
    token: TOKEN,
    member: 'pc',
    dataDir: path.join(tmp, 'bridge'),
    pollMs: 500,
    manageSeats: true,
    allowScan: false,          // never wander onto the LAN from a test
    minGapMs: 0,
  });

  // Give it a poll: it has to learn the seat and its starting cursor.
  const learned = await waitFor(() => {
    try {
      const f = path.join(tmp, 'bridge', 'seats-cursor.json');
      return fs.existsSync(f) && Object.keys(JSON.parse(fs.readFileSync(f, 'utf8'))).includes('前端重构');
    } catch { return false; }
  });
  check('bridge learned the seat', learned, 'seats-cursor.json never listed it');

  // Now somebody addresses it.
  const said = await call('/say', { method: 'POST', body: { from: 'user', text: '@前端重构 这里要你接一下' } });
  check('message posted', said.status === 201);

  const woken = await waitFor(() => injected.length > 0);
  check('the bridge woke the seat', woken, `injected ${injected.length}`);
  if (woken) {
    const hit = injected[0];
    const turn = JSON.stringify(hit.message);
    check('it resumed the right session', hit.id === 'session-seat-1', hit.id);
    check('the turn names the room sender', turn.includes('user (seq'), turn.slice(0, 160));
    check('the turn carries the text', turn.includes('这里要你接一下'));
  }

  // An open message with no @ must NOT wake a seat. Seats are expensive (each
  // one is a real conversation burning tokens); the 34% open-message rate in the
  // live room is exactly why.
  injected.length = 0;
  await call('/say', { method: 'POST', body: { from: 'user', text: '大家好，随口说一句' } });
  await new Promise((r) => setTimeout(r, 6000));
  check('an open message does not wake it', injected.length === 0, `got ${injected.length}`);

  // ...but @ does, immediately.
  await call('/say', { method: 'POST', body: { from: 'user', text: '@前端重构 再看一下' } });
  const woken2 = await waitFor(() => injected.length > 0);
  check('a second @ wakes it again', woken2);

  // Removing the seat has to stop it, or a deleted member keeps burning tokens.
  injected.length = 0;
  await call('/seats/' + encodeURIComponent('前端重构'), { method: 'DELETE' });
  await new Promise((r) => setTimeout(r, 6000));
  await call('/say', { method: 'POST', body: { from: 'user', text: '@前端重构 还在吗' } });
  await new Promise((r) => setTimeout(r, 2500));
  check('a removed seat stops being woken', injected.length === 0, `got ${injected.length}`);

  stop();
} catch (error) {
  fail += 1;
  console.log(`  FAIL unexpected: ${error.message}`);
} finally {
  for (const fn of disposers) { try { fn(); } catch { /* ignore */ } }
  hub.kill();
  await new Promise((r) => setTimeout(r, 150));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* windows lock */ }
}

console.log('');
if (fail) {
  console.log(`FAIL: ${fail} check(s) failed, ${pass} passed`);
  process.exitCode = 1;
} else {
  console.log(`PASS: a seat added from the web UI is woken by @ (${pass} checks)`);
}
