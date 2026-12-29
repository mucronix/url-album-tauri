"use strict";

// Tauri 2: window.__TAURI__ is injected because withGlobalTauri=true
const { invoke }         = window.__TAURI__.core;
const { convertFileSrc } = window.__TAURI__.core;

const MAX_FAVICON_CONCURRENCY = 5; // intentional per-domain rate limiting
const APP_VERSION = '2.3.5-beta';

// ── Словарь интерфейса ─────────────────────────────────────────────────────
// Словарь кладёт Rust скриптом инициализации до загрузки app.js
// (i18n::init_script): { lang, strings, broken }. Поэтому t() работает и в
// константах ниже, и разметка переводится до первой отрисовки.
// Ключ — всегда литерал: по нему тесты сверяют вызовы со словарём.
// Локальные переменные с именем t не заводить — затенят функцию.
const I18N = window.__UA_I18N__ || { lang: 'ru', strings: {}, broken: [] };
const _pluralRules = new Intl.PluralRules(I18N.lang);

// Фраза с числом — объект категорий Intl.PluralRules, число в ней — {n}.
// Нет ключа — заметная метка ⟦ключ⟧, не пустота.
function t(key, params) {
  let v = I18N.strings[key];
  if (v == null) return `⟦${key}⟧`;
  if (typeof v === 'object') v = v[_pluralRules.select(params?.n ?? 0)] ?? v.other ?? '';
  return params ? v.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m)) : v;
}

// Разметка: data-i18n — текст элемента, data-i18n-title — подсказка.
function applyI18nDom(root = document) {
  root.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });     // i18n: ключ из разметки
  root.querySelectorAll('[data-i18n-title]').forEach(el => { el.title = t(el.dataset.i18nTitle); }); // i18n: ключ из разметки
}
document.documentElement.lang = I18N.lang;
applyI18nDom();
// Разметка переведена — показать окно (style.css скрывает его до этой метки)
document.documentElement.dataset.i18nReady = '1';

// Записать строку в журнал программы. console.error в release-сборке
// недоступен (DevTools отключены), поэтому причины отказов уходят сюда.
function logUi(message) {
  invoke('log_from_ui', { message: String(message) }).catch(() => {});
}

// Ждёт отрисовки кадра — для замеров скорости. Сразу после renderTree стили
// и раскладка ещё не посчитаны, а замирание на больших базах в основном там.
function nextPaint() {
  return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
}

// Строка «Замер:» для правок дерева: изменение в базе (t0→t1), обновление
// allNodes и дерева (t1→t2), правая панель и выделение (t2→t3), раскладка
// и кадр (t3→сейчас). Зовётся после nextPaint. Одинаковые фазы до и после
// перевода на точечные обновления — чтобы замеры сравнивались построчно.
function logTiming(what, t0, t1, t2, t3) {
  const t4 = performance.now();
  const ms = (a, b) => Math.round(b - a);
  logUi(`Замер: ${what} — в базе ${ms(t0, t1)}, обновление ${ms(t1, t2)}, ` +
        `панель ${ms(t2, t3)}, раскладка и кадр ${ms(t3, t4)}, всего ${ms(t0, t4)} мс`);
}

// ── Link checker ─────────────────────────────────────────────────────────
// Column config: id → CSS-var suffix, label, default width
const CHK_COLS = [
  { id: "url",  label: t('chk.col.url'),    cls: "cl-url",  var: "--cw-url",  w: 240, num: false },
  { id: "st",   label: t('chk.col.status'), cls: "cl-st",   var: "--cw-st",   w: 58,  num: false },
  { id: "code", label: t('chk.col.http'),   cls: "cl-code", var: "--cw-code", w: 42,  num: true  },
  { id: "ms",   label: t('chk.col.time'),   cls: "cl-ms",   var: "--cw-ms",   w: 52,  num: true  },
];
let chkSort    = { col: null, asc: true };
let chkResults = [];   // all results for sort/re-render

function applyColWidths(log) {
  CHK_COLS.forEach(c => log.style.setProperty(c.var, c.w + "px"));
}

function buildChkHeader() {
  const head = document.getElementById("chk-log-head");
  const log  = document.getElementById("chk-log");
  head.innerHTML = "";
  applyColWidths(log);

  CHK_COLS.forEach((col, i) => {
    const cell = document.createElement("div");
    cell.className = `${col.cls} chk-col-head`;
    cell.dataset.col = col.id;

    const lbl  = document.createElement("span");
    lbl.textContent = col.label;
    const icon = document.createElement("span");
    icon.className = "chk-sort-icon";
    icon.id = `chk-si-${col.id}`;
    const handle = document.createElement("div");
    handle.className = "chk-resize-handle";

    cell.append(lbl, icon, handle);
    if (i === CHK_COLS.length - 1) cell.style.borderRight = "none";
    head.appendChild(cell);

    // Sort on click (not on handle)
    cell.addEventListener("click", (e) => {
      if (e.target === handle) return;
      if (chkSort.col === col.id) chkSort.asc = !chkSort.asc;
      else { chkSort.col = col.id; chkSort.asc = true; }
      renderChkTable();
    });

    // Resize
    handle.addEventListener("mousedown", (e) => {
      e.stopPropagation(); e.preventDefault();
      const startX = e.clientX, startW = col.w;
      function onMove(ev) {
        col.w = Math.max(36, startW + ev.clientX - startX);
        applyColWidths(log);
      }
      function onUp() {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
      }
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
  });
}

function makeChkRow(r) {
  const row = document.createElement("div");
  let cls, st;
  if (r.skipped)        { cls = "cl-skip"; st = t('chk.st.skipped'); }
  else if (r.timed_out) { cls = "cl-err";  st = t('chk.st.timeout'); }
  else if (r.redirect)  { cls = "cl-warn"; st = t('chk.st.redirect'); }
  else if (r.ok)        { cls = "cl-ok";   st = t('chk.st.ok'); }
  else                  { cls = "cl-err";  st = t('chk.st.error'); }
  const rowCls = r.skipped ? "" : ((!r.ok || r.redirect) ? (r.redirect ? "cl-warn" : "cl-err") : "");
  row.className = "cl-row " + rowCls;
  const ms   = r.ms < 1000 ? t('unit.ms', { n: r.ms }) : t('unit.s', { n: (r.ms/1000).toFixed(1) });
  const code = r.skipped ? "—" : (r.status || (r.timed_out ? t('chk.st.timeout_short') : "—"));
  const urlStr = r.url.replace(/^https?:\/\/(www\.)?/, "");
  row.innerHTML =
    `<div class="cl-url" title="${r.url}">${urlStr}</div>` +
    `<div class="cl-st ${cls}">${st}</div>` +
    `<div class="cl-code">${code}</div>` +
    `<div class="cl-ms">${ms}</div>`;
  return row;
}

function renderChkTable() {
  const body = document.getElementById("chk-log-body");
  const scroll = body.scrollTop;
  body.innerHTML = "";

  let rows = [...chkResults];
  if (chkSort.col) {
    const col = CHK_COLS.find(c => c.id === chkSort.col);
    rows.sort((a, b) => {
      let va, vb;
      if (col.id === "ms")   { va = a.ms    || 0; vb = b.ms    || 0; }
      else if (col.id === "code") { va = a.status || 0; vb = b.status || 0; }
      else if (col.id === "st")   { va = a.ok ? t('chk.st.ok') : t('chk.st.error'); vb = b.ok ? t('chk.st.ok') : t('chk.st.error'); }
      else { va = a.url || ""; vb = b.url || ""; }
      if (col.num || col.id === "ms" || col.id === "code") {
        return chkSort.asc ? va - vb : vb - va;
      }
      return chkSort.asc ? String(va).localeCompare(String(vb)) : String(vb).localeCompare(String(va));
    });
  }
  rows.forEach(r => body.appendChild(makeChkRow(r)));

  // Update sort icons
  CHK_COLS.forEach(c => {
    const icon = document.getElementById(`chk-si-${c.id}`);
    if (icon) icon.textContent = chkSort.col === c.id ? (chkSort.asc ? " ▲" : " ▼") : "";
  });

  body.scrollTop = chkSort.col ? 0 : scroll;
}
const checkerPanel   = document.getElementById("checker-panel");
const chkLogBody     = document.getElementById("chk-log-body");
const chkStatusText  = document.getElementById("chk-status-text");
const chkBarFill     = document.getElementById("chk-bar-fill");
const chkStartBtn    = document.getElementById("chk-start");
const chkPauseBtn    = document.getElementById("chk-pause");
const chkStopBtn     = document.getElementById("chk-stop");
const chkBody        = document.getElementById("chk-body");

const CC = {
  total:     document.getElementById("cc-total"),
  done:      document.getElementById("cc-done"),
  errors:    document.getElementById("cc-errors"),
  redirects: document.getElementById("cc-redirects"),
  timeouts:  document.getElementById("cc-timeouts"),
};

let _ck = {
  bookmarks: [], folderNode: null,
  running: false, paused: false, cancelled: false,
  done: 0, errors: 0, redirects: 0, timeouts: 0,
};

function getBookmarksUnder(folderId) {
  const kids = childrenByParent();
  const result = [];
  const visit = (id) => {
    for (const n of kids.get(id) || []) {
      if (n.kind === "bookmark" && n.url) result.push(n);
      else if (n.kind === "folder") visit(n.id);
    }
  };
  visit(folderId);
  return result;
}

// Re-render tree preserving expanded state
// ── Tree open-state helpers ────────────────────────────────────────────────────

function saveOpenState() {
  return new Set(
    [...treeEl.querySelectorAll('.tree-item.open')]
      .map(el => parseInt(el.dataset.id, 10))
      .filter(n => !isNaN(n))
  );
}

// Дерево ленивое: вложенная папка может быть ещё не построена, поэтому путь
// к каждой строится явно. Порядок openIds тогда не важен, а открытая папка
// внутри свёрнутой остаётся открытой, как было до ленивого дерева.
function restoreOpenState(openIds) {
  openIds.forEach(id => {
    const item = ensureTreePath(id);
    if (item) openTreeFolder(item);
  });
}

// ── Inline folder rename ───────────────────────────────────────────────────────

function startInlineRename(folderId) {
  // Из правой панели папка может лежать в свёрнутой или ещё не построенной
  // ветке — поле ввода в скрытом блоке не получает фокус, и переименование
  // молча не происходит. Раскрываем путь, чтобы строка стала видимой;
  // видимую не трогаем — иначе аккордеон свернул бы соседние ветки.
  let item = treeEl.querySelector(`.tree-item[data-id="${folderId}"]`);
  if (!item || !item.offsetParent) {
    expandTreePath(folderId);
    item = treeEl.querySelector(`.tree-item[data-id="${folderId}"]`);
    item?.scrollIntoView({ block: 'nearest' });
  }
  if (!item) return;
  const labelEl = item.querySelector('.label');
  if (!labelEl) return;
  const orig = labelEl.textContent;

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'tree-inline-rename';
  input.value = orig;
  labelEl.replaceWith(input);
  input.select();

  // Поле стоит внутри строки дерева: щелчок всплывал до неё, строка забирала
  // фокус — и правка закрывалась с сохранением; двойной щелчок раскрывал
  // папку. Мышь внутри поля — только полю. Строка на время правки не
  // перетаскивается, иначе протяжка мышью тащит её вместо выделения текста.
  for (const type of ['mousedown', 'click', 'dblclick']) {
    input.addEventListener(type, e => e.stopPropagation());
  }
  const wasDraggable = item.draggable;
  item.draggable = false;

  let committed = false;

  async function commit() {
    if (committed) return;
    committed = true;
    item.draggable = wasDraggable;
    const newName = input.value.trim() || orig;
    const span = document.createElement('span');
    span.className = 'label';
    span.textContent = newName;
    input.replaceWith(span);
    if (newName !== orig) {
      try {
        await invoke('rename_node', { id: folderId, title: newName });
        const node = allNodes.find(n => n.id === folderId);
        if (node) node.title = newName;
        allFolders = allNodes.filter(n => n.kind === 'folder');
        _applyFolderTitle(folderId, newName);
      } catch(e) { console.error(e); }
    }
  }

  function cancel() {
    if (committed) return;
    committed = true;
    item.draggable = wasDraggable;
    const span = document.createElement('span');
    span.className = 'label';
    span.textContent = orig;
    input.replaceWith(span);
  }

  input.addEventListener('blur', commit);
  input.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter')  { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { cancel(); }
  });
}

// Новое имя папки — во все места, где оно видно: строка дерева, строка правой
// панели и путь сверху, если переименована открытая папка или её предок
// (у открытой ссылки — папка ссылки или её предок). node.title и allFolders
// вызывающий обновляет до вызова: из них собирается путь.
function _applyFolderTitle(id, title) {
  const ti = treeEl.querySelector(`.tree-item[data-id="${id}"] .label`);
  if (ti) ti.textContent = title;
  const rn = gridEl.querySelector(`.card[data-id="${id}"] .row-name`);
  if (rn) rn.textContent = title;

  _refreshBreadcrumbIfOnPath(id);
}

// Путь сверху пересобирается, если узел id — открытая папка, её предок или
// открытая ссылка (у ссылки — также папка ссылки или её предок). Родитель
// ссылки берётся из allNodes: после переноса копия в activeBookmarkNode
// может помнить старый.
function _refreshBreadcrumbIfOnPath(id) {
  const onPath = (fid) => fid != null && fid !== -1 && (fid === id || getAncestorIds(fid).has(id));
  if (activeBookmarkNode) {
    const p = (allNodes.find(n => n.id === activeBookmarkNode.id) ?? activeBookmarkNode).parent;
    if (activeBookmarkNode.id === id || onPath(p)) {
      breadcrumb.textContent = _bookmarkBreadcrumb(p, activeBookmarkNode.title);
    }
  } else if (onPath(activeFolderId)) {
    breadcrumb.textContent = buildBreadcrumbText(activeFolderId);
  }
}

// ── Create folder + select + inline rename ────────────────────────────────────

async function createFolderAndRename(parentId) {
  try {
    const t0 = performance.now();
    const newId = await invoke('create_folder', { parentId, title: t('folder.new_name') });
    const t1 = performance.now();
    const [node] = _applyNodeRows(await invoke('get_nodes', { ids: [newId] }));
    const t2 = performance.now();
    if (node) _attachTreeChild(parentId, node);
    else await refreshTree();   // не должно случаться: узел только что создан
    const t3 = performance.now();

    // If subfolder — expand parent
    if (parentId != null) {
      const parentItem = treeEl.querySelector(`.tree-item[data-id="${parentId}"]`);
      if (parentItem) openTreeFolder(parentItem);
    }

    await selectFolder(newId);
    const t5 = performance.now();
    treeEl.querySelector(`.tree-item[data-id="${newId}"]`)?.scrollIntoView({ block: 'nearest' });
    startInlineRename(newId);

    await nextPaint();
    const t6 = performance.now();
    const ms = (a, b) => Math.round(b - a);
    logUi(`Замер: создание папки — create_folder ${ms(t0, t1)}, get_nodes ${ms(t1, t2)}, ` +
          `вставка в дерево ${ms(t2, t3)}, selectFolder ${ms(t3, t5)}, ` +
          `раскладка и кадр ${ms(t5, t6)}, всего ${ms(t0, t6)} мс`);
  } catch(e) { console.error(e); }
}

async function refreshTree() {
  const openIds = saveOpenState();
  allNodes   = await invoke("get_tree");
  allFolders = allNodes.filter(n => n.kind === "folder");
  renderTree();
  restoreOpenState(openIds);
  if (activeFolderId != null) loadBookmarks(activeFolderId);
}

function openCheckerPanel(folderNode, bookmarkListOverride) {
  const bm = bookmarkListOverride ?? getBookmarksUnder(folderNode?.id ?? -1);
  _ck = { bookmarks: bm, folderNode,
          running: false, paused: false, cancelled: false,
          done: 0, errors: 0, redirects: 0, timeouts: 0 };
  CC.total.textContent     = _ck.bookmarks.length;
  CC.done.textContent      = "0";
  CC.errors.textContent    = "0";
  CC.redirects.textContent = "0";
  CC.timeouts.textContent  = "0";
  chkBarFill.style.width   = "0%";
  chkStatusText.textContent = t('chk.ready');
  chkResults = [];
  chkSort    = { col: null, asc: true };
  buildChkHeader();
  chkLogBody.innerHTML = "";
  chkStartBtn.disabled   = false;
  chkPauseBtn.disabled   = true;
  chkStopBtn.disabled    = true;
  checkerPanel.classList.remove("hidden");
  chkBody.classList.remove("hidden");
}

function addCheckerRow(result, title) {
  chkResults.push({ ...result, title });
  chkLogBody.appendChild(makeChkRow(result));
  chkLogBody.scrollTop = chkLogBody.scrollHeight;
}

async function runChecker() {
  _ck.running = true; _ck.paused = false; _ck.cancelled = false;
  chkStartBtn.disabled  = true;
  chkPauseBtn.disabled  = false;
  chkStopBtn.disabled   = false;

  const total = _ck.bookmarks.length;
  const BATCH = 5;

  for (let i = _ck.done; i < total && !_ck.cancelled; i += BATCH) {
    // Pause: wait until unpaused
    while (_ck.paused && !_ck.cancelled) {
      await new Promise(r => setTimeout(r, 150));
    }
    if (_ck.cancelled) break;

    const batch = _ck.bookmarks.slice(i, i + BATCH);
    await Promise.all(batch.map(async (b) => {
      if (_ck.cancelled) return;
      chkStatusText.textContent = t('chk.checking', { url: b.url });

      const r = await invoke("check_url", { url: b.url }).catch(err => {
        // Отказ САМОГО вызова, а не ответ сервера: команда до своих записей
        // в журнал не дошла, поэтому пишем здесь — иначе ссылка молча уедет
        // в счётчик ошибок без следа. Ответы 4xx/5xx и обрывы связи пишет
        // Rust, дублировать их тут нельзя.
        logUi('проверка ' + b.url + ': вызов не выполнен: ' + (err?.message ?? String(err)));
        return {
          url: b.url, status: 0, ok: false, timed_out: false,
          redirect: null, ms: 0, err: String(err)
        };
      });

      _ck.done++;
      if (!r.ok && !r.skipped) _ck.errors++;
      if (r.redirect)  _ck.redirects++;
      if (r.timed_out) _ck.timeouts++;

      CC.done.textContent      = _ck.done;
      CC.errors.textContent    = _ck.errors;
      CC.redirects.textContent = _ck.redirects;
      CC.timeouts.textContent  = _ck.timeouts;
      chkBarFill.style.width   = Math.round(_ck.done / total * 100) + "%";

      if (!r.ok) {
        // Строка может быть в ещё не построенной ветке — метку берёт createTreeNode
        _brokenIds.add(b.id);
        treeEl.querySelector(`.tree-item[data-id="${b.id}"]`)?.classList.add("broken");
      }
      addCheckerRow(r, b.title);
    }));
  }

  _ck.running = false;
  chkPauseBtn.disabled = true;
  chkStopBtn.disabled  = true;
  chkStartBtn.disabled = _ck.done >= total;
  chkStatusText.textContent = _ck.cancelled
    ? t('chk.stopped', { done: _ck.done, errors: _ck.errors })
    : t('chk.finished', { total, errors: _ck.errors, redirects: _ck.redirects });
  chkBarFill.style.width = _ck.cancelled ? chkBarFill.style.width : "100%";
}

// Draggable panel
(function () {
  const titlebar = document.getElementById("chk-titlebar");
  let drag = { on: false, ox: 0, oy: 0 };
  titlebar.addEventListener("mousedown", (e) => {
    if (e.target.closest("button")) return;
    drag.on = true;
    const r = checkerPanel.getBoundingClientRect();
    // Switch from bottom/right to top/left
    checkerPanel.style.bottom = "auto";
    checkerPanel.style.right  = "auto";
    checkerPanel.style.left   = r.left + "px";
    checkerPanel.style.top    = r.top  + "px";
    drag.ox = e.clientX - r.left;
    drag.oy = e.clientY - r.top;
    e.preventDefault();
  });
  document.addEventListener("mousemove", (e) => {
    if (!drag.on) return;
    const pw = checkerPanel.offsetWidth, ph = checkerPanel.offsetHeight;
    checkerPanel.style.left = Math.max(0, Math.min(window.innerWidth  - pw, e.clientX - drag.ox)) + "px";
    checkerPanel.style.top  = Math.max(0, Math.min(window.innerHeight - ph, e.clientY - drag.oy)) + "px";
  });
  document.addEventListener("mouseup", () => { drag.on = false; });
})();

chkStartBtn.onclick   = () => { if (!_ck.running) runChecker(); };
chkPauseBtn.onclick   = () => {
  _ck.paused = !_ck.paused;
  chkPauseBtn.textContent = _ck.paused ? t('chk.resume') : t('chk.pause');
  chkStatusText.textContent = _ck.paused ? t('chk.paused') : chkStatusText.textContent;
};
chkStopBtn.onclick    = () => { _ck.cancelled = true; _ck.paused = false; };
document.getElementById("chk-close2").onclick  = () => checkerPanel.classList.add("hidden");
document.getElementById("chk-close-btn").onclick = () => checkerPanel.classList.add("hidden");
document.getElementById("chk-collapse").onclick = () => {
  chkBody.classList.toggle("hidden");
  document.getElementById("chk-collapse").textContent =
    chkBody.classList.contains("hidden") ? "□" : "─";
};

// ── Favicon panel ─────────────────────────────────────────────────────────

function showFaviconPanel(total) {
  _faviconTotal = total;
  _faviconDone  = 0;
  _faviconFailed  = 0;
  _faviconStarted = Date.now();
  document.getElementById('fv-done').textContent  = '0';
  document.getElementById('fv-total').textContent = total;
  document.getElementById('fv-bar-fill').style.width = '0%';
  document.getElementById('fv-domain').textContent   = '';
  document.getElementById('favicon-panel').classList.remove('hidden');
  setStatus(t('status.favicon_progress', { done: 0, total }), { sticky: true });
}

function _updateFaviconPanelProgress() {
  document.getElementById('fv-done').textContent = _faviconDone;
  const pct = _faviconTotal > 0 ? Math.round(_faviconDone / _faviconTotal * 100) : 0;
  document.getElementById('fv-bar-fill').style.width = pct + '%';
  setStatus(t('status.favicon_progress', { done: _faviconDone, total: _faviconTotal }), { sticky: true });
}

function hideFaviconPanel() {
  document.getElementById('favicon-panel').classList.add('hidden');
}

function _finishFaviconBatch() {
  document.getElementById('fv-domain').textContent = t('panel.done');
  // _faviconDone — пройдено доменов, вместе с неудачами; итог — как в журнале.
  setStatus(t('status.favicon_done', { ok: _faviconDone - _faviconFailed, failed: _faviconFailed }));
  // Одна строка на весь пакет: для «у меня половина иконок не грузится»
  // сводка полезнее, чем сотня отдельных записей.
  logUi(`favicon, итог пакета: всего ${_faviconTotal}, удалось ${_faviconDone - _faviconFailed}, `
      + `не удалось ${_faviconFailed}, ${Math.round((Date.now() - _faviconStarted) / 1000)}с`);
  const openIds = saveOpenState();
  renderTree();
  restoreOpenState(openIds);
  if (activeFolderId != null) loadFolderContents(activeFolderId);
  setTimeout(hideFaviconPanel, 2000);
}

document.getElementById('fv-cancel-btn').addEventListener('click', () => {
  _faviconCancelled = true;
  _faviconQueue = [];
  hideFaviconPanel();
});

document.getElementById('fv-close-btn').addEventListener('click', () => {
  _faviconCancelled = true;
  _faviconQueue = [];
  hideFaviconPanel();
});

function showThumbPanel(total) {
  _thumbTotal = total;
  _thumbDone  = 0;
  _thumbFailed  = 0;
  _thumbSkipped = 0;
  _thumbStarted = Date.now();
  _thumbBrowsers = new Map();
  _thumbFallback = null;
  document.getElementById('tp-done').textContent  = '0';
  document.getElementById('tp-total').textContent = total;
  document.getElementById('tp-bar-fill').style.width = '0%';
  document.getElementById('tp-label').textContent   = '';
  document.getElementById('thumb-panel').classList.remove('hidden');
  setStatus(t('status.thumb_progress', { done: 0, total }), { sticky: true });
}

function _updateThumbPanelProgress() {
  document.getElementById('tp-done').textContent = _thumbDone;
  const pct = _thumbTotal > 0 ? Math.round(_thumbDone / _thumbTotal * 100) : 0;
  document.getElementById('tp-bar-fill').style.width = pct + '%';
  setStatus(t('status.thumb_progress', { done: _thumbDone, total: _thumbTotal }), { sticky: true });
}

function hideThumbPanel() {
  document.getElementById('thumb-panel').classList.add('hidden');
}

function _finishThumbBatch() {
  document.getElementById('tp-label').textContent = t('panel.done');
  const browsersUsed = [..._thumbBrowsers].map(([b, n]) => `${b} ${n}`).join(', ');
  // _thumbDone — пройдено ссылок, вместе с неудачами и пропущенными; итог — как в журнале.
  const ok = _thumbDone - _thumbFailed - _thumbSkipped;
  const result = _thumbSkipped
    ? t('status.thumbs_done_skipped', { ok, failed: _thumbFailed, skipped: _thumbSkipped })
    : t('status.thumbs_done', { ok, failed: _thumbFailed });
  setStatus(_thumbFallback
    ? t('status.thumbs_done_fallback', { result, browsers: [..._thumbBrowsers.keys()].join(', '), reason: _thumbFallback })
    : result);
  logUi(`скриншоты, итог пакета: всего ${_thumbTotal}, удалось ${ok}, `
      + `не удалось ${_thumbFailed}${_thumbSkipped ? `, пропущено ${_thumbSkipped}` : ''}, `
      + `${Math.round((Date.now() - _thumbStarted) / 1000)}с`
      + (browsersUsed ? `; снято: ${browsersUsed}` : '')
      + (_thumbFallback ? `; запасной: ${_thumbFallback}` : ''));
  setTimeout(hideThumbPanel, 2000);
  if (activeFolderId != null) loadFolderContents(activeFolderId);
  if (activeBookmarkNode) {
    const fresh = allNodes.find(n => n.id === activeBookmarkNode.id);
    if (fresh?.thumb) {
      detailImgEl.src = convertFileSrc(thumbFilePath(fresh.thumb)) + '?t=' + Date.now();
      detailImgEl.style.display = '';
      detailNoImgEl.style.display = 'none';
    }
  }
}

document.getElementById('tp-cancel-btn').addEventListener('click', () => {
  _thumbCancelled = true;
  _thumbQueue = [];
  hideThumbPanel();
});

document.getElementById('tp-close-btn').addEventListener('click', () => {
  _thumbCancelled = true;
  _thumbQueue = [];
  hideThumbPanel();
});

makeDlgDraggable(document.getElementById('thumb-panel'), document.getElementById('tp-titlebar'));

// ── Duplicates finder (full utility) ─────────────────────────────────────────

const dupesOverlay   = document.getElementById("dupes-overlay");
const dupesSummaryEl = document.getElementById("dupes-summary");

makeDlgDraggable(document.getElementById("dupes-dlg"),
  document.querySelector("#dupes-dlg .props-drag-handle"));

let _dGroups      = [];
let _dGroupIdx    = -1;
let _dRowIdx      = -1;
let _dSortCol     = 't';
let _dSortDesc    = false;
let _dRows        = [];
let _dTableInited = false; // listeners added only once

function findDuplicates() {
  const map = new Map();
  allNodes.filter(n => n.kind === "bookmark" && n.url).forEach(n => {
    const key = n.url.toLowerCase().replace(/\/+$/, "");
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(n);
  });
  return [...map.entries()]
    .filter(([, ns]) => ns.length > 1)
    .sort((a, b) => b[1].length - a[1].length)
    .map(([url, nodes]) => ({ url, nodes }));
}

function _dSummary() {
  if (!_dGroups.length) { dupesSummaryEl.textContent = t('dupes.none_found'); return; }
  const total = _dGroups.reduce((s, g) => s + g.nodes.length, 0);
  const extra = _dGroups.reduce((s, g) => s + g.nodes.length - 1, 0);
  dupesSummaryEl.textContent =
    t('dupes.summary', { groups: _dGroups.length, total, extra });
}

function _dRenderGroups() {
  const el = document.getElementById('dupes-groups');
  el.innerHTML = '';
  if (!_dGroups.length) {
    el.innerHTML = `<div class="dup-empty">${t('dupes.empty')}</div>`; return;
  }
  _dGroups.forEach((g, i) => {
    const item = document.createElement('div');
    item.className = 'dupes-group-item' + (i === _dGroupIdx ? ' selected' : '');
    const short = g.url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '');
    item.innerHTML = `<span class="dgi-url" title="${g.url}">${short}</span>`
                   + `<span class="dgi-cnt">${g.nodes.length}</span>`;
    item.addEventListener('click', () => _dSelectGroup(i));
    el.appendChild(item);
  });
}

function _dSortedRows(nodes) {
  return [...nodes].sort((a, b) => {
    let va, vb;
    switch(_dSortCol) {
      case 'u': va = a.url    || ''; vb = b.url    || ''; break;
      case 'f': va = getFolderPath(a.parent) || ''; vb = getFolderPath(b.parent) || ''; break;
      case 'd': {
        // Без даты — в конце при обоих направлениях, как sort_order_sql в Rust
        const da = formatCreated(a.created) ? a.created : '', db = formatCreated(b.created) ? b.created : '';
        if (!da || !db) return (!da) - (!db);
        va = da; vb = db; break;
      }
      default:  va = a.title  || ''; vb = b.title  || ''; break;
    }
    return _dSortDesc ? vb.localeCompare(va) : va.localeCompare(vb);
  });
}

function _dRenderTable(nodes) {
  _dRows    = _dSortedRows(nodes);
  _dRowIdx  = -1;
  const tbody = document.getElementById('dupes-tbody');
  tbody.innerHTML = '';
  if (!_dRows.length) {
    tbody.innerHTML = `<tr><td colspan="4" class="dupes-td" style="text-align:center;color:#888;padding:16px">${t('dupes.no_data')}</td></tr>`;
    return;
  }
  _dRows.forEach((node, i) => {
    const tr = document.createElement('tr');
    tr.className = 'dupes-row';
    const folder = getFolderPath(node.parent) || '—';
    const date   = formatCreated(node.created) || '—';
    tr.innerHTML = `<td class="dupes-td" title="${node.title}"><span>${node.title}</span></td>`
                 + `<td class="dupes-td dupes-td-url" title="${node.url}"><span>${node.url}</span></td>`
                 + `<td class="dupes-td" title="${folder}"><span>${folder}</span></td>`
                 + `<td class="dupes-td" title="${date}"><span>${date}</span></td>`;
    tr.addEventListener('click', async () => {
      _dRowIdx = i;
      tbody.querySelectorAll('.dupes-row').forEach((r,ri) => r.classList.toggle('selected', ri===i));
      _dUpdateBtns();
      navigateToCard(node);
      if (node.parent != null) {
        activeFolderId = node.parent;
        await loadFolderContents(node.parent);
        openDetailView(node);
      }
    });
    tr.addEventListener('dblclick', () => { if (node.url) openWithBrowser(node.url, resolveOpenerForNode(node)); });
    tbody.appendChild(tr);
  });
}

function _dSelectGroup(idx) {
  _dGroupIdx = idx; _dRowIdx = -1;
  _dRenderGroups();
  const g = _dGroups[idx];
  document.getElementById('dupes-right-hdr').textContent =
    g ? t('dupes.header_group', { n: g.nodes.length, url: g.url.replace(/^https?:\/\/(www\.)?/,'').substring(0,60) }) : t('dupes.header');
  _dRenderTable(g?.nodes || []);
  _dUpdateBtns();
}

function _dUpdateBtns() {
  const hasRow   = _dRowIdx >= 0 && _dGroupIdx >= 0;
  const hasGroup = _dGroupIdx >= 0 && (_dGroups[_dGroupIdx]?.nodes.length ?? 0) > 1;
  document.getElementById('dupes-del-one').disabled  = !hasRow;
  document.getElementById('dupes-keep-one').disabled = !hasGroup;
}

// ── Sort & resize init ──────────────────────────────────────────────────────

function _dInitTable() {
  const table = document.getElementById('dupes-table');
  // Sort headers
  document.querySelectorAll('#dupes-table .dupes-th').forEach(th => {
    th.style.position = 'sticky';
    th.addEventListener('click', e => {
      if (e.target.classList.contains('dupes-rsz')) return;
      const col = th.dataset.col;
      if (_dSortCol === col) _dSortDesc = !_dSortDesc;
      else { _dSortCol = col; _dSortDesc = false; }
      document.querySelectorAll('.dupes-th .th-lbl').forEach(l => {
        const c = l.closest('.dupes-th').dataset.col;
        const arr = c === _dSortCol ? (_dSortDesc ? ' ↓' : ' ↑') : '';
        l.textContent = l.textContent.replace(/ [↑↓]$/, '') + arr;
      });
      if (_dGroupIdx >= 0) _dRenderTable(_dGroups[_dGroupIdx].nodes);
    });
  });
  // Resize handles
  document.querySelectorAll('#dupes-table .dupes-rsz').forEach(handle => {
    const th = handle.closest('th');
    handle.addEventListener('mousedown', e => {
      e.preventDefault();
      const startX = e.clientX, startW = th.offsetWidth;
      const v = '--dw-' + th.dataset.col;
      const move = ev => table.style.setProperty(v, Math.max(60, startW + ev.clientX - startX) + 'px');
      const up   = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  });
}

// ── Action buttons ──────────────────────────────────────────────────────────

document.getElementById('dupes-del-one').addEventListener('click', () => {
  if (_dRowIdx < 0 || _dGroupIdx < 0) return;
  const node = _dRows[_dRowIdx];
  const g    = _dGroups[_dGroupIdx];
  deleteConfirm(t('confirm.delete_link', { title: node.title }), async () => {
    await invoke('delete_node', { id: node.id });
    const ai = allNodes.findIndex(n => n.id === node.id);
    if (ai >= 0) allNodes.splice(ai, 1);
    const ni = g.nodes.findIndex(n => n.id === node.id);
    if (ni >= 0) g.nodes.splice(ni, 1);
    if (g.nodes.length < 2) {
      _dGroups.splice(_dGroupIdx, 1);
      _dGroupIdx = Math.min(_dGroupIdx, _dGroups.length - 1);
    }
    _dRowIdx = -1;
    _dSummary(); _dRenderGroups();
    if (_dGroupIdx >= 0) _dSelectGroup(_dGroupIdx);
    else _dRenderTable([]);
    _dUpdateBtns();
    refreshTree();
    loadFolderContents(activeFolderId);
  });
});

document.getElementById('dupes-keep-one').addEventListener('click', () => {
  if (_dGroupIdx < 0) return;
  const g = _dGroups[_dGroupIdx];
  if (!g || g.nodes.length < 2) return;
  const toDelete = g.nodes.slice(1);
  deleteConfirm(t('confirm.delete_dupes', { dupes: t('count.dupes', { n: toDelete.length }) }), async () => {
    for (const node of toDelete) {
      await invoke('delete_node', { id: node.id });
      const ai = allNodes.findIndex(n => n.id === node.id);
      if (ai >= 0) allNodes.splice(ai, 1);
    }
    g.nodes = [g.nodes[0]];
    _dGroups.splice(_dGroupIdx, 1);
    _dGroupIdx = Math.min(_dGroupIdx, _dGroups.length - 1);
    _dRowIdx = -1;
    _dSummary(); _dRenderGroups();
    if (_dGroupIdx >= 0) _dSelectGroup(_dGroupIdx);
    else _dRenderTable([]);
    _dUpdateBtns();
    refreshTree();
  });
});


function closeDupesDialog() { dupesOverlay.classList.add("hidden"); }

document.getElementById("dupes-x").onclick         = closeDupesDialog;
document.getElementById("dupes-close-btn").onclick = closeDupesDialog;

function openDupesDialog() {
  _dGroups   = findDuplicates();
  _dGroupIdx = -1;
  _dRowIdx   = -1;
  _dSortCol  = 't';
  _dSortDesc = false;

  _dSummary();
  if (!_dTableInited) { _dInitTable(); _dTableInited = true; }
  _dRenderGroups();
  // Reset sort arrows
  document.querySelectorAll('.dupes-th .th-lbl').forEach(l => {
    l.textContent = l.textContent.replace(/ [↑↓]$/, '');
  });
  if (_dGroups.length > 0) _dSelectGroup(0);
  else _dRenderTable([]);
  _dUpdateBtns();

  const dlg = document.getElementById("dupes-dlg");
  dlg.style.position = ""; dlg.style.left = ""; dlg.style.top = "";
  raiseOverlay(dupesOverlay);
}
dupesOverlay.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDupesDialog(); });

// ── Delete folder ─────────────────────────────────────────────────────────
// Дети по родителю за один проход по allNodes, порядок — как в allNodes.
// Рекурсия с allNodes.filter на каждом шаге стоила «папки × вся база»: на
// 3 800 папках и 94 800 узлах окно «Переместить в…» открывалось ~17 с.
// Строится при каждом вызове, без кэша: кэш пришлось бы сбрасывать при
// каждой точечной правке, а один проход — миллисекунды.
function childrenByParent() {
  const map = new Map();
  for (const n of allNodes) {
    const key = n.parent ?? null;
    let list = map.get(key);
    if (!list) map.set(key, list = []);
    list.push(n);
  }
  return map;
}

function collectSubtreeIds(folderId) {
  const kids = childrenByParent();
  const ids = new Set();
  const visit = (id) => {
    ids.add(id);
    for (const n of kids.get(id) || []) visit(n.id);
  };
  visit(folderId);
  return ids;
}

// Ленивое дерево строит детей из node.children, заполненного в buildTree.
// Точечное удаление без renderTree обязано убрать узел и оттуда, иначе при
// первом раскрытии родителя удалённое снова появится в дереве.
function _detachTreeChild(parentId, id) {
  if (parentId == null) return;
  const parent = allNodes.find(n => n.id === parentId);
  if (parent?.children) parent.children = parent.children.filter(c => c.id !== id);
}

// Отладочная сверка точечного состояния с базой: Ctrl+Alt+Shift+V (runVerifyState),
// только при включённом журнале; пункта в меню нет — сверка нужна нам, а не
// пользователю (убран к 2.3.3). Перечитывает get_tree и сравнивает с allNodes: набор
// узлов, поля, node.children, порядок построенных веток дерева, бейджи, «+»
// у папок и порядок строк правой панели. Итог — одна строка журнала.
async function _verifyState() {
  const t0 = performance.now();
  const fresh = await invoke('get_tree');
  const errs = [];
  const err = (m) => errs.push(m);

  const mine = new Map(allNodes.map(n => [n.id, n]));
  const db   = new Map(fresh.map(n => [n.id, n]));
  for (const id of db.keys())   if (!mine.has(id)) err(`нет в allNodes: ${id}`);
  for (const id of mine.keys()) if (!db.has(id))   err(`лишний в allNodes: ${id}`);

  // thumb в JS после снимка — полный путь, в базе — имя файла: сравниваем имя
  const base = (v) => v == null || v === '' ? null : String(v).split(/[\\/]/).pop().split('?')[0];
  const FIELDS = ['parent', 'kind', 'title', 'url', 'favicon', 'note', 'created',
                  'visited', 'sort_idx', 'count', 'opener'];
  for (const [id, d] of db) {
    const m = mine.get(id);
    if (!m) continue;
    for (const f of FIELDS) {
      if ((m[f] ?? null) !== (d[f] ?? null)) err(`${id}.${f}: ${JSON.stringify(m[f])} ≠ ${JSON.stringify(d[f])}`);
    }
    if (base(m.thumb) !== base(d.thumb)) err(`${id}.thumb: ${m.thumb} ≠ ${d.thumb}`);
  }

  // node.children против детей, выведенных из parent
  const kids = childrenByParent();
  const ids  = (list) => list.map(n => n.id).join(',');
  const sortedIds = (list) => ids([...list].sort(foldersFirst));
  for (const n of allNodes) {
    if (n.kind !== 'folder') continue;
    const want = sortedIds(kids.get(n.id) || []);
    const have = sortedIds(n.children || []);
    if (want !== have) err(`${n.id}.children: [${have}] ≠ [${want}]`);
  }

  // Построенные ветки дерева: порядок строк, бейдж, «+»
  const rowIds = (container) => [...container.children]
    .map(w => w.querySelector(':scope > .tree-item'))
    .filter(Boolean).map(it => Number(it.dataset.id)).filter(id => id !== -1).join(',');
  const rootWant = sortedIds(kids.get(null) || []);
  if (rowIds(treeEl) !== rootWant) err(`корень дерева: [${rowIds(treeEl)}] ≠ [${rootWant}]`);
  for (const item of treeEl.querySelectorAll('.tree-item[data-kind="folder"]')) {
    const id = Number(item.dataset.id);
    if (id === -1) continue;
    const n = mine.get(id);
    if (!n) { err(`строка дерева без узла: ${id}`); continue; }
    const ch = item.parentElement.querySelector(':scope > .tree-children');
    const want = sortedIds(kids.get(id) || []);
    if (ch && rowIds(ch) !== want) err(`ветка ${id}: [${rowIds(ch)}] ≠ [${want}]`);
    const badge = item.querySelector(':scope > .tree-count')?.textContent ?? '';
    const wantBadge = db.get(id)?.count > 0 ? String(db.get(id).count) : '';
    if (badge !== wantBadge) err(`бейдж ${id}: «${badge}» ≠ «${wantBadge}»`);
    const plus = !!item.querySelector(':scope > .arrow')?.dataset.hasChildren;
    if (plus !== want.length > 0) err(`«+» у ${id}: ${plus}`);
  }

  // Правая панель: папки, затем ссылки, каждые по sort_idx
  if (activeFolderId != null && activeFolderId !== -1 && !gridEl.classList.contains('hidden')) {
    const list = kids.get(activeFolderId) || [];
    const bySort = (a, b) => (a.sort_idx ?? 0) - (b.sort_idx ?? 0) || a.id - b.id;
    const want = ids([...list.filter(n => n.kind === 'folder').sort(bySort),
                      ...list.filter(n => n.kind === 'bookmark').sort(bySort)]);
    const have = [...gridEl.querySelectorAll(':scope > .card')].map(c => c.dataset.id).join(',');
    if (have !== want) err(`правая панель ${activeFolderId}: [${have}] ≠ [${want}]`);
  }

  const ms = Math.round(performance.now() - t0);
  logUi(errs.length === 0
    ? `Сверка: совпадает, ${fresh.length} узлов, ${ms} мс`
    : `Сверка: ${errs.length} расхождений, ${ms} мс; первые: ${errs.slice(0, 20).join('; ')}`);
  return { nodes: fresh.length, errors: errs.length, ms };
}

// Запуск сверки из меню «Справка» и по Ctrl+Alt+Shift+V. На большой базе
// get_tree идёт ~2 с: без отклика человек жмёт повторно, и прогоны шли
// параллельно, каждый дольше (до 10 с). Поэтому — надпись сразу, один прогон
// за раз, итог в окне, а не во временной строке состояния.
let _verifyRunning = false;
async function runVerifyState() {
  if (!appSettings.logEnabled || _verifyRunning) return;
  _verifyRunning = true;
  setStatus('Сверка…', { sticky: true });
  try {
    const r = await _verifyState();
    showNotice('Сверка с базой', r.errors === 0
      ? `Совпадает: ${r.nodes} узлов, ${r.ms} мс.`
      : `Расхождений: ${r.errors} (${r.ms} мс). Подробности — в журнале, строка «Сверка:».`);
  } catch (err) {
    logUi(`Сверка: отказ — ${err}`);
    showNotice('Сверка с базой', `Не удалось: ${err}`);
  } finally {
    clearStatus();
    _verifyRunning = false;
  }
}

// ── Точечные обновления без get_tree ────────────────────────────────────────
// Строки из get_nodes — в allNodes: замена полей по id или вставка нового узла.
// sort_idx и count берутся только отсюда, не вычисляются в JS: Rust ставит
// MAX(sort_idx)+1 по всем детям родителя, а у корня в MAX попадает и корзина.
// Возвращает узлы allNodes в порядке строк.
function _applyNodeRows(rows) {
  const byId = new Map(allNodes.map(n => [n.id, n]));
  const out = rows.map(r => {
    const n = byId.get(r.id);
    if (n) return Object.assign(n, r);   // children у строки нет — остаются прежние
    const fresh = { ...r, children: [] };
    allNodes.push(fresh);
    return fresh;
  });
  allFolders = allNodes.filter(n => n.kind === 'folder');
  updateStatusLeft();
  return out;
}

// Отступ строки дерева — по числу предков, как в createTreeNode.
function _treeDepth(node) {
  return node.parent == null ? 0 : getAncestorIds(node.parent).size + 1;
}

// Бейдж папки в дереве по node.count; строки нет — ничего не делать.
function _updateFolderBadge(id) {
  if (id == null) return;
  const n    = allNodes.find(x => x.id === id);
  const item = treeEl.querySelector(`.tree-item[data-id="${id}"]`);
  if (!n || !item) return;
  let badge = item.querySelector(':scope > .tree-count');
  if (n.count > 0) {
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'tree-count';
      item.appendChild(badge);
    }
    badge.textContent = n.count;
  } else {
    badge?.remove();
  }
}

// Пара к _detachTreeChild: узел — в parent.children и, если ветка родителя
// уже построена, строкой в нужное место (по foldersFirst). Не построена —
// ленивая сборка подхватит узел из children. У родителя не было детей —
// ставится «+» и сборщик ветки.
function _attachTreeChild(parentId, node) {
  let siblings;
  if (parentId != null) {
    const parent = allNodes.find(n => n.id === parentId);
    if (!parent) return;
    if (!parent.children) parent.children = [];
    if (!parent.children.some(c => c.id === node.id)) parent.children.push(node);
    siblings = parent.children;
  } else {
    siblings = allNodes.filter(n => n.parent == null);
  }

  let container = treeEl;
  if (parentId != null) {
    const pItem = treeEl.querySelector(`.tree-item[data-id="${parentId}"]`);
    if (!pItem) return;
    if (!_treeChildBuilders.has(pItem)) {
      pItem.querySelector(':scope > .arrow').dataset.hasChildren = '1';
      _installChildBuilder(pItem, allNodes.find(n => n.id === parentId), _treeDepth(node) - 1);
      return;
    }
    container = pItem.parentElement.querySelector(':scope > .tree-children');
    if (!container) return;
  }
  if (container.querySelector(`:scope > div > .tree-item[data-id="${node.id}"]`)) return;

  const byId = new Map(siblings.map(n => [n.id, n]));
  const before = [...container.children].find(w => {
    const id = Number(w.querySelector(':scope > .tree-item')?.dataset.id);
    if (id === -1) return true;                    // Корзина — всегда последней
    const sib = byId.get(id);
    return sib && foldersFirst(node, sib) < 0;
  });
  container.insertBefore(createTreeNode(node, _treeDepth(node)), before || null);
}

// Строка узла уходит из дерева вместе с построенной веткой. Ушёл последний
// ребёнок — у родителя снимаются «+», раскрытие и сборщик, как у папки без детей.
function _detachTreeRow(parentId, id) {
  _detachTreeChild(parentId, id);
  treeEl.querySelector(`.tree-item[data-id="${id}"]`)?.parentElement.remove();
  if (parentId == null) return;
  const parent = allNodes.find(n => n.id === parentId);
  const pItem  = treeEl.querySelector(`.tree-item[data-id="${parentId}"]`);
  if (!pItem || parent?.children?.length) return;
  delete pItem.querySelector(':scope > .arrow').dataset.hasChildren;
  pItem.classList.remove('open');
  pItem.parentElement.querySelector(':scope > .tree-children')?.remove();
  _treeChildBuilders.delete(pItem);
}

// Перенос после move_node: узел и оба родителя — из get_nodes (sort_idx
// ставит Rust, count меняется у обоих при переносе ссылки). Строка переезжает
// на новое место; раскрытое внутри перенесённой папки остаётся раскрытым,
// выделенная строка в ней — выделенной. false — точечно не вышло.
async function _applyMovedNode(id, oldParent, newParent) {
  const rows = await invoke('get_nodes', { ids: [id, oldParent, newParent].filter(x => x != null) });
  const row  = rows.find(r => r.id === id);
  if (!row || (row.parent ?? null) !== (newParent ?? null)) return false;

  const oldItem    = treeEl.querySelector(`.tree-item[data-id="${id}"]`);
  const activeId   = oldItem?.parentElement.querySelector('.tree-item.active')?.dataset.id;
  const openInside = oldItem
    ? new Set([...oldItem.parentElement.querySelectorAll('.tree-item.open')].map(el => Number(el.dataset.id)))
    : new Set();
  _detachTreeRow(oldParent, id);

  const node = _applyNodeRows(rows).find(n => n.id === id);
  _attachTreeChild(newParent, node);
  _updateFolderBadge(oldParent);
  _updateFolderBadge(newParent);
  if (openInside.size) restoreOpenState(openInside);
  if (activeId) treeEl.querySelector(`.tree-item[data-id="${activeId}"]`)?.classList.add('active');
  _refreshBreadcrumbIfOnPath(id);
  return true;
}

function removeSubtreeFromState(ids) {
  for (let i = allNodes.length - 1; i >= 0; i--) {
    if (ids.has(allNodes[i].id)) allNodes.splice(i, 1);
  }
  allFolders = allNodes.filter(n => n.kind === "folder");
}

function deleteFolder(node) {
  if (!node || node.id === -1) return;
  const ids     = collectSubtreeIds(node.id);
  const total   = ids.size - 1;   // exclude the folder itself
  deleteConfirm(total > 0
      ? t('confirm.delete_folder_content', { title: node.title, n: total })
      : t('confirm.delete_folder', { title: node.title }), async () => {
    const nextEl = findNextAfterDelete(node.id);

    await invoke("delete_folder", { id: node.id }).catch(console.error);

    removeSubtreeFromState(ids);
    _detachTreeChild(node.parent, node.id);

    // Surgical: remove folder wrapper (takes tree-children with it)
    treeEl.querySelector(`.tree-item[data-id="${node.id}"]`)?.parentElement?.remove();

    // Clear grid/detail if they showed something deleted
    if (ids.has(activeFolderId)) {
      activeFolderId = null;
      gridEl.innerHTML = "";
      emptyHint.classList.remove("hidden");
    }
    if (ids.has(activeBookmarkNode?.id)) {
      clearSelection();
    }

    // Navigate to next/prev item
    if (nextEl) {
      const nextNode = allNodes.find(n => n.id === parseInt(nextEl.dataset.id));
      if (nextNode) {
        nextEl.scrollIntoView({ block: "nearest" });
        if (nextNode.kind === "folder") selectFolder(nextNode.id);
        else selectTreeBookmark(nextNode);
      }
    } else if (node.parent != null) {
      selectFolder(node.parent);
    }
    if (activeFolderId === -1) loadTrashContents();
  });
}

// ── Sort folder ───────────────────────────────────────────────────────────
async function sortFolder(folderNode, by, desc) {
  try {
    const newOrder = await invoke("sort_folder", { folderId: folderNode.id, by, desc });

    // Reorder tree children without re-rendering
    const folderItem = treeEl.querySelector(`.tree-item[data-id="${folderNode.id}"]`);
    const childrenEl = folderItem?.parentElement?.querySelector(":scope > .tree-children");
    if (childrenEl) {
      const orderMap = new Map(newOrder.map((id, idx) => [String(id), idx]));
      const wrappers = [...childrenEl.children];
      wrappers.sort((a, b) => {
        const ia = a.querySelector(".tree-item")?.dataset.id || "";
        const ib = b.querySelector(".tree-item")?.dataset.id || "";
        return (orderMap.get(ia) ?? 9999) - (orderMap.get(ib) ?? 9999);
      });
      wrappers.forEach(w => childrenEl.appendChild(w));
    }

    // Sync allNodes sort_idx from newOrder so loadFolderContents renders correct order
    newOrder.forEach((id, idx) => {
      const n = allNodes.find(n => n.id === id);
      if (n) n.sort_idx = idx;
    });

    // Reload grid if this folder is shown
    if (activeFolderId === folderNode.id) loadBookmarks(folderNode.id);
  } catch (err) { console.error("sort_folder:", err); }
}

// ── Folder context menu ───────────────────────────────────────────────────
// Opens a nested float submenu from an item already inside a float submenu.
// Вызовов сейчас нет: единственное вложенное подменю ушло вместе с форматом
// синхронизации. Функция сохранена намеренно, это не забытый мусор — вложенное
// подменю понадобится снова в очереди («Открыть с помощью», мультивыбор ссылок).
function wireNestedFloat(trigger, buildFn) {
  let nestedEl = null;
  let nestedTimer = null;

  function openNested() {
    clearTimeout(nestedTimer);
    if (nestedEl) return;
    nestedEl = buildFn();
    nestedEl.style.cssText =
      "position:fixed;display:block;z-index:1002;background:#fff;" +
      "border:1px solid #ababab;box-shadow:2px 3px 8px rgba(0,0,0,.22);" +
      "padding:2px 0;min-width:170px;font-family:Segoe UI,system-ui,sans-serif;" +
      "font-size:12px;color:#000;user-select:none;";
    document.body.appendChild(nestedEl);

    const tr = trigger.getBoundingClientRect();
    const pr = trigger.closest("[style*='position:fixed']")?.getBoundingClientRect() || tr;
    let left = pr.right - 1, top = tr.top;
    const sw = nestedEl.offsetWidth, sh = nestedEl.offsetHeight;
    if (left + sw > window.innerWidth  - 4) left = pr.left - sw + 1;
    if (top  + sh > window.innerHeight - 4) top  = window.innerHeight - sh - 4;
    nestedEl.style.left = left + "px";
    nestedEl.style.top  = top  + "px";
    trigger.classList.add("sub-open");

    nestedEl.addEventListener("mouseenter", () => clearTimeout(nestedTimer));
    nestedEl.addEventListener("mouseleave", closeNested);
  }

  function closeNested() {
    nestedTimer = setTimeout(() => {
      nestedEl?.remove(); nestedEl = null;
      trigger.classList.remove("sub-open");
    }, 140);
  }

  trigger.addEventListener("mouseenter", openNested);
  trigger.addEventListener("mouseleave", (e) => {
    if (nestedEl?.contains(e.relatedTarget)) { clearTimeout(nestedTimer); return; }
    closeNested();
  });

  // Cleanup when parent float closes
  return () => { nestedEl?.remove(); nestedEl = null; };
}

function buildExportSubmenu(folderNode) {
  const sub = document.createElement("div");
  sub.className = "ctx-submenu";

  const doExport = (cmd) => {
    hideContextMenu();
    invoke(cmd, { folderId: folderNode.id })
      .then(saved => { if (saved) setStatus(t('status.export_done')); })   // false — окно закрыли
      .catch(err => {
        // console.error в release недоступен — причина (нет прав, диск полон)
        // терялась целиком, пользователь видел только «Ошибка экспорта».
        logUi(`экспорт (${cmd}) не удался: ${err}`);
        setStatus(t('status.export_failed'));
      });
  };

  sub.appendChild(ctxItem("import", t('menu.transfer.to_html'), null, () => doExport("export_folder_html")));
  sub.appendChild(ctxItem("props",  t('menu.transfer.to_txt'),  null, () => doExport("export_folder_txt")));

  return sub;
}

// Открывать через…: подменю выбора обработчика открытия для корневой папки
function buildOpenerSubmenu(folderNode) {
  const sub = document.createElement("div");
  sub.className = "ctx-submenu";
  const cur = allNodes.find(n => n.id === folderNode.id)?.opener || null;

  const setOpener = async (val) => {
    await invoke("set_folder_opener", { id: folderNode.id, opener: val }).catch(console.error);
    await refreshTree();
  };

  // Браузер по умолчанию (сброс opener в NULL) — галочка, если opener не задан
  sub.appendChild(ctxItem(cur ? null : "check", DEFAULT_BROWSER_LABEL, null, () => setOpener(null)));
  sub.appendChild(ctxSep());

  // Браузеры из списка (кроме элемента "default") — галочка у текущего
  browsers.filter(b => b.path !== "default").forEach(b => {
    sub.appendChild(ctxItem(cur === b.path ? "check" : null, b.name, null, () => setOpener(b.path)));
  });
  sub.appendChild(ctxSep());

  // Обзор… — выбрать exe вручную
  sub.appendChild(ctxItem("openwith", t('ctx.opener.browse'), null, async () => {
    const p = await invoke("pick_browser_file").catch(() => null);
    if (p) await setOpener(p);
  }));

  return sub;
}

// Generic: wires a float submenu from a main context menu trigger.
function wireMainContextFloat(trigger, buildSubFn) {
  const FLOAT_CSS =
    "position:fixed;display:block;z-index:1000;background:#fff;" +
    "border:1px solid #ababab;box-shadow:2px 3px 8px rgba(0,0,0,.22);" +
    "padding:2px 0;min-width:210px;" +
    "font-family:Segoe UI,system-ui,sans-serif;" +
    "font-size:12px;color:#000;user-select:none;";

  trigger.addEventListener("mouseenter", () => {
    clearTimeout(_subTimer);
    if (_subTrigger === trigger) return;
    if (_subEl) { _subEl.remove(); _subEl = null; }
    if (_subTrigger) _subTrigger.classList.remove("sub-open");
    _subTrigger = trigger;
    trigger.classList.add("sub-open");

    const sub = buildSubFn();
    sub.style.cssText = FLOAT_CSS;
    document.body.appendChild(sub);
    _subEl = sub;

    const mr = ctxMenuEl.getBoundingClientRect();
    const tr = trigger.getBoundingClientRect();
    const sw = sub.offsetWidth, sh = sub.offsetHeight;
    let left = mr.right - 1, top = tr.top;
    if (left + sw > window.innerWidth  - 4) left = mr.left - sw + 1;
    if (left < 4) left = 4;   // узкое окно: ни справа, ни слева не влезло — поверх меню
    if (top  + sh > window.innerHeight - 4) top  = window.innerHeight - sh - 4;
    sub.style.left = left + "px";
    sub.style.top  = top  + "px";

    sub.addEventListener("mouseenter", () => clearTimeout(_subTimer));
    sub.addEventListener("mouseleave", scheduleSubClose);
  });
  trigger.addEventListener("mouseleave", (e) => {
    if (_subEl?.contains(e.relatedTarget)) { clearTimeout(_subTimer); return; }
    scheduleSubClose();
  });
}

// Tracks last sort per folder: Map<folderId, {by, desc}>
const _sortState = new Map();

function buildSortSubmenu(folderNode) {
  const sub = document.createElement("div");
  sub.className = "ctx-submenu";
  const cur = _sortState.get(folderNode.id);

  const S = (label, by) => {
    const active = cur?.by === by;
    const desc   = active ? !cur.desc : false; // toggle on repeat click
    const arrow  = active ? (cur.desc ? " ▼" : " ▲") : "";
    return ctxItem(null, label + arrow, null, () => {
      _sortState.set(folderNode.id, { by, desc });
      hideContextMenu();
      sortFolder(folderNode, by, desc);
    });
  };

  sub.appendChild(S(t('ctx.sort.by_title'),   "title"));
  sub.appendChild(ctxSep());
  sub.appendChild(S(t('ctx.sort.by_created'), "created"));
  sub.appendChild(ctxSep());
  sub.appendChild(S(t('ctx.sort.by_url'),     "url"));
  return sub;
}

function buildFolderImportSubmenu(folderNode) {
  const sub = document.createElement("div");
  sub.className = "ctx-submenu";

  const addItem = (icon, label, action) => {
    sub.appendChild(ctxItem(icon, label, null, () => {
      hideContextMenu();
      invokeFolderImport(action, folderNode.id);
    }));
  };

  addItem("browser", t('menu.transfer.from_browser'), "import-from-browser");
  sub.appendChild(ctxSep());
  addItem("import",  t('menu.transfer.from_html'),    "import-html");
  addItem("import",  t('menu.transfer.from_txt'),     "import-txt-lines");
  sub.appendChild(ctxSep());
  addItem("folder",  t('menu.transfer.from_uadat'),   "import-folder");

  return sub;
}

async function invokeFolderImport(action, parentId) {
  try {
    let count = 0;
    switch (action) {
      case 'import-from-browser':
        openBrowserImportDialog();
        return;
      case 'import-html':
        count = (await invoke('import_html', { parentId })) ?? 0;   // null — окно закрыли
        break;
      // Один пункт на два формата: что за файл — решает Rust по содержимому.
      // Ошибку ловим здесь, а не общим `catch` ниже: у этой команды есть
      // осмысленный отказ («слишком много папок с таким именем»), и он должен
      // дойти до человека, а не в консоль, которой в release нет.
      case 'import-txt-lines': {
        let res;
        try {
          res = await invoke('import_txt_file', { parentId });
        } catch (e) {
          showNotice(t('notice.txt_import'), String(e));
          return;
        }
        if (!res) return;   // окно закрыли
        reportTxtImport(res);
        count = res.links + res.folders;
        break;
      }
      case 'import-folder':
        count = (await invoke('import_uadat_pick', { parentId })) ?? 0;
        break;
    }
    if (count > 0) {
      allNodes = await invoke('get_tree');
      allFolders = allNodes.filter(n => n.kind === 'folder');
      renderTree();
      selectFolder(parentId);
    }
  } catch(e) {
    console.error('invokeFolderImport:', e);
  }
}

function addSubTrigger(label, icon) {
  const el = ctxItem(icon, label, null, null, false);
  el.classList.add("ctx-has-sub");
  const arrow = document.createElement("span");
  arrow.className = "ctx-arrow";
  arrow.textContent = "▶";
  el.appendChild(arrow);
  return el;
}

function showFolderContextMenu(e, folderNode) {
  e.preventDefault();
  e.stopPropagation();
  closeSubFloat();
  ctxMenuEl.innerHTML = "";

  if (folderNode.id === -1) {
    ctxMenuEl.appendChild(ctxItem("trash-bin", t('ctx.trash.empty'), null, () => {
      hideContextMenu();
      deleteConfirm(t('confirm.empty_trash'), async () => {
        await invoke('empty_trash');
        allNodes = await invoke('get_tree');
        allFolders = allNodes.filter(n => n.kind === 'folder');
        const openIds = saveOpenState();
        renderTree();
        restoreOpenState(openIds);
        if (activeFolderId === -1) loadTrashContents();
      });
    }));
    ctxMenuEl.querySelectorAll(".ctx-item:not(.ctx-has-sub)").forEach(it => {
      it.addEventListener("mouseenter", () => { clearTimeout(_subTimer); closeSubFloat(); });
    });
    ctxMenuEl.classList.remove("hidden");
    const mw = ctxMenuEl.offsetWidth, mh = ctxMenuEl.offsetHeight;
    ctxMenuEl.style.left = Math.min(e.clientX, window.innerWidth  - mw - 4) + "px";
    ctxMenuEl.style.top  = Math.min(e.clientY, window.innerHeight - mh - 4) + "px";
    return;
  }

  // ── Folder management ──────────────────────────────────────────────────
  ctxMenuEl.appendChild(ctxItem("new", t('ctx.folder.new'), null, () => {
    hideContextMenu();
    createFolderAndRename(folderNode.id);
  }));
  ctxMenuEl.appendChild(ctxItem("edit", t('ctx.folder.rename'), "F2", () => {
    hideContextMenu();
    startInlineRename(folderNode.id);
  }));
  ctxMenuEl.appendChild(ctxItem("folder", t('ctx.move_to'), null, () => {
    hideContextMenu();
    openMoveToDialog(folderNode);
  }));
  ctxMenuEl.appendChild(ctxSep());

  // ── Transfer ───────────────────────────────────────────────────────────
  const impEl = addSubTrigger(t('ctx.folder.import'), "import");
  wireMainContextFloat(impEl, () => buildFolderImportSubmenu(folderNode));
  ctxMenuEl.appendChild(impEl);

  const expEl = addSubTrigger(t('ctx.folder.export'), "backup");
  wireMainContextFloat(expEl, () => buildExportSubmenu(folderNode));
  ctxMenuEl.appendChild(expEl);
  ctxMenuEl.appendChild(ctxSep());

  // ── Operations ─────────────────────────────────────────────────────────
  ctxMenuEl.appendChild(ctxItem("verify", t('ctx.folder.check'), null, () => {
    hideContextMenu();
    openCheckerPanel(folderNode);
  }));
  ctxMenuEl.appendChild(ctxItem("favicon", t('ctx.folder.favicons'), null, () => {
    hideContextMenu();
    startFaviconBatch(folderNode, true);
  }));
  ctxMenuEl.appendChild(ctxItem("refresh", t('ctx.folder.thumbs'), null, () => {
    hideContextMenu();
    startThumbBatch(folderNode);
  }));
  ctxMenuEl.appendChild(ctxSep());

  // ── Открывать через… (только корневая папка) ─────────────────────────────
  if (folderNode.parent === null) {
    const openerEl = addSubTrigger(t('ctx.folder.opener'), "openwith");
    wireMainContextFloat(openerEl, () => buildOpenerSubmenu(folderNode));
    ctxMenuEl.appendChild(openerEl);
    ctxMenuEl.appendChild(ctxSep());
  }

  // ── Sort ───────────────────────────────────────────────────────────────
  const sortEl = addSubTrigger(t('ctx.folder.sort'), "sort");
  wireMainContextFloat(sortEl, () => buildSortSubmenu(folderNode));
  ctxMenuEl.appendChild(sortEl);
  ctxMenuEl.appendChild(ctxSep());
  ctxMenuEl.appendChild(ctxItem("trash", t('ctx.folder.delete'), "Del", () => {
    hideContextMenu();
    deleteFolder(folderNode);
  }));

  // ── Properties ─────────────────────────────────────────────────────────
  ctxMenuEl.appendChild(ctxSep());
  ctxMenuEl.appendChild(ctxItem("props", t('ctx.props'), "F4", () => {
    hideContextMenu();
    openFolderPropsDialog(folderNode);
  }));

  ctxMenuEl.querySelectorAll(".ctx-item:not(.ctx-has-sub)").forEach(it => {
    it.addEventListener("mouseenter", () => { clearTimeout(_subTimer); closeSubFloat(); });
  });

  ctxMenuEl.classList.remove("hidden");
  const mw = ctxMenuEl.offsetWidth, mh = ctxMenuEl.offsetHeight;
  ctxMenuEl.style.left = Math.min(e.clientX, window.innerWidth  - mw - 4) + "px";
  ctxMenuEl.style.top  = Math.min(e.clientY, window.innerHeight - mh - 4) + "px";
}

// ── Thumb operations ─────────────────────────────────────────────────────
let _isRefreshing = false;
const detailLoadingOverlay = document.getElementById("detail-loading-overlay");

async function refreshThumb(node) {
  if (!node.url || _isRefreshing) return;
  _isRefreshing = true;

  // Switch to detail view so the overlay is visible
  if (activeBookmarkNode?.id !== node.id) {
    showDetailView(node);
    await new Promise(r => setTimeout(r, 40));
  }

  detailLoadingOverlay.classList.add("visible");

  try {
    const shot = await invoke("refresh_thumb", {
      id: node.id,
      url: node.url,
      width:   appSettings.thumbWidth   || 1280,
      height:  appSettings.thumbHeight  || 800,
      timeout: appSettings.thumbTimeout || 12,
    });
    const newPath = shot.filename;
    _noteShotFallback(shot);

    if (activeBookmarkNode?.id === node.id) activeBookmarkNode.thumb = newPath;
    _applyThumbToCard(node.id, node.title, newPath);

    // Update detail image
    detailImgEl.src             = convertFileSrc(thumbFilePath(newPath)) + "?t=" + Date.now();
    detailImgEl.style.display   = "";
    detailNoImgEl.style.display = "none";
    detailImgEl.onerror = () => {};
  } catch (err) {
    // console.error в release недоступен — это и было молчащее место: человек
    // жал «Обновить рисунок», overlay гас, и ничего не происходило.
    // В журнал не пишем: do_screenshot уже записал и команду, и итог
    // («файла нет» с длительностью). Наше дело — показать причину.
    showNotice(t('notice.thumb'), err === SHOT_BUSY ? SHOT_BUSY_TEXT
      : typeof err === 'string' ? err
      : t('notice.thumb_failed', { e: err?.message ?? String(err) }));
  } finally {
    detailLoadingOverlay.classList.remove("visible");
    _isRefreshing = false;
  }
}

function _applyThumbToCard(id, title, newPath) {
  const n = allNodes.find(n => n.id === id);
  // visited в базе обнулил store_thumb — дата рисунка теперь по файлу
  if (n) { n.thumb = newPath; n.visited = null; }
  // Если эта ссылка открыта в detail-view — обновить картинку сразу, без клика
  if (activeBookmarkNode?.id === id) {
    activeBookmarkNode.thumb = newPath;
    activeBookmarkNode.visited = null;
    _showItemStatus(activeBookmarkNode);
    detailImgEl.src = convertFileSrc(thumbFilePath(newPath)) + '?v=' + Date.now();
    detailImgEl.style.display = '';
    detailNoImgEl.style.display = 'none';
  }
  const card = gridEl.querySelector(`.card[data-id="${id}"]`);
  if (!card) return;
  card.dataset.thumb = newPath;
  const thumbDiv = card.querySelector('.card-thumb');
  if (!thumbDiv) return;
  thumbDiv.innerHTML = '';
  const img = document.createElement('img');
  img.src = convertFileSrc(thumbFilePath(newPath)) + '?v=' + Date.now();
  img.onerror = () => { img.remove(); thumbDiv.appendChild(makeNoImg(title)); };
  thumbDiv.appendChild(img);
}

async function clearThumb(node) {
  await invoke("clear_thumb", { id: node.id }).catch(console.error);
  const n = allNodes.find(n => n.id === node.id);
  if (n) n.thumb = null;

  // Update grid card
  const card = gridEl.querySelector(`.card[data-id="${node.id}"]`);
  if (card) {
    const thumbEl = card.querySelector(".card-thumb");
    if (thumbEl) { thumbEl.innerHTML = ""; thumbEl.appendChild(makeNoImg(node.title)); }
  }

  // Update detail view
  if (activeBookmarkNode?.id === node.id) {
    activeBookmarkNode.thumb = null;
    _showItemStatus(activeBookmarkNode);
    detailImgEl.style.display  = "none";
    detailNoImgEl.style.display = "";
    setNoImgPlaceholder({ ...node, thumb: null });
  }
}

// ── Confirm dialog ────────────────────────────────────────────────────────
const confirmOverlay = document.getElementById("confirm-overlay");
const confirmMsg     = document.getElementById("confirm-msg");
let   _confirmCb     = null;

// Bring any overlay to the DOM front (correct stacking when multiple overlays are open)
function raiseOverlay(el) {
  document.body.appendChild(el);
  el.classList.remove("hidden");
}

function showConfirm(msg, onOk) {
  confirmMsg.textContent = msg;
  _confirmCb = onOk;
  raiseOverlay(confirmOverlay); // confirm must be above ALL other dialogs
  setTimeout(() => document.getElementById("confirm-ok")?.focus(), 20);
}
function deleteConfirm(msg, onOk) {
  if (!appSettings.confirmDelete) { onOk(); return; }
  showConfirm(msg, onOk);
}
function closeConfirm() { confirmOverlay.classList.add("hidden"); _confirmCb = null; }

document.getElementById("confirm-x").onclick      = closeConfirm;
document.getElementById("confirm-cancel").onclick  = closeConfirm;
document.getElementById("confirm-ok").onclick      = () => { const cb = _confirmCb; closeConfirm(); cb?.(); };

// ── Notice dialog (alert-style, одна кнопка OK) ───────────────────────────
const noticeOverlay = document.getElementById("notice-overlay");
const noticeTitle   = document.getElementById("notice-title");
const noticeMsg     = document.getElementById("notice-msg");

let _noticeCb = null;

function showNotice(title, message, onClose) {
  noticeTitle.textContent = title;
  noticeMsg.textContent   = message;
  _noticeCb = onClose || null;
  raiseOverlay(noticeOverlay);
  setTimeout(() => document.getElementById("notice-ok")?.focus(), 20);
}
// Колбэк срабатывает при ЛЮБОМ закрытии — OK, крестик, Esc: все три пути
// проходят через closeNotice (Esc глобальный хэндлер кликает по .dlg-close).
function closeNotice() {
  noticeOverlay.classList.add("hidden");
  const cb = _noticeCb;
  _noticeCb = null;
  cb?.();
}

document.getElementById("notice-x").onclick  = closeNotice;   // крестик
document.getElementById("notice-ok").onclick = closeNotice;   // OK
// Esc — через глобальный keydown-хэндлер (app.js ~3370): закрывает верхний .dlg-overlay кликом по .dlg-close (#notice-x)

// ── About dialog ───────────────────────────────────────────────────────
function openAboutDialog() {
  document.getElementById('about-version').textContent = APP_VERSION;
  raiseOverlay(document.getElementById('about-overlay'));
}
function closeAboutDialog() {
  document.getElementById('about-overlay').classList.add('hidden');
}
document.getElementById('about-x').onclick  = closeAboutDialog;   // крестик
document.getElementById('about-ok').onclick = closeAboutDialog;   // OK
// Esc — тот же глобальный хэндлер, что у notice (клик по .dlg-close верхнего .dlg-overlay)
document.getElementById('about-link-license').addEventListener('click', e => {
  e.preventDefault();
  openWithBrowser('https://www.gnu.org/licenses/gpl-3.0.html', 'default');
});
document.getElementById('about-link-repo').addEventListener('click', e => {
  e.preventDefault();
  openWithBrowser('https://github.com/mucronix/url-album-tauri', 'default');
});
document.getElementById('about-link-site').addEventListener('click', e => {
  e.preventDefault();
  openWithBrowser('https://joomfan.com/katalog/ad/programmy-dlya-windows/url-album', 'default');
});

// ── Delete bookmark ───────────────────────────────────────────────────────
// Returns all currently visible (not inside closed branch) tree items.
function getVisibleTreeItems() {
  return [...treeEl.querySelectorAll(".tree-item")].filter(el => {
    let p = el.parentElement;
    while (p && p !== treeEl) {
      if (p.classList.contains("tree-children") && !p.classList.contains("open")) return false;
      p = p.parentElement;
    }
    return true;
  });
}

// Finds the best item to select after deleting deletedId.
function findNextAfterDelete(deletedId) {
  const items = getVisibleTreeItems();
  const idx   = items.findIndex(el => el.dataset.id === String(deletedId));
  if (idx < 0) return null;
  if (idx + 1 < items.length) return items[idx + 1];  // next down
  if (idx - 1 >= 0)           return items[idx - 1];  // previous up
  return null;
}

// Updates the count badge on a folder after one bookmark is removed.
function decrementFolderBadge(parentId) {
  if (parentId == null) return;
  const pNode = allNodes.find(n => n.id === parentId && n.kind === "folder");
  if (!pNode || pNode.count <= 0) return;
  pNode.count--;
  const folderItem = treeEl.querySelector(`.tree-item[data-id="${parentId}"]`);
  const badge = folderItem?.querySelector(".tree-count");
  if (!badge) return;
  if (pNode.count > 0) badge.textContent = pNode.count;
  else badge.remove();
}

function deleteBookmark(node) {
  // Выделенная в списке папка: Del и пункты меню — со всем содержимым, как из дерева
  if (node.kind === 'folder') { deleteFolder(node); return; }
  deleteConfirm(t('confirm.delete_link', { title: node.title }), async () => {
    // Capture next item BEFORE DOM changes
    const nextEl = findNextAfterDelete(node.id);

    await invoke("delete_node", { id: node.id }).catch(console.error);

    // Update in-memory state
    const idx = allNodes.findIndex(n => n.id === node.id);
    if (idx >= 0) allNodes.splice(idx, 1);
    allFolders = allNodes.filter(n => n.kind === "folder");
    _detachTreeChild(node.parent, node.id);

    // Surgical DOM update — no renderTree(), no collapse
    decrementFolderBadge(node.parent);
    treeEl.querySelector(`.tree-item[data-id="${node.id}"]`)?.parentElement?.remove();
    gridEl.querySelector(`.card[data-id="${node.id}"]`)?.remove();

    // If grid now empty, show hint
    if (activeFolderId === node.parent && gridEl.children.length === 0) {
      emptyHint.classList.remove("hidden");
    }

    // If detail view was showing this node, clear it
    if (activeBookmarkNode?.id === node.id) {
      activeBookmarkNode = null;
      hideDetailView();
    }

    // Navigate to next/prev item
    if (nextEl) {
      const nextNode = allNodes.find(n => n.id === parseInt(nextEl.dataset.id));
      if (!nextNode) return;
      nextEl.scrollIntoView({ block: "nearest" });
      if (nextNode.kind === "folder") selectFolder(nextNode.id);
      else selectTreeBookmark(nextNode);
    } else if (node.parent != null) {
      // Nothing left — go to parent folder
      selectFolder(node.parent);
    }
    if (activeFolderId === -1) loadTrashContents();
  });
}

// ── Draggable dialog helper ────────────────────────────────────────────────
function makeDlgDraggable(dlgEl, handleEl) {
  dlgEl.dataset.dragInit = '1';   // пометка: окно уже draggable (системный цикл его пропустит)
  let drag = { on: false, ox: 0, oy: 0 };
  handleEl.addEventListener("mousedown", (e) => {
    if (e.target.closest("button")) return;
    const r = dlgEl.getBoundingClientRect();
    dlgEl.style.position = "fixed";
    dlgEl.style.margin   = "0";
    dlgEl.style.bottom   = "auto";
    dlgEl.style.right    = "auto";
    dlgEl.style.left     = r.left + "px";
    dlgEl.style.top      = r.top  + "px";
    drag = { on: true, ox: e.clientX - r.left, oy: e.clientY - r.top };
    e.preventDefault();
  });
  document.addEventListener("mousemove", (e) => {
    if (!drag.on) return;
    const w = dlgEl.offsetWidth, h = dlgEl.offsetHeight;
    dlgEl.style.left = Math.max(0, Math.min(window.innerWidth  - w, e.clientX - drag.ox)) + "px";
    dlgEl.style.top  = Math.max(0, Math.min(window.innerHeight - h, e.clientY - drag.oy)) + "px";
  });
  document.addEventListener("mouseup", () => { drag.on = false; });
}

// Дата создания в базе — «ГГГГ-ММ-ДД чч:мм:сс» (db::init переводит и старые
// даты ua.dat). Показ — по формату словаря (format.datetime: в ru
// «ДД.ММ.ГГГГ чч:мм», в en «ГГГГ-ММ-ДД чч:мм»). Нет даты или не разобрана —
// пустая строка: у старых ссылок не показываем ничего, не «01.01.1970».
function formatCreated(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/.exec(s || '');
  return m ? formatDateTime(m[1], m[2], m[3], m[4], m[5]) : '';
}

// То же для Date (время файла снимка, местное).
function formatLocalDate(d) {
  const p = (x) => String(x).padStart(2, '0');
  return formatDateTime(d.getFullYear(), p(d.getMonth() + 1), p(d.getDate()), p(d.getHours()), p(d.getMinutes()));
}

// Поля — уже строками нужной длины (месяц, день, часы, минуты — две цифры).
function formatDateTime(yyyy, mm, dd, HH, MM) {
  return t('format.datetime', { yyyy, mm, dd, HH, MM });
}

// Середина строки состояния, как в старом URL-Album: «Добавлено» и «Рисунок»
// выделенной ссылки; null — очистить. Дата рисунка — visited из ua.dat
// (store_thumb обнуляет её при новом снимке), иначе время файла снимка.
// Ответ get_thumb_time приходит позже: если выделение за это время сменилось,
// он отбрасывается по номеру вызова.
let _sbItemSeq = 0;
function _showItemStatus(node) {
  const seq = ++_sbItemSeq;
  const n = node ? (allNodes.find(x => x.id === node.id) ?? node) : null;
  const created = formatCreated(n?.created);
  const thumbEl = document.getElementById('sb-thumb');
  document.getElementById('sb-created').textContent = created ? t('status.added', { date: created }) : '';
  thumbEl.textContent = '';
  if (!n?.thumb) return;
  const visited = formatCreated(n.visited);
  if (visited) { thumbEl.textContent = t('status.thumb_date', { date: visited }); return; }
  invoke('get_thumb_time', { filename: n.thumb }).then(ms => {
    if (seq === _sbItemSeq && ms != null) thumbEl.textContent = t('status.thumb_date', { date: formatLocalDate(new Date(ms)) });
  }).catch(() => {});
}

// ── Link properties dialog ─────────────────────────────────────────────────
const propsOverlay = document.getElementById("props-overlay");
const propsTitle   = document.getElementById("props-title");
const propsUrl     = document.getElementById("props-url");
const propsNote    = document.getElementById("props-note");
let   propsNode    = null;

makeDlgDraggable(document.getElementById("props-dlg"), document.querySelector("#props-dlg .props-drag-handle"));

function openPropsDialog(node) {
  propsNode        = node;
  propsTitle.value = node.title || "";
  propsUrl.value   = node.url   || "";
  // Заметку — из allNodes: сюда приходят и копии узла (nodeFromCard,
  // контекстное меню), а правка на месте обновляет только allNodes.
  propsNote.value  = allNodes.find(n => n.id === node.id)?.note ?? node.note ?? "";
  const thumbEl = document.getElementById("props-thumb");
  thumbEl.textContent = node.thumb || "—";
  thumbEl.title       = node.thumb || "";
  // Дата — из allNodes, как и заметка: сюда приходят и копии узла
  const created = formatCreated((allNodes.find(n => n.id === node.id) ?? node).created);
  document.getElementById("props-created").textContent = created;
  document.getElementById("props-created-row").style.display = created ? "" : "none";
  // Reset drag position
  const dlg = document.getElementById("props-dlg");
  dlg.style.position = ""; dlg.style.left = ""; dlg.style.top = ""; dlg.style.margin = "";
  raiseOverlay(propsOverlay);
  setTimeout(() => propsTitle.focus(), 30);
}

function closePropsDialog() { propsOverlay.classList.add("hidden"); propsNode = null; }

async function savePropsDialog() {
  if (!propsNode) return false;
  const title = propsTitle.value.trim();
  const url   = propsUrl.value.trim();
  const note  = propsNote.value;
  if (!title) { propsTitle.focus(); return false; }
  await invoke("update_bookmark", { id: propsNode.id, title, url, note }).catch(console.error);
  const n = allNodes.find(n => n.id === propsNode.id);
  if (n) Object.assign(n, { title, url, note });
  const ti = treeEl.querySelector(`.tree-item[data-id="${propsNode.id}"] .label`);
  if (ti) ti.textContent = title;
  const card = gridEl.querySelector(`.card[data-id="${propsNode.id}"]`);
  if (card) {
    const ct = card.querySelector(".row-name"), cu = card.querySelector(".row-addr");
    if (ct) ct.textContent = title;
    if (cu) { cu.textContent = url; cu.title = url; }
    card.dataset.url = url;
  }
  if (activeBookmarkNode?.id === propsNode.id) {
    Object.assign(activeBookmarkNode, { title, url, note });
    // Immediately refresh detail panel — no restart or re-select needed
    detailUrlEl.textContent = url;
    detailUrlEl.title = url;
    breadcrumb.textContent = _bookmarkBreadcrumb(propsNode.parent, title);
  }
  _applyNoteToUI(propsNode.id, _storedNote(note));  // info-bar, карточка, подсказка в гриде
  return true;
}

document.getElementById("props-x").onclick      = closePropsDialog;
document.getElementById("props-cancel").onclick  = closePropsDialog;
document.getElementById("props-ok").onclick      = async () => { if (await savePropsDialog()) closePropsDialog(); };
// No click-outside-to-close — user could lose typed data
propsOverlay.addEventListener("keydown", (e) => {
  if (e.key === "Enter")  document.getElementById("props-ok").click();
  if (e.key === "Escape") closePropsDialog();
});

// ── Folder properties dialog ───────────────────────────────────────────────
const fpropsOverlay = document.getElementById("fprops-overlay");
const fpropsTitle   = document.getElementById("fprops-title");
let   fpropsNode    = null;

makeDlgDraggable(document.getElementById("fprops-dlg"), document.querySelector("#fprops-dlg .props-drag-handle"));

function getFolderStats(folderId) {
  const kids = childrenByParent();
  let links = 0, folders = 0;
  const visit = (id) => {
    (kids.get(id) || []).forEach(n => {
      if (n.kind === "bookmark") links++;
      else { folders++; visit(n.id); }
    });
  };
  visit(folderId);
  return { links, folders };
}

function openFolderPropsDialog(node) {
  fpropsNode        = node;
  fpropsTitle.value = node.title || "";
  const stats = getFolderStats(node.id);
  document.getElementById("fprops-links").textContent   = stats.links;
  document.getElementById("fprops-folders").textContent = stats.folders;
  document.getElementById("fprops-path").textContent    = getFolderPath(node.id) || node.title;
  const dlg = document.getElementById("fprops-dlg");
  dlg.style.position = ""; dlg.style.left = ""; dlg.style.top = ""; dlg.style.margin = "";
  raiseOverlay(fpropsOverlay);
  setTimeout(() => fpropsTitle.focus(), 30);
}

function closeFolderPropsDialog() { fpropsOverlay.classList.add("hidden"); fpropsNode = null; }

async function saveFolderPropsDialog() {
  if (!fpropsNode) return false;
  const title = fpropsTitle.value.trim();
  if (!title) { fpropsTitle.focus(); return false; }
  await invoke("rename_node", { id: fpropsNode.id, title }).catch(console.error);
  const n = allNodes.find(n => n.id === fpropsNode.id);
  if (n) n.title = title;
  allFolders = allNodes.filter(n => n.kind === "folder");
  _applyFolderTitle(fpropsNode.id, title);
  return true;
}

document.getElementById("fprops-x").onclick      = closeFolderPropsDialog;
document.getElementById("fprops-cancel").onclick  = closeFolderPropsDialog;
document.getElementById("fprops-ok").onclick      = async () => { if (await saveFolderPropsDialog()) closeFolderPropsDialog(); };
// No click-outside-to-close — user could lose typed data
fpropsOverlay.addEventListener("keydown", (e) => {
  if (e.key === "Enter")  document.getElementById("fprops-ok").click();
  if (e.key === "Escape") closeFolderPropsDialog();
});

// ── Move To dialog ────────────────────────────────────────────────────────
let _moveToNode = null;

function openMoveToDialog(node) {
  _moveToNode = node;
  const sel = document.getElementById('move-to-folder');
  sel.innerHTML = '';

  const excluded = node.kind === 'folder' ? collectSubtreeIds(node.id) : new Set();

  // Root option — skip if node is already at root
  if (node.parent !== null) {
    const rootOpt = document.createElement('option');
    rootOpt.value = '';
    rootOpt.textContent = t('moveto.root');
    sel.appendChild(rootOpt);
  }

  const kids = childrenByParent();
  const addOpts = (parentId, depth) => {
    const children = (kids.get(parentId) || [])
      .filter(n => n.kind === 'folder')
      .sort((a, b) => (a.sort_idx ?? 0) - (b.sort_idx ?? 0) || a.id - b.id);
    for (const f of children) {
      if (excluded.has(f.id)) continue;   // сама папка и её потомки — пропустить и рекурсию
      if (f.id !== node.parent) {
        const opt = document.createElement('option');
        opt.value = f.id;
        opt.textContent = '   '.repeat(depth) + (depth > 0 ? '└ ' : '') + f.title;
        sel.appendChild(opt);
      }
      addOpts(f.id, depth + 1);
    }
  };
  addOpts(null, 0);

  raiseOverlay(document.getElementById('move-to-overlay'));
  setTimeout(() => sel.focus(), 30);
}

(function() {
  const overlay = document.getElementById('move-to-overlay');
  const sel     = document.getElementById('move-to-folder');

  function close() {
    overlay.classList.add('hidden');
    _moveToNode = null;
  }

  document.getElementById('move-to-x').onclick      = close;
  document.getElementById('move-to-cancel').onclick  = close;

  document.getElementById('move-to-ok').onclick = async () => {
    if (!_moveToNode) return;
    const v         = sel.value;
    const newParent = v === '' ? null : parseInt(v, 10);
    const okBtn     = document.getElementById('move-to-ok');
    okBtn.disabled  = true;
    const openIds   = saveOpenState();
    const id        = _moveToNode.id;
    const oldParent = allNodes.find(n => n.id === id)?.parent ?? null;
    try {
      const t0 = performance.now();
      await invoke('move_node', { id, newParent });
      const t1 = performance.now();
      close();
      const point = await _applyMovedNode(id, oldParent, newParent)
        .catch(err => { logUi(`«Переместить в…»: точечное обновление не удалось — ${err}`); return false; });
      if (!point) {
        allNodes   = await invoke('get_tree');
        allFolders = allNodes.filter(n => n.kind === 'folder');
        renderTree();
        restoreOpenState(openIds);
      }
      if (newParent !== null) {
        // Папка назначения может лежать в ещё не построенных ветках —
        // сначала раскрыть путь к ней, как при переходе из поиска
        expandTreePath(newParent);
        const ti = treeEl.querySelector(`.tree-item[data-id="${newParent}"]`);
        if (ti) openTreeFolder(ti);
      }
      const t2 = performance.now();
      if (activeFolderId != null && (!point || activeFolderId === oldParent || activeFolderId === newParent)) {
        await loadFolderContents(activeFolderId);
      }
      const t3 = performance.now();
      nextPaint().then(() => logTiming('«Переместить в…»', t0, t1, t2, t3));
    } catch(e) {
      showNotice(t('moveto.title'), t('notice.move_failed', { e }));
    } finally {
      okBtn.disabled = false;
    }
  };

  overlay.addEventListener('keydown', e => {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter')  document.getElementById('move-to-ok').click();
  });
})();

// ── DB Properties dialog ──────────────────────────────────────────────────
const dbpropsOverlay = document.getElementById('dbprops-overlay');

function openDbPropertiesDialog() {
  invoke('get_db_properties')
    .then(props => {
      document.getElementById('dbp-path').textContent      = props.path;
      document.getElementById('dbp-size').textContent      = formatBytes(props.size_bytes);
      document.getElementById('dbp-folders').textContent   = props.folder_count;
      document.getElementById('dbp-bookmarks').textContent = props.bookmark_count;
      const dlg = document.getElementById('dbprops-dlg');
      dlg.style.position = ''; dlg.style.left = ''; dlg.style.top = ''; dlg.style.margin = '';
      raiseOverlay(dbpropsOverlay);
      dbpropsOverlay.classList.remove('hidden');
    })
    .catch(console.error);
}

function formatBytes(bytes) {
  if (bytes < 1024) return t('unit.bytes', { n: bytes });
  if (bytes < 1024 * 1024) return t('unit.kb', { n: (bytes / 1024).toFixed(1) });
  return t('unit.mb', { n: (bytes / (1024 * 1024)).toFixed(2) });
}

document.getElementById('dbprops-x').onclick    = () => dbpropsOverlay.classList.add('hidden');
document.getElementById('dbp-ok-btn').onclick   = () => dbpropsOverlay.classList.add('hidden');
document.getElementById('dbp-clear-btn').onclick = () => {
  dbpropsOverlay.classList.add('hidden');
  handleMenuAction('clear-db');
};

makeDlgDraggable(
  document.getElementById('dbprops-dlg'),
  document.querySelector('#dbprops-dlg .props-drag-handle')
);

// ── Active link helper ────────────────────────────────────────────────────
function getActiveLink() {
  return activeBookmarkNode
    || allNodes.find(n => String(n.id) === gridEl.querySelector(".card.selected")?.dataset.id);
}

// ── Испорченные файлы настроек ───────────────────────────────────────────
// Пустой catch на разборе такого файла — это молчаливая потеря данных:
// применяются умолчания, и первое же сохранение затирает файл. Человек теряет
// настроенную панель или список браузеров и не понимает почему.
//
// Собираем ВСЕ испорченные файлы за время запуска и показываем ОДНО окно:
// если испорчены и settings.json, и browsers.json, человек не должен закрывать
// два окна подряд.
const brokenConfigs = [];

async function noteBrokenConfig(file, err) {
  if (brokenConfigs.includes(file)) return;
  brokenConfigs.push(file);
  const reason = (err && err.message) ? err.message : String(err);
  // console.error в release недоступен, DevTools нет — только журнал.
  logUi(file + ' не разобран: ' + reason);
  try {
    await invoke('backup_bad_config', { file });
  } catch (e) {
    logUi('копию ' + file + '.bad сделать не удалось: ' + e);
  }
}

// then — после закрытия окна (или сразу, если окна нет): следующее окно
// запуска не должно затереть это.
function reportBrokenConfigs(then) {
  if (!brokenConfigs.length) { then?.(); return; }
  const names = brokenConfigs.join(t('list.sep'));
  const bads  = brokenConfigs.map(f => f + '.bad').join(t('list.sep'));
  showNotice(t('settings.title'), brokenConfigs.length > 1
    ? t('notice.configs_broken_many', { names, bads })
    : t('notice.configs_broken_one', { names, bads }), then);
}

// Файлы lang\, которые не разобрались: Rust их не читал, работает встроенный
// перевод (строка в журнале — от Rust).
function reportBrokenLang() {
  if (!I18N.broken?.length) return;
  showNotice(t('notice.lang_broken.title'),
    t('notice.lang_broken.msg', { files: I18N.broken.map(f => 'lang\\' + f).join(', ') }));
}

// ── Browser list ─────────────────────────────────────────────────────────
let browsers        = [{ name: t('browser.default_label'), path: "default" }];
let defaultBrowserPath = "default";

// Подпись записи "default" — по path, не по name из browsers.json: имя в файле
// могло остаться с другого языка; сам файл не трогаем.
const DEFAULT_BROWSER_LABEL = t('browser.default_label');
function browserLabel(b) { return b.path === "default" ? DEFAULT_BROWSER_LABEL : b.name; }

// File-based portable storage for browser list
async function loadBrowsersConfig() {
  let json;
  try {
    json = await invoke('load_browsers_config');
  } catch(e) { json = ''; }   // файла ещё нет — ниже отработает миграция
  if (json) {
    try {
      const data = JSON.parse(json);
      if (Array.isArray(data.browsers) && data.browsers.length) browsers = data.browsers;
      if (data.default) defaultBrowserPath = data.default;
      return;
    } catch(e) {
      // Файл есть, но не разобрался. Выходим ДО миграции из localStorage:
      // та вызывает saveBrowsersConfig() и затёрла бы browsers.json прямо
      // сейчас, ещё до первого сохранения из интерфейса.
      await noteBrokenConfig('browsers.json', e);
      return;
    }
  }
  // Migrate from localStorage if exists
  try {
    const s = localStorage.getItem("ua_browsers");
    if (s) {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed) && parsed.length) {
        browsers = parsed;
        defaultBrowserPath = localStorage.getItem("ua_default_browser") || "default";
        await saveBrowsersConfig();
        localStorage.removeItem("ua_browsers");
        localStorage.removeItem("ua_default_browser");
      }
    }
  } catch(e) {}
}

async function saveBrowsersConfig() {
  try {
    await invoke('save_browsers_config', {
      json: JSON.stringify({ browsers, default: defaultBrowserPath })
    });
  } catch(e) { console.error('saveBrowsersConfig:', e); }
}

function saveBrowsers() { saveBrowsersConfig(); }
function getDefaultBrowserPath() { return defaultBrowserPath; }
function setDefaultBrowserPath(p) { defaultBrowserPath = p; saveBrowsersConfig(); }

function openWithBrowser(url, path) {
  // Единственная точка выхода в Rust — сюда сходятся все способы открыть ссылку.
  // Раньше здесь стоял console.error: в release-сборке консоли нет, DevTools
  // отключены, и отказ («браузер не найден», «нет программы для ссылок этого
  // вида») пропадал бесследно — программа молчала в ответ на клик.
  // В журнал не пишем: отказ уже записан в Rust — и в `open_url`, и
  // в `open_url_with`, с причиной. Здесь осталось только показать его человеку.
  invoke("open_url_with", { url, browser: path || "default" })
    .catch(e => showNotice(t('notice.open_link'), (e && e.message) ? e.message : String(e)));
}

function findRootFolder(node) {
  let cur = node;
  while (cur && cur.parent != null) {
    cur = allNodes.find(n => n.id === cur.parent);
  }
  return cur; // узел уровня корня (parent==null), либо сам node если предок не найден
}

function resolveOpenerForNode(node) {
  const root = findRootFolder(node);
  return (root && root.opener) ? root.opener : getDefaultBrowserPath();
}

// ── Open With picker ─────────────────────────────────────────────────────
(function () {
  const overlay = document.getElementById("openwith-overlay");
  const list    = document.getElementById("openwith-list");
  let   _owUrl  = "", _owPath = "default";

  window.showOpenWithDialog = function (url) {
    if (!url) return;
    if (browsers.length <= 1) { openWithBrowser(url, "default"); return; }
    _owUrl = url; _owPath = browsers[0]?.path || "default";
    list.innerHTML = "";
    browsers.forEach((b, i) => {
      const el = document.createElement("div");
      el.className = "dlg-browser-entry" + (i === 0 ? " selected" : "");
      el.textContent = browserLabel(b);
      el.addEventListener("click", () => {
        list.querySelectorAll(".dlg-browser-entry").forEach(e => e.classList.remove("selected"));
        el.classList.add("selected"); _owPath = b.path;
      });
      el.addEventListener("dblclick", () => { openWithBrowser(_owUrl, b.path); overlay.classList.add("hidden"); });
      list.appendChild(el);
    });
    raiseOverlay(overlay);
  };

  document.getElementById("openwith-x").onclick      = () => overlay.classList.add("hidden");
  document.getElementById("openwith-cancel").onclick  = () => overlay.classList.add("hidden");
  document.getElementById("openwith-ok").onclick      = () => { openWithBrowser(_owUrl, _owPath); overlay.classList.add("hidden"); };
})();

// ── Context menu ─────────────────────────────────────────────────────────
let ctxTarget = null;
const ctxMenuEl = document.getElementById("ctx-menu");

function ctxItem(icon, label, shortcut, action, disabled) {
  const el  = document.createElement("div");
  el.className = "ctx-item" + (disabled ? " ctx-disabled" : "");

  const ic = document.createElement("span");
  ic.className = "ctx-icon";
  ic.innerHTML = ICONS[icon] || "";

  const tx = document.createElement("span");
  tx.className = "ctx-text";
  tx.textContent = label;

  el.append(ic, tx);

  if (shortcut) {
    const sc = document.createElement("span");
    sc.className = "ctx-shortcut";
    sc.textContent = shortcut;
    el.appendChild(sc);
  }

  if (!disabled && action) {
    el.addEventListener("click", () => { hideContextMenu(); action(); });
  }
  return el;
}

function ctxSep() {
  const el = document.createElement("div");
  el.className = "ctx-sep";
  return el;
}

// ── Floating submenu (appended to body, position:fixed) ──────────────────
let _subTimer   = null;
let _subTrigger = null;   // the .ctx-has-sub element currently active
let _subEl      = null;   // the floating submenu div in document.body

function closeSubFloat() {
  clearTimeout(_subTimer);
  if (_subEl)      { _subEl.remove(); _subEl = null; }
  if (_subTrigger) { _subTrigger.classList.remove("sub-open"); _subTrigger = null; }
}

function scheduleSubClose() {
  _subTimer = setTimeout(closeSubFloat, 160);
}

function openSubFloat(trigger, node) {
  clearTimeout(_subTimer);
  if (_subTrigger === trigger) return;   // already open for this trigger

  // Close previous
  if (_subEl) { _subEl.remove(); _subEl = null; }
  if (_subTrigger) _subTrigger.classList.remove("sub-open");

  _subTrigger = trigger;
  trigger.classList.add("sub-open");

  // Build submenu items
  const sub = document.createElement("div");
  sub.className = "ctx-submenu";
  browsers.forEach(b => {
    const it = ctxItem("openwith", browserLabel(b), null,
      () => { hideContextMenu(); openWithBrowser(node.url, b.path); });
    sub.appendChild(it);
  });
  sub.appendChild(ctxSep());
  sub.appendChild(ctxItem("gear", t('ctx.open_with.browsers'), null,
    () => { hideContextMenu(); openBrowsersDialog(); }));

  // Fixed positioning — no parent stacking context issues
  sub.style.position = "fixed";
  sub.style.display  = "block";
  sub.style.zIndex   = "1000";
  document.body.appendChild(sub);
  _subEl = sub;

  // Calculate position from menu and trigger rects
  const menuR = ctxMenuEl.getBoundingClientRect();
  const trigR = trigger.getBoundingClientRect();
  const sw    = sub.offsetWidth;
  const sh    = sub.offsetHeight;

  let left = menuR.right - 1;           // flush against menu right edge
  let top  = trigR.top;

  if (left + sw > window.innerWidth  - 4) left = menuR.left - sw + 1;
  if (top  + sh > window.innerHeight - 4) top  = window.innerHeight - sh - 4;

  sub.style.left = left + "px";
  sub.style.top  = top  + "px";

  // Keep submenu alive while mouse is over it
  sub.addEventListener("mouseenter", () => clearTimeout(_subTimer));
  sub.addEventListener("mouseleave", scheduleSubClose);
}

function wireSubFloat(trigger, node) {
  trigger.addEventListener("mouseenter", () => openSubFloat(trigger, node));
  trigger.addEventListener("mouseleave", (e) => {
    // If moving directly into the floating submenu — don't close
    if (_subEl && _subEl.contains(e.relatedTarget)) {
      clearTimeout(_subTimer);
      return;
    }
    scheduleSubClose();
  });
}

function showContextMenu(e, node) {
  e.preventDefault();
  e.stopPropagation();
  ctxTarget = node;
  closeSubFloat();
  ctxMenuEl.innerHTML = "";

  const hasThumb = !!node.thumb;

  ctxMenuEl.appendChild(
    ctxItem("link", t('ctx.link.open'), null,
      // Через резолвер, как и двойной клик по этой же ссылке: иначе два
      // способа открыть одну ссылку дают разные браузеры.
      () => openWithBrowser(node.url, resolveOpenerForNode(node)))
  );

  // "Открыть с помощью" — NO submenu child; float created on hover
  const owEl = ctxItem("openwith", t('ctx.link.open_with'), null, null, false);
  owEl.classList.add("ctx-has-sub");
  const arrow = document.createElement("span");
  arrow.className = "ctx-arrow";
  arrow.textContent = "▶";
  owEl.appendChild(arrow);
  wireSubFloat(owEl, node);     // wire float submenu
  ctxMenuEl.appendChild(owEl);

  ctxMenuEl.appendChild(ctxSep());

  ctxMenuEl.appendChild(
    ctxItem("image",   t('ctx.link.open_thumb'),  "",
      // Отказ теперь настоящий (ShellExecuteW), и его надо показать: без catch
      // это молчаливый unhandled rejection — файл удалён, а в ответ ничего.
      () => invoke("open_file", { path: thumbFilePath(node.thumb) })
              .catch(e => showNotice(t('notice.thumb'), typeof e === 'string' ? e : String(e))),
      !hasThumb)
  );
  ctxMenuEl.appendChild(
    ctxItem("refresh", t('ctx.link.refresh_thumb'), null,
      () => refreshThumb(node), !node.url)
  );
  ctxMenuEl.appendChild(
    ctxItem("delimg",  t('ctx.link.clear_thumb'),  null,
      () => clearThumb(node), !hasThumb)
  );
  ctxMenuEl.appendChild(ctxSep());
  ctxMenuEl.appendChild(
    ctxItem("favicon", t('ctx.link.favicon'), null,
      () => { hideContextMenu(); loadSingleFavicon(node); },
      !node.url)
  );

  ctxMenuEl.appendChild(ctxSep());
  ctxMenuEl.appendChild(
    ctxItem("folder", t('ctx.move_to'), null,
      () => { hideContextMenu(); openMoveToDialog(node); })
  );
  ctxMenuEl.appendChild(ctxSep());

  ctxMenuEl.appendChild(
    ctxItem("copy", t('ctx.link.copy_url'), "Ctrl+C",
      () => navigator.clipboard.writeText(node.url || "").catch(() => {}))
  );
  ctxMenuEl.appendChild(ctxSep());
  ctxMenuEl.appendChild(ctxItem("trash",  t('ctx.link.delete'), "Del",
    () => deleteBookmark(node)));
  ctxMenuEl.appendChild(ctxSep());
  ctxMenuEl.appendChild(ctxItem("props", t('ctx.props'), "F4",
    () => { hideContextMenu(); openPropsDialog(node); }));

  // Other items: close float submenu on hover
  ctxMenuEl.querySelectorAll(".ctx-item:not(.ctx-has-sub)").forEach(it => {
    it.addEventListener("mouseenter", () => {
      clearTimeout(_subTimer);
      closeSubFloat();
    });
  });

  // Position: avoid viewport overflow
  ctxMenuEl.classList.remove("hidden");
  const mw = ctxMenuEl.offsetWidth, mh = ctxMenuEl.offsetHeight;
  ctxMenuEl.style.left = Math.min(e.clientX, window.innerWidth  - mw - 4) + "px";
  ctxMenuEl.style.top  = Math.min(e.clientY, window.innerHeight - mh - 4) + "px";
}

function hideContextMenu() {
  closeSubFloat();
  ctxMenuEl.classList.add("hidden");
  ctxMenuEl.classList.remove("ctx-edit");
}

// ── Меню редактирования в текстовых полях ──────────────────────────────────
// Родное меню WebView2 здесь не годится: в нём «Эмодзи», «Вставить как обычный
// текст», «Направление письма», нет «Удалить», недоступное скрыто, а не серое;
// у полей только для чтения оно вовсе меню страницы. К тому же событие из поля
// всплывает до строки дерева или карточки и открывает меню папки или ссылки
// (так было в переименовании папки). Поэтому — перехват на document в фазе
// capture, раньше любых точечных обработчиков, и своё меню.
const EDIT_INPUT_TYPES = ['text', 'search', 'url', 'email', 'tel', 'password', 'number'];
function _isTextField(el) {
  return el instanceof HTMLTextAreaElement
      || (el instanceof HTMLInputElement && EDIT_INPUT_TYPES.includes(el.type));
}

// Есть ли в буфере текст — через Rust (clipboard_text). navigator.clipboard.
// readText здесь нельзя: WebView2 показывает запрос разрешения, хотя
// permissions.query отвечает «granted», а запрос забирает фокус у поля.
// Ошибка (буфер держит другая программа) или долгий ответ — «Вставить» доступна.
async function _clipboardHasText() {
  try {
    const txt = await Promise.race([
      invoke('clipboard_text'),
      new Promise(r => setTimeout(() => r(undefined), 300)),
    ]);
    return txt === undefined || (txt != null && txt.length > 0);
  } catch { return true; }
}

async function showEditMenu(field, x, y) {
  const canPaste = await _clipboardHasText();
  const ro  = field.readOnly;
  const pwd = field.type === 'password';
  // У type=number браузер не отдаёт выделение (selectionStart === null):
  // считаем, что оно есть, если поле не пустое — команда сработает на выделенное
  const hasSel = field.selectionStart == null
    ? field.value !== ''
    : field.selectionStart !== field.selectionEnd;
  const run = (fn) => () => { field.focus(); fn(); };

  closeSubFloat();
  ctxMenuEl.innerHTML = '';
  ctxMenuEl.append(
    ctxItem(null, t('edit.undo'), 'Ctrl+Z', run(() => document.execCommand('undo')), ro),
    ctxSep(),
    ctxItem(null, t('edit.cut'), 'Ctrl+X', run(() => document.execCommand('cut')), ro || pwd || !hasSel),
    ctxItem('copy', t('edit.copy'), 'Ctrl+C', run(() => document.execCommand('copy')), pwd || !hasSel),
    ctxItem(null, t('edit.paste'), 'Ctrl+V', run(() => {
      // insertText, а не присваивание value: остаётся в истории Ctrl+Z
      // и даёт полю обычное событие input
      invoke('clipboard_text')
        .then(txt => { if (txt) { field.focus(); document.execCommand('insertText', false, txt); } })
        .catch(err => {
          // Rust отказ не пишет: при проверке для меню он штатный и не нужен
          logUi(`меню «Вставить»: ${err}`);
          showNotice(t('edit.paste'), t('notice.paste_failed', { err }));
        });
    }), ro || !canPaste),
    ctxItem(null, t('edit.delete'), 'Del', run(() => document.execCommand('delete')), ro || !hasSel),
    ctxSep(),
    ctxItem(null, t('edit.select_all'), 'Ctrl+A', run(() => field.select()), field.value === ''),
  );
  ctxMenuEl.classList.add('ctx-edit');
  ctxMenuEl.classList.remove('hidden');
  const mw = ctxMenuEl.offsetWidth, mh = ctxMenuEl.offsetHeight;
  ctxMenuEl.style.left = Math.min(x, window.innerWidth  - mw - 4) + 'px';
  ctxMenuEl.style.top  = Math.min(y, window.innerHeight - mh - 4) + 'px';
}

document.addEventListener('contextmenu', (e) => {
  const field = e.target;
  if (!_isTextField(field) || field.disabled) return;
  e.preventDefault();
  e.stopPropagation();
  hideContextMenu();
  showEditMenu(field, e.clientX, e.clientY);
}, true);

// Щелчок по пункту не должен забирать фокус у поля: переименование и заметка
// по уходу фокуса сохраняются и закрываются, не дождавшись команды.
ctxMenuEl.addEventListener('mousedown', (e) => {
  if (ctxMenuEl.classList.contains('ctx-edit')) e.preventDefault();
});

// Esc при открытом меню редактирования закрывает только меню — иначе дошёл бы
// до поля и отменил правку заметки или переименование, закрыл окно. Любая
// другая клавиша закрывает меню и идёт дальше как обычно.
document.addEventListener('keydown', (e) => {
  if (!ctxMenuEl.classList.contains('ctx-edit') || ctxMenuEl.classList.contains('hidden')) return;
  hideContextMenu();
  if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); }
}, true);

// Capture phase: fires before ANY element's stopPropagation
document.addEventListener("mousedown", (e) => {
  if (ctxMenuEl.classList.contains("hidden")) return;
  if (ctxMenuEl.contains(e.target))  return;  // click inside main menu
  if (_subEl?.contains(e.target))    return;  // click inside float submenu
  hideContextMenu();
}, true);

// Close on Escape (already handled elsewhere, but add safety)
// Close on window losing focus (e.g. Alt+Tab)
window.addEventListener("blur", () => {
  if (!ctxMenuEl.classList.contains("hidden")) hideContextMenu();
});

// ── Browsers dialog ───────────────────────────────────────────────────────
let dlgBrowsers = [];
let dlgSelIdx   = -1;

const browsersOverlay  = document.getElementById("browsers-overlay");
const dlgBrowserList   = document.getElementById("dlg-browser-list");
const dlgDefaultSel    = document.getElementById("dlg-default-sel");
const dlgDelBtn        = document.getElementById("dlg-del");
const dlgPropsBtn      = document.getElementById("dlg-props");

// ── Browser import dialog ─────────────────────────────────────────────────────

function browserIconSvg(id) {
  const norm = (id || '').toLowerCase();
  let cfg;
  if (norm.startsWith('opera') || norm.includes('opera'))
    cfg = norm.includes('gx') ? { bg: '#FF1B2D', letter: 'G' } : { bg: '#FF1B2D', letter: 'O' };
  else cfg = {
    chrome:   { bg: '#4285F4', letter: 'C' },
    edge:     { bg: '#0078D4', letter: 'E' },
    firefox:  { bg: '#FF7139', letter: 'F' },
    brave:    { bg: '#FB542B', letter: 'B' },
    vivaldi:  { bg: '#EF3939', letter: 'V' },
    chromium: { bg: '#4285F4', letter: '⬡' },
    waterfox: { bg: '#00AEF0', letter: 'W' },
    librewolf:{ bg: '#00ACAC', letter: 'L' },
  }[norm] || { bg: '#888', letter: '?' };
  return `<svg width="18" height="18" viewBox="0 0 18 18"><circle cx="9" cy="9" r="9" fill="${cfg.bg}"/><text x="9" y="13.5" text-anchor="middle" fill="white" font-family="Arial,sans-serif" font-weight="700" font-size="11">${cfg.letter}</text></svg>`;
}

// ── Browser import dialog (full) ─────────────────────────────────────────────

const biOverlay    = document.getElementById('browser-import-overlay');
const biList       = document.getElementById('bi-list');
const biStatus     = document.getElementById('bi-status');
const biSelPathEl  = document.getElementById('bi-sel-path');
const biOkBtn      = document.getElementById('bi-ok');

let biDetected  = [];
let biSelIdx    = -1;
let biManual    = null; // { path, kind, name } — portable/manual selection

function biReset() {
  biSelIdx = -1; biManual = null;
  biSelPathEl.textContent = '';
  biStatus.textContent    = '';
  biOkBtn.disabled        = true;
  biList.querySelectorAll('.dlg-browser-entry').forEach(e => e.classList.remove('selected'));
}

document.getElementById('bi-x').addEventListener('click', () => biOverlay.classList.add('hidden'));
document.getElementById('bi-cancel').addEventListener('click', () => biOverlay.classList.add('hidden'));
biOkBtn.addEventListener('click', doBrowserImport);

// "Файл закладок…" — pick Bookmarks / places.sqlite directly
document.getElementById('bi-pick-file').addEventListener('click', async () => {
  const path = await invoke('pick_bookmarks_file').catch(() => null);
  if (!path) return;
  biReset();
  const fname  = path.split(/[\\/]/).pop();
  const isFF   = fname.toLowerCase().endsWith('.sqlite');
  const name   = guessNameFromBookmarksPath(path);
  biManual     = { path, kind: isFF ? 'firefox' : 'chromium', name };
  biSelPathEl.textContent = path;
  biOkBtn.disabled = false;
});

// "Папку профиля…" — pick profile folder, auto-detect bookmarks inside
document.getElementById('bi-pick-folder').addEventListener('click', async () => {
  const folder = await invoke('pick_profile_folder').catch(() => null);
  if (!folder) return;
  biReset();
  const found = await invoke('find_bookmarks_in_folder', { folder }).catch(() => null);
  if (!found) {
    biSelPathEl.textContent = '';
    biStatus.textContent = t('bi.not_found');
    return;
  }
  const name = guessNameFromBookmarksPath(folder);
  biManual   = { path: found.path, kind: found.kind, name };
  biSelPathEl.textContent = found.path;
  biOkBtn.disabled = false;
});

function guessNameFromBookmarksPath(path) {
  // Walk path segments to find a recognizable browser name
  const parts = path.replace(/\\/g, '/').split('/');
  const known = {
    'opera stable': 'Opera', 'opera gx stable': 'Opera GX',
    'opera developer': 'Opera Developer', 'opera beta': 'Opera Beta',
    'opera neon': 'Opera Neon',
    'google': 'Chrome', 'chrome': 'Chrome',
    'microsoft': 'Edge', 'edge': 'Edge',
    'mozilla firefox': 'Firefox', 'waterfox': 'Waterfox',
    'librewolf': 'LibreWolf', 'brave-browser': 'Brave', 'vivaldi': 'Vivaldi',
  };
  for (let i = parts.length - 1; i >= 0; i--) {
    const lc = parts[i].toLowerCase();
    if (known[lc]) return known[lc];
    // Check partial match
    for (const [k, v] of Object.entries(known)) {
      if (lc.includes(k) || k.includes(lc)) return v;
    }
  }
  // Fallback: last non-generic directory name
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (p && !['default', 'user data', 'bookmarks', 'profiles'].includes(p.toLowerCase())) {
      return p;
    }
  }
  return t('bi.generic_name');
}

async function openBrowserImportDialog() {
  biReset();
  biList.innerHTML = `<div style="padding:8px;color:#888;font-size:11px">${t('bi.searching')}</div>`;
  raiseOverlay(biOverlay);

  try { biDetected = await invoke('detect_browsers'); }
  catch(e) { biDetected = []; }

  biList.innerHTML = '';
  if (!biDetected.length) {
    biList.innerHTML = `<div style="padding:8px;color:#888;font-size:11px">${t('bi.none_found')}<br>${t('bi.use_buttons')}</div>`;
    return;
  }

  biDetected.forEach((b, i) => {
    const el = document.createElement('div');
    el.className = 'dlg-browser-entry bi-entry';
    el.innerHTML = `<span class="bi-icon">${browserIconSvg(b.id)}</span><span style="flex:1">${b.name}</span>`;
    el.title = b.bookmarks_path || '';
    el.addEventListener('click', () => {
      biList.querySelectorAll('.dlg-browser-entry').forEach(e => e.classList.remove('selected'));
      el.classList.add('selected');
      biSelIdx = i; biManual = null;
      biSelPathEl.textContent = '';
      biStatus.textContent = '';
      biOkBtn.disabled = false;
    });
    el.addEventListener('dblclick', () => { biSelIdx = i; biManual = null; doBrowserImport(); });
    biList.appendChild(el);
  });
}

async function doBrowserImport() {
  biOkBtn.disabled = true;

  if (biManual) {
    // Portable / manual file mode
    biStatus.textContent = t('bi.importing', { name: biManual.name });
    try {
      const r = await invoke('import_from_bookmarks_file', {
        path: biManual.path, name: biManual.name
      });
      biStatus.textContent = t('bi.imported', { links: t('count.links', { n: r.links }), folders: t('count.folders', { n: r.folders }) });
      refreshTree();
      setTimeout(() => biOverlay.classList.add('hidden'), 2500);
    } catch(e) {
      biStatus.textContent = t('common.error', { e });
      biOkBtn.disabled = false;
    }
    return;
  }

  if (biSelIdx < 0 || biSelIdx >= biDetected.length) { biOkBtn.disabled = false; return; }
  const b = biDetected[biSelIdx];
  biStatus.textContent = t('bi.importing', { name: b.name });
  try {
    const r = await invoke('import_from_browser', { browserId: b.id });
    biStatus.textContent = t('bi.imported', { links: t('count.links', { n: r.links }), folders: t('count.folders', { n: r.folders }) });
    refreshTree();
    setTimeout(() => biOverlay.classList.add('hidden'), 2500);
  } catch(e) {
    biStatus.textContent = t('common.error', { e });
    biOkBtn.disabled = false;
  }
}

function openBrowsersDialog() {
  dlgBrowsers = browsers.map(b => ({...b}));
  dlgSelIdx = -1;
  renderDlgList();
  renderDlgDefault();
  updateDlgBtns();
  raiseOverlay(browsersOverlay);
}

function closeBrowsersDialog(save) {
  if (save) {
    browsers = dlgBrowsers;
    defaultBrowserPath = dlgDefaultSel.value;
    saveBrowsersConfig();
  }
  browsersOverlay.classList.add("hidden");
}

function renderDlgList() {
  dlgBrowserList.innerHTML = "";
  dlgBrowsers.forEach((b, i) => {
    const el = document.createElement("div");
    el.className = "dlg-browser-entry" + (i === dlgSelIdx ? " selected" : "");
    el.textContent = browserLabel(b);
    el.addEventListener("click", () => { dlgSelIdx = i; renderDlgList(); updateDlgBtns(); });
    el.addEventListener("dblclick", () => openAddBrowserDialog(i));
    dlgBrowserList.appendChild(el);
  });
}

function renderDlgDefault() {
  dlgDefaultSel.innerHTML = "";
  dlgBrowsers.forEach(b => {
    const opt = document.createElement("option");
    opt.value = b.path; opt.textContent = browserLabel(b);
    dlgDefaultSel.appendChild(opt);
  });
  dlgDefaultSel.value = getDefaultBrowserPath();
}

function updateDlgBtns() {
  const isDefaultEntry = dlgSelIdx >= 0 && dlgBrowsers[dlgSelIdx]?.path === "default";
  dlgDelBtn.disabled   = dlgSelIdx < 0 || isDefaultEntry;
  dlgPropsBtn.disabled = dlgSelIdx < 0;
}

document.getElementById("dlg-x").onclick      = () => closeBrowsersDialog(false);
document.getElementById("dlg-cancel").onclick  = () => closeBrowsersDialog(false);
document.getElementById("dlg-ok").onclick      = () => closeBrowsersDialog(true);
document.getElementById("dlg-add").onclick     = () => openAddBrowserDialog(-1);
document.getElementById("dlg-del").onclick     = () => {
  if (dlgSelIdx < 0) return;
  dlgBrowsers.splice(dlgSelIdx, 1);
  dlgSelIdx = -1;
  renderDlgList(); renderDlgDefault(); updateDlgBtns();
};
document.getElementById("dlg-props").onclick   = () => { if (dlgSelIdx >= 0) openAddBrowserDialog(dlgSelIdx); };

// ── "Portable…" button ───────────────────────────────────────────────────────
document.getElementById("dlg-portable").addEventListener("click", async () => {
  const path = await invoke("pick_browser_file").catch(() => null);
  if (!path) return;
  openAddBrowserDialog(-1, path, guessNameFromExePath(path));
});

// ── "Обнаружить" button ──────────────────────────────────────────────────────
const dlgDetectStatus = document.getElementById("dlg-detect-status");
document.getElementById("dlg-detect").addEventListener("click", async () => {
  dlgDetectStatus.textContent = t('browsers.searching');
  let detected = [];
  try { detected = await invoke("detect_browser_exes"); } catch(e) { console.error(e); }

  let added = 0;
  const addedNames = [];
  for (const b of detected) {
    const already = dlgBrowsers.some(x =>
      x.path.toLowerCase() === b.path.toLowerCase() || x.name === b.name);
    if (!already) {
      dlgBrowsers.push({ name: b.name, path: b.path });
      addedNames.push(b.name);
      added++;
    }
  }
  if (added > 0) {
    dlgSelIdx = dlgBrowsers.length - 1;
    renderDlgList(); renderDlgDefault(); updateDlgBtns();
    dlgDetectStatus.textContent = t('browsers.added', { names: addedNames.join(", ") });
  } else if (detected.length === 0) {
    dlgDetectStatus.textContent = t('browsers.none_found');
  } else {
    dlgDetectStatus.textContent = t('browsers.all_listed');
  }
  setTimeout(() => { dlgDetectStatus.textContent = ""; }, 3000);
});

// ── Helper ──────────────────────────────────────────────────────────────────
function guessNameFromExePath(path) {
  const exe = (path.split(/[\\/]/).pop() || "").replace(/\.exe$/i, "").toLowerCase();
  const known = {
    chrome: "Google Chrome", chromium: "Chromium",
    firefox: "Mozilla Firefox", waterfox: "Waterfox", librewolf: "LibreWolf",
    msedge: "Microsoft Edge", edge: "Microsoft Edge",
    opera: "Opera", operagx: "Opera GX", launcher: "Opera",
    brave: "Brave", vivaldi: "Vivaldi",
    iexplore: "Internet Explorer",
    palemoon: "Pale Moon", basilisk: "Basilisk", seamonkey: "SeaMonkey",
  };
  return known[exe] || (exe.charAt(0).toUpperCase() + exe.slice(1));
}

// ── Add/edit browser sub-dialog ───────────────────────────────────────────
const addBrowserOverlay = document.getElementById("add-browser-overlay");
const addBrowserName    = document.getElementById("add-browser-name");
const addBrowserPath    = document.getElementById("add-browser-path");
let   editBrowserIdx    = -1;

function openAddBrowserDialog(idx, presetPath = "", presetName = "") {
  editBrowserIdx = idx;
  // У записи "default" название только для чтения: показывается подпись,
  // имя в файле при OK не меняется.
  const isDefault = idx >= 0 && dlgBrowsers[idx].path === "default";
  addBrowserName.readOnly = isDefault;
  addBrowserName.value = idx >= 0 ? browserLabel(dlgBrowsers[idx]) : presetName;
  addBrowserPath.value = idx >= 0 ? dlgBrowsers[idx].path : presetPath;
  document.body.appendChild(addBrowserOverlay); // bring to DOM front
  raiseOverlay(addBrowserOverlay);
  setTimeout(() => addBrowserName.focus(), 30);
}

// "..." — native file picker via Rust/rfd
document.getElementById("add-browser-browse").addEventListener("click", async () => {
  const path = await invoke("pick_browser_file").catch(() => null);
  if (!path) return;
  addBrowserPath.value = path;
  // Auto-fill name from filename if empty
  if (!addBrowserName.value.trim()) {
    const fname = path.split(/[\\/]/).pop().replace(/\.exe$/i, "");
    addBrowserName.value = fname.charAt(0).toUpperCase() + fname.slice(1);
  }
  addBrowserName.focus();
});

function closeAddBrowserDialog() { addBrowserOverlay.classList.add("hidden"); }

document.getElementById("add-browser-x").onclick      = closeAddBrowserDialog;
document.getElementById("add-browser-cancel").onclick = closeAddBrowserDialog;
document.getElementById("add-browser-ok").onclick = () => {
  const path = addBrowserPath.value.trim();
  const name = addBrowserName.readOnly ? dlgBrowsers[editBrowserIdx].name : addBrowserName.value.trim();
  if (!name || !path) return;
  if (editBrowserIdx >= 0) {
    dlgBrowsers[editBrowserIdx] = { name, path };
  } else {
    dlgBrowsers.push({ name, path });
    dlgSelIdx = dlgBrowsers.length - 1;
  }
  closeAddBrowserDialog();
  renderDlgList(); renderDlgDefault(); updateDlgBtns();
};


// ── Menu ──────────────────────────────────────────────────────────────────

const ICONS = {
  folder:    `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M0.7 3h4.6l1.2 1.6H13.3V11.4H0.7V3z"/></svg>`,
  subfolder: `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M0.7 2.2h3.7l1 1.3H10.5v2.6"/><path d="M0.7 2.2v6.3"/><path d="M3.5 5.8h3.6l1 1.3H13.3V12.2H3.5V5.8z"/></svg>`,
  link:   `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><path d="M5.5 8.5a3 3 0 004.2 0l2-2a3 3 0 00-4.2-4.2L6.4 3.4"/><path d="M8.5 5.5a3 3 0 00-4.2 0l-2 2a3 3 0 004.2 4.2l1.1-1.1"/></svg>`,
  gear:   `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><circle cx="7" cy="7" r="1.8"/><path d="M7 1.5v1.2M7 11.3v1.2M1.5 7h1.2M11.3 7h1.2M3.3 3.3l.85.85M9.85 9.85l.85.85M3.3 10.7l.85-.85M9.85 4.15l.85-.85"/></svg>`,
  db:     `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><ellipse cx="7" cy="4" rx="4.5" ry="1.8"/><path d="M2.5 4v3c0 1 2 1.8 4.5 1.8S11.5 8 11.5 7V4"/><path d="M2.5 7v3c0 1 2 1.8 4.5 1.8S11.5 11 11.5 10V7"/></svg>`,
  trash:  `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4h10M5 4V2.5h4V4M3.5 4l1 7.5h5l1-7.5"/></svg>`,
  new: `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M0.7 3h4.6l1.2 1.6H13.3V11.4H0.7V3z"/><path d="M7 6.2v3.4M5.3 7.9h3.4"/></svg>`,
  favicon: `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7" cy="7" r="5.3"/><path d="M1.7 7h10.6M7 1.7c1.5 1.4 2.3 3.3 2.3 5.3S8.5 11.9 7 12.3M7 1.7C5.5 3.1 4.7 5 4.7 7S5.5 11.9 7 12.3"/></svg>`,
  tray: `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 1.6v4.8M5.1 4.5L7 6.4l1.9-1.9"/><path d="M1.9 8.2h2.9l.9 1.3h2.6l.9-1.3h2.9"/><path d="M1.9 8.2v3.9h10.2V8.2"/></svg>`,
  backup: `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M7 2v7M4.5 6.5L7 9l2.5-2.5"/><path d="M2 11h10"/></svg>`,
  import: `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 8.5v2.5H3V8.5M7 2v7M4.5 6L7 8.5 9.5 6"/></svg>`,
  open:   `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M7 2.5L11 7 7 11.5M3 7h8"/></svg>`,
  props:  `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><rect x="2" y="2" width="10" height="10" rx="1.2"/><path d="M5 5h4M5 7h4M5 9h2.5"/></svg>`,
  check:  `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 7.5l3 3L11.5 4"/></svg>`,
  search: `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><circle cx="5.8" cy="5.8" r="3.5"/><path d="M9 9l3.5 3.5"/></svg>`,
  dupes:  `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><rect x="1" y="4.5" width="8" height="7.5" rx="1"/><path d="M5 4.5V2H13v7.5h-2"/></svg>`,
  sort:    `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><path d="M2 4h10M4 7h6M6 10h2"/></svg>`,
  image:   `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><rect x="1" y="2.5" width="12" height="9" rx="1"/><path d="M1 9l3.5-3 3 3 2-2 4.5 4.5"/><circle cx="4.5" cy="5.5" r="1.1" fill="currentColor" stroke="none"/></svg>`,
  refresh: `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 7A4.5 4.5 0 013 5.5M3 2.5v3h3"/></svg>`,
  delimg:  `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><rect x="1" y="3" width="9" height="7" rx="1"/><path d="M10 5.5l3-3M13 5.5l-3-3"/></svg>`,
  copy:    `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><rect x="4.5" y="4.5" width="8" height="8" rx="1"/><path d="M4.5 4.5V2H1.5v8.5H4.5"/></svg>`,
  openwith:`<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><path d="M6 2H2a1 1 0 00-1 1v9a1 1 0 001 1h10a1 1 0 001-1V8"/><path d="M9.5 1.5h3V5M9 5.5l3.5-4"/></svg>`,
  verify:  `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><circle cx="7" cy="7" r="5.5"/><path d="M4.5 7l2 2 3-3"/></svg>`,
  browser:      `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><rect x="1" y="2.5" width="12" height="9" rx="1"/><path d="M1 5.5h12"/><circle cx="3.5" cy="4" r=".6" fill="currentColor" stroke="none"/><circle cx="5.5" cy="4" r=".6" fill="currentColor" stroke="none"/></svg>`,
  edit:          `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5l2 2L5 11H3V9l6.5-6.5z"/><path d="M8.5 3.5l2 2"/></svg>`,
  'expand-all':  `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><rect x="1" y="1" width="5" height="5" rx=".8"/><rect x="1" y="8" width="5" height="5" rx=".8"/><path d="M8 3.5h5M8 10.5h5M10.5 1.5v4M10.5 8.5v4"/></svg>`,
  'collapse-all':`<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><rect x="1" y="1" width="5" height="5" rx=".8"/><rect x="1" y="8" width="5" height="5" rx=".8"/><path d="M8 3.5h5M8 10.5h5"/></svg>`,
  'move-up':     `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 3h5M1.5 7h5M1.5 11h5"/><path d="M10.5 12V4M8 6.5L10.5 4l2.5 2.5"/></svg>`,
  'nav-back':    `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11 7H3M6.5 3.5L3 7l3.5 3.5"/></svg>`,
  'nav-forward': `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7h8M7.5 3.5L11 7l-3.5 3.5"/></svg>`,
  'nav-up':      `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M7 11V3M3.5 6.5L7 3l3.5 3.5"/></svg>`,
  'move-down':   `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 3h5M1.5 7h5M1.5 11h5"/><path d="M10.5 2V10M8 7.5L10.5 10l2.5-2.5"/></svg>`,
  'menu-toggle': `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2 3.5h10M2 7h10M2 10.5h10"/></svg>`,
  'trash-bin':   `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4h10M5 4V2.5h4V4M3.5 4l1 7.5h5l1-7.5M6 6v3M8 6v3"/></svg>`,
  info:          `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><circle cx="7" cy="7" r="5.5"/><circle cx="7" cy="4.4" r="0.75" fill="currentColor" stroke="none"/><path d="M7 6.6v3.1"/></svg>`,
};

// todo:true = disabled (not yet implemented)
const MENU_DATA = [
  {
    id: 'file', label: t('menu.file'),
    items: [
      { label: t('menu.file.new_db'),  icon: 'db',     action: 'new-db'    },
      { label: t('menu.file.open_db'),  icon: 'db',     action: 'open-db'   },
      { label: t('menu.file.recent'),   icon: 'db',     sub: [], _dynamic: true },
      { label: t('menu.file.close_db'),     icon: 'db',     action: 'close-db'  },
      '---',
      { label: t('menu.file.backup'),             icon: 'backup', action: 'backup-without' },
      { label: t('menu.file.backup_with'), icon: 'backup', action: 'backup-with'    },
      '---',
      { label: t('menu.file.db_props'),  icon: 'props',  action: 'db-properties' },
      '---',
      { label: t('menu.file.settings'),      icon: 'gear',   action: 'settings'   },
      '---',
      // «Свернуть в трей» — кнопкой у правого края меню и щелчком по значку в трее
      { label: t('menu.file.quit'),          action: 'quit'   },
    ]
  },
  {
    id: 'links', label: t('menu.links'),
    items: [
      { label: t('menu.links.new'),                   icon: 'new',      action: 'new-link'                },
      { label: t('menu.links.edit'),                  icon: 'edit',     shortcut: 'F4',  action: 'properties' },
      { label: t('menu.links.delete'),                 icon: 'trash',    shortcut: 'Del', action: 'delete-link' },
      '---',
      { label: t('menu.links.open'),                        icon: 'open',     shortcut: 'Enter', action: 'open-link' },
      { label: t('menu.links.open_with'),           icon: 'openwith', action: 'open-with'               },
      '---',
      { label: t('menu.links.check'),               icon: 'verify',   action: 'check-all-links'         },
      { label: t('menu.links.dupes'),                icon: 'dupes',    action: 'find-dupes'              },
      '---',
      { label: t('menu.links.favicons'),             icon: 'favicon',  action: 'refresh-favicons-folder' },
      { label: t('menu.links.thumbs'),               icon: 'refresh',  action: 'refresh-thumbs-folder'  },
      '---',
      { label: t('menu.links.copy_url'),                 icon: 'copy',     shortcut: 'Ctrl+C', action: 'copy-url' },
      { label: t('menu.links.props'),                       icon: 'props',    shortcut: 'F4',  action: 'properties'  },
    ]
  },
  {
    id: 'transfer', label: t('menu.transfer'),
    items: [
      { label: t('menu.transfer.import'), icon: 'import', sub: [
        { label: t('menu.transfer.from_browser'),          icon: 'browser', action: 'import-from-browser' },
        { label: t('menu.transfer.from_db'),       icon: 'db',      action: 'import-from-db'      },
        '---',
        { label: t('menu.transfer.from_html'),           icon: 'import',  action: 'import-html'         },
        { label: t('menu.transfer.from_txt'),            icon: 'import',  action: 'import-txt-lines'    },
        '---',
        { label: t('menu.transfer.from_uadat'),            icon: 'folder',  action: 'import-folder'        },
      ]},
      { label: t('menu.transfer.export'), icon: 'backup', sub: [
        { label: t('menu.transfer.to_html'),                   icon: 'import',  action: 'export-html'          },
        { label: t('menu.transfer.to_txt'),              icon: 'import',  action: 'export-txt'           },
      ]},
      '---',
      { label: t('menu.transfer.browsers'), icon: 'browser', action: 'manage-browsers' },
    ]
  },
  {
    id: 'search', label: t('menu.search'),
    items: [
      { label: t('menu.search.find'), icon: 'search', shortcut: 'Ctrl+F', action: 'find' },
    ]
  },
  {
    id: 'view', label: t('menu.view'),
    items: [
      { label: t('menu.view.expand_all'), icon: 'expand-all', action: 'toggle-expand-all' },
      '---',
      { label: t('menu.view.toolbar'),   icon: 'gear',       action: 'customize-toolbar' },
    ]
  },
  {
    id: 'help', label: t('menu.help'),
    items: [
      { label: t('menu.help.topics'),               icon: 'props',    action: 'help-topics'  },
      '---',
      { label: t('menu.help.site'),        icon: 'favicon',  action: 'open-website' },
      { label: t('menu.help.repo'), icon: 'open',     action: 'open-repo'    },
      { label: t('menu.help.report'),    icon: 'edit',     action: 'report-issue' },
      '---',
      { label: t('menu.help.updates'),  icon: 'refresh',  action: 'check-updates' },
      '---',
      { label: t('menu.help.about'),           icon: 'info',     action: 'about'        },
    ]
  },
];

// ── Command Registry — единый источник для всех команд ───────────────────────
// Чтобы добавить новую команду: добавить запись сюда — она автоматически
// появится в toolbar customization без других изменений.
const CMD_REGISTRY = [
  // Создание
  { id:'new-link',            label:t('cmd.new-link'),              icon:'link',        group:t('cmd.group.create'),     shortcut:'Ctrl+Shift+N', action:'new-link' },
  { id:'new-folder',          label:t('cmd.new-folder'),               icon:'folder',      group:t('cmd.group.create'),     shortcut:'Ctrl+N',       action:'new-folder' },
  { id:'new-subfolder',       label:t('cmd.new-subfolder'),            icon:'subfolder',   group:t('cmd.group.create'),                              action:'new-subfolder' },
  // Правка
  { id:'delete-link',         label:t('cmd.delete-link'),            icon:'trash',       group:t('cmd.group.edit'),       shortcut:'Del',          action:'delete-link' },
  { id:'properties',          label:t('cmd.properties'),           icon:'props',       group:t('cmd.group.edit'),       shortcut:'F4',           action:'properties' },
  { id:'copy-url',            label:t('cmd.copy-url'),            icon:'copy',        group:t('cmd.group.edit'),       shortcut:'Ctrl+C',       action:'copy-url' },
  { id:'open-link',           label:t('cmd.open-link'),        icon:'open',        group:t('cmd.group.edit'),       shortcut:'Enter',        action:'open-link' },
  { id:'open-with',           label:t('cmd.open-with'),        icon:'openwith',    group:t('cmd.group.edit'),                                action:'open-with' },
  { id:'refresh-thumb',       label:t('cmd.refresh-thumb'),          icon:'refresh',     group:t('cmd.group.edit'),                                action:'refresh-thumb' },
  { id:'clear-thumb',         label:t('cmd.clear-thumb'),           icon:'delimg',      group:t('cmd.group.edit'),                                action:'clear-thumb' },
  // Навигация
  { id:'nav-back',            label:t('cmd.nav-back'),                     icon:'nav-back',    group:t('cmd.group.nav'),    shortcut:'Alt+←',        action:'nav-back' },
  { id:'nav-forward',         label:t('cmd.nav-forward'),                    icon:'nav-forward', group:t('cmd.group.nav'),    shortcut:'Alt+→',        action:'nav-forward' },
  { id:'nav-up',              label:t('cmd.nav-up'),                     icon:'nav-up',      group:t('cmd.group.nav'),    shortcut:'Alt+↑',        action:'nav-up' },
  { id:'toggle-expand-all',   label:t('cmd.toggle-expand-all'),   icon:'expand-all',  group:t('cmd.group.nav'),                             action:'toggle-expand-all' },
  { id:'move-up',             label:t('cmd.move-up'),         icon:'move-up',     group:t('cmd.group.nav'),                             action:'move-up' },
  { id:'move-down',           label:t('cmd.move-down'),          icon:'move-down',   group:t('cmd.group.nav'),                             action:'move-down' },
  { id:'toggle-menubar',      label:t('cmd.toggle-menubar'),          icon:'menu-toggle', group:t('cmd.group.nav'),                             action:'toggle-menubar' },
  { id:'tray-hide',           label:t('cmd.tray-hide'),           icon:'tray',        group:t('cmd.group.nav'),                             action:'tray-hide' },
  // Поиск
  { id:'find',                label:t('cmd.find'),                     icon:'search',      group:t('cmd.group.search'),        shortcut:'Ctrl+F',       action:'find' },
  { id:'find-dupes',          label:t('cmd.find-dupes'),          icon:'dupes',       group:t('cmd.group.search'),                                 action:'find-dupes' },
  // Проверка
  { id:'check-all-links',     label:t('cmd.check-all-links'),      icon:'verify',      group:t('cmd.group.check'),                              action:'check-all-links' },
  // Импорт
  { id:'import-from-browser', label:t('cmd.import-from-browser'),        icon:'import',      group:t('cmd.group.import'),                                action:'import-from-browser' },
  { id:'import-html',         label:t('cmd.import-html'),            icon:'import',      group:t('cmd.group.import'),                                action:'import-html' },
  // Id намеренно остаётся `import-txt-lines`, хотя формат теперь определяется
  // сам: он может стоять в пользовательском `toolbar.json`, а переименование
  // молча убрало бы кнопку с панели.
  { id:'import-txt-lines',    label:t('cmd.import-txt-lines'),             icon:'import',      group:t('cmd.group.import'),                                action:'import-txt-lines' },
  // Экспорт
  { id:'export-html',         label:t('cmd.export-html'),            icon:'backup',      group:t('cmd.group.export'),                               action:'export-html' },
  { id:'export-txt',          label:t('cmd.export-txt'),             icon:'backup',      group:t('cmd.group.export'),                               action:'export-txt' },
  // Backup
  { id:'backup-without',      label:t('cmd.backup-without'),      icon:'backup',      group:t('cmd.group.backup'),                                action:'backup-without' },
  { id:'backup-with',         label:t('cmd.backup-with'),       icon:'backup',      group:t('cmd.group.backup'),                                action:'backup-with' },
  // Сортировка
  { id:'sort-title-asc',      label:t('cmd.sort-title-asc'),                icon:'sort',        group:t('cmd.group.sort'),                            action:'sort-all-title-asc' },
  { id:'sort-title-desc',     label:t('cmd.sort-title-desc'),                icon:'sort',        group:t('cmd.group.sort'),                            action:'sort-all-title-desc' },
  { id:'sort-url-asc',        label:t('cmd.sort-url-asc'),                  icon:'sort',        group:t('cmd.group.sort'),                            action:'sort-all-url-asc' },
  { id:'sort-url-desc',       label:t('cmd.sort-url-desc'),                  icon:'sort',        group:t('cmd.group.sort'),                            action:'sort-all-url-desc' },
  { id:'sort-created-asc',    label:t('cmd.sort-created-asc'),                 icon:'sort',        group:t('cmd.group.sort'),                            action:'sort-all-created-asc' },
  { id:'sort-created-desc',   label:t('cmd.sort-created-desc'),                 icon:'sort',        group:t('cmd.group.sort'),                            action:'sort-all-created-desc' },
];

// Alias for backward-compat
const TOOLBAR_DEFS = CMD_REGISTRY;

const DEFAULT_TOOLBAR = [
  'nav-back', 'nav-forward', 'nav-up', '|',
  'toggle-menubar', '|',
  'new-link', 'new-folder', 'new-subfolder', '|',
  'delete-link', 'properties', '|',
  'find', '|',
  'check-all-links', '|',
  'toggle-expand-all',
];

let toolbarConfig = [...DEFAULT_TOOLBAR];

async function loadToolbarConfig() {
  let json;
  try {
    json = await invoke('load_toolbar_config');
  } catch(e) { return; }   // файла ещё нет — остаётся DEFAULT_TOOLBAR
  if (!json) return;
  try {
    const arr = JSON.parse(json);
    if (Array.isArray(arr) && arr.length) toolbarConfig = arr;
  } catch(e) {
    // Молчать нельзя: применится DEFAULT_TOOLBAR, и первая же настройка
    // панели затрёт файл с расстановкой кнопок.
    await noteBrokenConfig('toolbar.json', e);
  }
}

async function saveToolbarConfig() {
  try { await invoke('save_toolbar_config', { json: JSON.stringify(toolbarConfig) }); }
  catch(e) { console.error(e); }
}

const toolbarEl = document.getElementById('toolbar');

function tbIconHtml(iconKey) {
  const raw = ICONS[iconKey] || '';
  return raw.replace(/^<svg[^>]*>/, '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">');
}

function buildToolbar() {
  toolbarEl.innerHTML = '';
  for (const item of toolbarConfig) {
    if (item === '|') {
      const s = document.createElement('div'); s.className = 'tb-sep'; toolbarEl.appendChild(s);
      continue;
    }
    const cmd = CMD_REGISTRY.find(c => c.id === item);
    if (!cmd) continue;
    const btn = document.createElement('button');
    btn.className = 'tb-btn';
    btn.dataset.tbCmd = cmd.id;
    const hint = cmd.shortcut ? `${cmd.label} (${cmd.shortcut})` : cmd.label;
    btn.title = cmd.id === 'toggle-menubar'
      ? (appSettings.compactMode ? t('toolbar.show_menu') : t('toolbar.hide_menu'))
      : hint;
    btn.innerHTML = tbIconHtml(cmd.icon);
    btn.addEventListener('click', () => handleToolbarAction(cmd.id));
    toolbarEl.appendChild(btn);
  }
}

// Dispatch: looks up cmd in registry → fires its action via handleMenuAction
function handleToolbarAction(id) {
  const cmd = CMD_REGISTRY.find(c => c.id === id);
  if (!cmd) return;
  // Special local actions (not going through handleMenuAction)
  if (id === 'toggle-expand-all') {
    toggleExpandAll();
    return;
  }
  if (id === 'move-up')   { tbMoveItem(-1); return; }
  if (id === 'move-down') { tbMoveItem(+1); return; }
  if (id === 'toggle-menubar') {
    appSettings.compactMode = !appSettings.compactMode;
    applySettings();
    return;
  }
  handleMenuAction(cmd.action || id);
}

async function _applySortOrder(siblings, node) {
  await Promise.all(siblings.map((n, si) => invoke('set_sort_idx', { id: n.id, sortIdx: si })));
  siblings.forEach((n, si) => { n.sort_idx = si; });
  const openIds = saveOpenState();
  renderTree();
  restoreOpenState(openIds);
  _activateTreeItem(node);
  if (node.kind === 'folder' && activeFolderId === node.parent) {
    await loadFolderContents(node.parent);
  } else if (node.kind === 'bookmark') {
    await loadBookmarks(node.parent);
    const card = gridEl.querySelector(`.card[data-id="${node.id}"]`);
    if (card) gridSelectRow(card);
  }
}

function tbMoveItem(dir) {
  const node = activeBookmarkNode ||
    (activeFolderId != null ? allNodes.find(n => n.id === activeFolderId) : null);
  if (!node) return;
  const siblings = allNodes
    .filter(n => n.kind === node.kind && n.parent === node.parent)
    .sort((a, b) => (a.sort_idx ?? 0) - (b.sort_idx ?? 0) || a.id - b.id);
  const idx = siblings.findIndex(n => n.id === node.id);
  if (idx < 0 || idx + dir < 0 || idx + dir >= siblings.length) return;
  [siblings[idx], siblings[idx + dir]] = [siblings[idx + dir], siblings[idx]];
  _applySortOrder(siblings, node).catch(console.error);
}

// ── Open database dialog ──────────────────────────────────────────────────────

(function() {
  const overlay = document.getElementById('open-db-overlay');
  const close   = () => overlay.classList.add('hidden');

  document.getElementById('open-db-x').onclick      = close;
  document.getElementById('open-db-cancel').onclick  = close;

  document.getElementById('open-db-ok').onclick = async () => {
    const errEl = document.getElementById('open-db-err');
    if (errEl) errEl.textContent = '';
    try {
      await flushNoteEdit();
      if (!(await invoke('open_db'))) return;   // окно выбора закрыли — наше остаётся
      close();
      await showApp();
    } catch(e) {
      if (errEl) errEl.textContent = e;
      else console.error('open_db:', e);
    }
  };
})();

// ── Import from another DB dialog ─────────────────────────────────────────────

(function() {
  const overlay       = document.getElementById('import-db-overlay');
  const destSelect    = document.getElementById('import-db-dest');
  const newFolderRow  = document.getElementById('import-db-new-folder-row');
  const newFolderName = document.getElementById('import-db-new-folder-name');
  let _analysis = null;

  function close() { overlay.classList.add('hidden'); _analysis = null; }

  document.getElementById('import-db-x').onclick      = close;
  document.getElementById('import-db-cancel').onclick  = close;

  destSelect.addEventListener('change', () => {
    const isNew = destSelect.value === 'new';
    newFolderRow.classList.toggle('hidden', !isNew);
    if (isNew) newFolderName.focus();
  });

  document.getElementById('import-db-ok').onclick = async () => {
    if (!_analysis) return;
    const okBtn = document.getElementById('import-db-ok');
    okBtn.disabled = true;
    try {
      let destParent = null;
      const sel = destSelect.value;
      if (sel === 'new') {
        const name = newFolderName.value.trim();
        if (!name) { newFolderName.focus(); okBtn.disabled = false; return; }
        destParent = await invoke('create_folder', { parentId: null, title: name });
      } else if (sel !== 'root') {
        destParent = parseInt(sel);
      }
      const count = await invoke('execute_import_db', {
        path: _analysis.source_path,
        destParent,
      });
      close();
      if (count > 0) {
        await refreshTree();
        setStatus(t('status.imported', { links: t('count.links', { n: count }) }));
      } else {
        setStatus(t('status.nothing_new'));
      }
    } catch(e) {
      showNotice(t('importdb.title'), t('notice.import_failed', { e }));
    } finally {
      okBtn.disabled = false;
    }
  };

  window.openImportDbDialog = function(analysis) {
    _analysis = analysis;
    document.getElementById('import-db-path').textContent    = analysis.source_path;
    document.getElementById('import-db-folders').textContent = analysis.total_folders;
    document.getElementById('import-db-total').textContent   = analysis.total_bookmarks;
    document.getElementById('import-db-new').textContent     = analysis.new_count;
    document.getElementById('import-db-dupes').textContent   = analysis.duplicate_count;

    destSelect.innerHTML = '';
    const addOpt = (val, label) => {
      const o = document.createElement('option');
      o.value = val; o.textContent = label;
      destSelect.appendChild(o);
    };
    addOpt('root', t('importdb.root'));
    allNodes.filter(n => n.kind === 'folder' && n.parent === null)
            .forEach(f => addOpt(String(f.id), f.title));
    addOpt('new', t('importdb.new_folder'));

    newFolderRow.classList.add('hidden');
    newFolderName.value = '';
    raiseOverlay(overlay);
  };
})();

// ── New item dialog (folder / bookmark) ───────────────────────────────────────

(function() {
  const overlay      = document.getElementById('new-item-overlay');
  const titleEl      = document.getElementById('new-item-dlg-title');
  const nameInput    = document.getElementById('new-item-name');
  const urlInput     = document.getElementById('new-item-url');
  const noteInput    = document.getElementById('new-item-note');
  const urlRow       = document.getElementById('new-item-url-row');
  const noteRow      = document.getElementById('new-item-note-row');
  const folderSelect = document.getElementById('new-item-folder');
  const okBtn        = document.getElementById('new-item-ok');
  let _mode = 'folder';

  function _populateFolderSelect(selectedId) {
    folderSelect.innerHTML = '';
    const kids = childrenByParent();
    const addFolderOpts = (parentId, depth) => {
      const children = (kids.get(parentId) || []).filter(n => n.kind === 'folder');
      for (const f of children) {
        const opt = document.createElement('option');
        opt.value = f.id;
        opt.textContent = ' '.repeat(depth * 2) + f.title;
        if (f.id === selectedId) opt.selected = true;
        folderSelect.appendChild(opt);
        addFolderOpts(f.id, depth + 1);
      }
    };
    addFolderOpts(null, 0);
  }

  function openNewItemDlg(mode, prefill = {}) {
    _mode = mode;
    titleEl.textContent = t('newitem.title_link');
    nameInput.value = prefill.title || '';
    urlInput.value  = prefill.url   || '';
    noteInput.value = '';
    urlRow.classList.remove('hidden');
    noteRow.classList.remove('hidden');
    _populateFolderSelect(prefill.prefillFolderId ?? activeFolderId);
    raiseOverlay(overlay);
    setTimeout(() => (prefill.url ? nameInput.focus() : urlInput.focus()), 30);
  }

  window.doNewFolder    = () => createFolderAndRename(null);
  window.doNewLink      = () => openNewItemDlg('link');
  window.openNewItemDlg = openNewItemDlg;
  // Новая подпапка → вложенная в текущую выбранную папку, с inline rename
  window.doNewSubfolder = () => { if (activeFolderId != null) createFolderAndRename(activeFolderId); };

  const warnEl = document.getElementById('new-item-warn');

  let _inboxPending = false;

  function _warn(text) {
    warnEl.textContent = text;
    warnEl.classList.remove('hidden');
  }

  async function submit() {
    const url = urlInput.value.trim();
    if (!url) {
      _warn(t('newitem.enter_url'));
      urlInput.focus();
      return;
    }

    // Duplicate URL check
    if (appSettings.noDuplicateUrls) {
      const dup = allNodes.find(n => n.kind === 'bookmark' && n.url === url);
      if (dup) {
        _warn(t('newitem.exists', { title: dup.title }));
        urlInput.focus();
        return;
      }
    }

    // Список пуст только когда в базе нет папок — тогда в служебную
    // «Новые ссылки», заведя её при необходимости (как расширение в режиме
    // «быстро»). Окно до ответа открыто — повторный Enter не должен создать вторую.
    let pid = Number(folderSelect.value) || null;
    let inboxIsNew = false;
    if (pid == null) {
      if (_inboxPending) return;
      _inboxPending = true;
      try {
        pid = await invoke('inbox_folder');
      } catch (e) {
        logUi(`Новая ссылка: папка «Новые ссылки» не заведена: ${e}`);
        _warn(t('newitem.inbox_failed', { e }));
        return;
      } finally {
        _inboxPending = false;
      }
      inboxIsNew = !allNodes.some(n => n.id === pid);
    }
    warnEl.classList.add('hidden');

    const name = nameInput.value.trim() || url;
    const note = noteInput ? noteInput.value : '';
    overlay.classList.add('hidden');
    try {
      const t0 = performance.now();
      const newId = await invoke('create_bookmark', { parentId: pid, title: name, url, note });
      const t1 = performance.now();

      // Точечно: новая ссылка и её папка (count для бейджа) — из базы
      const rows = _applyNodeRows(await invoke('get_nodes', { ids: [newId, pid] }));
      const added = rows.find(n => n.id === newId);
      const inbox = rows.find(n => n.id === pid);
      if (inboxIsNew && inbox) _attachTreeChild(null, inbox);
      if (added) {
        _attachTreeChild(pid, added);
        _updateFolderBadge(pid);
      } else {
        await refreshTree();   // не должно случаться: ссылка только что создана
      }
      const t2 = performance.now();

      // Reload right panel
      await loadFolderContents(pid);

      // Select the new item immediately
      const newNode = allNodes.find(n => n.id === newId);
      if (newNode) {
        const card = gridEl.querySelector(`.card[data-id="${newId}"]`);
        if (card) { gridSelectRow(card); card.scrollIntoView({ block: 'nearest' }); }
        navigateToCard(newNode);
      }
      const t3 = performance.now();
      nextPaint().then(() => logTiming('новая ссылка', t0, t1, t2, t3));
      // Fire-and-forget screenshot (mirrors quick-add via extension)
      if (url) {
        invoke('refresh_thumb', {
          id: newId, url,
          width:   appSettings.thumbWidth   || 1280,
          height:  appSettings.thumbHeight  || 800,
          timeout: appSettings.thumbTimeout || 12,
        }).then(shot => {
          _applyThumbToCard(newId, name, shot.filename);
          _noteShotFallback(shot);
        }).catch(() => {});
      }
    } catch(e) { console.error(e); }
  }

  document.getElementById('new-item-x').onclick      = () => overlay.classList.add('hidden');
  document.getElementById('new-item-cancel').onclick = () => overlay.classList.add('hidden');
  okBtn.onclick = submit;
  urlInput.addEventListener('input', () => warnEl.classList.add('hidden'));
  // Enter submits (except in textarea), Escape closes — NO click-outside-to-close
  [nameInput, urlInput].forEach(inp => inp.addEventListener('keydown', e => {
    if (e.key === 'Enter') submit();
    if (e.key === 'Escape') overlay.classList.add('hidden');
  }));
  noteInput?.addEventListener('keydown', e => {
    if (e.key === 'Escape') overlay.classList.add('hidden');
    // Enter in textarea = newline (default) — intentional
  });
})();

// ── Toolbar customize dialog ──────────────────────────────────────────────────

(function() {
  const overlay  = document.getElementById('tbc-overlay');
  const availEl  = document.getElementById('tbc-avail');
  const activeEl = document.getElementById('tbc-active');
  const addBtn   = document.getElementById('tbc-add-btn');
  const remBtn   = document.getElementById('tbc-rem-btn');
  const upBtn    = document.getElementById('tbc-up');
  const downBtn  = document.getElementById('tbc-down');

  let tbcItems  = [];  // current toolbar config copy
  let availSelId = null;   // selected cmd id in left panel
  let activeSel  = -1;    // selected index in right panel
  let dragSrcIdx = -1;    // DnD source index in right panel
  let dragSrcIsAvail = false; // DnD from left panel

  // ── Left panel: grouped by CMD_REGISTRY.group ──────────────────────────────
  function renderAvail() {
    const used = new Set(tbcItems.filter(x => x !== '|'));
    const groups = {};
    for (const cmd of CMD_REGISTRY) {
      if (used.has(cmd.id)) continue;
      const g = cmd.group || t('cmd.group.other');
      (groups[g] = groups[g] || []).push(cmd);
    }
    availEl.innerHTML = '';
    for (const [grp, cmds] of Object.entries(groups)) {
      const hdr = document.createElement('div');
      hdr.className = 'tbc-group-hdr';
      hdr.textContent = grp;
      availEl.appendChild(hdr);
      for (const cmd of cmds) {
        const el = document.createElement('div');
        el.className = 'dlg-browser-entry tbc-avail-item' + (availSelId === cmd.id ? ' selected' : '');
        el.innerHTML = `<span class="tbc-item-icon">${tbIconHtml(cmd.icon)}</span>`
                     + `<span class="tbc-item-label">${cmd.label}</span>`
                     + (cmd.shortcut ? `<span class="tbc-item-sc">${cmd.shortcut}</span>` : '');
        el.dataset.id = cmd.id;
        el.draggable = true;
        el.addEventListener('click',   () => { availSelId = cmd.id; activeSel = -1; render(); });
        el.addEventListener('dblclick',() => { availSelId = cmd.id; doAdd(); });
        el.addEventListener('dragstart', e => {
          dragSrcIsAvail = true; dragSrcIdx = -1;
          e.dataTransfer.effectAllowed = 'copy';
          e.dataTransfer.setData('text/tbc-avail', cmd.id);
        });
        el.addEventListener('dragend', () => { dragSrcIsAvail = false; });
        availEl.appendChild(el);
      }
    }
  }

  // ── Right panel: current toolbar items ────────────────────────────────────
  function renderActive() {
    activeEl.innerHTML = '';
    tbcItems.forEach((item, i) => {
      const el = document.createElement('div');
      el.className = 'dlg-browser-entry tbc-act-item' + (activeSel === i ? ' selected' : '');
      if (item === '|') {
        el.className += ' tbc-sep-item';
        el.textContent = '──────────';
      } else {
        const cmd = CMD_REGISTRY.find(c => c.id === item);
        el.innerHTML = cmd
          ? `<span class="tbc-item-icon">${tbIconHtml(cmd.icon)}</span><span class="tbc-item-label">${cmd.label}</span>`
          : `<span class="tbc-item-label">${item}</span>`;
      }
      el.draggable = true;
      el.addEventListener('click', () => { activeSel = i; availSelId = null; render(); });

      // DnD — drag within active list
      el.addEventListener('dragstart', e => {
        dragSrcIdx = i; dragSrcIsAvail = false;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/tbc-idx', String(i));
        el.classList.add('tbc-dragging');
      });
      el.addEventListener('dragend', () => {
        el.classList.remove('tbc-dragging');
        activeEl.querySelectorAll('.tbc-drop-before,.tbc-drop-after').forEach(x => x.classList.remove('tbc-drop-before','tbc-drop-after'));
      });
      el.addEventListener('dragover', e => {
        e.preventDefault();
        activeEl.querySelectorAll('.tbc-drop-before,.tbc-drop-after').forEach(x => x.classList.remove('tbc-drop-before','tbc-drop-after'));
        const rect = el.getBoundingClientRect();
        el.classList.add(e.clientY < rect.top + rect.height / 2 ? 'tbc-drop-before' : 'tbc-drop-after');
      });
      el.addEventListener('dragleave', () => el.classList.remove('tbc-drop-before','tbc-drop-after'));
      el.addEventListener('drop', e => {
        e.preventDefault();
        el.classList.remove('tbc-drop-before','tbc-drop-after');
        const rect = el.getBoundingClientRect();
        const before = e.clientY < rect.top + rect.height / 2;

        if (dragSrcIsAvail) {
          // Drop from left panel → insert
          const cmdId = e.dataTransfer.getData('text/tbc-avail');
          if (!cmdId || tbcItems.includes(cmdId)) return;
          const at = before ? i : i + 1;
          tbcItems.splice(at, 0, cmdId);
          activeSel = at;
        } else {
          // Reorder within right panel
          const src = parseInt(e.dataTransfer.getData('text/tbc-idx'));
          if (isNaN(src) || src === i) return;
          let dest = before ? i : i + 1;
          if (src < dest) dest--;
          const [moved] = tbcItems.splice(src, 1);
          tbcItems.splice(dest, 0, moved);
          activeSel = dest;
        }
        dragSrcIsAvail = false; dragSrcIdx = -1;
        render();
      });
      activeEl.appendChild(el);
    });

    // Drop on empty area at bottom of list (from left panel)
    activeEl.addEventListener('dragover', e => {
      if (!dragSrcIsAvail) return;
      e.preventDefault();
    });
    activeEl.addEventListener('drop', e => {
      if (!dragSrcIsAvail) return;
      const cmdId = e.dataTransfer.getData('text/tbc-avail');
      if (!cmdId || tbcItems.includes(cmdId)) return;
      // Only if dropped on the container (not on an item)
      if (e.target !== activeEl) return;
      e.preventDefault();
      tbcItems.push(cmdId);
      activeSel = tbcItems.length - 1;
      dragSrcIsAvail = false;
      render();
    });
  }

  function render() { renderAvail(); renderActive(); updateBtns(); }

  function updateBtns() {
    const canAdd = availSelId != null && !tbcItems.includes(availSelId);
    addBtn.disabled  = !canAdd;
    remBtn.disabled  = activeSel < 0;
    upBtn.disabled   = activeSel <= 0;
    downBtn.disabled = activeSel < 0 || activeSel >= tbcItems.length - 1;
  }

  function doAdd() {
    if (!availSelId) return;
    if (tbcItems.includes(availSelId)) return;
    const at = activeSel >= 0 ? activeSel + 1 : tbcItems.length;
    tbcItems.splice(at, 0, availSelId);
    activeSel = at; availSelId = null;
    render();
  }

  function doRemove() {
    if (activeSel < 0) return;
    tbcItems.splice(activeSel, 1);
    if (activeSel >= tbcItems.length) activeSel = tbcItems.length - 1;
    render();
  }

  function doMove(dir) {
    const n = activeSel + dir;
    if (n < 0 || n >= tbcItems.length) return;
    [tbcItems[activeSel], tbcItems[n]] = [tbcItems[n], tbcItems[activeSel]];
    activeSel = n;
    render();
  }

  window.openToolbarCustomizeDialog = function() {
    tbcItems = [...toolbarConfig];
    availSelId = null; activeSel = -1;
    render();
    makeDlgDraggable(document.getElementById('tbc-dlg'), document.querySelector('#tbc-dlg .dlg-title'));
    raiseOverlay(overlay);
  };

  document.getElementById('tbc-x').onclick      = () => overlay.classList.add('hidden');
  document.getElementById('tbc-cancel').onclick = () => overlay.classList.add('hidden');
  document.getElementById('tbc-add-sep').onclick = () => {
    const at = activeSel >= 0 ? activeSel + 1 : tbcItems.length;
    tbcItems.splice(at, 0, '|'); activeSel = at; render();
  };
  addBtn.onclick  = doAdd;
  remBtn.onclick  = doRemove;
  upBtn.onclick   = () => doMove(-1);
  downBtn.onclick = () => doMove(+1);
  document.getElementById('tbc-reset').onclick = () => {
    tbcItems = [...DEFAULT_TOOLBAR]; activeSel = -1; availSelId = null; render();
  };
  document.getElementById('tbc-ok').onclick = () => {
    toolbarConfig = tbcItems; buildToolbar(); saveToolbarConfig();
    overlay.classList.add('hidden');
  };
})();

function _populateRecentDbs(drop) {
  const recentEntry = drop.querySelector('.menu-entry.has-sub[data-recent-dbs]');
  if (!recentEntry) return;
  const subEl = recentEntry.querySelector('.menu-sub');
  if (!subEl) return;
  invoke('get_recent_dbs').then(paths => {
    subEl.innerHTML = '';
    if (paths.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'menu-entry disabled';
      empty.innerHTML = `<span class="entry-icon"></span><span class="entry-label">${t('menu.file.recent_empty')}</span>`;
      subEl.appendChild(empty);
      return;
    }
    for (const p of paths) {
      const name = p.split(/[\\/]/).pop();
      const el = document.createElement('div');
      el.className = 'menu-entry';
      el.innerHTML = `<span class="entry-icon">${ICONS['db'] || ''}</span><span class="entry-label" title="${p}">${name}</span>`;
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeAllMenus();
        flushNoteEdit()   // заметка — в ту базу, где её правили, до переключения
          .then(() => invoke('switch_db', { newPath: p }))
          .then(() => showApp())
          .catch(e => showNotice(t('notice.open_db_failed'), String(e)));
      });
      subEl.appendChild(el);
    }
  }).catch(() => {});
}

function buildMenubar() {
  const bar = document.getElementById('menubar');

  for (const menu of MENU_DATA) {
    const group = document.createElement('div');
    group.className = 'menu-group';
    group.dataset.id = menu.id;

    const lbl = document.createElement('div');
    lbl.className = 'menu-label';
    lbl.textContent = menu.label;

    const drop = document.createElement('div');
    drop.className = 'menu-dropdown';

    for (const item of menu.items) {
      if (item === '---' || item.sep) {
        const sep = document.createElement('div');
        sep.className = 'menu-sep';
        drop.appendChild(sep);
        continue;
      }
      const entry = document.createElement('div');
      const hasSub = Array.isArray(item.sub);
      entry.className = 'menu-entry' + (item.todo ? ' disabled' : '') + (hasSub ? ' has-sub' : '');
      // По действию пункт находят, не по тексту: подпись бывает переведённой
      // и меняется на ходу (_syncExpandToggleUI).
      if (item.action) entry.dataset.action = item.action;

      const icon = document.createElement('span');
      icon.className = 'entry-icon';
      icon.innerHTML = ICONS[item.icon] || '';

      const lbl2 = document.createElement('span');
      lbl2.className = 'entry-label';
      lbl2.textContent = item.label;

      entry.append(icon, lbl2);

      if (item.shortcut) {
        const sc = document.createElement('span');
        sc.className = 'entry-shortcut';
        sc.textContent = item.shortcut;
        entry.appendChild(sc);
      }

      // Nested submenu
      if (hasSub) {
        const subEl = document.createElement('div');
        subEl.className = 'menu-sub';
        for (const si of item.sub) {
          if (si === '---') {
            const s = document.createElement('div'); s.className = 'menu-sep';
            subEl.appendChild(s); continue;
          }
          const se = document.createElement('div');
          se.className = 'menu-entry' + (si.todo ? ' disabled' : '');
          if (si.action) se.dataset.action = si.action;
          const ic = document.createElement('span'); ic.className = 'entry-icon';
          ic.innerHTML = ICONS[si.icon] || '';
          const lb = document.createElement('span'); lb.className = 'entry-label';
          lb.textContent = si.label;
          se.append(ic, lb);
          if (!si.todo) {
            se.addEventListener('click', (e) => { e.stopPropagation(); handleMenuAction(si.action); });
          }
          subEl.appendChild(se);
        }
        entry.appendChild(subEl);
        if (item._dynamic) entry.dataset.recentDbs = '1';
      } else if (!item.todo) {
        entry.addEventListener('click', (e) => {
          e.stopPropagation();
          handleMenuAction(item.action);
        });
      }

      drop.appendChild(entry);
    }

    group.append(lbl, drop);
    bar.appendChild(group);

    lbl.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = group.classList.contains('open');
      closeAllMenus();
      if (!isOpen) {
        group.classList.add('open');
        if (menu.id === 'view') _syncExpandToggleUI();
        if (menu.id === 'file') _populateRecentDbs(drop);
        _fitMenuDropdown(drop);
      }
    });

    lbl.addEventListener('mouseenter', () => {
      if (document.querySelector('.menu-group.open')) {
        closeAllMenus();
        group.classList.add('open');
        if (menu.id === 'file') _populateRecentDbs(drop);
        _fitMenuDropdown(drop);
      }
    });
  }

  // Кнопка «Свернуть в трей» — правый край строки меню, под системной ×.
  // margin-left:auto в CSS; группы меню остаются шириной по контенту.
  const trayBtn = document.createElement('button');
  trayBtn.className = 'menu-tray-btn';
  trayBtn.title = t('menu.file.tray');
  trayBtn.innerHTML = ICONS['tray'];
  trayBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeAllMenus();
    handleMenuAction('tray-hide');
  });
  bar.appendChild(trayBtn);

  document.addEventListener('click', closeAllMenus);
  window.addEventListener('blur', closeAllMenus);
  document.addEventListener('blur', closeAllMenus, true); // capture phase
  // Tauri window blur event (title bar click on Windows)
  try {
    window.__TAURI__?.event?.listen('tauri://blur', closeAllMenus);
  } catch(e) {}
}

function closeAllMenus() {
  document.querySelectorAll('.menu-group.open').forEach(g => g.classList.remove('open'));
}

// Выпадающее меню у правого края узкого окна (длинный перевод, крупный
// шрифт) не уходит за край: сдвиг влево ровно на выступ.
function _fitMenuDropdown(drop) {
  drop.style.left = '';
  const over = drop.getBoundingClientRect().right - window.innerWidth;
  if (over > 0) drop.style.left = `${-over}px`;
}

function _syncExpandToggleUI() {
  const anyOpen = !!treeEl.querySelector('.tree-children.open');
  const label = anyOpen ? t('menu.view.collapse_all') : t('menu.view.expand_all');
  const icon  = anyOpen ? 'collapse-all' : 'expand-all';
  // Menu label + icon
  document.querySelectorAll('.menu-entry[data-action="toggle-expand-all"]').forEach(entry => {
    const labelEl = entry.querySelector('.entry-label');
    if (labelEl) labelEl.textContent = label;
    const iconEl = entry.querySelector('.entry-icon');
    if (iconEl) iconEl.innerHTML = ICONS[icon] || '';
  });
  // Toolbar button
  const btn = toolbarEl.querySelector('[data-tb-cmd="toggle-expand-all"]');
  if (btn) { btn.innerHTML = tbIconHtml(icon); btn.title = label; }
}

function handleMenuAction(action) {
  closeAllMenus();
  switch (action) {
    // ── Навигация по папкам ──
    case 'nav-back':    goBack();    break;
    case 'nav-forward': goForward(); break;
    case 'nav-up':      goUp();      break;
    // ── Export (whole DB via root folder) ──
    case 'export-html': {
      const fid = allFolders.find(f => f.parent == null)?.id ?? activeFolderId;
      if (fid != null) invoke("export_folder_html", { folderId: fid })
        .then(saved => { if (saved) setStatus(t('status.export_html_done')); })   // false — окно закрыли
        .catch(e => { logUi('экспорт не удался: ' + e); setStatus(t('status.export_failed')); });
      break;
    }
    case 'export-txt': {
      const fid = allFolders.find(f => f.parent == null)?.id ?? activeFolderId;
      if (fid != null) invoke("export_folder_txt", { folderId: fid })
        .then(saved => { if (saved) setStatus(t('status.export_txt_done')); })
        .catch(e => { logUi('экспорт не удался: ' + e); setStatus(t('status.export_failed')); });
      break;
    }
    // ── Backup ──
    case 'backup-without':
      invoke("backup_db")
        .then(path => { if (path != null) showNotice(t('notice.backup'), t('notice.backup_done', { path })); })
        .catch(e => { console.error(e); showNotice(t('notice.error'), t('notice.backup_failed', { e })); });
      break;
    case 'backup-with':
      invoke("backup_db_with_data")
        .then(path => { if (path != null) showNotice(t('notice.backup'), t('notice.backup_with_done', { path })); })
        .catch(e => { console.error(e); showNotice(t('notice.error'), e); });
      break;
    // ── Sort all ──
    case 'sort-all-title-asc':    invoke("sort_all_bookmarks", { by: "title",   desc: false }).then(refreshTree).catch(console.error); break;
    case 'sort-all-title-desc':   invoke("sort_all_bookmarks", { by: "title",   desc: true  }).then(refreshTree).catch(console.error); break;
    case 'sort-all-url-asc':      invoke("sort_all_bookmarks", { by: "url",     desc: false }).then(refreshTree).catch(console.error); break;
    case 'sort-all-url-desc':     invoke("sort_all_bookmarks", { by: "url",     desc: true  }).then(refreshTree).catch(console.error); break;
    case 'sort-all-created-asc':  invoke("sort_all_bookmarks", { by: "created", desc: false }).then(refreshTree).catch(console.error); break;
    case 'sort-all-created-desc': invoke("sort_all_bookmarks", { by: "created", desc: true  }).then(refreshTree).catch(console.error); break;
    // ── Check all ──
    case 'check-all-links':
      openCheckerPanel(null, allNodes.filter(n => n.kind === "bookmark" && n.url));
      break;
    case 'find-dupes':
      openDupesDialog();
      break;

    // ── Import ──
    case 'import-browser':
      openBrowsersDialog();
      break;
    case 'import-from-browser':
      openBrowserImportDialog();
      break;
    case 'import-txt-lines':
      invoke("import_txt_file")
        .then(res => { if (!res) return; reportTxtImport(res); if (res.links + res.folders > 0) refreshTree(); })
        .catch(e => showNotice(t('notice.txt_import'), String(e)));
      break;
    case 'import-html':
      invoke("import_html")
        .then(n => { if (n > 0) { refreshTree(); } })   // null — окно закрыли
        .catch(e => console.error('import_html:', e));
      break;
    case 'import-folder':
      invoke("import_uadat_pick")
        .then(n => {
          // null — окно закрыли: проверка ДО «Нет новых ссылок», иначе отмена
          // показывала бы это сообщение.
          if (n == null) return;
          if (n > 0) { refreshTree(); setStatus(t('status.imported', { links: t('count.links', { n }) })); }
          else setStatus(t('status.nothing_new'));
        })
        .catch(e => console.error('import_folder:', e));
      break;

    case 'open-link': {
      const link = getActiveLink();
      if (link?.url) openWithBrowser(link.url, resolveOpenerForNode(link));
      break;
    }
    case 'open-with': {
      const link = getActiveLink();
      if (link?.url) showOpenWithDialog(link.url);
      break;
    }
    case 'properties': {
      const link = getActiveLink();
      if (link) openPropsDialog(link);
      break;
    }
    case 'copy-url': {
      const url = getActiveLink()?.url;
      if (url) navigator.clipboard.writeText(url).catch(() => {});
      break;
    }
    case 'delete-link': {
      const link = activeBookmarkNode
        || allNodes.find(n => String(n.id) === gridEl.querySelector(".card.selected")?.dataset.id);
      if (link) deleteBookmark(link);
      break;
    }
    case 'find':
      openSearchDialog();
      break;
    case 'new-folder':
      doNewFolder();
      break;
    case 'new-link':
      doNewLink();
      break;
    case 'new-subfolder':
      doNewSubfolder();
      break;
    case 'toggle-expand-all':
      toggleExpandAll();
      break;
    case 'settings':
      openSettingsDialog();
      break;
    case 'tray-hide':
      invoke('hide_window').catch(console.error);
      break;
    case 'quit':
      quitApp();
      break;

    // ── Database ──
    case 'open-db':
      raiseOverlay(document.getElementById('open-db-overlay'));
      break;
    case 'new-db':
      flushNoteEdit()
        .then(() => invoke('create_new_db'))
        .then(created => { if (created) return showApp(); })   // false — окно закрыли
        .catch(e => console.error('create_new_db:', e));
      break;
    case 'clear-db':
      showConfirm(t('confirm.clear_db'), async () => {
        await flushNoteEdit();
        // Рисунки стирает сама clear_db, после успешной очистки.
        try { await invoke('clear_db'); }
        catch (e) { console.error(e); showNotice(t('notice.error'), t('notice.clear_db_failed', { e })); return; }
        // В очищенной базе Rust заводит «Новые ссылки» — дерево перечитать.
        allNodes = await invoke('get_tree').catch(e => { console.error(e); return []; });
        allFolders = allNodes.filter(n => n.kind === 'folder');
        activeFolderId = null;
        exitSearchMode();          // clear search state + UI
        hideDetailView();          // hide detail panel, reset activeBookmarkNode
        renderTree();              // empty tree — also calls updateStatusLeft
        gridEl.innerHTML = '';
        emptyHint.classList.add('hidden');
        breadcrumb.textContent = '';
        _sbInFolderCount = null;
        updateStatusLeft();
      });
      break;
    case 'customize-toolbar':
      openToolbarCustomizeDialog();
      break;

    // ── Справка ──
    case 'help-topics':
      showNotice(t('menu.help.topics'), t('notice.coming_soon'));
      break;
    case 'open-website':
      openWithBrowser('https://joomfan.com/katalog/ad/programmy-dlya-windows/url-album', 'default');
      break;
    case 'open-repo':
      openWithBrowser('https://github.com/mucronix/url-album-tauri', 'default');
      break;
    case 'report-issue':
      openWithBrowser('https://github.com/mucronix/url-album-tauri/issues/new', 'default');
      break;
    case 'check-updates':
      showNotice(t('menu.help.updates'), t('notice.coming_soon'));
      break;
    case 'about':
      openAboutDialog();
      break;

    case 'close-db':
      flushNoteEdit().then(() => {
        invoke('close_db').catch(console.error);
        showImportScreen();
      });
      break;

    case 'db-properties':
      openDbPropertiesDialog();
      break;

    case 'manage-browsers':
      openBrowsersDialog();
      break;

    case 'import-from-db':
      invoke('analyze_import_db')
        .then(a => { if (a) openImportDbDialog(a); })   // null — окно закрыли
        .catch(e => showNotice(t('importdb.title'), t('common.error', { e })));
      break;

    case 'refresh-favicons-folder': {
      const folder = allNodes.find(n => n.id === activeFolderId);
      if (folder) startFaviconBatch(folder, false);
      break;
    }

    case 'refresh-thumbs-folder': {
      const folder = allNodes.find(n => n.id === activeFolderId);
      if (folder) startThumbBatch(folder);
      break;
    }

  }
}

/// Буква сочетания с Ctrl, строчная латинская, или ''. Латинская раскладка — по
/// букве, как и была (Caps Lock не важен); нелатинская (русская, украинская) — по
/// клавише. Alt исключён: Ctrl+Alt — это AltGr, набор символа.
function ctrlLetter(e) {
  if (!e.ctrlKey) return '';
  if (/^[a-z]$/i.test(e.key)) return e.key.toLowerCase();
  if (e.altKey || !/^(?!\p{Script=Latin})\p{L}$/u.test(e.key)) return '';
  return /^Key([A-Z])$/.exec(e.code)?.[1].toLowerCase() ?? '';
}

document.addEventListener('keydown', e => {
  const _editing = e.target.matches('input,textarea,select') || e.target.isContentEditable;
  const letter = ctrlLetter(e);
  if (e.ctrlKey && e.altKey && e.shiftKey && e.code === 'KeyV' && appSettings.logEnabled) {
    e.preventDefault(); runVerifyState(); return;
  }
  if (e.altKey && e.key === 'ArrowLeft'  && !_editing) { e.preventDefault(); goBack();    return; }
  if (e.altKey && e.key === 'ArrowRight' && !_editing) { e.preventDefault(); goForward(); return; }
  if (e.altKey && e.key === 'ArrowUp'    && !_editing) { e.preventDefault(); goUp();      return; }
  if (letter === 'f' && !e.shiftKey) {
    e.preventDefault(); handleMenuAction('find'); return;
  }
  if (letter === 'n' && e.shiftKey) {
    e.preventDefault(); handleMenuAction('new-link'); return;
  }
  if (letter === 'n' && !e.shiftKey) {
    e.preventDefault(); handleMenuAction('new-folder'); return;
  }

  // Ctrl+C — copy URL of selected card or active bookmark. Выделен текст (и в
  // поле ввода) — копирует его сам браузер.
  const _fieldSel = _editing && e.target.selectionStart !== e.target.selectionEnd;
  if (letter === 'c' && !e.shiftKey && !_fieldSel && !window.getSelection()?.toString()) {
    const selected = gridEl.querySelector(".card.selected");
    const url = selected?.dataset.url || ctxTarget?.url || activeBookmarkNode?.url;
    if (url) { e.preventDefault(); navigator.clipboard.writeText(url).catch(() => {}); }
    return;
  }

  // Navigation inside search results
  const inSearch = !searchResultsEl.classList.contains("hidden") && searchResults.length > 0;
  if (inSearch) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveResult(activeResultIdx + 1);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveResult(activeResultIdx - 1);
      return;
    }
    if (e.key === 'Enter' && activeResultIdx >= 0) {
      e.preventDefault();
      openSearchResult(activeResultIdx);
      return;
    }
  }

  // Enter — open URL (when not in input/search)
  if ((e.key === 'Enter' || (e.ctrlKey && e.key === 'Enter')) && !e.target.matches('input,textarea')) {
    // Выделенная папка в списке (набором букв или правым щелчком) — зайти,
    // как двойной щелчок. Не при фокусе в дереве: там Enter обрабатывает
    // сама строка, а в списке может оставаться выделение от прошлого раза.
    const selCard = gridEl.querySelector(".card.selected");
    if (!activeBookmarkNode && selCard?.dataset.kind === 'folder'
        && !gridEl.classList.contains('hidden')
        && ctxMenuEl.classList.contains('hidden')
        && !document.activeElement?.classList.contains('tree-item')
        && !document.querySelector('.dlg-overlay:not(.hidden)')) {
      e.preventDefault();
      selectFolder(parseInt(selCard.dataset.id, 10));
      return;
    }
    const n = activeBookmarkNode
      || allNodes.find(n => String(n.id) === gridEl.querySelector(".card.selected")?.dataset.id);
    if (n?.url) { e.preventDefault(); openWithBrowser(n.url, resolveOpenerForNode(n)); }
  }

  // Del — delete focused tree item (folder or bookmark) or selected card
  if (e.key === 'Delete' && !e.target.matches('input,textarea')) {
    const focused = document.activeElement;
    if (focused?.classList.contains("tree-item")) {
      const node = allNodes.find(n => n.id === parseInt(focused.dataset.id));
      if (node) {
        e.preventDefault();
        if (node.kind === "folder") deleteFolder(node);
        else deleteBookmark(node);
      }
      return;
    }
    const target = activeBookmarkNode
      || allNodes.find(n => String(n.id) === gridEl.querySelector(".card.selected")?.dataset.id);
    if (target) { e.preventDefault(); deleteBookmark(target); }
  }

  // F4 — properties of focused/active item
  if (e.key === 'F2') {
    const focused = document.activeElement;
    if (focused?.classList.contains("tree-item")) {
      const node = allNodes.find(n => n.id === parseInt(focused.dataset.id, 10));
      if (node?.kind === 'folder') { e.preventDefault(); startInlineRename(node.id); }
    }
    return;
  }

  if (e.key === 'F4') {
    const focused = document.activeElement;
    if (focused?.classList.contains("tree-item")) {
      const node = allNodes.find(n => n.id === parseInt(focused.dataset.id));
      if (node) {
        e.preventDefault();
        if (node.kind === "folder") openFolderPropsDialog(node);
        else openPropsDialog(node);
      }
      return;
    }
    const target = activeBookmarkNode
      || allNodes.find(n => String(n.id) === gridEl.querySelector(".card.selected")?.dataset.id);
    if (target) { e.preventDefault(); openPropsDialog(target); }
  }

  if (e.key === 'Escape') {
    closeAllMenus();
    // Close topmost visible overlay dialog
    const openOverlays = [...document.querySelectorAll('.dlg-overlay:not(.hidden)')];
    if (openOverlays.length > 0) {
      const top = openOverlays[openOverlays.length - 1];
      const closeBtn = top.querySelector('.dlg-close, [id$="-cancel"], [id$="-close-btn"]');
      closeBtn?.click();
      return;
    }
    if (searchEl.value) {
      clearSearch();
    } else if (activeBookmarkNode?.parent != null) {
      selectFolder(activeBookmarkNode.parent);
    }
  }
});

// ── State ─────────────────────────────────────────────────────────────────
let allNodes          = [];
let allFolders        = [];
let activeFolderId    = null;
let navHistory = [];
let navIndex = -1;
let _navigatingHistory = false;
let activeBookmarkNode = null;
let dataDir           = ""; // absolute path to Data/ dir, set at startup

// ── Favicon queue state ───────────────────────────────────────────────────
let _faviconQueue     = [];   // Array<{id, url, domain, sameIds: number[]}>
let _faviconActive    = 0;    // current in-flight invoke count
let _faviconCancelled = false;
let _faviconTotal     = 0;
let _faviconDone      = 0;
let _faviconFailed    = 0;   // для сводки пакета
let _faviconStarted   = 0;

// ── Thumb batch state ─────────────────────────────────────────────────────
const MAX_THUMB_CONCURRENCY = 1;
let _thumbQueue     = [];   // Array<{id, url, title}>
let _thumbActive    = 0;
let _thumbCancelled = false;
let _thumbTotal     = 0;
let _thumbDone      = 0;
let _thumbFailed    = 0;     // для сводки пакета
let _thumbSkipped   = 0;     // уже снимались другим путём (SHOT_BUSY) — не неудача
let _thumbStarted   = 0;
// Отказ refresh_thumb, когда эта ссылка уже снимается (пакет, «Обновить
// рисунок», новая ссылка, расширение). Код, тот же — SHOT_BUSY в main.rs;
// текст для человека — SHOT_BUSY_TEXT.
const SHOT_BUSY = 'shot_busy';
const SHOT_BUSY_TEXT = t('notice.shot_busy');
let _thumbBrowsers  = new Map();  // браузер → снято им, для сводки пакета
let _thumbFallback  = null;       // причина запасного браузера, если был

// Запасной браузер (не браузер папки и не браузер по умолчанию) — сказать
// человеку, чем снято и почему. Обычный снимок молчит: так решено, чтобы
// строка состояния не говорила очевидного на каждую ссылку.
function _noteShotFallback(shot) {
  if (shot?.fallback) setStatus(t('status.shot_fallback', { browser: shot.browser, reason: shot.fallback }));
}

// ── App settings ──────────────────────────────────────────────────────────────

let appSettings = {
  // Общие
  showToolbar:   true,
  listColWidth:  42,   // % width of "Название" column
  sidebarWidth:  230,  // px
  infoNoteHeight:   48,  // px, заметка под списком (#info-bar)
  detailNoteHeight: 68,  // px, заметка в карточке (#detail-view)
  accordionTree: true,
  confirmDelete: true,
  noDuplicateUrls: false,
  uiFontSize:    13,
  // Диагностика
  logEnabled:    false,
  // Прокси
  proxyEnabled:  false,
  proxyHost:     '',
  proxyPort:     8080,
  proxyUser:     '',
  proxyPass:     '',
  // Рисунок
  thumbWidth:    1280,
  thumbHeight:   800,
  thumbTimeout:  12,
  // Расширение браузера
  extensionToken:    '',
  compactMode:       false,
  extensionAddMode:  'quick',  // 'quick' | 'dialog'
  hotkey:            '',       // доп. глоб. хоткей "Ctrl+Shift+A"; пусто — нет
  f8Enabled:         true,     // F8 — «Добавить из буфера» (снять — F8 свободна для других программ)
};

async function loadAppSettings() {
  try {
    const json = await invoke('load_settings');
    if (json) {
      Object.assign(appSettings, JSON.parse(json));
    }
  } catch(e) {
    // Молчать нельзя: сейчас применятся умолчания, и первое же сохранение
    // затрёт файл — человек потеряет прокси, панели, хоткей.
    // Окно покажет reportBrokenConfigs() — одно на все испорченные файлы.
    await noteBrokenConfig('settings.json', e);
  }
  // Файл мог быть испорчен и пересоздан ещё до старта окна (load_or_init_token) —
  // тогда JS получил уже валидный JSON и сам ничего не заметил. Спрашиваем у Rust.
  // Копия .bad там уже сделана, поэтому в общий список кладём без второй попытки.
  try {
    if (await invoke('settings_were_reset') && !brokenConfigs.includes('settings.json')) {
      brokenConfigs.push('settings.json');
    }
  } catch(e) {}
  applySettings(false);
}

async function saveAppSettings() {
  try { await invoke('save_settings', { json: JSON.stringify(appSettings) }); }
  catch(e) { console.error(e); }
}

function applySettings(save = true) {
  if (typeof toolbarEl !== 'undefined') {
    if (appSettings.showToolbar) toolbarEl.classList.remove('hidden');
    else toolbarEl.classList.add('hidden');
  }
  const mb = document.getElementById('menubar');
  if (mb) mb.classList.toggle('hidden', !!appSettings.compactMode);
  const mbBtn = toolbarEl.querySelector('[data-tb-cmd="toggle-menubar"]');
  if (mbBtn) {
    mbBtn.classList.toggle('active', !!appSettings.compactMode);
    mbBtn.title = appSettings.compactMode ? t('toolbar.show_menu') : t('toolbar.hide_menu');
  }
  applyColWidth(appSettings.listColWidth ?? 42, false);
  applySidebarWidth(appSettings.sidebarWidth ?? 230, false);
  applyNoteHeight('infoNoteHeight',   appSettings.infoNoteHeight   ?? 48, false);
  applyNoteHeight('detailNoteHeight', appSettings.detailNoteHeight ?? 68, false);
  document.documentElement.style.setProperty('--ui-font', (appSettings.uiFontSize || 13) + 'px');
  invoke('set_extension_add_mode', { mode: appSettings.extensionAddMode || 'quick' }).catch(() => {});
  invoke('set_hotkey', { combo: appSettings.hotkey || null })
    .catch(e => showNotice(t('settings.group.hotkey'), typeof e === 'string' ? e : t('notice.hotkey_failed')));
  invoke('set_f8', { enabled: appSettings.f8Enabled !== false })
    .catch(e => showNotice(t('settings.group.hotkey'), typeof e === 'string' ? e : t('notice.hotkey_failed')));
  if (save) saveAppSettings();
}

// ── Горячая клавиша (настройки) ───────────────────────────────────────────
function _populateHotkeyKeys() {
  const sel = document.getElementById('s-hk-key');
  if (!sel || sel.options.length > 1) return;          // уже заполнен
  const keys = [];
  for (let c = 65; c <= 90; c++) keys.push(String.fromCharCode(c)); // A-Z
  for (let d = 0; d <= 9; d++)  keys.push(String(d));               // 0-9
  for (let f = 1; f <= 12; f++) keys.push('F' + f);                 // F1-F12
  for (const k of keys) { const o = document.createElement('option'); o.value = k; o.textContent = k; sel.appendChild(o); }
}
function buildHotkeyString() {
  const mods = [];
  if (document.getElementById('s-hk-ctrl').checked)  mods.push('Ctrl');
  if (document.getElementById('s-hk-shift').checked) mods.push('Shift');
  if (document.getElementById('s-hk-alt').checked)   mods.push('Alt');
  const key = document.getElementById('s-hk-key').value;
  return key ? [...mods, key].join('+') : '';          // нет клавиши → хоткей не задан
}
function parseHotkeyString(s) {
  const ctrl = document.getElementById('s-hk-ctrl'), shift = document.getElementById('s-hk-shift'),
        alt = document.getElementById('s-hk-alt'), keySel = document.getElementById('s-hk-key');
  ctrl.checked = shift.checked = alt.checked = false; keySel.value = '';
  if (!s) return;
  const tokens = s.split('+').map(tok => tok.trim());
  const key = (tokens.pop() || '').toUpperCase();
  for (const tok of tokens) {
    const lt = tok.toLowerCase();
    if (lt === 'ctrl') ctrl.checked = true;
    else if (lt === 'shift') shift.checked = true;
    else if (lt === 'alt') alt.checked = true;
  }
  keySel.value = [...keySel.options].some(o => o.value === key) ? key : '';
}
function updateHotkeyPreview() {
  const combo = buildHotkeyString();
  const f8 = document.getElementById('s-hk-f8').checked;
  const el = document.getElementById('s-hk-preview');
  if (!el) return;
  if (f8 && combo)  el.textContent = t('settings.hotkey_both', { combo });
  else if (combo)   el.textContent = t('settings.hotkey_current', { combo });
  else if (f8)      el.textContent = t('settings.hotkey_only_f8');
  else              el.textContent = t('settings.hotkey_off');
}

function applySidebarWidth(px, persist = true) {
  appSettings.sidebarWidth = px;
  document.documentElement.style.setProperty('--sidebar-w', px + 'px');
  if (persist) saveAppSettings();
}

// ── Sidebar splitter ──────────────────────────────────────────────────────────
(function initSplitter() {
  const splitter = document.getElementById('splitter');
  const sidebar  = document.getElementById('sidebar');
  if (!splitter || !sidebar) return;

  splitter.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebar.offsetWidth;

    splitter.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev) => {
      const newW = Math.max(120, Math.min(600, startW + ev.clientX - startX));
      document.documentElement.style.setProperty('--sidebar-w', newW + 'px');
    };

    const onUp = () => {
      splitter.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      applySidebarWidth(sidebar.offsetWidth, true);
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
})();

// ── Column resizer ────────────────────────────────────────────────────────────
function applyColWidth(pct, persist = true) {
  appSettings.listColWidth = pct;
  document.documentElement.style.setProperty('--col-name-w', pct + '%');
  if (persist) saveAppSettings();
}

(function initColResizer() {
  const resizer = document.getElementById('col-resizer');
  if (!resizer) return;

  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const header = document.getElementById('list-header');
    const startX  = e.clientX;
    const startPct = appSettings.listColWidth ?? 42;

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (e) => {
      const dx   = e.clientX - startX;
      const total = header.offsetWidth - 18 - 5 - 16; // subtract dot + resizer + scrollbar est.
      const newPct = Math.max(15, Math.min(75, startPct + (dx / total * 100)));
      applyColWidth(newPct, false);
    };

    const onUp = () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      applyColWidth(appSettings.listColWidth, true); // persist final value
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
})();

// ── Разделители над заметкой ──────────────────────────────────────────────────
// Два места, у каждого своя высота: под списком (#info-bar) и в карточке.
const NOTE_MIN_H     = 36;   // две строки заметки
const NOTE_RESERVE_H = 100;  // столько остаётся списку или снимку
const NOTE_H_VARS = { infoNoteHeight: '--info-note-h', detailNoteHeight: '--detail-note-h' };

function applyNoteHeight(key, px, persist = true) {
  appSettings[key] = Math.max(NOTE_MIN_H, Math.round(Number(px) || NOTE_MIN_H));
  document.documentElement.style.setProperty(NOTE_H_VARS[key], appSettings[key] + 'px');
  if (persist) saveAppSettings();
}

// reserveEl() — то, что сжимается, пока заметка растёт: список или снимок.
function initNoteSplitter(splitterId, boxId, key, reserveEl) {
  const splitter = document.getElementById(splitterId);
  const box      = document.getElementById(boxId);
  if (!splitter || !box) return;

  splitter.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = box.offsetHeight;
    // Потолок считается один раз, по раскладке на момент нажатия: список или
    // снимок могут ужаться не ниже NOTE_RESERVE_H.
    const maxH = Math.max(NOTE_MIN_H, startH + (reserveEl()?.offsetHeight ?? 0) - NOTE_RESERVE_H);

    splitter.classList.add('dragging');
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev) => {
      const h = Math.max(NOTE_MIN_H, Math.min(maxH, startH - (ev.clientY - startY)));
      applyNoteHeight(key, h, false);
    };

    const onUp = () => {
      splitter.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      applyNoteHeight(key, appSettings[key], true);
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

initNoteSplitter('info-note-splitter', 'info-bar-note', 'infoNoteHeight', () => {
  const grid = document.getElementById('grid');
  return grid.classList.contains('hidden') ? document.getElementById('search-results') : grid;
});
initNoteSplitter('detail-note-splitter', 'detail-note', 'detailNoteHeight',
  () => document.getElementById('detail-thumb-wrap'));

// ── Settings dialog ────────────────────────────────────────────────────────────

(function() {
  const overlay = document.getElementById('settings-overlay');

  // ── Tab switching ──
  const tabs   = document.querySelectorAll('#settings-tabs .stab');
  const panels = document.querySelectorAll('.stab-panel');
  tabs.forEach(tab => tab.addEventListener('click', () => {
    tabs.forEach(tab => tab.classList.remove('active'));
    panels.forEach(p => p.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById('stab-' + tab.dataset.tab)?.classList.add('active');
    // Высота у вкладок общая (по самой высокой), в узком окне середина
    // прокручивается — новую вкладку показывать с начала, а не с места,
    // докуда прокрутили прежнюю.
    overlay.querySelector('.settings-content').scrollTop = 0;
  }));

  // ── Font size slider ──
  const fontSlider = document.getElementById('s-font-size');
  const fontVal    = document.getElementById('s-font-size-val');
  fontSlider.addEventListener('input', () => { fontVal.textContent = fontSlider.value; });

  // ── Журнал: кнопка «Открыть журнал» ──
  // Активна всегда, к галочке не привязана: человек мог вести журнал вчера
  // и хотеть посмотреть его сегодня, уже выключив запись.
  document.getElementById('s-log-open').addEventListener('click', async () => {
    try {
      const p = await invoke('get_log_path');
      if (!p) {
        showNotice(t('notice.log'), t('notice.log_empty'));
        return;
      }
      // Файл есть, но запись выключена: в нём только прошлые сеансы. Без этого
      // предупреждения человек ищет свою ошибку в старых записях и не находит.
      if (!appSettings.logEnabled) {
        // Блокнот открываем только ПОСЛЕ закрытия окна: showNotice не блокирует,
        // и без колбэка предупреждение мелькнуло бы под окном блокнота.
        showNotice(t('notice.log'), t('notice.log_disabled'),
          () => invoke('open_file', { path: p })
                  .catch(e => showNotice(t('notice.log'),
                    typeof e === 'string' ? e : t('notice.log_open_failed'))));
        return;
      }
      await invoke('open_file', { path: p });
    } catch (e) {
      showNotice(t('notice.log'), typeof e === 'string' ? e : t('notice.log_open_failed'));
    }
  });

  // ── Прокси: доступность полей по чекбоксу ──
  const proxyEnEl    = document.getElementById('s-proxy-en');
  const proxyFields  = ['s-proxy-host','s-proxy-port','s-proxy-user','s-proxy-pass'];
  const proxyTestBtn = document.getElementById('s-proxy-test');
  const proxyStatus  = document.getElementById('s-proxy-status');

  function setProxyStatus(text, kind) {
    proxyStatus.textContent = text || '';
    proxyStatus.className = kind ? 'sp-status ' + kind : 'sp-status';
  }

  // Поля гасим через readOnly, а не disabled: у disabled-элементов Chromium не
  // доводит contextmenu до глобального перехватчика в init() → всплывает родное
  // меню WebView2. readonly оставляет элемент нормальной целью событий; ввод и
  // вставку блокирует, копирование значения — нет. Кнопке readonly не подходит —
  // ей нужен именно disabled.
  function syncProxyFields() {
    const off = !proxyEnEl.checked;
    proxyFields.forEach(id => { document.getElementById(id).readOnly = off; });
    proxyTestBtn.disabled = off;
  }
  proxyEnEl.addEventListener('change', syncProxyFields);

  // Результат проверки относится к конкретным значениям полей — при любой правке
  // гасим, иначе зелёное «Прокси работает» останется висеть над новым адресом.
  proxyEnEl.addEventListener('change', () => setProxyStatus(''));
  proxyFields.forEach(id =>
    document.getElementById(id).addEventListener('input', () => setProxyStatus('')));

  proxyTestBtn.addEventListener('click', async () => {
    const host = document.getElementById('s-proxy-host').value.trim();
    const port = parseInt(document.getElementById('s-proxy-port').value, 10);
    const user = document.getElementById('s-proxy-user').value.trim();
    const pass = document.getElementById('s-proxy-pass').value;
    if (!host) { setProxyStatus(t('settings.proxy.no_host'), 'err'); return; }
    // Tauri не десериализует u16 > 65535 и вернул бы сырую ошибку — режем здесь.
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setProxyStatus(t('settings.proxy.bad_port'), 'err');
      return;
    }
    proxyTestBtn.disabled = true;
    setProxyStatus(t('settings.proxy.testing'), null);
    try {
      setProxyStatus(await invoke('test_proxy', { host, port, user, pass }), 'ok');
    } catch (e) {
      setProxyStatus(typeof e === 'string' ? e : t('settings.proxy.test_failed'), 'err');
    } finally {
      // Не просто false: при снятой галке кнопка обязана остаться погашенной.
      proxyTestBtn.disabled = !proxyEnEl.checked;
    }
  });

  // ── Язык ──
  // «Авто» — ключа language в settings.json нет: язык системы, если для него
  // есть словарь, иначе английский. Список — у Rust при каждом открытии окна
  // (вшитые и lang\). Записанный код без словаря — отдельным пунктом: иначе
  // сохранение «Настроек» молча стёрло бы выбор человека.
  const langSel = document.getElementById('s-language');
  let _langAuto  = I18N.lang;   // язык пункта «Авто»
  let _langCodes = new Set();
  const _langNorm = (c) => String(c).split(/[-_]/)[0].toLowerCase();
  function _fillLanguageSelect(list) {
    const names = new Map(list.languages.map(l => [l.code, l.name]));
    _langAuto  = list.auto;
    _langCodes = new Set(names.keys());
    const opt = (value, text) => { const o = document.createElement('option'); o.value = value; o.textContent = text; return o; };
    langSel.replaceChildren(opt('', t('settings.language.auto', { name: names.get(list.auto) ?? list.auto })));
    for (const l of list.languages) langSel.append(opt(l.code, l.name));
    // «en-US» в файле — тот же en: загрузчик берёт основной подтег
    let cur = appSettings.language ? _langNorm(appSettings.language) : '';
    if (cur && !names.has(cur)) {
      cur = String(appSettings.language);
      langSel.append(opt(cur, t('settings.language.missing', { code: cur })));
    }
    langSel.value = cur;
  }

  // ── Open dialog: populate fields ──
  window.openSettingsDialog = function() {
    langSel.replaceChildren();
    invoke('list_languages').then(_fillLanguageSelect)
      .catch(e => logUi(`Настройки: список языков не получен: ${e}`));
    // Show actual DB path
    invoke('get_db_path').then(p => {
      const el = document.getElementById('s-db-path');
      if (el) el.textContent = p;
    }).catch(() => {});
    // Reset to first tab
    tabs.forEach(tab => tab.classList.remove('active'));
    panels.forEach(p => p.classList.remove('active'));
    tabs[0]?.classList.add('active');
    document.getElementById('stab-general')?.classList.add('active');

    // Общие
    document.getElementById('s-show-toolbar').checked = appSettings.showToolbar;
    document.getElementById('s-accordion').checked   = appSettings.accordionTree;
    document.getElementById('s-confirm-del').checked  = appSettings.confirmDelete;
    document.getElementById('s-no-dupes').checked     = appSettings.noDuplicateUrls;
    document.getElementById('s-ext-dialog').checked   = appSettings.extensionAddMode === 'dialog';
    _populateHotkeyKeys();
    parseHotkeyString(appSettings.hotkey || '');
    document.getElementById('s-hk-f8').checked = appSettings.f8Enabled !== false;
    updateHotkeyPreview();
    ['s-hk-f8','s-hk-ctrl','s-hk-shift','s-hk-alt','s-hk-key'].forEach(id =>
      document.getElementById(id).onchange = updateHotkeyPreview);
    fontSlider.value = appSettings.uiFontSize || 13;
    fontVal.textContent = fontSlider.value;
    document.getElementById('s-log-enabled').checked = !!appSettings.logEnabled;
    // Прокси
    proxyEnEl.checked = appSettings.proxyEnabled;
    document.getElementById('s-proxy-host').value = appSettings.proxyHost;
    document.getElementById('s-proxy-port').value = appSettings.proxyPort;
    document.getElementById('s-proxy-user').value = appSettings.proxyUser;
    document.getElementById('s-proxy-pass').value = appSettings.proxyPass;
    syncProxyFields();
    setProxyStatus('');
    // Рисунок
    document.getElementById('s-thumb-w').value       = appSettings.thumbWidth;
    document.getElementById('s-thumb-h').value       = appSettings.thumbHeight;
    document.getElementById('s-thumb-timeout').value = appSettings.thumbTimeout;
    document.getElementById('s-thumb-defaults').onclick = () => {
      document.getElementById('s-thumb-w').value       = 1280;
      document.getElementById('s-thumb-h').value       = 800;
      document.getElementById('s-thumb-timeout').value = 12;
    };

    raiseOverlay(overlay);
  };

  // ── Save ──
  document.getElementById('settings-x').onclick      = () => overlay.classList.add('hidden');
  document.getElementById('settings-cancel').onclick = () => overlay.classList.add('hidden');
  document.getElementById('settings-ok').onclick = () => {
    // Горячая клавиша: клавиша выбрана, но нет модификатора → не сохранять
    const _hkHasMod = document.getElementById('s-hk-ctrl').checked
                   || document.getElementById('s-hk-shift').checked
                   || document.getElementById('s-hk-alt').checked;
    if (document.getElementById('s-hk-key').value && !_hkHasMod) {
      showNotice(t('settings.group.hotkey'), t('notice.hotkey_need_mod'));
      return;
    }
    if (_hkHasMod && !document.getElementById('s-hk-key').value) {
      showNotice(t('settings.group.hotkey'), t('notice.hotkey_need_key'));
      return;
    }
    // Язык — действует после перезапуска. Список ещё не пришёл — не трогать.
    let langChanged = false;
    if (langSel.options.length) {
      const code = langSel.value;
      if (code) appSettings.language = code; else delete appSettings.language;
      // Код без словаря при запуске не найдётся — выберется то же, что «Авто»
      const next = code && _langCodes.has(code) ? code : _langAuto;
      langChanged = next !== I18N.lang;
    }
    // Общие
    appSettings.showToolbar     = document.getElementById('s-show-toolbar').checked;
    appSettings.accordionTree   = document.getElementById('s-accordion').checked;
    appSettings.confirmDelete   = document.getElementById('s-confirm-del').checked;
    appSettings.noDuplicateUrls  = document.getElementById('s-no-dupes').checked;
    appSettings.extensionAddMode = document.getElementById('s-ext-dialog').checked ? 'dialog' : 'quick';
    appSettings.hotkey           = buildHotkeyString();
    appSettings.f8Enabled        = document.getElementById('s-hk-f8').checked;
    appSettings.uiFontSize       = parseInt(fontSlider.value) || 13;
    // Журнал: применяем сразу, чтобы галочка действовала без перезапуска.
    appSettings.logEnabled       = document.getElementById('s-log-enabled').checked;
    invoke('set_log_enabled', { enabled: appSettings.logEnabled }).catch(console.error);
    // Прокси
    appSettings.proxyEnabled = proxyEnEl.checked;
    appSettings.proxyHost    = document.getElementById('s-proxy-host').value.trim();
    appSettings.proxyPort    = parseInt(document.getElementById('s-proxy-port').value) || 8080;
    appSettings.proxyUser    = document.getElementById('s-proxy-user').value.trim();
    appSettings.proxyPass    = document.getElementById('s-proxy-pass').value;
    // Рисунок
    appSettings.thumbWidth   = parseInt(document.getElementById('s-thumb-w').value)   || 1280;
    appSettings.thumbHeight  = parseInt(document.getElementById('s-thumb-h').value)   || 800;
    appSettings.thumbTimeout = parseInt(document.getElementById('s-thumb-timeout').value) || 12;

    applySettings(true);
    overlay.classList.add('hidden');
    if (langChanged) showNotice(t('settings.group.language'), t('settings.language.restart'));
  };
})();


// ── DOM refs ──────────────────────────────────────────────────────────────
const importScreen = document.getElementById("import-screen");
const app          = document.getElementById("app");
const treeEl       = document.getElementById("tree");
const gridEl       = document.getElementById("grid");
const rootZone     = document.getElementById('tree-root-drop');
const breadcrumb   = document.getElementById("breadcrumb");
const emptyHint    = document.getElementById("empty-hint");
const searchEl        = document.getElementById("search");
const searchClearBtn  = document.getElementById("search-clear");
const searchResultsEl = document.getElementById("search-results");
const searchbarEl     = document.getElementById("searchbar");
const detailViewEl    = document.getElementById("detail-view");
const detailThumbEl   = document.getElementById("detail-thumb-wrap");
const detailImgEl     = document.getElementById("detail-img");
const detailNoImgEl   = document.getElementById("detail-no-img");
const detailUrlEl     = document.getElementById("detail-url");
const detailNoteEl    = document.getElementById("detail-note");
const detailOpenBtn   = document.getElementById("detail-open-btn");

// ── Init ──────────────────────────────────────────────────────────────────
async function init() {
  await Promise.all([
    loadBrowsersConfig(),
    loadToolbarConfig(),
    loadAppSettings(),
    invoke('get_data_dir').then(d => { dataDir = d; }).catch(() => {}),
  ]);
  // Одно окно на все испорченные файлы — после того, как отчитались все трое.
  reportBrokenConfigs(reportBrokenLang);
  buildToolbar();
  _refreshNavButtons();
  await showApp();

  // Handle urlalbum:// deep link if app was launched via protocol
  invoke('get_pending_url').then(pending => {
    if (!pending) return;
    if (activeFolderId == null) {
      showNotice(t('newitem.title_link'), t('notice.open_db_first'));
      return;
    }
    openNewItemDlg('link', { url: pending.url, title: pending.title });
  }).catch(() => {});

  // Гасим родное меню WebView2 («Назад / Обновить / Сохранить как / Печать»)
  // везде, где нет своего обработчика. На document и в фазе всплытия (без capture) —
  // точечные обработчики (дерево, грид, detail-view) отрабатывают первыми
  // и показывают наши меню как раньше. Текстовые поля сюда не доходят — у них
  // своё меню редактирования (showEditMenu, перехват в фазе capture); проверка
  // полей ниже осталась для прочих редактируемых элементов.
  document.addEventListener('contextmenu', (e) => {
    const el = e.target;
    if (el && (((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && !el.readOnly && !el.disabled)
              || el.isContentEditable)) return;
    e.preventDefault();
  });
}

// ── Welcome / first-run screen ────────────────────────────────────────────────

const welcomeActs   = document.getElementById("welcome-actions");

async function showImportScreen() {
  welcomeActs.classList.remove("hidden");
  importScreen.classList.remove("hidden");
  app.classList.add("hidden");
  toolbarEl.classList.add("hidden");
  document.getElementById('statusbar').classList.add('hidden');
  currentDbName = ''; _sbInFolderCount = null; _sbSearchCount = null;
  clearStatus();
}

// "Создать новую базу" — save dialog then open empty app
document.getElementById("wb-new").addEventListener("click", async () => {
  try {
    if (!(await invoke("create_new_db"))) return;   // окно закрыли — остаёмся на стартовом экране
    await showApp();
  } catch(e) {
    console.error("create_new_db:", e);
  }
});

// "Открыть существующую базу" — file picker then reload
document.getElementById("wb-open").addEventListener("click", async () => {
  try {
    if (!(await invoke("open_db"))) return;
    await showApp();
  } catch(e) {
    console.error("open_db:", e);
  }
});

// "Импортировать ua.dat" — file picker then import
document.getElementById("wb-import").addEventListener("click", async () => {
  try {
    const n = await invoke("import_uadat_pick");
    if (n == null) return;   // окно закрыли
    await showApp();
    setStatus(t('status.imported', { links: t('count.links', { n }) }));
  } catch(e) {
    console.error("import_uadat_pick:", e);
  }
});


// ── Statusbar state ───────────────────────────────────────────────────────
let _sbTimer         = null;   // auto-clear timer for temp messages
let _sbDeadline      = 0;      // когда погаснет обычное сообщение (мс), для паузы под мышью
let _sbHover         = false;  // мышь над строкой состояния — сообщение не гаснет
let currentDbName    = '';     // basename of current DB file
let currentDbPath    = '';     // полный путь — к нему привязана правка заметки
let _sbInFolderCount = null;   // item count in active folder; null = no folder selected
let _sbSearchCount   = null;   // search result count; null = not in search mode

// ── Window title ──────────────────────────────────────────────────────────
async function updateWindowTitle() {
  try {
    const p = await invoke('get_db_path');
    currentDbPath = p || '';
    currentDbName = p ? p.replace(/\\/g, '/').split('/').pop() : '';
    const title = `URL Album ${APP_VERSION}`;
    document.title = title;
    await invoke('set_window_title', { title });
    rootZone.textContent = currentDbName || t('tree.root');
  } catch(_) { currentDbName = ''; currentDbPath = ''; }
}

// ── Statusbar API ─────────────────────────────────────────────────────────

// sticky=false → auto-clears after 3s; sticky=true → stays until replaced/cleared

// Итог импорта TXT. При K = 0 — одна строка в статусбаре и ничего больше:
// сообщение не должно превращаться в шум на обычном импорте. При K > 0
// показываем ещё и окно: неразобранные строки означают, что часть файла молча
// пропала, и человеку нужно объяснить, что делать.
function reportTxtImport(res) {
  const parts = [];
  if (res.links)   parts.push(t('count.links', { n: res.links }));
  // Папку-контейнер в счёт не берём — вместо числа говорим, КУДА легло:
  // размещение теперь зависит от того, пуста ли целевая папка.
  if (res.folders && !res.folder)
    parts.push(t('count.folders', { n: res.folders }));

  // Целыми фразами: «что» и «куда» в разных языках стоят по-разному.
  const items    = parts.join(t('list.sep'));
  const folder   = res.folder;
  const imported = items
    ? (folder ? t('txt.imported_into', { items, folder }) : t('txt.imported', { items }))
    : (folder ? t('txt.imported_nothing_into', { folder }) : t('txt.imported_nothing'));

  setStatus(res.skipped ? t('txt.status_skipped', { status: imported, n: res.skipped }) : imported);

  if (res.skipped) {
    // Текст окна собирается отдельно, а не переделкой строки статуса: окно
    // начинается с того, чего в статусе нет, — с потери, — и не зависит от
    // формулировки статуса, которую мы уже однажды меняли. Прежний вариант
    // правил статус через `replace` и ломался бы от любой правки его текста.
    showNotice(t('notice.txt_import'),
      t('txt.notice_skipped', { lost: t('count.lines', { n: res.skipped }), imported, note: t('txt.note_label') }));
  }
}

// Сколько висит обычное сообщение: длинное — дольше. 3 с на всё не хватало
// прочитать даже короткое, а итог пакета с причиной запасного браузера —
// ~110 знаков (решение пользователя, 20.10.2026).
function _statusMs(text) {
  return Math.max(5000, Math.min(12000, 2000 + 80 * text.length));
}

// ms — своё время показа; без него — по длине (_statusMs). Липкое (ход
// пакета) не гаснет, пока его не сменят. Новое сообщение затирает прежнее.
function setStatus(text, { sticky = false, ms } = {}) {
  const el = document.getElementById('sb-right');
  clearTimeout(_sbTimer); _sbTimer = null;
  el.textContent = text;
  el.className   = sticky ? 'sb-sticky' : 'sb-temp';
  if (!sticky && text) _armStatusTimer(ms ?? _statusMs(text));
}

// Пока мышь над строкой состояния, сообщение не гаснет: человек его читает
// или ждёт подсказку. Отсчёт ставится на паузу и после ухода мыши идёт
// дальше, но не меньше 2 с.
function _armStatusTimer(ms) {
  clearTimeout(_sbTimer);
  _sbDeadline = Date.now() + ms;
  _sbTimer = _sbHover ? null : setTimeout(clearStatus, ms);
}

function clearStatus() {
  clearTimeout(_sbTimer); _sbTimer = null;
  const el = document.getElementById('sb-right');
  el.textContent = ''; el.className = '';
}

{
  // Полный текст — во всплывающей подсказке, и только когда он обрезан
  // многоточием: подсказка всплывает под курсором у нижнего края окна и
  // закрывает саму строку, поэтому на видимом целиком тексте она лишняя.
  // Решается при наведении — так верно и после изменения ширины окна.
  const right = document.getElementById('sb-right');
  right.addEventListener('mouseenter', () => {
    right.title = right.scrollWidth > right.clientWidth ? right.textContent : '';
  });

  const bar = document.getElementById('statusbar');
  bar.addEventListener('mouseenter', () => {
    _sbHover = true;
    clearTimeout(_sbTimer); _sbTimer = null;
  });
  bar.addEventListener('mouseleave', () => {
    _sbHover = false;
    if (document.getElementById('sb-right').className === 'sb-temp') {
      _armStatusTimer(Math.max(2000, _sbDeadline - Date.now()));
    }
  });
}

function updateStatusLeft() {
  const nFolders = allFolders.length;
  const nLinks   = allNodes.filter(n => n.kind === 'bookmark').length;
  const parts    = [t('status.folders', { n: nFolders }), t('status.links', { n: nLinks })];
  if      (_sbSearchCount   !== null) parts.push(t('search.found', { n: _sbSearchCount }));
  else if (_sbInFolderCount !== null) parts.push(t('status.in_folder', { n: _sbInFolderCount }));
  document.getElementById('sb-left').textContent = parts.join(' · ');
}

// ── Main app ──────────────────────────────────────────────────────────────
async function showApp() {
  app.classList.remove("hidden");
  if (appSettings.showToolbar) toolbarEl.classList.remove("hidden");
  importScreen.classList.add("hidden");

  await updateWindowTitle();

  // Full UI reset — clears artifacts from any previously open database
  activeFolderId = null;
  activeBookmarkNode = null;
  hideInfoBar();
  gridEl.innerHTML = '';
  emptyHint.classList.remove('hidden');
  breadcrumb.textContent = '';

  const t0 = performance.now();
  allNodes   = await invoke("get_tree");
  allFolders = allNodes.filter(n => n.kind === "folder");
  const t1 = performance.now();

  _sbInFolderCount = null;
  _sbSearchCount   = null;
  document.getElementById('statusbar').classList.remove('hidden');

  dataDir = await invoke('get_data_dir').catch(() => dataDir);

  const t2 = performance.now();
  renderTree();
  updateStatusLeft();
  const t3 = performance.now();
  nextPaint().then(() => {
    const t4 = performance.now();
    logUi(`Замер: открытие базы — ${allNodes.length} узлов, get_tree ${Math.round(t1 - t0)}, ` +
          `renderTree ${Math.round(t3 - t2)}, раскладка и кадр ${Math.round(t4 - t3)} мс; ` +
          `в дереве ${treeEl.getElementsByTagName('*').length} элементов, ` +
          `${treeEl.getElementsByTagName('img').length} картинок`);
  });

  // Highlight first top-level folder without expanding it
  const roots    = allFolders.filter(f => f.parent === null);
  const topLevel = roots.length === 1
    ? allFolders.filter(f => f.parent === roots[0].id)
    : roots;
  if (topLevel.length > 0) selectFolder(topLevel[0].id, false, true);
}

// ── Drag & Drop ───────────────────────────────────────────────────────────────

let _dragNode        = null;  // { id, kind, parent }
const _trashOpen     = new Set(); // ids of expanded trash folders
let _dragExpandTimer = null;
let _scrollRafId     = null;
let _scrollDir       = 0;     // -1 up / 0 stop / +1 down

function _isDragValid(targetFolderId) {
  if (!_dragNode) return false;
  if (targetFolderId === -1) return false;
  if (_dragNode.id === targetFolderId) return false;
  if (_dragNode.kind === 'folder') {
    // No circular refs: walk up from target, reject if we hit dragNode
    let cur = allNodes.find(n => n.id === targetFolderId);
    while (cur) {
      if (cur.id === _dragNode.id) return false;
      if (cur.parent == null) break;
      cur = allNodes.find(n => n.id === cur.parent);
    }
  }
  return true;
}

async function _doDrop(targetFolderId) {
  if (!_isDragValid(targetFolderId) || !_dragNode) return;
  const id        = _dragNode.id;
  const oldParent = allNodes.find(n => n.id === id)?.parent ?? null;
  const openIds   = saveOpenState();
  try {
    const t0 = performance.now();
    await invoke('move_node', { id, newParent: targetFolderId });
    const t1 = performance.now();
    const point = await _applyMovedNode(id, oldParent, targetFolderId)
      .catch(err => { logUi(`перетаскивание: точечное обновление не удалось — ${err}`); return false; });
    if (!point) {
      allNodes   = await invoke('get_tree');
      allFolders = allNodes.filter(n => n.kind === 'folder');
      renderTree();
      restoreOpenState(openIds);
    }
    if (targetFolderId !== null) {
      const ti = treeEl.querySelector(`.tree-item[data-id="${targetFolderId}"]`);
      if (ti) openTreeFolder(ti);
    }
    const t2 = performance.now();
    if (activeFolderId != null && (!point || activeFolderId === oldParent || activeFolderId === targetFolderId)) {
      await loadFolderContents(activeFolderId);
    }
    const t3 = performance.now();
    nextPaint().then(() => logTiming('перетаскивание', t0, t1, t2, t3));
  } catch(e) { console.error('move_node:', e); }
}

async function _doSort(targetNodeId, insertBefore) {
  if (!_dragNode) return;
  const node = allNodes.find(n => n.id === _dragNode.id);
  if (!node) return;
  const siblings = allNodes
    .filter(n => n.kind === node.kind && n.parent === node.parent)
    .sort((a, b) => (a.sort_idx ?? 0) - (b.sort_idx ?? 0) || a.id - b.id);
  const srcIdx = siblings.findIndex(n => n.id === node.id);
  if (srcIdx < 0) return;
  siblings.splice(srcIdx, 1);
  let destIdx = siblings.findIndex(n => n.id === targetNodeId);
  if (destIdx < 0) return;
  if (!insertBefore) destIdx++;
  siblings.splice(destIdx, 0, node);
  await _applySortOrder(siblings, node);
}

// ── DnD via event delegation on containers ────────────────────────────────

function _clearDragOver() {
  treeEl.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));
  gridEl.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));
  gridEl.querySelectorAll('.sort-before,.sort-after').forEach(el => el.classList.remove('sort-before','sort-after'));
  document.getElementById('tree-root-drop').classList.remove('drag-over');
  clearTimeout(_dragExpandTimer); _dragExpandTimer = null;
}

function _stopAutoScroll() {
  _scrollDir = 0;
  if (_scrollRafId) { cancelAnimationFrame(_scrollRafId); _scrollRafId = null; }
}

function _initDragDrop() {
  // ── Root drop zone ────────────────────────────────────────────────────────
  rootZone.addEventListener('dragover', (e) => {
    if (!_dragNode) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    rootZone.classList.add('drag-over');
  });
  rootZone.addEventListener('dragleave', () => rootZone.classList.remove('drag-over'));
  rootZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    rootZone.classList.remove('drag-over');
    _stopAutoScroll();
    await _doDrop(null);
  });

  // ── Tree drop target ──────────────────────────────────────────────────────
  treeEl.addEventListener('dragover', (e) => {
    if (!_dragNode) return;

    // ── Auto-scroll ───────────────────────────────────────────────────────
    const ZONE = 40;
    const rect = treeEl.getBoundingClientRect();
    const newDir = e.clientY < rect.top + ZONE ? -1 : e.clientY > rect.bottom - ZONE ? 1 : 0;
    if (newDir !== _scrollDir) {
      _scrollDir = newDir;
      if (_scrollDir !== 0 && !_scrollRafId) {
        const scroll = () => {
          if (_scrollDir === 0) { _scrollRafId = null; return; }
          treeEl.scrollTop += _scrollDir * 8;
          _scrollRafId = requestAnimationFrame(scroll);
        };
        _scrollRafId = requestAnimationFrame(scroll);
      }
    }

    const targetEl = e.target.closest('.tree-item');
    if (!targetEl) return;
    const isFolderDrag = _dragNode.kind === 'folder';
    const isTargetFolder = !targetEl.classList.contains('link');

    if (isFolderDrag && isTargetFolder) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const r = targetEl.getBoundingClientRect();
      const rel = (e.clientY - r.top) / r.height;
      const isOpen = targetEl.classList.contains('open');
      const wantClass = rel < 0.25 ? 'sort-before'
        : (!isOpen && rel > 0.75) ? 'sort-after'
        : 'drag-over';
      if (!targetEl.classList.contains(wantClass)) {
        _clearDragOver();
        targetEl.classList.add(wantClass);
        if (wantClass === 'drag-over') {
          // Дети могут быть ещё не построены — признак берётся из сборщика
          if (_treeChildBuilders.has(targetEl) && !targetEl.classList.contains('open')) {
            _dragExpandTimer = setTimeout(() => openTreeFolder(targetEl), 650);
          }
        }
      }
    } else if (!isFolderDrag && isTargetFolder) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (!targetEl.classList.contains('drag-over')) {
        _clearDragOver();
        targetEl.classList.add('drag-over');
        if (_treeChildBuilders.has(targetEl) && !targetEl.classList.contains('open')) {
          _dragExpandTimer = setTimeout(() => openTreeFolder(targetEl), 650);
        }
      }
    }
  });

  treeEl.addEventListener('dragleave', (e) => {
    if (!treeEl.contains(e.relatedTarget)) _clearDragOver();
  });

  treeEl.addEventListener('drop', async (e) => {
    e.preventDefault();
    _clearDragOver();
    _stopAutoScroll();
    const targetEl = e.target.closest('.tree-item');
    if (!targetEl) return;
    const targetId = Number(targetEl.dataset.id);
    const targetNode = allNodes.find(n => n.id === targetId);
    if (!targetNode) return;
    const isFolderDrag = _dragNode?.kind === 'folder';
    const isTargetFolder = !targetEl.classList.contains('link');
    if (isFolderDrag && isTargetFolder) {
      const r = targetEl.getBoundingClientRect();
      const rel = (e.clientY - r.top) / r.height;
      const isOpen = targetEl.classList.contains('open');
      const zone = rel < 0.25 ? 'before' : (!isOpen && rel > 0.75) ? 'after' : 'into';
      if (zone === 'into') {
        await _doDrop(targetId);
      } else {
        if (targetNode.parent !== _dragNode.parent) return;
        await _doSort(targetId, zone === 'before');
      }
    } else if (isTargetFolder) {
      await _doDrop(targetId);
    }
  });

  // ── Grid drop target ──────────────────────────────────────────────────────
  gridEl.addEventListener('dragover', (e) => {
    if (!_dragNode) return;
    const card = e.target.closest('.card');
    if (!card) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (!card.classList.contains('card-folder') && _dragNode.kind === 'bookmark') {
      const rect = card.getBoundingClientRect();
      const wantClass = e.clientY < rect.top + rect.height / 2 ? 'sort-before' : 'sort-after';
      if (!card.classList.contains(wantClass)) {
        _clearDragOver();
        card.classList.add(wantClass);
      }
    } else if (card.classList.contains('card-folder')) {
      if (_dragNode.kind === 'folder') {
        const rect = card.getBoundingClientRect();
        const rel = (e.clientY - rect.top) / rect.height;
        const wantClass = rel < 0.25 ? 'sort-before' : rel > 0.75 ? 'sort-after' : 'drag-over';
        if (!card.classList.contains(wantClass)) {
          _clearDragOver();
          card.classList.add(wantClass);
        }
      } else {
        if (!card.classList.contains('drag-over')) {
          _clearDragOver();
          card.classList.add('drag-over');
        }
      }
    }
  });

  gridEl.addEventListener('dragleave', (e) => {
    if (!gridEl.contains(e.relatedTarget)) _clearDragOver();
  });

  gridEl.addEventListener('drop', async (e) => {
    e.preventDefault();
    _clearDragOver();
    _stopAutoScroll();
    const card = e.target.closest('.card');
    if (!card) return;
    if (!card.classList.contains('card-folder') && _dragNode?.kind === 'bookmark') {
      const targetId = Number(card.dataset.id);
      const targetNode = allNodes.find(n => n.id === targetId);
      if (!targetNode || targetNode.parent !== _dragNode.parent) return;
      const rect = card.getBoundingClientRect();
      const before = e.clientY < rect.top + rect.height / 2;
      await _doSort(targetId, before);
    } else if (card.classList.contains('card-folder')) {
      if (_dragNode?.kind === 'folder') {
        const targetId = Number(card.dataset.id);
        const targetNode = allNodes.find(n => n.id === targetId);
        const rect = card.getBoundingClientRect();
        const rel = (e.clientY - rect.top) / rect.height;
        if (rel < 0.25 || rel > 0.75) {
          if (!targetNode || targetNode.parent !== _dragNode.parent) return;
          await _doSort(targetId, rel < 0.25);
        } else {
          await _doDrop(targetId);
        }
      } else {
        await _doDrop(Number(card.dataset.id));
      }
    }
  });
}

// kept for compatibility — no-op now that we use delegation
function _makeFolderDropTarget(_el, _folderId, _childrenEl) {}

// ── Tree ──────────────────────────────────────────────────────────────────

// Folders always above bookmarks within each level
function foldersFirst(a, b) {
  if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
  return (a.sort_idx ?? 0) - (b.sort_idx ?? 0) || a.id - b.id;
}

function buildTree() {
  const map = new Map();
  for (const n of allNodes) { n.children = []; map.set(n.id, n); }

  const roots = [];
  for (const n of allNodes) {
    if (n.parent == null) roots.push(map.get(n.id));
    else map.get(n.parent)?.children.push(map.get(n.id));
  }

  roots.sort(foldersFirst);
  for (const node of map.values()) node.children.sort(foldersFirst);

  return roots;
}

function appendTrashNode() {
  const wrap = document.createElement('div');
  const item = document.createElement('div');
  item.className = 'tree-item';
  item.dataset.id = -1;
  item.dataset.kind = 'folder';
  item.tabIndex = -1;
  item.style.marginTop = '6px';

  const arrow = document.createElement('span');
  arrow.className = 'arrow';

  const ico = document.createElement('span');
  ico.className = 'folder-icon';
  ico.innerHTML = ICONS['trash-bin'];

  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = t('tree.trash');

  item.append(arrow, ico, label);

  item.addEventListener('click', (e) => {
    e.stopPropagation();
    item.focus();
    selectFolder(-1, false, true);
  });

  item.addEventListener('contextmenu', (e) => {
    e.stopPropagation();
    document.querySelectorAll('.tree-item.active').forEach(el => el.classList.remove('active'));
    item.classList.add('active');
    showFolderContextMenu(e, { id: -1, kind: 'folder', title: t('tree.trash') });
  });

  wrap.appendChild(item);
  treeEl.appendChild(wrap);
}

// Ленивое дерево: у папки сначала строится только строка, а .tree-children —
// при первом раскрытии (ensureTreeChildren), и дальше остаётся в DOM. На базе
// в 91 тыс. ссылок полная постройка давала ~460 тыс. элементов и десятки тысяч
// картинок в свёрнутых папках. Сборщик детей хранится здесь, ключ — строка папки.
let _treeChildBuilders = new WeakMap();
// Метки «битая ссылка» от проверки ссылок: строка может быть ещё не построена,
// createTreeNode берёт метку отсюда. Полная перестройка стирает их, как и раньше.
const _brokenIds = new Set();

// keepMarks=true — перестройка без смены данных («Свернуть все»): метки
// проверки ссылок сохраняются, как сохранялись при простом снятии классов.
function renderTree(keepMarks = false) {
  const roots = buildTree();
  _treeChildBuilders = new WeakMap();
  if (!keepMarks) _brokenIds.clear();
  treeEl.innerHTML = "";
  for (const node of roots) {
    treeEl.appendChild(createTreeNode(node, 0));
  }
  appendTrashNode();
  updateStatusLeft();
}

// Дети строятся при первом раскрытии. Список и порядок берутся в этот
// момент: удаление и sortFolder без renderTree правят node.children и
// sort_idx, а не DOM ещё не построенной папки. Строка item уже должна
// лежать в своей обёртке — туда же ляжет .tree-children.
function _installChildBuilder(item, node, depth) {
  const wrap = item.parentElement;
  let childrenEl = null;
  _treeChildBuilders.set(item, () => {
    if (childrenEl) return childrenEl;
    childrenEl = document.createElement("div");
    childrenEl.className = "tree-children";
    for (const child of [...node.children].sort(foldersFirst)) {
      childrenEl.appendChild(createTreeNode(child, depth + 1));
    }
    wrap.appendChild(childrenEl);
    return childrenEl;
  });
}

function createTreeNode(node, depth) {
  const wrap = document.createElement("div");

  const item = document.createElement("div");
  item.style.paddingLeft = `${12 + depth * 14}px`;
  item.dataset.id   = node.id;
  item.dataset.kind = node.kind;
  if (node.url) item.dataset.url = node.url;
  item.tabIndex = -1;

  // ── Drag source (all tree items) ──────────────────────────────────────────
  item.draggable = true;
  item.addEventListener('dragstart', (e) => {
    _dragNode = { id: node.id, kind: node.kind, parent: node.parent };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(node.id));
    item.classList.add('dragging');
    document.body.classList.add('is-dragging');
    rootZone.textContent = t('tree.root');
  });
  item.addEventListener('dragend', () => {
    _dragNode = null;
    item.classList.remove('dragging');
    document.body.classList.remove('is-dragging');
    rootZone.textContent = currentDbName || t('tree.root');
    _clearDragOver();
    _stopAutoScroll();
  });

  wrap.appendChild(item);

  if (node.kind === "folder") {
    item.className = "tree-item";

    const arrow = document.createElement("span");
    arrow.className = "arrow";
    if (node.children.length > 0) arrow.dataset.hasChildren = "1";

    const folderIco = document.createElement("span");
    folderIco.className = "folder-icon";
    folderIco.appendChild(_makeFolderSvg(false));
    folderIco.appendChild(_makeFolderSvg(true));

    const label = document.createElement("span");
    label.className = "label";
    label.textContent = node.title;

    item.append(arrow, folderIco, label);

    if (node.count > 0) {
      const badge = document.createElement("span");
      badge.className = "tree-count";
      badge.textContent = node.count;
      item.appendChild(badge);
    }

    if (node.children.length > 0) _installChildBuilder(item, node, depth);

    // Click on [+]/[-] box — toggle open/close only
    arrow.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleTreeFolder(item);
    });

    // Click on folder label area — highlight + show contents, no toggle
    item.addEventListener("click", (e) => {
      if (e.target === arrow) return; // handled above
      e.stopPropagation();
      item.focus();
      // noTreeExpand=true: only highlight + show contents, never close open folders
      selectFolder(node.id, false, true);
    });

    item.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      toggleTreeFolder(item);
    });

    item.addEventListener("contextmenu", (e) => {
      e.stopPropagation();
      // Highlight the folder on right-click
      document.querySelectorAll(".tree-item.active").forEach(el => el.classList.remove("active"));
      item.classList.add("active");
      showFolderContextMenu(e, node);
    });

  } else {
    // Bookmark leaf
    item.className = "tree-item link";
    if (_brokenIds.has(node.id)) item.classList.add("broken");

    const icon = document.createElement("span");
    icon.className = "tree-link-icon";
    if (node.favicon && dataDir) {
      setFaviconOnEl(icon, convertFileSrc(faviconFilePath(node.favicon)));
    } else {
      icon.textContent = "●";
    }

    const label = document.createElement("span");
    label.className = "label";
    label.textContent = node.title;

    item.append(icon, label);

    item.addEventListener("click", (e) => {
      e.stopPropagation();
      item.focus();
      if (e.detail >= 2) { if (node.url) openWithBrowser(node.url, resolveOpenerForNode(node)); }
      else selectTreeBookmark(node);
    });

    item.addEventListener("contextmenu", (e) => {
      selectTreeBookmark(node);
      showContextMenu(e, node);
    });
  }

  item.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (node.kind === "bookmark") openDetailView(node);
    else item.click();
  });

  return wrap;
}

// ── Search dialog (Win32-style) ───────────────────────────────────────────
const searchDlgOverlay = document.getElementById("search-dlg-overlay");
const searchDlgInput   = document.getElementById("search-dlg-input");
const schTitle         = document.getElementById("sch-title");
const schUrl           = document.getElementById("sch-url");
const schNote          = document.getElementById("sch-note");

function openSearchDialog() {
  raiseOverlay(searchDlgOverlay);
  setTimeout(() => searchDlgInput.select() || searchDlgInput.focus(), 30);
}

function closeSearchDialog() {
  searchDlgOverlay.classList.add("hidden");
}

function runSearchFromDialog() {
  const q = searchDlgInput.value.trim();
  if (!q) return;
  closeSearchDialog();
  doSearch(q, {
    title: schTitle.checked,
    url:   schUrl.checked,
    note:  schNote.checked,
  });
}

document.getElementById("search-dlg-x").onclick     = closeSearchDialog;
document.getElementById("search-dlg-close").onclick = closeSearchDialog;
document.getElementById("search-dlg-find").onclick  = runSearchFromDialog;
searchDlgInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); runSearchFromDialog(); }
  if (e.key === "Escape") { e.preventDefault(); closeSearchDialog(); }
});

// ── Global search ─────────────────────────────────────────────────────────
let searchTimer   = null;
let searchResults = [];
let activeResultIdx = -1;

function getFolderPath(folderId) {
  const parts = [];
  let cur = folderId;
  const singleRoot = allFolders.filter(f => f.parent == null).length === 1;
  while (cur != null) {
    const node = allFolders.find(f => f.id === cur);
    if (!node) break;
    if (node.parent == null && singleRoot) break; // skip root wrapper
    parts.unshift(node.title);
    cur = node.parent;
  }
  return parts.join(" / ");
}

function enterSearchMode() {
  hideDetailView();
  gridEl.classList.add("hidden");
  emptyHint.classList.add("hidden");
  searchResultsEl.classList.remove("hidden");
}

// Only clears search UI, does NOT reload current folder.
function clearSearchUI() {
  if (searchResultsEl.classList.contains("hidden")) return;
  searchResultsEl.classList.add("hidden");
  searchResultsEl.innerHTML = "";
  gridEl.classList.remove("hidden");
  searchResults    = [];
  activeResultIdx  = -1;
  _sbSearchCount   = null;
  updateStatusLeft();
}

// Clears search UI and reloads current folder.
function exitSearchMode() {
  searchEl.value = "";
  searchClearBtn.classList.remove("visible");
  clearTimeout(searchTimer);
  clearSearchUI();
  if (activeFolderId != null) loadBookmarks(activeFolderId);
}

// Expand all ancestor folders in the tree so folderId becomes visible.
// Returns Set of ancestor folder IDs for a given folderId
function getAncestorIds(folderId) {
  const ids = new Set();
  let cur = allFolders.find(f => f.id === folderId)?.parent;
  while (cur != null) {
    ids.add(cur);
    cur = allFolders.find(f => f.id === cur)?.parent;
  }
  return ids;
}

// ── Lazy tree helpers ─────────────────────────────────────────────────────
// Строит .tree-children папки при первом вызове (закрытым) и возвращает его;
// null — у папки нет детей или это не папка дерева (Корзина, ссылка).
function ensureTreeChildren(item) {
  const build = _treeChildBuilders.get(item);
  return build ? build() : null;
}

function openTreeFolder(item) {
  const ch = ensureTreeChildren(item);
  if (ch) { ch.classList.add("open"); item.classList.add("open"); }
  return ch;
}

function toggleTreeFolder(item) {
  const ch = ensureTreeChildren(item);
  if (!ch) return;
  const opening = !ch.classList.contains("open");
  ch.classList.toggle("open", opening);
  item.classList.toggle("open", opening);
}

// Строит (не раскрывая) ветки от корня до узла. Возвращает его строку или
// null, если узла нет в дереве.
function ensureTreePath(id) {
  const ancestors = [];
  let cur = allNodes.find(n => n.id === id)?.parent;
  while (cur != null) {
    ancestors.unshift(cur);
    cur = allFolders.find(f => f.id === cur)?.parent;
  }
  for (const aid of ancestors) {
    const a = treeEl.querySelector(`.tree-item[data-id="${aid}"]`);
    if (!a) return null;
    ensureTreeChildren(a);
  }
  return treeEl.querySelector(`.tree-item[data-id="${id}"]`);
}

// «Развернуть/Свернуть все папки». Раскрытие строит всё дерево — по явной
// команде это допустимо; время уходит в журнал строкой «Замер:».
function toggleExpandAll() {
  const anyOpen = !!treeEl.querySelector(".tree-children.open");
  if (anyOpen) {
    // Снятие класса с тысяч раскрытых веток стоило 10–13 с раскладки.
    // Свёрнутое дерево — это ленивое дерево сразу после постройки, поэтому
    // проще перестроить его из уже загруженного allNodes, без get_tree.
    const t0 = performance.now();
    const hadFocus = treeEl.contains(document.activeElement);
    renderTree(true);
    // Выделение: видна после сворачивания только папка верхнего уровня
    // (или Корзина); выделенная глубже папка или ссылка скрыта, как и раньше
    const item = activeFolderId != null && !activeBookmarkNode
      ? treeEl.querySelector(`.tree-item[data-id="${activeFolderId}"]`) : null;
    if (item) {
      item.classList.add("active");
      if (hadFocus) item.focus();
    }
    _syncExpandToggleUI();
    const t1 = performance.now();
    nextPaint().then(() => {
      const t2 = performance.now();
      logUi(`Замер: свернуть все — перестройка ${Math.round(t1 - t0)}, ` +
            `раскладка и кадр ${Math.round(t2 - t1)}, всего ${Math.round(t2 - t0)} мс`);
    });
    return;
  }
  const t0 = performance.now();
  // Обход в ширину: раскрытая папка строит детей, среди них — следующие папки
  const queue = [...treeEl.querySelectorAll(":scope > div > .tree-item:not(.link)")];
  for (let i = 0; i < queue.length; i++) {
    const ch = openTreeFolder(queue[i]);
    if (ch) queue.push(...ch.querySelectorAll(":scope > div > .tree-item:not(.link)"));
  }
  const t1 = performance.now();
  _syncExpandToggleUI();
  nextPaint().then(() => {
    const t2 = performance.now();
    logUi(`Замер: развернуть все — построение ${Math.round(t1 - t0)}, ` +
          `раскладка и кадр ${Math.round(t2 - t1)}, всего ${Math.round(t2 - t0)} мс; ` +
          `в дереве ${treeEl.getElementsByTagName('*').length} элементов, ` +
          `${treeEl.getElementsByTagName('img').length} картинок`);
  });
}

// Single-branch accordion: close every open branch not on the path to activeFolderId
function collapseSiblingBranches(activeFolderId) {
  const keep = getAncestorIds(activeFolderId);
  keep.add(activeFolderId);
  treeEl.querySelectorAll('.tree-children.open').forEach(childrenEl => {
    const parentItem = childrenEl.previousElementSibling;
    if (!parentItem) return;
    const pid = parseInt(parentItem.dataset.id, 10);
    if (!isNaN(pid) && !keep.has(pid)) {
      childrenEl.classList.remove('open');
      parentItem.classList.remove('open');
    }
  });
}

function expandTreePath(folderId) {
  const ancestors = [];
  let cur = allFolders.find(f => f.id === folderId)?.parent;
  while (cur != null) {
    ancestors.unshift(cur);
    cur = allFolders.find(f => f.id === cur)?.parent;
  }
  // Сверху вниз: раскрытие предка строит строку следующего
  for (const id of ancestors) {
    const item = treeEl.querySelector(`.tree-item[data-id="${id}"]`);
    if (item) openTreeFolder(item);
  }
  if (appSettings.accordionTree) collapseSiblingBranches(folderId);
}

function highlightCard(bookmarkId) {
  gridEl.querySelectorAll(".card.highlighted").forEach(c => c.classList.remove("highlighted"));
  const card = gridEl.querySelector(`.card[data-id="${bookmarkId}"]`);
  if (card) {
    card.classList.add("highlighted");
    card.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
}

function navigateToResult(result) {
  if (result.kind === 'folder') {
    exitSearchMode();
    selectFolder(result.id);
    return;
  }
  if (result.parent == null) return;
  const node = allNodes.find(n => n.id === result.id) || result;
  searchEl.value = "";
  searchClearBtn.classList.remove("visible");
  clearTimeout(searchTimer);
  searchResults = [];
  activeResultIdx = -1;
  if (node.parent != null) {
    expandTreePath(node.parent);
    // expandTreePath only opens ancestors of node.parent, not node.parent itself —
    // open it explicitly so the bookmark leaf is visible in the tree
    const parentItem = treeEl.querySelector(`.tree-item[data-id="${node.parent}"]`);
    if (parentItem) openTreeFolder(parentItem);
  }
  _activateTreeItem(node);
  requestAnimationFrame(() => {
    treeEl.querySelector(`.tree-item[data-id="${node.id}"]`)
      ?.scrollIntoView({ block: "nearest" });
  });
  openDetailView(node);
}

async function doSearch(q, fields = { title: true, url: true, note: true }) {
  if (!q) { exitSearchMode(); return; }
  enterSearchMode();
  try {
    searchResults = await invoke("search_bookmarks", {
      query:   q,
      byTitle: fields.title !== false,
      byUrl:   fields.url   !== false,
      byNote:  fields.note  !== false,
    });
    renderSearchResults(q);
  } catch (err) { console.error(err); }
}

function renderSearchResults(q) {
  searchResultsEl.innerHTML = "";
  activeResultIdx = -1;

  _sbSearchCount   = searchResults.length;
  _sbInFolderCount = null;
  updateStatusLeft();

  if (searchResults.length === 0) {
    const el = document.createElement("div");
    el.className = "search-empty";
    el.textContent = t('search.nothing');
    searchResultsEl.appendChild(el);
    return;
  }

  const cnt = document.createElement("div");
  cnt.className = "result-count";
  cnt.textContent = t('search.found', { n: searchResults.length });
  searchResultsEl.appendChild(cnt);

  searchResults.forEach((r, i) => {
    const isFolder = r.kind === 'folder';

    const item = document.createElement("div");
    item.className = "result-item" + (isFolder ? " result-item-folder" : "");

    const top = document.createElement("div");
    top.className = "result-top";

    const title = document.createElement("span");
    title.className = "result-title";
    title.textContent = (isFolder ? "▶ " : "") + r.title;

    const path = document.createElement("span");
    path.className = "result-path";
    // For folders show path to the folder itself; for bookmarks show parent folder path
    path.textContent = isFolder ? getFolderPath(r.id) : getFolderPath(r.parent);

    top.append(title, path);
    item.appendChild(top);

    if (!isFolder && r.url) {
      const url = document.createElement("div");
      url.className = "result-url";
      url.textContent = r.url;
      url.title = r.url;
      item.appendChild(url);
    }

    item.addEventListener("click", (e) => {
      if (!isFolder && e.detail >= 2) openSearchResult(i);
      else navigateToResult(r);
    });
    item.addEventListener("mouseenter", () => setActiveResult(i, false));
    searchResultsEl.appendChild(item);
  });
}

function setActiveResult(idx, scroll = true) {
  searchResultsEl.querySelectorAll(".result-item.active")
    .forEach(el => el.classList.remove("active"));
  activeResultIdx = Math.max(0, Math.min(idx, searchResults.length - 1));
  const items = searchResultsEl.querySelectorAll(".result-item");
  if (items[activeResultIdx]) {
    items[activeResultIdx].classList.add("active");
    if (scroll) items[activeResultIdx].scrollIntoView({ block: "nearest" });
  }
}

function openSearchResult(idx) {
  const r = searchResults[idx];
  // `db::SearchResult` несёт `parent`, а подъём до корня идёт по `allNodes` —
  // резолвер отрабатывает и на результате поиска, хотя это не узел дерева.
  if (r?.url) openWithBrowser(r.url, resolveOpenerForNode(r));
}

function clearSearch() {
  searchEl.value = "";
  searchClearBtn.classList.remove("visible");
  exitSearchMode();
  searchEl.focus();
}

searchEl.addEventListener("input", () => {
  const q = searchEl.value.trim();
  searchClearBtn.classList.toggle("visible", q.length > 0);
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => doSearch(q), 200);
});

searchClearBtn.addEventListener("click", clearSearch);

// ── Detail view ───────────────────────────────────────────────────────────
function showDetailView(node) {
  commitNoteEdit();
  activeBookmarkNode = node;
  searchbarEl.classList.add("hidden");
  gridEl.classList.add("hidden");
  emptyHint.classList.add("hidden");
  searchResultsEl.classList.add("hidden");
  detailViewEl.classList.remove("hidden");

  const url = node.url || "";

  detailUrlEl.textContent = url;
  detailUrlEl.title = url;
  _showItemStatus(node);

  const detailFavEl = document.getElementById('detail-favicon');
  if (detailFavEl) {
    if (node.favicon && dataDir) {
      detailFavEl.src = convertFileSrc(faviconFilePath(node.favicon));
      detailFavEl.classList.remove('hidden');
      detailFavEl.onerror = () => detailFavEl.classList.add('hidden');
    } else {
      detailFavEl.classList.add('hidden');
      detailFavEl.src = '';
    }
  }

  _renderNoteBox(detailNoteEl, node);

  // Viewer: show real thumbnail, or subtle domain placeholder
  detailThumbEl.style.display = "";
  if (node.thumb) {
    detailImgEl.src = convertFileSrc(thumbFilePath(node.thumb)) + '?v=' + Date.now();
    detailImgEl.style.display = "";
    detailNoImgEl.style.display = "none";
    detailImgEl.onerror = () => {
      detailImgEl.style.display = "none";
      detailNoImgEl.style.display = "";
      setNoImgPlaceholder(node);
    };
  } else {
    detailImgEl.style.display = "none";
    detailNoImgEl.style.display = "";
    setNoImgPlaceholder(node);
  }

  // Главный путь открытия: одиночный клик и в дереве, и по карточке ведёт
  // сюда, а дальше человек жмёт кнопку или адрес. Именно это место и создавало
  // впечатление, что «Открывать через…» не работает вовсе.
  const open = () => { if (url) openWithBrowser(url, resolveOpenerForNode(node)); };
  detailOpenBtn.onclick      = open;
  detailUrlEl.onclick        = open;
  detailThumbEl.ondblclick   = open;
  detailViewEl.oncontextmenu = (e) => showContextMenu(e, node);
}

function setNoImgPlaceholder(node) {
  try {
    detailNoImgEl.textContent = new URL(
      (node.url || "").startsWith("http") ? node.url : "http://" + node.url
    ).hostname.replace(/^www\./, "").slice(0, 2).toUpperCase();
  } catch { detailNoImgEl.textContent = (node.title || "?").slice(0, 2).toUpperCase(); }
}

// ── Info bar (single-click: selection + compact info) ────────────────────────
const infoBarEl   = document.getElementById('info-bar');
const infoBarUrl  = document.getElementById('info-bar-url');
const infoBarNote = document.getElementById('info-bar-note');

function showInfoBar(node) {
  commitNoteEdit();
  activeBookmarkNode = node;
  const url = node.url || '';
  infoBarUrl.textContent = url;
  infoBarUrl.title = url;
  _showItemStatus(node);
  _renderNoteBox(infoBarNote, node);
  infoBarEl.classList.remove('hidden');
  infoBarUrl.onclick = () => { if (url) openWithBrowser(url, resolveOpenerForNode(node)); };
}

function hideInfoBar() {
  commitNoteEdit();
  _showItemStatus(null);
  infoBarEl?.classList.add('hidden');
}

// ── Заметка: правка на месте ────────────────────────────────────────────────
// Щелчок по заметке (или по «Добавить описание…») превращает её в поле.
// Сохранение — по уходу фокуса и Ctrl+Enter, Esc — отмена всей правки.
// Переход на другую ссылку сохраняет молча: это тот же уход фокуса.
//
// Запись привязана к базе, где правку начали (`dbPath`): Rust отклонит её,
// если открыта другая. Смена и закрытие базы, закрытие окна сначала ждут
// flushNoteEdit(), поэтому до отказа в обычной жизни не доходит.
const NOTE_PLACEHOLDER = t('note.placeholder');
let _noteEdit   = null;               // { box, id, dbPath, orig, saved, ta }
let _noteSaving = Promise.resolve();  // цепочка записей — строго по очереди

const _normNote = (s) => (s ?? '').replace(/\r\n?/g, '\n');
// Значение, которое вернул бы get_tree: строка из пробелов — это null.
const _storedNote = (s) => (s && s.trim() ? s : null);

function _renderNoteBox(box, node) {
  box.dataset.id = node.id;
  box.classList.toggle('empty', !node.note);
  box.textContent = node.note || NOTE_PLACEHOLDER;
  box.title = t('note.click_to_edit');
}

// Точечное обновление везде, где заметка видна. Окно «Свойства» берёт
// заметку из allNodes при открытии (openPropsDialog).
function _applyNoteToUI(id, note) {
  const n = allNodes.find(x => x.id === id);
  if (n) n.note = note;
  if (activeBookmarkNode?.id === id) activeBookmarkNode.note = note;  // может быть копией
  for (const box of [infoBarNote, detailNoteEl]) {
    if (Number(box.dataset.id) === id && _noteEdit?.box !== box) {
      _renderNoteBox(box, { id, note });
    }
  }
  const card = gridEl.querySelector(`.card[data-id="${id}"]`);
  if (card) { if (note) card.title = note; else card.removeAttribute('title'); }
}

function startNoteEdit(box, e) {
  if (_noteEdit?.box === box) return;
  commitNoteEdit();
  const id = Number(box.dataset.id);
  if (!id) return;
  const orig = allNodes.find(x => x.id === id)?.note ?? activeBookmarkNode?.note ?? null;

  // Курсор — туда, куда щёлкнули (пока в блоке ещё текст, а не поле)
  let caret = (orig || '').length;
  if (orig && e && document.caretRangeFromPoint) {
    const r = document.caretRangeFromPoint(e.clientX, e.clientY);
    if (r && r.startContainer.parentNode === box) caret = r.startOffset;
  }

  const ta = document.createElement('textarea');
  ta.className = 'note-edit';
  ta.spellcheck = false;
  ta.value = orig || '';
  ta.placeholder = NOTE_PLACEHOLDER;
  const ed = { box, id, dbPath: currentDbPath, orig, saved: orig, ta };
  _noteEdit = ed;

  box.classList.add('editing');
  box.classList.remove('empty');
  box.removeAttribute('title');
  box.textContent = '';
  box.appendChild(ta);
  ta.focus();
  ta.setSelectionRange(caret, caret);

  // Глобальные клавиши (Esc закрывает карточку, F2/F4, Ctrl+F, Ctrl+N,
  // Alt+стрелки) посреди набора не нужны — событие дальше поля не идёт.
  ta.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Escape') { ev.preventDefault(); cancelNoteEdit(); }
    else if (ev.key === 'Enter' && ev.ctrlKey) { ev.preventDefault(); commitNoteEdit(); }
  });
  ta.addEventListener('blur', () => {
    if (_noteEdit !== ed) return;
    // Окно потеряло фокус (Alt+Tab, трей, F8): сохранить, но поле оставить —
    // вернулся и продолжаешь. Уход фокуса внутри окна — конец правки.
    if (!document.hasFocus()) _queueNoteSave(ed, ta.value);
    else commitNoteEdit();
  });
}

// Закрывает поле сразу (синхронно), запись уходит в очередь.
// Возвращает обещание, которое выполнится после всех записей.
function commitNoteEdit() {
  const ed = _noteEdit;
  if (!ed) return _noteSaving;
  _noteEdit = null;
  const text = ed.ta.value;
  ed.box.classList.remove('editing');
  _renderNoteBox(ed.box, { id: ed.id, note: _storedNote(text) });
  return _queueNoteSave(ed, text);
}

function cancelNoteEdit() {
  const ed = _noteEdit;
  if (!ed) return _noteSaving;
  _noteEdit = null;
  ed.box.classList.remove('editing');
  _renderNoteBox(ed.box, { id: ed.id, note: ed.orig });
  // Если окно успело потерять фокус и промежуточный текст уже записан —
  // отмена возвращает в базу то, что было до начала правки.
  return _queueNoteSave(ed, ed.orig ?? '');
}

// Всё, что открыто, — сохранить и дождаться записи. Перед сменой, закрытием
// базы и закрытием окна.
function flushNoteEdit() { return commitNoteEdit(); }

function _queueNoteSave(ed, text) {
  if (_normNote(text) === _normNote(ed.saved) ||
      (_storedNote(text) === null && _storedNote(ed.saved) === null)) {
    return _noteSaving;  // ничего не изменилось — не трогаем ни базу, ни \r\n
  }
  const note = _storedNote(text);
  ed.saved = note;  // следующая проверка сравнивает уже с этим
  _noteSaving = _noteSaving.then(() =>
    invoke('update_note', { id: ed.id, note: text, dbPath: ed.dbPath })
      .then(() => _applyNoteToUI(ed.id, note))
      .catch((err) => {
        // Отказ записан в журнал в Rust (update_note) — здесь только окно.
        ed.saved = allNodes.find(x => x.id === ed.id)?.note ?? ed.orig;
        showNotice(t('notice.note_not_saved'), String(err));
        const box = ed.box;
        if (ed.dbPath === currentDbPath && Number(box.dataset.id) === ed.id && !_noteEdit &&
            !box.closest('.hidden')) {
          // Ссылка ещё на экране — вернуть поле с набранным текстом
          _renderNoteBox(box, { id: ed.id, note: ed.saved });
          startNoteEdit(box, null);
          if (_noteEdit) { _noteEdit.ta.value = text; _noteEdit.orig = ed.orig; }
        } else if (ed.dbPath === currentDbPath && Number(box.dataset.id) === ed.id &&
                   _noteEdit?.box !== box) {
          // Тот же id в другой базе — чужая ссылка, её блок не трогаем
          _renderNoteBox(box, { id: ed.id, note: ed.saved });
        }
      }));
  return _noteSaving;
}

for (const box of [infoBarNote, detailNoteEl]) {
  box.addEventListener('click', (e) => {
    if (_noteEdit?.box === box) return;
    // Выделяли текст, чтобы скопировать, — это не приглашение к правке
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && box.contains(sel.anchorNode)) return;
    startNoteEdit(box, e);
  });
}

// Крестик окна: сначала дописать заметку, потом закрыть. Tauri ждёт
// обработчик и сам уничтожает окно (нужно core:window:allow-destroy).
// Обработчик не должен бросать: иначе окно не закроется вовсе.
try {
  window.__TAURI__.window.getCurrentWindow().onCloseRequested(async () => {
    try {
      await Promise.race([flushNoteEdit(), new Promise(r => setTimeout(r, 2000))]);
    } catch (_) {}
  });
} catch (e) {
  logUi(`закрытие окна: обработчик не подключён: ${e}`);
}

// «Файл → Выход» и «Выход» в трее (Rust шлёт quit-requested и через 3 с
// выходит сам, если окно не ответило): сначала дописать заметку, потом
// завершить процесс — потолок 2 с, как у крестика.
async function quitApp() {
  try {
    await Promise.race([flushNoteEdit(), new Promise(r => setTimeout(r, 2000))]);
  } catch (_) {}
  invoke('quit_app').catch(e => logUi(`выход: quit_app не удался: ${e}`));
}
window.__TAURI__.event.listen('quit-requested', quitApp);

// Full viewer (double-click): hides grid, shows detail panel
function openDetailView(node) {
  hideInfoBar();
  gridEl.classList.add('hidden');
  showDetailView(node);
}

function hideDetailView() {
  detailViewEl.classList.add("hidden");
  searchbarEl.classList.remove("hidden");

  // If viewer was opened from tree (folder not shown), reload the parent folder
  const node = activeBookmarkNode;
  if (node?.parent != null && activeFolderId !== node.parent) {
    activeFolderId = node.parent;
    loadFolderContents(node.parent);
  }

  gridEl.classList.remove("hidden");
  // Keep info bar showing for the still-selected item
  if (node) showInfoBar(node);
  else hideInfoBar();
}

function clearSelection() {
  commitNoteEdit();
  activeBookmarkNode = null;
  hideInfoBar();
  detailViewEl.classList.add("hidden");
  gridEl.classList.remove("hidden");
}

// Shared: update tree active highlight + breadcrumb, no side effects
function _activateTreeItem(node) {
  treeEl.querySelectorAll(".tree-item.active").forEach(el => el.classList.remove("active"));
  const treeItem = treeEl.querySelector(`.tree-item[data-id="${node.id}"]`);
  if (treeItem) { treeItem.classList.add("active"); treeItem.focus(); }
  breadcrumb.textContent = _bookmarkBreadcrumb(node.parent, node.title);
}

// Tree panel click on a bookmark → open full detail viewer (grid hides)
function selectTreeBookmark(node) {
  hideContextMenu();
  _activateTreeItem(node);
  openDetailView(node);
}

// ── Tree keyboard navigation ───────────────────────────────────────────────
treeEl.addEventListener("keydown", (e) => {
  const focused = document.activeElement;
  if (!focused?.classList.contains("tree-item")) return;

  const items = getVisibleTreeItems();
  const idx   = items.indexOf(focused);

  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const next = e.key === "ArrowDown"
      ? items[Math.min(idx + 1, items.length - 1)]
      : items[Math.max(idx - 1, 0)];
    if (!next || next === focused) return;
    _treeGoTo(next);
  } else if (e.key === "ArrowRight" && focused.dataset.kind === "folder") {
    openTreeFolder(focused);
  } else if (e.key === "ArrowLeft" && focused.dataset.kind === "folder") {
    const ch = focused.parentElement.querySelector(":scope > .tree-children");
    if (ch?.classList.contains("open")) { ch.classList.remove("open"); focused.classList.remove("open"); }
  }
});

// Переход на строку дерева — общий для ↑/↓ и набора букв: папка показывается
// в списке, ссылка — в карточке. Отложенный переход набора здесь отменяется:
// он устарел, раз человек ушёл стрелкой.
function _treeGoTo(item) {
  _typeAheadCancel();
  item.focus();
  item.scrollIntoView({ block: "nearest" });
  const id = parseInt(item.dataset.id, 10);
  if (item.dataset.kind === "folder") selectFolder(id, false);
  else {
    const node = allNodes.find(n => n.id === id);
    if (node) selectTreeBookmark(node);
  }
}

// ── Переход набором букв, как в Проводнике ─────────────────────────────────
// Фокус на строке дерева — ищем среди видимых строк дерева (только раскрытые
// ветки, ничего не раскрываем); иначе, если виден список, — в списке. Пауза
// TYPEAHEAD_RESET_MS начинает набор заново. Набор из одной повторённой буквы
// («ааа») идёт к следующему элементу на эту букву, иначе — первый, чьё название
// начинается с набранного, от текущего включительно; оба по кругу.
//
// В дереве выделение двигается сразу на каждую букву, а показ папки в списке
// или карточки — один раз, через TYPEAHEAD_APPLY_MS после последней буквы:
// набор «абв» на большой базе иначе открыл бы три папки подряд. Отложенный
// переход отменяется щелчком и ↑/↓, а любая другая клавиша (кроме Shift и
// прочих модификаторов) выполняет его сразу — Enter, Ctrl+C и прочие должны
// работать с тем, что уже выделено.
// В списке тяжёлой части нет, там всё сразу: иначе Del за эти 150 мс удалил бы
// прежнюю выделенную ссылку.
const TYPEAHEAD_RESET_MS = 1000;
const TYPEAHEAD_APPLY_MS = 150;
let _taBuf = '', _taTime = 0, _taTitles = null, _taTimer = null, _taItem = null;

function _typeAheadCancel() {
  clearTimeout(_taTimer); _taTimer = null; _taItem = null;
}
function _typeAheadFlush() {
  const item = _taItem;
  if (!item) return;
  _typeAheadCancel();
  if (item.isConnected) _treeGoTo(item);
}

// Следующая видимая строка дерева (только раскрытые ветки) или null после
// последней. Идём по соседям, а не собираем список: на полностью раскрытой
// большой базе строк ~95 тыс., а совпадение обычно находится за несколько шагов.
// Устройство: обёртка → [строка, .tree-children?], в .tree-children — обёртки.
function _nextVisibleRow(item) {
  const ch = item.nextElementSibling;
  if (ch?.classList.contains('open')) {
    const first = _rowIn(ch.firstElementChild);
    if (first) return first;
  }
  let wrap = item.parentElement;
  while (wrap && wrap !== treeEl) {
    const next = _rowIn(wrap.nextElementSibling);
    if (next) return next;
    const up = wrap.parentElement;              // .tree-children или treeEl
    wrap = up === treeEl ? null : up.parentElement;
  }
  return null;
}
// Первая строка среди обёрток начиная с wrap (пропуская не-строки)
function _rowIn(wrap) {
  for (; wrap; wrap = wrap.nextElementSibling) {
    const it = wrap.firstElementChild;
    if (it?.classList.contains('tree-item')) return it;
  }
  return null;
}

// Поиск по кругу. rows — массив (список) или null (дерево, обход соседями).
// Регистр переводится только у начала названия: toLocaleLowerCase по всем
// 95 тыс. названиям заранее стоил ~150 мс на первую букву.
function _typeAheadFind(cur, buf, rows) {
  const same = [...buf].every(ch => ch === buf[0]);
  const want = same ? buf[0] : buf;
  const hits = (el) => {
    const title = _taTitles.get(parseInt(el.dataset.id, 10));
    return title != null && title.slice(0, want.length).toLowerCase() === want;
  };
  if (rows) {
    if (!rows.length) return null;
    const i = rows.indexOf(cur);
    const start = i < 0 ? 0 : (same ? i + 1 : i);
    for (let k = 0; k < rows.length; k++) {
      const el = rows[(start + k) % rows.length];
      if (hits(el)) return el;
    }
    return null;
  }
  const first = _rowIn(treeEl.firstElementChild);
  if (!first) return null;
  const begin = !cur ? first : (same ? (_nextVisibleRow(cur) ?? first) : cur);
  let el = begin;
  do {
    if (hits(el)) return el;
    el = _nextVisibleRow(el) ?? first;
  } while (el !== begin);
  return null;
}

document.addEventListener('keydown', (e) => {
  const isChar = e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey;
  if (!isChar) {
    // Shift перед заглавной — часть набора; ↑/↓ сами уходят с этой строки,
    // переход для неё уже не нужен; остальное — выполнить сразу
    if (!_taItem || ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) return;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') _typeAheadCancel();
    else _typeAheadFlush();
    return;
  }
  const target = e.target;
  if (target.matches?.('input,textarea,select') || target.isContentEditable) return;
  if (document.querySelector('.dlg-overlay:not(.hidden), .menu-group.open')
      || !ctxMenuEl.classList.contains('hidden')) return;

  const inTree = document.activeElement?.classList.contains('tree-item')
              && treeEl.contains(document.activeElement);
  const inGrid = !inTree && !gridEl.classList.contains('hidden')
              && searchResultsEl.classList.contains('hidden');
  if (!inTree && !inGrid) return;

  const now = performance.now();
  if (now - _taTime > TYPEAHEAD_RESET_MS) _taBuf = '';
  _taTime = now;
  const ch = e.key.toLowerCase();
  if (ch === ' ' && !_taBuf) return;
  e.preventDefault();
  _taBuf += ch;
  // Названия — на серию нажатий: переименование между сериями подхватится
  if (!_taTitles || _taBuf.length === 1) {
    _taTitles = new Map();
    for (const n of allNodes) _taTitles.set(n.id, n.title || '');
    _taTitles.set(-1, t('tree.trash'));
  }

  if (inTree) {
    const hit = _typeAheadFind(_taItem || document.activeElement, _taBuf, null);
    if (!hit) return;
    treeEl.querySelectorAll('.tree-item.active').forEach(el => el.classList.remove('active'));
    hit.classList.add('active');
    hit.focus();
    hit.scrollIntoView({ block: 'nearest' });
    clearTimeout(_taTimer);
    _taItem  = hit;
    _taTimer = setTimeout(_typeAheadFlush, TYPEAHEAD_APPLY_MS);
  } else {
    const rows = [...gridEl.querySelectorAll('.card')];
    const hit = _typeAheadFind(gridEl.querySelector('.card.selected'), _taBuf, rows);
    if (!hit) return;
    gridSelectRow(hit);
    hit.scrollIntoView({ block: 'nearest' });
    if (hit.dataset.kind === 'folder') { hideInfoBar(); activeBookmarkNode = null; }
    else showInfoBar(nodeFromCard(hit));
  }
}, true);
document.addEventListener('mousedown', _typeAheadCancel, true);

// expand=true      → force-open the folder (navigation from right panel / programmatic)
// expand=false     → don't touch open state (tree click already toggled it)
// noTreeExpand=true → skip expandTreePath entirely (single-click: only highlight, never close others)
function selectFolder(folderId, expand = true, noTreeExpand = false) {
  hideContextMenu();
  searchEl.value = "";
  searchClearBtn.classList.remove("visible");
  clearTimeout(searchTimer);
  clearSearchUI();
  clearSelection();

  // Folder navigation history (browser-style). Trash (-1) included; links never recorded.
  if (!_navigatingHistory && folderId !== navHistory[navIndex]) {
    navHistory = navHistory.slice(0, navIndex + 1);   // обрезать хвост «вперёд»
    navHistory.push(folderId);
    if (navHistory.length > 50) navHistory.shift();
    navIndex = navHistory.length - 1;
  }

  activeFolderId = folderId;

  // Update active style
  document.querySelectorAll(".tree-item.active")
    .forEach(el => el.classList.remove("active"));

  // Expand ancestors (and possibly collapse siblings via accordion) —
  // skipped on plain single-click so open folders are never closed unexpectedly
  if (!noTreeExpand) expandTreePath(folderId);

  const folderTreeItem = treeEl.querySelector(`.tree-item[data-id="${folderId}"]`);
  if (folderTreeItem) {
    if (expand) {
      // Force-open the folder itself (navigating from outside the tree)
      openTreeFolder(folderTreeItem);
    }
    folderTreeItem.classList.add("active");
    folderTreeItem.scrollIntoView({ block: "nearest" });
  }

  // Breadcrumb
  if (folderId === -1) {
    breadcrumb.textContent = t('tree.trash');
  } else {
    const folder = allFolders.find(f => f.id === folderId);
    breadcrumb.textContent = folder ? buildBreadcrumbText(folderId) : "";
  }

  return Promise.resolve(loadFolderContents(folderId)).finally(_refreshNavButtons);
}

// ── Folder navigation: Назад / Вперёд / Вверх ──────────────────────────────
function getParentOf(id) { const n = allFolders.find(f => f.id === id); return n ? n.parent : null; }
function _navTo(id) {
  _navigatingHistory = true;
  Promise.resolve(selectFolder(id)).finally(() => { _navigatingHistory = false; _refreshNavButtons(); });
}
function goBack()    { if (navIndex > 0)                     { navIndex--; _navTo(navHistory[navIndex]); } }
function goForward() { if (navIndex < navHistory.length - 1) { navIndex++; _navTo(navHistory[navIndex]); } }
function goUp() {
  if (activeFolderId === -1) return;          // у Корзины нет родителя
  const p = getParentOf(activeFolderId);
  if (p != null) selectFolder(p);
}
function _refreshNavButtons() {
  const b = id => toolbarEl?.querySelector(`[data-tb-cmd="${id}"]`);
  b('nav-back')   ?.toggleAttribute('disabled', navIndex <= 0);
  b('nav-forward')?.toggleAttribute('disabled', navIndex >= navHistory.length - 1);
  b('nav-up')     ?.toggleAttribute('disabled', activeFolderId === -1 || getParentOf(activeFolderId) == null);
}

function buildBreadcrumbText(id) {
  const parts = [];
  let current = id;
  while (current != null) {
    const node = allFolders.find(f => f.id === current);
    if (!node) break;
    // Skip root wrapper
    if (node.parent == null && allFolders.filter(f => f.parent == null).length === 1) break;
    parts.unshift(node.title);
    current = node.parent;
  }
  return parts.join("  /  ");
}

// Путь к ссылке: папки + название. Ссылка прямо в единственной корневой папке
// даёт пустой путь папок (обёртку прячет buildBreadcrumbText) — тогда только
// название, без висящего «  /  » в начале.
function _bookmarkBreadcrumb(parentId, title) {
  const path = parentId != null ? buildBreadcrumbText(parentId) : "";
  return path ? path + "  /  " + title : title;
}

// ── Folder contents (subfolders + bookmarks) ──────────────────────────────
async function loadFolderContents(folderId) {
  if (folderId === -1) { loadTrashContents(); return; }
  gridEl.innerHTML = "";
  emptyHint.classList.add("hidden");

  const subfolders = allNodes
    .filter(n => n.parent === folderId && n.kind === 'folder')
    .sort((a, b) => (a.sort_idx ?? 0) - (b.sort_idx ?? 0) || a.id - b.id);
  const bookmarks  = allNodes
    .filter(n => n.parent === folderId && n.kind === 'bookmark')
    .sort((a, b) => (a.sort_idx ?? 0) - (b.sort_idx ?? 0) || a.id - b.id);

  _sbInFolderCount = subfolders.length + bookmarks.length;
  _sbSearchCount   = null;
  updateStatusLeft();

  if (subfolders.length === 0 && bookmarks.length === 0) {
    emptyHint.classList.remove("hidden");
    return;
  }

  for (const f of subfolders) gridEl.appendChild(createFolderRow(f));
  for (const b of bookmarks)  gridEl.appendChild(createCard(b));
}

// Kept for callers that reload after sort/move — delegates to loadFolderContents
function loadBookmarks(folderId) { return loadFolderContents(folderId); }

function _refreshTrashVisibility() {
  for (const row of gridEl.querySelectorAll('[data-trash="1"]')) {
    const anc = row.dataset.trashAncestors;
    const ancestors = anc ? anc.split(',').map(Number) : [];
    row.style.display = ancestors.every(id => _trashOpen.has(id)) ? '' : 'none';
  }
}

function createTrashRow(node, depth, ancestors, hasChildren) {
  const indent = '   '.repeat(depth) + (depth > 0 ? '└ ' : '');
  const isFolder = node.kind === 'folder';

  const row = document.createElement('div');
  row.className = isFolder ? 'card card-folder' : 'card';
  row.dataset.id             = node.id;
  row.dataset.kind           = node.kind;
  row.dataset.trash          = '1';
  row.dataset.trashDepth     = depth;
  row.dataset.trashAncestors = ancestors.join(',');

  const dot = document.createElement('span');
  dot.className = isFolder ? 'row-dot row-dot-folder' : 'row-dot';
  if (isFolder) {
    const arrow = document.createElement('span');
    arrow.className = 'arrow';
    if (hasChildren) arrow.dataset.hasChildren = '1';
    dot.appendChild(arrow);
  } else if (node.favicon && dataDir) {
    setFaviconOnEl(dot, convertFileSrc(faviconFilePath(node.favicon)));
  } else {
    dot.textContent = '●';
  }

  const name = document.createElement('span');
  name.className = 'row-name';
  name.textContent = indent + node.title;

  const sep = document.createElement('span');
  sep.className = 'row-sep';

  const addr = document.createElement('span');
  addr.className = isFolder ? 'row-addr row-addr-folder' : 'row-addr';
  if (isFolder) {
    addr.textContent = node.count > 0
      ? t('count.links', { n: node.count }) : '';
  } else {
    addr.textContent = node.url || '';
    if (node.url) addr.title = node.url;
  }

  row.append(dot, name, sep, addr);

  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeSubFloat();
    ctxMenuEl.innerHTML = '';
    ctxMenuEl.appendChild(ctxItem('import', t('ctx.trash.restore'), null, async () => {
      hideContextMenu();
      await invoke('restore_node', { id: node.id });
      allNodes = await invoke('get_tree');
      allFolders = allNodes.filter(n => n.kind === 'folder');
      const openIds = saveOpenState();
      renderTree();
      restoreOpenState(openIds);
      loadTrashContents();
    }));
    ctxMenuEl.appendChild(ctxItem('trash-bin', t('ctx.trash.purge'), null, () => {
      hideContextMenu();
      deleteConfirm(t('confirm.purge'), async () => {
        await invoke('purge_node', { id: node.id });
        loadTrashContents();
      });
    }));
    ctxMenuEl.querySelectorAll('.ctx-item:not(.ctx-has-sub)').forEach(it => {
      it.addEventListener('mouseenter', () => { clearTimeout(_subTimer); closeSubFloat(); });
    });
    ctxMenuEl.classList.remove('hidden');
    const mw = ctxMenuEl.offsetWidth, mh = ctxMenuEl.offsetHeight;
    ctxMenuEl.style.left = Math.min(e.clientX, window.innerWidth  - mw - 4) + 'px';
    ctxMenuEl.style.top  = Math.min(e.clientY, window.innerHeight - mh - 4) + 'px';
  });

  if (isFolder && hasChildren) {
    row.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      if (_trashOpen.has(node.id)) {
        _trashOpen.delete(node.id);
        row.classList.remove('open');
      } else {
        _trashOpen.add(node.id);
        row.classList.add('open');
      }
      _refreshTrashVisibility();
    });
  }

  return row;
}

async function loadTrashContents() {
  gridEl.innerHTML = '';
  emptyHint.classList.add('hidden');

  const trash = await invoke('get_trash');

  if (trash.length === 0) {
    emptyHint.classList.remove('hidden');
    return;
  }

  const addNodes = (parentId, depth, ancestors) => {
    const children = trash
      .filter(n => n.parent === parentId)
      .sort((a, b) => (a.sort_idx ?? 0) - (b.sort_idx ?? 0) || a.id - b.id);
    for (const n of children) {
      const hasChildren = trash.some(c => c.parent === n.id);
      gridEl.appendChild(createTrashRow(n, depth, ancestors, hasChildren));
      if (n.kind === 'folder') addNodes(n.id, depth + 1, [...ancestors, n.id]);
    }
  };
  addNodes(null, 0, []);

  _refreshTrashVisibility();

  _sbInFolderCount = trash.length;
  _sbSearchCount = null;
  updateStatusLeft();
}

function createFolderRow(node) {
  const row = document.createElement("div");
  row.className = "card card-folder";
  row.dataset.id   = node.id;
  row.dataset.kind = "folder";

  // Drag source (move the folder itself)
  row.draggable = true;
  row.addEventListener('dragstart', (e) => {
    _dragNode = { id: node.id, kind: 'folder', parent: node.parent ?? activeFolderId };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(node.id));
    row.classList.add('dragging');
    document.body.classList.add('is-dragging');
    rootZone.textContent = t('tree.root');
  });
  row.addEventListener('dragend', () => {
    _dragNode = null;
    row.classList.remove('dragging');
    document.body.classList.remove('is-dragging');
    rootZone.textContent = currentDbName || t('tree.root');
    _clearDragOver();
    _stopAutoScroll();
  });

  // Drop target (drop onto this folder to move items into it)
  _makeFolderDropTarget(row, node.id, null);

  const dot = document.createElement("span");
  dot.className = "row-dot row-dot-folder";
  dot.textContent = "▶";

  const name = document.createElement("span");
  name.className = "row-name";
  name.textContent = node.title;

  const sep = document.createElement("span");
  sep.className = "row-sep";

  const addr = document.createElement("span");
  addr.className = "row-addr row-addr-folder";
  addr.textContent = node.count > 0
    ? t('count.links', { n: node.count }) : '';

  row.append(dot, name, sep, addr);
  return row;
}

function createCard(b) {
  const card = document.createElement("div");
  card.className = "card";
  card.dataset.id    = b.id;
  card.dataset.url   = b.url;
  card.dataset.thumb = b.thumb || "";
  if (b.note) card.title = b.note;

  // Drag source
  card.draggable = true;
  card.addEventListener('dragstart', (e) => {
    _dragNode = { id: b.id, kind: 'bookmark', parent: b.parent ?? activeFolderId };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(b.id));
    card.classList.add('dragging');
    document.body.classList.add('is-dragging');
    rootZone.textContent = t('tree.root');
  });
  card.addEventListener('dragend', () => {
    _dragNode = null;
    card.classList.remove('dragging');
    document.body.classList.remove('is-dragging');
    rootZone.textContent = currentDbName || t('tree.root');
    _clearDragOver();
    _stopAutoScroll();
  });

  const dot = document.createElement("span");
  dot.className = "row-dot";
  if (b.favicon && dataDir) {
    setFaviconOnEl(dot, convertFileSrc(faviconFilePath(b.favicon)));
  } else {
    dot.textContent = "●";
  }

  const name = document.createElement("span");
  name.className = "row-name";
  name.textContent = b.title;

  const sep = document.createElement("span");
  sep.className = "row-sep";

  const addr = document.createElement("span");
  addr.className = "row-addr";
  addr.textContent = b.url;
  addr.title = b.url;

  card.append(dot, name, sep, addr);
  return card;
}

function _makeFolderSvg(open) {
  const img = document.createElement('img');
  img.src = open ? 'icons/folder-open.png' : 'icons/folder-closed.png';
  img.classList.add(open ? 'fsvg-open' : 'fsvg-closed');
  return img;
}

function extractDomain(url) {
  try {
    const u = new URL(url.startsWith('http') ? url : 'https://' + url);
    return u.hostname.replace(/^www\./, '').toLowerCase();
  } catch { return null; }
}

function setFaviconOnEl(el, src, fallback = '●') {
  const img = document.createElement('img');
  // Значок грузится, только когда строка близко к видимой области: в дереве
  // и в правой панели их десятки тысяч. Ставить ДО src.
  img.loading = 'lazy';
  img.src = src;
  img.className = 'favicon-icon';
  img.onerror = () => { img.remove(); if (!el.firstChild) el.textContent = fallback; };
  el.innerHTML = '';
  el.appendChild(img);
}

// ── Favicon queue engine ──────────────────────────────────────────────────

function updateFaviconInDOM(nodeId, filePath) {
  const src = convertFileSrc(filePath);

  // Grid row
  const card = gridEl.querySelector(`.card[data-id="${nodeId}"]`);
  if (card) {
    const dot = card.querySelector('.row-dot');
    if (dot) setFaviconOnEl(dot, src);
  }

  // Tree leaf
  const treeItem = treeEl.querySelector(`.tree-item[data-id="${nodeId}"]`);
  if (treeItem) {
    const icon = treeItem.querySelector('.tree-link-icon');
    if (icon) setFaviconOnEl(icon, src);
  }

  // Detail view (if this node is active)
  if (activeBookmarkNode?.id === nodeId) {
    const detailFav = document.getElementById('detail-favicon');
    if (detailFav) {
      detailFav.src = src;
      detailFav.classList.remove('hidden');
      detailFav.onerror = () => detailFav.classList.add('hidden');
    }
  }
}

function faviconFilePath(filename) {
  // Normalize to forward slashes so convertFileSrc works on all platforms
  return dataDir.replace(/\\/g, '/') + '/favicons/' + filename;
}
function thumbFilePath(filename) {
  return dataDir.replace(/\\/g, '/') + '/' + filename;
}

function applyFaviconToDOM(item, filename) {
  const filePath = faviconFilePath(filename);

  const primary = allNodes.find(n => n.id === item.id);
  if (primary) primary.favicon = filename;

  for (const sid of item.sameIds) {
    const sn = allNodes.find(n => n.id === sid);
    if (sn) {
      sn.favicon = filename;
      // Persist to DB (no HTTP — primary already fetched the file)
      invoke('update_node_favicon', { id: sid, filename }).catch(() => {});
    }
    updateFaviconInDOM(sid, filePath);
  }

  updateFaviconInDOM(item.id, filePath);
}

function _runFaviconWorker() {
  if (_faviconCancelled || _faviconQueue.length === 0 || _faviconActive >= MAX_FAVICON_CONCURRENCY) return;
  _faviconActive++;
  const item = _faviconQueue.shift();

  const domainEl = document.getElementById('fv-domain');
  if (domainEl) domainEl.textContent = item.domain;

  invoke('fetch_favicon', { id: item.id, url: item.url })
    .then(filename => {
      // «Не нашли» приходит не ошибкой, а null (все стратегии мимо, общий
      // лимит 12 с, нет домена) — это тоже неудача, иначе сводка врёт.
      if (filename) applyFaviconToDOM(item, filename);
      else _faviconFailed++;
    })
    .catch(() => { _faviconFailed++; })
    .finally(() => {
      _faviconDone++;
      _faviconActive--;
      _updateFaviconPanelProgress();
      if (_faviconQueue.length === 0 && _faviconActive === 0) {
        _finishFaviconBatch();
      } else {
        _runFaviconWorker();
      }
    });
}

function startFaviconWorkers() {
  for (let i = 0; i < MAX_FAVICON_CONCURRENCY; i++) _runFaviconWorker();
}

function collectBookmarksRecursive(folderId) {
  const kids   = childrenByParent();
  const result = [];
  const queue  = [folderId];
  for (let i = 0; i < queue.length; i++) {
    for (const n of kids.get(queue[i]) || []) {
      if (n.kind === 'bookmark' && n.url) result.push(n);
      else if (n.kind === 'folder') queue.push(n.id);
    }
  }
  return result;
}

function buildFaviconQueue(bookmarks) {
  const domainMap = new Map(); // domain -> index in queue
  const queue = [];
  for (const node of bookmarks) {
    const domain = extractDomain(node.url);
    if (!domain) continue;
    if (domainMap.has(domain)) {
      queue[domainMap.get(domain)].sameIds.push(node.id);
    } else {
      domainMap.set(domain, queue.length);
      queue.push({ id: node.id, url: node.url, domain, sameIds: [] });
    }
  }
  return queue;
}

async function loadSingleFavicon(node) {
  if (!node.url) return;
  try {
    const filename = await invoke('fetch_favicon', { id: node.id, url: node.url });
    if (filename) {
      const n = allNodes.find(n => n.id === node.id);
      if (n) n.favicon = filename;
      updateFaviconInDOM(node.id, faviconFilePath(filename));
      // Also reload right panel if this bookmark's folder is currently displayed
      if (activeFolderId === node.parent) await loadFolderContents(activeFolderId);
    }
  } catch(e) {
    console.error('loadSingleFavicon:', e);
  }
}

function startFaviconBatch(folderNode, recursive = true) {
  _faviconCancelled = false;
  _faviconQueue     = [];
  _faviconActive    = 0;

  const bookmarks = recursive
    ? collectBookmarksRecursive(folderNode.id)
    : allNodes.filter(n => n.parent === folderNode.id && n.kind === 'bookmark' && n.url);

  if (bookmarks.length === 0) return;

  _faviconQueue = buildFaviconQueue(bookmarks);
  if (_faviconQueue.length === 0) return;

  showFaviconPanel(_faviconQueue.length);
  startFaviconWorkers();
}

function _runThumbWorker() {
  if (_thumbCancelled || _thumbQueue.length === 0 || _thumbActive >= MAX_THUMB_CONCURRENCY) return;
  _thumbActive++;
  const item = _thumbQueue.shift();

  document.getElementById('tp-label').textContent = item.title || item.url;

  invoke('refresh_thumb', {
    id:      item.id,
    url:     item.url,
    width:   appSettings.thumbWidth   || 1280,
    height:  appSettings.thumbHeight  || 800,
    timeout: appSettings.thumbTimeout || 12,
  })
    .then(shot => {
      if (!shot?.filename) return;
      _applyThumbToCard(item.id, item.title, shot.filename);
      // В пакете строка состояния занята прогрессом — браузер и причину
      // запасного копим для итога, а не показываем на каждую ссылку.
      _thumbBrowsers.set(shot.browser, (_thumbBrowsers.get(shot.browser) || 0) + 1);
      if (shot.fallback) _thumbFallback = shot.fallback;
    })
    .catch(err => {
      // Ссылку уже снимает кто-то другой — её рисунок будет, это не неудача.
      if (err === SHOT_BUSY) { _thumbSkipped++; return; }
      // В строку состояния не пишем: её тут же, в finally, занимает ход
      // пакета, и ошибку было не увидеть вовсе. Неудача — в итоге пакета,
      // причина — в журнале (её пишет do_screenshot).
      _thumbFailed++;
    })
    .finally(() => {
      _thumbDone++;
      _thumbActive--;
      _updateThumbPanelProgress();
      if (_thumbQueue.length === 0 && _thumbActive === 0) {
        _finishThumbBatch();
      } else {
        _runThumbWorker();
      }
    });
}

function startThumbBatch(folderNode) {
  _thumbCancelled = false;
  _thumbQueue     = [];
  _thumbActive    = 0;

  const bookmarks = allNodes.filter(
    n => n.parent === folderNode.id && n.kind === 'bookmark' && n.url
  );
  if (bookmarks.length === 0) return;

  _thumbQueue = bookmarks.map(n => ({ id: n.id, url: n.url, title: n.title }));
  showThumbPanel(_thumbQueue.length);
  for (let i = 0; i < MAX_THUMB_CONCURRENCY; i++) _runThumbWorker();
}

// ─────────────────────────────────────────────────────────────────────────────

function makeNoImg(title) {
  const el = document.createElement("div");
  el.className = "no-img";
  // Show first 2 chars of domain as placeholder
  try {
    el.textContent = new URL(title.startsWith("http") ? title : "http://" + title)
      .hostname.replace(/^www\./, "").slice(0, 2).toUpperCase();
  } catch {
    el.textContent = (title || "?").slice(0, 2).toUpperCase();
  }
  return el;
}

// ── Grid interaction (navigation-first desktop UX) ────────────────────────
function nodeFromCard(card) {
  const found = allNodes.find(n => String(n.id) === String(card.dataset.id));
  return found
    ? { ...found, thumb: found.thumb || card.dataset.thumb || null }
    : { url: card.dataset.url, id: card.dataset.id, title: "",
        thumb: card.dataset.thumb || null };
}

// Grid single-click: sync tree highlight + show info bar, keep grid visible
function navigateToCard(node) {
  if (node.parent != null) {
    expandTreePath(node.parent);
    const parentItem = treeEl.querySelector(`.tree-item[data-id="${node.parent}"]`);
    if (parentItem) openTreeFolder(parentItem);
  }
  _activateTreeItem(node);
  showInfoBar(node);
  requestAnimationFrame(() => {
    treeEl.querySelector(`.tree-item[data-id="${node.id}"]`)
      ?.scrollIntoView({ block: "center" });
  });
}

// Close all folders, open only the path to the node's parent, highlight node
function focusTreeLink(node) {
  // Close all open folders
  treeEl.querySelectorAll('.tree-children.open').forEach(el => {
    el.classList.remove('open');
    el.previousElementSibling?.classList.remove('open');
  });
  // Build ancestor path from root to parent
  const ancestors = [];
  let cur = node.parent;
  while (cur != null) {
    ancestors.unshift(cur);
    cur = allFolders.find(f => f.id === cur)?.parent ?? null;
  }
  // Open each ancestor folder (top-down: opening one builds the next)
  for (const id of ancestors) {
    const item = treeEl.querySelector(`.tree-item[data-id="${id}"]`);
    if (item) openTreeFolder(item);
  }
  // Highlight the link and scroll to it
  _activateTreeItem(node);
}

// ── Grid interaction ──────────────────────────────────────────────────────
function gridSelectRow(card) {
  gridEl.querySelectorAll(".card.selected").forEach(c => c.classList.remove("selected"));
  card.classList.add("selected");
}

gridEl.addEventListener("click", (e) => {
  if (e.detail >= 2) return;
  const card = e.target.closest(".card");
  if (!card) return;
  gridSelectRow(card);

  if (card.dataset.kind === "folder") {
    const node = allNodes.find(n => n.id === parseInt(card.dataset.id));
    if (node) selectFolder(node.id);
  } else {
    const node = nodeFromCard(card);
    focusTreeLink(node);
    openDetailView(node);
  }
});

gridEl.addEventListener("dblclick", (e) => {
  const card = e.target.closest(".card");
  if (!card) return;
  if (card.dataset.kind === "folder") {
    const node = allNodes.find(n => n.id === parseInt(card.dataset.id));
    if (node) selectFolder(node.id);
  } else {
    const node = nodeFromCard(card);
    if (node.url) openWithBrowser(node.url, resolveOpenerForNode(node));
  }
});

gridEl.addEventListener("contextmenu", (e) => {
  const card = e.target.closest(".card");
  if (!card) return;
  gridSelectRow(card);
  if (card.dataset.kind === "folder") {
    const node = allNodes.find(n => n.id === parseInt(card.dataset.id));
    if (node) showFolderContextMenu(e, node);
    return;
  }
  if (!card.dataset.url) return;
  const found = allNodes.find(n => String(n.id) === String(card.dataset.id));
  const node  = found
    ? { ...found, thumb: found.thumb || card.dataset.thumb || null }
    : { url: card.dataset.url, id: card.dataset.id, title: "",
        thumb: card.dataset.thumb || null };
  showContextMenu(e, node);
});

// ── Browser extension events ──────────────────────────────────────────────
// Быстрое добавление из расширения: Rust уже вставил ссылку и прислал её id.
// Папка может оказаться новой — «Новые ссылки» Rust создаёт в корне сам.
// Возвращает false, если точечно не вышло: тогда полная перезагрузка.
async function _addBookmarkFromEvent(id) {
  if (id == null) return false;
  const [row] = await invoke('get_nodes', { ids: [id] });
  if (!row || row.parent == null) return false;
  const [folderRow] = await invoke('get_nodes', { ids: [row.parent] });
  if (!folderRow) return false;
  const newFolder = !allNodes.some(n => n.id === folderRow.id);
  if (newFolder && folderRow.parent != null && !allNodes.some(n => n.id === folderRow.parent)) return false;
  const [folder, node] = _applyNodeRows([folderRow, row]);
  if (newFolder) _attachTreeChild(folder.parent, folder);
  _attachTreeChild(folder.id, node);
  _updateFolderBadge(folder.id);
  return true;
}

window.__TAURI__.event.listen('bookmark-added', async (e) => {
    const t0 = performance.now();
    const ok = await _addBookmarkFromEvent(e.payload?.id)
      .catch(err => { logUi(`ссылка из расширения: точечное обновление не удалось — ${err}`); return false; });
    if (!ok) { await refreshTree(); return; }
    const t1 = performance.now();
    const folderId = allNodes.find(n => n.id === e.payload.id)?.parent;
    if (activeFolderId != null && activeFolderId === folderId) await loadFolderContents(activeFolderId);
    const t2 = performance.now();
    nextPaint().then(() => logTiming('ссылка из расширения', t0, t0, t1, t2));
});

window.__TAURI__.event.listen('extension-add-request', (e) => {
    const { url, title, folder_id } = e.payload;
    openNewItemDlg('link', { url, title, prefillFolderId: folder_id ?? null });
});

// Трей, F8 и доп. хоткей: «Добавить из буфера». Буфер читает Rust (clipboard_text):
// navigator.clipboard.readText() в WebView2 показывает запрос разрешения и забирает
// фокус. Фокус окна Rust-чтению не нужен — прежняя задержка 150 мс снята.
// Буфер занят другой программой — окно всё равно открывается, с пустым адресом.
window.__TAURI__.event.listen('tray-add-from-clipboard', async () => {
    let text = '';
    try {
        text = (await invoke('clipboard_text') ?? '').trim();
    } catch (err) {
        logUi(`Добавить из буфера: ${err}`);
        setStatus(t('status.clipboard_busy'));
    }
    openNewItemDlg('link', { url: text });
});

window.__TAURI__.event.listen('thumb-updated', (e) => {
    const { id, path } = e.payload;
    const node = allNodes.find(n => n.id === id);
    if (node) _applyThumbToCard(id, node.title || '', path);
});

// ── Start ─────────────────────────────────────────────────────────────────
buildMenubar();
_initDragDrop();

// ── Системно: все модальные окна тащатся за заголовок и открываются по центру ──
(function initDialogsUX() {
  document.querySelectorAll('.dlg-overlay').forEach(ov => {
    const box = ov.querySelector('.win-dlg');
    if (!box) return;
    // B1: drag за заголовок (флаг dragInit у уже-draggable окон → пропуск)
    const handle = ov.querySelector('.dlg-title');
    if (handle && !box.dataset.dragInit) makeDlgDraggable(box, handle);
    // B2: при скрытии окна сбросить инлайн-позицию → следующий показ снова по центру (flex)
    new MutationObserver(() => {
      if (ov.classList.contains('hidden')) {
        box.style.position = box.style.left = box.style.top =
          box.style.right = box.style.bottom = box.style.margin = '';
      }
    }).observe(ov, { attributes: true, attributeFilter: ['class'] });
  });
})();

init();
