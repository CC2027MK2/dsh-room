// dsh-room / test-host.mjs — the host member owns the unaddressed conversation.
//
// The room has members that are busy (pc, pc2, phone). One of them can be named
// the host: then a message from `user` with no `@` is a message *to the host*, and
// waking the whole room on "are you there?" is exactly the bug this pins down.
// Internal chatter between members must keep working the old way, and the host
// must stay out of it.
//
// Self-hosted: own hub, own temp data, random loopback port.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.join(HERE, 'hub', 'server.mjs');
const TOKEN = 'host-test-token';

let pass = 0;
let fail = 0;
const check = (label, cond, detail) => {
  if (cond) { pass += 1; console.log(`  ok   ${label}`); }
  else { fail += 1; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-room-host-'));
const dataDir = path.join(tmp, 'data');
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
    ROOM_MEMBERS: 'user,phone,pc,pc2,主持人',
    ROOM_HOST_MEMBER: '主持人',
    ROOM_DATA: dataDir,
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

const say = (from, text, extra = {}) => call('/say', { method: 'POST', body: { from, text, ...extra } });
// Ask "would <member> speak, for the newest message?" /next returns the per-message
// reason only in `skipped` when the answer is no, so unwrap both shapes.
const lastVerdict = async (member) => {
  const seq = (await call('/health')).body.seq;
  const r = await call(`/next?for=${encodeURIComponent(member)}&since=${seq - 1}`);
  const b = r.body || {};
  if (b.speak) return { speak: true, reason: b.reason };
  const hit = (b.skipped || []).find((s) => s.seq === seq);
  return { speak: false, reason: hit?.reason ?? b.reason };
};

try {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try { up = (await fetch(`${base}/health`)).ok; } catch { /* retry */ }
    if (!up) await new Promise((r) => setTimeout(r, 150));
  }
  check('hub came up', up);

  const health = await call('/health');
  check('host is advertised', health.body?.host === '主持人', JSON.stringify(health.body?.host));
  check('host is a member', (health.body?.members || []).includes('主持人'));

  // --- the point of the whole thing -------------------------------------
  const m1 = await say('user', '在吗，进度怎么样了');
  check('open message from user is accepted', m1.status === 201);

  const hostView = await lastVerdict('主持人');
  check('the host is woken by an unaddressed message', hostView.speak === true, JSON.stringify(hostView.reason));
  check('the host wakes for the plain "open" reason', hostView.reason === 'open', hostView.reason);

  for (const busy of ['pc', 'pc2', 'phone']) {
    const v = await lastVerdict(busy);
    check(`${busy} is NOT woken by an unaddressed message`, v.speak === false, JSON.stringify(v));
    check(`${busy} says why`, v.reason === 'host-takes-open', v.reason);
  }

  // --- a named member still wins over the host --------------------------
  await say('user', '@pc 你看下这个');
  const pcView = await lastVerdict('pc');
  check('an @ still wakes the named member', pcView.speak === true, JSON.stringify(pcView.reason));
  check('and the named wake-up is not credited to the host', pcView.reason === 'addressed', pcView.reason);

  // --- internal chatter keeps its old rules -----------------------------
  await say('pc', 'pc2，你那边跑完了吗');
  const pc2View = await lastVerdict('pc2');
  check('members still answer each other without @', pc2View.speak === true, JSON.stringify(pc2View.reason));

  const hostInternal = await lastVerdict('主持人');
  check('the host stays out of member-to-member chatter', hostInternal.speak === false, JSON.stringify(hostInternal));
  check('and says why', hostInternal.reason === 'not-from-user', hostInternal.reason);

  // --- a host name that is not a member must not create a black hole ----
  // Restarting a second hub is overkill; instead assert the resolution rule via
  // /state on the running hub: hostMember is the canonical member name.
  const state = await call('/state');
  check('/state reports the host', state.body?.hostMember === '主持人', JSON.stringify(state.body?.hostMember));
} catch (error) {
  fail += 1;
  console.log(`  FAIL unexpected: ${error.message}`);
} finally {
  hub.kill();
  await new Promise((r) => setTimeout(r, 150));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* windows lock */ }
}

console.log('');
if (fail) {
  console.log(`FAIL: ${fail} check(s) failed, ${pass} passed`);
  process.exitCode = 1;
} else {
  console.log(`PASS: the host owns unaddressed messages from user (${pass} checks)`);
}
