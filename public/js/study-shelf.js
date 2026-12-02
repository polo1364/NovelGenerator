/* ============================================================
   書房合一：藏書層板
   - 書櫃的常駐形態：書桌上方一排書脊，往下捲時縮成矮版釘在頂端
   - 展開 = 原本的書櫃（openBookshelf），點書脊 = 原本的書本詳情（openBookDetail）
   - 只讀取 app.js 既有的全域函式與 DOM 狀態，不改任何生成或書櫃邏輯
   ============================================================ */
(function () {
  'use strict';

  const $ = id => document.getElementById(id);
  const shelf = $('studyShelf');
  const slot = $('studyShelfSlot');
  const spines = $('studyShelfSpines');
  const modal = $('bookshelfModal');
  const detail = $('bookDetail');
  if (!shelf || !slot || !spines || !modal) return;

  const body = document.body;
  const MAX_SPINES = 160;
  const narrow = window.matchMedia('(max-width: 760px)');
  const hash = (n, m) => (Math.abs(Math.floor(Number(n) || 0)) % 2147483647 * 9301 + 49297) % 233280 % m;
  const call = (name, ...args) => (typeof window[name] === 'function' ? window[name](...args) : undefined);

  function allBooks() {
    try { return call('loadBookmarks') || []; } catch (_) { return []; }
  }
  function isSeries(bm) {
    return bm.kind === 'series' && Array.isArray(bm.volumes) && bm.volumes.length > 0;
  }
  function wordCount(bm) {
    const text = isSeries(bm) ? bm.volumes.map(v => v.content || '').join('') : (bm.content || '');
    return text.replace(/[\s#*_\-]/g, '').length;
  }

  /* ---------- 書脊 ---------- */
  let signature = null;

  function currentCase() {
    return modal.dataset.case || (() => { try { return localStorage.getItem('bookshelfCase'); } catch (_) { return null; } })() || 'walnut';
  }

  function buildSpine(bm) {
    let name = '未命名', design = { color: '#1D3343', ink: '#EEF3F6', accent: '#F0C46A' };
    try { const a = call('getShelfAppearance', bm); if (a) { name = a.name; design = a.design; } } catch (_) {}
    let ink = design.ink;
    try { ink = call('shelfGiltInk', design) || design.ink; } catch (_) {}
    const words = wordCount(bm);
    const series = isSeries(bm);
    const w = Math.min(46, Math.max(28, Math.round(27 + words / 5000)));
    const h = 108 + hash(bm.id, 6) * 5;
    const room = h - (series ? 52 : 34);
    const fs = Math.max(10, Math.min(13.5, Math.floor(room / (Math.max(1, name.length) * 1.14) * 2) / 2));

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'study-spine';
    btn.dataset.bookId = String(bm.id);
    btn.setAttribute('role', 'listitem');
    const total = series ? (bm.totalVolumes || bm.volumes.length) : 0;
    btn.title = series ? `${name}・全 ${total} 集` : name;
    btn.setAttribute('aria-label', btn.title);
    btn.style.cssText = `--c:${design.color};--ik:${ink};--ac:${design.accent};--w:${w}px;--h:${h}px`;
    const t = document.createElement('span');
    t.className = 'study-spine__t';
    t.style.fontSize = fs + 'px';
    t.textContent = name;
    btn.appendChild(t);
    if (series) {
      const v = document.createElement('span');
      v.className = 'study-spine__v';
      v.textContent = `全${total}集`;
      btn.appendChild(v);
    }
    return btn;
  }

  function render(force) {
    const books = allBooks();
    const shelfCase = currentCase();
    const next = shelfCase + '#' + books.map(b => `${b.id}:${b.title || ''}:${(b.content || '').length}:${b.volumes ? b.volumes.length : 0}`).join('|');
    if (!force && next === signature) return;
    signature = next;
    shelf.dataset.case = shelfCase;

    const sorted = books.slice().sort((a, b) => b.id - a.id);
    const frag = document.createDocumentFragment();
    sorted.slice(0, MAX_SPINES).forEach(bm => frag.appendChild(buildSpine(bm)));
    if (sorted.length > MAX_SPINES) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'study-shelf__more';
      more.dataset.more = '1';
      more.textContent = `＋${sorted.length - MAX_SPINES}`;
      more.title = '展開書櫃看全部藏書';
      frag.appendChild(more);
    }
    if (!sorted.length) {
      const empty = document.createElement('p');
      empty.className = 'study-shelf__empty';
      empty.textContent = '收藏的故事會一本一本排在這裡。';
      frag.appendChild(empty);
    }
    spines.replaceChildren(frag);

    const stats = $('studyShelfStats');
    if (stats) {
      const words = books.reduce((sum, bm) => sum + wordCount(bm), 0);
      stats.innerHTML = `<b>${books.length}</b> 本典藏 · <b>${(words / 10000).toFixed(1)}</b> 萬字`;
    }
  }

  /* ---------- 展開書櫃／書本詳情 ---------- */
  function setModalTop() {
    const header = document.querySelector('.container > header');
    const bottom = header ? header.getBoundingClientRect().bottom : 0;
    document.documentElement.style.setProperty('--study-modal-top', Math.max(0, Math.round(bottom)) + 'px');
  }

  function peekBook(bm) {
    body.classList.add('shelf-peek');
    call('openBookshelf');
    call('openBookDetail', bm);
  }

  spines.addEventListener('click', e => {
    if (e.target.closest('[data-more]')) { call('openBookshelf'); return; }
    const btn = e.target.closest('.study-spine');
    if (!btn) return;
    const bm = allBooks().find(b => String(b.id) === btn.dataset.bookId);
    if (bm) peekBook(bm);
  });
  $('studyShelfOpen')?.addEventListener('click', () => call('openBookshelf'));
  $('studyDeskBack')?.addEventListener('click', () => call('closeBookshelf'));

  // 書櫃由任何入口開啟時：把它接在頁首下方展開；關閉時收掉「只看詳情」狀態
  new MutationObserver(() => {
    const open = modal.classList.contains('open');
    if (open) setModalTop();
    else body.classList.remove('shelf-peek');
    body.classList.toggle('study-library', open && !body.classList.contains('shelf-peek'));
    if (!open) render();
    if (modal.dataset.case && modal.dataset.case !== shelf.dataset.case) render(true);
  }).observe(modal, { attributes: true, attributeFilter: ['class', 'data-case'] });

  // 從層板直接看詳情時，關掉詳情就整個收起來（不留下看不見的書櫃）
  if (detail) {
    new MutationObserver(() => {
      if (!detail.classList.contains('open') && body.classList.contains('shelf-peek') && modal.classList.contains('open')) {
        body.classList.remove('shelf-peek');
        call('closeBookshelf');
      }
    }).observe(detail, { attributes: true, attributeFilter: ['class'] });
  }

  /* ---------- 案頭書與書桌列：鏡像書桌上的手稿狀態 ---------- */
  const wipBook = $('studyWipBook');
  const genBtn = $('primaryGenerateBtn');
  const contBtn = $('primaryContinueBtn');
  const goBtn = $('studyDeskGo');
  let deskQueued = false;

  function syncDesk() {
    deskQueued = false;
    const title = ($('manuscriptTitle')?.textContent || '').trim() || '未命名手稿';
    const state = ($('sbStatState')?.textContent || '').trim() || '準備生成';
    const words = ($('sbStatWords')?.textContent || '').trim() || '0 字';
    const live = body.classList.contains('is-generating');
    const wipTitle = $('studyWipTitle');
    if (wipTitle && wipTitle.textContent !== title) wipTitle.textContent = title;
    if ($('studyDeskTitle')) $('studyDeskTitle').textContent = title;
    if ($('studyDeskState')) $('studyDeskState').textContent = `書桌 · ${state} · ${words}`;
    if (wipBook) {
      wipBook.classList.toggle('is-live', live);
      wipBook.title = `${title}｜${state} · ${words}（點一下回到書桌）`;
      const pct = parseFloat($('sbStatBar')?.style.width) || 0;
      wipBook.style.setProperty('--p', Math.max(12, Math.min(100, 12 + pct * 0.88)) + '%');
    }
    if (goBtn) {
      const canContinue = contBtn && !contBtn.disabled;
      const canStart = genBtn && !genBtn.disabled;
      goBtn.textContent = live ? '停止生成' : canContinue ? '繼續生成' : '開始生成';
      goBtn.classList.toggle('is-stop', live);
      goBtn.disabled = !live && !canContinue && !canStart;
    }
  }
  function queueDesk() {
    if (deskQueued) return;
    deskQueued = true;
    requestAnimationFrame(syncDesk);
  }
  goBtn?.addEventListener('click', () => {
    if (body.classList.contains('is-generating')) { $('stopGenerationBtn')?.click(); return; }
    if (contBtn && !contBtn.disabled) contBtn.click();
    else if (genBtn && !genBtn.disabled) genBtn.click();
  });
  wipBook?.addEventListener('click', () => {
    if (modal.classList.contains('open')) call('closeBookshelf');
    $('readingScene')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  const deskObserver = new MutationObserver(queueDesk);
  ['manuscriptTitle', 'sbStatState', 'sbStatWords'].forEach(id => {
    const el = $(id);
    if (el) deskObserver.observe(el, { childList: true, characterData: true, subtree: true });
  });
  [genBtn, contBtn].forEach(el => el && deskObserver.observe(el, { attributes: true, attributeFilter: ['disabled'] }));
  if ($('sbStatBar')) deskObserver.observe($('sbStatBar'), { attributes: true, attributeFilter: ['style'] });
  deskObserver.observe(body, { attributes: true, attributeFilter: ['class'] });

  /* ---------- 置頂：捲過層板後，縮成矮版釘在視窗頂端 ---------- */
  const PIN_AT = 96;     // 原位置只剩這麼高時釘住（約等於矮版高度，切換時不會跳）
  const UNPIN_AT = 124;  // 捲回來露出更多才放開，避免在門檻上來回閃

  function measure() {
    if (body.classList.contains('study-pinned')) return;
    slot.style.minHeight = '';
    slot.style.minHeight = shelf.offsetHeight + 'px';
  }
  function setInsets() {
    const r = slot.getBoundingClientRect();
    const root = document.documentElement;
    root.style.setProperty('--study-inset-l', Math.max(12, Math.round(r.left)) + 'px');
    root.style.setProperty('--study-inset-r', Math.max(12, Math.round(root.clientWidth - r.right)) + 'px');
  }
  function onScroll() {
    const pinned = body.classList.contains('study-pinned');
    if (narrow.matches) { if (pinned) body.classList.remove('study-pinned'); return; }
    const bottom = slot.getBoundingClientRect().bottom;
    if (!pinned && bottom < PIN_AT) { setInsets(); body.classList.add('study-pinned'); }
    else if (pinned && bottom > UNPIN_AT) body.classList.remove('study-pinned');
  }
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', () => {
    const pinned = body.classList.contains('study-pinned');
    if (pinned) { body.classList.remove('study-pinned'); }
    measure();
    if (pinned) setInsets();
    onScroll();
    if (modal.classList.contains('open')) setModalTop();
  });

  /* ---------- 「設定」步驟：三欄版面下 #stepSetup 沒有自己的盒子，改捲到設定卡 ---------- */
  $('pipeline')?.addEventListener('click', e => {
    const chip = e.target.closest('.step-chip[data-target="#stepSetup"]');
    if (!chip) return;
    const setup = $('stepSetup');
    if (setup && !setup.getClientRects().length) {
      document.querySelector('.workspace-setup-launchers')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  });

  /* ---------- 啟動 ---------- */
  render(true);
  syncDesk();
  measure();
  onScroll();
  window.addEventListener('load', () => { render(); measure(); });
  // 書籤由 IndexedDB 非同步載入，也可能被其他分頁改動：定時比對簽章，有變才重畫
  setInterval(() => { if (!document.hidden) render(); }, 2000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });
})();
