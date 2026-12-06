// dsh-room / sessions.mjs — read DSH's on-disk session list, for the "add a
// member" picker in the web UI.
//
// Two things make this less trivial than readdir:
//
//   1. A session file is a sequence of zstd frames, one per appended batch, not
//      one big compressed blob. `zstdDecompressSync` on the whole file returns
//      only the first frame, so titles written later look missing. We split on
//      the frame magic and verify each boundary by decompressing.
//   2. "Archived" is not stored in the session file. It lives in
//      ~/.dsh/storages/workspace.json under global.archivedSessionIds, and an
//      archived session still has all its files on disk. Reading only the
//      session directory would happily offer conversations the user deleted.
//
// Everything here is read-only and swallows its own errors: a picker that
// reports "no sessions" is a broken picker, so callers get [] with a reason.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export function sessionsRoot() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return process.env.ROOM_SESSIONS_ROOT || path.join(home, '.dsh', 'sessions');
}

export function workspaceStatePath() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return process.env.ROOM_WORKSPACE_STATE || path.join(home, '.dsh', 'storages', 'workspace.json');
}

// Split a multi-frame zstd file. A frame magic can also appear inside compressed
// data, so a candidate boundary only counts if the bytes before it actually
// decompress; otherwise we keep looking.
export function decompressFrames(raw) {
  const out = [];
  let start = 0;
  while (start < raw.length) {
    if (!raw.subarray(start, start + 4).equals(MAGIC)) break;
    let cut = -1;
    let next = raw.indexOf(MAGIC, start + 4);
    while (next !== -1) {
      try {
        out.push(zlib.zstdDecompressSync(raw.subarray(start, next)));
        cut = next;
        break;
      } catch {
        next = raw.indexOf(MAGIC, next + 4);
      }
    }
    if (cut === -1) {
      // Last frame: runs to EOF.
      try { out.push(zlib.zstdDecompressSync(raw.subarray(start))); } catch { /* truncated tail */ }
      break;
    }
    start = cut;
  }
  return out;
}

function recordsOf(file) {
  const raw = fs.readFileSync(file);
  const chunks = file.endsWith('.zstd') ? decompressFrames(raw) : [raw];
  const text = Buffer.concat(chunks).toString('utf8');
  const out = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch { /* torn write at the end */ }
  }
  return out;
}

export function readArchivedIds() {
  try {
    let s = fs.readFileSync(workspaceStatePath(), 'utf8');
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    const j = JSON.parse(s);
    const ids = j?.global?.archivedSessionIds;
    return new Set(Array.isArray(ids) ? ids : []);
  } catch {
    // If the file is missing we cannot tell archived from live. Reporting an
    // empty set would silently offer the user conversations they deleted, so we
    // say so and let the caller decide.
    return null;
  }
}

// Cheap first pass: which directory holds the session file, and how recently was
// it touched. Sorting on this lets us stop reading files once we have enough.
function probe(dir) {
  let files;
  try { files = fs.readdirSync(dir).filter((f) => f.startsWith('session.')); } catch { return null; }
  if (!files.length) return null;
  let best = null;
  for (const f of files) {
    const full = path.join(dir, f);
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (!best || st.mtimeMs > best.mtimeMs) best = { full, mtimeMs: st.mtimeMs, size: st.size };
  }
  if (!best) return null;
  return { file: best.full, mtimeMs: best.mtimeMs, size: best.size, dir };
}

export function listSessions({ limit = 200, includeEmpty = false } = {}) {
  const root = sessionsRoot();
  const archived = readArchivedIds();
  const found = [];

  let projects;
  try { projects = fs.readdirSync(root); } catch {
    return { sessions: [], error: `cannot read ${root}` };
  }

  for (const project of projects) {
    const pdir = path.join(root, project);
    try { if (!fs.statSync(pdir).isDirectory()) continue; } catch { continue; }
    let ids;
    try { ids = fs.readdirSync(pdir); } catch { continue; }
    for (const id of ids) {
      const dir = path.join(pdir, id);
      try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
      const p = probe(dir);
      if (!p) continue;
      if (archived && archived.has(id)) continue;
      found.push({ id, cwdSlug: project, ...p });
    }
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const slice = found.slice(0, limit);

  const sessions = [];
  for (const item of slice) {
    let recs;
    try { recs = recordsOf(item.file); } catch { continue; }

    let cwd = '';
    let title = '';
    let lastSeq = 0;
    let startedAt = '';
    let messages = 0;
    for (const r of recs) {
      if (typeof r?.seq === 'number' && r.seq > lastSeq) lastSeq = r.seq;
      // The header record is flat — `cwd` sits at the top level, not in `data`.
      if (r?.type === 'session') {
        cwd = r.cwd || cwd;
        startedAt = typeof r.createdAt === 'number' ? new Date(r.createdAt).toISOString() : startedAt;
      }
      if (r?.type === 'session/title' && typeof r.data?.title === 'string') {
        title = r.data.title.trim();
      }
      if (r?.type === 'user/message' || r?.type === 'assistant/message') messages += 1;
    }
    if (!includeEmpty && messages === 0) continue;
    sessions.push({
      id: item.id,
      title: title || '(untitled)',
      cwd: cwd || '',
      messages,
      lastSeq,
      startedAt,
      modified: new Date(item.mtimeMs).toISOString(),
      size: item.size,
    });
  }

  return { sessions, error: archived ? null : `cannot read ${workspaceStatePath()} — archived sessions are not filtered out` };
}
