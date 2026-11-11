const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer().listen(0, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startUpstream(t, handler) {
  const upstream = http.createServer(handler);
  await new Promise((resolve) => upstream.listen(0, resolve));
  t.after(() => { upstream.closeAllConnections?.(); upstream.close(); });
  return upstream;
}

async function startServer(t, upstream, env = {}) {
  const port = await freePort();
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), DEEPSEEK_API_KEY: 'test', API_TOKEN: '', RATE_LIMIT: '',
      DEEPSEEK_URL: `http://127.0.0.1:${upstream.address().port}`, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => server.kill());
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (chunk) => { if (String(chunk).includes(`localhost:${port}`)) resolve(); });
    server.on('exit', () => reject(new Error('server exited during startup')));
  });
  return `http://127.0.0.1:${port}`;
}

const chatBody = JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'x' }] });
const post = (url, body, extra = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, ...extra });

test('/api/chat 超過每分鐘上限回 429 並附 Retry-After', async (t) => {
  const upstream = await startUpstream(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"choices":[{"message":{"content":"ok"}}]}');
  });
  const base = await startServer(t, upstream, { RATE_LIMIT_CHAT_PER_MIN: '2' });
  assert.equal((await post(`${base}/api/chat`, chatBody)).status, 200);
  assert.equal((await post(`${base}/api/chat`, chatBody)).status, 200);
  const limited = await post(`${base}/api/chat`, chatBody);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.match((await limited.json()).error.message, /每分鐘上限 2 次/);
  // 健康檢查不受限
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});

test('RATE_LIMIT=off 時不限制', async (t) => {
  const upstream = await startUpstream(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"choices":[{"message":{"content":"ok"}}]}');
  });
  const base = await startServer(t, upstream, { RATE_LIMIT: 'off', RATE_LIMIT_CHAT_PER_MIN: '1' });
  for (let i = 0; i < 3; i++) assert.equal((await post(`${base}/api/chat`, chatBody)).status, 200);
});

test('同時進行的請求超過上限回 429，結束後名額會釋放', async (t) => {
  const pending = [];
  const upstream = await startUpstream(t, (req, res) => { pending.push(res); });
  const base = await startServer(t, upstream, { RATE_LIMIT_CHAT_CONCURRENT: '1' });
  const first = post(`${base}/api/chat`, chatBody);
  while (pending.length < 1) await new Promise((r) => setTimeout(r, 20));
  const second = await post(`${base}/api/chat`, chatBody);
  assert.equal(second.status, 429);
  assert.match((await second.json()).error.message, /同時進行/);
  pending[0].writeHead(200, { 'Content-Type': 'application/json' });
  pending[0].end('{"choices":[{"message":{"content":"ok"}}]}');
  assert.equal((await first).status, 200);
  await (await first).text();
  await new Promise((r) => setTimeout(r, 50));
  const third = post(`${base}/api/chat`, chatBody);
  while (pending.length < 2) await new Promise((r) => setTimeout(r, 20));
  pending[1].writeHead(200, { 'Content-Type': 'application/json' });
  pending[1].end('{}');
  assert.equal((await third).status, 200);
});

test('DeepSeek 遲遲不回應時 /api/chat 回 504，而不是無限期掛著', async (t) => {
  const upstream = await startUpstream(t, () => { /* 永不回應 */ });
  const base = await startServer(t, upstream, { UPSTREAM_HEADER_TIMEOUT_MS: '300' });
  const started = Date.now();
  const res = await post(`${base}/api/chat`, chatBody);
  assert.equal(res.status, 504);
  assert.match((await res.json()).error.message, /timeout/);
  assert.ok(Date.now() - started < 5000);
});

test('角色分析：客戶端斷線後不再對 DeepSeek 送新請求，進行中的也被取消', async (t) => {
  let started = 0;
  let cancelled = 0;
  const upstream = await startUpstream(t, (req, res) => {
    started++;
    res.on('close', () => { if (!res.writableEnded) cancelled++; });
    // 不回應：模擬慢速分析
  });
  const base = await startServer(t, upstream);
  const paragraph = '他說：「走吧。」'.repeat(200);          // 約 1600 字，一段一個區塊
  const text = Array.from({ length: 12 }, () => paragraph).join('\n\n');
  const controller = new AbortController();
  const request = post(`${base}/api/analyze-roles`, JSON.stringify({ text }), { signal: controller.signal }).catch(() => null);
  while (started < 3) await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  await request;
  await new Promise((r) => setTimeout(r, 1500));       // 舊行為：這段時間會重試並繼續送後面的區塊
  assert.equal(started, 3, '斷線後不應再送出新的區塊或重試');
  assert.equal(cancelled, 3, '進行中的上游請求應被取消');
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});

test('大綱內容先跳脫再插入頁面，不會被當成 HTML 執行', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  const fn = (name) => {
    const start = app.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `找不到 ${name}`);
    let depth = 0;
    for (let i = app.indexOf('{', app.indexOf(')', start)); i < app.length; i++) {
      if (app[i] === '{') depth++;
      else if (app[i] === '}' && --depth === 0) return app.slice(start, i + 1);
    }
    throw new Error(`${name} 的大括號不成對`);
  };
  const ctx = { outlineContent: null };
  vm.createContext(ctx);
  vm.runInContext([fn('escapeHtml'), fn('renderOutlineSectionsHtml'), fn('displayOutline')].join('\n'), ctx);
  const evil = '<img src=x onerror=alert(1)>';
  const target = {};
  ctx.displayOutline(`【故事概述】\n${evil}\n【各章節大綱】\n第1章：${evil}\n摘要${evil}`, target);
  assert.doesNotMatch(target.innerHTML, /<img/);
  assert.match(target.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(target.innerHTML, /<div class="outline-chapter-title">第 1 章：&lt;img/);

  ctx.displayOutline(`═══════════ 第一集大綱 ═══════════\n${evil}`, target);
  assert.doesNotMatch(target.innerHTML, /<img/);
  ctx.displayOutline(evil, target);
  assert.doesNotMatch(target.innerHTML, /<img/);
});
