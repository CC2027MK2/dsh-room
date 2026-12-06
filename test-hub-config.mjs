// test-hub-config.mjs — the hub must take its settings from config.json, and
// environment variables must still win.
//
// Why this exists: on 2026-12-06 the hub came up with members=user,phone,pc
// because it had been started by a launcher that passed only ROOM_TOKEN. The
// pc2 bridge then got `/next 400 unknown member: pc2` forever — a hub missing a
// name is indistinguishable from a broken bridge, and nothing logged the
// difference. server.mjs now reads config.json, and this test pins that down
// plus the precedence rule that keeps a stray config.json from hijacking a test
// run onto the live port.
//
// WHERE TEST TRAFFIC GOES: nowhere. This test never sends a message — it starts
// hubs on loopback ports and reads /health. Data dirs are temp and deleted.
//
// Isolation knobs: none. Everything is hard-coded to free ports and mkdtemp.
//
// Usage: node test-hub-config.mjs      (exit 0 = all assertions passed)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const HERE = import.meta.dirname;
const SERVER = path.join(HERE, 'hub', 'server.mjs');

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

async function health(port, token) {
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`hub did not answer on ${port}`);
}

// Run one hub to completion: start it, read /health, report, kill, clean up.
async function boot({ config, env }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hub-config-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hub-config-data-'));
  fs.copyFileSync(SERVER, path.join(dir, 'server.mjs'));
// server.mjs imports ./sessions.mjs (the seat picker). A copy of the hub without
// its neighbour dies with ERR_MODULE_NOT_FOUND before it ever binds a port — and
// the symptom reads as "the hub never started", which is why this line matters.
fs.copyFileSync(path.join(HERE, 'hub', 'sessions.mjs'), path.join(dir, 'sessions.mjs'));
  if (config) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  // Poll wherever the hub should actually bind: ROOM_PORT wins over config.json,
  // which is the whole point of the second block below.
  const port = Number(env?.ROOM_PORT || config?.port || 0) || (await freePort());

  const child = spawn(process.execPath, [path.join(dir, 'server.mjs')], {
    env: { ...process.env, ROOM_DATA: dataDir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); });
  child.stderr.on('data', (d) => { log += d.toString(); });

  try {
    const body = await health(port, config?.token);
    return { body, port, log };
  } finally {
    child.kill();
    setTimeout(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }, 200);
  }
}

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
  console.log('--- config.json supplies settings ---');
  const fromFile = await boot({
    config: { port: await freePort(), host: '127.0.0.1', members: ['user', 'phone', 'pc', 'pc2'] },
  });
  check('members come from config.json, not the built-in default', () => {
    assert.deepEqual(fromFile.body.members, ['user', 'phone', 'pc', 'pc2'], 'pc2 missing');
  });

  console.log('--- environment still wins ---');
  const envPort = await freePort();
  const overridden = await boot({
    config: { port: await freePort(), host: '127.0.0.1', members: ['user', 'pc', 'pc2'] },
    env: { ROOM_PORT: String(envPort), ROOM_HOST: '127.0.0.1', ROOM_MEMBERS: 'user,pc' },
  });
  check('ROOM_PORT beats the configured port', () => {
    assert.equal(overridden.port, envPort);
  });
  check('ROOM_MEMBERS beats the configured list', () => {
    assert.deepEqual(overridden.body.members, ['user', 'pc']);
  });

  console.log('--- a members string is accepted like an array ---');
  const asString = await boot({
    config: { port: await freePort(), host: '127.0.0.1', members: 'user, pc ,pc2' },
  });
  check('"a, b" is split and trimmed', () => {
    assert.deepEqual(asString.body.members, ['user', 'pc', 'pc2']);
  });
} catch (err) {
  failed += 1;
  console.error('TEST_CRASH', err && err.message);
}

console.log(failed ? `FAILED (${failed})` : 'PASS: hub settings come from config.json, env overrides');
process.exitCode = failed ? 1 : 0;
