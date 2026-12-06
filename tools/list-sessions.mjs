#!/usr/bin/env node
// dsh-room / tools/list-sessions.mjs — list persisted sessions so a member can
// be pinned to a real conversation instead of a made-up id.
//
// Why this exists: the bridge pins `sessionId`, the app shows titles. Nothing in
// the UI prints the id, so "pin the conversation I am using" was impossible to
// act on without decoding the store by hand. Read-only — it opens the session
// logs and prints, never writes.
//
//   node tools/list-sessions.mjs                 # 40 most recent
//   node tools/list-sessions.mjs --all           # everything
//   node tools/list-sessions.mjs --grep 房间      # filter on title or cwd
//   node tools/list-sessions.mjs --json          # machine-readable
//
// A DSH session log is a sequence of zstd frames (one per appended batch), so a
// single decompress call only yields the first record. The frame splitter below
// walks the magic numbers and validates each candidate boundary by decompressing
// the remainder — a magic byte pair can legitimately occur inside compressed
// payload, so "looks like a magic" is not proof of a frame start.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function readZstdFrames(raw) {
  const parts = [];
  let i = 0;
  while (i < raw.length - 4) {
    if (raw[i] !== 0x28 || raw[i + 1] !== 0xb5 || raw[i + 2] !== 0x2f || raw[i + 3] !== 0xfd) {
      i += 1;
      continue;
    }
    let next = raw.indexOf(MAGIC, i + 4);
    while (next !== -1) {
      try {
        zlib.zstdDecompressSync(raw.subarray(next));
        break;
      } catch {
        next = raw.indexOf(MAGIC, next + 4);
      }
    }
    const end = next === -1 ? raw.length : next;
    try {
      parts.push(zlib.zstdDecompressSync(raw.subarray(i, end)).toString('utf8'));
    } catch {
      /* a frame we cannot read is not fatal: the header and later batches still list */
    }
    i = end;
  }
  return parts.join('');
}

function readLog(file) {
  const raw = fs.readFileSync(file);
  return file.endsWith('.zstd') ? readZstdFrames(raw) : raw.toString('utf8');
}

/** Newest `session/title` wins; the title is regenerated as the chat evolves. */
function extract(text) {
  let header = null;
  let title = null;
  let lastSeq = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof rec.seq === 'number' && rec.seq > lastSeq) lastSeq = rec.seq;
    if (rec.type === 'session' && !header) header = rec;
    if (rec.type === 'session/title' && typeof rec.data?.title === 'string') title = rec.data.title;
  }
  return { header, title, lastSeq };
}

function collect(root) {
  const out = [];
  let projects;
  try {
    projects = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return out;
  }
  for (const project of projects) {
    const projectDir = path.join(root, project.name);
    let dirs;
    try {
      dirs = fs.readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      const sessionDir = path.join(projectDir, dir.name);
      let files;
      try {
        files = fs.readdirSync(sessionDir).filter((f) => f.startsWith('session.')).sort();
      } catch {
        continue;
      }
      if (!files.length) continue;
      const file = path.join(sessionDir, files[files.length - 1]);
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      let info = { header: null, title: null, lastSeq: 0 };
      try {
        info = extract(readLog(file));
      } catch (error) {
        out.push({
          id: dir.name,
          cwd: '<unreadable>',
          title: null,
          seq: 0,
          bytes: st.size,
          at: st.mtimeMs,
          error: error.message,
        });
        continue;
      }
      out.push({
        id: info.header?.id ?? dir.name,
        cwd: info.header?.cwd ?? '<unknown>',
        title: info.title,
        preset: info.header?.agentPreset ?? null,
        seq: info.lastSeq,
        bytes: st.size,
        at: st.mtimeMs,
      });
    }
  }
  out.sort((a, b) => b.at - a.at);
  return out;
}

const args = process.argv.slice(2);
const wantAll = args.includes('--all');
const asJson = args.includes('--json');
const grepAt = args.indexOf('--grep');
const needle = grepAt >= 0 ? String(args[grepAt + 1] ?? '').toLowerCase() : '';

const root = process.env.DSH_SESSIONS_DIR || path.join(os.homedir(), '.dsh', 'sessions');
let rows = collect(root);
if (needle) {
  rows = rows.filter((r) => `${r.title ?? ''} ${r.cwd} ${r.id}`.toLowerCase().includes(needle));
}

if (asJson) {
  console.log(JSON.stringify(rows.map(({ bytes, ...rest }) => rest), null, 2));
  process.exit(0);
}

const shown = wantAll ? rows : rows.slice(0, 40);
const clip = (s, n) => {
  const v = String(s ?? '');
  return v.length > n ? `${v.slice(0, n - 1)}…` : v;
};
const pad = (s, n) => clip(s, n).padEnd(n);

console.log(`${pad('MODIFIED', 17)} ${pad('SESSION ID', 46)} ${pad('TITLE', 30)} CWD`);
for (const r of shown) {
  const when = r.at ? new Date(r.at).toISOString().slice(0, 16).replace('T', ' ') : '-';
  console.log(`${pad(when, 17)} ${pad(r.id, 46)} ${pad(r.title ?? '<untitled>', 30)} ${r.cwd}`);
}
console.log(`\n${shown.length}/${rows.length} session(s)`);
if (!wantAll && rows.length > shown.length) console.log('(use --all to list every session)');
