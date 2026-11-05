import { ctx2d, newCanvas } from '../core/canvas';

/**
 * Pixels within `tol` of the one at (x, y) on every channel, alpha included:
 * connected to it when `contiguous`, anywhere otherwise.
 */
export function floodMask(src: HTMLCanvasElement, x: number, y: number, tol: number, contiguous: boolean, antiAlias = false): HTMLCanvasElement | null {
  const w = src.width;
  const h = src.height;
  if (x < 0 || y < 0 || x >= w || y >= h) return null;
  const d = ctx2d(src).getImageData(0, 0, w, h).data;
  const o = (y * w + x) * 4;
  const r = d[o]!;
  const g = d[o + 1]!;
  const b = d[o + 2]!;
  const a = d[o + 3]!;
  const near = (i: number): boolean => {
    const j = i * 4;
    if (a === 0 && d[j + 3] === 0) return true;
    return Math.abs(d[j]! - r) <= tol && Math.abs(d[j + 1]! - g) <= tol && Math.abs(d[j + 2]! - b) <= tol && Math.abs(d[j + 3]! - a) <= tol;
  };
  const sel = new Uint8Array(w * h);
  if (contiguous) {
    // Scanline flood: each span is filled whole, and only its ends push work.
    const stack = [y * w + x];
    while (stack.length) {
      const i = stack.pop()!;
      if (sel[i] || !near(i)) continue;
      const row = Math.floor(i / w) * w;
      let lx = i;
      while (lx > row && !sel[lx - 1] && near(lx - 1)) lx--;
      let rx = i;
      while (rx < row + w - 1 && !sel[rx + 1] && near(rx + 1)) rx++;
      for (let k = lx; k <= rx; k++) {
        sel[k] = 1;
        if (k - w >= 0 && !sel[k - w]) stack.push(k - w);
        if (k + w < w * h && !sel[k + w]) stack.push(k + w);
      }
    }
  } else {
    for (let i = 0; i < sel.length; i++) if (near(i)) sel[i] = 1;
  }
  const out = newCanvas(w, h);
  const c = ctx2d(out);
  const img = c.createImageData(w, h);
  for (let i = 0; i < sel.length; i++) {
    const j = i * 4;
    let coverage = sel[i]!;
    if (antiAlias) {
      let sum = 0, edge = false;
      const x = i % w, yy = Math.floor(i / w);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = yy + dy;
        const n = nx < 0 || ny < 0 || nx >= w || ny >= h ? sel[i]! : sel[ny * w + nx]!;
        edge ||= n !== sel[i];
        sum += n;
      }
      if (edge) coverage = sel[i] ? 0.5 + 0.5 * sum / 9 : 0.5 * sum / 9;
    } else if (!coverage) continue;
    if (coverage <= 0) continue;
    img.data[j] = 255;
    img.data[j + 1] = 255;
    img.data[j + 2] = 255;
    img.data[j + 3] = Math.floor(coverage * 255 + 0.500001);
  }
  c.putImageData(img, 0, 0);
  return out;
}
