// Document parsers for PDF, DOCX, Excel/ODS/CSV, and Plain Text / Markdown.
import {
  CJK,
  HYPHENS,
  tokenKey,
  joinText,
  decodeCsvBytes,
  textBigrams,
} from './diff-core.js';

export const SCALE = 1.5;

export function fileKind(file) {
  if (!file) return null;
  const n = file.name.toLowerCase();
  const t = file.type;
  if (t === 'application/pdf' || n.endsWith('.pdf')) return 'pdf';
  if (n.endsWith('.docx') || t === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (n.endsWith('.doc') || t === 'application/msword') return 'doc-legacy';
  if (/\.(xlsx|xls|ods|csv)$/i.test(n)
    || t === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    || t === 'application/vnd.ms-excel'
    || t === 'text/csv') return 'excel';
  if (/\.(txt|md|markdown|text)$/i.test(n) || t === 'text/plain' || t === 'text/markdown') return 'text';
  return null;
}

export function mimeOf(name) {
  const n = name.toLowerCase();
  if (n.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (n.endsWith('.xlsx')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (n.endsWith('.csv')) return 'text/csv';
  if (n.endsWith('.txt') || n.endsWith('.md')) return 'text/plain';
  return 'application/pdf';
}

/**
 * Open a PDF document with pdf.js and handle password-protected PDFs via `askPassword(reason, fileName)`.
 */
export async function openPdfDocument(pdfjs, file, askPassword) {
  const data = await file.arrayBuffer();
  const task = pdfjs.getDocument({ data });
  if (typeof askPassword === 'function') {
    task.onPassword = async (updatePassword, reason) => {
      try {
        const pwd = await askPassword(reason, file.name);
        if (pwd == null) {
          task.destroy();
          return;
        }
        updatePassword(pwd);
      } catch {
        task.destroy();
      }
    };
  }
  return await task.promise;
}

/**
 * Extract positioned tokens from a PDF page for chars/words diffing.
 * Honors viewport transform (rotated pages) and margin exclusion [mt, mb, ml, mr] in canvas px.
 */
export async function extractPdfTokens(pdfjs, page, vp, mode, [mt, mb, ml, mr], opts = {}) {
  if (!page) return [];
  const out = [];
  const re = mode === 'words'
    ? /\S+/gu
    : new RegExp(`[${CJK}]|[^\\s${CJK}]+`, 'gu');
  const content = await page.getTextContent();
  const items = content.items.filter(it => it.str).map(it => {
    const tx = pdfjs.Util.transform(vp.transform, it.transform);
    return {
      str: it.str,
      x: tx[4],
      y: tx[5],
      h: Math.hypot(tx[2], tx[3]) || 12,
      w: it.width * SCALE,
    };
  });
  // Reading order by visual position (top-to-bottom, left-to-right)
  items.sort((a, b) => Math.abs(a.y - b.y) > Math.min(a.h, b.h) / 2 ? a.y - b.y : a.x - b.x);

  for (const it of items) {
    const str = it.str.normalize('NFKC').replace(HYPHENS, '-');
    const len = str.length || 1;
    for (const m of str.matchAll(re)) {
      const k = tokenKey(m[0], opts);
      if (opts.ignorePunct && !k) continue;
      const t = {
        t: m[0],
        k,
        x: it.x + (it.w * m.index) / len,
        y: it.y - it.h,
        w: (it.w * m[0].length) / len,
        h: it.h,
      };
      const cx = t.x + t.w / 2;
      const cy = t.y + t.h / 2;
      if (cx >= ml && cx <= vp.width - mr && cy >= mt && cy <= vp.height - mb) {
        out.push(t);
      }
    }
  }
  return out;
}

/**
 * Extract paragraph blocks from a PDF document for cross-format comparison (PDF <-> Word / Text).
 * Uses vp.transform so rotated pages read in proper visual top-to-bottom order,
 * and honors `startPage` (1-based) and optional margins [mt, mb, ml, mr] in canvas px.
 */
export async function extractPdfBlocks(pdfjs, doc, startPage = 1, margins = [0, 0, 0, 0]) {
  const [mt, mb, ml, mr] = margins;
  const blocks = [];
  const sPage = Math.max(1, Math.min(startPage || 1, doc.numPages));

  for (let n = sPage; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: SCALE });
    const content = await page.getTextContent();
    const items = content.items.filter(it => it.str.trim()).map(it => {
      const tx = pdfjs.Util.transform(vp.transform, it.transform);
      const h = Math.hypot(tx[2], tx[3]) || 12;
      const w = it.width * SCALE;
      return { str: it.str, x: tx[4], y: tx[5], w, h };
    }).filter(it => {
      const cx = it.x + it.w / 2;
      const cy = it.y - it.h / 2;
      return cx >= ml && cx <= vp.width - mr && cy >= mt && cy <= vp.height - mb;
    });

    if (!items.length) {
      page.cleanup?.();
      continue;
    }

    // Visual coordinates: y grows downward, so smaller y is higher on the page
    items.sort((a, b) => Math.abs(a.y - b.y) > Math.min(a.h, b.h) / 2 ? a.y - b.y : a.x - b.x);
    const lines = [];
    for (const it of items) {
      const l = lines.at(-1);
      if (l && Math.abs(l.y - it.y) <= Math.min(l.h, it.h) / 2) {
        l.text = joinText(l.text, it.str.trim());
        l.right = Math.max(l.right, it.x + it.w);
      } else {
        lines.push({ text: it.str.trim(), y: it.y, h: it.h, right: it.x + it.w });
      }
    }
    if (!lines.length) {
      page.cleanup?.();
      continue;
    }
    const maxRight = Math.max(...lines.map(l => l.right));
    let prev = null;
    for (const l of lines) {
      // Merge wrapped line into paragraph if previous line reached near right margin and vertical gap is small
      if (prev && prev.right >= maxRight - prev.h * 2 && (l.y - prev.y) < prev.h * 2.5) {
        blocks.at(-1).text = joinText(blocks.at(-1).text, l.text);
      } else {
        blocks.push({ type: 'text', tag: 'p', text: l.text, page: n });
      }
      prev = l;
    }
    page.cleanup?.();
  }
  return blocks;
}

/**
 * Extract CJK-friendly bigram sets per page for auto-alignment and page-level LCS.
 */
export async function extractPdfPageBigrams(doc, startPage = 1) {
  const out = [];
  const sPage = Math.max(1, Math.min(startPage || 1, doc.numPages));
  for (let n = sPage; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const t = (await page.getTextContent()).items.map(i => i.str).join(' ');
    out.push(textBigrams(t));
    page.cleanup?.();
  }
  return out;
}

/**
 * Recursively parse Mammoth HTML DOM into structured blocks (headings, paragraphs, list items, tables)
 * without flattening nested sub-lists or nested tables inside <li>.
 */
export function parseHtmlToBlocks(html, DOMParserImpl = DOMParser) {
  const doc = new DOMParserImpl().parseFromString(html, 'text/html');
  const blocks = [];

  function extractTable(tableEl) {
    const rows = [...tableEl.querySelectorAll(':scope > tr, :scope > thead > tr, :scope > tbody > tr, :scope > tfoot > tr')]
      .map(tr => [...tr.children].map(td => td.textContent.replace(/\s+/g, ' ').trim()))
      .filter(r => r.some(Boolean));
    if (rows.length) blocks.push({ type: 'table', rows });
  }

  function extractInlineText(node) {
    let txt = '';
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        txt += child.nodeValue;
      } else if (child.nodeType === 1) {
        const tag = child.tagName.toLowerCase();
        if (/^(ul|ol|table|p|div|h[1-6]|blockquote|pre)$/.test(tag)) continue;
        txt += extractInlineText(child);
      }
    }
    return txt.replace(/\s+/g, ' ').trim();
  }

  function walk(node) {
    for (const ch of node.children) {
      const tag = ch.tagName.toLowerCase();
      if (tag === 'table') {
        extractTable(ch);
      } else if (tag === 'li') {
        const hasBlockChild = [...ch.children].some(c => /^(ul|ol|table|p|div|h[1-6]|blockquote|pre)$/i.test(c.tagName));
        if (hasBlockChild) {
          const ownText = extractInlineText(ch);
          if (ownText) blocks.push({ type: 'text', tag: 'li', text: ownText });
          walk(ch);
        } else {
          const text = ch.textContent.replace(/\s+/g, ' ').trim();
          if (text) blocks.push({ type: 'text', tag: 'li', text });
        }
      } else if (/^(h[1-6]|p|pre|blockquote)$/.test(tag)) {
        const text = ch.textContent.replace(/\s+/g, ' ').trim();
        if (text) blocks.push({ type: 'text', tag, text });
      } else {
        walk(ch);
      }
    }
  }

  walk(doc.body);
  return blocks;
}

export async function parseDocx(file) {
  if (!window.mammoth) throw new Error('Mammoth.js 尚未載入完成，請檢查網路連線後重試。');
  const buf = await file.arrayBuffer();
  const { value: html } = await window.mammoth.convertToHtml({ arrayBuffer: buf });
  return parseHtmlToBlocks(html);
}

/**
 * Parse a SheetJS worksheet safely:
 * - Scans actual populated cell keys instead of trusting huge formatted `!ref` (e.g. A1:XFD1048576)
 * - Preserves exact 1-based Excel row numbers and 0-based `colOffset` so reported cell addresses (e.g. B3) are always accurate!
 */
export function extractSheetData(ws, XLSX) {
  const keys = Object.keys(ws).filter(k => k[0] !== '!');
  if (!keys.length) return { rows: [], colOffset: 0 };

  let minR = Infinity;
  let maxR = -1;
  let minC = Infinity;
  let maxC = -1;
  const byRow = new Map();

  for (const addr of keys) {
    const cell = ws[addr];
    if (!cell) continue;
    const text = cell.w ?? (cell.v != null ? String(cell.v) : '');
    const formula = cell.f ? '=' + cell.f : '';
    if (!String(text) && !formula) continue;
    const pos = XLSX.utils.decode_cell(addr);
    if (pos.r < minR) minR = pos.r;
    if (pos.r > maxR) maxR = pos.r;
    if (pos.c < minC) minC = pos.c;
    if (pos.c > maxC) maxC = pos.c;
    let rowMap = byRow.get(pos.r);
    if (!rowMap) {
      rowMap = new Map();
      byRow.set(pos.r, rowMap);
    }
    rowMap.set(pos.c, { text: String(text), formula });
  }

  if (maxR < 0) return { rows: [], colOffset: 0 };

  // Cap pathological sparse spreadsheets to prevent runaway memory allocation
  const MAX_ROWS = 50000;
  const MAX_COLS = 500;
  const effMaxC = Math.min(maxC, minC + MAX_COLS - 1);
  const rows = [];

  const sortedRowNums = [...byRow.keys()].sort((a, b) => a - b);
  const denseSpan = maxR - minR + 1;

  if (denseSpan <= MAX_ROWS) {
    for (let r = minR; r <= maxR; r++) {
      const rowMap = byRow.get(r);
      const cells = [];
      if (rowMap) {
        let rowMaxC = minC - 1;
        for (const c of rowMap.keys()) if (c <= effMaxC && c > rowMaxC) rowMaxC = c;
        for (let c = minC; c <= rowMaxC; c++) {
          cells.push(rowMap.get(c) ?? { text: '', formula: '' });
        }
      }
      rows.push({ rowNum: r + 1, cells });
    }
    while (rows.length && !rows.at(-1).cells.length) rows.pop();
  } else {
    // Extremely sparse sheet (e.g. stray cell at row 1,000,000): include only populated rows with exact rowNum
    for (const r of sortedRowNums.slice(0, MAX_ROWS)) {
      const rowMap = byRow.get(r);
      const cells = [];
      let rowMaxC = minC - 1;
      for (const c of rowMap.keys()) if (c <= effMaxC && c > rowMaxC) rowMaxC = c;
      for (let c = minC; c <= rowMaxC; c++) {
        cells.push(rowMap.get(c) ?? { text: '', formula: '' });
      }
      rows.push({ rowNum: r + 1, cells });
    }
  }

  // Dropped rows or columns can't show a difference, so the caller must say the sheet was cut.
  const truncated = sortedRowNums.length > MAX_ROWS || maxC > effMaxC;
  return { rows, colOffset: minC, truncated };
}

export async function parseExcel(file) {
  if (!window.XLSX) throw new Error('SheetJS 尚未載入完成，請檢查網路連線後重試。');
  const buf = await file.arrayBuffer();
  const isCsv = /\.csv$/i.test(file.name) || file.type === 'text/csv';
  let wb;
  if (isCsv) {
    const text = decodeCsvBytes(new Uint8Array(buf));
    wb = window.XLSX.read(text, { type: 'string', cellFormula: true, cellNF: true });
  } else {
    wb = window.XLSX.read(buf, { type: 'array', cellFormula: true, cellNF: true });
  }
  const sheets = wb.SheetNames.map(name => {
    const { rows, colOffset, truncated } = extractSheetData(wb.Sheets[name], window.XLSX);
    return { name, rows, colOffset, truncated };
  });
  return { sheets };
}

/**
 * Parse plain text / Markdown into paragraph blocks (splits by blank lines or single lines).
 */
export function parsePlainText(str) {
  const normalized = String(str ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (hMatch) {
      blocks.push({ type: 'text', tag: 'h' + hMatch[1].length, text: hMatch[2].trim() });
    } else {
      blocks.push({ type: 'text', tag: 'p', text: trimmed });
    }
  }
  return blocks;
}

export async function parseTextFile(file) {
  const buf = await file.arrayBuffer();
  const text = decodeCsvBytes(new Uint8Array(buf));
  return parsePlainText(text);
}
