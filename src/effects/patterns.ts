import { ctx2d, newCanvas } from '../core/canvas';

/**
 * The tiles behind Pattern Overlay and pattern strokes. Drawn once on first
 * use and kept: a pattern is a small repeating canvas, scaled at fill time.
 */

const tiles = new Map<string, HTMLCanvasElement>();

function draw(id: string): HTMLCanvasElement {
  const S = 32;
  const c = newCanvas(S, S);
  const x = ctx2d(c);
  switch (id) {
    case 'dots':
      x.fillStyle = '#ffffff'; x.fillRect(0, 0, S, S);
      x.fillStyle = '#000000';
      x.beginPath(); x.arc(8, 8, 5, 0, 7); x.arc(24, 24, 5, 0, 7); x.fill();
      break;
    case 'stripes':
      x.fillStyle = '#ffffff'; x.fillRect(0, 0, S, S);
      x.strokeStyle = '#000000'; x.lineWidth = 6;
      for (let k = -S; k <= S * 2; k += 16) { x.beginPath(); x.moveTo(k, 0); x.lineTo(k - S, S); x.stroke(); }
      break;
    case 'grid':
      x.fillStyle = '#ffffff'; x.fillRect(0, 0, S, S);
      x.fillStyle = '#000000'; x.fillRect(0, 0, S, 2); x.fillRect(0, 0, 2, S);
      break;
    case 'bricks':
      x.fillStyle = '#b5543a'; x.fillRect(0, 0, S, S);
      x.fillStyle = '#e8d8c8';
      x.fillRect(0, 0, S, 2); x.fillRect(0, 16, S, 2); x.fillRect(0, 2, 2, 14); x.fillRect(16, 18, 2, 14);
      break;
    case 'weave':
      x.fillStyle = '#d9c7a3'; x.fillRect(0, 0, S, S);
      x.fillStyle = '#8a6f43';
      x.fillRect(0, 2, 16, 12); x.fillRect(18, 16, 14, 14); x.fillRect(16, 0, 12, 16); x.fillRect(2, 16, 12, 16);
      break;
    case 'noise': {
      const img = x.createImageData(S, S);
      let seed = 1234567;
      for (let i = 0; i < img.data.length; i += 4) {
        seed = (seed * 1103515245 + 12345) >>> 0;
        const v = seed >>> 24;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
        img.data[i + 3] = 255;
      }
      x.putImageData(img, 0, 0);
      break;
    }
    case 'halftone':
      x.fillStyle = '#ffffff'; x.fillRect(0, 0, S, S);
      x.fillStyle = '#000000';
      for (const [cx, cy, r] of [[8, 8, 6], [24, 8, 3], [8, 24, 3], [24, 24, 6]] as const) { x.beginPath(); x.arc(cx, cy, r, 0, 7); x.fill(); }
      break;
    default: // checker
      x.fillStyle = '#ffffff'; x.fillRect(0, 0, S, S);
      x.fillStyle = '#000000'; x.fillRect(0, 0, 16, 16); x.fillRect(16, 16, 16, 16);
  }
  return c;
}

export function patternTile(id: string): HTMLCanvasElement {
  let t = tiles.get(id);
  if (!t) { t = draw(id); tiles.set(id, t); }
  return t;
}

/** Fill `c` with the pattern at `scale` (1 = the tile's own size, in frame pixels). */
export function fillPattern(c: HTMLCanvasElement, id: string, scale: number, originX = 0, originY = 0): void {
  const x = ctx2d(c);
  const p = x.createPattern(patternTile(id), 'repeat');
  if (!p) return;
  const s = Math.max(0.05, scale);
  p.setTransform(new DOMMatrix([s, 0, 0, s, originX, originY]));
  x.fillStyle = p;
  x.fillRect(0, 0, c.width, c.height);
}
