// Exporters for real XLSX workbooks, formula-safe CSV, interactive standalone HTML, and multi-page-safe PDF.
import { csvEscape, escapeHtml } from './diff-core.js';

export const noteText = n => n.msg ?? (n.d && n.i ? `「${n.d}」→「${n.i}」` : n.d ? `刪除「${n.d}」` : `新增「${n.i}」`);
export const noteKind = n => n.type ?? (n.msg ? '說明' : n.d && n.i ? '修改' : n.d ? '刪除' : '新增');

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/**
 * Flatten current diff state into normalized tabular rows for CSV / XLSX / HTML / text-PDF export.
 * Uses full untruncated `allNotes` so no diff is ever silently dropped in exports.
 */
export function buildExportTable({ currentFormat, results, exportEntries }) {
  if (currentFormat === 'pdf') {
    const headers = ['原版頁碼', '修正版頁碼', '類型', '原版內容', '修正版內容'];
    const rows = results.flatMap(r =>
      (r.allNotes ?? r.notes).map(n => [
        r.a ?? '—',
        r.b ?? '—',
        noteKind(n),
        n.msg ?? n.d ?? '',
        n.msg ? '' : (n.i ?? ''),
      ])
    );
    return { headers, rows };
  }
  if (currentFormat === 'excel') {
    const headers = ['工作表', '儲存格 / 列', '類型', '原版內容', '修正版內容'];
    const rows = exportEntries.map(n => [n.sheet ?? '', n.loc ?? '', n.type ?? '', n.d ?? '', n.i ?? '']);
    return { headers, rows };
  }
  const headers = ['位置', '類型', '原版內容', '修正版內容'];
  const rows = exportEntries.map(n => [n.loc ?? '', n.type ?? '', n.d ?? '', n.i ?? '']);
  return { headers, rows };
}

export function computeStats(rows, typeColIdx) {
  let mod = 0, ins = 0, del = 0, info = 0;
  for (const r of rows) {
    const t = r[typeColIdx];
    if (t === '修改') mod++;
    else if (t === '新增') ins++;
    else if (t === '刪除') del++;
    else info++;
  }
  return { total: rows.length, mod, ins, del, info };
}

/**
 * Export UTF-8 BOM CSV with OWASP formula-injection protection.
 */
export function exportCsv(ctx) {
  const { headers, rows } = buildExportTable(ctx);
  const lines = [headers, ...rows].map(r => r.map(csvEscape).join(',')).join('\r\n');
  downloadBlob(new Blob(['\ufeff' + lines], { type: 'text/csv;charset=utf-8' }), 'diffpdf-差異清單.csv');
}

/**
 * Export a real `.xlsx` workbook via SheetJS (Summary sheet + Diff details sheet,
 * plain string cells so untrusted document text never executes as formulas, auto column widths).
 */
export function exportXlsx(ctx) {
  if (!window.XLSX) throw new Error('SheetJS 尚未載入完成，請改用「匯出 CSV」或檢查網路後重試。');
  const XLSX = window.XLSX;
  const { headers, rows } = buildExportTable(ctx);
  const typeColIdx = headers.indexOf('類型');
  const stats = computeStats(rows, typeColIdx);

  const summaryData = [
    ['DiffPDF Web 差異報告摘要', ''],
    ['匯出時間', new Date().toLocaleString('zh-TW')],
    ['原版檔案', ctx.names?.[0] ?? ''],
    ['修正版檔案', ctx.names?.[1] ?? ''],
    ['摘要', ctx.totalText ?? ''],
    ['差異總筆數', stats.total],
    ['修改', stats.mod],
    ['新增', stats.ins],
    ['刪除', stats.del],
    ...(stats.info ? [['其他說明', stats.info]] : []),
  ];

  const wb = XLSX.utils.book_new();
  const wsSummary = XLSX.utils.aoa_to_sheet(summaryData);
  wsSummary['!cols'] = [{ wch: 22 }, { wch: 56 }];
  XLSX.utils.book_append_sheet(wb, wsSummary, '摘要');

  const aoa = [headers, ...rows];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  // Force all non-header cells in content columns to plain strings ('s') to neutralize formula strings
  for (let r = 1; r < aoa.length; r++) {
    for (let c = 0; c < headers.length; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (ws[addr] && typeof ws[addr].v === 'string') {
        ws[addr].t = 's';
        delete ws[addr].f;
      }
    }
  }

  // Auto-calculate readable column widths (accounting for wide CJK chars)
  const displayWidth = s => {
    let w = 0;
    for (const ch of String(s ?? '')) w += ch.charCodeAt(0) > 255 ? 2 : 1;
    return w;
  };
  ws['!cols'] = headers.map((h, ci) => {
    let maxW = displayWidth(h);
    for (let r = 0; r < Math.min(rows.length, 500); r++) {
      maxW = Math.max(maxW, Math.min(60, displayWidth(rows[r][ci])));
    }
    return { wch: Math.max(10, Math.min(62, maxW + 3)) };
  });
  // Freeze top header row (supported in SheetJS metadata for compatible viewers)
  ws['!freeze'] = { xSplit: 0, ySplit: 1 };

  XLSX.utils.book_append_sheet(wb, ws, '差異明細');
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  downloadBlob(
    new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
    'diffpdf-差異報告.xlsx'
  );
}

/**
 * Build standalone interactive HTML report string (searchable, filterable, copyable, safe HTML escaping).
 */
export function buildHtmlReport(ctx) {
  const { headers, rows } = buildExportTable(ctx);
  const typeColIdx = headers.indexOf('類型');
  const stats = computeStats(rows, typeColIdx);
  const title = escapeHtml(ctx.totalText || 'DiffPDF Web 差異報告');
  const origName = escapeHtml(ctx.names?.[0] ?? '原版');
  const revName = escapeHtml(ctx.names?.[1] ?? '修正版');
  const exportedAt = escapeHtml(new Date().toLocaleString('zh-TW'));

  const thead = headers.map(h => `<th>${escapeHtml(h)}</th>`).join('');
  const tbody = rows.map((r, idx) => {
    const kind = r[typeColIdx] || '說明';
    const cls = kind === '修改' ? 'k-mod' : kind === '新增' ? 'k-ins' : kind === '刪除' ? 'k-del' : 'k-info';
    const tds = r.map((cell, ci) => {
      const text = escapeHtml(cell);
      if (ci === typeColIdx) return `<td><span class="badge ${cls}">${text}</span></td>`;
      if (ci === headers.length - 2 && cell) return `<td class="col-del">${text}</td>`;
      if (ci === headers.length - 1 && cell) return `<td class="col-ins">${text}</td>`;
      return `<td>${text}</td>`;
    }).join('');
    return `<tr data-kind="${escapeHtml(kind)}"><td class="num">${idx + 1}</td>${tds}</tr>`;
  }).join('\n');

  // Optional compact side-by-side image previews for PDF mode (capped at 20 pages to keep HTML compact)
  let previewsHtml = '';
  if (ctx.currentFormat === 'pdf' && ctx.results?.length) {
    const maxPreview = Math.min(ctx.results.length, 20);
    const items = [];
    for (let i = 0; i < maxPreview; i++) {
      const r = ctx.results[i];
      try {
        const img1 = r.c1.toDataURL('image/jpeg', 0.72);
        const img2 = r.c2.toDataURL('image/jpeg', 0.72);
        items.push(`<details class="snap"><summary>${escapeHtml(r.label)}（${(r.allNotes ?? r.notes).length} 處）</summary><div class="pair"><figure><figcaption>原版 p.${escapeHtml(r.a ?? '—')}</figcaption><img src="${img1}" loading="lazy"></figure><figure><figcaption>修正版 p.${escapeHtml(r.b ?? '—')}</figcaption><img src="${img2}" loading="lazy"></figure></div></details>`);
      } catch { /* ignore tainted canvas */ }
    }
    if (items.length) {
      previewsHtml = `<section class="snaps"><h2>頁面標記預覽（前 ${items.length} 組差異頁）</h2>${items.join('\n')}</section>`;
    }
  }

  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} — DiffPDF Web</title>
<style>
:root{--bg:#EEF1F4;--card:#FFF;--ink:#1B2430;--muted:#5A6573;--rule:#CDD4DC;--red:#B42318;--blue:#1F4E8C;--gold:#9A6700}
@media(prefers-color-scheme:dark){:root{--bg:#141920;--card:#1D242D;--ink:#E4E9EF;--muted:#98A3B0;--rule:#334050;--red:#F2877D;--blue:#8DB6F5;--gold:#E3C24A}}
*{box-sizing:border-box}body{margin:0;padding:24px 16px 48px;background:var(--bg);color:var(--ink);font:15px/1.6 system-ui,-apple-system,"Noto Sans TC",sans-serif}
.wrap{max-width:1200px;margin:0 auto}
header{background:var(--card);border:1px solid var(--rule);border-radius:10px;padding:18px 20px;margin-bottom:16px}
h1{margin:0 0 6px;font-size:1.4rem}
.meta{color:var(--muted);font-size:.9rem;margin:0 0 12px;overflow-wrap:anywhere}
.stats{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.pill{padding:3px 10px;border-radius:999px;border:1px solid var(--rule);font-size:.85rem;background:var(--bg);cursor:pointer;color:var(--ink)}
.pill.active{background:var(--ink);color:var(--bg);border-color:var(--ink)}
#q{margin-left:auto;padding:5px 10px;border:1px solid var(--rule);border-radius:6px;background:var(--bg);color:var(--ink);min-width:200px;font:inherit}
.tbl-wrap{overflow:auto;background:var(--card);border:1px solid var(--rule);border-radius:10px}
table{border-collapse:collapse;width:100%;font-size:.9rem}
th,td{border-bottom:1px solid var(--rule);padding:8px 10px;text-align:left;vertical-align:top;overflow-wrap:anywhere}
th{background:var(--bg);position:sticky;top:0;font-weight:600;white-space:nowrap}
td.num{color:var(--muted);text-align:right;width:3.5em;font-variant-numeric:tabular-nums}
.col-del{color:var(--red)} .col-ins{color:var(--blue)}
.badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:.8rem;font-weight:600;white-space:nowrap}
.k-mod{background:rgba(245,213,71,.28);color:var(--gold)}
.k-del{background:rgba(180,35,24,.15);color:var(--red)}
.k-ins{background:rgba(31,78,140,.16);color:var(--blue)}
.k-info{background:var(--bg);color:var(--muted)}
tr[hidden]{display:none}
.snaps{margin-top:20px}
.snap{background:var(--card);border:1px solid var(--rule);border-radius:8px;padding:10px 14px;margin-bottom:10px}
.snap summary{cursor:pointer;font-weight:600}
.pair{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:10px}
.pair figure{margin:0}.pair figcaption{font-size:.82rem;color:var(--muted);margin-bottom:4px}
.pair img{width:100%;height:auto;border:1px solid var(--rule);background:#fff}
@media(max-width:720px){.pair{grid-template-columns:1fr}#q{margin-left:0;width:100%}}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>${title}</h1>
    <p class="meta">原版：<b>${origName}</b> ↔ 修正版：<b>${revName}</b>　｜　匯出時間：${exportedAt}</p>
    <div class="stats">
      <button class="pill active" data-f="all">全部 (${stats.total})</button>
      <button class="pill" data-f="修改">修改 (${stats.mod})</button>
      <button class="pill" data-f="新增">新增 (${stats.ins})</button>
      <button class="pill" data-f="刪除">刪除 (${stats.del})</button>
      <input id="q" type="search" placeholder="搜尋差異關鍵字…">
    </div>
  </header>
  <div class="tbl-wrap">
    <table>
      <thead><tr><th>#</th>${thead}</tr></thead>
      <tbody id="tb">${tbody}</tbody>
    </table>
  </div>
  ${previewsHtml}
</div>
<script>
let kind='all';
const rows=[...document.querySelectorAll('#tb tr')];
const apply=()=>{
  const q=document.getElementById('q').value.trim().toLowerCase();
  for(const tr of rows){
    const okK=kind==='all'||tr.dataset.kind===kind;
    const okQ=!q||tr.textContent.toLowerCase().includes(q);
    tr.hidden=!(okK&&okQ);
  }
};
document.querySelectorAll('.pill').forEach(b=>b.onclick=()=>{
  document.querySelectorAll('.pill').forEach(x=>x.classList.remove('active'));
  b.classList.add('active');kind=b.dataset.f;apply();
});
document.getElementById('q').oninput=apply;
</script>
</body>
</html>`;
}

export function exportHtml(ctx) {
  const html = buildHtmlReport(ctx);
  downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), 'diffpdf-差異報告.html');
}

function wrapLines(ctx, text, maxWidth) {
  const lines = [];
  let line = '';
  for (const ch of String(text ?? '')) {
    if (ch === '\n') {
      lines.push(line);
      line = '';
      continue;
    }
    if (ctx.measureText(line + ch).width > maxWidth && line) {
      lines.push(line);
      line = '  ';
    }
    line += ch;
  }
  lines.push(line);
  return lines;
}

/**
 * Render one PDF comparison entry into 1 or more canvases, ensuring no canvas exceeds MAX_CANVAS_H.
 */
function renderPdfCompositePages(entry, names) {
  const M = 24, F = 20, LH = 28, MAX_CANVAS_H = 9000;
  const w = Math.max(entry.c1.width, entry.c2.width);
  const h = Math.max(entry.c1.height, entry.c2.height);
  const W = Math.max(960, w * 2 + M * 3);

  const measureCanvas = document.createElement('canvas');
  const mctx = measureCanvas.getContext('2d');
  mctx.font = `bold ${F}px sans-serif`;
  const headerLines = wrapLines(mctx, `${entry.label}　${names[0]}  ↔  ${names[1]}`, W - M * 2);
  mctx.font = `${F}px sans-serif`;
  const noteList = entry.notes; // Display-capped notes with summary line if > MAX_NOTES
  const noteLines = noteList.flatMap((t, k) => wrapLines(mctx, `${k + 1}. ${noteText(t)}`, W - M * 2));

  const pages = [];
  const headerH = headerLines.length * LH + 12;
  const firstPageAvailableNotesH = Math.max(LH * 4, MAX_CANVAS_H - (M + headerH + h + M * 2 + LH));
  const firstPageLinesCount = Math.min(noteLines.length, Math.floor(firstPageAvailableNotesH / LH));

  // Page 1: header + side-by-side images + first batch of notes
  const c1 = document.createElement('canvas');
  c1.width = W;
  c1.height = M + headerH + h + M + firstPageLinesCount * LH + M + LH;
  const ctx = c1.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c1.width, c1.height);
  ctx.fillStyle = '#000';
  ctx.textBaseline = 'top';
  ctx.font = `bold ${F}px sans-serif`;
  headerLines.forEach((l, i) => ctx.fillText(l, M, M + i * LH));
  const imgY = M + headerH;
  ctx.drawImage(entry.c1, M, imgY);
  ctx.drawImage(entry.c2, M * 2 + w, imgY);
  ctx.font = `${F}px sans-serif`;
  for (let i = 0; i < firstPageLinesCount; i++) {
    ctx.fillText(noteLines[i], M, imgY + h + M + i * LH);
  }
  pages.push(c1);

  // Overflow notes pages if needed
  let offset = firstPageLinesCount;
  const linesPerContPage = Math.max(10, Math.floor((1600 - M * 3 - LH * 2) / LH));
  while (offset < noteLines.length) {
    const slice = noteLines.slice(offset, offset + linesPerContPage);
    offset += slice.length;
    const cc = document.createElement('canvas');
    cc.width = W;
    cc.height = M * 2 + LH * 2 + slice.length * LH + LH;
    const cctx = cc.getContext('2d');
    cctx.fillStyle = '#fff';
    cctx.fillRect(0, 0, cc.width, cc.height);
    cctx.fillStyle = '#5A6573';
    cctx.textBaseline = 'top';
    cctx.font = `bold ${F}px sans-serif`;
    cctx.fillText(`${entry.label}（差異明細續頁）`, M, M);
    cctx.fillStyle = '#000';
    cctx.font = `${F}px sans-serif`;
    slice.forEach((l, i) => cctx.fillText(l, M, M + LH * 1.5 + i * LH));
    pages.push(cc);
  }
  return pages;
}

/**
 * Render Word / Excel / Text diff entries into paginated canvases (handles single items taller than 1 page).
 */
function renderTextReportPages(title, rows, names) {
  const W = 1200, H = 1600, M = 48, F = 20, LH = 30;
  const pages = [];
  let c, ctx, y;

  const newPage = () => {
    c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = 'top';
    y = M;
    pages.push(c);
  };

  const ensureSpace = (hNeeded) => {
    if (y + hNeeded > H - M - 24) newPage();
  };

  newPage();
  ctx.fillStyle = '#1B2430';
  ctx.font = 'bold 24px sans-serif';
  for (const l of wrapLines(ctx, title, W - M * 2)) {
    ctx.fillText(l, M, y);
    y += 34;
  }
  ctx.font = '18px sans-serif';
  ctx.fillStyle = '#5A6573';
  for (const l of wrapLines(ctx, `${names[0]}  ↔  ${names[1]}`, W - M * 2)) {
    ctx.fillText(l, M, y);
    y += 28;
  }
  ctx.strokeStyle = '#CDD4DC';
  ctx.beginPath();
  ctx.moveTo(M, y + 4);
  ctx.lineTo(W - M, y + 4);
  ctx.stroke();
  y += 22;

  for (let idx = 0; idx < rows.length; idx++) {
    const r = rows[idx];
    const head = `${idx + 1}. [${r.sheet ? r.sheet + ' · ' : ''}${r.loc}] ${r.type}`;
    ctx.font = `bold ${F}px sans-serif`;
    const headLines = wrapLines(ctx, head, W - M * 2);
    ctx.font = `${F}px sans-serif`;
    const dLines = r.d ? wrapLines(ctx, `原版：${r.d}`, W - M * 2 - 20) : [];
    const iLines = r.i ? wrapLines(ctx, `修正：${r.i}`, W - M * 2 - 20) : [];

    // Ensure at least header + 1 line stay together
    ensureSpace((headLines.length + 1) * LH);
    ctx.fillStyle = '#1B2430';
    ctx.font = `bold ${F}px sans-serif`;
    for (const l of headLines) {
      ensureSpace(LH);
      ctx.fillText(l, M, y);
      y += LH;
    }
    ctx.font = `${F}px sans-serif`;
    ctx.fillStyle = '#B42318';
    for (const l of dLines) {
      ensureSpace(LH);
      ctx.fillText(l, M + 20, y);
      y += LH;
    }
    ctx.fillStyle = '#1F4E8C';
    for (const l of iLines) {
      ensureSpace(LH);
      ctx.fillText(l, M + 20, y);
      y += LH;
    }
    y += 14;
  }
  return pages;
}

/**
 * Export multi-page PDF report with page numbers and non-blocking async yielding.
 */
export async function exportPdf(ctx, onProgress) {
  if (!window.jspdf?.jsPDF) {
    throw new Error('jsPDF 尚未載入完成，請檢查網路連線後重試。');
  }
  const canvases = ctx.currentFormat === 'pdf'
    ? ctx.results.flatMap(r => renderPdfCompositePages(r, ctx.names))
    : renderTextReportPages(ctx.totalText || '差異報告', ctx.exportEntries, ctx.names);

  if (!canvases.length) {
    throw new Error('沒有可匯出的差異內容。');
  }

  let pdf = null;
  const total = canvases.length;
  for (let i = 0; i < total; i++) {
    const c = canvases[i];
    // Stamp page number in bottom-right corner
    const pctx = c.getContext('2d');
    pctx.fillStyle = '#5A6573';
    pctx.font = '16px sans-serif';
    pctx.textAlign = 'right';
    pctx.textBaseline = 'bottom';
    pctx.fillText(`第 ${i + 1} / ${total} 頁`, c.width - 24, c.height - 10);

    const size = [c.width, c.height];
    const o = c.width > c.height ? 'l' : 'p';
    if (!pdf) pdf = new window.jspdf.jsPDF({ orientation: o, unit: 'px', format: size, hotfixes: ['px_scaling'] });
    else pdf.addPage(size, o);
    pdf.addImage(c.toDataURL('image/jpeg', 0.85), 'JPEG', 0, 0, c.width, c.height);

    onProgress?.(i + 1, total);
    await new Promise(r => setTimeout(r, 0));
  }
  pdf.save(ctx.currentFormat === 'pdf' ? 'diffpdf-result.pdf' : 'diff-result.pdf');
}
