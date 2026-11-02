import { scaleXOf, scaleYOf } from '../core/transform';
import { ctx2d, newCanvas } from '../core/canvas';
import { maskToLayerSpace } from '../core/selection';
import type { Store } from '../core/store';
import type { Layer, Size } from '../core/types';
import { reshapeAlpha } from '../effects/maps';

/** A region of document pixels: a canvas and where its top-left sits. */
export interface Region {
  canvas: HTMLCanvasElement;
  x: number;
  y: number;
}

/** The bounding box of every pixel that is not fully transparent. */
export function alphaBounds(c: HTMLCanvasElement): { x: number; y: number; width: number; height: number } | null {
  const { width: w, height: h } = c;
  const d = ctx2d(c).getImageData(0, 0, w, h).data;
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4 + 3;
    for (let x = 0; x < w; x++) {
      if (d[row + x * 4] === 0) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      y1 = y;
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

/** A layer as it looks in the document (placement and mask applied), document-sized. */
export function layerInDoc(store: Store, l: Layer): HTMLCanvasElement {
  const out = newCanvas(store.doc.width, store.doc.height);
  const c = ctx2d(out);
  c.imageSmoothingQuality = 'high';
  c.drawImage(store.maskedPixels(l), l.x, l.y, l.canvas.width * scaleXOf(l), l.canvas.height * scaleYOf(l));
  return out;
}

/**
 * The selected part of a document-sized canvas, cropped to what is left.
 * Without a selection, everything non-transparent. Null when nothing remains.
 */
export function selectedRegion(store: Store, src: HTMLCanvasElement): Region | null {
  const sel = store.selection.mask;
  let work = src;
  if (sel) {
    work = newCanvas(src.width, src.height);
    const c = ctx2d(work);
    c.drawImage(src, 0, 0);
    c.globalCompositeOperation = 'destination-in';
    c.drawImage(sel, 0, 0, src.width, src.height);
  }
  const b = alphaBounds(work);
  if (!b) return null;
  const out = newCanvas(b.width, b.height);
  ctx2d(out).drawImage(work, -b.x, -b.y);
  return { canvas: out, x: b.x, y: b.y };
}

/**
 * Paint `color` into a layer surface, inside the selection when there is one.
 * Caller has pushed history and detached the surface.
 */
export function fillSurface(surface: HTMLCanvasElement, color: string, layer: Layer, store: Store): void {
  const sel = store.selection.mask;
  const paint = newCanvas(surface.width, surface.height);
  const p = ctx2d(paint);
  p.fillStyle = color;
  p.fillRect(0, 0, paint.width, paint.height);
  if (sel) {
    p.globalCompositeOperation = 'destination-in';
    p.drawImage(maskToLayerSpace(sel, layer, store.doc), 0, 0);
  }
  ctx2d(surface).drawImage(paint, 0, 0);
}

/** Erase the selected part of a surface (a mask: hide it). */
export function eraseSurface(surface: HTMLCanvasElement, layer: Layer, store: Store): void {
  const sel = store.selection.mask;
  if (!sel) return;
  const c = ctx2d(surface);
  c.save();
  c.globalCompositeOperation = 'destination-out';
  c.drawImage(maskToLayerSpace(sel, layer, store.doc), 0, 0);
  c.restore();
}

/** A canvas mirrored in place. */
export function flipped(src: HTMLCanvasElement, horizontal: boolean): HTMLCanvasElement {
  const out = newCanvas(src.width, src.height);
  const c = ctx2d(out);
  c.translate(horizontal ? src.width : 0, horizontal ? 0 : src.height);
  c.scale(horizontal ? -1 : 1, horizontal ? 1 : -1);
  c.drawImage(src, 0, 0);
  return out;
}

/**
 * Reshape a selection mask by distance to its edge, as Select › Modify does.
 * `fn` maps signed distance (negative inside) to coverage.
 *
 * A tiled selection goes through `reshapeSurface` instead, which does the same
 * arithmetic on a padded block per tile.
 */
export function reshapeMask(mask: HTMLCanvasElement, doc: Size, fn: (sd: number, a: number) => number): HTMLCanvasElement {
  const w = doc.width;
  const h = doc.height;
  const src = newCanvas(w, h);
  const sc = ctx2d(src);
  sc.drawImage(mask, 0, 0, w, h);
  const img = sc.getImageData(0, 0, w, h);
  const d = img.data;
  const alpha = new Float32Array(w * h);
  for (let i = 0; i < alpha.length; i++) alpha[i] = d[i * 4 + 3]! / 255;
  const shaped = reshapeAlpha(alpha, { w, h }, fn);
  for (let i = 0; i < shaped.length; i++) {
    d[i * 4] = 255;
    d[i * 4 + 1] = 255;
    d[i * 4 + 2] = 255;
    d[i * 4 + 3] = Math.round(shaped[i]! * 255);
  }
  sc.putImageData(img, 0, 0);
  return src;
}
