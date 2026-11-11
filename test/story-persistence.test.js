const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

function functionBody(name) {
  const start = app.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `找不到 ${name}`);
  const open = app.indexOf('{', app.indexOf(')', start));
  let depth = 0;
  for (let i = open; i < app.length; i++) {
    if (app[i] === '{') depth++;
    else if (app[i] === '}' && --depth === 0) return app.slice(open, i + 1);
  }
  throw new Error(`${name} 的大括號不成對`);
}

test('開始新的生成前，未存書的舊稿會先自動保留到書櫃', () => {
  assert.match(app, /shelveUnsavedStory\('開始新的生成前自動保留'\);\s*resultDiv\.textContent = '';/);
  const body = functionBody('shelveUnsavedStory');
  assert.match(body, /bm\.content === latestStory/, '已在書櫃的內容不重複存');
  assert.match(body, /tags: \['自動保留'\]/);
});

test('localStorage 寫入失敗時移除舊副本，不讓舊稿在重新整理後蓋過新版', () => {
  const body = functionBody('writeStoryFastCopy');
  assert.match(body, /catch[\s\S]*removeItem\('savedStory'\)[\s\S]*removeItem\('savedStoryAt'\)/);
  // 所有正文快取都必須經過 writeStoryFastCopy，不可再直接 setItem
  const direct = app.match(/localStorage\.setItem\('savedStory'/g) || [];
  assert.equal(direct.length, 1);
});

test('啟動時 IndexedDB 版本較新就以它為準', () => {
  const body = functionBody('initBookmarks');
  assert.match(body, /loadStoryRecordFromDB\(\)/);
  assert.match(body, /dbRecord\.savedAt > fastCopyAt/);
  assert.match(body, /!fastCopy \|\| dbIsNewer/);
});

test('稿件與書櫃寫入失敗會提示使用者，而不是只寫 console', () => {
  const story = functionBody('saveStoryToDB');
  assert.match(story, /tx\.onerror[\s\S]*tx\.onabort/);
  assert.match(functionBody('reportStorySaveFailure'), /showStatus\('error'/);
  const shelf = functionBody('saveBookmarks');
  assert.match(shelf, /!saveToLocalStorage\(bookmarks\)[\s\S]*showStatus\('error'/);
});

test('書櫃逐筆寫入：不清空整個 store，交易中止也會回報', () => {
  const body = functionBody('saveBookmarksToDB');
  assert.doesNotMatch(body, /store\.clear\(\)/);
  assert.match(body, /store\.put\(bm\)/);
  assert.match(body, /persistedBookmarkIds\.forEach\(id => \{ if \(!nextIds\.has\(id\)\) store\.delete\(id\); \}\)/);
  assert.match(body, /transaction\.onabort/);
  assert.match(app, /new BroadcastChannel\('novel-workshop-bookmarks'\)/);
});

test('串流中定期存草稿，離開頁面前強制存一次', () => {
  const chunks = app.match(/onChunk: \(full\) => \{ if \(generationRevision === storyStateRevision\) \{[^\n]*saveStreamingDraft\(/g) || [];
  assert.equal(chunks.length, 2, '首次生成與續寫的串流都要存草稿');
  assert.match(app, /addEventListener\('beforeunload'[\s\S]{0,400}saveStreamingDraft\(streamDraftText, true\)[\s\S]{0,80}preventDefault\(\)/);
});

test('Service Worker 換版時，生成中不重整頁面', () => {
  assert.match(app, /controllerchange[\s\S]{0,500}isGenerationBusy\(\)[\s\S]{0,200}setTimeout\(reloadWhenIdle, 3000\)/);
});

test('匯出為完整備份，匯入相容舊版書籤陣列', () => {
  assert.match(app, /format: BACKUP_FORMAT,[\s\S]{0,200}currentStory: latestStory \|\| '',\s*workspace,/);
  assert.match(app, /BACKUP_WORKSPACE_KEYS = \['novelGeneratorSettings', 'storySeries', STORY_STATE_STORAGE_KEY, NAME_POOL_STORAGE_KEY\]/);
  assert.match(app, /parsed\.format === BACKUP_FORMAT\) \? parsed : null/);
  const restore = functionBody('restoreWorkspaceFromBackup');
  assert.match(restore, /confirm\(/);
  assert.match(restore, /shelveUnsavedStory\('還原備份前自動保留'\)/);
});

test('清除生成結果時一併清掉 IndexedDB 的耐久副本', () => {
  assert.match(functionBody('resetWorkspace'), /saveStoryToDB\(''\)/);
});
