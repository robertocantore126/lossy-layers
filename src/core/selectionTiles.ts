import { ctx2d, measureBounds, newCanvas } from './canvas';
import { reshapeAlpha } from '../effects/maps';
import { flag } from './flags';
import { intersect, rect, type Rect } from './rect';
import { ensureHot, pinTile } from './tiles/residency';
import { makeTile, rgba, TiledSurface, TILE, type Tile } from './tiles/surface';
import { breathe, finishSurface, tileOfCanvas } from './tiles/ops';
export { breathe };
import { boundsOf, inverseOf, regionToLayer, type Placement } from './transform';
import type { Size } from './types';

/**
 * A selection as tiles (M4): the same white-on-transparent mask as the
 * document-sized selection canvas, cut into 256² tiles. A tile wholly inside
 * the selection is one solid word, a tile outside it does not exist, so a
 * rectangle on a 30000×20000 document costs its edge tiles, and nothing ever
 * needs a canvas the size of the document (which cannot exist past 16384²).
 *
 * Every operation here is the canvas operation of `selection.ts`, done tile by
 * tile with the same composite modes, so for a document both can hold the two
 * agree byte for byte (`scripts/selection-tiles-regression.html`).
 */

/** Largest document side a selection keeps as one canvas. */
export const SELECTION_CANVAS_MAX = 16384;
const WHITE = 0xffffffff;

/** Whether a document's selection is kept as tiles. */
export function tiledSelection(doc: Size): boolean {
  return (flag('tileSelections') && flag('tiles')) || flag('tileSelection') || Math.max(doc.width, doc.height) > SELECTION_CANVAS_MAX;
}

/** A selection shape not yet rasterized: what the marquee and lasso tools make. */
export type MaskShape =
  | { kind: 'rect'; x: number; y: number; width: number; height: number }
  | { kind: 'ellipse'; x: number; y: number; width: number; height: number; antiAlias: boolean }
  | { kind: 'polygon'; points: readonly number[] };

function shapeBounds(shape: MaskShape): Rect {
  if (shape.kind === 'ellipse') {
    const x0 = Math.min(shape.x, shape.x + shape.width), y0 = Math.min(shape.y, shape.y + shape.height);
    return rect(Math.floor(x0) - 1, Math.floor(y0) - 1, Math.ceil(Math.abs(shape.width)) + 3, Math.ceil(Math.abs(shape.height)) + 3);
  }
  if (shape.kind === 'rect') return rect(Math.floor(shape.x), Math.floor(shape.y), Math.ceil(shape.x + shape.width) - Math.floor(shape.x), Math.ceil(shape.y + shape.height) - Math.floor(shape.y));
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i + 1 < shape.points.length; i += 2) {
    x0 = Math.min(x0, shape.points[i]!); x1 = Math.max(x1, shape.points[i]!);
    y0 = Math.min(y0, shape.points[i + 1]!); y1 = Math.max(y1, shape.points[i + 1]!);
  }
  // Antialiasing reaches one pixel past the vertices.
  return rect(Math.floor(x0) - 1, Math.floor(y0) - 1, Math.ceil(x1) - Math.floor(x0) + 2, Math.ceil(y1) - Math.floor(y0) + 2);
}

/** `maskFromRect` / `maskFromPolygon`, drawn into one tile at (`tx`, `ty`). */
function drawShape(c: CanvasRenderingContext2D, shape: MaskShape, tx: number, ty: number): void {
  c.fillStyle = '#ffffff';
  c.setTransform(1, 0, 0, 1, -tx, -ty);
  if (shape.kind === 'rect') { c.fillRect(shape.x, shape.y, shape.width, shape.height); return; }
  if (shape.kind === 'ellipse') {
    // `maskFromEllipse`; its non-antialiased form is thresholded afterwards.
    c.imageSmoothingEnabled = shape.antiAlias;
    c.beginPath();
    c.ellipse(shape.x + shape.width / 2, shape.y + shape.height / 2, Math.abs(shape.width / 2), Math.abs(shape.height / 2), 0, 0, Math.PI * 2);
    c.fill();
    return;
  }
  const p = shape.points;
  if (p.length < 6) return;
  c.beginPath();
  c.moveTo(p[0]!, p[1]!);
  for (let i = 2; i < p.length - 1; i += 2) c.lineTo(p[i]!, p[i + 1]!);
  c.closePath();
  c.fill('evenodd');
}

function tileRect(surface: TiledSurface, index: number): Rect {
  const x = (index % surface.cols) * TILE, y = Math.floor(index / surface.cols) * TILE;
  return rect(x, y, Math.min(TILE, surface.width - x), Math.min(TILE, surface.height - y));
}

/** Draw a tile as `TiledSurface.draw` does, loading it first. */
async function drawTile(c: CanvasRenderingContext2D, tile: Tile | undefined, x: number, y: number): Promise<void> {
  if (!tile) return;
  if (tile.solid !== undefined) {
    if (tile.solid) { c.fillStyle = rgba(tile.solid); c.fillRect(x, y, tile.width, tile.height); }
    return;
  }
  const release = pinTile(tile);
  try { await ensureHot(tile, false); if (tile.hot) c.drawImage(tile.hot, x, y); } finally { release(); }
}

/** A canvas' alpha as coverage in 0..1, which is what `reshapeAlpha` takes. */
function alphaOf(canvas: HTMLCanvasElement): Float32Array {
  const d = ctx2d(canvas).getImageData(0, 0, canvas.width, canvas.height).data;
  const alpha = new Float32Array(canvas.width * canvas.height);
  for (let i = 0; i < alpha.length; i++) alpha[i] = d[i * 4 + 3]! / 255;
  return alpha;
}

const isWhite = (t: Tile | undefined): boolean => t?.solid === WHITE;

/** A shape rasterized straight into tiles. */
export async function shapeSurface(shape: MaskShape, doc: Size): Promise<TiledSurface> {
  const out = new TiledSurface(doc.width, doc.height);
  const area = intersect(shapeBounds(shape), rect(0, 0, doc.width, doc.height));
  if (!area) return out;
  for (let ty = Math.floor(area.y / TILE); ty < Math.ceil((area.y + area.h) / TILE); ty++) for (let tx = Math.floor(area.x / TILE); tx < Math.ceil((area.x + area.w) / TILE); tx++) {
    await breathe();
    const index = ty * out.cols + tx, r = tileRect(out, index);
    // A tile a rectangle covers completely is 255 everywhere however its edge
    // falls, so it never needs drawing.
    if (shape.kind === 'rect' && shape.x <= r.x && shape.y <= r.y && shape.x + shape.width >= r.x + r.w && shape.y + shape.height >= r.y + r.h) {
      out.tiles.set(index, makeTile(r.w, r.h, { solid: WHITE }));
      continue;
    }
    const canvas = newCanvas(r.w, r.h);
    drawShape(ctx2d(canvas), shape, r.x, r.y);
    const tile = await tileOfCanvas(canvas);
    if (tile) out.tiles.set(index, tile);
  }
  finishSurface(out);
  return shape.kind === 'ellipse' && !shape.antiAlias ? thresholdSurface(out) : out;
}

/** Any canvas fitted to the document (`fit` in selection.ts), drawn into tiles. */
export async function canvasSurface(source: HTMLCanvasElement, doc: Size): Promise<TiledSurface> {
  const out = new TiledSurface(doc.width, doc.height);
  const same = source.width === doc.width && source.height === doc.height;
  for (let index = 0; index < out.cols * Math.ceil(doc.height / TILE); index++) {
    await breathe();
    const r = tileRect(out, index), canvas = newCanvas(r.w, r.h), c = ctx2d(canvas);
    if (same) c.drawImage(source, -r.x, -r.y);
    else { c.imageSmoothingQuality = 'high'; c.drawImage(source, -r.x, -r.y, doc.width, doc.height); }
    const tile = await tileOfCanvas(canvas);
    if (tile) out.tiles.set(index, tile);
  }
  finishSurface(out);
  return out;
}

export type SelectionOpName = 'replace' | 'add' | 'subtract' | 'intersect';
const MODE: Record<SelectionOpName, GlobalCompositeOperation> = { replace: 'copy', add: 'source-over', subtract: 'destination-out', intersect: 'destination-in' };

/** `Selection.apply` on tiles: `incoming` folded into `base` by `op`. */
export async function combineSurfaces(base: TiledSurface, incoming: TiledSurface, op: SelectionOpName): Promise<TiledSurface> {
  if (op === 'replace') return incoming;
  const out = new TiledSurface(base.width, base.height);
  const indices = new Set([...base.tiles.keys(), ...incoming.tiles.keys()]);
  for (const index of indices) {
    await breathe();
    const a = base.tiles.get(index), b = incoming.tiles.get(index);
    let shortcut: Tile | null | undefined;
    if (op === 'add') shortcut = !b ? a : !a || isWhite(b) ? b : isWhite(a) ? a : undefined;
    else if (op === 'subtract') shortcut = !b ? a : !a || isWhite(b) ? null : undefined;
    else shortcut = !a || !b ? null : isWhite(b) ? a : isWhite(a) ? b : undefined;
    if (shortcut !== undefined) { if (shortcut) out.tiles.set(index, shortcut); continue; }
    const r = tileRect(out, index), canvas = newCanvas(r.w, r.h), c = ctx2d(canvas);
    await drawTile(c, a, 0, 0);
    c.globalCompositeOperation = MODE[op];
    await drawTile(c, b, 0, 0);
    const tile = await tileOfCanvas(canvas);
    if (tile) out.tiles.set(index, tile);
  }
  finishSurface(out);
  return out;
}

/** `Selection.invert` on tiles. */
export async function invertSurface(base: TiledSurface): Promise<TiledSurface> {
  const out = new TiledSurface(base.width, base.height);
  for (let index = 0; index < base.cols * Math.ceil(base.height / TILE); index++) {
    await breathe();
    const a = base.tiles.get(index), r = tileRect(out, index);
    if (!a) { out.tiles.set(index, makeTile(r.w, r.h, { solid: WHITE })); continue; }
    if (isWhite(a)) continue;
    const canvas = newCanvas(r.w, r.h), c = ctx2d(canvas);
    c.fillStyle = '#ffffff'; c.fillRect(0, 0, r.w, r.h);
    c.globalCompositeOperation = 'destination-out';
    await drawTile(c, a, 0, 0);
    const tile = await tileOfCanvas(canvas);
    if (tile) out.tiles.set(index, tile);
  }
  finishSurface(out);
  return out;
}

/** `blurMask` on tiles: transparent past the document edge, as the canvas blur is. */
export async function featherSurface(base: TiledSurface, radius: number): Promise<TiledSurface> {
  if (radius <= 0) return base;
  const halo = Math.ceil(radius * 3 + 1), W = base.width, H = base.height, cols = base.cols;
  const out = new TiledSurface(W, H);
  const touched = new Set<number>();
  const reach = Math.ceil(halo / TILE);
  for (const index of base.tiles.keys()) {
    const tx = index % cols, ty = Math.floor(index / cols);
    for (let y = Math.max(0, ty - reach); y <= Math.min(Math.ceil(H / TILE) - 1, ty + reach); y++)
      for (let x = Math.max(0, tx - reach); x <= Math.min(cols - 1, tx + reach); x++) touched.add(y * cols + x);
  }
  for (const index of touched) {
    await breathe();
    const r = tileRect(out, index);
    const block = rect(r.x - halo, r.y - halo, r.w + 2 * halo, r.h + 2 * halo);
    const canvas = newCanvas(block.w, block.h), c = ctx2d(canvas);
    const inner = intersect(block, rect(0, 0, W, H))!;
    for (let sy = Math.floor(inner.y / TILE); sy < Math.ceil((inner.y + inner.h) / TILE); sy++)
      for (let sx = Math.floor(inner.x / TILE); sx < Math.ceil((inner.x + inner.w) / TILE); sx++)
        await drawTile(c, base.tiles.get(sy * cols + sx), sx * TILE - block.x, sy * TILE - block.y);
    const tileCanvas = newCanvas(r.w, r.h), t = ctx2d(tileCanvas);
    t.filter = `blur(${Math.max(0, radius)}px)`;
    t.drawImage(canvas, -halo, -halo);
    const tile = await tileOfCanvas(tileCanvas);
    if (tile) out.tiles.set(index, tile);
  }
  finishSurface(out);
  return out;
}

/**
 * `reshapeMask` on tiles: Select › Modify (Expand, Contract, Border).
 *
 * `reshapeMask` works on the distance to the edge, which is local: each tile is
 * rebuilt from a block of its neighbours `halo` pixels wider on every side
 * (clipped to the document, so the block's edge is the document's) and keeps
 * only its centre. `signedDistance` is exact, so a pixel of the tile gets the
 * distance the whole document would give it as long as the edge it is measured
 * to is inside the block — and every reshape saturates past its radius, so
 * anything farther only has to come out on the right side of the threshold.
 * Tiles the reshape can grow into are visited too, which is how an Expand
 * reaches past the selection it started from.
 */
export async function reshapeSurface(base: TiledSurface, fn: (sd: number, a: number) => number, halo: number): Promise<TiledSurface> {
  const W = base.width, H = base.height, cols = base.cols, pad = Math.ceil(halo);
  const out = new TiledSurface(W, H);
  const reach = Math.ceil(pad / TILE), touched = new Set<number>();
  for (const index of base.tiles.keys()) {
    const tx = index % cols, ty = Math.floor(index / cols);
    for (let y = Math.max(0, ty - reach); y <= Math.min(Math.ceil(H / TILE) - 1, ty + reach); y++)
      for (let x = Math.max(0, tx - reach); x <= Math.min(cols - 1, tx + reach); x++) touched.add(y * cols + x);
  }
  for (const index of touched) {
    await breathe();
    const r = tileRect(out, index), block = intersect(rect(r.x - pad, r.y - pad, r.w + 2 * pad, r.h + 2 * pad), rect(0, 0, W, H));
    if (!block) continue;
    const canvas = newCanvas(block.w, block.h), c = ctx2d(canvas);
    for (const [i, tile] of base.entries(block)) {
      const s = tileRect(base, i);
      await drawTile(c, tile, s.x - block.x, s.y - block.y);
    }
    const shaped = reshapeAlpha(alphaOf(canvas), { w: block.w, h: block.h }, fn);
    const image = c.createImageData(block.w, block.h);
    for (let i = 0; i < shaped.length; i++) {
      image.data[i * 4] = 255; image.data[i * 4 + 1] = 255; image.data[i * 4 + 2] = 255;
      image.data[i * 4 + 3] = Math.round(shaped[i]! * 255);
    }
    c.putImageData(image, 0, 0);
    const tileCanvas = newCanvas(r.w, r.h);
    ctx2d(tileCanvas).drawImage(canvas, block.x - r.x, block.y - r.y);
    const tile = await tileOfCanvas(tileCanvas);
    if (tile) out.tiles.set(index, tile);
  }
  finishSurface(out);
  return out;
}

/** Scale a tiled selection mask to `width` × `height` (used by Image Size). */
export async function scaleSurface(base: TiledSurface, width: number, height: number): Promise<TiledSurface> {
  const out = new TiledSurface(width, height);
  if (!base.tiles.size || width <= 0 || height <= 0) return out;
  const kx = width / base.width, ky = height / base.height;
  const rows = Math.ceil(height / TILE);
  const touched = new Set<number>();
  for (const index of base.tiles.keys()) {
    const sr = tileRect(base, index);
    const dx0 = Math.max(0, Math.floor((sr.x * kx - 1) / TILE));
    const dy0 = Math.max(0, Math.floor((sr.y * ky - 1) / TILE));
    const dx1 = Math.min(out.cols - 1, Math.floor(((sr.x + sr.w) * kx + 1) / TILE));
    const dy1 = Math.min(rows - 1, Math.floor(((sr.y + sr.h) * ky + 1) / TILE));
    for (let ty = dy0; ty <= dy1; ty++) {
      for (let tx = dx0; tx <= dx1; tx++) touched.add(ty * out.cols + tx);
    }
  }
  for (const index of touched) {
    await breathe();
    const r = tileRect(out, index);
    const srcArea = intersect(
      rect(Math.floor(r.x / kx) - 2, Math.floor(r.y / ky) - 2, Math.ceil(r.w / kx) + 4, Math.ceil(r.h / ky) + 4),
      rect(0, 0, base.width, base.height),
    );
    if (!srcArea) continue;
    const canvas = newCanvas(r.w, r.h), c = ctx2d(canvas);
    c.imageSmoothingQuality = 'high';
    c.setTransform(kx, 0, 0, ky, -r.x, -r.y);
    for (const [si, tile] of base.entries(srcArea)) {
      const sr = tileRect(base, si);
      await drawTile(c, tile, sr.x, sr.y);
    }
    const tile = await tileOfCanvas(canvas);
    if (tile) out.tiles.set(index, tile);
  }
  finishSurface(out);
  return out;
}

/** The document after a crop by (`dx`, `dy`) to `width`×`height`: what falls outside is gone. */
export async function shiftSurface(base: TiledSurface, dx: number, dy: number, width: number, height: number): Promise<TiledSurface> {
  const out = new TiledSurface(width, height);
  for (let index = 0; index < out.cols * Math.ceil(height / TILE); index++) {
    await breathe();
    const r = tileRect(out, index), src = rect(r.x + dx, r.y + dy, r.w, r.h);
    const canvas = newCanvas(r.w, r.h), c = ctx2d(canvas);
    for (const [i, tile] of base.entries(src)) {
      const s = tileRect(base, i);
      await drawTile(c, tile, s.x - src.x, s.y - src.y);
    }
    const tile = await tileOfCanvas(canvas);
    if (tile) out.tiles.set(index, tile);
  }
  finishSurface(out);
  return out;
}

/** The selection mirrored with the image (`flipped` in commands/pixels.ts). */
export async function flipSurface(base: TiledSurface, horizontal: boolean): Promise<TiledSurface> {
  const out = new TiledSurface(base.width, base.height);
  for (let index = 0; index < out.cols * Math.ceil(base.height / TILE); index++) {
    await breathe();
    const r = tileRect(out, index);
    const src = horizontal ? rect(base.width - r.x - r.w, r.y, r.w, r.h) : rect(r.x, base.height - r.y - r.h, r.w, r.h);
    const entries = base.entries(src);
    if (!entries.length) continue;
    const canvas = newCanvas(r.w, r.h), c = ctx2d(canvas);
    if (horizontal) c.setTransform(-1, 0, 0, 1, r.w, 0); else c.setTransform(1, 0, 0, -1, 0, r.h);
    for (const [i, tile] of entries) {
      const s = tileRect(base, i);
      await drawTile(c, tile, s.x - src.x, s.y - src.y);
    }
    const tile = await tileOfCanvas(canvas);
    if (tile) out.tiles.set(index, tile);
  }
  finishSurface(out);
  return out;
}

/** Each tile thresholded at half: Object Selection's Hard Edge, as `threshold` does it. */
export async function thresholdSurface(base: TiledSurface): Promise<TiledSurface> {
  const out = new TiledSurface(base.width, base.height);
  for (const [index, a] of base.tiles) {
    await breathe();
    if (a.solid !== undefined) {
      if ((a.solid >>> 24) >= 128) out.tiles.set(index, makeTile(tileRect(out, index).w, tileRect(out, index).h, { solid: WHITE }));
      continue;
    }
    const r = tileRect(out, index), canvas = newCanvas(r.w, r.h), c = ctx2d(canvas);
    await drawTile(c, a, 0, 0);
    const img = c.getImageData(0, 0, r.w, r.h), d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const on = d[i + 3]! >= 128 ? 255 : 0;
      d[i] = 255; d[i + 1] = 255; d[i + 2] = 255; d[i + 3] = on;
    }
    c.putImageData(img, 0, 0);
    const tile = await tileOfCanvas(canvas);
    if (tile) out.tiles.set(index, tile);
  }
  finishSurface(out);
  return out;
}

/** Tight bounds of the selected pixels: tile bounds, narrowed inside the tiles that are already in memory. */
export function surfaceBounds(base: TiledSurface, floor = 8): { x: number; y: number; width: number; height: number } | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const probe = newCanvas(TILE, TILE), c = ctx2d(probe);
  for (const [index, tile] of base.tiles) {
    let r = tileRect(base, index);
    if (tile.solid === 0) continue;
    if (tile.solid === undefined && tile.hot) {
      c.clearRect(0, 0, TILE, TILE); c.drawImage(tile.hot, 0, 0);
      const d = c.getImageData(0, 0, r.w, r.h).data;
      let a = r.w, b = r.h, e = -1, f = -1;
      for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) if (d[(y * r.w + x) * 4 + 3]! >= floor) { a = Math.min(a, x); e = Math.max(e, x); b = Math.min(b, y); f = Math.max(f, y); }
      if (e < 0) continue;
      r = rect(r.x + a, r.y + b, e - a + 1, f - b + 1);
    }
    x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h);
  }
  return x1 < x0 ? null : { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** A downscaled copy for the marching ants (`traceMask` reads at most `maxSide`). */
export async function surfacePreview(base: TiledSurface, maxSide = 1024): Promise<HTMLCanvasElement> {
  const k = Math.min(1, maxSide / Math.max(base.width, base.height));
  const canvas = newCanvas(Math.max(2, Math.round(base.width * k)), Math.max(2, Math.round(base.height * k)));
  const c = ctx2d(canvas);
  c.imageSmoothingQuality = 'high';
  for (const [index, tile] of base.tiles) {
    const r = tileRect(base, index);
    const x = Math.round(r.x * k), y = Math.round(r.y * k), w = Math.round((r.x + r.w) * k) - x, h = Math.round((r.y + r.h) * k) - y;
    if (w <= 0 || h <= 0) continue;
    if (tile.solid !== undefined) { if (tile.solid) { c.fillStyle = '#ffffff'; c.fillRect(x, y, w, h); } continue; }
    const release = pinTile(tile);
    try { await ensureHot(tile, false); if (tile.hot) c.drawImage(tile.hot, x, y, w, h); } finally { release(); }
  }
  return canvas;
}

function toPlacement(layer: { x: number; y: number; scaleX: number; scaleY: number; rotation?: number }): Placement {
  return { x: layer.x, y: layer.y, scaleX: layer.scaleX || 1, scaleY: layer.scaleY || 1, rotation: layer.rotation ?? 0 };
}

/** `maskToLayerSpace` for one layer-space rectangle, read from the tiles: the selection over that part of a layer. */
export async function layerMaskTile(base: TiledSurface, layer: { x: number; y: number; scaleX: number; scaleY: number; rotation?: number }, x: number, y: number, w: number, h: number): Promise<HTMLCanvasElement> {
  const out = newCanvas(w, h), c = ctx2d(out);
  const p = toPlacement(layer);
  const inv = inverseOf(p);
  if (!inv) return out;
  const docBox = boundsOf(p, x, y, w, h);
  const docArea = intersect(rect(Math.floor(docBox.x) - 1, Math.floor(docBox.y) - 1, Math.ceil(docBox.w) + 2, Math.ceil(docBox.h) + 2), rect(0, 0, base.width, base.height));
  if (!docArea) return out;
  c.imageSmoothingQuality = 'high';
  c.setTransform(inv[0], inv[1], inv[2], inv[3], inv[4] - x, inv[5] - y);
  for (const [index, tile] of base.entries(docArea)) {
    const r = tileRect(base, index);
    await drawTile(c, tile, r.x, r.y);
  }
  return out;
}

export interface DocSelection {
  /** The document-space selection mask: one canvas, or a tiled selection. */
  mask: HTMLCanvasElement | TiledSurface;
  layer: { x: number; y: number; scaleX: number; scaleY: number; rotation?: number };
  doc: { width: number; height: number };
}

/** The selection's bounds in the layer's pixel grid, rounded out, or null when nothing is selected. */
export function selectionArea(selection: DocSelection, width: number, height: number): Rect | null {
  const m = selection.mask;
  // Any selected alpha counts here: pixel edits reach the faintest feather.
  const tb = m instanceof TiledSurface ? surfaceBounds(m, 1) : null;
  const b = m instanceof TiledSurface ? tb && rect(tb.x, tb.y, tb.width, tb.height) : measureBounds(m);
  if (!b) return null;
  const sx = m.width / selection.doc.width, sy = m.height / selection.doc.height;
  const docArea = rect(b.x / sx, b.y / sy, b.w / sx, b.h / sy);
  return regionToLayer(toPlacement(selection.layer), width, height, docArea, 1);
}

/** `maskToLayerSpace` for one tile: the same transform, shifted by the tile's origin. */
export async function maskTile(selection: DocSelection, x: number, y: number, w: number, h: number): Promise<HTMLCanvasElement> {
  if (selection.mask instanceof TiledSurface) return layerMaskTile(selection.mask, selection.layer, x, y, w, h);
  const out = newCanvas(w, h), c = ctx2d(out);
  const inv = inverseOf(toPlacement(selection.layer));
  if (!inv) return out;
  c.imageSmoothingQuality = 'high';
  c.setTransform(inv[0], inv[1], inv[2], inv[3], inv[4] - x, inv[5] - y);
  c.drawImage(selection.mask, 0, 0, selection.doc.width, selection.doc.height);
  return out;
}

