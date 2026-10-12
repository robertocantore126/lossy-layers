import { ctx2d, newCanvas } from '../core/canvas';
import type { Store } from '../core/store';

/**
 * The size every document opens at, before anything is loaded.
 *
 * One square, and the one social posts are made at, so the first thing on
 * screen is already the shape most of this work ends up in rather than a
 * placeholder to be fixed. The New document dialog opens on the same number.
 */
export const DEFAULT_DOC_SIZE = 1080;

/**
 * Opens the app on a real document rather than an empty shell, so the layer
 * stack, blend modes and eraser all have something to act on immediately.
 * Two layers, because one layer cannot demonstrate a blend mode.
 *
 * Everything is placed as a fraction of the canvas, so the picture is the same
 * picture at any default size.
 */
export function seedDocument(store: Store): void {
  const W = DEFAULT_DOC_SIZE;
  const H = DEFAULT_DOC_SIZE;

  const base = newCanvas(W, H);
  const c = ctx2d(base);
  const g = c.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, '#1b3b52');
  g.addColorStop(0.55, '#3d6d6b');
  g.addColorStop(1, '#c98b3a');
  c.fillStyle = g;
  c.fillRect(0, 0, W, H);

  // Grain: one dot per ~180 square pixels, whatever the canvas measures.
  const grains = Math.round((W * H) / 180);
  for (let i = 0; i < grains; i++) {
    c.fillStyle = `rgba(255,255,255,${Math.random() * 0.05})`;
    c.fillRect(Math.random() * W, Math.random() * H, 2, 2);
  }
  c.strokeStyle = 'rgba(10,12,16,.55)';
  c.lineWidth = 2;
  const step = H / 11;
  for (let y = step; y < H; y += step) {
    c.beginPath();
    c.moveTo(0, y);
    c.lineTo(W, y + step * 0.39);
    c.stroke();
  }

  store.doc.width = W;
  store.doc.height = H;
  const baseLayer = store.makeLayer(base, 'Example gradient', 'image');
  store.doc.layers.push(baseLayer);

  // The glow sits high and right of centre, at 0.74 across and 0.30 down,
  // which is where it read best on the landscape canvas this grew out of.
  const glowX = W * 0.74;
  const glowY = H * 0.3;
  const glowR = H * 0.46;

  const glow = newCanvas(W, H);
  const gc = ctx2d(glow);
  const rg = gc.createRadialGradient(glowX, glowY, 10, glowX, glowY, glowR);
  rg.addColorStop(0, 'rgba(255,236,190,.95)');
  rg.addColorStop(0.4, 'rgba(255,170,60,.45)');
  rg.addColorStop(1, 'rgba(255,140,40,0)');
  gc.fillStyle = rg;
  gc.fillRect(0, 0, W, H);

  const glowLayer = store.makeLayer(glow, 'Example glow', 'paint');
  glowLayer.blend = 'lighter';
  store.doc.layers.push(glowLayer);

  store.doc.activeId = glowLayer.id;
  store.emit();
}
