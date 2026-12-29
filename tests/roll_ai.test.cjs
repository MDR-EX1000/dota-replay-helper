'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const rollAi = require('../cloudfunctions/roll-ai/index.js');
const { handle, buildSystem, rateLimited, _resetHits } = rollAi;

function invokeHandle({ method = 'POST', headers = {}, ip = '198.51.100.10', body } = {}) {
  const req = new PassThrough();
  req.method = method;
  req.headers = { ...headers };
  req.socket = { remoteAddress: ip };

  let status = null;
  let resHeaders = {};
  const outChunks = [];
  let ended = false;

  const res = {
    writeHead(code, hdrs = {}) {
      status = code;
      resHeaders = { ...hdrs };
    },
    flushHeaders() {},
    write(chunk) {
      outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      ended = true;
    }
  };

  const promise = handle(req, res).then(() => {
    const raw = Buffer.concat(outChunks).toString('utf8');
    let parsed = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch (_) {
      parsed = null;
    }
    return { status, headers: resHeaders, raw, json: parsed, ended, reqDestroyed: req.destroyed };
  });

  setImmediate(() => {
    if (body !== undefined && body !== null) {
      if (Array.isArray(body)) {
        for (const chunk of body) {
          if (req.destroyed) return;
          req.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        }
      } else {
        req.write(Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
      }
    }
    if (!req.destroyed) req.end();
  });

  return promise;
}

test('requiring roll-ai exports helpers without opening a listening socket', () => {
  assert.equal(typeof handle, 'function');
  assert.equal(typeof buildSystem, 'function');
  assert.equal(typeof rateLimited, 'function');
  assert.equal(typeof _resetHits, 'function');

  const activeServers = process._getActiveHandles().filter(h => h instanceof net.Server);
  assert.equal(activeServers.length, 0);
});

test('buildSystem stays backward-compatible with legacy player payloads and includes R2/R6 rules', () => {
  const sys = buildSystem({
    players: [
      {
        name: 'Alice',
        rating: 1080.5,
        elo: 1050.2,
        perf: 1120.0,
        rel: 1060.4,
        role: '核心',
        kda: 4.1,
        gpm: 580,
        xpm: 740,
        mmr: 3600
      },
      {
        name: 'Bob',
        rating: 960.0,
        role: '酱油'
      }
    ],
    lineups: [
      {
        team_a: ['Alice', 'P2', 'P3', 'P4', 'P5'],
        team_b: ['Bob', 'P7', 'P8', 'P9', 'P10'],
        pa: 0.512,
        score: 97.6
      }
    ],
    adopted: {
      team_a: ['Alice', 'P2', 'P3', 'P4', 'P5'],
      team_b: ['Bob', 'P7', 'P8', 'P9', 'P10']
    }
  });

  assert.match(
    sys,
    /- Alice \| 综合分 1080\.5（Elo 1050\.2 \/ 表现分 1120 \/ 相对表现分 1060\.4） \| 核心 \| KDA 4\.1 \| GPM 580 \| XPM 740 \| MMR 3600/
  );
  assert.match(
    sys,
    /- Bob \| 综合分 960（Elo - \/ 表现分 - \/ 相对表现分 -） \| 酱油 \| KDA - \| GPM - \| XPM - \| MMR -/
  );
  assert.equal(sys.includes('核心率'), true); // Appears in R2 rule explanation, not in legacy player rows
  const aliceLine = sys.split('\n').find(l => l.startsWith('- Alice '));
  assert.equal(aliceLine.includes('核心率'), false);

  // R2 flex-fill & R6 rules
  assert.match(sys, /R2.*全能.*默认当酱油/);
  assert.match(sys, /固定核心较少的一队.*核心率.*全能补核心/);
  assert.match(sys, /有效核心数差必须 ≤ 1/);
  assert.match(sys, /R6.*综合分最低的 2 名尽量不要在同一队/);
});

test('buildSystem renders roleDisplay, flex, and coreRate when provided', () => {
  const sys = buildSystem({
    players: [
      {
        name: 'SwingCore',
        rating: 1035,
        elo: 1010,
        perf: 1060,
        rel: 1020,
        role: '核心',
        roleDisplay: '全能(偏核心)',
        flex: true,
        coreRate: '58%',
        kda: 3.5,
        gpm: 510,
        xpm: 680,
        mmr: 3200
      },
      {
        name: 'SwingEven',
        rating: 1000,
        elo: 1000,
        perf: 1000,
        rel: 1000,
        role: '核心',
        roleDisplay: '全能',
        flex: true,
        coreRate: '50%',
        kda: 3.0,
        gpm: 450,
        xpm: 600,
        mmr: '-'
      },
      {
        name: 'SwingSup',
        rating: 980,
        elo: 990,
        perf: 970,
        rel: 985,
        role: '酱油',
        roleDisplay: '全能(偏酱油)',
        flex: true,
        coreRate: '42%',
        kda: 2.7,
        gpm: 380,
        xpm: 530,
        mmr: 2800
      },
      {
        name: 'UnknownCoreRate',
        rating: 995,
        role: '酱油',
        roleDisplay: '酱油',
        flex: false,
        coreRate: '-'
      }
    ]
  });

  assert.match(sys, /- SwingCore \| .* \| 全能\(偏核心\) \| 核心率 58% \| KDA 3\.5/);
  assert.match(sys, /- SwingEven \| .* \| 全能 \| 核心率 50% \| KDA 3/);
  assert.match(sys, /- SwingSup \| .* \| 全能\(偏酱油\) \| 核心率 42% \| KDA 2\.7/);
  const unknownLine = sys.split('\n').find(l => l.startsWith('- UnknownCoreRate '));
  assert.equal(unknownLine.includes('核心率'), false);
});

test('buildSystem formats three ratingMode payloads (balanced, inhouse, ladder) and core_diff', () => {
  const sysBalanced = buildSystem({
    ratingMode: { key: 'balanced', label: '标准均衡', desc: '80% 胜负拟合(约150场对半) + 20% 多维单局表现' },
    players: [
      { name: 'Ace', rating: 1119.6, mmrPrior: 1100.0, bt: 1140.6, perf: 1035.7, role: '核心', mmr: 4500 }
    ],
    lineups: [
      { team_a: ['Ace', 'P2', 'P3', 'P4', 'P5'], team_b: ['P6', 'P7', 'P8', 'P9', 'P10'], pa: 0.505, score: 99.0, core_diff: 9.7 }
    ]
  });
  assert.match(sysBalanced, /当前启用评分版本：标准均衡/);
  assert.match(sysBalanced, /- Ace \| 综合分 1119\.6（MMR底 1100 \/ 胜负BT 1140\.6 \/ 多维表现 1035\.7）/);
  assert.match(sysBalanced, /核心差 9\.7/);

  const sysInhouse = buildSystem({
    ratingMode: { key: 'inhouse', label: '对黑实战', desc: '65% 胜负拟合(64场对半) + 35% 多维单局表现' },
    players: [
      { name: 'Ace', rating: 1127.2, mmrPrior: 1100.0, bt: 1176.4, perf: 1035.7, role: '核心', mmr: 4500 }
    ]
  });
  assert.match(sysInhouse, /当前启用评分版本：对黑实战/);
  assert.match(sysInhouse, /- Ace \| 综合分 1127\.2（MMR底 1100 \/ 胜负BT 1176\.4 \/ 多维表现 1035\.7）/);

  const sysLadder = buildSystem({
    ratingMode: { key: 'ladder', label: '天梯主导', desc: '90% 胜负拟合(约300场对半) + 10% 多维单局表现' },
    players: [
      { name: 'Ace', rating: 1108.7, mmrPrior: 1100.0, bt: 1116.8, perf: 1035.7, role: '核心', mmr: 4500 }
    ]
  });
  assert.match(sysLadder, /当前启用评分版本：天梯主导/);
  assert.match(sysLadder, /- Ace \| 综合分 1108\.7（MMR底 1100 \/ 胜负BT 1116\.8 \/ 多维表现 1035\.7）/);
});

test('rateLimited allows 10 requests in window, blocks the 11th, and expires after 60s', () => {
  _resetHits();
  const base = 1_700_000_000_000;
  for (let i = 0; i < 10; i++) {
    assert.equal(rateLimited('203.0.113.1', base + i * 100), false);
  }
  assert.equal(rateLimited('203.0.113.1', base + 5_000), true);

  // Other IPs are unaffected
  assert.equal(rateLimited('203.0.113.2', base + 5_000), false);

  // After RATE_WINDOW_MS (60_000ms) from the earliest timestamp, requests succeed again
  assert.equal(rateLimited('203.0.113.1', base + 60_000), false);
});

test('rateLimited evicts expired and oldest entries above 5000 IPs without resetting active rate-limited IP', () => {
  _resetHits();
  const t0 = 2_000_000_000_000;

  // Scenario A: 5000 old IPs expire before cleanup triggers above 5000
  for (let i = 0; i < 5000; i++) {
    assert.equal(rateLimited(`10.1.${Math.floor(i / 256)}.${i % 256}`, t0), false);
  }
  const t1 = t0 + 61_000;
  for (let i = 0; i < 10; i++) {
    assert.equal(rateLimited('192.0.2.99', t1 + i), false);
  }
  assert.equal(rateLimited('192.0.2.99', t1 + 20), true);

  // Scenario B: Within the SAME window, >5000 fresh distinct IPs arrive after '192.0.2.99' was blocked
  // Oldest non-blocked entries get evicted down to 5000, while '192.0.2.99' remains blocked!
  for (let i = 0; i < 5010; i++) {
    const a = Math.floor(i / 65536);
    const b = Math.floor((i % 65536) / 256);
    const c = i % 256;
    assert.equal(rateLimited(`172.${16 + a}.${b}.${c}`, t1 + 30), false);
  }
  assert.equal(rateLimited('192.0.2.99', t1 + 40), true);

  // Oldest single-hit key from the 5010 wave (i = 0) was evicted, so it still gets 10 fresh hits
  const evictedOldestIp = '172.16.0.0';
  for (let i = 0; i < 10; i++) {
    assert.equal(rateLimited(evictedOldestIp, t1 + 45 + i), false);
  }
  assert.equal(rateLimited(evictedOldestIp, t1 + 56), true);

  // Recent IP near the end of the 5010 wave was preserved (already had 1 hit -> 9 more allowed, 10th blocked)
  const recentIp = `172.16.${Math.floor(5009 / 256)}.${5009 % 256}`;
  for (let i = 0; i < 9; i++) {
    assert.equal(rateLimited(recentIp, t1 + 60 + i), false);
  }
  assert.equal(rateLimited(recentIp, t1 + 99), true);
});

test('GCE systemd entrypoint (node index.js) starts HTTP server when run as main module', async (t) => {
  const { spawn } = require('node:child_process');
  const http = require('node:http');
  const rollAiDir = path.join(__dirname, '..', 'cloudfunctions', 'roll-ai');
  const unit = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'systemd', 'dota-ai.service'), 'utf8');
  assert.ok(unit.includes('ExecStart=/usr/bin/node /opt/dota-inhouse/cloudfunctions/roll-ai/index.js'));

  // Find an available ephemeral port
  const freePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });

  const child = spawn(process.execPath, ['index.js'], {
    cwd: rollAiDir,
    env: { ...process.env, PORT: String(freePort) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => {
    try { child.kill(); } catch (_) {}
  });

  await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`timeout waiting for roll-ai listen: ${out}`)), 5000);
    child.stdout.on('data', chunk => {
      out += chunk.toString('utf8');
      if (out.includes(`roll-ai listening on ${freePort}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', code => {
      clearTimeout(timer);
      reject(new Error(`child exited early with code ${code}`));
    });
  });

  const statusCode = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: freePort, method: 'OPTIONS', path: '/' }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(statusCode, 204);
});

test('handle HTTP validation: OPTIONS 204, GET 405, missing key 500, invalid JSON 400, >64KB 413, messages 400/413, rate limit 429', async (t) => {
  const prevKey = process.env.DEEPSEEK_API_KEY;
  t.after(() => {
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevKey;
    _resetHits();
  });

  _resetHits();

  // 1. OPTIONS -> 204
  const optRes = await invokeHandle({ method: 'OPTIONS' });
  assert.equal(optRes.status, 204);
  assert.equal(optRes.raw, '');

  // 2. GET -> 405
  const getRes = await invokeHandle({ method: 'GET' });
  assert.equal(getRes.status, 405);
  assert.deepEqual(getRes.json, { error: '只支持 POST' });

  // 3. Missing DEEPSEEK_API_KEY -> 500
  delete process.env.DEEPSEEK_API_KEY;
  const noKeyRes = await invokeHandle({
    method: 'POST',
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })
  });
  assert.equal(noKeyRes.status, 500);
  assert.deepEqual(noKeyRes.json, { error: 'AI 服务未配置 DEEPSEEK_API_KEY' });

  process.env.DEEPSEEK_API_KEY = 'test-secret-key';

  // 4. Invalid JSON -> 400
  const badJsonRes = await invokeHandle({
    method: 'POST',
    ip: '198.51.100.1',
    body: '{not valid json'
  });
  assert.equal(badJsonRes.status, 400);
  assert.deepEqual(badJsonRes.json, { error: '请求 JSON 无效' });

  // 5. >64KB body -> 413
  const hugeBody = Buffer.alloc(64 * 1024 + 128, 'x');
  const bigRes = await invokeHandle({
    method: 'POST',
    ip: '198.51.100.2',
    body: hugeBody
  });
  assert.equal(bigRes.status, 413);
  assert.deepEqual(bigRes.json, { error: '请求内容过大' });
  assert.equal(bigRes.reqDestroyed, true);

  // 6. Empty / missing messages -> 400
  const emptyMsgRes = await invokeHandle({
    method: 'POST',
    ip: '198.51.100.3',
    body: JSON.stringify({ messages: [] })
  });
  assert.equal(emptyMsgRes.status, 400);
  assert.deepEqual(emptyMsgRes.json, { error: '缺少 messages' });

  // 7. Excessive messages (>24) -> 413
  const tooManyMsgs = Array.from({ length: 25 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `msg-${i}`
  }));
  const excessiveRes = await invokeHandle({
    method: 'POST',
    ip: '198.51.100.4',
    body: JSON.stringify({ messages: tooManyMsgs })
  });
  assert.equal(excessiveRes.status, 413);
  assert.deepEqual(excessiveRes.json, { error: '对话过长，请重新开始' });

  // 8. Rate-limited -> 429 on 11th request from same X-Forwarded-For IP
  for (let i = 0; i < 10; i++) {
    const r = await invokeHandle({
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.77, 10.0.0.1' },
      body: JSON.stringify({ messages: [] }) // consumes rate-limit token before payload validation
    });
    assert.equal(r.status, 400);
  }
  const limitedRes = await invokeHandle({
    method: 'POST',
    headers: { 'x-forwarded-for': '203.0.113.77, 10.0.0.1' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] })
  });
  assert.equal(limitedRes.status, 429);
  assert.deepEqual(limitedRes.json, { error: '请求过于频繁，请稍后再试' });
});

test('handle forwards valid non-streaming POST to DeepSeek and returns content', async (t) => {
  const prevKey = process.env.DEEPSEEK_API_KEY;
  const prevFetch = global.fetch;
  t.after(() => {
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevKey;
    global.fetch = prevFetch;
    _resetHits();
  });

  _resetHits();
  process.env.DEEPSEEK_API_KEY = 'test-secret-key';

  let capturedBody = null;
  global.fetch = async (_url, opts) => {
    capturedBody = JSON.parse(opts.body);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          content: [{ type: 'text', text: '建议微调方案如下' }],
          stop_reason: 'end_turn'
        };
      }
    };
  };

  const res = await invokeHandle({
    method: 'POST',
    ip: '198.51.100.88',
    body: JSON.stringify({
      messages: [{ role: 'user', content: '怎么调更平衡？' }],
      context: {
        players: [{ name: 'P1', rating: 1050, role: '核心', roleDisplay: '全能(偏核心)', flex: true, coreRate: '55%' }]
      }
    })
  });

  assert.equal(res.status, 200);
  assert.deepEqual(res.json, {
    content: [{ type: 'text', text: '建议微调方案如下' }],
    stop_reason: 'end_turn'
  });
  assert.match(capturedBody.system, /全能\(偏核心\) \| 核心率 55%/);
});

test('upload_service/server.js maps unknown radiant_win to null winner while keeping CONFIG_FILES intact', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'upload_service', 'server.js'), 'utf8');
  assert.equal(
    src.includes("winner: data.radiant_win === true ? 'radiant' : (data.radiant_win === false ? 'dire' : null)"),
    true
  );
  assert.equal(src.includes("winner: data.radiant_win ? 'radiant' : 'dire'"), false);
});
