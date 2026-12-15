// Main application controller for DiffPDF Web.
// pdf.js 4.10.38 is served from this site (vendor/pdfjs, from the npm package): its worker reads every PDF,
// and a cross-origin worker can't be pinned with SRI.
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import {
  diffTokens,
  compareBlocks,
  diffRows,
  pixelDiffBuffers,
  tokensToText,
  colName,
  findBestPageOffset,
  alignPages,
  alignSheetColumns,
  classifyCombinedPage,
  formatCombinedSummary,
  matchSheets,
} from './diff-core.js';
import {
  SCALE,
  fileKind,
  mimeOf,
  openPdfDocument,
  extractPdfTokens,
  extractPdfBlocks,
  extractPdfPageBigrams,
  parseDocx,
  parseExcel,
  parsePlainText,
  parseTextFile,
} from './parsers.js';
import {
  noteKind,
  exportCsv,
  exportXlsx,
  exportHtml,
  exportPdf,
} from './exporters.js';
import { createViewer } from './viewer.js';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
const MAX_NOTES = 100;
const MM = (72 / 25.4) * SCALE;

// ---- Web Worker client with graceful main-thread fallback & instant abort ----
class DiffWorkerClient {
  constructor() {
    this.worker = null;
    this.seq = 0;
    this.pending = new Map();
    this.useWorker = typeof Worker !== 'undefined';
  }

  ensure() {
    if (!this.useWorker) return null;
    if (this.worker) return this.worker;
    try {
      const w = new Worker(new URL('./diff-worker.js', import.meta.url), { type: 'module' });
      w.onmessage = (e) => {
        const { id, ok, result, error } = e.data;
        const job = this.pending.get(id);
        if (!job) return;
        this.pending.delete(id);
        if (ok) job.resolve(result);
        else job.reject(new Error(error));
      };
      w.onerror = () => {
        // Fallback to main thread if module worker is blocked
        this.useWorker = false;
        this.reset(new Error('worker_fallback'));
      };
      this.worker = w;
      return w;
    } catch {
      this.useWorker = false;
      return null;
    }
  }

  reset(reason = new Error('已取消比對')) {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const [, job] of this.pending) job.reject(reason);
    this.pending.clear();
  }

  async run(type, payload, transfer = []) {
    const w = this.ensure();
    if (w) {
      try {
        return await new Promise((resolve, reject) => {
          const id = ++this.seq;
          this.pending.set(id, { resolve, reject });
          w.postMessage({ id, type, payload }, transfer);
        });
      } catch (err) {
        if (err.message !== 'worker_fallback') throw err;
      }
    }
    // Main-thread fallback
    if (type === 'diffTokens') {
      const [da, db, hunks] = diffTokens(payload.t1, payload.t2);
      return { da, db, hunks };
    }
    if (type === 'compareBlocks') {
      return compareBlocks(payload.b1, payload.b2, payload.mode, payload.opts);
    }
    if (type === 'diffRows') {
      return diffRows(payload.rows1, payload.rows2, payload.mode, payload.opts);
    }
    if (type === 'pixelDiff') {
      const p1 = new Uint8ClampedArray(payload.buf1);
      const p2 = new Uint8ClampedArray(payload.buf2);
      const { count, comparedPixels } = pixelDiffBuffers(
        p1, p2, payload.W, payload.H, payload.margins, payload.tolerance
      );
      return { count, comparedPixels, buf1: p1.buffer, buf2: p2.buffer };
    }
    throw new Error(`Unknown task: ${type}`);
  }
}

const workerClient = new DiffWorkerClient();

// ---- Application state ----
let results = [];
let names = [];
let currentFormat = 'pdf';
let exportEntries = [];
let inputMode = 'files'; // 'files' | 'paste'
let isRunning = false;
let aborted = false;
let filterKind = 'all';
let filterQuery = '';
const slotMeta = [null, null, null];
const stalePdfs = [];

const viewer = createViewer({
  getResults: () => results,
  getNames: () => names,
});

// ---- Password prompt dialog for encrypted PDFs ----
// Two encrypted files opening together would both grab the one dialog, so prompts wait their turn.
let pwQueue = Promise.resolve();
function askPdfPassword(reason, fileName) {
  const ask = pwQueue.then(() => promptPdfPassword(reason, fileName));
  pwQueue = ask.catch(() => {});
  return ask;
}

function promptPdfPassword(reason, fileName) {
  return new Promise((resolve) => {
    const dlg = $('pwDialog');
    const input = $('pwInput');
    const msg = $('pwMsg');
    msg.textContent = reason === 2
      ? `「${fileName}」密碼不正確，請重新輸入：`
      : `「${fileName}」已加密，請輸入開啟密碼：`;
    input.value = '';
    // Settle only on the dialog's own 'close' event: close() fires it later, and resolving sooner
    // would let the next queued prompt catch this dialog's close as its own cancel.
    let val = null;
    dlg.addEventListener('close', () => resolve(val), { once: true });
    $('pwForm').onsubmit = (e) => {
      e.preventDefault();
      val = input.value;
      dlg.close();
    };
    $('pwCancel').onclick = () => dlg.close();
    dlg.showModal();
    input.focus();
  });
}

function pdfOf(k) {
  const meta = slotMeta[k];
  if (!meta) return Promise.reject(new Error('尚未選擇檔案'));
  if (!meta.pdf) {
    meta.pdf = openPdfDocument(pdfjs, meta.file, askPdfPassword).catch((err) => {
      // Do not cache rejected promise permanently so user can retry password
      meta.pdf = null;
      throw err;
    });
  }
  return meta.pdf;
}

// ---- Reading options from UI ----
const getMargins = () => ['mt', 'mb', 'ml', 'mr'].map(id => Math.max(0, +$(id).value || 0) * MM);

function getOptions() {
  return {
    ignoreWhitespace: $('optIgnoreWs').checked,
    ignoreCase: $('optIgnoreCase').checked,
    ignorePunct: $('optIgnorePunct').checked,
    compareFormulas: $('optFormulas').checked,
    ignoreNumFormat: $('optNumFmt').checked,
    pixelTolerance: Math.max(0, Math.min(30, +$('optTolerance').value || 0)),
    smartPageAlign: $('optSmartAlign').checked,
  };
}

$('optTolerance').oninput = () => {
  $('tolVal').textContent = $('optTolerance').value;
};

// ---- Rendering helpers for PDF ----
async function renderPageCanvas(doc, n) {
  const canvas = document.createElement('canvas');
  if (!doc || !n || n > doc.numPages) {
    canvas.width = canvas.height = 1;
    return { canvas, page: null, vp: null };
  }
  const page = await doc.getPage(n);
  const vp = page.getViewport({ scale: SCALE });
  canvas.width = vp.width;
  canvas.height = vp.height;
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
  return { canvas, page, vp };
}

function shadeMargins(canvas, [t, b, l, r]) {
  if (!(t || b || l || r) || canvas.width < 2) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  const top = Math.min(H, Math.max(0, t));
  const bot = Math.min(H - top, Math.max(0, b));
  const left = Math.min(W, Math.max(0, l));
  const right = Math.min(W - left, Math.max(0, r));
  const midH = Math.max(0, H - top - bot);
  ctx.fillStyle = 'rgba(90,101,115,0.25)';
  if (top > 0) ctx.fillRect(0, 0, W, top);
  if (bot > 0) ctx.fillRect(0, H - bot, W, bot);
  if (left > 0 && midH > 0) ctx.fillRect(0, top, left, midH);
  if (right > 0 && midH > 0) ctx.fillRect(W - right, top, right, midH);
}

function markBoxes(canvas, boxes) {
  if (!boxes.length) return;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'rgba(245,213,71,0.5)';
  ctx.strokeStyle = 'rgba(180,35,24,0.9)';
  ctx.lineWidth = 2;
  for (const b of boxes) {
    ctx.fillRect(b.x - 3, b.y - 2, b.w + 6, b.h + 4);
    ctx.strokeRect(b.x - 3, b.y - 2, b.w + 6, b.h + 4);
  }
}

// ---- Dynamic sticky summary offset ----
const summaryEl = $('summary');
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => {
    const h = summaryEl.hidden ? 64 : summaryEl.getBoundingClientRect().height;
    document.documentElement.style.setProperty('--summary-h', `${Math.ceil(h)}px`);
  }).observe(summaryEl);
}

// ---- Slot & control state synchronization ----
const revised = () => +document.querySelector('input[name=rev]:checked').value;
const roleLabel = k => (k === revised() ? '修正版' : '原版');
function syncRoles() {
  for (const k of [1, 2]) {
    $('slot' + k).querySelector('.role').textContent = roleLabel(k);
  }
}
document.querySelectorAll('input[name=rev]').forEach(r => { r.onchange = syncRoles; });

function syncControls() {
  const isPaste = inputMode === 'paste';
  const k1 = isPaste ? 'text' : slotMeta[1]?.kind;
  const k2 = isPaste ? 'text' : slotMeta[2]?.kind;
  const bothPdf = !isPaste && k1 === 'pdf' && k2 === 'pdf';
  const hasPdf = !isPaste && (k1 === 'pdf' || k2 === 'pdf');
  const hasExcel = !isPaste && (k1 === 'excel' || k2 === 'excel');

  $('advPdf').hidden = !hasPdf;
  $('advExcel').hidden = !hasExcel;
  $('advText').hidden = false;

  const pdfOnly = isPaste || !bothPdf && (Boolean(k1) || Boolean(k2)) && !(k1 === 'pdf' && !k2) && !(!k1 && k2 === 'pdf');
  for (const r of document.querySelectorAll('input[name=mode][value=appearance], input[name=mode][value=combined]')) {
    r.disabled = pdfOnly;
    if (r.disabled && r.checked) document.querySelector('input[name=mode][value=chars]').checked = true;
  }

  $('tolRow').hidden = !['appearance', 'combined'].includes(document.querySelector('input[name=mode]:checked').value) || !bothPdf;

  if (isPaste) {
    $('status').textContent = '貼上兩段文字後按「開始比對」。';
    return;
  }
  if (!k1 || !k2) return;
  if (k1 === 'docx' && k2 === 'docx') $('status').textContent = '兩份 Word 文件已就緒，請按「開始比對」。';
  else if (k1 === 'excel' && k2 === 'excel') $('status').textContent = '兩份 Excel 活頁簿已就緒，請按「開始比對」。';
  else if (k1 === 'text' && k2 === 'text') $('status').textContent = '兩份純文字檔案已就緒，請按「開始比對」。';
  else if ((k1 === 'excel') !== (k2 === 'excel')) $('status').textContent = 'Excel 只能與 Excel 比對；PDF、Word 與純文字可互相或各自比對。';
  else if (k1 !== k2) $('status').textContent = '偵測到跨格式檔案，將依閱讀順序比對文字內容。';
}

document.querySelectorAll('input[name=mode]').forEach(r => {
  r.onchange = syncControls;
});

function clearSlot(k) {
  if (isRunning) return;
  const slot = $('slot' + k);
  const input = $('f' + k);
  input.value = '';
  if (slotMeta[k]?.pdf) stalePdfs.push(slotMeta[k].pdf);
  slotMeta[k] = null;
  slot.classList.remove('filled');
  slot.querySelector('.name').textContent = '點這裡選擇檔案，或把 PDF / Word / Excel / 文字檔拖進來';
  slot.querySelector('.range').hidden = false;
  slot.querySelector('.pages').textContent = '';
  slot.querySelector('.meta').hidden = true;
  slot.querySelector('.meta').textContent = '';
  $('p' + k).value = 1;
  $('p' + k).removeAttribute('max');
  $('clear' + k).hidden = true;
  syncControls();
}

$('clear1').onclick = (e) => { e.preventDefault(); e.stopPropagation(); clearSlot(1); };
$('clear2').onclick = (e) => { e.preventDefault(); e.stopPropagation(); clearSlot(2); };

$('swap').onclick = () => {
  if (isRunning) return;
  if (inputMode === 'paste') {
    const tmp = $('paste1').value;
    $('paste1').value = $('paste2').value;
    $('paste2').value = tmp;
    updatePasteCounts();
    return;
  }
  const f1 = $('f1').files[0];
  const f2 = $('f2').files[0];
  const p1Val = $('p1').value;
  const p2Val = $('p2').value;
  if (!f1 && !f2) {
    // Flip which slot is marked as revised
    const target = revised() === 2 ? '1' : '2';
    document.querySelector(`input[name=rev][value="${target}"]`).checked = true;
    syncRoles();
    return;
  }
  if (f2) setFile(1, f2); else clearSlot(1);
  if (f1) setFile(2, f1); else clearSlot(2);
  $('p1').value = p2Val;
  $('p2').value = p1Val;
};

async function showSlot(k) {
  const input = $('f' + k);
  const slot = $('slot' + k);
  const f = input.files[0];
  if (!f) return;
  slot.classList.add('filled');
  slot.querySelector('.name').textContent = f.name;
  $('clear' + k).hidden = false;
  const rangeDiv = slot.querySelector('.range');
  const metaDiv = slot.querySelector('.meta');
  const pages = slot.querySelector('.pages');
  const kind = fileKind(f);
  if (slotMeta[k]?.pdf) stalePdfs.push(slotMeta[k].pdf);
  slotMeta[k] = { kind, file: f };

  if (kind === 'pdf') {
    rangeDiv.hidden = false;
    metaDiv.hidden = true;
    let text;
    try {
      const d = await pdfOf(k);
      text = `，共 ${d.numPages} 頁`;
      $('p' + k).max = d.numPages;
    } catch (err) {
      text = err?.name === 'PasswordException' ? '，已取消密碼輸入' : '，這個檔案無法以 PDF 開啟';
    }
    if (input.files[0] !== f) return;
    pages.textContent = text;
    syncControls();
    if (slotMeta[1]?.kind === 'pdf' && slotMeta[2]?.kind === 'pdf') autoAlign();
  } else if (kind === 'docx') {
    rangeDiv.hidden = true;
    metaDiv.hidden = false;
    metaDiv.textContent = '讀取 Word 文件中…';
    try {
      const blocks = await parseDocx(f);
      if (input.files[0] !== f) return;
      const pCount = blocks.filter(b => b.type === 'text').length;
      const tCount = blocks.filter(b => b.type === 'table').length;
      slotMeta[k].parsed = blocks;
      metaDiv.textContent = `Word 文件，共 ${pCount} 個段落` + (tCount ? `、${tCount} 個表格` : '');
    } catch (e) {
      if (input.files[0] !== f) return;
      metaDiv.textContent = '無法讀取這個 Word 檔案：' + e.message;
    }
    syncControls();
  } else if (kind === 'excel') {
    rangeDiv.hidden = true;
    metaDiv.hidden = false;
    metaDiv.textContent = '讀取 Excel 活頁簿中…';
    try {
      const wb = await parseExcel(f);
      if (input.files[0] !== f) return;
      slotMeta[k].parsed = wb;
      const list = wb.sheets.map(s => s.name).join('、');
      metaDiv.textContent = `Excel 活頁簿，共 ${wb.sheets.length} 個工作表（${list}）`;
    } catch (e) {
      if (input.files[0] !== f) return;
      metaDiv.textContent = '無法讀取這個 Excel 檔案：' + e.message;
    }
    syncControls();
  } else if (kind === 'text') {
    rangeDiv.hidden = true;
    metaDiv.hidden = false;
    metaDiv.textContent = '讀取文字檔中…';
    try {
      const blocks = await parseTextFile(f);
      if (input.files[0] !== f) return;
      slotMeta[k].parsed = blocks;
      metaDiv.textContent = `純文字檔，共 ${blocks.length} 段`;
    } catch (e) {
      if (input.files[0] !== f) return;
      metaDiv.textContent = '無法讀取這個文字檔：' + e.message;
    }
    syncControls();
  } else {
    rangeDiv.hidden = true;
    metaDiv.hidden = false;
    metaDiv.textContent = kind === 'doc-legacy'
      ? '不支援舊版 .doc 格式，請先另存為 .docx'
      : '不支援的檔案格式';
    syncControls();
  }
}

async function autoAlign() {
  const f1 = $('f1').files[0];
  const f2 = $('f2').files[0];
  if (!f1 || !f2 || slotMeta[1]?.kind !== 'pdf' || slotMeta[2]?.kind !== 'pdf') return;
  // Only documents already open (or opening): calling pdfOf() here would re-ask a password the user just cancelled.
  if (!slotMeta[1].pdf || !slotMeta[2].pdf) return;
  $('status').textContent = '正在自動對齊頁碼…';
  try {
    const [d1, d2] = await Promise.all([slotMeta[1].pdf, slotMeta[2].pdf]);
    const [A, B] = await Promise.all([extractPdfPageBigrams(d1), extractPdfPageBigrams(d2)]);
    if ($('f1').files[0] !== f1 || $('f2').files[0] !== f2) return;
    const best = findBestPageOffset(A, B);
    if (!best.hits) {
      $('status').textContent = '找不到內容相近的頁面，請自行設定起始頁。';
      return;
    }
    $('p1').value = best.d >= 0 ? best.d + 1 : 1;
    $('p2').value = best.d < 0 ? 1 - best.d : 1;
    $('status').textContent = best.d
      ? `已自動對齊：${roleLabel(1)}第 ${$('p1').value} 頁對應${roleLabel(2)}第 ${$('p2').value} 頁，可自行修改。`
      : '兩份檔案的頁碼已對齊。';
  } catch {
    $('status').textContent = '';
  }
}

function setFile(k, file) {
  const dt = new DataTransfer();
  dt.items.add(file);
  $('f' + k).files = dt.files;
  showSlot(k);
}

function dropFiles(files, target) {
  if (isRunning) return;
  if (inputMode !== 'files') switchInputMode('files');
  const list = [...files];
  const supported = ['pdf', 'docx', 'excel', 'text'];
  if (list.some(f => fileKind(f) === 'doc-legacy') && !list.some(f => supported.includes(fileKind(f)))) {
    $('status').textContent = '不支援舊版 .doc 格式，請先用 Word 另存為 .docx。';
    return;
  }
  const valid = list.filter(f => supported.includes(fileKind(f)));
  if (!valid.length) {
    $('status').textContent = '請放入 PDF、Word（.docx）、Excel（.xlsx / .xls / .csv）或文字檔（.txt / .md）。';
    return;
  }
  if (valid.length > 1) {
    setFile(1, valid[0]);
    setFile(2, valid[1]);
    return;
  }
  setFile(target ?? ($('f1').files[0] && !$('f2').files[0] ? 2 : 1), valid[0]);
}

for (const k of [1, 2]) {
  const slot = $('slot' + k);
  $('f' + k).onchange = () => showSlot(k);
  slot.ondragover = (e) => { e.preventDefault(); if (!isRunning) slot.classList.add('over'); };
  slot.ondragleave = (e) => {
    if (!slot.contains(e.relatedTarget)) slot.classList.remove('over');
  };
  slot.ondrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    slot.classList.remove('over');
    dropFiles(e.dataTransfer.files, k);
  };
}

document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => { e.preventDefault(); dropFiles(e.dataTransfer.files); });

// ---- Input Mode Tabs (Files vs Paste Text) ----
function switchInputMode(mode) {
  if (isRunning) return;
  inputMode = mode;
  $('tabFiles').setAttribute('aria-selected', String(mode === 'files'));
  $('tabPaste').setAttribute('aria-selected', String(mode === 'paste'));
  $('filesPanel').hidden = mode !== 'files';
  $('pastePanel').hidden = mode !== 'paste';
  syncControls();
}

$('tabFiles').onclick = () => switchInputMode('files');
$('tabPaste').onclick = () => switchInputMode('paste');

function updatePasteCounts() {
  for (const k of [1, 2]) {
    const v = $('paste' + k).value;
    const lines = v ? v.replace(/\r\n?/g, '\n').split('\n').length : 0;
    $('pcount' + k).textContent = `${v.length} 字 / ${lines} 行`;
  }
}
$('paste1').oninput = updatePasteCounts;
$('paste2').oninput = updatePasteCounts;
$('pasteClear').onclick = () => {
  $('paste1').value = '';
  $('paste2').value = '';
  updatePasteCounts();
};

// ---- Sample loaders (with res.ok check) ----
for (const btn of document.querySelectorAll('.sample')) {
  btn.onclick = async () => {
    if (isRunning) return;
    if (inputMode !== 'files') switchInputMode('files');
    try {
      const get = async (n) => {
        const res = await fetch('samples/' + n);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return new File([await res.blob()], n, { type: mimeOf(n) });
      };
      const [a, b] = await Promise.all(btn.dataset.files.split(' ').map(get));
      document.querySelector('input[name=rev][value="2"]').checked = true;
      syncRoles();
      $('p1').value = $('p2').value = 1;
      setFile(1, a);
      setFile(2, b);
    } catch {
      $('status').textContent = '無法載入範例檔案。';
    }
  };
}

// ---- Filter & Search across rendered results ----
const CAT_LABELS = { text: '文字有改', layout: '只有版面改', scan: '無文字頁版面不同' };

// cats (綜合 mode only): pages per category, shown as extra chips that filter whole pages.
function updateFilterStats(counts, cats = null) {
  const bar = $('filterBar');
  const defs = [
    ['all', `全部 ${counts.total}`],
    ['修改', `修改 ${counts.mod}`],
    ['新增', `新增 ${counts.ins}`],
    ['刪除', `刪除 ${counts.del}`],
    ...Object.entries(cats ?? {}).filter(([k, n]) => n || k !== 'scan').map(([k, n]) => ['cat:' + k, `${CAT_LABELS[k]} ${n} 頁`]),
  ];
  bar.replaceChildren(...defs.map(([val, label]) =>
    el('button', {
      className: 'fchip' + (filterKind === val ? ' active' : ''),
      textContent: label,
      ariaPressed: String(filterKind === val),
      onclick: () => {
        filterKind = val;
        updateFilterStats(counts, cats);
        applyResultFilter();
      },
    })
  ));
}

function applyResultFilter() {
  const q = filterQuery.trim().toLowerCase();
  const catFilter = filterKind.startsWith('cat:') ? filterKind.slice(4) : null;
  const noteFilter = catFilter ? 'all' : filterKind;
  const sections = $('out').querySelectorAll('section.pair');
  for (const sec of sections) {
    let anyNoteVisible = false;
    const noteItems = sec.querySelectorAll('.notes li[data-kind]');
    for (const li of noteItems) {
      const okK = noteFilter === 'all' || li.dataset.kind === noteFilter;
      const okQ = !q || li.textContent.toLowerCase().includes(q);
      li.hidden = !(okK && okQ);
      if (!li.hidden) anyNoteVisible = true;
    }

    // Filter Doc rows
    for (const row of sec.querySelectorAll('.doc-row[data-kind]')) {
      const k = row.dataset.kind;
      if (k === 'eq') {
        row.hidden = Boolean(q) || noteFilter !== 'all';
      } else {
        const okK = noteFilter === 'all' || k === noteFilter;
        const okQ = !q || row.textContent.toLowerCase().includes(q);
        row.hidden = !(okK && okQ);
      }
    }

    // Filter Excel rows (keep header row 0 visible if no query)
    for (const tr of sec.querySelectorAll('.sheet-diff tbody tr[data-kind]')) {
      const k = tr.dataset.kind;
      if (k === 'eq') {
        tr.hidden = Boolean(q) && !tr.textContent.toLowerCase().includes(q);
      } else {
        const okK = noteFilter === 'all' || k === noteFilter;
        const okQ = !q || tr.textContent.toLowerCase().includes(q);
        tr.hidden = !(okK && okQ);
      }
    }

    // In PDF mode, hide pages that have zero matching notes when filter/search is active
    if (currentFormat === 'pdf' && (noteFilter !== 'all' || q)) {
      sec.hidden = !anyNoteVisible;
    } else {
      sec.hidden = false;
    }
    if (catFilter && sec.dataset.cat !== catFilter) sec.hidden = true;
  }
}

$('searchInput').oninput = () => {
  filterQuery = $('searchInput').value;
  applyResultFilter();
};

// ---- Rendering Inline Segments, Doc Diff, and Excel Diff ----
function segsToNodes(segs) {
  return segs.map(seg => {
    if (seg.type === 'del') return el('del', { textContent: seg.text });
    if (seg.type === 'ins') return el('ins', { textContent: seg.text });
    return document.createTextNode(seg.text);
  });
}

function renderDocTable(rows) {
  const tbl = el('table', { className: 'doc-mini' });
  for (const r of rows) {
    const tr = el('tr');
    for (const c of r) tr.append(el('td', { textContent: typeof c === 'string' ? c : (c?.text ?? '') }));
    tbl.append(tr);
  }
  return el('div', { className: 'doc-table-wrap' }, tbl);
}

function renderCellContent(cell, side = 'both') {
  if (!cell) return el('td');
  if (cell.kind === 'mod') {
    if (side === 'left') {
      return el('td', { className: 'cell-mod' },
        ...(cell.inline ? segsToNodes(cell.inline.leftSegs) : [el('del', { textContent: cell.d })])
      );
    }
    if (side === 'right') {
      return el('td', { className: 'cell-mod' },
        ...(cell.inline ? segsToNodes(cell.inline.rightSegs) : [el('ins', { textContent: cell.i })])
      );
    }
    if (cell.inline) {
      return el('td', { className: 'cell-mod' },
        el('div', { className: 'cell-old' }, ...segsToNodes(cell.inline.leftSegs)),
        el('div', { className: 'cell-new' }, ...segsToNodes(cell.inline.rightSegs))
      );
    }
    return el('td', { className: 'cell-mod' }, el('del', { textContent: cell.d }), ' ', el('ins', { textContent: cell.i }));
  }
  if (cell.kind === 'del') return el('td', {}, el('del', { textContent: cell.text }));
  if (cell.kind === 'ins') return el('td', {}, el('ins', { textContent: cell.text }));
  return el('td', { textContent: cell.text });
}

function renderDiffTable(diffRes, side = 'both') {
  const tbl = el('table', { className: 'doc-mini' });
  for (const r of diffRes.rows) {
    const tr = el('tr', { className: r.kind === 'del' ? 'row-del' : r.kind === 'ins' ? 'row-ins' : '' });
    for (let c = 0; c < diffRes.maxCols; c++) {
      tr.append(renderCellContent(r.cells[c], side));
    }
    tbl.append(tr);
  }
  return el('div', { className: 'doc-table-wrap' }, tbl);
}

function summarizeNoteCounts(notes) {
  let mod = 0, ins = 0, del = 0;
  for (const n of notes) {
    const k = noteKind(n);
    if (k === '修改') mod++;
    else if (k === '新增') ins++;
    else if (k === '刪除') del++;
  }
  return { total: notes.length, mod, ins, del };
}

function renderDocDiff(res, noticeMsg = '') {
  const out = $('out');
  if (noticeMsg) out.append(el('div', { className: 'notice', textContent: noticeMsg }));
  if (!res.changes) {
    out.append(el('div', { className: 'empty' },
      el('strong', { textContent: '兩份內容文字相同' }),
      `比對了 ${res.items.length} 個區塊，沒有找到差異。`
    ));
    $('status').textContent = '比對完成。';
    return;
  }

  let onlyDiff = true;
  const expandedIdx = new Set();
  const wrap = el('div', { className: 'doc-diff' });
  const toggleBtn = el('button', { className: 'filter-btn', textContent: '顯示全文' });

  function renderOneDocRow(it) {
    const rowKind = it.kind === 'del' ? '刪除' : it.kind === 'ins' ? '新增' : it.kind === 'eq' ? 'eq' : '修改';
    const row = el('div', {
      className: 'doc-row' + (it.kind === 'del' ? ' is-del' : it.kind === 'ins' ? ' is-ins' : it.kind !== 'eq' ? ' is-mod' : ''),
    });
    row.dataset.kind = rowKind;
    const cell = (num, content) => {
      const c = el('div', { className: 'doc-cell' });
      if (num) c.append(el('span', { className: 'bnum', textContent: `#${num}` }));
      if (content) c.append(content);
      return c;
    };
    if (it.kind === 'eq') {
      const make = (b, n) => cell(n, b.type === 'table' ? renderDocTable(b.rows) : el(b.tag || 'p', { textContent: b.text }));
      row.append(make(it.a, it.ia), make(it.b, it.ib));
    } else if (it.kind === 'mod-text') {
      row.append(
        cell(it.ia, el(it.a.tag || 'p', {}, ...segsToNodes(it.inl.leftSegs))),
        cell(it.ib, el(it.b.tag || 'p', {}, ...segsToNodes(it.inl.rightSegs)))
      );
    } else if (it.kind === 'mod-table') {
      row.append(
        cell(it.ia, renderDiffTable(it.tblDiff, 'left')),
        cell(it.ib, renderDiffTable(it.tblDiff, 'right'))
      );
    } else if (it.kind === 'del') {
      row.append(
        cell(it.ia, it.a.type === 'table' ? renderDocTable(it.a.rows) : el(it.a.tag || 'p', {}, el('del', { textContent: it.a.text }))),
        cell('', null)
      );
    } else if (it.kind === 'ins') {
      row.append(
        cell('', null),
        cell(it.ib, it.b.type === 'table' ? renderDocTable(it.b.rows) : el(it.b.tag || 'p', {}, el('ins', { textContent: it.b.text })))
      );
    }
    return row;
  }

  function draw() {
    wrap.innerHTML = '';
    const keep = new Set(expandedIdx);
    if (onlyDiff) {
      res.items.forEach((it, idx) => {
        if (it.kind !== 'eq') {
          keep.add(idx - 1);
          keep.add(idx);
          keep.add(idx + 1);
        }
      });
    }
    let skipIndices = [];
    const flushSkip = () => {
      if (!skipIndices.length) return;
      const batch = skipIndices.slice();
      skipIndices = [];
      const btn = el('button', {
        className: 'doc-skip-btn',
        textContent: `… 略過 ${batch.length} 段相同內容（點擊原地展開） …`,
        onclick: () => {
          for (const i of batch) expandedIdx.add(i);
          draw();
        },
      });
      wrap.append(el('div', { className: 'doc-skip' }, btn));
    };

    res.items.forEach((it, idx) => {
      if (onlyDiff && !keep.has(idx)) {
        skipIndices.push(idx);
        return;
      }
      flushSkip();
      wrap.append(renderOneDocRow(it));
    });
    flushSkip();
    applyResultFilter();
  }

  toggleBtn.onclick = () => {
    onlyDiff = !onlyDiff;
    toggleBtn.textContent = onlyDiff ? '顯示全文' : '只看差異';
    draw();
  };
  draw();

  const shownNotes = res.notes.slice(0, MAX_NOTES);
  const ol = el('ol', { className: 'notes' }, ...shownNotes.map(n => {
    const body = [
      el('strong', { textContent: `[${n.loc}] ` }),
      ...(n.d ? [el('del', { textContent: n.d })] : []),
      ...(n.i ? [el('ins', { textContent: n.i })] : []),
    ];
    const li = el('li', {}, el('span', {}, ...body));
    li.dataset.kind = n.type;
    return li;
  }));
  if (res.notes.length > MAX_NOTES) {
    ol.append(el('li', {}, el('span', { textContent: `另有 ${res.notes.length - MAX_NOTES} 處差異未列出（匯出報告會包含全部差異）` })));
  }

  out.append(el('section', { className: 'pair', id: 'doc1' },
    el('header', {},
      el('h2', { textContent: '文件內容比對' }),
      el('span', { className: 'count', textContent: `${res.notes.length} 處差異` }),
      toggleBtn
    ),
    wrap,
    ol
  ));

  exportEntries = res.notes;
  $('total').textContent = `共發現 ${res.notes.length} 處差異`;
  updateFilterStats(summarizeNoteCounts(res.notes));
  $('jump').append(el('a', { href: '#doc1', textContent: '文件內容' }));
  $('summary').hidden = false;
  $('status').textContent = '比對完成。';
}

async function renderExcelDiff(wb1, wb2, mode, opts) {
  const pairs = matchSheets(wb1, wb2);
  const out = $('out');
  let differ = 0;
  exportEntries = [];

  const cut = [...new Set([...wb1.sheets, ...wb2.sheets].filter(s => s.truncated).map(s => s.name))];
  if (cut.length) {
    out.append(el('div', {
      className: 'notice',
      textContent: `工作表「${cut.join('」、「')}」超過 50,000 列或 500 欄，只比對了前面的部分；超出範圍的差異不會顯示。`,
    }));
  }

  for (let idx = 0; idx < pairs.length; idx++) {
    if (aborted) return;
    const p = pairs[idx];
    const id = 'sheet' + (idx + 1);
    let diffRes;
    let sheetMsg = '';

    if (!p.a || !p.b) {
      const sheet = p.a || p.b;
      const only = p.a ? '原版' : '修正版';
      sheetMsg = `僅存在於${only}（共 ${sheet.rows.length} 列）`;
      diffRes = {
        rows: sheet.rows.map(r => ({
          kind: p.a ? 'del' : 'ins',
          r1: p.a ? r.rowNum : '',
          r2: p.b ? r.rowNum : '',
          cells: r.cells.map(c => ({ kind: p.a ? 'del' : 'ins', text: c.text })),
        })),
        maxCols: sheet.rows.reduce((mx, r) => Math.max(mx, r.cells.length), 1),
        colOffset: sheet.colOffset ?? 0,
        notes: [{ loc: '整張工作表', type: p.a ? '刪除' : '新增', d: p.a ? sheetMsg : '', i: p.b ? sheetMsg : '' }],
      };
    } else {
      const { rows1, rows2, colOffset } = alignSheetColumns(p.a, p.b);
      diffRes = await workerClient.run('diffRows', {
        rows1,
        rows2,
        mode,
        opts: { ...opts, colOffset },
      });
    }
    if (aborted) return;
    if (!diffRes.notes.length) continue;

    differ++;
    for (const n of diffRes.notes) exportEntries.push({ sheet: p.name, ...n });

    let onlyDiff = true;
    const expandedIdx = new Set();
    const toggleBtn = el('button', { className: 'filter-btn', textContent: '顯示全部列' });
    const tableWrap = el('div', { className: 'sheet-wrap' });
    const colOff = diffRes.colOffset ?? 0;

    function drawTable() {
      const tbl = el('table', { className: 'sheet-diff' });
      const thead = el('thead');
      const htr = el('tr');
      htr.append(el('th', { className: 'rnum', textContent: '原列' }), el('th', { className: 'rnum', textContent: '修列' }));
      for (let c = 0; c < diffRes.maxCols; c++) htr.append(el('th', { textContent: colName(colOff + c) }));
      thead.append(htr);
      tbl.append(thead);

      const tbody = el('tbody');
      const keep = new Set([0, ...expandedIdx]);
      if (onlyDiff) {
        diffRes.rows.forEach((r, rIdx) => {
          if (r.kind !== 'eq') {
            keep.add(rIdx - 1);
            keep.add(rIdx);
            keep.add(rIdx + 1);
          }
        });
      }

      let skipIndices = [];
      const flushSkip = () => {
        if (!skipIndices.length) return;
        const batch = skipIndices.slice();
        skipIndices = [];
        const btn = el('button', {
          className: 'doc-skip-btn',
          textContent: `… 略過 ${batch.length} 列相同資料（點擊原地展開） …`,
          onclick: () => {
            for (const i of batch) expandedIdx.add(i);
            drawTable();
          },
        });
        tbody.append(el('tr', { className: 'row-skip' }, el('td', { colSpan: diffRes.maxCols + 2 }, btn)));
      };

      diffRes.rows.forEach((r, rIdx) => {
        if (onlyDiff && !keep.has(rIdx)) {
          skipIndices.push(rIdx);
          return;
        }
        flushSkip();
        const tr = el('tr', { className: r.kind === 'del' ? 'row-del' : r.kind === 'ins' ? 'row-ins' : '' });
        tr.dataset.kind = r.kind === 'del' ? '刪除' : r.kind === 'ins' ? '新增' : r.kind === 'mod' ? '修改' : 'eq';
        tr.append(el('td', { className: 'rnum', textContent: r.r1 }), el('td', { className: 'rnum', textContent: r.r2 }));
        for (let c = 0; c < diffRes.maxCols; c++) {
          tr.append(renderCellContent(r.cells[c], 'both'));
        }
        tbody.append(tr);
      });
      flushSkip();
      tbl.append(tbody);
      tableWrap.replaceChildren(tbl);
      applyResultFilter();
    }

    toggleBtn.onclick = () => {
      onlyDiff = !onlyDiff;
      toggleBtn.textContent = onlyDiff ? '顯示全部列' : '只看差異列';
      drawTable();
    };
    drawTable();

    const shownNotes = diffRes.notes.slice(0, MAX_NOTES);
    const ol = el('ol', { className: 'notes' }, ...shownNotes.map(n => {
      const body = [
        el('strong', { textContent: `[${n.loc}] ` }),
        ...(n.d ? [el('del', { textContent: n.d })] : []),
        ...(n.i ? [el('ins', { textContent: n.i })] : []),
      ];
      const li = el('li', {}, el('span', {}, ...body));
      li.dataset.kind = n.type;
      return li;
    }));
    if (diffRes.notes.length > MAX_NOTES) {
      ol.append(el('li', {}, el('span', { textContent: `另有 ${diffRes.notes.length - MAX_NOTES} 處差異未列出（匯出報告會包含全部差異）` })));
    }

    out.append(el('section', { className: 'pair', id },
      el('header', {},
        el('h2', { textContent: p.name }),
        el('span', { className: 'count', textContent: sheetMsg || `${diffRes.notes.length} 處差異` }),
        toggleBtn
      ),
      tableWrap,
      ol
    ));
    $('jump').append(el('a', { href: '#' + id, textContent: p.name }));
  }

  if (differ) {
    $('total').textContent = `${pairs.length} 個工作表中共有 ${differ} 個不同`;
    updateFilterStats(summarizeNoteCounts(exportEntries));
    $('summary').hidden = false;
    $('status').textContent = '比對完成。';
  } else {
    out.append(el('div', { className: 'empty' },
      el('strong', { textContent: '兩份活頁簿相同' }),
      `比對了 ${pairs.length} 個工作表，沒有找到差異。`
    ));
    $('status').textContent = '比對完成。';
  }
}

// ---- Export button handlers ----
function getExportCtx() {
  return {
    currentFormat,
    results,
    exportEntries,
    names,
    totalText: $('total').textContent,
  };
}

$('xlsx').onclick = () => {
  try {
    exportXlsx(getExportCtx());
  } catch (e) {
    $('status').textContent = '匯出 Excel 失敗：' + e.message;
  }
};

$('csv').onclick = () => {
  try {
    exportCsv(getExportCtx());
  } catch (e) {
    $('status').textContent = '匯出 CSV 失敗：' + e.message;
  }
};

$('htmlExp').onclick = () => {
  try {
    exportHtml(getExportCtx());
  } catch (e) {
    $('status').textContent = '匯出 HTML 失敗：' + e.message;
  }
};

$('save').onclick = async () => {
  const btn = $('save');
  const origLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = '產生 PDF 中…';
  try {
    await exportPdf(getExportCtx(), (cur, total) => {
      btn.textContent = `匯出 PDF (${cur}/${total})`;
    });
  } catch (e) {
    $('status').textContent = '匯出 PDF 失敗：' + e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = origLabel;
  }
};

// ---- Cancel button ----
$('cancel').onclick = () => {
  if (!isRunning) return;
  aborted = true;
  workerClient.reset(new Error('已取消比對'));
  $('status').textContent = '已停止比對。';
};

// ---- Main Compare Action ----
function setBusy(busy) {
  isRunning = busy;
  $('go').disabled = busy;
  $('cancel').hidden = !busy;
  $('bar').hidden = !busy;
  $('filesPanel').classList.toggle('busy', busy);
  for (const b of document.querySelectorAll('.sample, .tab-btn, #swap, .clear-btn')) {
    b.disabled = busy;
  }
}

$('go').onclick = async () => {
  const mode = document.querySelector('input[name=mode]:checked').value;
  const opts = getOptions();
  const out = $('out');
  const bar = $('bar');

  // Reset UI & filters
  out.innerHTML = '';
  $('jump').innerHTML = '';
  $('summary').hidden = true;
  filterKind = 'all';
  filterQuery = '';
  $('searchInput').value = '';
  results = [];
  exportEntries = [];
  aborted = false;
  for (const p of stalePdfs.splice(0)) p.then(d => d.destroy(), () => {});

  // ---- Paste text comparison mode ----
  if (inputMode === 'paste') {
    const t1 = $('paste1').value;
    const t2 = $('paste2').value;
    if (!t1.trim() && !t2.trim()) {
      $('status').textContent = '請在左右兩欄貼上要比對的文字。';
      return;
    }
    names = ['原版文字', '修正版文字'];
    currentFormat = 'text';
    setBusy(true);
    try {
      $('status').textContent = '比對文字中…';
      const b1 = parsePlainText(t1);
      const b2 = parsePlainText(t2);
      const res = await workerClient.run('compareBlocks', { b1, b2, mode, opts });
      if (!aborted) renderDocDiff(res);
    } catch (e) {
      if (!aborted) $('status').textContent = '無法比對：' + e.message;
    } finally {
      setBusy(false);
    }
    return;
  }

  // ---- File comparison mode ----
  if (!$('f1').files[0] || !$('f2').files[0]) {
    $('status').textContent = '請先放入原版和修正版兩個檔案。';
    return;
  }
  const R = revised();
  const O = 3 - R;
  const fO = $('f' + O).files[0];
  const fR = $('f' + R).files[0];
  const kO = slotMeta[O]?.kind;
  const kR = slotMeta[R]?.kind;
  names = [fO.name, fR.name];

  if (!kO || !kR || kO === 'doc-legacy' || kR === 'doc-legacy') {
    $('status').textContent = '請放入支援的檔案格式（PDF、.docx、.xlsx / .xls / .csv、.txt / .md）。';
    return;
  }
  if ((kO === 'excel') !== (kR === 'excel')) {
    $('status').textContent = 'Excel 只能與 Excel 比對；PDF、Word 與純文字可互相或各自比對。';
    return;
  }

  setBusy(true);
  try {
    if (kO === 'excel' && kR === 'excel') {
      currentFormat = 'excel';
      $('status').textContent = '比對工作表中…';
      const wb1 = slotMeta[O].parsed ?? await parseExcel(fO);
      const wb2 = slotMeta[R].parsed ?? await parseExcel(fR);
      await renderExcelDiff(wb1, wb2, mode, opts);
    } else if (kO !== 'pdf' || kR !== 'pdf') {
      const isCross = kO !== kR;
      currentFormat = isCross ? 'cross' : kO;
      $('status').textContent = '解析與比對文件中…';
      const m = getMargins();
      const flat = bs => isCross
        ? bs.flatMap(b => b.type === 'table' ? b.rows.map(r => ({ type: 'text', tag: 'p', text: r.join(' ') })) : [b])
        : bs;

      const loadBlocks = async (slotIdx, kind, file) => {
        if (kind === 'pdf') {
          const doc = await pdfOf(slotIdx);
          const sp = Math.max(1, Math.min(doc.numPages, +$('p' + slotIdx).value || 1));
          return await extractPdfBlocks(pdfjs, doc, sp, m);
        }
        if (kind === 'docx') return flat(slotMeta[slotIdx].parsed ?? await parseDocx(file));
        return slotMeta[slotIdx].parsed ?? await parseTextFile(file);
      };

      const [b1, b2] = await Promise.all([loadBlocks(O, kO, fO), loadBlocks(R, kR, fR)]);
      if (aborted) return;
      const res = await workerClient.run('compareBlocks', { b1, b2, mode, opts });
      if (aborted) return;
      const notice = isCross
        ? '跨格式文字比對：依視覺閱讀順序擷取純文字段落進行逐字 / 逐詞比對，版面樣式不列入比較。'
        : '';
      renderDocDiff(res, notice);
    } else {
      // ---- PDF vs PDF comparison ----
      currentFormat = 'pdf';
      const [d1, d2] = await Promise.all([pdfOf(O), pdfOf(R)]);
      if (aborted) return;

      const s1 = Math.max(1, Math.min(d1.numPages, +$('p' + O).value || 1));
      const s2 = Math.max(1, Math.min(d2.numPages, +$('p' + R).value || 1));
      $('p' + O).value = s1;
      $('p' + R).value = s2;

      const m = getMargins();
      let pagePairs;
      if (opts.smartPageAlign && mode !== 'appearance') {
        $('status').textContent = '分析頁面結構與智慧配頁中…';
        const [setsA, setsB] = await Promise.all([
          extractPdfPageBigrams(d1, s1),
          extractPdfPageBigrams(d2, s2),
        ]);
        if (aborted) return;
        pagePairs = alignPages(setsA, setsB, s1, s2);
      } else {
        const totalSeq = Math.max(d1.numPages - s1, d2.numPages - s2) + 1;
        pagePairs = Array.from({ length: totalSeq }, (_, k) => ({
          a: s1 + k <= d1.numPages ? s1 + k : null,
          b: s2 + k <= d2.numPages ? s2 + k : null,
        }));
      }

      // Renders both pages and marks differing pixels. Returns [r1, r2, '<n> 個像素不同（x%）' or null].
      const pixelCompare = async (a, b) => {
        const [r1, r2] = await Promise.all([renderPageCanvas(d1, a), renderPageCanvas(d2, b)]);
        if (aborted) return [r1, r2, null];
        const W = Math.max(r1.canvas.width, r2.canvas.width);
        const H = Math.max(r1.canvas.height, r2.canvas.height);
        const id1 = r1.canvas.getContext('2d').getImageData(0, 0, W, H);
        const id2 = r2.canvas.getContext('2d').getImageData(0, 0, W, H);
        // Copied, not transferred: if the worker fails to start, the main-thread fallback still needs these buffers.
        const resPx = await workerClient.run(
          'pixelDiff',
          { buf1: id1.data.buffer, buf2: id2.data.buffer, W, H, margins: m, tolerance: opts.pixelTolerance }
        );
        if (!resPx.count) {
          r1.page?.cleanup?.();
          r2.page?.cleanup?.();
          return [r1, r2, null];
        }
        const out1 = new ImageData(new Uint8ClampedArray(resPx.buf1), W, H);
        const out2 = new ImageData(new Uint8ClampedArray(resPx.buf2), W, H);
        r1.canvas.width = W; r1.canvas.height = H; r1.canvas.getContext('2d').putImageData(out1, 0, 0);
        r2.canvas.width = W; r2.canvas.height = H; r2.canvas.getContext('2d').putImageData(out2, 0, 0);
        const pct = resPx.comparedPixels > 0 ? (resPx.count / resPx.comparedPixels * 100).toFixed(2) : '0.00';
        return [r1, r2, `${resPx.count.toLocaleString()} 個像素不同（${pct}%）`];
      };

      const total = pagePairs.length;
      let differ = 0;
      let textless = 0;
      const cats = mode === 'combined' ? { text: 0, layout: 0, scan: 0 } : null;
      const allPdfNotes = [];

      for (let k = 0; k < total; k++) {
        if (aborted) return;
        const { a, b } = pagePairs[k];
        const label = a && b ? (a === b ? `第 ${a} 頁` : `第 ${a} ↔ ${b} 頁`) : a ? `原版第 ${a} 頁（已刪除）` : `修正版第 ${b} 頁（新增）`;
        $('status').textContent = `比對中 ${k + 1} / ${total}`;
        bar.max = total;
        bar.value = k;

        let r1 = null;
        let r2 = null;
        let allNotes = [];
        let displayNotes = [];
        let cat = 'text';

        if (!a || !b) {
          // One-sided page (deleted or inserted)
          [r1, r2] = await Promise.all([renderPageCanvas(d1, a), renderPageCanvas(d2, b)]);
          const n = a
            ? { type: '刪除', d: `原版第 ${a} 頁（修正版沒有這一頁）`, i: '', msg: '修正版沒有這一頁' }
            : { type: '新增', d: '', i: `修正版第 ${b} 頁（原版沒有這一頁）`, msg: '原版沒有這一頁' };
          allNotes = [n];
          displayNotes = [n];
        } else if (mode === 'appearance') {
          let px;
          [r1, r2, px] = await pixelCompare(a, b);
          if (aborted) return;
          if (px) allNotes = displayNotes = [{ msg: px }];
        } else {
          // LAZY RENDERING: extract text and diff BEFORE rendering any canvas!
          const [p1, p2] = await Promise.all([d1.getPage(a), d2.getPage(b)]);
          const vp1 = p1.getViewport({ scale: SCALE });
          const vp2 = p2.getViewport({ scale: SCALE });
          const textMode = mode === 'combined' ? 'chars' : mode;
          const [t1, t2] = await Promise.all([
            extractPdfTokens(pdfjs, p1, vp1, textMode, m, opts),
            extractPdfTokens(pdfjs, p2, vp2, textMode, m, opts),
          ]);
          if (aborted) return;
          const noText = !t1.length && !t2.length;
          const { da, db, hunks } = noText ? { hunks: [] } : await workerClient.run('diffTokens', { t1, t2 });
          if (aborted) return;
          if (!hunks.length) {
            // Identical (or textless) page — skip canvas rendering completely!
            p1.cleanup?.();
            p2.cleanup?.();
            if (mode !== 'combined') {
              if (noText) textless++;
              continue;
            }
            // Combined mode: same text, so any pixel difference is layout/formatting only.
            let px;
            [r1, r2, px] = await pixelCompare(a, b);
            if (aborted) return;
            const cls = classifyCombinedPage({ hasTextDiff: false, noText, pxSummary: px });
            if (!cls) continue;
            cat = cls.cat;
            allNotes = displayNotes = [{ msg: cls.msg }];
          } else {
            // Only render differing pages!
            const c1 = document.createElement('canvas');
            c1.width = vp1.width; c1.height = vp1.height;
            const c2 = document.createElement('canvas');
            c2.width = vp2.width; c2.height = vp2.height;
            await Promise.all([
              p1.render({ canvasContext: c1.getContext('2d'), viewport: vp1 }).promise,
              p2.render({ canvasContext: c2.getContext('2d'), viewport: vp2 }).promise,
            ]);
            if (aborted) return;
            markBoxes(c1, da);
            markBoxes(c2, db);
            r1 = { canvas: c1, page: p1, vp: vp1 };
            r2 = { canvas: c2, page: p2, vp: vp2 };

            const box = ts => {
              if (!ts.length) return null;
              const x = Math.min(...ts.map(t => t.x));
              const y = Math.min(...ts.map(t => t.y));
              return { x, y, w: Math.max(...ts.map(t => t.x + t.w)) - x, h: Math.max(...ts.map(t => t.y + t.h)) - y };
            };
            allNotes = hunks.map(h => ({ d: tokensToText(h.d), i: tokensToText(h.i), bd: box(h.d), bi: box(h.i) }));
            displayNotes = allNotes.length > MAX_NOTES
              ? [...allNotes.slice(0, MAX_NOTES), { _truncation: true, msg: `另有 ${allNotes.length - MAX_NOTES} 處差異未列出（匯出報告會包含全部差異）` }]
              : allNotes;
          }
        }

        if (!allNotes.length) continue;
        differ++;
        if (cats) cats[cat]++;
        allPdfNotes.push(...allNotes);
        shadeMargins(r1.canvas, m);
        shadeMargins(r2.canvas, m);

        const entry = {
          label,
          a,
          b,
          c1: r1.canvas,
          c2: r2.canvas,
          p1: r1.page,
          p2: r2.page,
          notes: displayNotes,
          allNotes,
        };
        results.push(entry);

        for (const c of [r1.canvas, r2.canvas]) {
          Object.assign(c, {
            tabIndex: 0,
            title: '點擊放大檢視',
            onclick: () => viewer.open(entry),
            onkeydown: e => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                viewer.open(entry);
              }
            },
          });
        }

        const id = 'pg' + (k + 1);
        const short = a && b ? (a === b ? `${a}` : `${a}↔${b}`) : a ? `-${a}` : `+${b}`;
        const isMetaOnly = allNotes.length === 1 && Boolean(allNotes[0].msg);
        const countLabel = isMetaOnly ? '' : `${allNotes.length} 處修改`;

        const sec = el('section', { className: 'pair', id },
          el('header', {},
            el('h2', { textContent: label }),
            ...(cats ? [el('span', { className: 'cat cat-' + cat, textContent: CAT_LABELS[cat] })] : []),
            el('span', { className: 'count', textContent: countLabel })
          ),
          el('div', { className: 'sides' },
            el('figure', {}, el('figcaption', { textContent: `原版　${names[0]}　${a ? 'p.' + a : '（無此頁）'}` }), r1.canvas),
            el('figure', {}, el('figcaption', { textContent: `修正版　${names[1]}　${b ? 'p.' + b : '（無此頁）'}` }), r2.canvas)
          ),
          el('ol', { className: 'notes' }, ...displayNotes.map(n => {
            const body = n.msg
              ? [n.msg]
              : [...(n.d ? [el('del', { textContent: n.d })] : []), ...(n.i ? [el('ins', { textContent: n.i })] : [])];
            const li = el('li', {}, n.bd || n.bi
              ? el('button', { className: 'note', title: '放大檢視這處修改', onclick: () => viewer.open(entry, n) }, ...body)
              : el('span', {}, ...body)
            );
            if (!n._truncation) li.dataset.kind = noteKind(n);
            return li;
          }))
        );
        if (cats) sec.dataset.cat = cat;
        out.append(sec);
        $('jump').append(el('a', { href: '#' + id, textContent: short }));
      }

      if (aborted) return;
      if (textless && textless < total) {
        out.prepend(el('div', {
          className: 'notice',
          textContent: `有 ${textless} 組頁面抽不到文字（可能是掃描檔或純圖片頁），文字比對無法判斷這些頁面，請改用「版面」模式檢查。`,
        }));
      }
      if (differ) {
        $('total').textContent = cats
          ? formatCombinedSummary(total, differ, cats)
          : `${total} 組頁面中有 ${differ} 組不同`;
        updateFilterStats(summarizeNoteCounts(allPdfNotes), cats);
        $('summary').hidden = false;
        $('status').textContent = '比對完成。';
      } else if (textless === total) {
        out.append(el('div', { className: 'empty' },
          el('strong', { textContent: '無法比對文字' }),
          '這兩份 PDF 沒有可擷取的文字，可能是掃描檔。請改用「版面」模式。'
        ));
        $('status').textContent = '比對完成。';
      } else {
        out.append(el('div', { className: 'empty' },
          el('strong', { textContent: '兩份檔案相同' }),
          `比對了 ${total} 組頁面，沒有找到差異。`
        ));
        $('status').textContent = '比對完成。';
      }
    }
  } catch (e) {
    if (!aborted) $('status').textContent = '無法比對：' + e.message;
  } finally {
    setBusy(false);
  }
};

// ---- Register PWA Service Worker (for offline use after first load) ----
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

// Initial state sync
syncRoles();
syncControls();
updatePasteCounts();
