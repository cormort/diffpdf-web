// Upgraded modal viewer for PDF page diffs:
// - Side-by-side (synced scroll), Red/Cyan Overlay, and Curtain/Wipe Slider modes
// - Prev / Next differing page navigation + keyboard shortcuts
// - Ctrl/Cmd+Wheel zoom + click-and-drag panning
// - Interactive diff notes sidebar + async race-condition guard
import { SCALE } from './parsers.js';

const ZOOMS = [0.5, 0.75, 1, 1.5, 2, 3];

const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};

async function cleanRender(page) {
  const vp = page.getViewport({ scale: SCALE });
  const c = el('canvas');
  c.width = vp.width;
  c.height = vp.height;
  await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  return c;
}

async function getCleanPair(r) {
  if (r._cleanPair) return r._cleanPair;
  // Render sequentially to avoid pdf.js canvas/operator race on same page proxy
  const a = await cleanRender(r.p1);
  const b = await cleanRender(r.p2);
  r._cleanPair = [a, b];
  return r._cleanPair;
}

async function buildOverlayCanvas(r) {
  if (r._overlayCanvas) return r._overlayCanvas;
  const [a, b] = await getCleanPair(r);
  const W = Math.max(a.width, b.width);
  const H = Math.max(a.height, b.height);
  const da = a.getContext('2d').getImageData(0, 0, W, H).data;
  const db = b.getContext('2d').getImageData(0, 0, W, H).data;
  const out = new ImageData(W, H);
  const o = out.data;
  const lum = (d, k) => (d[k + 3] ? d[k] * 0.299 + d[k + 1] * 0.587 + d[k + 2] * 0.114 : 255);
  for (let k = 0; k < o.length; k += 4) {
    const l1 = lum(da, k);
    const l2 = lum(db, k);
    o[k] = l2;
    o[k + 1] = o[k + 2] = l1;
    o[k + 3] = 255;
  }
  const c = el('canvas');
  c.width = W;
  c.height = H;
  c.getContext('2d').putImageData(out, 0, 0);
  r._overlayCanvas = c;
  return c;
}

function makeSidePane(src, caption, focus) {
  const c = el('canvas');
  c.width = src.width;
  c.height = src.height;
  const ctx = c.getContext('2d');
  ctx.drawImage(src, 0, 0);
  if (focus) {
    ctx.strokeStyle = '#1F4E8C';
    ctx.lineWidth = 4;
    ctx.strokeRect(focus.x - 8, focus.y - 6, focus.w + 16, focus.h + 12);
  }
  return el('div', { className: 'pane' }, el('div', { className: 'cap', textContent: caption }), c);
}

function makeWipePane(c1, c2, caption, ratio, onRatioChange) {
  const W = Math.max(c1.width, c2.width);
  const H = Math.max(c1.height, c2.height);

  const stage = el('div', { className: 'wipe-stage' });
  const baseCanvas = el('canvas', { className: 'wipe-base' });
  baseCanvas.width = W;
  baseCanvas.height = H;
  baseCanvas.getContext('2d').drawImage(c2, 0, 0);

  const topClip = el('div', { className: 'wipe-top' });
  const topCanvas = el('canvas');
  topCanvas.width = W;
  topCanvas.height = H;
  topCanvas.getContext('2d').drawImage(c1, 0, 0);
  topClip.append(topCanvas);

  const divider = el('div', { className: 'wipe-divider', title: '左右拖曳比較原版與修正版' },
    el('span', { className: 'wipe-knob', textContent: '⇄' })
  );

  const applyRatio = (r) => {
    const clamped = Math.max(0.02, Math.min(0.98, r));
    topClip.style.clipPath = `inset(0 ${(1 - clamped) * 100}% 0 0)`;
    divider.style.left = `${clamped * 100}%`;
    onRatioChange(clamped);
  };
  applyRatio(ratio);

  let dragging = false;
  const updateFromClientX = (clientX) => {
    const rect = stage.getBoundingClientRect();
    if (rect.width > 0) applyRatio((clientX - rect.left) / rect.width);
  };
  divider.addEventListener('pointerdown', (e) => {
    dragging = true;
    divider.setPointerCapture(e.pointerId);
    e.stopPropagation();
  });
  divider.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    updateFromClientX(e.clientX);
  });
  divider.addEventListener('pointerup', () => { dragging = false; });
  divider.addEventListener('pointercancel', () => { dragging = false; });

  stage.addEventListener('click', (e) => {
    if (e.target === divider || divider.contains(e.target)) return;
    updateFromClientX(e.clientX);
  });

  stage.append(baseCanvas, topClip, divider);
  stage.dataset.origW = String(W);
  stage.dataset.origH = String(H);

  return el('div', { className: 'pane wipe-pane' },
    el('div', { className: 'cap', textContent: caption }),
    stage
  );
}

export function createViewer({ getResults, getNames }) {
  const $ = id => document.getElementById(id);
  const dialog = $('viewer');
  const panesEl = $('vpanes');
  const sidebarEl = $('vsidebar');

  let currentIdx = -1;
  let currentNote = null;
  let zoom = 1;
  let viewMode = 'side'; // 'side' | 'overlay' | 'wipe'
  let wipeRatio = 0.5;
  let syncing = false;
  let renderSeq = 0;
  let showSidebar = true;

  function currentEntry() {
    const list = getResults();
    return list[currentIdx] ?? null;
  }

  function updateNavButtons() {
    const list = getResults();
    const entry = list[currentIdx];
    if (!entry) return;
    $('vtitle').textContent = `${entry.label}（${currentIdx + 1} / ${list.length}）`;
    $('vprev').disabled = currentIdx <= 0;
    $('vnext').disabled = currentIdx >= list.length - 1;
    const bothPages = Boolean(entry.p1 && entry.p2);
    $('vover').disabled = !bothPages;
    $('vwipe').disabled = !bothPages;
    if (!bothPages && viewMode !== 'side') viewMode = 'side';
  }

  function renderSidebar() {
    const entry = currentEntry();
    sidebarEl.hidden = !showSidebar;
    $('vlistbtn').setAttribute('aria-pressed', String(showSidebar));
    if (!entry || !showSidebar) return;

    const notes = entry.notes ?? [];
    const list = el('ol', { className: 'vnotes' });
    notes.forEach((n, idx) => {
      const body = n.msg
        ? [el('span', { textContent: n.msg })]
        : [
          ...(n.d ? [el('del', { textContent: n.d })] : []),
          ...(n.i ? [el('ins', { textContent: n.i })] : []),
        ];
      const active = currentNote === n;
      const btn = el('button', {
        className: 'vnote-btn' + (active ? ' active' : ''),
        onclick: () => {
          currentNote = n;
          renderSidebar();
          drawViewer();
        },
      }, el('span', { className: 'vnote-idx', textContent: `${idx + 1}.` }), el('span', { className: 'vnote-body' }, ...body));
      list.append(el('li', {}, btn));
    });
    sidebarEl.replaceChildren(
      el('div', { className: 'vside-head', textContent: `本頁差異（${(entry.allNotes ?? notes).length}）` }),
      list
    );
  }

  function applyZoom(prevZoom, at) {
    $('zlabel').textContent = Math.round(zoom * 100) + '%';
    $('zin').disabled = zoom === ZOOMS.at(-1);
    $('zout').disabled = zoom === ZOOMS[0];
    syncing = true;
    for (const p of panesEl.querySelectorAll('.pane')) {
      const M = 12;
      const stage = p.querySelector('.wipe-stage');
      if (stage) {
        const origW = Number(stage.dataset.origW);
        const origH = Number(stage.dataset.origH);
        const cx = at ? at.x : (p.scrollLeft + p.clientWidth / 2 - M) / prevZoom;
        const cy = at ? at.y : (p.scrollTop + p.clientHeight / 2 - M) / prevZoom;
        stage.style.width = origW * zoom + 'px';
        stage.style.height = origH * zoom + 'px';
        for (const c of stage.querySelectorAll('canvas')) {
          c.style.width = origW * zoom + 'px';
          c.style.height = origH * zoom + 'px';
        }
        p.scrollLeft = cx * zoom + M - p.clientWidth / 2;
        p.scrollTop = cy * zoom + M - p.clientHeight / 2;
      } else {
        const c = p.querySelector('canvas');
        if (!c) continue;
        const cx = at ? at.x : (p.scrollLeft + p.clientWidth / 2 - M) / prevZoom;
        const cy = at ? at.y : (p.scrollTop + p.clientHeight / 2 - M) / prevZoom;
        c.style.width = c.width * zoom + 'px';
        p.scrollLeft = cx * zoom + M - p.clientWidth / 2;
        p.scrollTop = cy * zoom + M - p.clientHeight / 2;
      }
    }
    requestAnimationFrame(() => { syncing = false; });
  }

  async function drawViewer() {
    const entry = currentEntry();
    if (!entry) return;
    const seq = ++renderSeq;
    updateNavButtons();

    $('vside').setAttribute('aria-pressed', String(viewMode === 'side'));
    $('vover').setAttribute('aria-pressed', String(viewMode === 'overlay'));
    $('vwipe').setAttribute('aria-pressed', String(viewMode === 'wipe'));
    $('vlegend').hidden = viewMode !== 'overlay';
    $('vwipehint').hidden = viewMode !== 'wipe';
    panesEl.className = 'vpanes' + (viewMode !== 'side' ? ' one' : '');

    const names = getNames();
    let newPanes;
    if (viewMode === 'overlay') {
      panesEl.replaceChildren(el('div', { className: 'vloading', textContent: '產生重疊影像中…' }));
      const canvas = await buildOverlayCanvas(entry);
      if (seq !== renderSeq) return; // Stale async render — discard!
      newPanes = [
        el('div', { className: 'pane' },
          el('div', { className: 'cap', textContent: `重疊：原版 p.${entry.a} ＋ 修正版 p.${entry.b}` }),
          canvas
        ),
      ];
    } else if (viewMode === 'wipe') {
      newPanes = [
        makeWipePane(
          entry.c1,
          entry.c2,
          `捲簾對照：左側原版 p.${entry.a} ｜ 右側修正版 p.${entry.b}（拖動中央把手）`,
          wipeRatio,
          r => { wipeRatio = r; }
        ),
      ];
    } else {
      newPanes = [
        makeSidePane(entry.c1, `原版　${names[0]}　p.${entry.a ?? '—'}`, currentNote?.bd),
        makeSidePane(entry.c2, `修正版　${names[1]}　p.${entry.b ?? '—'}`, currentNote?.bi),
      ];
    }

    if (seq !== renderSeq) return;
    panesEl.replaceChildren(...newPanes);
    attachDragPan();
    const focus = currentNote?.bd ?? currentNote?.bi;
    applyZoom(zoom, focus && { x: focus.x + focus.w / 2, y: focus.y + focus.h / 2 });
  }

  function attachDragPan() {
    for (const p of panesEl.querySelectorAll('.pane')) {
      if (p.classList.contains('wipe-pane')) continue;
      let dragging = false, startX = 0, startY = 0, startSL = 0, startST = 0;
      p.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        dragging = true;
        startX = e.clientX;
        startY = e.clientY;
        startSL = p.scrollLeft;
        startST = p.scrollTop;
        p.classList.add('grabbing');
        p.setPointerCapture(e.pointerId);
      });
      p.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        p.scrollLeft = startSL - (e.clientX - startX);
        p.scrollTop = startST - (e.clientY - startY);
      });
      const stop = () => { dragging = false; p.classList.remove('grabbing'); };
      p.addEventListener('pointerup', stop);
      p.addEventListener('pointercancel', stop);
    }
  }

  // Synced scrolling across side-by-side panes
  panesEl.addEventListener('scroll', (e) => {
    if (syncing) return;
    syncing = true;
    for (const p of panesEl.querySelectorAll('.pane')) {
      if (p !== e.target) {
        p.scrollTop = e.target.scrollTop;
        p.scrollLeft = e.target.scrollLeft;
      }
    }
    requestAnimationFrame(() => { syncing = false; });
  }, true);

  // Ctrl/Cmd + Wheel zoom inside viewer
  panesEl.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const prev = zoom;
    const idx = ZOOMS.indexOf(zoom);
    if (e.deltaY < 0 && idx < ZOOMS.length - 1) zoom = ZOOMS[idx + 1];
    else if (e.deltaY > 0 && idx > 0) zoom = ZOOMS[idx - 1];
    if (zoom !== prev) applyZoom(prev);
  }, { passive: false });

  function stepZoom(dir) {
    const prev = zoom;
    const idx = ZOOMS.indexOf(zoom);
    const next = ZOOMS[idx + dir];
    if (next != null) {
      zoom = next;
      applyZoom(prev);
    }
  }

  function goPage(delta) {
    const list = getResults();
    const next = currentIdx + delta;
    if (next < 0 || next >= list.length) return;
    currentIdx = next;
    currentNote = null;
    renderSidebar();
    drawViewer();
  }

  $('zin').onclick = () => stepZoom(1);
  $('zout').onclick = () => stepZoom(-1);
  $('vprev').onclick = () => goPage(-1);
  $('vnext').onclick = () => goPage(1);
  $('vside').onclick = () => { viewMode = 'side'; drawViewer(); };
  $('vover').onclick = () => { viewMode = 'overlay'; drawViewer(); };
  $('vwipe').onclick = () => { viewMode = 'wipe'; drawViewer(); };
  $('vlistbtn').onclick = () => { showSidebar = !showSidebar; renderSidebar(); };
  $('vclose').onclick = () => dialog.close();

  // Keyboard shortcuts when viewer dialog is open
  dialog.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); goPage(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); goPage(1); }
    else if (e.key === '+' || e.key === '=') { e.preventDefault(); stepZoom(1); }
    else if (e.key === '-' || e.key === '_') { e.preventDefault(); stepZoom(-1); }
    else if (e.key === '0') { e.preventDefault(); const prev = zoom; zoom = 1; applyZoom(prev); }
    else if (e.key === '1') { viewMode = 'side'; drawViewer(); }
    else if (e.key === '2' && !$('vover').disabled) { viewMode = 'overlay'; drawViewer(); }
    else if (e.key === '3' && !$('vwipe').disabled) { viewMode = 'wipe'; drawViewer(); }
  });

  return {
    open(entry, note = null) {
      const list = getResults();
      const idx = list.indexOf(entry);
      if (idx < 0) return;
      currentIdx = idx;
      currentNote = note;
      zoom = 1;
      viewMode = 'side';
      if (!dialog.open) dialog.showModal();
      renderSidebar();
      drawViewer();
    },
    close() {
      if (dialog.open) dialog.close();
    },
  };
}
