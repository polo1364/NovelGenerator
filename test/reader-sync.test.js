const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'reader', 'gh-sync.js'), 'utf8');
const readerHtml = fs.readFileSync(path.join(__dirname, '..', 'reader', 'index.html'), 'utf8');

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const sortVolumes = (v) => v;
const seriesToTxt = (s) => s.volumes.map((v) => v.content).join('\n\n');
const series = (id, title, content) => ({ id, title, volumes: [{ title: '第一集', content }] });

/** 假的 GitHub repo：files 為 path → 內容；pages 為閱讀站讀到的靜態檔 */
function harness({ files = {}, pages = {}, storage = {}, apiStatus = 0 } = {}) {
  const store = new Map(Object.entries({ 'novelReader.ghToken': 't', ...storage }));
  const puts = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => String(body) });

  async function fetch(url, opts = {}) {
    url = String(url);
    if (url.startsWith('https://api.github.com')) {
      if (apiStatus) return json(apiStatus, { message: 'Bad credentials' });
      const repoPath = decodeURIComponent(url.split('/contents/')[1].split('?')[0]);
      if ((opts.method || 'GET') === 'PUT') {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        const body = JSON.parse(opts.body);
        files[repoPath] = Buffer.from(body.content, 'base64').toString('utf8');
        puts.push(repoPath);
        return json(200, {});
      }
      if (!(repoPath in files)) return json(404, { message: 'Not Found' });
      return json(200, { sha: 'sha-' + repoPath, content: b64(files[repoPath]) });
    }
    const rel = decodeURIComponent(url.split('?')[0].replace(/^\//, ''));
    if (!(rel in pages)) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    return { ok: true, status: 200, json: async () => JSON.parse(pages[rel]), text: async () => pages[rel] };
  }

  const window = {};
  const ctx = vm.createContext({
    window,
    fetch,
    setTimeout,
    Promise,
    JSON,
    Date,
    Math,
    console,
    confirm: () => false,
    location: { protocol: 'http:', hostname: 'localhost', pathname: '/reader/' },
    document: { documentElement: { classList: { add() {} } }, getElementById: () => null, querySelector: () => null },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    unescape,
    escape,
    encodeURIComponent,
    decodeURIComponent,
  });
  vm.runInContext(source, ctx);
  const manifest = () => JSON.parse(files['novels/manifest.json']).novels;
  return { sync: window.NovelGhSync, files, puts, store, manifest, maxInFlight: () => maxInFlight };
}

test('內容沒變的書第二次推送不重傳，也不重寫 manifest', async () => {
  const h = harness();
  const list = [series('s1', '甲書', '第一章 內容')];
  const first = await h.sync.pushAllSeries(list, sortVolumes, seriesToTxt);
  assert.equal(first.uploaded, 1);
  assert.deepEqual(h.puts, ['novels/甲書.txt', 'novels/manifest.json']);

  h.puts.length = 0;
  const second = await h.sync.pushAllSeries(list, sortVolumes, seriesToTxt);
  assert.equal(second.uploaded, 0);
  assert.equal(second.unchanged, 1);
  assert.deepEqual(h.puts, []);
});

test('別台裝置推過較新版本時，不覆蓋而是回報衝突；force 才覆蓋', async () => {
  const h = harness({
    files: {
      'novels/甲書.txt': '別台的新版',
      'novels/manifest.json': JSON.stringify({ novels: [{ id: 's1', title: '甲書', file: '甲書.txt', updatedAt: 2000, volumes: 1 }] }),
    },
    storage: { 'novelReader.remoteVer.s1': '1000' },
  });
  const list = [series('s1', '甲書', '這台的舊版')];
  const r = await h.sync.pushAllSeries(list, sortVolumes, seriesToTxt);
  assert.deepEqual(Array.from(r.conflicts), ['甲書']);
  assert.equal(r.uploaded, 0);
  assert.equal(h.files['novels/甲書.txt'], '別台的新版');
  assert.deepEqual(h.puts, []);

  const forced = await h.sync.pushAllSeries(list, sortVolumes, seriesToTxt, { force: true });
  assert.equal(forced.uploaded, 1);
  assert.equal(h.files['novels/甲書.txt'], '這台的舊版');
});

test('這台沒有的書保留在 manifest；本機刪掉的書才移除', async () => {
  const h = harness({
    files: {
      'novels/manifest.json': JSON.stringify({ novels: [
        { id: 'other', title: '別台的書', file: '別台的書.txt', updatedAt: 500, volumes: 1 },
        { id: 's2', title: '乙書', file: '乙書.txt', updatedAt: 600, volumes: 1 },
      ] }),
    },
    storage: { 'novelReader.remoteVer.s2': '600' },
  });
  h.sync.markDeleted(series('s2', '乙書', 'x'), sortVolumes);
  const r = await h.sync.pushAllSeries([series('s1', '甲書', '內容')], sortVolumes, seriesToTxt);
  assert.equal(r.removed, 1);
  assert.deepEqual(h.manifest().map((n) => n.file).sort(), ['別台的書.txt', '甲書.txt'].sort());
  assert.equal(h.store.has('novelReader.deletedFiles'), false);
});

test('併發的推送會排隊，不會同時寫入', async () => {
  const h = harness();
  const list = [series('s1', '甲書', 'A'), series('s2', '乙書', 'B')];
  await Promise.all([
    h.sync.pushAllSeries(list, sortVolumes, seriesToTxt),
    h.sync.pushAllSeries(list, sortVolumes, seriesToTxt),
    h.sync.pushAllSeries(list, sortVolumes, seriesToTxt),
  ]);
  assert.equal(h.maxInFlight(), 1);
  assert.equal(h.puts.filter((p) => p === 'novels/甲書.txt').length, 1, '後面兩輪應判定未變更');
});

test('連續觸發的自動同步合併成一輪', async () => {
  const h = harness({ storage: { 'novelReader.ghAutoSync': '1' } });
  const api = { getSeriesList: () => [series('s1', '甲書', 'A')], sortVolumes, seriesToTxt, toast() {} };
  await Promise.all([h.sync.maybeAutoSync(api), h.sync.maybeAutoSync(api), h.sync.maybeAutoSync(api)]);
  assert.deepEqual(h.puts, ['novels/甲書.txt', 'novels/manifest.json']);
});

test('GitHub 回 401 時照實報錯，不當成檔案不存在繼續寫', async () => {
  const h = harness({ apiStatus: 401 });
  await assert.rejects(h.sync.pushAllSeries([series('s1', '甲書', 'A')], sortVolumes, seriesToTxt), /Bad credentials/);
  assert.deepEqual(h.puts, []);
});

test('拉取：本機有未上傳的修改時不被遠端取代；force 才取代', async () => {
  const hash = harness().sync.contentHash('同步當時的內容');
  const pages = {
    'novels/manifest.json': JSON.stringify({ novels: [{ id: 's1', title: '甲書', file: '甲書.txt', updatedAt: 2000, volumes: 1 }] }),
    'novels/甲書.txt': '遠端新版',
  };
  const h = harness({ pages, storage: { 'novelReader.remoteVer.s1': '1000', 'novelReader.syncedHash.甲書.txt': hash } });
  const local = { text: '本機改過、還沒上傳' };
  const imported = [];
  const importFn = async (text) => { imported.push(text); local.text = text; };
  const conflicts = [];
  const n = await h.sync.pullRemote(importFn, sortVolumes, { findLocal: () => local, conflicts });
  assert.equal(n, 0);
  assert.deepEqual(conflicts, ['甲書']);
  assert.deepEqual(imported, []);

  const forced = await h.sync.pullRemote(importFn, sortVolumes, { findLocal: () => local, force: true });
  assert.equal(forced, 1);
  assert.deepEqual(imported, ['遠端新版']);
});

test('拉取：本機自上次同步後沒改過，照常更新並記下新的基準', async () => {
  const base = harness().sync.contentHash('同步當時的內容');
  const pages = {
    'novels/manifest.json': JSON.stringify({ novels: [{ id: 's1', title: '甲書', file: '甲書.txt', updatedAt: 2000, volumes: 1 }] }),
    'novels/甲書.txt': '遠端新版',
  };
  const h = harness({ pages, storage: { 'novelReader.remoteVer.s1': '1000', 'novelReader.syncedHash.甲書.txt': base } });
  const local = { text: '同步當時的內容' };
  const n = await h.sync.pullRemote(async (text) => { local.text = text; }, sortVolumes, { findLocal: () => local, conflicts: [] });
  assert.equal(n, 1);
  assert.equal(h.store.get('novelReader.remoteVer.s1'), '2000');
  assert.equal(h.store.get('novelReader.syncedHash.甲書.txt'), h.sync.contentHash('遠端新版'));
});

test('閱讀站把本機對照與刪除紀錄接到同步模組', () => {
  assert.match(readerHtml, /pullRemote\(importRemote,sortVolumes,\{findLocal:ghFindLocal,conflicts:pullConflicts\}\)/);
  assert.match(readerHtml, /findLocal:ghFindLocal,\s*onPullDone/);
  assert.match(readerHtml, /NovelGhSync\.markDeleted\(removed,sortVolumes\)/);
});

test('朗讀：合成失敗先重試，連續失敗就暫停並保留進度，不再一路跳到結尾', () => {
  const start = readerHtml.indexOf('async function speakWithEdge(');
  const body = readerHtml.slice(start, readerHtml.indexOf('function stopSpeech(', start));
  assert.doesNotMatch(body, /合成失敗，跳過/);
  assert.match(body, /segRetryCount <= SEGMENT_MAX_RETRIES[\s\S]*?speakSegment\(index\)/);
  assert.match(body, /isPaused = true;\s*currentIdx = index;\s*saveSpeechProgress\(\);/);
  assert.match(readerHtml, /p\.catch\(function \(\) \{ if \(segCache\[index\] === p\) delete segCache\[index\]; \}\);/);
  assert.match(readerHtml, /reject\(new Error\('語音合成逾時'\)\); \}, SEGMENT_SYNTH_TIMEOUT_MS\)/);
});

test('朗讀：暫停後不會再出聲', () => {
  assert.match(readerHtml, /function speakSegment\(index\) \{\s*if \(!isSpeaking \|\| isPaused\) return;/);
  const start = readerHtml.indexOf('async function speakWithEdge(');
  const body = readerHtml.slice(start, readerHtml.indexOf('function stopSpeech(', start));
  assert.match(body, /await getSegmentAudio\(index\);[\s\S]{0,200}if \(isPaused\) \{/);
  assert.match(body, /await ctx\.resume\(\)[\s\S]{0,200}if \(isPaused\) \{[\s\S]{0,120}ctx\.suspend\(\)/);
  assert.equal((body.match(/advanceAfter\(index, pause, session\)/g) || []).length, 2);
  const adv = readerHtml.slice(readerHtml.indexOf('function advanceAfter('), readerHtml.indexOf('function prefetchNext('));
  assert.match(adv, /session !== edgeSession\) return;/);
  assert.match(adv, /if \(isPaused\) \{[\s\S]*?currentIdx = next; saveSpeechProgress\(\);[\s\S]*?return;/);
});
