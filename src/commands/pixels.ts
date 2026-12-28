import { boundsOf, drawPlaced, placementOf } from '../core/transform';
import { contentBounds, ctx2d, newCanvas } from '../core/canvas';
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
  drawPlaced(c, placementOf(l), store.maskedPixels(l));
  return out;
}

/**
 * The selected part of one layer, as `selectedRegion(store, layerInDoc(...))`
 * would give it, but drawn and read only where the layer and the selection
 * overlap. The document-sized route read all of a 4096² document back for a
 * small lasso: 126 ms of a 177 ms Cut.
 */
export function selectedLayerRegion(store: Store, l: Layer, overrideMask?: HTMLCanvasElement | null): Region | null {
  const { width: dw, height: dh } = store.doc, sel = overrideMask !== undefined ? overrideMask : store.selection.mask;
  // Where the mask can have pixels, as its writes recorded it: a superset,
  // read from no pixels. Not Selection.bounds(), which is measured on a 512 px
  // copy and drops faint alpha, so a feather's tail would be cut off the copy.
  const sb = sel ? contentBounds(sel) : null;
  if (sel && !sb) return null;
  store.materialize(l);
  const plane = boundsOf(placementOf(l), 0, 0, l.canvas.width, l.canvas.height);
  let x0 = Math.max(0, Math.floor(plane.x)), y0 = Math.max(0, Math.floor(plane.y)), x1 = Math.min(dw, Math.ceil(plane.x + plane.w)), y1 = Math.min(dh, Math.ceil(plane.y + plane.h));
  if (sel && sb) { const kx = sel.width / dw, ky = sel.height / dh; x0 = Math.max(x0, Math.floor(sb.x / kx)); y0 = Math.max(y0, Math.floor(sb.y / ky)); x1 = Math.min(x1, Math.ceil((sb.x + sb.w) / kx)); y1 = Math.min(y1, Math.ceil((sb.y + sb.h) / ky)); }
  if (x1 <= x0 || y1 <= y0) return null;
  const work = newCanvas(x1 - x0, y1 - y0), c = ctx2d(work);
  c.imageSmoothingQuality = 'high';
  c.translate(-x0, -y0);
  drawPlaced(c, placementOf(l), store.maskedPixels(l));
  if (sel) { c.setTransform(1, 0, 0, 1, 0, 0); c.globalCompositeOperation = 'destination-in'; c.drawImage(sel, -x0, -y0, dw, dh); }
  const b = alphaBounds(work);
  if (!b) return null;
  const out = newCanvas(b.width, b.height);
  ctx2d(out).drawImage(work, -b.x, -b.y);
  return { canvas: out, x: x0 + b.x, y: y0 + b.y };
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
export function fillSurface(surface: HTMLCanvasElement, color: string, layer: Layer, store: Store, overrideMask?: HTMLCanvasElement | null): void {
  const sel = overrideMask !== undefined ? overrideMask : store.selection.mask;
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
export function eraseSurface(surface: HTMLCanvasElement, layer: Layer, store: Store, overrideMask?: HTMLCanvasElement | null): void {
  const sel = overrideMask !== undefined ? overrideMask : store.selection.mask;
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
