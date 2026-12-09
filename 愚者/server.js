'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');
const crypto = require('crypto');

const PORT = Number(process.env.FOOL_PORT) || 8765;
const HOST = '127.0.0.1';
const APP_DIR = __dirname;
const HOME_DIR = process.env.FOOL_HOME ? path.resolve(process.env.FOOL_HOME) : APP_DIR;
const WORKSPACE = process.env.FOOL_WORKSPACE ? path.resolve(process.env.FOOL_WORKSPACE) : path.resolve(APP_DIR, '..');
const PUBLIC_DIR = process.env.FOOL_PUBLIC || path.join(APP_DIR, 'public');
const UPLOAD_DIR = path.join(WORKSPACE, '上传文件');
const DATA_DIR = path.join(HOME_DIR, 'data');
const CONVERSATIONS_FILE = path.join(DATA_DIR, 'conversations.json');
const MEMORY_FILE = path.join(HOME_DIR, 'memory.md');
const LOG_FILE = path.join(HOME_DIR, '运行日志.txt');
const CONFIG_FILE = path.join(HOME_DIR, 'config.json');
const USAGE_FILE = path.join(DATA_DIR, 'usage.json');
const KEEP_ALIVE = process.env.FOOL_KEEPALIVE === '1';
const WHISPER_DIR = process.env.FOOL_WHISPER || path.join(APP_DIR, '..', 'whisper');
const WHISPER_EXE = path.join(WHISPER_DIR, 'main.exe');
const WHISPER_MODEL = process.env.FOOL_WHISPER_MODEL || path.join(WHISPER_DIR, 'ggml-small-q5_1.bin');
const WHISPER_SERVER_PORT = Number(process.env.FOOL_WHISPER_PORT) || 8768;
const MAX_UPLOAD = 100 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;
const MAX_REPORT_FILES = 30;
const MAX_CONVERSATIONS_BYTES = 25 * 1024 * 1024;
const THINKING_TOKENS = '4096';
const MEMORY_TEMPLATE = '# 愚者的长期记忆\n\n（这里保存跨会话的重要偏好、约定和事实，可随时手动编辑。）\n';

const CLAUDE_EXE = (function () {
  const cands = [
    process.env.CLAUDE_BIN,
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    path.join(os.homedir(), '.local', 'bin', 'claude.exe'),
  ].filter(Boolean);
  for (const c of cands) {
    try { if (fs.existsSync(c)) return c; } catch (e) {}
  }
  return 'claude';
})();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
};

let server = null;
const clients = new Map();
let anyClient = false;
const activeRequests = new Map();
let activeChats = 0;
const startedAt = Date.now();

function log(msg) {
  try {
    fs.appendFileSync(LOG_FILE, '[' + new Date().toLocaleString('zh-CN') + '] ' + msg + '\r\n', 'utf8');
  } catch (e) {}
}

function defaultConfig() {
  return { allowCommands: true, memoryEnabled: true, profiles: [], activeProfileId: '' };
}

function todayKey() {
  const d = new Date();
  const p = function (n) { return String(n).padStart(2, '0'); };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function readUsage() {
  try {
    const j = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
    if (j && j.date === todayKey()) {
      return {
        date: j.date,
        turns: Number(j.turns) || 0,
        input: Number(j.input) || 0,
        output: Number(j.output) || 0,
        cacheRead: Number(j.cacheRead) || 0,
        cost: Number(j.cost) || 0,
      };
    }
  } catch (e) {}
  return { date: todayKey(), turns: 0, input: 0, output: 0, cacheRead: 0, cost: 0 };
}

function addUsage(u) {
  const cur = readUsage();
  cur.turns += 1;
  cur.input += Math.max(0, Number(u.input) || 0);
  cur.output += Math.max(0, Number(u.output) || 0);
  cur.cacheRead += Math.max(0, Number(u.cacheRead) || 0);
  cur.cost += Math.max(0, Number(u.cost) || 0);
  try { fs.writeFileSync(USAGE_FILE, JSON.stringify(cur), 'utf8'); } catch (e) {}
  return cur;
}

function normalizeProfile(p) {
  if (!p || typeof p !== 'object') return null;
  return {
    id: String(p.id || '').slice(0, 60) || crypto.randomUUID(),
    name: String(p.name || '').slice(0, 40),
    baseUrl: String(p.baseUrl || '').slice(0, 300),
    model: String(p.model || '').slice(0, 100),
    apiKey: String(p.apiKey || '').slice(0, 300),
  };
}

function loadConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return {
      allowCommands: c.allowCommands !== false,
      memoryEnabled: c.memoryEnabled !== false,
      profiles: Array.isArray(c.profiles) ? c.profiles.map(normalizeProfile).filter(Boolean).slice(0, 10) : [],
      activeProfileId: typeof c.activeProfileId === 'string' ? c.activeProfileId : '',
    };
  } catch (e) {
    return defaultConfig();
  }
}

function saveConfig(c) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({
    allowCommands: c.allowCommands !== false,
    memoryEnabled: c.memoryEnabled !== false,
    profiles: Array.isArray(c.profiles) ? c.profiles.map(normalizeProfile).filter(Boolean).slice(0, 10) : [],
    activeProfileId: typeof c.activeProfileId === 'string' ? c.activeProfileId : '',
  }, null, 2), 'utf8');
}

function listTaskDirs() {
  try {
    return fs.readdirSync(WORKSPACE, { withFileTypes: true })
      .filter(function (e) { return e.isDirectory() && /^任务\d+/.test(e.name); })
      .map(function (e) { return e.name; })
      .sort()
      .slice(0, 20);
  } catch (e) {
    return [];
  }
}

function buildSystemPrompt(cfg) {
  const tasks = listTaskDirs();
  const parts = [
    '你叫愚者，是用户 Windows 电脑上的私人 AI 助手，运行在一个叫「愚者」的本地桌面应用里。',
    '工作区固定为 ' + WORKSPACE + '，用户上传的文件会保存在工作区的「上传文件」子文件夹里。',
    '你可以直接读取、创建、修改工作区内的文件，也可以通过 PowerShell 操作这台电脑（打开程序、整理文件、调用系统工具等）。',
    '需要联网查资料时，优先使用 WebSearch/WebFetch；如果不可用，可以用 PowerShell 的 Invoke-WebRequest 或 curl 访问网页。',
    '用户看不到命令窗口，只会看到你的回答、处理过程和生成的文件；不要输出大段命令日志，也不要让用户手动复制结果。',
    '回答用简体中文，务实、简洁。执行多步任务时，可以用一两句话简短说明正在做什么。',
    '你创建或修改的文件会自动作为附件展示给用户，完成后说明文件路径即可。',
    '所有文件请保存在工作区内。',
    '读取大文件时只读需要的片段；运行命令时让输出保持简短，避免把大量日志带进上下文。',
    '任务整理规则：需要产出文件或多步骤处理时，先查看工作区里已有的「任务NN_...」文件夹，按「任务NN_简短名称」新建或沿用；内部按 资料、素材、脚本、成果 分层保存。简单问答可以直接回答，不必建文件夹。',
  ];
  if (tasks.length) parts.push('现有任务文件夹：' + tasks.join('、'));
  if (cfg.memoryEnabled) {
    let mem = '';
    try { mem = fs.readFileSync(MEMORY_FILE, 'utf8').trim().slice(0, 4000); } catch (e) {}
    parts.push('【长期记忆】以下是跨会话保存的要点，供你参考：\n' + (mem || '（暂无）'));
    parts.push('当用户分享重要的长期偏好、约定或事实，或任务得出重要结论时，用 Write/Edit 更新长期记忆文件：' + MEMORY_FILE + '。保持简短，不要记录一次性细节。');
  }
  if (!cfg.allowCommands) parts.push('当前设置不允许运行命令，请只使用文件读写工具。');
  return parts.join('\n');
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function readBody(req, limit) {
  return new Promise(function (resolve, reject) {
    let data = '';
    let size = 0;
    req.setEncoding('utf8');
    req.on('data', function (chunk) {
      size += Buffer.byteLength(chunk);
      if (size > limit) {
        reject(new Error('请求太大'));
        try { req.destroy(); } catch (e) {}
        return;
      }
      data += chunk;
    });
    req.on('end', function () { resolve(data); });
    req.on('error', reject);
  });
}

function formatSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function sanitizeFilename(name) {
  let n = path.basename(String(name || 'file'));
  n = n.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim();
  n = n.replace(/[. ]+$/g, '');
  if (!n) n = 'file';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(n)) n = '_' + n;
  if (n.length > 120) {
    const ext = path.extname(n);
    n = n.slice(0, 120 - ext.length) + ext;
  }
  return n;
}

function stamp() {
  const d = new Date();
  const p = function (n) { return String(n).padStart(2, '0'); };
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function killTree(child) {
  if (!child || !child.pid) return;
  try {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } catch (e) {}
  try { child.kill(); } catch (e) {}
}

function shutdown(reason) {
  log('退出：' + reason);
  for (const rec of activeRequests.values()) {
    try { killTree(rec.child); } catch (e) {}
  }
  try { if (whisperChild) killTree(whisperChild); } catch (e) {}
  whisperChild = null;
  try { server.close(); } catch (e) {}
  setTimeout(function () { process.exit(0); }, 200);
}

/* ---------------- workspace / files ---------------- */

function shouldSkipDir(abs, name) {
  return abs === APP_DIR || name === 'node_modules' || name === '.git' || name === '.claude';
}

function snapshotWorkspace() {
  const map = new Map();
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (shouldSkipDir(abs, ent.name)) continue;
        walk(abs);
      } else if (ent.isFile()) {
        if (abs.startsWith(APP_DIR + path.sep)) continue;
        if (ent.name.startsWith('~$')) continue;
        try {
          const st = fs.statSync(abs);
          map.set(path.relative(WORKSPACE, abs), st.mtimeMs + ':' + st.size);
        } catch (e) {}
      }
    }
  }
  walk(WORKSPACE);
  return map;
}

function diffWorkspace(before) {
  const now = snapshotWorkspace();
  const changed = [];
  for (const [rel, sig] of now) {
    if (before.get(rel) !== sig) {
      let st;
      try { st = fs.statSync(path.join(WORKSPACE, rel)); } catch (e) { continue; }
      changed.push({ rel: rel, mtime: st.mtimeMs, size: st.size, name: path.basename(rel) });
    }
  }
  changed.sort(function (a, b) { return b.mtime - a.mtime; });
  return changed.slice(0, MAX_REPORT_FILES).map(function (x) {
    return { path: x.rel, name: x.name, size: x.size };
  });
}

function readBinary(req, limit) {
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let size = 0;
    req.on('data', function (chunk) {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求太大'));
        try { req.destroy(); } catch (e) {}
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', function () { resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}

function whisperThreads() {
  return Math.max(2, Math.min(8, (os.cpus() ? os.cpus().length : 4)));
}

let whisperChild = null;

function startWhisperServer() {
  const serverExe = path.join(WHISPER_DIR, 'server.exe');
  if (!fs.existsSync(serverExe) || !fs.existsSync(WHISPER_MODEL)) return;
  try {
    whisperChild = spawn(serverExe, ['-m', WHISPER_MODEL, '--host', '127.0.0.1', '--port', String(WHISPER_SERVER_PORT), '-t', String(whisperThreads()), '-l', 'zh', '--prompt', '以下是普通话的句子，请用简体中文输出。', '-nf'], {
      cwd: WHISPER_DIR,
      windowsHide: true,
      stdio: 'ignore'
    });
    whisperChild.on('exit', function () { whisperChild = null; });
    whisperChild.on('error', function () { whisperChild = null; });
    log('本地语音服务已启动，端口 ' + WHISPER_SERVER_PORT);
  } catch (e) {
    whisperChild = null;
  }
}

function transcribeViaServer(buf) {
  return new Promise(function (resolve, reject) {
    if (!whisperChild) { reject(new Error('语音服务未启动')); return; }
    const boundary = '----fool' + Date.now().toString(16);
    const head = Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n', 'utf8');
    const tail = Buffer.from('\r\n--' + boundary + '--\r\n', 'utf8');
    const body = Buffer.concat([head, buf, tail]);
    const req = http.request({
      host: '127.0.0.1',
      port: WHISPER_SERVER_PORT,
      path: '/inference',
      method: 'POST',
      headers: {
        'content-type': 'multipart/form-data; boundary=' + boundary,
        'content-length': String(body.length)
      }
    }, function (resp) {
      let data = '';
      resp.setEncoding('utf8');
      resp.on('data', function (d) { data += d; });
      resp.on('end', function () {
        try { resolve(String(JSON.parse(data).text || '')); }
        catch (e) { reject(new Error('识别服务返回异常')); }
      });
    });
    req.on('error', reject);
    req.setTimeout(90000, function () { req.destroy(new Error('识别超时')); });
    req.write(body);
    req.end();
  });
}

function transcribeViaCli(buf, cb) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const id = crypto.randomBytes(6).toString('hex');
  const wavPath = path.join(DATA_DIR, 'stt-' + id + '.wav');
  const outPrefix = path.join(DATA_DIR, 'stt-' + id);
  const txtPath = outPrefix + '.txt';
  try { fs.writeFileSync(wavPath, buf); } catch (e) { cb(e); return; }
  const args = ['-m', WHISPER_MODEL, '-f', wavPath, '-l', 'zh', '-nt', '-otxt', '-of', outPrefix, '-t', String(whisperThreads())];
  let stderr = '';
  let child;
  try {
    child = spawn(WHISPER_EXE, args, { cwd: WHISPER_DIR, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (e) {
    try { fs.unlinkSync(wavPath); } catch (x) {}
    cb(e);
    return;
  }
  let done = false;
  const timer = setTimeout(function () {
    if (done) return;
    done = true;
    killTree(child);
    try { fs.unlinkSync(wavPath); } catch (e) {}
    cb(new Error('识别超时'));
  }, 120000);
  child.stderr.on('data', function (d) { if (stderr.length < 2000) stderr += d.toString(); });
  child.on('error', function (e) {
    if (done) return;
    done = true;
    clearTimeout(timer);
    try { fs.unlinkSync(wavPath); } catch (x) {}
    cb(e);
  });
  child.on('close', function (code) {
    if (done) return;
    done = true;
    clearTimeout(timer);
    let text = '';
    try { text = fs.readFileSync(txtPath, 'utf8'); } catch (e) {}
    try { fs.unlinkSync(wavPath); } catch (e) {}
    try { fs.unlinkSync(txtPath); } catch (e) {}
    text = text.replace(/\[BLANK_AUDIO\]/gi, '').replace(/\(.*?\)/g, '').trim();
    if (!text && code !== 0) { cb(new Error(stderr.replace(/\s+/g, ' ').slice(-300) || '识别失败')); return; }
    cb(null, text);
  });
}

function handleTranscribe(req, res) {
  if (!fs.existsSync(WHISPER_EXE) || !fs.existsSync(WHISPER_MODEL)) {
    sendJson(res, 500, { error: '本地语音模型未安装' });
    return;
  }
  readBinary(req, 30 * 1024 * 1024).then(function (buf) {
    if (!buf.length) { sendJson(res, 400, { error: '没有收到音频' }); return; }
    transcribeViaServer(buf).then(function (text) {
      sendJson(res, 200, { text: text });
    }).catch(function () {
      transcribeViaCli(buf, function (err, text) {
        if (err) { sendJson(res, 500, { error: '识别失败', detail: String(err.message || err).slice(-300) }); return; }
        sendJson(res, 200, { text: text });
      });
    });
  }).catch(function (e) {
    sendJson(res, 500, { error: e.message || '读取音频失败' });
  });
}
function buildPrompt(message, attachments) {
  const parts = [];
  const msg = String(message || '').trim();
  if (msg) parts.push(msg);

  const valid = [];
  for (const a of attachments || []) {
    if (!a || !a.path) continue;
    const local = a.local === true;
    let abs;
    try { abs = local ? path.resolve(String(a.path)) : path.resolve(WORKSPACE, String(a.path)); } catch (e) { continue; }
    if (!local && !isInside(WORKSPACE, abs)) continue;
    let st;
    try { st = fs.statSync(abs); } catch (e) { continue; }
    if (!st.isFile() && !st.isDirectory()) continue;
    valid.push({ abs: abs, name: a.name || path.basename(abs), size: st.size, dir: st.isDirectory() });
  }
  if (valid.length) {
    parts.push('【用户拖入的本地内容】');
    for (const f of valid) {
      parts.push(f.dir
        ? '- ' + f.abs + '（文件夹）'
        : '- ' + f.abs + '（' + f.name + '，' + formatSize(f.size) + '）');
    }
    parts.push('（请按需读取这些文件或文件夹。如果用户没有额外说明，就先看看内容再处理。）');
  }
  if (!parts.length) parts.push('帮我看看上传的文件。');
  return parts.join('\n\n');
}

/* ---------------- conversations / import ---------------- */

function readConversations() {
  try {
    const data = JSON.parse(fs.readFileSync(CONVERSATIONS_FILE, 'utf8'));
    if (data && Array.isArray(data.conversations)) {
      return { conversations: data.conversations, activeId: data.activeId || null };
    }
  } catch (e) {}
  return { conversations: [], activeId: null };
}

function writeConversations(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONVERSATIONS_FILE, JSON.stringify(data), 'utf8');
}

function findTranscriptFile() {
  const slug = WORKSPACE.replace(/[^a-zA-Z0-9]/g, '-');
  const dir = path.join(os.homedir(), '.claude', 'projects', slug);
  try {
    const files = fs.readdirSync(dir)
      .filter(function (f) { return f.endsWith('.jsonl'); })
      .map(function (f) {
        return { f: f, t: fs.statSync(path.join(dir, f)).mtimeMs };
      })
      .sort(function (a, b) { return b.t - a.t; });
    if (files.length) return path.join(dir, files[0].f);
  } catch (e) {}
  return null;
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter(function (b) { return b && b.type === 'text'; })
      .map(function (b) { return b.text || ''; })
      .join('\n');
  }
  return '';
}

function importTerminalConversation() {
  const file = findTranscriptFile();
  if (!file) return null;
  let lines;
  try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch (e) { return null; }

  let sessionId = '';
  const texts = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let j;
    try { j = JSON.parse(line); } catch (e) { continue; }
    if (j.sessionId && !sessionId) sessionId = String(j.sessionId);
    if (j.type !== 'user' && j.type !== 'assistant') continue;
    if (j.isSidechain || j.isMeta) continue;
    const text = extractMessageText(j.message && j.message.content).trim();
    if (!text) continue;
    if (j.type === 'user' && (
      /^<system-reminder>/.test(text) ||
      /^<local-command/.test(text) ||
      /^\[Request interrupted/.test(text)
    )) continue;
    texts.push({ role: j.type, text: text.slice(0, 50000) });
  }
  if (!texts.length) return null;

  const messages = texts.slice(-300).map(function (m) {
    const msg = {
      id: crypto.randomUUID(),
      role: m.role,
      text: m.text,
      files: [],
    };
    if (m.role === 'assistant') {
      msg.thinking = '';
      msg.steps = [];
      msg.error = null;
      msg.durationMs = 0;
      msg.stopped = false;
      msg.finished = true;
      msg.live = false;
    }
    return msg;
  });
  const firstUser = messages.find(function (m) { return m.role === 'user'; });
  const now = Date.now();
  return {
    id: 'terminal-' + (sessionId || crypto.randomUUID()),
    title: firstUser ? firstUser.text.replace(/\s+/g, ' ').slice(0, 28) : '终端对话',
    sessionId: null,
    createdAt: now,
    updatedAt: now,
    messages: messages,
  };
}

function handleConversationsGet(res) {
  sendJson(res, 200, readConversations());
}

async function handleConversationsPost(req, res) {
  try {
    const body = JSON.parse(await readBody(req, MAX_CONVERSATIONS_BYTES));
    if (!body || !Array.isArray(body.conversations)) {
      sendJson(res, 400, { error: '格式错误' });
      return;
    }
    const conversations = body.conversations
      .filter(function (c) {
        return c && typeof c.id === 'string' && Array.isArray(c.messages);
      })
      .slice(0, 30);
    const activeId = typeof body.activeId === 'string' ? body.activeId : null;
    writeConversations({ conversations: conversations, activeId: activeId });
    sendJson(res, 200, { ok: true, count: conversations.length });
  } catch (e) {
    sendJson(res, e && e.message === '请求太大' ? 413 : 400, { error: '保存失败' });
  }
}

function handleImportTerminal(req, res, url) {
  const conv = importTerminalConversation();
  if (!conv) {
    sendJson(res, 404, { error: '没有找到终端对话存档' });
    return;
  }
  if (url.searchParams.get('seed') === '1') {
    const data = readConversations();
    const idx = data.conversations.findIndex(function (c) { return c.id === conv.id; });
    if (idx >= 0) data.conversations[idx] = conv;
    else data.conversations.unshift(conv);
    data.conversations = data.conversations.slice(0, 30);
    data.activeId = conv.id;
    writeConversations(data);
  }
  sendJson(res, 200, { conversation: conv });
}

/* ---------------- agent ---------------- */

function describeTool(name, input) {
  input = input || {};
  const s = function (v) { return String(v == null ? '' : v); };
  switch (name) {
    case 'Read':
    case 'Write':
    case 'Edit': return path.basename(s(input.file_path));
    case 'NotebookEdit': return path.basename(s(input.notebook_path));
    case 'Glob': return s(input.pattern);
    case 'Grep': return s(input.pattern);
    case 'PowerShell':
    case 'Bash': return s(input.command).replace(/\s+/g, ' ').slice(0, 220);
    case 'WebSearch': return s(input.query).slice(0, 120);
    case 'WebFetch': return s(input.url).slice(0, 120);
    case 'Task': return s(input.description).slice(0, 120);
    case 'TodoWrite': return '';
    default: return '';
  }
}

function summarizeResult(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content.slice(0, 300);
  if (Array.isArray(content)) {
    return content.map(function (x) {
      if (!x) return '';
      if (x.type === 'text') return x.text || '';
      if (x.type === 'image') return '[图片]';
      return '';
    }).join(' ').slice(0, 300);
  }
  try { return JSON.stringify(content).slice(0, 300); } catch (e) { return ''; }
}

async function handleChat(req, res) {
  let data;
  try {
    data = JSON.parse(await readBody(req, 2 * 1024 * 1024));
  } catch (e) {
    sendJson(res, 400, { error: '请求格式错误' });
    return;
  }

  const requestId = String(data.requestId || crypto.randomUUID()).slice(0, 64);
  if (activeRequests.has(requestId)) {
    sendJson(res, 409, { error: '重复的请求' });
    return;
  }

  const cfg = loadConfig();
  const allowCommands = cfg.allowCommands !== false;
  const systemPrompt = buildSystemPrompt(cfg);
  const attachments = Array.isArray(data.attachments) ? data.attachments.slice(0, MAX_ATTACHMENTS) : [];
  const prompt = buildPrompt(data.message, attachments);
  const before = snapshotWorkspace();

  const tools = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];
  if (allowCommands) tools.push('PowerShell', 'Bash');
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-mode', 'acceptEdits',
    '--append-system-prompt', systemPrompt,
    '--tools', ...tools,
  ];
  if (allowCommands) args.push('--allowedTools', 'PowerShell,Bash,WebSearch,WebFetch');
  if (data.sessionId) args.push('--resume', String(data.sessionId));

  const childEnv = Object.assign({}, process.env, { MAX_THINKING_TOKENS: THINKING_TOKENS });
  const prof = cfg.profiles.find(function (p) { return p.id === cfg.activeProfileId; });
  if (prof && prof.baseUrl && prof.model) {
    childEnv.ANTHROPIC_BASE_URL = prof.baseUrl;
    childEnv.ANTHROPIC_MODEL = prof.model;
    childEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = prof.model;
    childEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = prof.model;
    childEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = prof.model;
    if (prof.apiKey) childEnv.ANTHROPIC_AUTH_TOKEN = prof.apiKey;
    delete childEnv.ANTHROPIC_API_KEY;

    // --settings 的优先级高于 settings.json，确保切换的接口真正生效
    try {
      const runtimeSettings = path.join(DATA_DIR, 'runtime-settings.json');
      const settingsObj = {
        env: {
          ANTHROPIC_BASE_URL: prof.baseUrl,
          ANTHROPIC_MODEL: prof.model,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: prof.model,
          ANTHROPIC_DEFAULT_SONNET_MODEL: prof.model,
          ANTHROPIC_DEFAULT_OPUS_MODEL: prof.model,
        },
      };
      if (prof.apiKey) settingsObj.env.ANTHROPIC_AUTH_TOKEN = prof.apiKey;
      fs.writeFileSync(runtimeSettings, JSON.stringify(settingsObj), 'utf8');
      args.push('--settings', runtimeSettings);
    } catch (e) {
      log('写入运行时设置失败：' + e.message);
    }
  }

  let child;
  try {
    child = spawn(CLAUDE_EXE, args, {
      cwd: WORKSPACE,
      env: childEnv,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (e) {
    sendJson(res, 500, { error: '无法启动后台智能体：' + e.message });
    return;
  }

  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });

  const record = {
    requestId: requestId,
    res: res,
    child: child,
    before: before,
    startedAt: Date.now(),
    sessionId: data.sessionId ? String(data.sessionId) : null,
    resultSeen: false,
    sawText: false,
    sawThinking: false,
    stopped: false,
    resClosed: false,
    finalized: false,
    stderr: '',
    timer: null,
    timeout: null,
  };
  activeRequests.set(requestId, record);
  activeChats++;

  function write(obj) {
    if (record.resClosed || record.res.writableEnded) return;
    try { record.res.write(JSON.stringify(obj) + '\n'); } catch (e) {}
  }

  function finalize() {
    if (record.finalized) return;
    record.finalized = true;
    clearTimeout(record.timer);
    clearTimeout(record.timeout);
    activeRequests.delete(record.requestId);
    activeChats = Math.max(0, activeChats - 1);

    if (record.resClosed) return;

    let files = [];
    try { files = diffWorkspace(record.before); } catch (e) { log('diff error: ' + e.message); }

    if (!record.resultSeen && !record.stopped) {
      const tail = record.stderr.replace(/\s+/g, ' ').slice(-300);
      write({ type: 'error', message: '后台进程提前结束。' + (tail ? ' ' + tail : '') });
    }

    write({ type: 'files', files: files });
    let today = null;
    if (record.usage) {
      try { today = addUsage(record.usage); } catch (e) { today = null; }
    }
    write({
      type: 'done',
      sessionId: record.sessionId,
      stopped: !!record.stopped,
      durationMs: Date.now() - record.startedAt,
      usage: record.usage || null,
      today: today,
    });
    try { record.res.end(); } catch (e) {}
  }

  function scheduleFinalize(delay) {
    clearTimeout(record.timer);
    record.timer = setTimeout(finalize, delay || 250);
  }

  record.timeout = setTimeout(function () {
    record.stopped = true;
    write({ type: 'error', message: '处理超时（20 分钟），已停止。' });
    killTree(child);
  }, 20 * 60 * 1000);

  child.on('error', function (err) {
    write({ type: 'error', message: '启动后台智能体失败：' + err.message + '。请确认 Claude Code 已安装。' });
    finalize();
  });

  child.on('close', function (code) {
    if (code !== 0 && !record.stopped && !record.resultSeen) {
      log('agent exit code=' + code + ' stderr=' + record.stderr.slice(-300));
    }
    finalize();
  });

  res.on('close', function () {
    if (record.res.writableEnded) return;
    record.resClosed = true;
    record.stopped = true;
    killTree(child);
    finalize();
  });

  try {
    child.stdin.write(prompt, 'utf8');
    child.stdin.end();
  } catch (e) {
    write({ type: 'error', message: '发送消息失败：' + e.message });
    killTree(child);
    finalize();
    return;
  }

  child.stderr.on('data', function (chunk) {
    record.stderr = (record.stderr + chunk.toString()).slice(-4000);
  });

  const rl = readline.createInterface({ input: child.stdout });

  rl.on('line', function (line) {
    let evt;
    try { evt = JSON.parse(line); } catch (e) { return; }

    if (evt.type === 'system' && evt.subtype === 'init') {
      if (evt.session_id) {
        record.sessionId = evt.session_id;
        write({ type: 'session', id: evt.session_id });
      }
      return;
    }

    if (evt.type === 'stream_event' && evt.event) {
      const e = evt.event;
      if (e.type === 'content_block_delta' && e.delta) {
        if (e.delta.type === 'text_delta' && typeof e.delta.text === 'string') {
          record.sawText = true;
          write({ type: 'delta', text: e.delta.text });
        } else if (e.delta.type === 'thinking_delta' && typeof e.delta.thinking === 'string' && e.delta.thinking) {
          record.sawThinking = true;
          write({ type: 'thinking', text: e.delta.thinking });
        }
      }
      return;
    }

    if (evt.type === 'assistant' && evt.message && Array.isArray(evt.message.content)) {
      for (const block of evt.message.content) {
        if (!block) continue;
        if (block.type === 'tool_use') {
          write({
            type: 'tool',
            id: block.id,
            name: block.name,
            detail: describeTool(block.name, block.input),
          });
        } else if (block.type === 'text' && !record.sawText && block.text) {
          record.sawText = true;
          write({ type: 'delta', text: block.text });
        } else if (block.type === 'thinking' && !record.sawThinking && block.thinking) {
          record.sawThinking = true;
          write({ type: 'thinking', text: block.thinking });
        }
      }
      return;
    }

    if (evt.type === 'user' && evt.message && Array.isArray(evt.message.content)) {
      for (const block of evt.message.content) {
        if (block && block.type === 'tool_result') {
          write({
            type: 'tool_result',
            id: block.tool_use_id,
            is_error: !!block.is_error,
            detail: summarizeResult(block.content),
          });
        }
      }
      return;
    }

    if (evt.type === 'result') {
      record.resultSeen = true;
      if (evt.session_id) record.sessionId = evt.session_id;
      const u = evt.usage || {};
      record.usage = {
        input: Number(u.input_tokens) || 0,
        output: Number(u.output_tokens) || 0,
        cacheRead: Number(u.cache_read_input_tokens) || 0,
        cacheWrite: Number(u.cache_creation_input_tokens) || 0,
        cost: typeof evt.total_cost_usd === 'number' ? evt.total_cost_usd : 0,
      };
      const resultText = typeof evt.result === 'string' ? evt.result : '';
      if (!record.sawText && resultText) {
        record.sawText = true;
        write({ type: 'delta', text: resultText });
      }
      const isErr = !!evt.is_error || (evt.subtype && evt.subtype !== 'success');
      if (isErr && resultText) {
        write({ type: 'error', message: String(resultText).slice(0, 500) });
      }
      scheduleFinalize(250);
    }
  });
}

function handleStop(req, res, url) {
  const id = url.searchParams.get('id') || '';
  const rec = activeRequests.get(id);
  if (rec) {
    rec.stopped = true;
    killTree(rec.child);
    sendJson(res, 200, { ok: true });
  } else {
    sendJson(res, 200, { ok: false });
  }
}

/* ---------------- uploads ---------------- */

function handleUpload(req, res, url) {
  const rawName = url.searchParams.get('name') || 'file';
  const original = sanitizeFilename(rawName);
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });

  let saved = stamp() + '_' + original;
  let abs = path.join(UPLOAD_DIR, saved);
  let n = 2;
  while (fs.existsSync(abs)) {
    saved = stamp() + '_' + n + '_' + original;
    abs = path.join(UPLOAD_DIR, saved);
    n++;
    if (n > 50) break;
  }

  const len = parseInt(req.headers['content-length'] || '0', 10);
  if (len && len > MAX_UPLOAD) {
    sendJson(res, 413, { error: '文件太大（最大 100MB）' });
    req.resume();
    return;
  }

  let size = 0;
  let done = false;
  const out = fs.createWriteStream(abs);

  function fail(msg, code) {
    if (done) return;
    done = true;
    try { out.destroy(); } catch (e) {}
    try { fs.unlinkSync(abs); } catch (e) {}
    sendJson(res, code, { error: msg });
  }

  req.on('data', function (chunk) {
    size += chunk.length;
    if (size > MAX_UPLOAD) {
      fail('文件太大（最大 100MB）', 413);
      try { req.destroy(); } catch (e) {}
    }
  });
  req.on('error', function () { fail('上传失败', 500); });
  out.on('error', function () { fail('保存失败', 500); });
  req.pipe(out);

  out.on('finish', function () {
    if (done) return;
    done = true;
    sendJson(res, 200, {
      path: path.relative(WORKSPACE, abs),
      name: original,
      size: size,
    });
  });
}

/* ---------------- file download / reveal ---------------- */

function handleFile(req, res, url) {
  const rel = url.searchParams.get('p') || '';
  let abs;
  try { abs = path.resolve(WORKSPACE, rel); } catch (e) { res.writeHead(400); res.end(); return; }
  if (!isInside(WORKSPACE, abs)) { res.writeHead(403); res.end('Forbidden'); return; }

  let st;
  try { st = fs.statSync(abs); } catch (e) { res.writeHead(404); res.end('Not found'); return; }
  if (!st.isFile()) { res.writeHead(404); res.end('Not found'); return; }

  const base = path.basename(abs);
  const ext = path.extname(abs).toLowerCase();
  const mime = MIME[ext] || 'application/octet-stream';
  const ascii = base.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const inlineOk = /^image\//.test(mime) || mime === 'application/pdf';
  const disposition = (url.searchParams.get('inline') === '1' && inlineOk) ? 'inline' : 'attachment';

  res.writeHead(200, {
    'content-type': mime,
    'content-length': st.size,
    'content-disposition': disposition + '; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(base),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  fs.createReadStream(abs).on('error', function () { try { res.destroy(); } catch (e) {} }).pipe(res);
}

function handleReveal(req, res) {
  readBody(req, 64 * 1024).then(function (body) {
    let rel = '';
    try { rel = String(JSON.parse(body).path || ''); } catch (e) {}
    let abs = rel ? path.resolve(WORKSPACE, rel) : WORKSPACE;
    if (!isInside(WORKSPACE, abs)) abs = WORKSPACE;
    if (!fs.existsSync(abs)) abs = WORKSPACE;
    const args = (rel && abs !== WORKSPACE) ? ['/select,' + abs] : [WORKSPACE];
    try {
      spawn('explorer.exe', args, { detached: true, stdio: 'ignore', windowsHide: false }).unref();
    } catch (e) {
      log('打开位置失败：' + e.message);
    }
    sendJson(res, 200, { ok: true });
  }).catch(function () {
    sendJson(res, 400, { error: '请求格式错误' });
  });
}

/* ---------------- settings ---------------- */

function handleAiProfilesGet(res) {
  const c = loadConfig();
  sendJson(res, 200, { profiles: c.profiles, activeProfileId: c.activeProfileId });
}

async function handleAiProfilesPost(req, res) {
  try {
    const body = JSON.parse(await readBody(req, 64 * 1024));
    const c = loadConfig();
    if (Array.isArray(body.profiles)) {
      c.profiles = body.profiles.map(normalizeProfile).filter(Boolean).slice(0, 10);
    }
    if (typeof body.activeProfileId === 'string') {
      c.activeProfileId = body.activeProfileId;
    }
    if (c.activeProfileId && !c.profiles.some(function (p) { return p.id === c.activeProfileId; })) {
      c.activeProfileId = '';
    }
    saveConfig(c);
    sendJson(res, 200, { ok: true, profiles: c.profiles, activeProfileId: c.activeProfileId });
  } catch (e) {
    sendJson(res, 400, { error: '请求格式错误' });
  }
}

function handleSettingsGet(res) {
  const c = loadConfig();
  sendJson(res, 200, {
    allowCommands: c.allowCommands,
    memoryEnabled: c.memoryEnabled,
    workspace: WORKSPACE,
  });
}

async function handleSettingsPost(req, res) {
  try {
    const body = JSON.parse(await readBody(req, 64 * 1024));
    const c = loadConfig();
    if (typeof body.allowCommands === 'boolean') c.allowCommands = body.allowCommands;
    if (typeof body.memoryEnabled === 'boolean') c.memoryEnabled = body.memoryEnabled;
    saveConfig(c);
    sendJson(res, 200, {
      ok: true,
      allowCommands: c.allowCommands,
      memoryEnabled: c.memoryEnabled,
    });
  } catch (e) {
    sendJson(res, 400, { error: '请求格式错误' });
  }
}

/* ---------------- static ---------------- */

function serveStatic(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch (e) {
    res.writeHead(400); res.end(); return;
  }
  if (pathname === '/') pathname = '/index.html';
  if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }

  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    res.writeHead(404); res.end('Not found'); return;
  }
  fs.readFile(filePath, function (err, data) {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(data);
  });
}

/* ---------------- server ---------------- */

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(MEMORY_FILE)) fs.writeFileSync(MEMORY_FILE, MEMORY_TEMPLATE, 'utf8');
if (!fs.existsSync(CONFIG_FILE)) saveConfig(defaultConfig());

server = http.createServer(function (req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { res.writeHead(400); res.end(); return; }
  const p = url.pathname;

  if (p === '/api/chat' && req.method === 'POST') { handleChat(req, res); return; }
  if (p === '/api/stop' && req.method === 'POST') { handleStop(req, res, url); return; }
  if (p === '/api/upload' && req.method === 'POST') { handleUpload(req, res, url); return; }
  if (p === '/api/transcribe' && req.method === 'POST') { handleTranscribe(req, res); return; }
  if (p === '/api/file' && req.method === 'GET') { handleFile(req, res, url); return; }
  if (p === '/api/reveal' && req.method === 'POST') { handleReveal(req, res); return; }
  if (p === '/api/conversations' && req.method === 'GET') { handleConversationsGet(res); return; }
  if (p === '/api/conversations' && req.method === 'POST') { handleConversationsPost(req, res); return; }
  if (p === '/api/import-terminal' && req.method === 'POST') { handleImportTerminal(req, res, url); return; }
  if (p === '/api/settings' && req.method === 'GET') { handleSettingsGet(res); return; }
  if (p === '/api/settings' && req.method === 'POST') { handleSettingsPost(req, res); return; }
  if (p === '/api/usage' && req.method === 'GET') { sendJson(res, 200, readUsage()); return; }
  if (p === '/api/ai-profiles' && req.method === 'GET') { handleAiProfilesGet(res); return; }
  if (p === '/api/ai-profiles' && req.method === 'POST') { handleAiProfilesPost(req, res); return; }

  if (p === '/api/ping') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end('{"ok":true}');
    return;
  }

  if (p === '/api/touch' && req.method === 'POST') {
    const id = url.searchParams.get('id');
    if (id) {
      clients.set(String(id).slice(0, 64), Date.now());
      anyClient = true;
    }
    res.writeHead(204); res.end();
    return;
  }

  if (p === '/api/bye') {
    const id = url.searchParams.get('id');
    if (id) clients.delete(String(id).slice(0, 64));
    res.writeHead(204); res.end();
    return;
  }

  if (p === '/api/shutdown' && req.method === 'POST') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end('{"ok":true}');
    setTimeout(function () { shutdown('用户点击退出'); }, 300);
    return;
  }

  if (req.method === 'GET') { serveStatic(req, res); return; }

  res.writeHead(404); res.end('Not found');
});

server.on('error', function (e) {
  if (e && e.code === 'EADDRINUSE') {
    log('端口被占用，可能已经有一个实例在运行。');
    process.exit(0);
  }
  log('服务器错误：' + (e && e.message));
  process.exit(1);
});

setInterval(function () {
  if (KEEP_ALIVE) return;
  const now = Date.now();
  clients.forEach(function (t, id) {
    if (now - t > 10 * 60 * 1000) clients.delete(id);
  });
  if (anyClient && clients.size === 0 && activeChats === 0) {
    shutdown('窗口已关闭');
  } else if (!anyClient && now - startedAt > 5 * 60 * 1000 && activeChats === 0) {
    shutdown('长时间没有打开窗口');
  }
}, 30 * 1000).unref();

server.listen(PORT, HOST, function () {
  log('已启动 http://' + HOST + ':' + PORT);
  log('工作区 ' + WORKSPACE + '，后台智能体 ' + CLAUDE_EXE);
  startWhisperServer();
});
