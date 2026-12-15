// Web Worker for CPU-heavy diff & pixel comparison tasks.
import {
  diffTokens,
  compareBlocks,
  diffRows,
  pixelDiffBuffers,
} from './diff-core.js';

self.onmessage = (e) => {
  const { id, type, payload } = e.data;
  try {
    if (type === 'diffTokens') {
      const [da, db, hunks] = diffTokens(payload.t1, payload.t2);
      self.postMessage({ id, ok: true, result: { da, db, hunks } });
    } else if (type === 'compareBlocks') {
      const result = compareBlocks(payload.b1, payload.b2, payload.mode, payload.opts);
      self.postMessage({ id, ok: true, result });
    } else if (type === 'diffRows') {
      const result = diffRows(payload.rows1, payload.rows2, payload.mode, payload.opts);
      self.postMessage({ id, ok: true, result });
    } else if (type === 'pixelDiff') {
      const p1 = new Uint8ClampedArray(payload.buf1);
      const p2 = new Uint8ClampedArray(payload.buf2);
      const { count, comparedPixels } = pixelDiffBuffers(
        p1, p2, payload.W, payload.H, payload.margins, payload.tolerance
      );
      self.postMessage(
        { id, ok: true, result: { count, comparedPixels, buf1: p1.buffer, buf2: p2.buffer } },
        [p1.buffer, p2.buffer]
      );
    } else {
      throw new Error(`Unknown worker task: ${type}`);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};
