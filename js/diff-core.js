// Pure diff engine — zero DOM dependencies (runs in Browser, Web Worker, and Node.js tests).

export const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}';
export const HYPHENS = /[\u00ad\u2010-\u2015\u2212]/g;
const CJK_CHAR_RE = new RegExp(`[${CJK}]`, 'u');
const CJK_START_RE = new RegExp(`^[${CJK}]`, 'u');
const CJK_END_RE = new RegExp(`[${CJK}]$`, 'u');
const PUNCT_RE = /[\p{P}\p{S}]/gu;

export const DEFAULT_OPTIONS = {
  ignoreWhitespace: false,
  ignoreCase: false,
  ignorePunct: false,
  compareFormulas: true,
  ignoreNumFormat: false,
  pixelTolerance: 0,
  smartPageAlign: true,
};

/**
 * Normalize a string for comparison according to options.
 */
export function normText(s, opts = {}) {
  let out = String(s ?? '').normalize('NFKC').replace(HYPHENS, '-');
  if (opts.ignoreCase) out = out.toLowerCase();
  if (opts.ignorePunct) out = out.replace(PUNCT_RE, '');
  if (opts.ignoreWhitespace) out = out.replace(/\s+/g, '');
  return out;
}

/**
 * Normalize numeric formatting (e.g., "1,234.00" -> "1234", "$1,200" -> "1200")
 * when ignoreNumFormat is enabled in Excel comparison.
 */
export function normNumberStr(s) {
  const t = String(s ?? '').trim();
  if (!t) return '';
  // Optional "(" for accounting negatives, sign, currency (NT$, US$, $, €, £, ¥), digits with optional
  // thousands commas and decimals, optional %, matching ")".
  const m = t.match(/^(\()?\s*([+-]?)\s*(?:NT\$|US\$|[$€£¥])?\s*([+-]?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(%?)\s*(\))?$/);
  if (!m || Boolean(m[1]) !== Boolean(m[7])) return t;
  // Built as a string, not Number(): IDs and account numbers past 15 digits must keep every digit.
  const int = m[4].replace(/,/g, '').replace(/^0+(?=\d)/, '');
  const frac = (m[5] ?? '').replace(/0+$/, '');
  const abs = frac ? `${int}.${frac}` : int;
  const neg = (m[1] || m[2] === '-' || m[3] === '-') && /[1-9]/.test(abs);
  return (neg ? '-' : '') + abs + m[6];
}

/**
 * Normalize a token key for equality comparison while keeping original display text intact.
 */
export function tokenKey(raw, opts = {}) {
  let s = String(raw ?? '').normalize('NFKC').replace(HYPHENS, '-');
  if (opts.ignoreCase) s = s.toLowerCase();
  if (opts.ignorePunct) s = s.replace(PUNCT_RE, '');
  return s;
}

/**
 * Tokenize a string into word or character tokens.
 * Each token has `{ t: displayText, k: comparisonKey }`.
 */
export function tokenizeStr(str, mode = 'chars', opts = {}) {
  const s = String(str ?? '').normalize('NFKC').replace(HYPHENS, '-');
  const re = mode === 'words'
    ? /\S+/gu
    : new RegExp(`[${CJK}]|[^\\s${CJK}]+`, 'gu');
  const out = [];
  for (const m of s.matchAll(re)) {
    const k = tokenKey(m[0], opts);
    if (opts.ignorePunct && !k) continue;
    const spaceBefore = m.index > 0 && /\s/.test(s[m.index - 1]);
    out.push({ t: m[0], k, sp: spaceBefore });
  }
  return out;
}

/**
 * Join two text pieces without inserting a space if either adjacent character is CJK or whitespace.
 */
export function joinText(a, b) {
  if (!a) return b || '';
  if (!b) return a;
  if (/\s$/.test(a) || /^\s/.test(b) || CJK_END_RE.test(a) || CJK_START_RE.test(b)) {
    return a + b;
  }
  return a + ' ' + b;
}

/**
 * Join tokens into readable text, keeping spaces between non-CJK runs while keeping CJK chars tight.
 */
export function tokensToText(ts) {
  let out = '';
  for (const tok of ts) {
    const s = typeof tok === 'string' ? tok : tok.t;
    out = joinText(out, s);
  }
  return out;
}

/**
 * Whether a space is needed between two adjacent display strings.
 */
export function needsSpaceBetween(prev, next) {
  if (!prev || !next) return false;
  if (/\s$/.test(prev) || /^\s/.test(next)) return false;
  return !CJK_END_RE.test(prev) && !CJK_START_RE.test(next);
}

/**
 * Myers O((N+M)D) diff algorithm on two sequences of keys.
 * Returns an array of edit ops: `{ op: 'eq' | 'del' | 'ins', ia, ib }`.
 * Falls back to a safe chunked linear comparison only if edit distance D exceeds maxD.
 */
export function myersDiff(keysA, keysB, maxD = 8000) {
  const n = keysA.length;
  const m = keysB.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return keysB.map((_, ib) => ({ op: 'ins', ia: -1, ib }));
  if (m === 0) return keysA.map((_, ia) => ({ op: 'del', ia, ib: -1 }));

  // Trim common prefix and suffix first (fast path)
  let s = 0;
  let ea = n;
  let eb = m;
  while (s < ea && s < eb && keysA[s] === keysB[s]) s++;
  while (ea > s && eb > s && keysA[ea - 1] === keysB[eb - 1]) { ea--; eb--; }

  const ops = [];
  for (let i = 0; i < s; i++) ops.push({ op: 'eq', ia: i, ib: i });

  const N = ea - s;
  const M = eb - s;

  if (N === 0) {
    for (let j = 0; j < M; j++) ops.push({ op: 'ins', ia: -1, ib: s + j });
  } else if (M === 0) {
    for (let i = 0; i < N; i++) ops.push({ op: 'del', ia: s + i, ib: -1 });
  } else {
    const max = Math.min(N + M, maxD);
    const offset = max;
    const vSize = 2 * max + 1;
    let v = new Int32Array(vSize);
    const trace = [];
    let foundD = -1;

    for (let d = 0; d <= max; d++) {
      // Save snapshot of v across all diagonals [-d..d] (including parity d-1 needed for backtrack)
      const snap = new Int32Array(2 * d + 1);
      for (let k = -d; k <= d; k++) snap[k + d] = v[k + offset];
      trace.push(snap);

      for (let k = -d; k <= d; k += 2) {
        let x;
        if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
          x = v[k + 1 + offset];
        } else {
          x = v[k - 1 + offset] + 1;
        }
        let y = x - k;
        while (x < N && y < M && keysA[s + x] === keysB[s + y]) {
          x++;
          y++;
        }
        v[k + offset] = x;
        if (x >= N && y >= M) {
          foundD = d;
          break;
        }
      }
      if (foundD !== -1) break;
    }

    if (foundD === -1) {
      // Edit distance exceeded maxD (e.g. completely unrelated huge pages): emit single diff block safely
      for (let i = 0; i < N; i++) ops.push({ op: 'del', ia: s + i, ib: -1 });
      for (let j = 0; j < M; j++) ops.push({ op: 'ins', ia: -1, ib: s + j });
    } else {
      // Backtrack from (N, M)
      const midOps = [];
      let x = N;
      let y = M;
      for (let d = foundD; d > 0; d--) {
        const snap = trace[d];
        const k = x - y;
        let prevK;
        if (k === -d || (k !== d && snap[k - 1 + d] < snap[k + 1 + d])) {
          prevK = k + 1;
        } else {
          prevK = k - 1;
        }
        const prevX = snap[prevK + d];
        const prevY = prevX - prevK;

        while (x > prevX && y > prevY) {
          x--;
          y--;
          midOps.push({ op: 'eq', ia: s + x, ib: s + y });
        }
        if (x === prevX) {
          y--;
          midOps.push({ op: 'ins', ia: -1, ib: s + y });
        } else {
          x--;
          midOps.push({ op: 'del', ia: s + x, ib: -1 });
        }
      }
      while (x > 0 && y > 0) {
        x--;
        y--;
        midOps.push({ op: 'eq', ia: s + x, ib: s + y });
      }
      for (let i = midOps.length - 1; i >= 0; i--) ops.push(midOps[i]);
    }
  }

  for (let k = 0; k < n - ea; k++) ops.push({ op: 'eq', ia: ea + k, ib: eb + k });
  return ops;
}

/**
 * Group Myers diff operations into hunks:
 * `{ type: 'eq', a, b, ia, ib }` or `{ type: 'diff', d: [{ item, idx }], i: [{ item, idx }] }`.
 */
export function lcsHunks(a, b, keyFn = x => x, maxD = 8000) {
  const keysA = a.map(keyFn);
  const keysB = b.map(keyFn);
  const ops = myersDiff(keysA, keysB, maxD);
  const out = [];
  let cur = null;
  const flush = () => { if (cur) { out.push(cur); cur = null; } };
  for (const op of ops) {
    if (op.op === 'eq') {
      flush();
      out.push({ type: 'eq', a: a[op.ia], b: b[op.ib], ia: op.ia, ib: op.ib });
    } else if (op.op === 'del') {
      (cur ??= { type: 'diff', d: [], i: [] }).d.push({ item: a[op.ia], idx: op.ia });
    } else {
      (cur ??= { type: 'diff', d: [], i: [] }).i.push({ item: b[op.ib], idx: op.ib });
    }
  }
  flush();
  return out;
}

/**
 * Diff two arrays of PDF tokens (each with `{ t, k?, x, y, w, h }`).
 * Returns `[deletedTokens, insertedTokens, hunks]` where each hunk is `{ d: [...], i: [...] }`.
 */
// Myers keeps one snapshot per edit step, so memory grows with D². Past ~3000 edits a page is
// rewritten anyway and shows as one changed block; the cap keeps the worst page near 36 MB instead of 256 MB.
export const PAGE_MAX_D = 3000;

export function diffTokens(a, b) {
  const hunksRaw = lcsHunks(a, b, x => x.k ?? x.t, PAGE_MAX_D);
  const da = [];
  const db = [];
  const hunks = [];
  for (const h of hunksRaw) {
    if (h.type === 'diff') {
      const d = h.d.map(x => x.item);
      const i = h.i.map(x => x.item);
      da.push(...d);
      db.push(...i);
      hunks.push({ d, i });
    }
  }
  return [da, db, hunks];
}

/**
 * Build inline diff segments for left (original) and right (revised) text strings.
 * Correctly preserves spaces between non-CJK tokens in BOTH 'chars' and 'words' modes.
 * Returns `{ leftSegs: [{ type: 'eq'|'del', text }], rightSegs: [{ type: 'eq'|'ins', text }], notes: [{ d, i }] }`.
 */
export function buildInlineDiffSegments(str1, str2, mode = 'chars', opts = {}) {
  const t1 = tokenizeStr(str1, mode, opts);
  const t2 = tokenizeStr(str2, mode, opts);
  const hunks = lcsHunks(t1, t2, x => x.k);

  const leftSegs = [];
  const rightSegs = [];
  const notes = [];

  const pushSeg = (arr, type, text, spBefore = false) => {
    if (!text) return;
    const prev = arr.at(-1);
    if (prev && (spBefore || needsSpaceBetween(prev.text, text))) {
      if (!/\s$/.test(prev.text) && !/^\s/.test(text)) {
        if (prev.type === 'eq') prev.text += ' ';
        else if (type === 'eq') text = ' ' + text;
        else arr.push({ type: 'eq', text: ' ' });
      }
    }
    const last = arr.at(-1);
    if (last && last.type === type) last.text += text;
    else arr.push({ type, text });
  };

  const joinToks = (items) => {
    let s = '';
    for (let idx = 0; idx < items.length; idx++) {
      const tok = items[idx];
      if (idx > 0 && (tok.sp || needsSpaceBetween(s, tok.t))) s += ' ';
      s += tok.t;
    }
    return s;
  };

  for (const h of hunks) {
    if (h.type === 'eq') {
      pushSeg(leftSegs, 'eq', h.a.t, h.a.sp);
      pushSeg(rightSegs, 'eq', h.b.t, h.b.sp);
    } else {
      const dItems = h.d.map(x => x.item);
      const iItems = h.i.map(x => x.item);
      const dTxt = joinToks(dItems);
      const iTxt = joinToks(iItems);
      if (dTxt) pushSeg(leftSegs, 'del', dTxt, dItems[0]?.sp);
      if (iTxt) pushSeg(rightSegs, 'ins', iTxt, iItems[0]?.sp);
      if (dTxt || iTxt) notes.push({ d: dTxt, i: iTxt });
    }
  }
  return { leftSegs, rightSegs, notes };
}

/**
 * Build character/token bigram set for fast CJK-friendly Jaccard similarity.
 */
export function textBigrams(str) {
  const s = String(str ?? '').normalize('NFKC').replace(HYPHENS, '-').toLowerCase().replace(/\s+/g, ' ').trim();
  const set = new Set();
  if (!s) return set;
  if (s.length < 2) {
    set.add(s);
    return set;
  }
  for (let i = 0; i < s.length - 1; i++) {
    set.add(s.slice(i, i + 2));
  }
  return set;
}

export function jaccardSets(a, b) {
  if (!a.size && !b.size) return 1;
  if (!a.size || !b.size) return 0;
  let hits = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (large.has(x)) hits++;
  return hits / (a.size + b.size - hits);
}

/**
 * Similarity-aware monotone pairing of deleted items `dList` and inserted items `iList`
 * within a single diff hunk. Uses DP to maximize total similarity while keeping order,
 * only pairing items whose similarity >= threshold (or compatible types).
 * Returns an ordered array of `{ kind: 'pair'|'del'|'ins', a?, b? }`.
 */
export function pairHunkItems(dList, iList, simFn, threshold = 0.25) {
  const n = dList.length;
  const m = iList.length;
  if (n === 0) return iList.map(b => ({ kind: 'ins', b }));
  if (m === 0) return dList.map(a => ({ kind: 'del', a }));

  // Past ~2000×2000 the DP tables (two Float64Arrays of n*m, ~64 MB) get too big: pair by position instead.
  if (n * m > 4e6) {
    const out = [];
    const kMax = Math.min(n, m);
    for (let k = 0; k < kMax; k++) {
      if (simFn(dList[k], iList[k]) >= threshold) out.push({ kind: 'pair', a: dList[k], b: iList[k] });
      else { out.push({ kind: 'del', a: dList[k] }); out.push({ kind: 'ins', b: iList[k] }); }
    }
    for (let k = kMax; k < n; k++) out.push({ kind: 'del', a: dList[k] });
    for (let k = kMax; k < m; k++) out.push({ kind: 'ins', b: iList[k] });
    return out;
  }

  const W = m + 1;
  const dp = new Float64Array((n + 1) * W);
  // Small hunks score every pair. Larger ones (e.g. 60-page PDFs) only score pairs near the diagonal,
  // wide enough for the length difference plus local shifts, so similarity calls stay ~O(n·band).
  // ponytail: a block moved further than `band` away shows as delete + insert; widen band if that matters.
  const band = n * m <= 2500 ? Infinity : Math.abs(n - m) + 40;
  const sim = new Float64Array(n * m).fill(-1);
  for (let i = 0; i < n; i++) {
    const center = (i * m) / n;
    const j0 = Math.max(0, Math.ceil(center - band));
    const j1 = Math.min(m - 1, Math.floor(center + band));
    for (let j = j0; j <= j1; j++) {
      sim[i * m + j] = simFn(dList[i], iList[j]);
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      let best = Math.max(dp[(i + 1) * W + j], dp[i * W + (j + 1)]);
      const s = sim[i * m + j];
      if (s >= threshold) {
        const pairScore = s + 0.001 + dp[(i + 1) * W + (j + 1)];
        if (pairScore > best) best = pairScore;
      }
      dp[i * W + j] = best;
    }
  }

  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const s = sim[i * m + j];
    const cur = dp[i * W + j];
    if (s >= threshold && Math.abs(cur - (s + 0.001 + dp[(i + 1) * W + (j + 1)])) < 1e-9) {
      out.push({ kind: 'pair', a: dList[i++], b: iList[j++] });
    } else if (dp[(i + 1) * W + j] >= dp[i * W + (j + 1)]) {
      out.push({ kind: 'del', a: dList[i++] });
    } else {
      out.push({ kind: 'ins', b: iList[j++] });
    }
  }
  while (i < n) out.push({ kind: 'del', a: dList[i++] });
  while (j < m) out.push({ kind: 'ins', b: iList[j++] });
  return out;
}

export function colName(idx) {
  let s = '';
  let n = idx + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/**
 * Compare two tabular row arrays (Excel sheet or Word table).
 * Each row is either an array of strings or `{ text, formula }` objects,
 * OR `{ rowNum, cells: [...] }` (when Excel rows preserve exact 1-based row numbers).
 * Supports `colOffset` (0-based Excel start column), `compareFormulas`, `ignoreNumFormat`, and inline cell diff.
 */
export function diffRows(rawRows1, rawRows2, mode = 'chars', opts = {}) {
  const compareFormulas = opts.compareFormulas ?? true;
  const ignoreNumFormat = opts.ignoreNumFormat ?? false;
  const colOffset = opts.colOffset ?? 0;

  const unwrap = (r, idx) => Array.isArray(r) ? { rowNum: idx + 1, cells: r } : r;
  const rows1 = rawRows1.map(unwrap);
  const rows2 = rawRows2.map(unwrap);

  const cellText = c => typeof c === 'string' ? c : (c?.text ?? '');
  const cellFormula = c => typeof c === 'string' ? '' : (c?.formula ?? '');
  const normCellVal = c => {
    const t = cellText(c);
    const base = ignoreNumFormat ? normNumberStr(t) : t;
    return normText(base, opts);
  };
  const cellKey = c => compareFormulas ? `${normCellVal(c)}\x01${cellFormula(c)}` : normCellVal(c);
  const rowKey = r => r.cells.map(cellKey).join('\x00');

  const hunks = lcsHunks(rows1, rows2, rowKey);
  const outRows = [];
  const notes = [];
  // A loop, not Math.max(...rows): spreading tens of thousands of rows overflows a Worker's smaller stack.
  let maxCols = 1;
  for (const r of rows1) if (r.cells.length > maxCols) maxCols = r.cells.length;
  for (const r of rows2) if (r.cells.length > maxCols) maxCols = r.cells.length;

  const rowSim = (da, ib) => {
    const ca = da.item.cells;
    const cb = ib.item.cells;
    const len = Math.max(ca.length, cb.length);
    if (!len) return 1;
    let score = 0;
    let nonEmpty = 0;
    for (let c = 0; c < len; c++) {
      const a = normCellVal(ca[c]);
      const b = normCellVal(cb[c]);
      if (!a && !b) continue;
      nonEmpty++;
      if (a === b) score += 1;
      else if (a && b) score += jaccardSets(textBigrams(a), textBigrams(b)) * 0.8;
    }
    return nonEmpty ? score / nonEmpty : 0;
  };

  for (const h of hunks) {
    if (h.type === 'eq') {
      outRows.push({
        kind: 'eq',
        r1: h.a.rowNum,
        r2: h.b.rowNum,
        cells: h.a.cells.map(c => ({ kind: 'eq', text: cellText(c) })),
      });
    } else {
      // Use similarity-aware pairing; allow lower threshold (0.2) when rows have same length & shared key column
      const pairedOps = pairHunkItems(h.d, h.i, rowSim, 0.2);
      for (const op of pairedOps) {
        if (op.kind === 'pair') {
          const ra = op.a.item;
          const rb = op.b.item;
          const cells = [];
          const cols = Math.max(ra.cells.length, rb.cells.length);
          maxCols = Math.max(maxCols, cols);
          let rowChanged = false;
          for (let c = 0; c < cols; c++) {
            const v1 = cellText(ra.cells[c]);
            const v2 = cellText(rb.cells[c]);
            const f1 = cellFormula(ra.cells[c]);
            const f2 = cellFormula(rb.cells[c]);
            const valEq = normCellVal(ra.cells[c]) === normCellVal(rb.cells[c]);
            const formulaEq = !compareFormulas || f1 === f2;
            if (valEq && formulaEq) {
              cells.push({ kind: 'eq', text: v2 });
            } else {
              rowChanged = true;
              const dStr = compareFormulas && f1 && v1 !== f1 ? `${v1} (${f1})` : v1;
              const iStr = compareFormulas && f2 && v2 !== f2 ? `${v2} (${f2})` : v2;
              const inline = (dStr.length > 12 || iStr.length > 12)
                ? buildInlineDiffSegments(dStr, iStr, mode, opts)
                : null;
              cells.push({ kind: 'mod', d: dStr, i: iStr, inline });
              notes.push({
                loc: `${colName(colOffset + c)}${rb.rowNum}`,
                type: '修改',
                d: dStr,
                i: iStr,
              });
            }
          }
          outRows.push({ kind: rowChanged ? 'mod' : 'eq', r1: ra.rowNum, r2: rb.rowNum, cells });
        } else if (op.kind === 'del') {
          const ra = op.a.item;
          const txt = ra.cells.map(cellText).filter(Boolean).join(' | ');
          outRows.push({
            kind: 'del',
            r1: ra.rowNum,
            r2: '',
            cells: ra.cells.map(c => ({ kind: 'del', text: cellText(c) })),
          });
          notes.push({ loc: `原第 ${ra.rowNum} 列`, type: '刪除', d: txt, i: '' });
        } else {
          const rb = op.b.item;
          const txt = rb.cells.map(cellText).filter(Boolean).join(' | ');
          outRows.push({
            kind: 'ins',
            r1: '',
            r2: rb.rowNum,
            cells: rb.cells.map(c => ({ kind: 'ins', text: cellText(c) })),
          });
          notes.push({ loc: `修第 ${rb.rowNum} 列`, type: '新增', d: '', i: txt });
        }
      }
    }
  }
  return { rows: outRows, maxCols, colOffset, notes };
}

/**
 * Compare Word / PDF / Plain-text block arrays with similarity-aware pairing
 * (handles interleaved paragraphs and tables without prematurely breaking).
 */
export function compareBlocks(blocks1, blocks2, mode = 'chars', opts = {}) {
  const keyFn = b => b.type === 'table'
    ? 'TBL:' + b.rows.map(r => r.map(c => normText(c, opts)).join('|')).join('\n')
    : 'TXT:' + normText(b.text, { ...opts, ignoreWhitespace: true });

  const hunks = lcsHunks(blocks1, blocks2, keyFn);
  const items = [];
  const notes = [];
  let changes = 0;

  const blockBigrams = b => b.type === 'table'
    ? textBigrams(b.rows.map(r => r.join(' ')).join(' '))
    : textBigrams(b.text);

  const blockSim = (da, ib) => {
    if (da.item.type !== ib.item.type) return -1; // Never pair text with table
    return jaccardSets(blockBigrams(da.item), blockBigrams(ib.item));
  };

  for (const h of hunks) {
    if (h.type === 'eq') {
      items.push({ kind: 'eq', a: h.a, b: h.b, ia: h.ia + 1, ib: h.ib + 1 });
      continue;
    }
    const ops = pairHunkItems(h.d, h.i, blockSim, 0.18);
    for (const op of ops) {
      if (op.kind === 'pair') {
        const b1 = op.a;
        const b2 = op.b;
        if (b1.item.type === 'text') {
          const loc = `段落 ${b1.idx + 1} ↔ ${b2.idx + 1}`;
          const inl = buildInlineDiffSegments(b1.item.text, b2.item.text, mode, opts);
          if (!inl.notes.length) {
            items.push({ kind: 'eq', a: b1.item, b: b2.item, ia: b1.idx + 1, ib: b2.idx + 1 });
          } else {
            items.push({ kind: 'mod-text', a: b1.item, b: b2.item, ia: b1.idx + 1, ib: b2.idx + 1, inl });
            for (const n of inl.notes) {
              notes.push({
                loc,
                type: n.d && n.i ? '修改' : n.d ? '刪除' : '新增',
                d: n.d,
                i: n.i,
              });
            }
            changes++;
          }
        } else {
          const tblDiff = diffRows(b1.item.rows, b2.item.rows, mode, { ...opts, compareFormulas: false });
          if (!tblDiff.notes.length) {
            items.push({ kind: 'eq', a: b1.item, b: b2.item, ia: b1.idx + 1, ib: b2.idx + 1 });
          } else {
            items.push({ kind: 'mod-table', a: b1.item, b: b2.item, ia: b1.idx + 1, ib: b2.idx + 1, tblDiff });
            for (const n of tblDiff.notes) {
              notes.push({ loc: `表格 #${b1.idx + 1} (${n.loc})`, type: n.type, d: n.d, i: n.i });
            }
            changes++;
          }
        }
      } else if (op.kind === 'del') {
        const b1 = op.a;
        const txt = b1.item.type === 'table'
          ? '[表格] ' + b1.item.rows.map(r => r.join(' | ')).join(' / ')
          : b1.item.text;
        items.push({ kind: 'del', a: b1.item, ia: b1.idx + 1 });
        notes.push({ loc: `原段落 ${b1.idx + 1}`, type: '刪除', d: txt, i: '' });
        changes++;
      } else {
        const b2 = op.b;
        const txt = b2.item.type === 'table'
          ? '[表格] ' + b2.item.rows.map(r => r.join(' | ')).join(' / ')
          : b2.item.text;
        items.push({ kind: 'ins', b: b2.item, ib: b2.idx + 1 });
        notes.push({ loc: `修段落 ${b2.idx + 1}`, type: '新增', d: '', i: txt });
        changes++;
      }
    }
  }
  return { items, notes, changes };
}

/**
 * Auto-detect best global start-page offset between two PDFs using CJK-friendly bigrams.
 */
export function findBestPageOffset(setsA, setsB) {
  let best = { hits: 0, sum: 0, d: 0 };
  let zero = best;
  for (let d = -(setsB.length - 1); d < setsA.length; d++) {
    let hits = 0;
    let sum = 0;
    for (let i = Math.max(0, d); i < setsA.length && i - d < setsB.length; i++) {
      const j = jaccardSets(setsA[i], setsB[i - d]);
      sum += j;
      if (j > 0.55) hits++;
    }
    if (hits > best.hits || (hits === best.hits && sum > best.sum)) best = { hits, sum, d };
    if (d === 0) zero = { hits, sum, d };
  }
  // An offset skips the other file's leading pages. That is right for a cover page that matches nothing,
  // wrong when a page inserted mid-document only makes the shifted tail line up better.
  const skipped = best.d > 0 ? setsA.slice(0, best.d) : setsB.slice(0, -best.d);
  const other = best.d > 0 ? setsB : setsA;
  if (skipped.some(s => other.some(o => jaccardSets(s, o) > 0.55))) return zero;
  return best;
}

/**
 * Page-level monotone alignment (handles inserted/deleted pages in the middle of a PDF!).
 * `setsA` and `setsB` are arrays of bigram Sets starting from `startA` and `startB` (1-based).
 * Returns an array of `{ a: pageNum | null, b: pageNum | null }`.
 */
export function alignPages(setsA, setsB, startA = 1, startB = 1, threshold = 0.25) {
  const n = setsA.length;
  const m = setsB.length;
  if (!n && !m) return [];
  if (!n) return setsB.map((_, j) => ({ a: null, b: startB + j }));
  if (!m) return setsA.map((_, i) => ({ a: startA + i, b: null }));

  // If both PDFs are pure image/scan (mostly empty sets), fall back to 1-to-1 alignment
  const nonEmptyA = setsA.filter(s => s.size > 0).length;
  const nonEmptyB = setsB.filter(s => s.size > 0).length;
  if (nonEmptyA === 0 && nonEmptyB === 0) {
    const total = Math.max(n, m);
    const out = [];
    for (let k = 0; k < total; k++) {
      out.push({ a: k < n ? startA + k : null, b: k < m ? startB + k : null });
    }
    return out;
  }

  const listA = setsA.map((set, idx) => ({ set, page: startA + idx }));
  const listB = setsB.map((set, idx) => ({ set, page: startB + idx }));
  const ops = pairHunkItems(
    listA,
    listB,
    (x, y) => {
      if (!x.set.size && !y.set.size) return 0.5; // Pair adjacent scan pages together
      return jaccardSets(x.set, y.set);
    },
    threshold
  );

  // Merge adjacent single del + ins that represent a heavily rewritten page (same position)
  // only when page counts match locally, to avoid unnecessary 2-row noise when user changed 1 page completely
  const out = [];
  for (let i = 0; i < ops.length; i++) {
    const cur = ops[i];
    const next = ops[i + 1];
    if (cur.kind === 'del' && next?.kind === 'ins' && (i + 2 >= ops.length || ops[i + 2].kind === 'pair')) {
      out.push({ a: cur.a.page, b: next.b.page });
      i++;
    } else if (cur.kind === 'pair') {
      out.push({ a: cur.a.page, b: cur.b.page });
    } else if (cur.kind === 'del') {
      out.push({ a: cur.a.page, b: null });
    } else {
      out.push({ a: null, b: cur.b.page });
    }
  }
  return out;
}

/**
 * Pixel diff on raw RGBA buffers with configurable per-channel tolerance (0..255).
 * Mutates p1 and p2 in place to highlight differing pixels in red, and returns `{ count, comparedPixels }`.
 */
export function pixelDiffBuffers(p1, p2, W, H, [t, b, l, r], tolerance = 0) {
  const y0 = Math.max(0, Math.ceil(t));
  const y1 = Math.max(y0, Math.min(H, Math.floor(H - b)));
  const x0 = Math.max(0, Math.ceil(l));
  const x1 = Math.max(x0, Math.min(W, Math.floor(W - r)));
  const comparedPixels = Math.max(0, (x1 - x0) * (y1 - y0));
  let count = 0;

  for (let y = y0; y < y1; y++) {
    const rowOff = y * W;
    for (let x = x0; x < x1; x++) {
      const k = (rowOff + x) * 4;
      const diff = tolerance === 0
        ? (p1[k] !== p2[k] || p1[k + 1] !== p2[k + 1] || p1[k + 2] !== p2[k + 2] || p1[k + 3] !== p2[k + 3])
        : (Math.abs(p1[k] - p2[k]) > tolerance
          || Math.abs(p1[k + 1] - p2[k + 1]) > tolerance
          || Math.abs(p1[k + 2] - p2[k + 2]) > tolerance
          || Math.abs(p1[k + 3] - p2[k + 3]) > tolerance);
      if (diff) {
        count++;
        p1[k] = p2[k] = 255;
        p1[k + 1] = p2[k + 1] = 0;
        p1[k + 2] = p2[k + 2] = 0;
        p1[k + 3] = p2[k + 3] = 255;
      }
    }
  }
  return { count, comparedPixels };
}

/**
 * CSV cell escaping with formula-injection protection (OWASP).
 * Neutralizes leading =, +, @, tab, CR, and leading - when not a plain negative number.
 */
export function csvEscape(v) {
  let s = String(v ?? '');
  if (/^[=+@\t\r]/.test(s) || (/^-/.test(s) && !/^-\d+(?:,\d{3})*(?:\.\d+)?%?$/.test(s))) {
    s = "'" + s;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

export function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Decode CSV bytes safely: try strict UTF-8 first (with/without BOM), then fall back to Big5 (common in Taiwan).
 */
export function decodeCsvBytes(uint8) {
  // Strip UTF-8 BOM if present
  let bytes = uint8;
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    bytes = bytes.subarray(3);
    return new TextDecoder('utf-8').decode(bytes);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('big5').decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
}

export function alignSheetColumns(sheetA, sheetB) {
  const offA = sheetA?.colOffset ?? 0;
  const offB = sheetB?.colOffset ?? 0;
  const colOffset = Math.min(offA, offB);
  const pad = (rows, diff) => {
    if (diff <= 0) return rows;
    const prefix = Array.from({ length: diff }, () => ({ text: '', formula: '' }));
    return rows.map(r => Array.isArray(r) ? [...prefix, ...r] : { ...r, cells: [...prefix, ...r.cells] });
  };
  return {
    rows1: pad(sheetA?.rows ?? [], offA - colOffset),
    rows2: pad(sheetB?.rows ?? [], offB - colOffset),
    colOffset,
  };
}

/**
 * Classify a PDF page pair in "combined" (綜合) mode:
 * - Text changed -> 'text'
 * - Same text + pixel diff -> 'layout' (formatting/font/position only)
 * - No text layer + pixel diff -> 'scan' (scan/image page layout differs)
 * - No text diff & no pixel diff -> null (identical)
 */
export function classifyCombinedPage({ hasTextDiff, noText, pxSummary }) {
  if (hasTextDiff) return { cat: 'text', msg: null };
  if (!pxSummary) return null;
  if (noText) return { cat: 'scan', msg: `抽不到文字（可能是掃描頁），版面${pxSummary}` };
  return { cat: 'layout', msg: `文字相同，只有版面不同：${pxSummary}` };
}

export function formatCombinedSummary(total, differ, cats) {
  return `${total} 組頁面：文字有改 ${cats.text}、只有版面改 ${cats.layout}${cats.scan ? `、無文字頁版面不同 ${cats.scan}` : ''}、相同 ${total - differ}`;
}

export function matchSheets(wb1, wb2) {
  const s1 = wb1.sheets;
  const s2 = wb2.sheets;
  if (s1.length === 1 && s2.length === 1 && s1[0].name !== s2[0].name) {
    return [{ name: `${s1[0].name} ↔ ${s2[0].name}`, a: s1[0], b: s2[0], renamed: true }];
  }
  const map2 = new Map(s2.map(s => [s.name, s]));
  const used = new Set();
  const pairs = [];
  for (const a of s1) {
    const b = map2.get(a.name) ?? null;
    if (b) used.add(b.name);
    pairs.push({ name: a.name, a, b });
  }
  for (const b of s2) {
    if (!used.has(b.name)) pairs.push({ name: b.name, a: null, b });
  }
  return pairs;
}
