/**
 * GitHub Pages 書庫同步 — 透過 GitHub Contents API 讀寫 novels/
 * Token 仅存 localStorage，需 repo 權限（Contents: Read and write）
 */
(function (global) {
  'use strict';

  var REPO = 'polo1364/NovelGenerator';
  var BRANCH = 'main';
  var TOKEN_KEY = 'novelReader.ghToken';
  var AUTO_SYNC_KEY = 'novelReader.ghAutoSync';
  var REMOTE_VER_KEY = 'novelReader.remoteVer.';
  var SYNCED_HASH_KEY = 'novelReader.syncedHash.';
  var DELETED_KEY = 'novelReader.deletedFiles';

  function isLocalEnvironment() {
    if (location.protocol === 'file:') return true;
    var h = location.hostname;
    return h === 'localhost' || h === '127.0.0.1';
  }

  /** 上傳 UI 僅本機顯示；GitHub Pages 訪客只讀拉取 */
  if (!isLocalEnvironment()) {
    document.documentElement.classList.add('no-gh-sync');
  }

  function getBasePath() {
    var path = location.pathname.replace(/\\/g, '/');
    var low = path.toLowerCase();
    var idx = low.indexOf('/novelgenerator');
    if (idx >= 0) {
      var base = path.substring(0, idx + '/NovelGenerator'.length);
      return base.endsWith('/') ? base : base + '/';
    }
    if (location.protocol === 'file:') {
      if (/\/reader(\/|$)/i.test(path)) return '../';
      var dir = path.replace(/\/[^/]*$/, '/');
      return dir;
    }
    if (/\/reader(\/|$)/i.test(path)) {
      var root = path.replace(/\/reader(\/.*)?$/i, '/');
      return root.endsWith('/') ? root : root + '/';
    }
    return '/';
  }

  function utf8ToBase64(str) {
    return btoa(unescape(encodeURIComponent(str)));
  }

  function getToken() {
    return localStorage.getItem(TOKEN_KEY) || '';
  }

  function setToken(v) {
    if (v) localStorage.setItem(TOKEN_KEY, v);
    else localStorage.removeItem(TOKEN_KEY);
  }

  function getAutoSync() {
    return localStorage.getItem(AUTO_SYNC_KEY) === '1';
  }

  function setAutoSync(v) {
    localStorage.setItem(AUTO_SYNC_KEY, v ? '1' : '0');
  }

  function encodeRepoPath(repoPath) {
    return String(repoPath).split('/').map(function (p) { return encodeURIComponent(p); }).join('/');
  }

  /** 從輸入框讀取並儲存 Token（貼上後不必再點其他地方） */
  function saveTokenFromInput(tokenEl) {
    if (!tokenEl) return getToken();
    var v = tokenEl.value.trim();
    if (v && v.indexOf('•') !== 0) {
      setToken(v);
      tokenEl.value = '••••••••••••••••';
      return v;
    }
    return getToken();
  }

  async function ghApi(path, opts) {
    var token = getToken();
    if (!token) throw new Error('請先設定 GitHub Token');
    var res = await fetch('https://api.github.com' + path, Object.assign({}, opts || {}, {
      headers: Object.assign({
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + token,
        'X-GitHub-Api-Version': '2022-11-28'
      }, opts && opts.headers ? opts.headers : {})
    }));
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) {
      var msg = data.message || 'GitHub API ' + res.status;
      if (data.errors && data.errors[0] && data.errors[0].message) msg = data.errors[0].message;
      var err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  /** 檔案不存在回 null；授權失敗、限流等其他錯誤照實拋出，不偽裝成「檔案不存在」 */
  async function getFileSha(repoPath) {
    try {
      var data = await ghApi('/repos/' + REPO + '/contents/' + encodeRepoPath(repoPath) + '?ref=' + BRANCH);
      return data.sha;
    } catch (e) {
      if (e && e.status === 404) return null;
      throw e;
    }
  }

  async function putContent(repoPath, content, message) {
    var sha = await getFileSha(repoPath);
    var body = {
      message: message,
      content: utf8ToBase64(content),
      branch: BRANCH
    };
    if (sha) body.sha = sha;
    return ghApi('/repos/' + REPO + '/contents/' + encodeRepoPath(repoPath), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  }

  function base64ToUtf8(b64) {
    return decodeURIComponent(escape(atob(String(b64 || '').replace(/\s/g, ''))));
  }

  /** 直接向 GitHub 讀目前的 manifest（Pages 會延遲 1–2 分鐘，不能拿來判斷版本） */
  async function fetchManifestFromApi() {
    try {
      var data = await ghApi('/repos/' + REPO + '/contents/novels/manifest.json?ref=' + BRANCH);
      var parsed = JSON.parse(base64ToUtf8(data.content));
      return { novels: Array.isArray(parsed && parsed.novels) ? parsed.novels : [] };
    } catch (e) {
      if (e && e.status === 404) return { novels: [] };
      throw e;
    }
  }

  function fetchManifest() {
    var url = getBasePath() + 'novels/manifest.json?t=' + Date.now();
    return fetch(url, { cache: 'no-store' }).then(function (res) {
      if (!res.ok) return { novels: [] };
      return res.json();
    });
  }

  function fetchNovelText(file) {
    var url = getBasePath() + 'novels/' + encodeURIComponent(file) + '?t=' + Date.now();
    return fetch(url, { cache: 'no-store' }).then(function (res) {
      if (!res.ok) throw new Error('無法載入 ' + file);
      return res.text();
    });
  }

  function sanitizeFilename(title, multiVol) {
    var name = String(title || 'novel').replace(/[\\/:*?"<>|]/g, '_').trim() || 'novel';
    return multiVol ? name + '_全系列.txt' : name + '.txt';
  }

  function buildManifestEntry(series, sortVolumes, seriesToTxt) {
    var vols = sortVolumes(series.volumes);
    var file = sanitizeFilename(series.title, vols.length > 1);
    return {
      id: series.id,
      title: series.title,
      file: file,
      updatedAt: Date.now(),
      volumes: vols.length
    };
  }

  /** 內容指紋：用來判斷「本機自上次同步後有沒有改過」（忽略換行格式與頭尾空白） */
  function contentHash(text) {
    var s = String(text || '').replace(/\r\n?/g, '\n').trim();
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return s.length + ':' + h.toString(16);
  }

  function lsGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }

  function lsSet(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* ignore */ }
  }

  function lsRemove(key) {
    try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
  }

  /** 這台裝置最後一次同步（推或拉）時看到的遠端版本 */
  function getKnownVer(id) {
    return parseInt(lsGet(REMOTE_VER_KEY + id) || '0', 10) || 0;
  }

  /** 上次同步當下的本機內容指紋；檔名由書名決定，跨裝置一致，所以用檔名當 key */
  function getSyncedHash(file) {
    return lsGet(SYNCED_HASH_KEY + file);
  }

  function getDeletedFiles() {
    try {
      var list = JSON.parse(lsGet(DELETED_KEY) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  }

  /** 本機刪書時記下檔名，下次推送才會把它從 manifest 拿掉 */
  function markDeleted(series, sortVolumes) {
    if (!series) return;
    var vols = sortVolumes ? sortVolumes(series.volumes || []) : (series.volumes || []);
    var file = sanitizeFilename(series.title, vols.length > 1);
    var list = getDeletedFiles();
    if (list.indexOf(file) < 0) list.push(file);
    lsSet(DELETED_KEY, JSON.stringify(list));
    lsRemove(SYNCED_HASH_KEY + file);
  }

  /** 推送與自動同步一律排隊執行，避免同一個檔案被併發寫入（GitHub 會回 409） */
  var syncChain = Promise.resolve();
  function enqueueSync(fn) {
    var run = syncChain.then(fn, fn);
    syncChain = run.catch(function () { /* 讓後面的工作照常執行 */ });
    return run;
  }

  /**
   * 推送書櫃到 GitHub。
   * - 內容與上次同步相同的書不重傳。
   * - 遠端在這台裝置上次同步之後被別台更新過的書不覆蓋，列入 conflicts（opts.force 才強制）。
   * - 這台沒有的書保留在 manifest 裡；只有在本機刪除過的才移除。
   * 回傳 { uploaded, unchanged, removed, conflicts: [書名] }
   */
  async function pushAllSeriesNow(seriesList, sortVolumes, seriesToTxt, opts) {
    opts = opts || {};
    var deleted = getDeletedFiles();
    if (!seriesList.length && !deleted.length) throw new Error('書櫃是空的');

    var remote = await fetchManifestFromApi();
    var remoteList = remote.novels.filter(function (n) { return n && n.file; });
    var result = { uploaded: 0, unchanged: 0, removed: 0, conflicts: [] };
    var entries = [];
    var claimed = {};

    for (var i = 0; i < seriesList.length; i++) {
      var s = seriesList[i];
      var entry = buildManifestEntry(s, sortVolumes, seriesToTxt);
      var content = seriesToTxt(s);
      var hash = contentHash(content);
      var r = null;
      for (var j = 0; j < remoteList.length; j++) {
        if (remoteList[j].file === entry.file || remoteList[j].id === entry.id) { r = remoteList[j]; break; }
      }
      if (r) claimed[r.file] = true;
      claimed[entry.file] = true;

      var remoteVer = r ? (r.updatedAt || 0) : 0;
      var knownVer = Math.max(getKnownVer(entry.id), r ? getKnownVer(r.id) : 0);
      var sameFile = r && r.file === entry.file;

      if (r && remoteVer > knownVer && !opts.force) {
        // 別台裝置推過更新的版本，而這台還沒拉：不覆蓋
        result.conflicts.push(s.title);
        entries.push(r);
        continue;
      }
      if (sameFile && remoteVer <= knownVer && getSyncedHash(entry.file) === hash) {
        result.unchanged++;
        entries.push(r);
        continue;
      }
      await putContent('novels/' + entry.file, content, 'Sync: ' + s.title);
      entries.push(entry);
      result.uploaded++;
      lsSet(REMOTE_VER_KEY + entry.id, String(entry.updatedAt));
      lsSet(SYNCED_HASH_KEY + entry.file, hash);
    }

    // 這台沒有的書：保留遠端紀錄（別台的書不會因此從網站消失），除非是在本機刪掉的
    remoteList.forEach(function (n) {
      if (claimed[n.file]) return;
      if (deleted.indexOf(n.file) >= 0) { result.removed++; return; }
      entries.push(n);
    });

    var before = JSON.stringify(remote.novels);
    if (JSON.stringify(entries) !== before) {
      var manifest = JSON.stringify({ novels: entries }, null, 2) + '\n';
      await putContent('novels/manifest.json', manifest, 'Update novels manifest');
    }
    if (deleted.length) lsRemove(DELETED_KEY);
    return result;
  }

  function pushAllSeries(seriesList, sortVolumes, seriesToTxt, opts) {
    return enqueueSync(function () {
      return pushAllSeriesNow(seriesList, sortVolumes, seriesToTxt, opts);
    });
  }

  /**
   * 從網站拉取較新的書。
   * opts.findLocal(n) 回傳本機對應的書 { text } 或 null；
   * 本機自上次同步後改過的書不會被遠端版本取代，改列入 opts.conflicts（opts.force 才取代）。
   */
  async function pullRemote(importFn, sortVolumes, opts) {
    opts = opts || {};
    var manifest = await fetchManifest();
    var list = manifest.novels || [];
    var count = 0;
    for (var i = 0; i < list.length; i++) {
      var n = list[i];
      if (!n || !n.file || n.id === 'sample') continue;
      var remoteVer = n.updatedAt || 0;
      var localVer = getKnownVer(n.id);
      if (remoteVer > 0 && remoteVer <= localVer) continue;
      var local = opts.findLocal ? opts.findLocal(n) : null;
      var baseline = getSyncedHash(n.file);
      if (local && baseline && contentHash(local.text) !== baseline && !opts.force) {
        // 本機有尚未推送的修改：不讓遠端版本整本取代
        if (opts.conflicts) opts.conflicts.push(n.title || n.file);
        continue;
      }
      var text = await fetchNovelText(n.file);
      if (!local || contentHash(local.text) !== contentHash(text)) {
        await importFn(text, { filename: n.file, seriesTitle: n.title, remoteId: n.id, remoteVer: remoteVer });
        count++;
      }
      lsSet(REMOTE_VER_KEY + n.id, String(remoteVer || Date.now()));
      var after = opts.findLocal ? opts.findLocal(n) : null;
      lsSet(SYNCED_HASH_KEY + n.file, contentHash(after ? after.text : text));
    }
    return count;
  }

  function bindUi(api) {
    var panel = document.querySelector('.gh-sync-panel');
    if (!isLocalEnvironment()) {
      if (panel) panel.hidden = true;
      return;
    }
    var tokenEl = document.getElementById('ghToken');
    var autoEl = document.getElementById('ghAutoSync');
    var pullBtn = document.getElementById('ghPullBtn');
    var pushBtn = document.getElementById('ghPushBtn');
    var statusEl = document.getElementById('ghSyncStatus');
    if (!tokenEl) return;

    if (getToken()) tokenEl.value = '••••••••••••••••';
    autoEl.checked = getAutoSync();

    tokenEl.addEventListener('focus', function () {
      if (tokenEl.value.indexOf('•') === 0) tokenEl.value = getToken();
    });

    tokenEl.addEventListener('blur', function () {
      if (saveTokenFromInput(tokenEl)) setStatus('Token 已儲存（僅本機）');
    });

    tokenEl.addEventListener('paste', function () {
      setTimeout(function () {
        if (saveTokenFromInput(tokenEl)) setStatus('Token 已儲存（僅本機）');
      }, 0);
    });

    tokenEl.addEventListener('change', function () {
      if (saveTokenFromInput(tokenEl)) setStatus('Token 已儲存（僅本機）');
      else if (!tokenEl.value.trim()) { setToken(''); setStatus('Token 已清除'); }
    });

    autoEl.addEventListener('change', function () {
      setAutoSync(autoEl.checked);
    });

    pullBtn.addEventListener('click', function () {
      pullBtn.disabled = true;
      setStatus('正在從 GitHub 拉取…');
      var conflicts = [];
      pullRemote(api.importRemote, api.sortVolumes, { findLocal: api.findLocal, conflicts: conflicts }).then(function (n) {
        if (!conflicts.length) return n;
        // 手動拉取才詢問；自動拉取遇到這種情況一律不覆蓋
        var ok = confirm('以下 ' + conflicts.length + ' 本在這台裝置上有尚未上傳的修改：\n\n' + conflicts.join('\n') +
          '\n\n要用 GitHub 上的版本取代本機版本嗎？本機的修改會消失。\n按「取消」保留本機版本。');
        if (!ok) {
          setStatus((n ? '已拉取 ' + n + ' 本；' : '') + conflicts.length + ' 本保留本機版本（未取代）');
          return null;
        }
        return pullRemote(api.importRemote, api.sortVolumes, { findLocal: api.findLocal, force: true }).then(function (m) { return n + m; });
      }).then(function (n) {
        if (n !== null) setStatus(n ? '已拉取 ' + n + ' 本' : '已是最新');
        api.onPullDone && api.onPullDone();
      }).catch(function (e) {
        setStatus('拉取失敗：' + e.message);
        api.toast && api.toast('拉取失敗：' + e.message);
      }).finally(function () { pullBtn.disabled = false; });
    });

    pushBtn.addEventListener('click', function () {
      var token = saveTokenFromInput(tokenEl);
      if (!token) {
        api.toast && api.toast('請先貼上 GitHub Token');
        tokenEl.focus();
        return;
      }
      if (!api.getSeriesList().length) {
        api.toast && api.toast('書櫃是空的，請先匯入小說');
        return;
      }
      pushBtn.disabled = true;
      setStatus('正在上傳到 GitHub…');
      var list = api.getSeriesList();
      pushAllSeries(list, api.sortVolumes, api.seriesToTxt).then(function (r) {
        if (!r.conflicts.length) return r;
        var ok = confirm('以下 ' + r.conflicts.length + ' 本在 GitHub 上有其他裝置上傳的較新版本：\n\n' + r.conflicts.join('\n') +
          '\n\n要用這台裝置的版本覆蓋嗎？GitHub 上較新的內容會被取代。\n按「取消」不覆蓋（建議先按「拉取」）。');
        if (!ok) return r;
        return pushAllSeries(api.getSeriesList(), api.sortVolumes, api.seriesToTxt, { force: true }).then(function (r2) {
          r2.uploaded += r.uploaded;
          r2.removed += r.removed;
          return r2;
        });
      }).then(function (r) {
        var msg = describePush(r);
        setStatus(msg);
        api.toast && api.toast('☁️ ' + msg + (r.uploaded || r.removed ? '（約 1–2 分鐘後網站更新）' : ''));
      }).catch(function (e) {
        setStatus('上傳失敗：' + e.message);
        api.toast && api.toast('同步失敗：' + e.message);
      }).finally(function () { pushBtn.disabled = false; });
    });

    function setStatus(msg) {
      if (statusEl) statusEl.textContent = msg;
    }
  }

  function describePush(r) {
    var parts = [];
    if (r.uploaded) parts.push('已上傳 ' + r.uploaded + ' 本');
    if (r.removed) parts.push('移除 ' + r.removed + ' 本');
    if (r.unchanged) parts.push(r.unchanged + ' 本未變更');
    if (r.conflicts.length) parts.push(r.conflicts.length + ' 本 GitHub 上較新、未覆蓋');
    return parts.length ? parts.join('，') : '沒有需要同步的內容';
  }

  var autoSyncQueued = null;

  global.NovelGhSync = {
    markDeleted: markDeleted,
    contentHash: contentHash,
    isLocalEnvironment: isLocalEnvironment,
    getBasePath: getBasePath,
    getToken: getToken,
    setToken: setToken,
    getAutoSync: getAutoSync,
    setAutoSync: setAutoSync,
    hasToken: function () { return !!getToken(); },
    fetchManifest: fetchManifest,
    fetchNovelText: fetchNovelText,
    pushAllSeries: pushAllSeries,
    pullRemote: pullRemote,
    bindUi: bindUi,
    maybeAutoSync: function (api) {
      if (!isLocalEnvironment()) return Promise.resolve();
      var tokenEl = document.getElementById('ghToken');
      saveTokenFromInput(tokenEl);
      if (!getAutoSync() || !getToken()) return Promise.resolve();
      // 已有一次自動同步在排隊（還沒開始）就共用它：一次匯入多個檔案只會同步一輪
      if (autoSyncQueued) return autoSyncQueued;
      var queued = enqueueSync(function () {
        autoSyncQueued = null;
        var list = api.getSeriesList();
        if (!list.length && !getDeletedFiles().length) return null;
        return pushAllSeriesNow(list, api.sortVolumes, api.seriesToTxt);
      }).then(function (r) {
        if (!r) return;
        if (r.uploaded || r.removed) api.toast && api.toast('☁️ 自動同步：' + describePush(r));
        else if (r.conflicts.length) api.toast && api.toast('⚠️ ' + r.conflicts.length + ' 本在 GitHub 上有較新版本，未自動覆蓋；請到同步面板處理');
      }).catch(function (e) {
        api.toast && api.toast('自動同步失敗：' + e.message);
      });
      autoSyncQueued = queued;
      return queued;
    }
  };
})(window);
