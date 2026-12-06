// dsh-room / test-seats.mjs — the "add a member from the web UI" flow.
//
// Runs its own hub on a random port with its own data directory. It must never
// talk to the live hub: the last time a test posted into the real room, ten
// traces landed in the transcript and three members spent a day guessing what
// they were.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.join(HERE, 'hub', 'server.mjs');
const TOKEN = 'seats-test-token';

let pass = 0;
let fail = 0;
const check = (label, cond, detail) => {
  if (cond) { pass += 1; console.log(`  ok   ${label}`); }
  else { fail += 1; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-room-seats-'));
const dataDir = path.join(tmp, 'data');
const stateFile = path.join(tmp, 'workspace.json');

// A fake DSH home so the session picker has something deterministic to list:
// one live session with a title, one archived one that must not appear.
const sessionsRoot = path.join(tmp, 'sessions');
const proj = path.join(sessionsRoot, '--proj--');
const liveDir = path.join(proj, 'session-live-0001');
const deadDir = path.join(proj, 'session-dead-0002');
fs.mkdirSync(liveDir, { recursive: true });
fs.mkdirSync(deadDir, { recursive: true });

const zlib = await import('node:zlib');
const frame = (obj) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(obj)}\n`));

const writeSession = (dir, id, title) => {
  const recs = [
    { type: 'session', version: 4, id, createdAt: Date.now() - 60_000, cwd: 'C:\\work\\demo', agentPreset: 'standard' },
    { type: 'user/message', seq: 1, data: { text: 'hi' } },
    { type: 'assistant/message', seq: 2, data: { text: 'hello' } },
    { type: 'session/title', seq: 3, data: { title } },
  ];
  fs.writeFileSync(path.join(dir, 'session.jsonl.zstd'), Buffer.concat(recs.map(frame)));
};
writeSession(liveDir, 'session-live-0001', '前端重构');
writeSession(deadDir, 'session-dead-0002', '已经归档的会话');

fs.writeFileSync(stateFile, JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  global: { archivedSessionIds: ['session-dead-0002'] },
}), 'utf8');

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

const call = async (p, init = {}) => {
  const r = await fetch(`${base}${p}${p.includes('?') ? '&' : '?'}token=${TOKEN}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers || {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  let payload = null;
  try { payload = await r.json(); } catch { /* empty body */ }
  return { status: r.status, body: payload };
};

const ready = (async () => {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
})();

try {
  check('hub came up', await ready);

  // ---- the picker source -------------------------------------------------
  const list = await call('/sessions');
  check('/sessions answers 200', list.status === 200, `got ${list.status}`);
  const ids = (list.body?.sessions || []).map((s) => s.id);
  check('lists the live session', ids.includes('session-live-0001'), ids.join(','));
  check('leaves out the archived one', !ids.includes('session-dead-0002'), ids.join(','));
  const live = (list.body?.sessions || []).find((s) => s.id === 'session-live-0001');
  check('reads the title out of a multi-frame file', live?.title === '前端重构', live?.title);
  check('reads the cwd off the header record', live?.cwd === 'C:\\work\\demo', live?.cwd);

  // ---- adding a seat -----------------------------------------------------
  const add = await call('/seats', { method: 'POST', body: { id: 'session-live-0001' } });
  check('POST /seats answers 201', add.status === 201, `got ${add.status} ${JSON.stringify(add.body)}`);
  check('names the seat after the session title', add.body?.seat?.member === '前端重构', add.body?.seat?.member);
  check('the member table now includes it', (add.body?.members || []).includes('前端重构'), (add.body?.members || []).join(','));

  // It has to be usable immediately — no restart.
  const said = await call('/say', { method: 'POST', body: { from: '前端重构', text: '我进房间了' } });
  check('the new seat can speak right away', said.status === 201, `got ${said.status} ${JSON.stringify(said.body)}`);

  // And @-mentioning it has to route to it, or the seat is unreachable in practice.
  const mention = await call('/say', { method: 'POST', body: { from: 'user', text: '@前端重构 进度怎么样' } });
  check('@-mention resolves to the new seat', JSON.stringify(mention.body?.message?.to || []) === '["前端重构"]', JSON.stringify(mention.body?.message?.to));

  // ---- duplicates --------------------------------------------------------
  const dupId = await call('/seats', { method: 'POST', body: { id: 'session-live-0001' } });
  check('adding the same session twice is a no-op', dupId.body?.unchanged === true, JSON.stringify(dupId.body));

  const dupName = await call('/seats', { method: 'POST', body: { id: 'session-live-0001', member: 'phone' } });
  check('a name already taken is refused', dupName.status === 409, `got ${dupName.status}`);

  const reserved = await call('/seats', { method: 'POST', body: { id: 'session-live-0001', member: 'user' } });
  check('"user" is reserved', reserved.status === 409, `got ${reserved.status}`);

  const noId = await call('/seats', { method: 'POST', body: { member: '随便' } });
  check('a seat without a session id is refused', noId.status === 400, `got ${noId.status}`);

  // ---- persistence -------------------------------------------------------
  // seats.json lives under DATA_DIR, so a test that points ROOM_DATA elsewhere
  // cannot touch the real one. That is the whole reason it is not next to
  // server.mjs.
  const seatsFile = path.join(dataDir, 'seats.json');
  check('seats.json exists after adding', fs.existsSync(seatsFile), seatsFile);
  if (fs.existsSync(seatsFile)) {
    const parsed = JSON.parse(fs.readFileSync(seatsFile, 'utf8'));
    check('seats.json holds the seat', parsed.some((s) => s.id === 'session-live-0001'), JSON.stringify(parsed));
  }

  // ---- removal -----------------------------------------------------------
  const del = await call(`/seats/${encodeURIComponent('前端重构')}`, { method: 'DELETE' });
  check('DELETE /seats removes it', del.status === 200, `got ${del.status}`);
  check('the member table drops it', !(del.body?.members || []).includes('前端重构'), (del.body?.members || []).join(','));
  const after = await call('/say', { method: 'POST', body: { from: '前端重构', text: '还在吗' } });
  check('a removed seat can no longer speak', after.status === 400, `got ${after.status}`);

  const delStatic = await call('/seats/phone', { method: 'DELETE' });
  check('a configured member is not a seat', delStatic.status === 400, `got ${delStatic.status}`);
} catch (error) {
  fail += 1;
  console.log(`  FAIL unexpected: ${error.message}`);
} finally {
  hub.kill();
  await new Promise((r) => setTimeout(r, 120));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* windows lock */ }
}

console.log('');
if (fail) {
  console.log(`FAIL: ${fail} check(s) failed, ${pass} passed`);
  process.exitCode = 1;
} else {
  console.log(`PASS: seats can be added and removed from the web UI (${pass} checks)`);
}
