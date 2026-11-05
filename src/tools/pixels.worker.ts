import { ctx2d, newCanvas } from '../core/canvas';
import { floodMask } from './flood';
self.onmessage = (event: MessageEvent) => {
  const { id, bitmap, kind, x, y, tolerance, contiguous, antiAlias, cap } = event.data;
  try {
    const ratio = kind === 'edges' ? Math.min(1, cap / Math.max(bitmap.width, bitmap.height)) : 1;
    const canvas = newCanvas(Math.round(bitmap.width * ratio), Math.round(bitmap.height * ratio));
    ctx2d(canvas).drawImage(bitmap, 0, 0, canvas.width, canvas.height); bitmap.close();
    if (kind === 'flood') {
      const mask = floodMask(canvas, x, y, tolerance, contiguous, antiAlias);
      if (!mask) { self.postMessage({ id, empty: true }); return; }
      const result = (mask as unknown as OffscreenCanvas).transferToImageBitmap();
      self.postMessage({ id, bitmap: result }, { transfer: [result] }); return;
    }
    const w = canvas.width, h = canvas.height, data = ctx2d(canvas).getImageData(0, 0, w, h).data, edges = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      let strength = 0; const i = (y * w + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const p = i + ch;
        const gx = -data[p - w * 4 - 4]! + data[p - w * 4 + 4]! - 2 * data[p - 4]! + 2 * data[p + 4]! - data[p + w * 4 - 4]! + data[p + w * 4 + 4]!;
        const gy = -data[p - w * 4 - 4]! - 2 * data[p - w * 4]! - data[p - w * 4 + 4]! + data[p + w * 4 - 4]! + 2 * data[p + w * 4]! + data[p + w * 4 + 4]!;
        strength = Math.max(strength, Math.hypot(gx, gy) / 1443);
      }
      edges[y * w + x] = strength;
    }
    self.postMessage({ id, edges, width: w, height: h }, { transfer: [edges.buffer] });
  } catch (e) { bitmap.close(); self.postMessage({ id, error: String(e) }); }
};
