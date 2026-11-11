/* ============================================================
   AI 小說工坊 — 後端伺服器
   - 提供前端靜態檔（public/）
   - /api/chat：代理 DeepSeek Chat Completions，金鑰只保管於後端環境變數
   - 完整轉發串流（SSE）與非串流回應
   ============================================================ */

require('dotenv').config();
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const express = require('express');
const { Readable, pipeline } = require('stream');
const { synthesizeEdgeTts, RECOMMENDED_VOICES } = require('./lib/edge-tts');
const { analyzeDialogueRoles, splitTextIntoBlocks } = require('./lib/analyze-roles');

const app = express();
const PORT = process.env.PORT || 3000;
const DEEPSEEK_URL = process.env.DEEPSEEK_URL || 'https://api.deepseek.com/chat/completions';
const MAX_CHAT_OUTPUT_TOKENS = 16384; // 與前端 doDeepSeekRequest 的上限一致

// 故事 prompt 可能很長，放寬 JSON body 上限
app.use(express.json({ limit: '8mb' }));

/**
 * 選用的 API 保護：設定 API_TOKEN 環境變數後，
 * 所有 /api/*（health 除外）須帶 X-Api-Token 或 ?token= 才能使用。
 * 未設定時行為不變（本機使用免設定）。
 */
const API_TOKEN = (process.env.API_TOKEN || '').trim();
app.use('/api', (req, res, next) => {
  if (!API_TOKEN || req.path === '/health') return next();
  const provided = req.get('x-api-token') || req.query.token;
  if (tokenMatches(provided, API_TOKEN)) return next();
  res.status(401).json({ error: '未授權：缺少或錯誤的 API token' });
});

function tokenMatches(provided, expected) {
  if (typeof provided !== 'string') return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * 簡易用量保護（記憶體內、以來源 IP 計）：金鑰在後端，任何連得到這台伺服器的人都能花它，
 * 所以對會產生費用的端點限制「每分鐘次數」與「同時進行數」。
 * 環境變數可調；RATE_LIMIT=off 可整個關閉。
 */
const RATE_LIMIT_ENABLED = String(process.env.RATE_LIMIT || '').toLowerCase() !== 'off';
function envInt(name, dflt) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}
function createLimiter(name, { perMinute, concurrent }) {
  const hits = new Map(); // ip -> { windowStart, count, active }
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [ip, e] of hits) {
      if (e.active === 0 && now - e.windowStart > 120000) hits.delete(ip);
    }
  }, 60000);
  sweep.unref();
  return (req, res, next) => {
    if (!RATE_LIMIT_ENABLED) return next();
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    let e = hits.get(ip);
    if (!e) { e = { windowStart: now, count: 0, active: 0 }; hits.set(ip, e); }
    if (now - e.windowStart >= 60000) { e.windowStart = now; e.count = 0; }
    if (e.count >= perMinute) {
      const retry = Math.max(1, Math.ceil((e.windowStart + 60000 - now) / 1000));
      res.setHeader('Retry-After', String(retry));
      return res.status(429).json({ error: { message: `請求過於頻繁（${name} 每分鐘上限 ${perMinute} 次），請 ${retry} 秒後再試` } });
    }
    if (e.active >= concurrent) {
      res.setHeader('Retry-After', '2');
      return res.status(429).json({ error: { message: `同時進行的請求過多（${name} 上限 ${concurrent} 個），請稍後再試` } });
    }
    e.count++;
    e.active++;
    let released = false;
    const release = () => { if (!released) { released = true; e.active--; } };
    res.on('finish', release);
    res.on('close', release);
    next();
  };
}
const limitChat = createLimiter('生成', { perMinute: envInt('RATE_LIMIT_CHAT_PER_MIN', 60), concurrent: envInt('RATE_LIMIT_CHAT_CONCURRENT', 6) });
const limitTts = createLimiter('朗讀', { perMinute: envInt('RATE_LIMIT_TTS_PER_MIN', 300), concurrent: envInt('RATE_LIMIT_TTS_CONCURRENT', 6) });
const limitAnalyze = createLimiter('角色分析', { perMinute: envInt('RATE_LIMIT_ANALYZE_PER_MIN', 20), concurrent: envInt('RATE_LIMIT_ANALYZE_CONCURRENT', 2) });

/** 等 DeepSeek 回應開頭的上限；逾時就回 504，不讓連線無限期掛著 */
const UPSTREAM_HEADER_TIMEOUT_MS = envInt('UPSTREAM_HEADER_TIMEOUT_MS', 300000);

/** 統一錯誤回應：細節記在伺服器日誌，不外洩給客戶端 */
function sendServerError(res, status, publicMessage, err) {
  if (err) console.error(`[server] ${publicMessage}:`, err.message || err);
  res.status(status).json({ error: publicMessage });
}

// 根目錄 = AI 小說工坊；/reader/ = 小說閱讀站
const ROOT = __dirname;
const NOVELS_DIR = path.join(ROOT, 'novels');
const READER_DIR = path.join(ROOT, 'reader');
const PUBLIC_DIR = path.join(__dirname, 'public');

app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.get('/index.html', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.get('/reader', (req, res, next) => {
  // 非嚴格路由下 '/reader' 也會匹配 '/reader/'，需排除以免無限轉址
  if (req.path === '/reader') return res.redirect('/reader/');
  return next();
});

app.get('/reader/', (req, res) => {
  res.sendFile(path.join(READER_DIR, 'index.html'));
});

app.use('/reader', express.static(READER_DIR, {
  setHeaders(res, filePath) {
    if (/\.(html|js|css|webmanifest)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  },
}));

app.get('/workshop', (req, res) => {
  res.redirect('/');
});

app.get('/workshop/', (req, res) => {
  res.redirect('/');
});

app.get('/edge-tts-speech.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(PUBLIC_DIR, 'js', 'edge-tts-speech.js'));
});

app.use('/novels', express.static(NOVELS_DIR));

app.get('/api/novels', (req, res) => {
  try {
    const manifestPath = path.join(NOVELS_DIR, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      const data = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      return res.json(data);
    }
    if (!fs.existsSync(NOVELS_DIR)) {
      return res.json({ novels: [] });
    }
    const files = fs.readdirSync(NOVELS_DIR).filter((f) => f.endsWith('.txt'));
    res.json({
      novels: files.map((f) => ({
        id: f.replace(/\.txt$/i, ''),
        title: f.replace(/\.txt$/i, ''),
        file: f,
      })),
    });
  } catch (err) {
    sendServerError(res, 500, '讀取書庫失敗', err);
  }
});

// 根目錄 index.html 為舊版備份；首頁統一由 public/index.html 提供
app.use(express.static(PUBLIC_DIR, {
  setHeaders(res, filePath) {
    if (/\.(html|js|css|webmanifest)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  },
}));

/**
 * DeepSeek 代理端點
 * 前端送來的 body 與直接呼叫 DeepSeek 相同（model / messages / stream …），
 * 這裡只負責補上 Authorization 金鑰並原樣轉發回應。
 */
app.post('/api/chat', limitChat, async (req, res) => {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error: { message: '伺服器尚未設定 DEEPSEEK_API_KEY 環境變數，請聯絡管理員。' },
    });
  }
  if (!Array.isArray(req.body?.messages) || req.body.messages.length === 0) {
    return res.status(400).json({ error: { message: '請求格式錯誤：缺少 messages' } });
  }
  // 代理只服務本工坊：限定 DeepSeek 模型並限制單次輸出上限，避免金鑰被任意請求耗用
  if (typeof req.body.model !== 'string' || !/^deepseek-[a-z0-9.-]+$/i.test(req.body.model)) {
    return res.status(400).json({ error: { message: '請求格式錯誤：不支援的模型' } });
  }
  const maxTokens = Number(req.body.max_tokens);
  if (req.body.max_tokens !== undefined && (!Number.isFinite(maxTokens) || maxTokens < 1)) {
    return res.status(400).json({ error: { message: '請求格式錯誤：max_tokens 無效' } });
  }
  if (maxTokens > MAX_CHAT_OUTPUT_TOKENS) req.body.max_tokens = MAX_CHAT_OUTPUT_TOKENS;

  // 客戶端中斷（按下「停止生成」或關閉分頁）時，連帶中止上游請求
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  let headerTimedOut = false;
  const headerTimer = setTimeout(() => { headerTimedOut = true; controller.abort(); }, UPSTREAM_HEADER_TIMEOUT_MS);

  let upstream;
  try {
    upstream = await fetch(DEEPSEEK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(req.body || {}),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(headerTimer);
    if (headerTimedOut) {
      console.error('[server] DeepSeek 回應逾時');
      if (!res.headersSent && !res.destroyed) {
        res.status(504).json({ error: { message: 'DeepSeek 回應逾時（timeout），請稍後再試' } });
      }
      return;
    }
    if (controller.signal.aborted) return; // 客戶端已斷線
    console.error('[server] 無法連線至 DeepSeek:', err?.message || err);
    return res.status(502).json({
      error: { message: '無法連線至 DeepSeek，請稍後再試' },
    });
  }

  clearTimeout(headerTimer);

  // 轉發狀態碼與內容型別（保留 SSE 的 text/event-stream）
  res.status(upstream.status);
  const contentType = upstream.headers.get('content-type');
  if (contentType) res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no'); // 避免反向代理緩衝串流

  if (!upstream.body) {
    return res.end();
  }

  // 將上游的 Web ReadableStream 串接到 Express 回應。
  // 用 pipeline 接住串流錯誤：客戶端停止生成時上游會丟 AbortError，未處理會讓整個伺服器結束。
  try {
    pipeline(Readable.fromWeb(upstream.body), res, (err) => {
      if (err && !controller.signal.aborted && err.name !== 'AbortError') {
        console.error('[server] 轉發 DeepSeek 回應中斷:', err.message || err);
      }
    });
  } catch (err) {
    if (!res.headersSent) res.status(502);
    res.end();
  }
});

// 健康檢查
app.get('/api/health', (req, res) => {
  res.json({ ok: true, keyConfigured: Boolean(process.env.DEEPSEEK_API_KEY) });
});

/** Edge 神經語音：語音清單 */
app.get('/api/tts/voices', (req, res) => {
  res.json({ voices: RECOMMENDED_VOICES });
});

/** voice/style 白名單，避免任意字串注入 SSML 屬性 */
const VALID_VOICE_IDS = new Set(RECOMMENDED_VOICES.map((v) => v.id));
const VALID_STYLE_RE = /^[a-z][a-z-]{0,39}$/;

function sanitizeTtsOptions({ voice, style, rate, pitch }) {
  const clampNum = (v, min, max, dflt) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
  };
  return {
    voice: VALID_VOICE_IDS.has(voice) ? voice : 'zh-CN-YunjianNeural',
    style: (typeof style === 'string' && VALID_STYLE_RE.test(style)) ? style : 'general',
    rate: clampNum(rate, 0.5, 2, 1),
    pitch: clampNum(pitch, 0.5, 2, 1)
  };
}

/** Edge 神經語音：合成 MP3（依情緒風格、語速、音調） */
app.post('/api/tts', limitTts, async (req, res) => {
  const { text, voice, style, rate, pitch } = req.body || {};
  const trimmed = String(text || '').trim();
  if (!trimmed) {
    return res.status(400).json({ error: '缺少可朗讀的文字' });
  }
  if (trimmed.length > 5000) {
    return res.status(400).json({ error: '單段文字過長（上限 5000 字），請縮短朗讀範圍' });
  }

  try {
    const audio = await synthesizeEdgeTts(trimmed, sanitizeTtsOptions({ voice, style, rate, pitch }));
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.send(audio);
  } catch (err) {
    sendServerError(res, 502, 'Edge 語音合成失敗，請稍後再試', err);
  }
});

function validateAnalyzeRolesText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return { error: '缺少可分析的文字' };
  if (trimmed.length > 50000) return { error: '文字過長（上限 50000 字）' };
  return { text: trimmed };
}

function writeSse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

/** DeepSeek 角色／情緒分析（供 Edge 多角色朗讀） */
app.post('/api/analyze-roles', limitAnalyze, async (req, res) => {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: '伺服器尚未設定 DEEPSEEK_API_KEY，無法分析角色語音' });
  }
  const validated = validateAnalyzeRolesText(req.body?.text);
  if (validated.error) {
    return res.status(400).json({ error: validated.error });
  }
  // 客戶端斷線就中止分析，不再繼續對 DeepSeek 送請求
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  try {
    const { segments, usage, degradedBlocks } = await analyzeDialogueRoles(apiKey, validated.text, undefined, controller.signal);
    res.json({ ok: true, segments, usage, degradedBlocks });
  } catch (err) {
    if (controller.signal.aborted) return;
    sendServerError(res, 502, '角色分析失敗，請稍後再試', err);
  }
});

/** 角色分析 SSE 串流（回報區塊進度 done/total） */
app.post('/api/analyze-roles/stream', limitAnalyze, async (req, res) => {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: '伺服器尚未設定 DEEPSEEK_API_KEY，無法分析角色語音' });
  }
  const validated = validateAnalyzeRolesText(req.body?.text);
  if (validated.error) {
    return res.status(400).json({ error: validated.error });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const blocks = splitTextIntoBlocks(validated.text, 1800);

  const send = (payload) => {
    if (res.writableEnded) return;
    try {
      writeSse(res, payload);
    } catch {
      /* client disconnected */
    }
  };

  send({ type: 'start', total: blocks.length });

  // 客戶端斷線就中止分析，不再繼續對 DeepSeek 送請求
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });

  try {
    const { segments, usage, degradedBlocks } = await analyzeDialogueRoles(apiKey, validated.text, (done, total) => {
      send({ type: 'progress', done, total });
    }, controller.signal);
    send({ type: 'complete', segments, usage, degradedBlocks });
    if (!res.writableEnded) res.end();
  } catch (err) {
    if (controller.signal.aborted) return;
    console.error('[server] 角色分析失敗:', err?.message || err);
    send({ type: 'error', error: '角色分析失敗，請稍後再試' });
    if (!res.writableEnded) res.end();
  }
});

app.listen(PORT, () => {
  console.log(`🛠️  AI 小說工坊： http://localhost:${PORT}/`);
  console.log(`📖 小說閱讀站： http://localhost:${PORT}/reader/`);
  if (!process.env.DEEPSEEK_API_KEY) {
    console.warn('⚠️  尚未設定 DEEPSEEK_API_KEY，/api/chat 將回傳 500。請在 .env 設定金鑰。');
  }
  if (!API_TOKEN) {
    console.warn('ℹ️  未設定 API_TOKEN：同一個網路內連得到這台電腦的裝置都能使用你的 DeepSeek 金鑰（已啟用每分鐘次數限制）。');
  }
});
