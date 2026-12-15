import test from 'node:test';
import assert from 'node:assert/strict';

import { createViewer } from '../js/viewer.js';

function createFakeElement(tag, id = '') {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set();
  const el = {
    tagName: tag.toUpperCase(),
    id,
    open: false,
    hidden: false,
    disabled: false,
    textContent: '',
    style: {},
    dataset: {},
    children: [],
    width: 400,
    height: 600,
    clientWidth: 400,
    clientHeight: 600,
    scrollLeft: 0,
    scrollTop: 0,
    get className() { return [...classes].join(' '); },
    set className(v) { classes.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c); },
    classList: {
      add: (...cs) => cs.forEach(c => classes.add(c)),
      remove: (...cs) => cs.forEach(c => classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    append(...kids) { this.children.push(...kids); },
    replaceChildren(...kids) { this.children = [...kids]; },
    contains(other) { return other === this || this.children.some(c => c?.contains?.(other)); },
    showModal() { this.open = true; },
    close() { this.open = false; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of n.children ?? []) {
          if (!ch || typeof ch === 'string') continue;
          const match = (sel === '.pane' && ch.classList?.contains('pane'))
            || (sel === '.wipe-stage' && ch.classList?.contains('wipe-stage'))
            || (sel === 'canvas' && ch.tagName === 'CANVAS')
            || (sel === '.vnote-btn' && ch.classList?.contains('vnote-btn'));
          if (match) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
    getContext() {
      return {
        drawImage() {},
        strokeRect() {},
        putImageData() {},
        getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }),
      };
    },
  };
  return el;
}

function setupViewerEnv() {
  const origDoc = globalThis.document;
  const origRaf = globalThis.requestAnimationFrame;
  const origImgData = globalThis.ImageData;

  const ids = [
    'viewer', 'vtitle', 'vprev', 'vnext', 'vside', 'vover', 'vwipe',
    'vlistbtn', 'zout', 'zlabel', 'zin', 'vclose', 'vlegend', 'vwipehint',
    'vpanes', 'vsidebar',
  ];
  const byId = new Map(ids.map(id => [id, createFakeElement(id === 'viewer' ? 'dialog' : 'div', id)]));

  globalThis.document = {
    getElementById: (id) => byId.get(id),
    createElement: (tag) => createFakeElement(tag),
  };
  globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };
  globalThis.ImageData = class FakeImageData {
    constructor(w, h) { this.width = w; this.height = h; this.data = new Uint8ClampedArray(w * h * 4); }
  };

  return {
    byId,
    cleanup() {
      globalThis.document = origDoc;
      globalThis.requestAnimationFrame = origRaf;
      globalThis.ImageData = origImgData;
    },
  };
}

function makeFakePage(delayMs = 0) {
  return {
    getViewport: () => ({ width: 20, height: 20 }),
    render() {
      return {
        promise: new Promise((resolve) => setTimeout(resolve, delayMs)),
      };
    },
  };
}

test('viewer navigates pages, switches side/wipe/overlay modes, handles keyboard shortcuts, and guards async races', async () => {
  const env = setupViewerEnv();
  try {
    const fakeCanvas = createFakeElement('canvas');
    fakeCanvas.width = 20;
    fakeCanvas.height = 20;

    const note1 = { d: '100', i: '200', bd: { x: 2, y: 2, w: 5, h: 5 }, bi: { x: 2, y: 2, w: 5, h: 5 } };
    const entries = [
      { label: '第 1 頁', a: 1, b: 1, c1: fakeCanvas, c2: fakeCanvas, p1: makeFakePage(40), p2: makeFakePage(40), notes: [note1], allNotes: [note1] },
      { label: '原版第 2 頁（已刪除）', a: 2, b: null, c1: fakeCanvas, c2: fakeCanvas, p1: makeFakePage(0), p2: null, notes: [{ msg: '修正版沒有這一頁' }], allNotes: [{ msg: '修正版沒有這一頁' }] },
    ];

    const viewer = createViewer({
      getResults: () => entries,
      getNames: () => ['orig.pdf', 'rev.pdf'],
    });

    // Open page 1
    viewer.open(entries[0]);
    assert.equal(env.byId.get('viewer').open, true);
    assert.equal(env.byId.get('vtitle').textContent, '第 1 頁（1 / 2）');
    assert.equal(env.byId.get('vprev').disabled, true);
    assert.equal(env.byId.get('vnext').disabled, false);
    assert.equal(env.byId.get('vover').disabled, false);
    assert.equal(env.byId.get('vwipe').disabled, false);
    assert.equal(env.byId.get('vpanes').children.length, 2);

    // Zoom via keyboard '+' and reset '0'
    env.byId.get('viewer').dispatch('keydown', { key: '+', target: { tagName: 'DIV' }, preventDefault() {} });
    assert.equal(env.byId.get('zlabel').textContent, '150%');
    env.byId.get('viewer').dispatch('keydown', { key: '0', target: { tagName: 'DIV' }, preventDefault() {} });
    assert.equal(env.byId.get('zlabel').textContent, '100%');

    // Switch to Wipe mode via shortcut '3'
    env.byId.get('viewer').dispatch('keydown', { key: '3', target: { tagName: 'DIV' }, preventDefault() {} });
    assert.equal(env.byId.get('vwipe').getAttribute('aria-pressed'), 'true');
    assert.equal(env.byId.get('vwipehint').hidden, false);
    assert.ok(env.byId.get('vpanes').querySelector('.wipe-stage'));

    // Async race condition test: trigger slow overlay (80ms) then immediately switch back to side
    env.byId.get('vover').onclick();
    env.byId.get('vside').onclick();
    await new Promise(r => setTimeout(r, 120));
    assert.equal(env.byId.get('vside').getAttribute('aria-pressed'), 'true');
    assert.equal(env.byId.get('vpanes').children.length, 2, 'Stale overlay must NOT overwrite side-by-side panes');

    // Toggle sidebar off and on
    env.byId.get('vlistbtn').onclick();
    assert.equal(env.byId.get('vsidebar').hidden, true);
    env.byId.get('vlistbtn').onclick();
    assert.equal(env.byId.get('vsidebar').hidden, false);

    // Navigate to single-sided page 2 via ArrowRight: overlay & wipe must be disabled
    env.byId.get('viewer').dispatch('keydown', { key: 'ArrowRight', target: { tagName: 'DIV' }, preventDefault() {} });
    assert.equal(env.byId.get('vtitle').textContent, '原版第 2 頁（已刪除）（2 / 2）');
    assert.equal(env.byId.get('vprev').disabled, false);
    assert.equal(env.byId.get('vnext').disabled, true);
    assert.equal(env.byId.get('vover').disabled, true);
    assert.equal(env.byId.get('vwipe').disabled, true);

    // Close
    env.byId.get('vclose').onclick();
    assert.equal(env.byId.get('viewer').open, false);
  } finally {
    env.cleanup();
  }
});
