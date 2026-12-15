import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_OPTIONS,
  normText,
  normNumberStr,
  tokenKey,
  tokenizeStr,
  joinText,
  tokensToText,
  needsSpaceBetween,
  myersDiff,
  lcsHunks,
  diffTokens,
  buildInlineDiffSegments,
  textBigrams,
  jaccardSets,
  pairHunkItems,
  colName,
  diffRows,
  compareBlocks,
  findBestPageOffset,
  alignPages,
  alignSheetColumns,
  classifyCombinedPage,
  formatCombinedSummary,
  matchSheets,
  pixelDiffBuffers,
  csvEscape,
  escapeHtml,
  decodeCsvBytes,
} from '../js/diff-core.js';

// ---- Normalization & Tokenization ----

test('normText applies NFKC, hyphen folding, ignoreCase, ignorePunct, and ignoreWhitespace', () => {
  assert.equal(normText('ＡＢＣ－１２３'), 'ABC-123');
  assert.equal(normText('Hello, World!', { ignoreCase: true, ignorePunct: true }), 'hello world');
  assert.equal(normText('  a \t b \n c  ', { ignoreWhitespace: true }), 'abc');
  assert.equal(DEFAULT_OPTIONS.compareFormulas, true);
  assert.equal(DEFAULT_OPTIONS.smartPageAlign, true);
});

test('normNumberStr normalizes currency, commas, decimals, and percentages while preserving non-numbers', () => {
  assert.equal(normNumberStr('1,200.00'), '1200');
  assert.equal(normNumberStr('$1,250.50'), '1250.5');
  assert.equal(normNumberStr('-3,000.00'), '-3000');
  assert.equal(normNumberStr('12.50%'), '12.5%');
  assert.equal(normNumberStr('ABC-123'), 'ABC-123');
  assert.equal(normNumberStr(''), '');
  // NT$ / US$ prefixes, accounting negatives, and digits beyond float precision
  assert.equal(normNumberStr('NT$1,000'), '1000');
  assert.equal(normNumberStr('US$ 2,500.10'), '2500.1');
  assert.equal(normNumberStr('(1,234)'), '-1234');
  assert.equal(normNumberStr('(1,234.50)'), normNumberStr('-1234.5'));
  assert.notEqual(normNumberStr('12345678901234567'), normNumberStr('12345678901234568'));
  assert.equal(normNumberStr('0012'), '12');
  assert.equal(normNumberStr('-0.00'), '0');
  assert.equal(normNumberStr('(12'), '(12');
  assert.equal(normNumberStr('NT'), 'NT');
});

test('tokenizeStr handles chars vs words modes, CJK runs, and ignorePunct filtering', () => {
  const chars = tokenizeStr('共 1,200 元!', 'chars', { ignorePunct: true });
  assert.deepEqual(chars.map(x => x.t), ['共', '1,200', '元']);
  assert.equal(chars[1].k, '1200'); // comma stripped in key when ignorePunct is true

  const words = tokenizeStr('Hello World', 'words', { ignoreCase: true });
  assert.deepEqual(words.map(x => x.k), ['hello', 'world']);
  assert.equal(tokenKey('Ａ—Ｂ', { ignoreCase: true }), 'a-b');
});

test('joinText, tokensToText, and needsSpaceBetween keep CJK tight and Latin spaced', () => {
  assert.equal(joinText('你好', '世界'), '你好世界');
  assert.equal(joinText('Hello', 'World'), 'Hello World');
  assert.equal(joinText('共', '100'), '共100');
  assert.equal(tokensToText([{ t: 'Total' }, { t: 'cost' }, { t: '合' }, { t: '計' }]), 'Total cost合計');
  assert.equal(needsSpaceBetween('foo', 'bar'), true);
  assert.equal(needsSpaceBetween('中', 'bar'), false);
  assert.equal(needsSpaceBetween('foo ', 'bar'), false);
});

// ---- Myers Diff & Hunks ----

test('myersDiff handles empty inputs, identical inputs, edits, and scales cleanly to 5000+ tokens', () => {
  assert.deepEqual(myersDiff([], []), []);
  assert.equal(myersDiff([], ['a', 'b']).filter(o => o.op === 'ins').length, 2);
  assert.equal(myersDiff(['a', 'b'], []).filter(o => o.op === 'del').length, 2);
  assert.equal(myersDiff(['x', 'y'], ['x', 'y']).every(o => o.op === 'eq'), true);

  const n = 5000;
  const a = Array.from({ length: n }, (_, i) => `tok${i}`);
  const b = a.slice();
  b[100] = 'CHANGED_100';
  b.splice(2500, 0, 'INSERTED_A', 'INSERTED_B');
  b.splice(4000, 1);

  const t0 = performance.now();
  const ops = myersDiff(a, b);
  const dt = performance.now() - t0;

  assert.ok(dt < 500, `Expected Myers diff < 500ms, got ${dt.toFixed(1)}ms`);
  assert.equal(ops.filter(o => o.op === 'del').length, 2);
  assert.equal(ops.filter(o => o.op === 'ins').length, 3);
});

test('myersDiff falls back safely without crashing when edit distance exceeds maxD', () => {
  const a = ['a1', 'a2', 'a3', 'a4', 'a5'];
  const b = ['b1', 'b2', 'b3', 'b4', 'b5'];
  const ops = myersDiff(a, b, 2);
  assert.equal(ops.filter(o => o.op === 'del').length, 5);
  assert.equal(ops.filter(o => o.op === 'ins').length, 5);
});

test('lcsHunks and diffTokens group consecutive edits with bounding boxes intact', () => {
  const hunks = lcsHunks(['a', 'b', 'c', 'd'], ['a', 'x', 'y', 'd']);
  assert.equal(hunks.length, 3);
  assert.equal(hunks[1].type, 'diff');

  const t1 = [{ t: '總', k: '總', x: 0 }, { t: '計', k: '計', x: 10 }, { t: '100', k: '100', x: 20 }];
  const t2 = [{ t: '總', k: '總', x: 0 }, { t: '計', k: '計', x: 10 }, { t: '200', k: '200', x: 20 }];
  const [da, db, tokHunks] = diffTokens(t1, t2);
  assert.equal(da.length, 1);
  assert.equal(da[0].t, '100');
  assert.equal(db.length, 1);
  assert.equal(db[0].t, '200');
  assert.equal(tokHunks.length, 1);
});

// ---- Inline Diff ----

test('buildInlineDiffSegments preserves spaces between English words in default chars mode and words mode', () => {
  const res = buildInlineDiffSegments('Total cost is 100 USD 合計', 'Total cost is 200 USD 合計', 'chars');
  assert.equal(res.leftSegs.map(s => s.text).join(''), 'Total cost is 100 USD 合計');
  assert.equal(res.rightSegs.map(s => s.text).join(''), 'Total cost is 200 USD 合計');
  assert.deepEqual(res.notes, [{ d: '100', i: '200' }]);

  const resW = buildInlineDiffSegments('alpha beta gamma', 'alpha delta gamma', 'words');
  assert.equal(resW.leftSegs.map(s => s.text).join(''), 'alpha beta gamma');
  assert.equal(resW.rightSegs.map(s => s.text).join(''), 'alpha delta gamma');
});

test('buildInlineDiffSegments respects ignoreCase and ignorePunct options', () => {
  const res = buildInlineDiffSegments('Hello, World!', 'hello world', 'chars', {
    ignoreCase: true,
    ignorePunct: true,
  });
  assert.equal(res.notes.length, 0);
});

// ---- Similarity & Pairing ----

test('textBigrams, jaccardSets, and pairHunkItems align similar items monotonically', () => {
  assert.equal(jaccardSets(new Set(), new Set()), 1);
  assert.equal(jaccardSets(textBigrams('A'), textBigrams('')), 0);
  assert.ok(jaccardSets(textBigrams('合約條款第一條'), textBigrams('合約條款第二條')) >= 0.5);

  const ops = pairHunkItems(
    ['apple pie', 'banana bread'],
    ['cherry tart', 'apple pie!', 'banana bread!'],
    (a, b) => jaccardSets(textBigrams(a), textBigrams(b)),
    0.4
  );
  assert.deepEqual(ops.map(o => o.kind), ['ins', 'pair', 'pair']);
});

// ---- Tabular / Excel Diff ----

test('colName converts 0-based indices including multi-letter Excel columns', () => {
  assert.equal(colName(0), 'A');
  assert.equal(colName(25), 'Z');
  assert.equal(colName(26), 'AA');
  assert.equal(colName(27), 'AB');
  assert.equal(colName(701), 'ZZ');
});

test('diffRows detects formula-only changes even when displayed value is identical', () => {
  const r1 = [{ rowNum: 2, cells: [{ text: '合計', formula: '' }, { text: '12,000', formula: '=SUM(B2:B5)' }] }];
  const r2 = [{ rowNum: 2, cells: [{ text: '合計', formula: '' }, { text: '12,000', formula: '' }] }];

  const withFormula = diffRows(r1, r2, 'chars', { compareFormulas: true, colOffset: 0 });
  assert.equal(withFormula.notes.length, 1);
  assert.equal(withFormula.notes[0].loc, 'B2');
  assert.match(withFormula.notes[0].d, /=SUM\(B2:B5\)/);

  const withoutFormula = diffRows(r1, r2, 'chars', { compareFormulas: false, colOffset: 0 });
  assert.equal(withoutFormula.notes.length, 0);
});

test('diffRows preserves non-A1 coordinates, aligns mismatched colOffsets, handles ignoreNumFormat & long inline cells', () => {
  const s1 = { colOffset: 1, rows: [{ rowNum: 3, cells: [{ text: '1,200.00', formula: '' }, { text: '這是一段超過十二個字的舊備註內容說明', formula: '' }] }] };
  const s2 = { colOffset: 0, rows: [{ rowNum: 3, cells: [{ text: '新增欄', formula: '' }, { text: '1200', formula: '' }, { text: '這是一段超過十二個字的新備註內容說明', formula: '' }] }] };
  const { rows1, rows2, colOffset } = alignSheetColumns(s1, s2);
  assert.equal(colOffset, 0);

  const strict = diffRows(rows1, rows2, 'chars', { colOffset, ignoreNumFormat: false });
  assert.ok(strict.notes.some(n => n.loc === 'B3'));
  const longCell = strict.rows[0].cells[2];
  assert.equal(longCell.kind, 'mod');
  assert.ok(longCell.inline, 'Long modified cell should include inline diff segments');

  const loose = diffRows(rows1, rows2, 'chars', { colOffset, ignoreNumFormat: true });
  assert.ok(!loose.notes.some(n => n.loc === 'B3'), 'B3 1,200.00 vs 1200 should be equal under ignoreNumFormat');
});

test('diffRows similarity-aware pairing handles row insertion above modified row and pure row deletion', () => {
  const r1 = [
    ['項目', '預算', '備註'],
    ['伺服器租用', '50000', 'AWS'],
    ['舊系統維護', '10000', '年底下線'],
  ];
  const r2 = [
    ['項目', '預算', '備註'],
    ['新購設備', '30000', '筆電'],
    ['伺服器租用', '55000', 'AWS'],
  ];
  const res = diffRows(r1, r2, 'chars');
  const types = res.notes.map(n => `${n.type}:${n.loc}`);
  assert.ok(types.some(t => t.startsWith('新增:')));
  assert.ok(types.includes('修改:B3'));
  assert.ok(types.some(t => t.startsWith('刪除:')));
});

test('matchSheets handles single renamed sheet and multi-sheet additions/deletions', () => {
  const single = matchSheets(
    { sheets: [{ name: 'Sheet1', rows: [] }] },
    { sheets: [{ name: '2026預算', rows: [] }] }
  );
  assert.equal(single.length, 1);
  assert.equal(single[0].renamed, true);

  const multi = matchSheets(
    { sheets: [{ name: 'A', rows: [] }, { name: 'Old', rows: [] }] },
    { sheets: [{ name: 'A', rows: [] }, { name: 'New', rows: [] }] }
  );
  assert.equal(multi.length, 3);
  assert.equal(multi.find(p => p.name === 'Old').b, null);
  assert.equal(multi.find(p => p.name === 'New').a, null);
});

// ---- Document Block Comparison ----

test('compareBlocks handles interleaved text and table in one hunk without breaking pairing', () => {
  const b1 = [
    { type: 'table', rows: [['品項', '金額'], ['A', '100']] },
    { type: 'text', tag: 'p', text: '本合約有效期為一年。' },
  ];
  const b2 = [
    { type: 'text', tag: 'p', text: '以下為修訂後附表：' },
    { type: 'table', rows: [['品項', '金額'], ['A', '200']] },
    { type: 'text', tag: 'p', text: '本合約有效期為二年。' },
  ];
  const res = compareBlocks(b1, b2, 'chars');
  assert.deepEqual(res.items.map(it => it.kind), ['ins', 'mod-table', 'mod-text']);
  assert.equal(res.changes, 3);
});

test('compareBlocks reports zero changes when blocks match under ignoreCase/ignorePunct', () => {
  const b1 = [{ type: 'text', tag: 'p', text: 'Agreement: Section 1.' }];
  const b2 = [{ type: 'text', tag: 'p', text: 'agreement section 1' }];
  const res = compareBlocks(b1, b2, 'chars', { ignoreCase: true, ignorePunct: true });
  assert.equal(res.changes, 0);
  assert.equal(res.notes.length, 0);
});

// ---- Page Alignment ----

test('CJK auto-align and page-level LCS handle leading cover, middle insertion, and pure scan PDFs', () => {
  const pagesA = [
    '第一章總則本辦法依據公司法規定訂定之',
    '第二章財務管理年度預算應於十月底前提出',
    '第三章稽核制度內部稽核應定期向董事會報告',
    '第四章附則本辦法經董事會通過後實施',
  ].map(textBigrams);

  const pagesB = [
    '第一章總則本辦法依據公司法規定訂定之',
    '第二章財務管理年度預算應於十一月底前提出',
    '附件一新增採購授權核決權限表全新頁面內容',
    '第三章稽核制度內部稽核應定期向董事會報告',
    '第四章附則本辦法經董事會通過後實施',
  ].map(textBigrams);

  const pagesWithCover = [textBigrams('封面頁二零二六年新版文件封面標題'), ...pagesA];
  assert.equal(findBestPageOffset(pagesA, pagesWithCover).d, -1);

  assert.deepEqual(alignPages(pagesA, pagesB, 1, 1), [
    { a: 1, b: 1 },
    { a: 2, b: 2 },
    { a: null, b: 3 },
    { a: 3, b: 4 },
    { a: 4, b: 5 },
  ]);

  // Pure scan PDFs (empty text sets) fall back cleanly to 1-to-1 alignment
  const scanPairs = alignPages([new Set(), new Set()], [new Set(), new Set(), new Set()], 1, 1);
  assert.deepEqual(scanPairs, [{ a: 1, b: 1 }, { a: 2, b: 2 }, { a: null, b: 3 }]);
});

test('alignPages and compareBlocks still find an inserted page / paragraph past 50 items', () => {
  // Every page is distinct; revised has one new page after page 5.
  const words = '營收 支出 淨利 預算 計畫 執行 單位 年度 經費 補助 人事 業務 設備 投資 資產 負債'.split(' ');
  const pageText = i => Array.from({ length: 80 }, (_, k) => words[(i * 7 + k * 3 + (k * i) % 5) % 16] + ((i * 31 + k) % 97)).join(' ');
  const A = Array.from({ length: 60 }, (_, i) => pageText(i));
  const B = [...A.slice(0, 5), '附錄說明 全新插入的一頁', ...A.slice(5)];
  // The tail lines up better shifted by one, but page 1 has a twin: no start-page offset.
  assert.equal(findBestPageOffset(A.map(textBigrams), B.map(textBigrams)).d, 0);
  const pairs = alignPages(A.map(textBigrams), B.map(textBigrams), 1, 1);
  assert.equal(pairs.length, 61);
  assert.deepEqual(pairs[5], { a: null, b: 6 });
  assert.ok(pairs.every(p => !p.a || p.b === (p.a <= 5 ? p.a : p.a + 1)), 'every original page pairs with its shifted twin');

  // A term renamed in all 60 paragraphs plus one new clause: 60 edits + 1 insert, nothing mis-paired.
  const paras = Array.from({ length: 60 }, (_, i) => `第${i + 1}條 甲方應於期限內完成第${i + 1}項工作並${words[i % 16]}${i * 13}元。`);
  const b1 = paras.map(text => ({ type: 'text', tag: 'p', text }));
  const b2 = [...paras.slice(0, 3), '新增條款：乙方得隨時查核。', ...paras.slice(3)]
    .map(t => ({ type: 'text', tag: 'p', text: t.replace('甲方', '委託人') }));
  const res = compareBlocks(b1, b2, 'chars', {});
  assert.equal(res.notes.length, 61);
  assert.ok(res.items.filter(it => it.kind === 'mod-text').every(it => it.ia === (it.ib <= 3 ? it.ib : it.ib - 1)));
});

// ---- Pixel Diff & Security Utilities ----

test('pixelDiffBuffers honors tolerance, marks differing pixels red, and excludes margins from comparedPixels', () => {
  const W = 10, H = 10;
  const p1 = new Uint8ClampedArray(W * H * 4).fill(200);
  const p2 = new Uint8ClampedArray(W * H * 4).fill(200);
  const k = (5 * W + 5) * 4;
  p2[k] = 205; // +5 channel jitter
  p2[0] = 0;   // inside top-left margin

  const rTol = pixelDiffBuffers(p1.slice(), p2.slice(), W, H, [2, 2, 2, 2], 10);
  assert.equal(rTol.comparedPixels, 36);
  assert.equal(rTol.count, 0);

  const copy1 = p1.slice();
  const copy2 = p2.slice();
  const rStrict = pixelDiffBuffers(copy1, copy2, W, H, [2, 2, 2, 2], 0);
  assert.equal(rStrict.count, 1);
  assert.deepEqual([copy1[k], copy1[k + 1], copy1[k + 2], copy1[k + 3]], [255, 0, 0, 255]);
});

test('csvEscape blocks formula injection while keeping negative numbers intact', () => {
  assert.equal(csvEscape('=SUM(A1:A2)'), `"'=SUM(A1:A2)"`);
  assert.equal(csvEscape('+1+1'), `"'+1+1"`);
  assert.equal(csvEscape('@cmd'), `"'@cmd"`);
  assert.equal(csvEscape('-cmd|calc'), `"'-cmd|calc"`);
  assert.equal(csvEscape('-12,345.67'), `"-12,345.67"`);
  assert.equal(csvEscape('say "hi"'), '"say ""hi"""');
});

test('escapeHtml and decodeCsvBytes handle HTML entities, UTF-8 BOM, UTF-8, and Big5', () => {
  assert.equal(escapeHtml(`<a href="x">&'</a>`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');

  const utf8 = new TextEncoder().encode('部門,金額\n研發部,100');
  assert.equal(decodeCsvBytes(utf8), '部門,金額\n研發部,100');
  assert.equal(decodeCsvBytes(new Uint8Array([0xEF, 0xBB, 0xBF, ...utf8])), '部門,金額\n研發部,100');
  assert.equal(decodeCsvBytes(new Uint8Array([0xA4, 0xA4, 0xA4, 0xE5])), '中文');
});

test('diffRows handles sheets too large to spread into Math.max (Worker stack overflow)', () => {
  const mk = () => Array.from({ length: 120000 }, (_, i) => ({ rowNum: i + 1, cells: [{ text: 'r' + i, formula: '' }, { text: String(i), formula: '' }] }));
  const rows2 = mk();
  rows2[100000].cells[1].text = 'changed';
  const res = diffRows(mk(), rows2);
  assert.equal(res.notes.length, 1);
  assert.equal(res.notes[0].loc, 'B100001');
});

test('diffTokens caps Myers on fully rewritten pages and reports one changed block', () => {
  const page = p => Array.from({ length: 4000 }, (_, i) => ({ t: p + i, k: p + i }));
  const [da, db, hunks] = diffTokens(page('a'), page('b'));
  assert.equal(hunks.length, 1);
  assert.equal(da.length, 4000);
  assert.equal(db.length, 4000);
});

test('classifyCombinedPage and formatCombinedSummary classify text/layout/scan/same pages accurately', () => {
  assert.deepEqual(classifyCombinedPage({ hasTextDiff: true, noText: false, pxSummary: null }), { cat: 'text', msg: null });
  assert.equal(classifyCombinedPage({ hasTextDiff: false, noText: false, pxSummary: null }), null);
  assert.equal(classifyCombinedPage({ hasTextDiff: false, noText: true, pxSummary: null }), null);

  const layout = classifyCombinedPage({ hasTextDiff: false, noText: false, pxSummary: '500 個像素不同（0.12%）' });
  assert.equal(layout.cat, 'layout');
  assert.equal(layout.msg, '文字相同，只有版面不同：500 個像素不同（0.12%）');

  const scan = classifyCombinedPage({ hasTextDiff: false, noText: true, pxSummary: '1,200 個像素不同（0.30%）' });
  assert.equal(scan.cat, 'scan');
  assert.equal(scan.msg, '抽不到文字（可能是掃描頁），版面1,200 個像素不同（0.30%）');

  assert.equal(
    formatCombinedSummary(10, 4, { text: 2, layout: 2, scan: 0 }),
    '10 組頁面：文字有改 2、只有版面改 2、相同 6'
  );
  assert.equal(
    formatCombinedSummary(10, 5, { text: 2, layout: 2, scan: 1 }),
    '10 組頁面：文字有改 2、只有版面改 2、無文字頁版面不同 1、相同 5'
  );
});
