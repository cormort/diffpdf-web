import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  SCALE,
  fileKind,
  mimeOf,
  openPdfDocument,
  extractPdfTokens,
  extractPdfBlocks,
  extractPdfPageBigrams,
  parseHtmlToBlocks,
  extractSheetData,
  parsePlainText,
  parseTextFile,
} from '../js/parsers.js';
import { diffTokens } from '../js/diff-core.js';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

// ---- Minimal DOM mock for testing parseHtmlToBlocks in Node.js ----
function makeNode(tag, children = [], text = '') {
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    children: [],
    childNodes: [],
    get textContent() {
      return this.childNodes.map(c => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
    },
    querySelectorAll(sel) {
      // Supports the ':scope > tr, ...' selector used in extractTable
      if (sel.includes('tr')) {
        const out = [];
        for (const ch of this.children) {
          if (ch.tagName === 'TR') out.push(ch);
          else if (/^(THEAD|TBODY|TFOOT)$/.test(ch.tagName)) {
            for (const tr of ch.children) if (tr.tagName === 'TR') out.push(tr);
          }
        }
        return out;
      }
      return [];
    },
  };
  if (text) node.childNodes.push({ nodeType: 3, nodeValue: text });
  for (const ch of children) {
    if (typeof ch === 'string') {
      node.childNodes.push({ nodeType: 3, nodeValue: ch });
    } else {
      node.children.push(ch);
      node.childNodes.push(ch);
    }
  }
  return node;
}

// ---- File Detection & MIME ----

test('fileKind classifies PDF, DOCX, legacy DOC, Excel/ODS/CSV, Text/MD, and unsupported files', () => {
  assert.equal(fileKind(null), null);
  assert.equal(fileKind({ name: 'report.PDF', type: '' }), 'pdf');
  assert.equal(fileKind({ name: 'doc.bin', type: 'application/pdf' }), 'pdf');
  assert.equal(fileKind({ name: 'contract.docx', type: '' }), 'docx');
  assert.equal(fileKind({ name: 'old.doc', type: 'application/msword' }), 'doc-legacy');
  assert.equal(fileKind({ name: 'budget.xlsx', type: '' }), 'excel');
  assert.equal(fileKind({ name: 'legacy.xls', type: '' }), 'excel');
  assert.equal(fileKind({ name: 'sheet.ods', type: '' }), 'excel');
  assert.equal(fileKind({ name: 'data.csv', type: 'text/csv' }), 'excel');
  assert.equal(fileKind({ name: 'notes.txt', type: '' }), 'text');
  assert.equal(fileKind({ name: 'README.md', type: '' }), 'text');
  assert.equal(fileKind({ name: 'photo.png', type: 'image/png' }), null);
});

test('mimeOf maps extensions to expected MIME types', () => {
  assert.equal(mimeOf('a.pdf'), 'application/pdf');
  assert.equal(mimeOf('a.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(mimeOf('a.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(mimeOf('a.csv'), 'text/csv');
  assert.equal(mimeOf('a.md'), 'text/plain');
});

// ---- Encrypted PDF Password Handling ----

test('openPdfDocument wires pdf.js onPassword callback and resolves after password update', async () => {
  let receivedPwd = null;
  let destroyed = false;
  const fakePdfjs = {
    getDocument() {
      const task = {
        onPassword: null,
        destroy() { destroyed = true; },
        promise: new Promise((resolve) => {
          setTimeout(() => {
            task.onPassword((pwd) => {
              receivedPwd = pwd;
              resolve({ numPages: 3 });
            }, 1);
          }, 5);
        }),
      };
      return task;
    },
  };
  const fakeFile = { name: 'secret.pdf', async arrayBuffer() { return new ArrayBuffer(8); } };
  const doc = await openPdfDocument(fakePdfjs, fakeFile, async (reason, name) => {
    assert.equal(reason, 1);
    assert.equal(name, 'secret.pdf');
    return 'my-secret';
  });
  assert.equal(receivedPwd, 'my-secret');
  assert.equal(doc.numPages, 3);
  assert.equal(destroyed, false);
});

test('openPdfDocument destroys loading task when user cancels password dialog', async () => {
  let destroyed = false;
  const fakePdfjs = {
    getDocument() {
      let rejectFn;
      const task = {
        onPassword: null,
        destroy() { destroyed = true; rejectFn(Object.assign(new Error('cancelled'), { name: 'PasswordException' })); },
        promise: new Promise((_, reject) => {
          rejectFn = reject;
          setTimeout(() => task.onPassword(() => {}, 1), 5);
        }),
      };
      return task;
    },
  };
  const fakeFile = { name: 'locked.pdf', async arrayBuffer() { return new ArrayBuffer(8); } };
  await assert.rejects(() => openPdfDocument(fakePdfjs, fakeFile, async () => null), /cancelled/);
  assert.equal(destroyed, true);
});

// ---- PDF Token & Block Extraction (including viewport transform, margins, startPage) ----

test('extractPdfTokens applies vp.transform, respects margins, and supports ignoreCase/ignorePunct', async () => {
  const fakePdfjs = {
    Util: {
      // Simple scale-and-flip Y transform: y_canvas = 100 - y_pdf
      transform(_vpT, itT) { return [itT[0], itT[1], itT[2], itT[3], itT[4], 100 - itT[5]]; },
    },
  };
  const fakePage = {
    async getTextContent() {
      return {
        items: [
          { str: 'Header', width: 20, transform: [1, 0, 0, 12, 10, 95] },  // y_canvas = 5 (inside top margin 20)
          { str: 'Hello,', width: 30, transform: [1, 0, 0, 12, 20, 50] },  // y_canvas = 50 (in bounds)
          { str: '世界', width: 20, transform: [1, 0, 0, 12, 70, 50] },     // y_canvas = 50 (in bounds)
        ],
      };
    },
  };
  const vp = { width: 200, height: 100, transform: [SCALE, 0, 0, -SCALE, 0, 100] };
  const toks = await extractPdfTokens(fakePdfjs, fakePage, vp, 'chars', [20, 0, 0, 0], {
    ignoreCase: true,
    ignorePunct: true,
  });
  assert.deepEqual(toks.map(t => t.k), ['hello', '世', '界']);
});

test('extractPdfBlocks honors startPage, margins, empty pages, and visual reading order via vp.transform', async () => {
  const cleaned = [];
  const fakePdfjs = {
    Util: {
      transform(_vpT, itT) { return [itT[0], itT[1], itT[2], itT[3], itT[4], 200 - itT[5]]; },
    },
  };
  const pages = {
    1: { items: [{ str: 'Skip cover page', width: 50, transform: [1, 0, 0, 12, 10, 150] }] },
    2: { items: [] }, // empty page
    3: {
      items: [
        { str: 'Footer 3', width: 30, transform: [1, 0, 0, 10, 10, 5] },      // y_canvas = 195 (excluded by bottom margin 20)
        { str: '第二行', width: 40, transform: [1, 0, 0, 12, 10, 100] },        // y_canvas = 100
        { str: '第一行', width: 40, transform: [1, 0, 0, 12, 10, 160] },        // y_canvas = 40 (higher visually!)
      ],
    },
  };
  const fakeDoc = {
    numPages: 3,
    async getPage(n) {
      return {
        getViewport: () => ({ width: 300, height: 200, transform: [1, 0, 0, -1, 0, 200] }),
        getTextContent: async () => ({ items: pages[n].items }),
        cleanup: () => cleaned.push(n),
      };
    },
  };
  const blocks = await extractPdfBlocks(fakePdfjs, fakeDoc, 2, [0, 20, 0, 0]);
  assert.deepEqual(blocks.map(b => b.text), ['第一行', '第二行']);
  assert.equal(blocks[0].page, 3);
  assert.deepEqual(cleaned, [2, 3]);

  const bigrams = await extractPdfPageBigrams(fakeDoc, 2);
  assert.equal(bigrams.length, 2);
  assert.equal(bigrams[0].size, 0);
  assert.ok(bigrams[1].has('第一'));
});

// ---- Word HTML Recursive Parser ----

test('parseHtmlToBlocks recursively preserves nested sub-lists and tables inside <li>', () => {
  const nestedUl = makeNode('ul', [
    makeNode('li', [], '子項目 A'),
    makeNode('li', [], '子項目 B'),
  ]);
  const tbl = makeNode('table', [
    makeNode('tbody', [
      makeNode('tr', [makeNode('td', [], '欄位1'), makeNode('td', [], '欄位2')]),
    ]),
  ]);
  const body = makeNode('body', [
    makeNode('h1', [], '合約標題'),
    makeNode('ul', [
      makeNode('li', ['主項目一', nestedUl]),
      makeNode('li', ['附表項目', tbl]),
    ]),
  ]);
  class FakeDOMParser {
    parseFromString() { return { body }; }
  }
  const blocks = parseHtmlToBlocks('<html></html>', FakeDOMParser);
  assert.equal(blocks.length, 6);
  assert.equal(blocks[0].tag, 'h1');
  assert.equal(blocks[1].text, '主項目一');
  assert.equal(blocks[2].text, '子項目 A');
  assert.equal(blocks[3].text, '子項目 B');
  assert.equal(blocks[4].text, '附表項目');
  assert.equal(blocks[5].type, 'table');
  assert.deepEqual(blocks[5].rows, [['欄位1', '欄位2']]);
});

// ---- Excel Sparse Extraction ----

test('extractSheetData handles empty sheets, offset B3 start, and pathological !ref bounds', () => {
  const fakeXlsx = {
    utils: {
      decode_cell(addr) {
        const m = addr.match(/^([A-Z]+)(\d+)$/);
        let c = 0;
        for (const ch of m[1]) c = c * 26 + (ch.charCodeAt(0) - 64);
        return { c: c - 1, r: Number(m[2]) - 1 };
      },
    },
  };

  assert.deepEqual(extractSheetData({ '!ref': 'A1:A1' }, fakeXlsx), { rows: [], colOffset: 0 });

  const ws = {
    '!ref': 'A1:XFD1048576',
    'B3': { v: '部門', w: '部門' },
    'C3': { v: 500, w: '500', f: '250*2' },
    'B5': { v: '研發', w: '研發' },
  };
  const data = extractSheetData(ws, fakeXlsx);
  assert.equal(data.colOffset, 1);
  assert.equal(data.rows.length, 3); // rows 3, 4 (empty), 5
  assert.equal(data.rows[0].rowNum, 3);
  assert.equal(data.rows[0].cells[1].formula, '=250*2');
  assert.equal(data.rows[2].rowNum, 5);
  assert.equal(data.truncated, false);

  // Past 500 columns or 50,000 populated rows the sheet is cut, and says so.
  assert.equal(extractSheetData({ A1: { v: 1, w: '1' }, ZZ1: { v: 2, w: '2' } }, fakeXlsx).truncated, true);
  const tall = {};
  for (let r = 1; r <= 50001; r++) tall['A' + r] = { v: r, w: String(r) };
  const tallData = extractSheetData(tall, fakeXlsx);
  assert.equal(tallData.truncated, true);
  assert.equal(tallData.rows.length, 50000);
});

// ---- Plain Text & Text File ----

test('parsePlainText and parseTextFile parse headings, paragraphs, CRLF, and Big5 text', async () => {
  const blocks = parsePlainText('## 第一節\r\n\r\n內容一\r\n內容二\n');
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].tag, 'h2');
  assert.equal(blocks[0].text, '第一節');

  const big5File = {
    async arrayBuffer() { return new Uint8Array([0xA4, 0xA4, 0xA4, 0xE5]).buffer; },
  };
  const parsed = await parseTextFile(big5File);
  assert.equal(parsed[0].text, '中文');
});

// ---- Real Sample Fixture Integrity ----

test('all 12 shipped sample files in samples/ exist and carry valid binary format headers', () => {
  const pdfs = ['original.pdf', 'revised.pdf', 'finance-original.pdf', 'finance-revised.pdf', 'layout-original.pdf', 'layout-revised.pdf', 'scan-original.pdf', 'scan-revised.pdf'];
  for (const name of pdfs) {
    const buf = readFileSync(resolve('samples', name));
    assert.equal(buf.subarray(0, 5).toString('ascii'), '%PDF-', `${name} must start with %PDF-`);
  }
  const zips = ['contract-original.docx', 'contract-revised.docx', 'budget-original.xlsx', 'budget-revised.xlsx'];
  for (const name of zips) {
    const buf = readFileSync(resolve('samples', name));
    assert.equal(buf[0], 0x50, `${name} must be a valid OOXML ZIP container (P)`);
    assert.equal(buf[1], 0x4B, `${name} must be a valid OOXML ZIP container (K)`);
  }
});

const openSample = (name) => pdfjs.getDocument({ data: new Uint8Array(readFileSync(resolve('samples', name))), verbosity: 0 }).promise;
const readTokens = async (doc, n) => {
  const page = await doc.getPage(n);
  return extractPdfTokens(pdfjs, page, page.getViewport({ scale: SCALE }), 'chars', [0, 0, 0, 0]);
};

test('layout sample pair: page 1 same, page 2 same text with different font/position, page 3 text changed', async () => {
  const [d1, d2] = await Promise.all([openSample('layout-original.pdf'), openSample('layout-revised.pdf')]);
  assert.equal(d1.numPages, 3);
  assert.equal(d2.numPages, 3);
  const boxes = (toks) => toks.map(({ x, y, w, h }) => [x, y, w, h].map(Math.round).join());
  const result = [];
  for (let n = 1; n <= 3; n++) {
    const [t1, t2] = await Promise.all([readTokens(d1, n), readTokens(d2, n)]);
    assert.ok(t1.length > 0 && t2.length > 0, `page ${n} must have a text layer`);
    result.push([diffTokens(t1, t2)[2].length > 0, boxes(t1).join(';') !== boxes(t2).join(';')]);
  }
  assert.deepEqual(result.slice(0, 2), [[false, false], [false, true]]);
  assert.equal(result[2][0], true);
  await Promise.all([d1.destroy(), d2.destroy()]);
});

test('scan sample pair: image-only pages without any text layer', async () => {
  for (const name of ['scan-original.pdf', 'scan-revised.pdf']) {
    const doc = await openSample(name);
    assert.equal(doc.numPages, 2);
    for (let n = 1; n <= 2; n++) {
      assert.equal((await readTokens(doc, n)).length, 0, `${name} page ${n} must have no text layer`);
      const ops = await (await doc.getPage(n)).getOperatorList();
      assert.ok(ops.fnArray.includes(pdfjs.OPS.paintImageXObject), `${name} page ${n} must contain an image`);
    }
    await doc.destroy();
  }
});
