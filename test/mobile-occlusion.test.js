const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const mobile = fs.readFileSync(path.join(root, 'public', 'css', 'mobile-touch.css'), 'utf8');
const reader = fs.readFileSync(path.join(root, 'reader', 'index.html'), 'utf8');

// 手機修正必須寫在 max-width:768px 區塊裡，並用 html body.studio-b 壓過最後載入的 studio-b.css
const fixBlock = mobile.slice(mobile.indexOf('手機遮擋修正'));

test('手機遮擋修正都在手機寬度的區塊內', () => {
  assert.ok(fixBlock.length > 0, '找不到手機遮擋修正區塊');
  assert.match(fixBlock, /@media \(max-width: 768px\) \{/);
});

test('手機隱藏桌面專用的「〉」收合鈕', () => {
  assert.match(fixBlock, /html body\.studio-b #dockToggle \{ display: none; \}/);
});

test('手機開啟設定時底部工具列保持顯示', () => {
  assert.match(fixBlock, /html body\.studio-b\.settings-open \.floating-toolbar \{ opacity: 1; pointer-events: auto; \}/);
});

test('手機下載選單重設 top 並固定在第二排按鈕上方', () => {
  const rule = fixBlock.slice(fixBlock.indexOf('.toolbar-download-menu {'));
  assert.match(rule, /position: fixed;/);
  assert.match(rule, /top: auto;/);
  assert.match(rule, /bottom: calc\(142px \+ env\(safe-area-inset-bottom, 0px\)\);/);
});

test('貼齊上下緣的面板讓出 iPhone 安全區域', () => {
  assert.match(fixBlock, /\.workspace-modal-footer \{\s*padding-bottom: calc\(18px \+ env\(safe-area-inset-bottom, 0px\)\);/);
  assert.match(fixBlock, /#bookshelfModal \.bookshelf-header \{\s*padding-top: calc\(18px \+ env\(safe-area-inset-top, 0px\)\);/);
  assert.match(fixBlock, /#bookshelfCloseBtn \{\s*top: calc\(20px \+ env\(safe-area-inset-top, 0px\)\);/);
  assert.match(fixBlock, /max-height: calc\(100dvh - 166px - env\(safe-area-inset-bottom, 0px\) - env\(safe-area-inset-top, 0px\)\);/);
});

test('閱讀站窄螢幕閱讀時，頂端按鈕不疊到書名上', () => {
  const block = reader.slice(reader.indexOf('@media(max-width:520px){'));
  assert.match(block, /\.brand\{overflow:hidden\}/);
  assert.match(block, /body\.reading-mode \.brand-icon\{display:none\}/);
  assert.match(block, /body\.reading-mode #backShelfBtn\{font-size:0;/);
  assert.match(reader, /id="backShelfBtn" aria-label="回書架"/);
});
