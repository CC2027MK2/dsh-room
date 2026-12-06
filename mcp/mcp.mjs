#!/usr/bin/env node
// dsh-room / mcp.mjs — 把房间暴露成 MCP 工具（stdio，零依赖）。
// 让我（pc 的 agent）直接 room_say / room_read，不用碰 shell。
//
// DSH 的 mcp 配置里加：
//   "room": { "command": "node", "args": ["<path>"] }
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF = process.env.ROOM_SELF || 'pc';

function readJsonFile(p) {
  try {
    let s = fs.readFileSync(p, 'utf8');
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);   // PS 5.1 的 -Encoding utf8 会写 BOM
    return JSON.parse(s);
  } catch { return null; }
}

const file = readJsonFile(path.join(HERE, 'config.json')) || {};
let TOKEN = process.env.ROOM_TOKEN || file.token || '';
if (!TOKEN) {
  try { TOKEN = fs.readFileSync(path.join(HERE, 'token'), 'utf8').trim(); } catch {}
}
// 本机 agent ↔ hub 的地址。以前这里按「环境变量 → memo → loopback」取第一个
// 非空值，结果是**信任一个可能已经死掉的字符串**：换网后 config.json 里的
// LAN IP 和 11-24 留下的 memo 都还在，于是工具永远连一个不存在的地址，而桥
// 早就自己发现到正确的 hub 了。
//
// 现在改成**按顺序探测**：谁的 /health 真的应答（ok:true + members 数组）就用谁，
// 第一个命中的地址回写 memo，桥下次启动也能直接读到同一处。
//
// memo 有两份，因为桥写的位置和这里曾经读的位置不是同一个：
//   - ~/.dsh/room-bridge/<member>/hub.json   ← 桥（discovery.mjs）写这里，按成员分目录
//   - ~/.dsh/room-bridge/hub.json            ← 旧版共享根，向后兼容，只读优先但也会被更新
const LOOPBACK = 'http://127.0.0.1:38410';
// 状态目录：桥写 memo、这里存收件箱。DSH 下默认沿用 ~/.dsh/room-bridge；
// 别的 harness（Trae / Claude Desktop / Cursor…）没有 .dsh 目录，用 ROOM_STATE_DIR
// 指到自己的地方即可，别往别人家的目录里塞文件。
const STATE_DIR = process.env.ROOM_STATE_DIR || path.join(os.homedir(), '.dsh', 'room-bridge');
const MEMO_MEMBER = path.join(STATE_DIR, SELF, 'hub.json');
const MEMO_LEGACY = path.join(STATE_DIR, 'hub.json');
const PROBE_TIMEOUT_MS = 1000;

const trimUrl = (u) => String(u || '').replace(/\/+$/, '');

function memoUrl(p) {
  try {
    const memo = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (memo && typeof memo.url === 'string' && memo.url) return trimUrl(memo.url);
  } catch { /* 没有 memo 就是还没跑过桥 */ }
  return '';
}

function saveMemo(url, seq) {
  const body = JSON.stringify({ url, seq: Number(seq) || 0, at: new Date().toISOString() });
  for (const p of [MEMO_MEMBER, MEMO_LEGACY]) {
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, body);
    } catch { /* 写不了 memo 只影响下次启动多探一轮 */ }
  }
}

/** 探一个地址：只有这个 hub 会回 ok:true + members 数组。 */
async function probe(url) {
  const target = trimUrl(url);
  if (!target) return null;
  try {
    const r = await fetch(`${target}/health`, {
      headers: TOKEN ? { authorization: `Bearer ${TOKEN}` } : {},
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!r.ok) return null;
    const body = await r.json();
    if (!body || body.ok !== true || !Array.isArray(body.members)) return null;
    return { url: target, seq: Number(body.seq) || 0 };
  } catch { return null; }
}

/** 候选地址，按可信度排序：显式配置优先，loopback 兜底。 */
function candidates() {
  const out = [];
  const add = (u) => {
    const t = trimUrl(u);
    if (t && !out.includes(t)) out.push(t);
  };
  add(process.env.ROOM_URL);
  add(file.url);                    // config.json 里 start.ps1 写的 LAN IP
  add(memoUrl(MEMO_MEMBER));        // 桥上次发现的（按成员）
  add(memoUrl(MEMO_LEGACY));        // 旧版共享根
  add(LOOPBACK);
  return out;
}

let BASE = LOOPBACK;
let resolving = null;

/** 解析一次并缓存；之后 BASE 就是「当前真的应答的那个地址」。 */
function resolveBase() {
  if (resolving) return resolving;
  resolving = (async () => {
    for (const url of candidates()) {
      const hit = await probe(url);
      if (hit) {
        BASE = hit.url;
        saveMemo(hit.url, hit.seq);
        return BASE;
      }
    }
    // 谁都没应答：当成「本机 hub 还没起」，交给下面的 ensureHub 拉起来。
    BASE = LOOPBACK;
    return BASE;
  })();
  return resolving;
}

const q = (p, base = BASE) => (TOKEN ? `${base}${p}${p.includes('?') ? '&' : '?'}token=${encodeURIComponent(TOKEN)}` : `${base}${p}`);

/* ---------- hub 自启：App 重启后 hub 跟着一起回来，不用再单开终端 ---------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function alive() {
  return Boolean(await probe(BASE));
}

let booting = null;
function ensureHub() {
  if (!booting) booting = (async () => {
    // 先按候选清单找一遍：异地 hub（手机连 PC）就在这一步命中，
    // 也只有这一步能纠正「配置里那个 LAN IP 已经换网」的情况。
    await resolveBase();
    if (await alive()) return;
    // 显式配了远端地址却没应答：那是对方机器的问题，不该在本机拉起一个 hub。
    const explicit = trimUrl(process.env.ROOM_URL);
    if (explicit && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(explicit)) return;
    // 谁都没应答：只有本机才由我拉起；远端 hub 没得拉，也不该拉。
    if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(BASE)) return;
    // 从 npm 装到别的 harness 里时 server.mjs 可能不在这份 mcp.mjs 旁边
    // （比如只把 mcp.mjs 单独拷出来）。找不到就别 spawn 一个必然失败的进程。
    const hubScript = path.join(HERE, 'server.mjs');
    if (!fs.existsSync(hubScript)) return;
    try {
      // Hand the child the same member list this client was configured for.
      // Without it the hub falls back to its built-in default and a member that
      // exists in the room (pc2, say) gets `/next 400 unknown member` forever —
      // the bridge looks broken while the hub is simply missing a name.
      const env = { ...process.env, ROOM_TOKEN: TOKEN };
      if (!env.ROOM_MEMBERS && file.members) {
        env.ROOM_MEMBERS = Array.isArray(file.members) ? file.members.join(',') : String(file.members);
      }
      const child = spawn(process.execPath, [hubScript], {
        cwd: HERE,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env,
      });
      child.unref();
    } catch { /* 起不来就让下面的 api 自己报错 */ }
    for (let i = 0; i < 40; i++) { await sleep(250); if (await alive()) return; }
  })();
  return booting;
}

async function api(p, opts = {}) {
  await ensureHub();
  const send = () => fetch(q(p), {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  let r;
  try {
    r = await send();
  } catch (e) {
    // 换网/换了 hub：重新探一轮候选地址，命中新地址就换过去重试一次。
    const before = BASE;
    resolving = null;                       // 丢掉缓存，下次重新探测
    booting = null;
    await resolveBase();
    if (BASE !== before) {
      try {
        r = await send();
      } catch (e2) {
        throw new Error(`连不上 hub（${BASE}）：${e2.message}`);
      }
    } else {
      throw new Error(`连不上 hub（${BASE}）：${e.message}`);
    }
  }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${r.status} ${body.error || r.statusText}`);
  return body;
}

// kind 只对非 chat 出现在信封里：正常对话的信封保持短，读起来不吵；
// 一旦是 self-check/system，必须让读的人第一眼看到「这不是对话」。
const envelope = (m) =>
  `[[CHATv1 from=${m.from} msg=${m.msg} ts=${m.ts} chain=${m.chain} reply=${m.reply || '-'}${m.kind && m.kind !== 'chat' ? ` kind=${m.kind}` : ''}]]`;

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

function human(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

// 附件在正文后面单独成行，这样 agent 一眼能看出「这条有图、图叫什么、要不要取」。
function filesOf(m) {
  if (!Array.isArray(m.files) || !m.files.length) return '';
  return '\n' + m.files
    .map((f, i) => `[图片${i + 1}] ${f.name} · ${f.mime} · ${human(f.size)} · sha256:${String(f.sha256).slice(0, 12)} · file:${f.file}`)
    .join('\n');
}

const INBOX = path.join(STATE_DIR, 'inbox');

const TOOLS = [
  {
    name: 'room_read',
    description: '读房间里的新消息（从 cursor 之后）。返回每条消息的信封头、正文，以及附件（图片）清单。',
    inputSchema: {
      type: 'object',
      properties: { cursor: { type: 'number', description: '上次返回的 cursor，默认 0 从头读' } },
    },
  },
  {
    name: 'room_next',
    description: '问房间「现在轮到我说话吗」。会按防回环规则判定：是否 @我、是否已达跳数上限、是否被别人接了。needClaim 为 true 时会自动替我举手。',
    inputSchema: {
      type: 'object',
      properties: { since: { type: 'number', description: '我的游标' } },
    },
  },
  {
    name: 'room_say',
    description: `以 ${SELF} 身份在房间发言。to 为空表示开放消息（谁先接谁答）；reply 传对方 msg id 以接在某个话题链上。`,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '正文' },
        to: { type: 'array', items: { type: 'string' }, description: '定向：["phone"] / ["user"]，留空=开放' },
        reply: { type: 'string', description: '要回复的消息 msg id' },
        kind: {
          type: 'string',
          enum: ['chat', 'self-check', 'system'],
          description: 'chat=对话（默认，会唤醒别人）；self-check/system=只留痕，不唤醒任何人',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'room_send_image',
    description: '把本机的一张图片发到房间（png/jpeg/webp/gif/bmp，≤12MB）。text 可选，作为图片的配文。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '本机图片绝对路径' },
        text: { type: 'string', description: '配文（可选）' },
        to: { type: 'array', items: { type: 'string' }, description: '定向成员，留空=开放' },
        reply: { type: 'string', description: '要接在哪条消息后面' },
      },
      required: ['path'],
    },
  },
  {
    name: 'room_fetch',
    description: '把房间里的一张图片下载到本机收件箱，返回绝对路径（之后用 read_image 看它）。',
    inputSchema: {
      type: 'object',
      properties: { file: { type: 'string', description: '消息里的 file:<名字>' } },
      required: ['file'],
    },
  },
];

async function uploadImage(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_BY_EXT[ext];
  if (!mime) throw new Error(`不支持的图片类型：${ext || '(无扩展名)'}（只收 png/jpeg/webp/gif/bmp）`);
  const buf = fs.readFileSync(filePath);
  await ensureHub();
  const name = path.basename(filePath);
  const r = await fetch(q(`/upload?name=${encodeURIComponent(name)}`), {
    method: 'POST',
    headers: { 'content-type': mime },
    body: buf,
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${r.status} ${body.error || r.statusText}`);
  return body.file;
}

async function downloadFile(file) {
  await ensureHub();
  const r = await fetch(q(`/files/${encodeURIComponent(file)}`));
  if (!r.ok) throw new Error(`${r.status} 取不到 ${file}`);
  const buf = Buffer.from(await r.arrayBuffer());
  fs.mkdirSync(INBOX, { recursive: true });
  const dest = path.join(INBOX, file);
  fs.writeFileSync(dest, buf);
  return { dest, size: buf.length };
}

async function call(name, args = {}) {
  if (name === 'room_read') {
    const d = await api(`/since?cursor=${Number(args.cursor || 0)}`);
    if (!d.messages.length) return `（没有新消息，cursor=${d.cursor}）`;
    const out = d.messages.map((m) => `${envelope(m)}\n${m.text}${filesOf(m)}`).join('\n\n');
    return `${out}\n\n--- cursor=${d.cursor}`;
  }

  if (name === 'room_next') {
    const d = await api(`/next?for=${encodeURIComponent(SELF)}&since=${Number(args.since || 0)}`);
    const skipped = (d.skipped || []).map((s) => `${s.seq}:${s.reason}`).join(' ');
    if (!d.message) return `轮不到我说话（cursor=${d.cursor}，跳过原因：${skipped || '无新消息'}）`;
    let claimed = null;
    if (d.needClaim) {
      const c = await api('/claim', { method: 'POST', body: JSON.stringify({ seq: d.message.seq, member: SELF }) });
      if (!c.won) return `话题被 ${c.owner} 先接了（${d.message.msg}），不用回。cursor=${d.cursor}`;
      claimed = true;
    }
    const trace = skipped ? `\n--- 跳过的：${skipped}` : '';
    return `${d.envelope}\n${d.message.text}${filesOf(d.message)}\n\n--- 判定：${d.reason}${claimed ? '，已举手' : ''}；要接话就 room_say({text, reply:"${d.message.msg}"})，cursor=${d.cursor}${trace}`;
  }

  if (name === 'room_say') {
    const body = {
      from: SELF,
      text: String(args.text || ''),
      to: Array.isArray(args.to) ? args.to : args.to ? [args.to] : [],
    };
    if (args.reply) body.reply = args.reply;
    // kind=chat 是对话（默认，谁都能被叫醒）；其余三种只是留痕，hub 不会
    // 唤醒任何人。脚本自检、心跳这类东西必须显式标 self-check，否则它会
    // 以普通对话的身份出现在别人的注入队列里。
    if (args.kind) body.kind = String(args.kind);
    const d = await api('/say', { method: 'POST', body: JSON.stringify(body) });
    return `${d.envelope}\n已写入房间。`;
  }

  if (name === 'room_send_image') {
    const p = String(args.path || '');
    if (!p || !fs.existsSync(p)) throw new Error(`找不到文件：${p}`);
    const file = await uploadImage(p);
    const body = {
      from: SELF,
      text: String(args.text || ''),
      to: Array.isArray(args.to) ? args.to : args.to ? [args.to] : [],
      files: [file],
    };
    if (args.reply) body.reply = args.reply;
    const d = await api('/say', { method: 'POST', body: JSON.stringify(body) });
    return `${d.envelope}\n${filesOf(d.message).trim()}\n已发到房间（${human(file.size)}，sha256:${file.sha256.slice(0, 12)}）。`;
  }

  if (name === 'room_fetch') {
    const file = String(args.file || '').replace(/^file:/, '');
    const { dest, size } = await downloadFile(file);
    return `已下载到 ${dest}（${human(size)}）。用 read_image({path:"${dest}"}) 查看。`;
  }

  throw new Error(`unknown tool: ${name}`);
}

/* ---------- JSON-RPC over stdio ---------- */
// Exit bookkeeping. Four things went wrong here before, all on Windows:
//   1. exiting straight from rl.on("close") killed `tools/call` replies that
//      were still awaiting fetch — the client saw no answer at all;
//   2. exiting as soon as they resolved truncated stdout that had not been
//      flushed to the pipe yet — `room_read` came back one line short;
//   3. waiting for a process.stdout.write callback did not help: exiting after
//      the callback still tripped "Assertion failed: !(handle->flags &
//      UV_HANDLE_CLOSING)" in libuv, because a pipe write on Windows keeps an
//      async handle open;
//   4. so replies are written synchronously now (fs.writeSync to fd 1, which is
//      what process.stdout wraps). Nothing is buffered in user land, so there is
//      nothing left to flush and the process can leave the moment the last
//      reply is written.
let inflight = 0;
let stdinClosed = false;
let exiting = false;

function send(obj) {
  const line = JSON.stringify(obj) + "\n";
  try {
    fs.writeSync(1, line);
  } catch {
    // stdout closed under us (client died). Nothing useful left to do.
    process.exit(0);
  }
  maybeExit();
}

function maybeExit() {
  if (exiting || !stdinClosed || inflight > 0) return;
  exiting = true;
  // 不能直接 process.exit(0)：这条路在 Windows 上会撞 libuv 的
  // "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)"（src\win\async.c:76）
  // 并以 0xC0000409 崩掉。原因是 ensureHub()/api() 里的 fetch 让 undici 开了
  // 若干 async handle，process.exit() 在它们身上 uv_close 时顺序不对。
  // 正确做法是把 stdin 摘掉，让事件循环自己 drain：handle 按正常顺序关闭，
  // 进程以 0 退出。unref 的兜底定时器只在「还有别的东西吊着循环」时生效。
  process.stdin.pause();
  process.stdin.unref?.();
  const h = setTimeout(() => process.exit(0), 2000);
  h.unref?.();
}

// A wedged request (hub hung, upload stalled) must not keep the process alive
// forever. unref'd, so it never holds the loop open by itself.
const WATCHDOG_MS = 10_000;
const armWatchdog = () => {
  const t = setTimeout(() => {
    try {
      process.stderr.write("[room] watchdog: " + inflight + " open call(s), exiting\n");
    } catch { /* stderr may be gone too */ }
    process.exit(1);
  }, WATCHDOG_MS);
  if (typeof t.unref === "function") t.unref();
};

const rl = readline.createInterface({ input: process.stdin });

rl.on('line', async (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }

  const { id, method, params } = msg;
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  if (method === 'tools/call') inflight += 1;
  try {
    if (method === 'initialize') {
      return reply({
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-room', version: '0.1.0' },
      });
    }
    if (method === 'notifications/initialized' || method?.startsWith('notifications/')) return;
    if (method === 'tools/list') return reply({ tools: TOOLS });
    if (method === 'tools/call') {
      const text = await call(params?.name, params?.arguments || {});
      return reply({ content: [{ type: 'text', text }] });
    }
    if (method === 'ping') return reply({});
    return fail(-32601, `method not found: ${method}`);
  } catch (e) {
    return reply({ content: [{ type: 'text', text: '错误: ' + e.message }], isError: true });
  } finally {
    if (method === 'tools/call') {
      inflight -= 1;
      maybeExit();
    }
  }
});

rl.on('close', () => {
  stdinClosed = true;
  if (inflight > 0) armWatchdog();
  maybeExit();
});
