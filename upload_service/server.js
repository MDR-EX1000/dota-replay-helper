'use strict';

/**
 * Dota 2 对黑助手 —— 录像上传 + 解析 + 自动发布服务
 *
 * 运行环境：GCE 本地服务（Node.js + Python 3 + Linux 解析器）
 *
 * 接口：
 *   GET  /health
 *   POST /upload   分片上传（header 携带 uploadId / index / total / name / 口令）
 *   POST /parse    开始解析（JSON: {uploadId}）
 *   GET  /status   查询任务（?jobId=）
 *
 * 流程：分片落盘 → 合并校验 → parse → 校验练习赛 → 统计/生成网页
 *       → 写入本地 state 并重建 docs → 删除录像
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = process.env.APP_ROOT || path.resolve(__dirname, '..');
const JSON_DIR = path.join(ROOT, 'json');
const STATE_DIR = path.join(ROOT, 'state');
const TMP_DIR = process.env.TMP_DIR || '/tmp/replay-uploads';
const MAX_FILE_BYTES = 300 * 1024 * 1024;
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_CHUNKS = 100;
const MIN_DEM_BYTES = 5 * 1024 * 1024;
const UPLOAD_TTL_MS = 3 * 60 * 60 * 1000;
const JOB_TTL_MS = 2 * 60 * 60 * 1000;

const DOMAIN = JSON.parse(fs.readFileSync(path.join(ROOT, 'gcp.json'), 'utf8')).site_url;
const UPLOAD_CODE = process.env.UPLOAD_CODE || '';
if (!UPLOAD_CODE) throw new Error('未配置 UPLOAD_CODE');
const PARSE_BIN = process.env.PARSE_BIN || path.join(ROOT, 'mantatool', 'parse');
const PYTHON_BIN = process.env.PYTHON_BIN || 'python3';
const uploads = new Map(); // uploadId -> { dir, name, total, received:Set, createdAt }
const jobs = new Map(); // jobId -> job
const jobQueue = [];
let jobRunning = false;
// 参与页面生成的配置（与 gce_publish.py 的 CONFIG_FILES 保持一致）
const CONFIG_FILES = [
  'aliases.json',
  'legacy_identities.json',
  'roles.json',
  'baselines.json',
  'mmr.json',
  'hero_names_zh.json',
  'ability_names_zh.json',
  'item_names_zh.json',
  'item_aliases.json',
  'item_ids.json',
  'item_costs.json',
];

// The SSH publisher and Python upload publisher use these same configuration files.
function ready() {
  try {
    const index = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'index.json')));
    const hash = crypto.createHash('sha256');
    for (const name of CONFIG_FILES) {
      hash.update(name);
      const file = path.join(ROOT, name);
      if (fs.existsSync(file)) hash.update(fs.readFileSync(file));
    }
    fs.accessSync(PARSE_BIN, fs.constants.X_OK);
    return index.config_hash === hash.digest('hex') && index.ids.length > 0
      && JSON.stringify(index.ids.map(String).sort()) === JSON.stringify(listMatchIds())
      && fs.statSync(PARSE_BIN).isFile()
      && ['docs', 'docs/data', 'json', 'state'].every(dir => {
        fs.accessSync(path.join(ROOT, dir), fs.constants.W_OK);
        return true;
      });
  } catch { return false; }
}

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (buf) => {
      size += buf.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd || ROOT,
      env: { PATH: process.env.PATH, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1',
        ...(opts.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
    }, opts.timeout || 120000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out, err: err + e.message });
    });
  });
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// Nginx replaces X-Real-IP with the peer IP. Limit failed attempts across all POST routes.
const failures = new Map();
function authorize(req, res) {
  const ip = req.headers['x-real-ip'] || req.socket.remoteAddress;
  const now = Date.now();
  const entry = failures.get(ip);
  if (entry && entry.until > now && entry.count >= 6) {
    json(res, 429, { error: '口令错误次数过多，请稍后再试' });
    return false;
  }
  if (safeEqual(req.headers['x-upload-code'] || '', UPLOAD_CODE)) {
    failures.delete(ip);
    return true;
  }
  if (entry && entry.until > now) entry.count++;
  else {
    if (failures.size >= 4096) failures.delete(failures.keys().next().value);
    failures.set(ip, { count: 1, until: now + 60000 });
  }
  json(res, 401, { error: '口令错误' });
  return false;
}

function listMatchIds() {
  try {
    return fs.readdirSync(JSON_DIR)
      .filter((f) => /^match_\d+\.json$/.test(f))
      .map((f) => f.slice(6, -5))
      .sort();
  } catch (_) {
    return [];
  }
}

function cleanupUploads() {
  const now = Date.now();
  for (const [id, u] of uploads) {
    if (!u.locked && now - u.createdAt > UPLOAD_TTL_MS) {
      fs.rm(u.dir, { recursive: true, force: true }, () => {});
      uploads.delete(id);
    }
  }
  for (const [id, j] of jobs) {
    if (now - j.createdAt > JOB_TTL_MS && j.state !== 'running' && j.state !== 'queued') {
      jobs.delete(id);
    }
  }
}

function createJob(uploadId, force) {
  const job = {
    id: crypto.randomBytes(9).toString('hex'),
    uploadId,
    force: Boolean(force),
    state: 'queued',
    stage: '排队中',
    message: '',
    createdAt: Date.now(),
    result: null,
  };
  jobs.set(job.id, job);
  jobQueue.push(job);
  setImmediate(runQueue);
  return job;
}

async function runQueue() {
  if (jobRunning) return;
  const job = jobQueue.shift();
  if (!job) return;
  jobRunning = true;
  job.state = 'running';
  try {
    await processJob(job);
  } catch (err) {
    job.state = 'error';
    job.message = err.message || String(err);
    console.error('任务失败', job.id, err);
  } finally {
    const upload = uploads.get(job.uploadId);
    if (upload) {
      uploads.delete(job.uploadId);
      fs.rm(upload.dir, { recursive: true, force: true }, () => {});
    }
    jobRunning = false;
    setImmediate(runQueue);
  }
}

function stage(job, text) {
  job.stage = text;
  console.log(`[${job.id}] ${text}`);
}

async function processJob(job) {
  const upload = uploads.get(job.uploadId);
  if (!upload) throw new Error('上传任务不存在或已过期');

  if (!ready()) throw new Error('发布数据或目录未就绪');

  const matchId = upload.name.replace(/\.dem$/i, '');
  const demPath = path.join(upload.dir, 'upload.dem');

  // 按比赛 ID 去重：已解析过的直接跳过（重新解析需显式 force）
  if (!job.force && listMatchIds().includes(matchId)) {
    fs.rm(upload.dir, { recursive: true, force: true }, () => {});
    uploads.delete(job.uploadId);
    job.state = 'done';
    job.stage = '已存在，跳过';
    job.result = {
      matchId,
      skipped: true,
      matchCount: listMatchIds().length,
      url: DOMAIN,
      page: DOMAIN ? DOMAIN.replace(/\/?$/, '/') + '?v=' + Date.now() : '',
    };
    job.message = `比赛 ${matchId} 已存在（按 ID 去重），已跳过`;
    return;
  }

  stage(job, '合并分片');
  const out = await fsp.open(demPath, 'wx', 0o600);
  try {
    for (let i = 0; i < upload.total; i++) {
      const chunk = await fsp.readFile(path.join(upload.dir, 'chunk_' + i + '.bin'));
      await out.writeFile(chunk);
    }
  } finally { await out.close(); }

  const stat = await fsp.stat(demPath);
  if (stat.size < MIN_DEM_BYTES) throw new Error('录像文件太小，可能上传不完整');
  if (stat.size > MAX_FILE_BYTES) throw new Error('录像文件超过大小限制');
  const head = Buffer.alloc(8);
  const fd = await fsp.open(demPath, 'r');
  await fd.read(head, 0, 8, 0);
  await fd.close();
  if (head.toString('latin1') !== 'PBDEMS2\0') {
    throw new Error('不是有效的 Dota 2 录像（PBDEMS2）');
  }

  stage(job, '解析录像（通常需要一两分钟）');
  // A failed or incorrectly named replay must never overwrite an existing game.
  const jsonPath = path.join(upload.dir, 'match_' + matchId + '.json');
  const parsed = await run(PARSE_BIN, ['--out', upload.dir, '--no-raw', demPath], { timeout: 300000 });
  if (parsed.code !== 0 || !fs.existsSync(jsonPath)) {
    throw new Error('解析失败，请核对录像和文件名中的比赛 ID');
  }

  const data = JSON.parse(await fsp.readFile(jsonPath, 'utf8'));
  const lobby = data.lobby_type;
  const players = (data.players || []).length;
  const duration = data.duration || 0;
  if (String(data.match_id) !== matchId || lobby !== 1 || players !== 10 || duration <= 0) {
    throw new Error('不是有效的 10 人练习赛，或比赛 ID 与文件名不符');
  }
  stage(job, '校验、生成统计并发布网页');
  const result = await run('flock', ['-w', '60', path.join(STATE_DIR, '.publish.lock'),
    PYTHON_BIN, path.join(ROOT, 'gce_publish.py'), jsonPath, ...(job.force ? ['--force'] : [])],
    { timeout: 280000, env: { STEAM_WEB_API_KEY: process.env.STEAM_WEB_API_KEY || '' } });
  if (result.code !== 0) {
    console.error('发布失败', result.err.slice(-500));
    throw new Error('未通过发布检查，请联系管理员');
  }

  const matchCount = listMatchIds().length;
  job.state = 'done';
  job.stage = '完成';
  job.result = {
    matchId,
    duration,
    players,
    matchCount,
    winner: data.radiant_win === true ? 'radiant' : (data.radiant_win === false ? 'dire' : null),
    url: DOMAIN,
    page: DOMAIN ? DOMAIN.replace(/\/?$/, '/') + '?v=' + Date.now() : '',
  };
  job.message = `已解析并发布：比赛 ${matchId}，当前共 ${matchCount} 场`;
}

/* ------------------------------------------------------------------ */
/* HTTP 路由                                                           */
/* ------------------------------------------------------------------ */

async function handleUpload(req, res) {

  const uploadId = String(req.headers['x-upload-id'] || '');
  const index = Number(req.headers['x-chunk-index']);
  const total = Number(req.headers['x-chunk-total']);
  const name = String(req.headers['x-file-name'] || '');

  if (!/^[a-f0-9]{16,40}$/i.test(uploadId)) return json(res, 400, { error: 'uploadId 无效' });
  if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || total > MAX_CHUNKS) {
    return json(res, 400, { error: '分片参数无效' });
  }
  if (index < 0 || index >= total) return json(res, 400, { error: '分片序号无效' });
  if (!/^\d{7,12}\.dem$/i.test(name)) {
    return json(res, 400, { error: '文件名必须是比赛 ID，例如 9061520546.dem' });
  }

  if (index === 0 && !ready()) return json(res, 503, { error: '服务未就绪，请稍后重试' });

  // 第一片就检查 ID 是否已存在，避免白传 100MB（force 时跳过）
  const force = req.headers['x-force'] === '1';
  if (!force && index === 0 && !uploads.has(uploadId)) {
    const matchId = name.replace(/\.dem$/i, '');
    if (listMatchIds().includes(matchId)) {
      return json(res, 409, {
        error: `比赛 ${matchId} 已存在（按 ID 去重），无需重复上传`,
        code: 'EXISTS',
      });
    }
  }

  const body = await readBody(req, MAX_CHUNK_BYTES);
  if (!body.length) return json(res, 400, { error: '分片为空' });

  let upload = uploads.get(uploadId);
  if (!upload) {
    if (uploads.size >= 6) return json(res, 429, { error: '上传队列已满，请稍后重试' });
    fs.mkdirSync(TMP_DIR, { recursive: true, mode: 0o700 });
    const dir = fs.mkdtempSync(path.join(TMP_DIR, 'dem-'));
    upload = { dir, name, total, received: new Set(), sizes: new Map(), createdAt: Date.now() };
    uploads.set(uploadId, upload);
  }
  if (upload.locked || upload.name !== name || upload.total !== total) {
    return json(res, 409, { error: '上传参数不一致或任务已启动' });
  }
  upload.sizes.set(index, body.length);
  if ([...upload.sizes.values()].reduce((a, b) => a + b, 0) > MAX_FILE_BYTES) {
    return json(res, 413, { error: '录像超过大小限制' });
  }
  upload.locked = true;
  try {
    await fsp.writeFile(path.join(upload.dir, 'chunk_' + index + '.bin'), body);
  } finally { upload.locked = false; }
  upload.received.add(index);

  return json(res, 200, {
    received: upload.received.size,
    total,
    complete: upload.received.size === total,
  });
}

async function handleParse(req, res) {
  const body = await readBody(req, 64 * 1024);
  let payload = {};
  try {
    payload = JSON.parse(body.toString('utf8') || '{}');
  } catch (_) {
    return json(res, 400, { error: '请求格式错误' });
  }
  const uploadId = String(payload.uploadId || '');
  const upload = uploads.get(uploadId);
  if (!upload) return json(res, 404, { error: '上传任务不存在或已过期' });
  if (upload.received.size !== upload.total) {
    return json(res, 400, { error: `分片未上传完整（${upload.received.size}/${upload.total}）` });
  }

  if (upload.locked) return json(res, 409, { error: '任务已启动' });
  upload.locked = true;
  const job = createJob(uploadId, payload.force === true);
  return json(res, 202, { jobId: job.id });
}

async function handleCheck(req, res) {
  const body = await readBody(req, 64 * 1024);
  let payload = {};
  try {
    payload = JSON.parse(body.toString('utf8') || '{}');
  } catch (_) {
    return json(res, 400, { error: '请求格式错误' });
  }
  const matchId = String(payload.matchId || '');
  if (!/^\d{7,12}$/.test(matchId)) return json(res, 400, { error: '比赛 ID 无效' });
  const ids = listMatchIds();
  return json(res, 200, { exists: ids.includes(matchId), matchCount: ids.length });
}

async function handleCancel(req, res) {
  const body = await readBody(req, 64 * 1024);
  let payload = {};
  try {
    payload = JSON.parse(body.toString('utf8') || '{}');
  } catch (_) {
    return json(res, 400, { error: '请求格式错误' });
  }
  const uploadId = String(payload.uploadId || '');
  const running = [...jobs.values()].find(
    (j) => j.uploadId === uploadId && (j.state === 'running' || j.state === 'queued')
  );
  if (running) return json(res, 409, { error: '已开始解析，无法取消' });
  const upload = uploads.get(uploadId);
  if (!upload) return json(res, 200, { ok: true });
  fs.rm(upload.dir, { recursive: true, force: true }, () => {});
  uploads.delete(uploadId);
  return json(res, 200, { ok: true });
}

function handleStatus(res, url) {
  const jobId = url.searchParams.get('jobId') || '';
  const job = jobs.get(jobId);
  if (!job) return json(res, 404, { error: '任务不存在' });
  return json(res, 200, {
    state: job.state,
    stage: job.stage,
    message: job.message,
    result: job.result,
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/health') {
      const ok = ready();
      return json(res, ok ? 200 : 503, {
        ok, matches: listMatchIds().length, maxBytes: MAX_FILE_BYTES, chunkBytes: MAX_CHUNK_BYTES,
      });
    }
    if (req.method === 'POST' && !authorize(req, res)) return;
    if (req.method === 'POST' && url.pathname === '/upload') {
      return await handleUpload(req, res);
    }
    if (req.method === 'POST' && url.pathname === '/parse') {
      return await handleParse(req, res);
    }
    if (req.method === 'POST' && url.pathname === '/check') {
      return await handleCheck(req, res);
    }
    if (req.method === 'POST' && url.pathname === '/cancel') {
      return await handleCancel(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      return handleStatus(res, url);
    }
    return json(res, 404, { error: 'not found' });
  } catch (err) {
    console.error('请求处理失败', err);
    return json(res, 500, { error: '内部错误' });
  }
});

setInterval(cleanupUploads, 10 * 60 * 1000).unref();

const PORT = Number(process.env.PORT || 8099);
server.listen(PORT, '127.0.0.1', () => {
  console.log('upload service listening on 127.0.0.1:' + PORT, listMatchIds().length, 'matches');
});
