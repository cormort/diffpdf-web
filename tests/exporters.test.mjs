import test from 'node:test';
import assert from 'node:assert/strict';

import {
  noteText,
  noteKind,
  buildExportTable,
  computeStats,
  buildHtmlReport,
  exportCsv,
  exportXlsx,
  exportHtml,
  exportPdf,
} from '../js/exporters.js';
import { escapeHtml } from '../js/diff-core.js';

// Helper to stub minimal browser globals (document, window, URL) for download & canvas tests
function withDomStubs(fn) {
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;

  const downloads = [];
  const drawnTexts = [];

  globalThis.window = {};
  URL.createObjectURL = (blob) => {
    downloads.push({ blob });
    return 'blob:stub';
  };
  URL.revokeObjectURL = () => {};
  globalThis.document = {
    createElement(tag) {
      if (tag === 'a') {
        return {
          href: '',
          download: '',
          click() {
            if (downloads.length) downloads.at(-1).filename = this.download;
          },
        };
      }
      if (tag === 'canvas') {
        return {
          width: 100,
          height: 100,
          getContext() {
            return {
              font: '',
              fillStyle: '',
              strokeStyle: '',
              textBaseline: '',
              textAlign: '',
              fillRect() {},
              drawImage() {},
              beginPath() {},
              moveTo() {},
              lineTo() {},
              stroke() {},
              measureText(t) { return { width: String(t).length * 10 }; },
              fillText(t) { drawnTexts.push(String(t)); },
            };
          },
          toDataURL() { return 'data:image/jpeg;base64,AAAA'; },
        };
      }
      return {};
    },
  };

  return Promise.resolve()
    .then(() => fn({ downloads, drawnTexts }))
    .finally(() => {
      globalThis.document = origDoc;
      globalThis.window = origWin;
      URL.createObjectURL = origCreateObj;
      URL.revokeObjectURL = origRevokeObj;
    });
}

test('noteText and noteKind format modifications, insertions, deletions, and info messages', () => {
  assert.equal(noteText({ d: '100', i: '200' }), '「100」→「200」');
  assert.equal(noteText({ d: '舊文', i: '' }), '刪除「舊文」');
  assert.equal(noteText({ d: '', i: '新文' }), '新增「新文」');
  assert.equal(noteText({ msg: '無此頁' }), '無此頁');

  assert.equal(noteKind({ d: 'a', i: 'b' }), '修改');
  assert.equal(noteKind({ d: 'a', i: '' }), '刪除');
  assert.equal(noteKind({ d: '', i: 'b' }), '新增');
  assert.equal(noteKind({ msg: '說明' }), '說明');
});

test('buildExportTable supports pdf (full untruncated allNotes), excel, and docx/text formats', () => {
  const allNotes = Array.from({ length: 120 }, (_, i) => ({ d: `old${i}`, i: `new${i}` }));
  const pdfTbl = buildExportTable({
    currentFormat: 'pdf',
    results: [{ a: 1, b: 2, notes: allNotes.slice(0, 100), allNotes }],
    exportEntries: [],
  });
  assert.deepEqual(pdfTbl.headers, ['原版頁碼', '修正版頁碼', '類型', '原版內容', '修正版內容']);
  assert.equal(pdfTbl.rows.length, 120);

  const excelTbl = buildExportTable({
    currentFormat: 'excel',
    results: [],
    exportEntries: [{ sheet: '預算', loc: 'B3', type: '修改', d: '100', i: '200' }],
  });
  assert.deepEqual(excelTbl.headers, ['工作表', '儲存格 / 列', '類型', '原版內容', '修正版內容']);
  assert.equal(excelTbl.rows[0][0], '預算');

  const docTbl = buildExportTable({
    currentFormat: 'docx',
    results: [],
    exportEntries: [{ loc: '段落 1 ↔ 1', type: '新增', d: '', i: '條文' }],
  });
  assert.deepEqual(docTbl.headers, ['位置', '類型', '原版內容', '修正版內容']);
  const stats = computeStats(docTbl.rows, 1);
  assert.deepEqual(stats, { total: 1, mod: 0, ins: 1, del: 0, info: 0 });
});

test('exportCsv generates UTF-8 BOM CSV with formula-injection neutralization', async () => {
  await withDomStubs(async ({ downloads }) => {
    exportCsv({
      currentFormat: 'excel',
      results: [],
      exportEntries: [{ sheet: 'S1', loc: 'A1', type: '修改', d: '=CMD()', i: '-100' }],
    });
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].filename, 'diffpdf-差異清單.csv');
    const raw = new Uint8Array(await downloads[0].blob.arrayBuffer());
    assert.deepEqual([...raw.slice(0, 3)], [0xEF, 0xBB, 0xBF], 'Must begin with UTF-8 BOM bytes');
    const text = await downloads[0].blob.text();
    assert.ok(text.includes(`"'=CMD()"`), 'Leading = must be neutralized');
    assert.ok(text.includes(`"-100"`), 'Plain negative number remains intact');
  });
});

test('exportXlsx creates Summary + Details sheets, neutralizes formulas to string cells, and throws if XLSX missing', async () => {
  await withDomStubs(async ({ downloads }) => {
    assert.throws(() => exportXlsx({ currentFormat: 'docx', results: [], exportEntries: [] }), /SheetJS/);

    const appended = [];
    globalThis.window.XLSX = {
      utils: {
        book_new: () => ({ SheetNames: [], Sheets: {} }),
        aoa_to_sheet(aoa) {
          const ws = {};
          aoa.forEach((row, r) => row.forEach((v, c) => {
            ws[`${r}_${c}`] = { v, t: typeof v === 'string' && v.startsWith('=') ? 'f' : 's', f: typeof v === 'string' && v.startsWith('=') ? v : undefined };
          }));
          return ws;
        },
        encode_cell: ({ r, c }) => `${r}_${c}`,
        book_append_sheet(wb, ws, name) {
          wb.SheetNames.push(name);
          wb.Sheets[name] = ws;
          appended.push({ name, ws });
        },
      },
      write: () => new Uint8Array([0x50, 0x4B, 0x03, 0x04]),
    };

    exportXlsx({
      currentFormat: 'docx',
      names: ['orig.docx', 'rev.docx'],
      totalText: '共發現 1 處差異',
      results: [],
      exportEntries: [{ loc: '段落 1', type: '修改', d: '=EVIL()', i: 'safe' }],
    });

    assert.deepEqual(appended.map(s => s.name), ['摘要', '差異明細']);
    const detailWs = appended[1].ws;
    assert.equal(detailWs['1_2'].t, 's');
    assert.equal(detailWs['1_2'].f, undefined);
    assert.ok(Array.isArray(detailWs['!cols']));
    assert.deepEqual(detailWs['!freeze'], { xSplit: 0, ySplit: 1 });
    assert.equal(downloads[0].filename, 'diffpdf-差異報告.xlsx');
  });
});

test('buildHtmlReport & exportHtml escape XSS payloads and embed PDF snapshot previews', async () => {
  await withDomStubs(async ({ downloads }) => {
    const fakeCanvas = { toDataURL: () => 'data:image/jpeg;base64,SNAP' };
    const ctx = {
      currentFormat: 'pdf',
      names: ['a<img onerror=alert(1)>.pdf', 'b.pdf'],
      totalText: '1 組頁面不同',
      results: [{
        a: 1, b: 1, label: '第 1 頁',
        c1: fakeCanvas, c2: fakeCanvas,
        notes: [{ d: '<script>xss()</script>', i: 'safe' }],
        allNotes: [{ d: '<script>xss()</script>', i: 'safe' }],
      }],
      exportEntries: [],
    };
    const html = buildHtmlReport(ctx);
    assert.ok(!html.includes('<script>xss()</script>'));
    assert.ok(html.includes(escapeHtml('<script>xss()</script>')));
    assert.ok(!html.includes('<img onerror=alert(1)>'));
    assert.ok(html.includes('data:image/jpeg;base64,SNAP'));

    exportHtml(ctx);
    assert.equal(downloads[0].filename, 'diffpdf-差異報告.html');
  });
});

test('exportPdf guards missing jsPDF/empty results, paginates tall reports, stamps page numbers, and reports progress', async () => {
  await withDomStubs(async ({ drawnTexts }) => {
    await assert.rejects(
      () => exportPdf({ currentFormat: 'pdf', results: [], exportEntries: [], names: ['a', 'b'] }),
      /jsPDF/
    );

    const saved = [];
    let addedPages = 0;
    globalThis.window.jspdf = {
      jsPDF: class FakeJsPDF {
        constructor() { addedPages = 1; }
        addPage() { addedPages++; }
        addImage() {}
        save(name) { saved.push(name); }
      },
    };

    await assert.rejects(
      () => exportPdf({ currentFormat: 'pdf', results: [], exportEntries: [], names: ['a', 'b'] }),
      /沒有可匯出/
    );

    const progressCalls = [];
    const manyEntries = Array.from({ length: 45 }, (_, i) => ({
      loc: `段落 ${i + 1}`,
      type: '修改',
      d: '原版內容'.repeat(20),
      i: '修正內容'.repeat(20),
    }));
    await exportPdf(
      { currentFormat: 'docx', results: [], exportEntries: manyEntries, names: ['a.docx', 'b.docx'], totalText: '差異報告' },
      (cur, total) => progressCalls.push([cur, total])
    );

    assert.ok(addedPages >= 2, `Expected multi-page PDF, got ${addedPages} page(s)`);
    assert.equal(saved[0], 'diff-result.pdf');
    assert.equal(progressCalls.at(-1)[0], progressCalls.at(-1)[1]);
    assert.ok(drawnTexts.some(t => /第 1 \/ \d+ 頁/.test(t)), 'Page numbers must be stamped');
  });
});
