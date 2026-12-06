#!/usr/bin/env node
// dsh-room / server.mjs — 三方群聊 hub（user / phone / pc），CHATv1 信封，零依赖。
// 启动: node server.mjs        （默认 0.0.0.0:38410）
// 环境: ROOM_PORT ROOM_HOST ROOM_TOKEN ROOM_MAX_HOPS ROOM_RATE ROOM_MEMBERS ROOM_DATA
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { listSessions } from './sessions.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.ROOM_DATA || path.join(HERE, 'data');
const LOG_PATH = path.join(DATA_DIR, 'room.jsonl');

// config.json next to this file is the durable record of how the hub should run;
// env still wins so a test or a one-off run can override without editing a file.
// This matters because more than one launcher starts the hub (start.ps1,
// room-hub.ps1, and the MCP client's ensureHub) and a launcher that forgets to
// pass ROOM_MEMBERS used to produce a hub that silently lacked a member.
function readConfig() {
  try {
    let s = fs.readFileSync(path.join(HERE, 'config.json'), 'utf8');
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    const j = JSON.parse(s);
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}
const FILE_CFG = readConfig();

const pick = (env, key, dflt) => {
  if (env !== undefined && env !== '') return env;
  return FILE_CFG[key] !== undefined ? FILE_CFG[key] : dflt;
};
const memberList = (v) => (Array.isArray(v) ? v : String(v).split(','))
  .map((s) => String(s).trim()).filter(Boolean);

const CFG = {
  port: Number(pick(process.env.ROOM_PORT, 'port', 38410)),
  host: String(pick(process.env.ROOM_HOST, 'host', '0.0.0.0')),
  maxHops: Number(pick(process.env.ROOM_MAX_HOPS, 'maxHops', 6)),
  maxPerMinute: Number(pick(process.env.ROOM_RATE, 'maxPerMinute', 12)),
  // 主持人（host）。注意别和上面那个 host（绑定地址）混了：这里是房间里的一个
  // 成员名。配了它，用户不点名说的话就归它接，房间里的其它成员不会被一句
  // "在吗"全体吵醒。
  hostMember: String(pick(process.env.ROOM_HOST_MEMBER, 'hostMember', '')).trim(),
};

const TOKEN = process.env.ROOM_TOKEN || FILE_CFG.token || (() => {
  try { return fs.readFileSync(path.join(HERE, 'token'), 'utf8').trim(); } catch { return ''; }
})();

fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------- 状态 ---------- */

let messages = [];
let seq = 0;
const claims = new Map();   // msgSeq -> member（开放消息谁接了）
const subs = new Set();     // SSE 连接
const recent = new Map();   // from -> [timestamp]

(function load() {
  if (!fs.existsSync(LOG_PATH)) return;
  for (const line of fs.readFileSync(LOG_PATH, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const m = JSON.parse(t);
      if (typeof m?.seq === 'number') { messages.push(m); seq = Math.max(seq, m.seq); }
    } catch { /* 坏行跳过 */ }
  }
})();

// 成员分两类，不该混在一起管：
//
//   · 静态成员（user / phone / pc …）是"人或者一台设备"，谁说话由它自己决定，
//     写在 config.json 里，改它意味着改配置、重启 hub —— 这是对的做法。
//   · 席位（seat）是一个具体的 DSH 会话，用户可以在网页下拉框里随时挑一个加进
//     来，也可以随时踢掉。逼人为了加一个会话去编辑 JSON 再重启，是把配置的
//     仪式感强加给了本该点两下就完成的事。
//
// 两者合并成一张成员表对外（/health、/state、@点名都看这张表），但只有席位会
// 被写进 seats.json，静态成员永远来自 config.json。
const BASE_MEMBERS = memberList(pick(process.env.ROOM_MEMBERS, 'members', 'user,phone,pc'));
const SEATS_PATH = path.join(DATA_DIR, 'seats.json');

function readSeats() {
  try {
    let s = fs.readFileSync(SEATS_PATH, 'utf8');
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    const j = JSON.parse(s);
    if (!Array.isArray(j)) return [];
    // A seat without a session id can never be woken; keeping it would show a
    // member in the picker that silently never answers.
    return j.filter((x) => x && typeof x.member === 'string' && typeof x.id === 'string');
  } catch { return []; }
}

function writeSeats(list) {
  try {
    fs.writeFileSync(SEATS_PATH, `${JSON.stringify(list, null, 2)}\n`, 'utf8');
    return true;
  } catch { return false; }
}

let seats = readSeats();
// 会话列表的缓存：扫描要 3 秒多，而用户点下拉框时才需要它。
let sessionsCache = null;

// 静态成员在前、席位在后，去重保序 —— 表格里 user 永远排第一行。
const members = () => [...new Set([...BASE_MEMBERS, ...seats.map((s) => s.member)])];

let memberSet = new Set(members());
// 成员名是给人起的，不该要求记住大小写：'MOD_UI' 和 'Mod_UI' 是同一个人。
// 一律映射到成员表里的 canonical 写法，输出时用 canonical。
let memberByLower = new Map(members().map((m) => [String(m).toLowerCase(), String(m)]));

function refreshMembers() {
  const list = members();
  memberSet = new Set(list);
  memberByLower = new Map(list.map((m) => [String(m).toLowerCase(), String(m)]));
  return list;
}

const canon = (name) => memberByLower.get(String(name || '').trim().toLowerCase()) || null;

// 主持人必须真的是成员，否则这条规则会指向一个永远不会被唤醒的名字。
// 配错时宁可当作没配，也不要让用户的消息落进一个黑洞。
const hostOf = () => (CFG.hostMember ? canon(CFG.hostMember) || '' : '');
const HOST_MISSING = Boolean(CFG.hostMember) && !canon(CFG.hostMember);

// 席位对外只暴露「名字 + 会话」，不把 sessionId 之外的内部字段漏给浏览器。
const publicSeat = (s) => ({
  member: s.member,
  id: s.id,
  title: s.title || '',
  cwd: s.cwd || '',
  addedAt: s.addedAt || '',
});

// 正文里的 @点名：成员名可以带中文、连字符、下划线（'调度'、'mod-api'、'Mod_UI'）。
// 旧版正则只认 [A-Za-z0-9_-]，中文名 @ 了等于没 @——消息退化成开放消息，
// 谁先抢谁答，被点名的那个人反而不被叫醒。
//
// 这里从正文里扫 '@' 并按成员表取最长匹配，而不是切词，原因有三：
//   1. 中文没有词边界，'@调度在吗' 是人最自然的写法，切词会切出 '调度在吗'；
//   2. 长名优先，'@pc2' 不能被吃成 '@pc'，'@调度助理' 不能被吃成 '@调度'；
//   3. 两个点名紧挨着（'@pc2@pc'）也要都能认出来。
// 名字前面紧挨拉丁字母 / 数字 → 那是邮箱或网址里的 @（a@pc.com），不算点名。
const LOOKS_LIKE_EMAIL = /[\p{Script=Latin}\p{N}]/u;
// 名字后面紧跟拉丁字母 / 数字 / 下划线 / 连字符 → 是更长的名字（'@pc' 之于 '@pc2'），
// 不是这个人的点名。中文紧跟则算点名，因为中文本来就不加空格（'@调度在吗'）。
const CONTINUES_NAME = /[\p{Script=Latin}\p{N}_-]/u;

// 从左到右扫 '@'，每个 '@' 处取**最长**的成员名。这样一条规则的三种情形都自然成立：
// 长名优先、短名不吃长名、两个点名紧挨着（'@pc2@pc'）也能都认出来。
function namesInText(text, self) {
  const names = members().filter((n) => n !== self);
  const hit = new Set();
  let i = 0;
  let mentionEnd = -1;   // 上一个被认出点名的结束位置
  while (i < text.length) {
    const at = text.indexOf('@', i);
    if (at === -1) break;
    if (LOOKS_LIKE_EMAIL.test(text.slice(Math.max(0, at - 1), at)) && mentionEnd !== at) {
      i = at + 1;
      continue;
    }
    let best = null;
    for (const name of names) {
      if (best && name.length <= best.length) continue;
      if (text.slice(at + 1, at + 1 + name.length).toLowerCase() === String(name).toLowerCase()) {
        best = name;
      }
    }
    if (!best) { i = at + 1; continue; }
    const end = at + 1 + String(best).length;
    if (CONTINUES_NAME.test(text.slice(end, end + 1))) { i = at + 1; continue; }
    hit.add(best);
    mentionEnd = end;
    i = end;
  }
  return [...hit];
}

class HttpError extends Error {
  constructor(code, msg) { super(msg); this.code = code; }
}

/* ---------- 工具 ---------- */

function newMsgId(from, ts) {
  const stamp = ts.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${from}-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function hopsOf(chain) {
  return String(chain || '').split('/').filter(Boolean).length;
}

// 只有 kind=chat 参与「谁刚说完」。self-check / system 是留痕不是对话，
// 它既不该唤醒人，也不该把 lastSpeaker 顶掉。
const isChat = (m) => !m.kind || m.kind === 'chat';

function lastSpeaker() {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!isChat(messages[i])) continue;
    return messages[i].from;
  }
  return null;
}

function rateOk(from) {
  const now = Date.now();
  const arr = (recent.get(from) || []).filter((t) => now - t < 60_000);
  recent.set(from, arr);
  return arr.length < CFG.maxPerMinute;
}

function touchRate(from) {
  const arr = recent.get(from) || [];
  arr.push(Date.now());
  recent.set(from, arr);
}

/* ---------- 写消息 ---------- */

// `kind` says whether a message is part of the conversation or just a trace.
//   chat       (default) — a turn somebody can be woken up to answer
//   self-check — a boot/heartbeat trace from a script; keep it, never wake on it
//   system     — the hub or an operator recording something
// Anything else is rejected rather than silently stored, so a typo in a script
// shows up as a 400 instead of as a message nobody can classify later.
const KINDS = new Set(['chat', 'self-check', 'system']);

function normalizeKind(kind) {
  const k = String(kind || 'chat').trim().toLowerCase();
  if (!KINDS.has(k)) throw new HttpError(400, `unknown kind: ${kind} (use chat|self-check|system)`);
  return k;
}

function append({ from, text, to = [], reply = null, kind = 'chat', files = [] }) {
  // 大小写不敏感：'MOD_UI' 归一成成员表里的 'Mod_UI'，否则同一个成员会被
  // 拆成两个人（一个能发、一个收不到）。
  from = canon(from) || from;
  if (!memberSet.has(from)) throw new HttpError(400, `unknown member: ${from}`);
  kind = normalizeKind(kind);
  const hasFiles = Array.isArray(files) && files.length > 0;
  if (typeof text !== 'string' || (!text.trim() && !hasFiles)) throw new HttpError(400, 'text required');
  // 限流只管 agent 的对话，不限制人和系统留痕
  if (kind === 'chat' && from !== 'user' && !rateOk(from)) {
    throw new HttpError(429, `rate limit ${CFG.maxPerMinute}/min for ${from}`);
  }

  let chain = from;
  let parent = null;
  if (reply) {
    parent = messages.find((m) => m.msg === reply) || null;
    if (!parent) throw new HttpError(404, `reply target not found: ${reply}`);
    chain = `${parent.chain}/${from}`;
  }
  const hops = hopsOf(chain);
  if (hops > CFG.maxHops) {
    throw new HttpError(409, `hop limit ${CFG.maxHops} reached (chain=${chain})；请由 user 开新话题`);
  }

  const ts = new Date().toISOString();
  // @name in the text counts as addressing, the same as an explicit `to` list.
  // People type "@phone ..." in the UI and agents copy that habit; without this
  // the message stays "open", the first responder wins, and the named member
  // never gets woken.
  let addressed = Array.isArray(to) ? to.map(canon).filter(Boolean) : [];
  addressed = [...new Set(addressed)];
  if (addressed.length === 0 && typeof text === 'string') {
    addressed = namesInText(text, from);
  }
  const m = {
    seq: ++seq,
    msg: newMsgId(from, ts),
    ts,
    from,
    to: addressed,
    text: typeof text === 'string' ? text.trim() : '',
    reply,
    chain,
    kind,
  };
  if (hasFiles) m.files = files;

  messages.push(m);
  touchRate(from);
  fs.appendFileSync(LOG_PATH, JSON.stringify(m) + '\n');
  for (const r of subs) {
    try { r.write(`data: ${JSON.stringify(m)}\n\n`); } catch { /* 掉线忽略 */ }
  }
  return m;
}

/* ---------- 发言判定 ---------- */

function evaluate(m, self) {
  self = canon(self) || self;
  if (!memberSet.has(self)) return { speak: false, reason: 'unknown-member' };
  // 不是对话就不是「该谁回」的问题。system / self-check 一律不唤醒，
  // 判据是结构化字段 kind，不是正文文案——文案会被下一个写脚本的人改掉。
  // 这条排在 self 之前：自己的留痕消息，原因该说「这是留痕」而不是「是你
  // 自己说的」，否则日志里两种完全不同的情况长得一样。
  if (!isChat(m)) return { speak: false, reason: m.kind || 'system' };
  if (m.from === self) return { speak: false, reason: 'self' };
  // 我已经回过这条了（防止同一条被反复唤醒）
  if (messages.some((x) => x.reply === m.msg && x.from === self)) {
    return { speak: false, reason: 'already-answered' };
  }
  if (hopsOf(m.chain) >= CFG.maxHops) return { speak: false, reason: 'max-hops' };

  const to = m.to || [];
  const addressedMe = to.includes(self);
  if (to.length && !addressedMe) return { speak: false, reason: 'not-addressed' };
  if (!rateOk(self)) return { speak: false, reason: 'rate' };

  if (addressedMe) return { speak: true, reason: 'addressed', claim: false };

  // 主持人。房间里有它就有一条默认的对话对象：用户不点名说的话是冲它说的，
  // 不该把 pc / pc2 这些正在干活的成员一起吵醒 —— 一句"在吗"唤醒整屋子，
  // 是这个房间最早暴露出来的问题（34% 的历史是开放消息）。
  //
  // 只拦 from=user 的开放消息。成员之间的开放对话（pc 问 pc2、pc2 回 pc）照旧
  // 谁先举手谁接，否则它们没法不点名地闲聊，而主持人也不该被这些内部对话拖进去。
  const host = hostOf();
  if (host && m.from === 'user' && self !== host) {
    return { speak: false, reason: 'host-takes-open' };
  }
  if (host && m.from !== 'user' && self === host) {
    return { speak: false, reason: 'not-from-user' };
  }

  // 开放式消息：谁先举手谁接；刚说完的一方不再连说
  if (lastSpeaker() === self) return { speak: false, reason: 'self-last' };
  const owner = claims.get(m.seq);
  if (owner && owner !== self) return { speak: false, reason: `claimed-by-${owner}` };
  return { speak: true, reason: 'open', claim: true };
}

/* ---------- HTTP ---------- */

function json(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(s);
}

function authed(req, url) {
  if (!TOKEN) return true;
  const h = String(req.headers.authorization || '');
  if (h.startsWith('Bearer ') && h.slice(7).trim() === TOKEN) return true;
  return url.searchParams.get('token') === TOKEN;
}

async function readBody(req) {
  let raw = '';
  for await (const c of req) {
    raw += c;
    if (raw.length > 1_000_000) throw new HttpError(413, 'body too large');
  }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw new HttpError(400, 'invalid json'); }
}

/* ---------- 附件（图片） ---------- */

const FILES_DIR = path.join(DATA_DIR, 'files');
const MAX_FILE_BYTES = Number(process.env.ROOM_MAX_FILE || 12 * 1024 * 1024);
const MIME_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
};

async function readBinary(req, limit = MAX_FILE_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, `file too large (limit ${limit} bytes)`);
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

function safeName(name, fallback) {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  const cleaned = base.replace(/[^\w.\-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
  return cleaned || fallback;
}

function storeFile(buf, mime, name) {
  const ext = MIME_EXT[mime];
  if (!ext) throw new HttpError(415, `unsupported image type: ${mime || '(none)'}`);
  if (!buf.length) throw new HttpError(400, 'empty file');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const id = sha256.slice(0, 16);
  const file = `${id}.${ext}`;
  fs.mkdirSync(FILES_DIR, { recursive: true });
  const dest = path.join(FILES_DIR, file);
  const meta = { id, file, name: safeName(name, `image.${ext}`), mime, size: buf.length, sha256 };
  if (!fs.existsSync(dest)) fs.writeFileSync(dest, buf);
  fs.writeFileSync(`${dest}.json`, JSON.stringify(meta));
  return meta;
}

// 只认已落盘的附件，避免客户端塞任意 URL / 路径进消息。
function resolveFiles(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const out = [];
  for (const item of list) {
    const file = typeof item === 'string' ? item : item&&item.file;
    if (typeof file !== 'string' || !/^[0-9a-f]{16}\.(png|jpg|webp|gif|bmp)$/.test(file)) {
      throw new HttpError(400, `bad attachment reference: ${JSON.stringify(item)}`);
    }
    const full = path.join(FILES_DIR, file);
    if (!fs.existsSync(full)) throw new HttpError(404, `attachment not found: ${file}`);
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(`${full}.json`, 'utf8')); } catch { /* 老文件没有边车 */ }
    if (!meta) {
      const ext = file.split('.').pop();
      meta = {
        id: file.slice(0, 16),
        file,
        mime: Object.keys(MIME_EXT).find((m) => MIME_EXT[m] === ext) || 'application/octet-stream',
        size: fs.statSync(full).size,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
        name: (item && item.name) || file,
      };
    }
    out.push(meta);
  }
  return out;
}

// kind 只在不是 chat 时出现在信封里：正常对话的信封保持短；一旦是
// self-check/system，读的人第一眼就该看到「这不是对话，不用回」。
function envelope(m) {
  const kind = m.kind && m.kind !== 'chat' ? ` kind=${m.kind}` : '';
  return `[[CHATv1 from=${m.from} msg=${m.msg} ts=${m.ts} chain=${m.chain} reply=${m.reply || '-'}${kind}]]`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/health') {
      return json(res, 200, { ok: true, seq, members: members(), host: hostOf() || null, auth: Boolean(TOKEN), maxFileBytes: MAX_FILE_BYTES });
    }

    // 静态 UI：不鉴权，页面自己收 token
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/ui')) {
      const file = path.join(HERE, 'ui.html');
      if (!fs.existsSync(file)) return json(res, 404, { error: 'ui.html missing' });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(file));
    }

    if (!authed(req, url)) return json(res, 401, { error: 'unauthorized' });

    /* 取附件（<img src> 用 ?token= 鉴权） */
    if (req.method === 'GET' && url.pathname.startsWith('/files/')) {
      const name = path.basename(url.pathname.replace('/files/', ''));
      if (!/^[0-9a-f]{16}\.(png|jpg|webp|gif|bmp)$/.test(name)) {
        return json(res, 404, { error: 'not found' });
      }
      const full = path.join(FILES_DIR, name);
      if (!fs.existsSync(full)) return json(res, 404, { error: 'not found' });
      const ext = name.split('.').pop();
      const mime = Object.keys(MIME_EXT).find((m) => MIME_EXT[m] === ext) || 'application/octet-stream';
      res.writeHead(200, {
        'content-type': mime,
        'content-length': fs.statSync(full).size,
        'cache-control': 'public, max-age=31536000, immutable',
      });
      return res.end(fs.readFileSync(full));
    }

    /* 上传图片：body 是原始字节，文件名走 ?name=，类型走请求头 */
    if (req.method === 'POST' && url.pathname === '/upload') {
      const mime = String(req.headers['content-type'] || '').split(';')[0].trim();
      const buf = await readBinary(req);
      const file = storeFile(buf, mime, url.searchParams.get('name'));
      return json(res, 201, { file });
    }

    /* 发消息 */
    if (req.method === 'POST' && url.pathname === '/say') {
      const body = await readBody(req);
      const m = append({
        from: body.from,
        text: body.text,
        to: body.to,
        reply: body.reply || null,
        kind: body.kind || 'chat',
        files: resolveFiles(body.files),
      });
      return json(res, 201, { message: m, envelope: envelope(m) });
    }

    /* 增量读 */
    if (req.method === 'GET' && url.pathname === '/since') {
      const cursor = Number(url.searchParams.get('cursor') || 0);
      const limit = Math.min(Number(url.searchParams.get('limit') || 200), 500);
      const list = messages.filter((m) => m.seq > cursor).slice(0, limit);
      return json(res, 200, {
        cursor: list.length ? list[list.length - 1].seq : Math.max(cursor, seq),
        seq,
        messages: list,
      });
    }

    /* 给某个成员找下一条该回的 */
    if (req.method === 'GET' && url.pathname === '/next') {
      const self = url.searchParams.get('for');
      if (!self) throw new HttpError(400, 'for required');
      if (!memberSet.has(canon(self) || self)) throw new HttpError(400, `unknown member: ${self}`);
      const since = Number(url.searchParams.get('since') || 0);
      const skipped = [];
      for (const m of messages) {
        if (m.seq <= since) continue;
        const v = evaluate(m, self);
        if (!v.speak) { skipped.push({ seq: m.seq, reason: v.reason }); continue; }
        return json(res, 200, {
          cursor: m.seq,
          message: m,
          envelope: envelope(m),
          speak: true,
          reason: v.reason,
          needClaim: v.claim,
          // 一路跳过了什么也要交代：只回「轮到你」而不说「为什么轮到的是
          // 这条、前面那些为什么不要」，调用方就只能猜。
          skipped: skipped.slice(-20),
        });
      }
      return json(res, 200, {
        cursor: Math.max(since, seq),
        seq,
        message: null,
        speak: false,
        skipped: skipped.slice(-20),
      });
    }

    /* 抢答开放消息 */
    if (req.method === 'POST' && url.pathname === '/claim') {
      const body = await readBody(req);
      const target = messages.find((m) => m.seq === Number(body.seq));
      if (!target) throw new HttpError(404, 'no such seq');
      const member = canon(body.member);
      if (!member) throw new HttpError(400, 'unknown member');
      const owner = claims.get(target.seq);
      if (owner && owner !== member) {
        return json(res, 200, { won: false, owner });
      }
      claims.set(target.seq, member);
      return json(res, 200, { won: true, owner: member });
    }

    /* 房间状态：给人看的防回环透视 */
    if (req.method === 'GET' && url.pathname === '/state') {
      const counts = {};
      for (const m of messages) counts[m.from] = (counts[m.from] || 0) + 1;
      return json(res, 200, {
        seq,
        members: members(),
        baseMembers: BASE_MEMBERS,
        seats: seats.map(publicSeat),
        hostMember: hostOf() || null,
        limits: { maxHops: CFG.maxHops, maxPerMinute: CFG.maxPerMinute },
        lastSpeaker: lastSpeaker(),
        counts,
        openClaims: [...claims.entries()].map(([s, who]) => ({ seq: s, member: who })),
        tail: messages.slice(-10),
      });
    }

    /* 可选的会话：网页"加成员"下拉框的数据源 */
    if (req.method === 'GET' && url.pathname === '/sessions') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 60, 1), 300);
      const fresh = url.searchParams.get('refresh') === '1';
      const now = Date.now();
      // 扫 159 个会话目录要 3 秒多，而这是用户点开下拉框时才会发生的事。
      // 缓存一分钟：够快到像本地操作，又不至于让刚建的会话永远不出现。
      if (fresh || !sessionsCache || now - sessionsCache.at > 60_000) {
        sessionsCache = { at: now, payload: listSessions({ limit }) };
      }
      const taken = new Set(seats.map((s) => s.id));
      const payload = {
        ...sessionsCache.payload,
        sessions: (sessionsCache.payload.sessions || []).map((s) => ({
          ...s,
          seatedAs: seats.find((x) => x.id === s.id)?.member || null,
          taken: taken.has(s.id),
        })),
      };
      return json(res, 200, payload);
    }

    /* 席位：加 / 删 / 查 */
    if (req.method === 'GET' && url.pathname === '/seats') {
      return json(res, 200, { seats: seats.map(publicSeat), members: members() });
    }

    if (req.method === 'POST' && url.pathname === '/seats') {
      const body = await readBody(req);
      const sessionId = String(body.id || body.sessionId || '').trim();
      if (!sessionId) throw new HttpError(400, 'missing session id');

      // 名字不给就 politely 取会话标题，再退化成 id 尾段 —— 用户会看到这个
      // 名字出现在每条消息前面，一个可读的名字比一串 uuid 有用得多。
      // 缓存可能是空的：网页是先 GET /sessions 再 POST /seats，但直接调接口
      // 的人没这一步。以前只有缓存命中时才找标题，于是同一件事走两条路会得到
      // 两个名字（标题 vs uuid 尾段），这里补一次扫描。
      let listed = (sessionsCache?.payload?.sessions || []).find((s) => s.id === sessionId);
      if (!listed) {
        sessionsCache = { at: Date.now(), payload: listSessions({ limit: 200 }) };
        listed = sessionsCache.payload.sessions.find((s) => s.id === sessionId);
      }
      let want = String(body.member || '').trim();
      if (!want && listed) want = listed.title;
      if (!want) want = sessionId.slice(-8);
      // 成员名会进正文的 @点名语法和日志行，去掉不可见字符和 '@'。
      want = want.replace(/[@\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
      if (!want) throw new HttpError(400, 'member name is empty');

      if (/^(user|system)$/i.test(want)) {
        throw new HttpError(409, `"${want}" is reserved`);
      }
      const owner = canon(want);
      if (owner) {
        const seated = seats.find((s) => s.member === owner);
        // Same session, same name: the user clicked add twice. Say so instead of
        // growing a second row that points at the same conversation.
        if (seated && seated.id === sessionId) {
          return json(res, 200, { ok: true, unchanged: true, seat: publicSeat(seated), members: members() });
        }
        throw new HttpError(409, `member name already taken: ${owner}`);
      }
      const existing = seats.find((s) => s.id === sessionId);
      if (existing) {
        throw new HttpError(409, `${sessionId} is already in the room as ${existing.member}`);
      }

      const seat = {
        member: want,
        id: sessionId,
        title: listed?.title || '',
        cwd: listed?.cwd || '',
        addedAt: new Date().toISOString(),
      };
      const next = [...seats, seat];
      if (!writeSeats(next)) throw new HttpError(500, `cannot write ${SEATS_PATH}`);
      seats = next;
      refreshMembers();
      console.log(`[room] seat added: ${seat.member} → ${seat.id}`);
      return json(res, 201, { ok: true, seat: publicSeat(seat), members: members() });
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/seats/')) {
      const who = canon(decodeURIComponent(url.pathname.slice('/seats/'.length)));
      if (!who) throw new HttpError(404, 'no such seat');
      const next = seats.filter((s) => s.member !== who);
      if (next.length === seats.length) {
        throw new HttpError(400, `${who} is a configured member, not a seat — edit config.json to remove it`);
      }
      if (!writeSeats(next)) throw new HttpError(500, `cannot write ${SEATS_PATH}`);
      seats = next;
      refreshMembers();
      console.log(`[room] seat removed: ${who}`);
      return json(res, 200, { ok: true, members: members() });
    }

    /* SSE 实时流 */
    if (req.method === 'GET' && url.pathname === '/stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write(`: connected seq=${seq}\n\n`);
      subs.add(res);
      const ka = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 20_000);
      req.on('close', () => { clearInterval(ka); subs.delete(res); });
      return;
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    const code = e instanceof HttpError ? e.code : 500;
    return json(res, code, { error: e.message || String(e) });
  }
});

server.listen(CFG.port, CFG.host, () => {
  const auth = TOKEN ? 'token 已启用' : '⚠ 无 token（仅建议本机/可信内网）';
  console.log(`[room] http://${CFG.host}:${CFG.port}  members=${members().join(',')}`);
  if (seats.length) console.log(`[room] seats: ${seats.map((s) => `${s.member}→${s.id}`).join(', ')}`);
  if (hostOf()) console.log(`[room] host: ${hostOf()}（用户不点名的话由它接）`);
  else if (HOST_MISSING) console.log(`[room] ⚠ hostMember "${CFG.hostMember}" 不在成员表里，已忽略`);
  console.log(`[room] 日志 ${LOG_PATH}  seq=${seq}  ${auth}`);
  console.log(`[room] 防回环 maxHops=${CFG.maxHops} rate=${CFG.maxPerMinute}/min`);
});
