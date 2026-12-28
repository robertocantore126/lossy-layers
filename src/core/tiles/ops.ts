import { ctx2d, hexToRgb, markDirty, measureBounds, newCanvas } from '../canvas';
import { flag } from '../flags';
import { rect, union, type Rect } from '../rect';
import { adoptWasmTile, ensureHot, pinTile } from './residency';
import { makeTile, rgba, TiledSurface, TILE, type Tile } from './surface';
import { wasmTier, wasmTierEnabled } from './wasmTier';

/**
 * Whole-layer edits done tile by tile (M4), for layers no canvas can hold:
 * each output tile is drawn from the source tiles it needs with the same
 * canvas operations the one-canvas command uses, so for a layer both can hold
 * the result is the same bytes (`scripts/layer-tiles-regression.html`).
 */

export function tileRect(surface: { cols: number; width: number; height: number }, index: number): Rect {
  const x = (index % surface.cols) * TILE, y = Math.floor(index / surface.cols) * TILE;
  return rect(x, y, Math.min(TILE, surface.width - x), Math.min(TILE, surface.height - y));
}

/** Draw `tile` (or the surface fill where there is none) as `TiledSurface.draw` would. */
export async function drawTile(c: CanvasRenderingContext2D, tile: Tile | undefined, x: number, y: number, w: number, h: number, fill = 0): Promise<void> {
  const solid = tile ? tile.solid : fill;
  if (solid !== undefined) { if (solid) { c.fillStyle = rgba(solid); c.fillRect(x, y, w, h); } return; }
  const release = pinTile(tile!);
  try { await ensureHot(tile!, false); if (tile!.hot) c.drawImage(tile!.hot, x, y); } finally { release(); }
}

/** A tile canvas as a tile: none when transparent on a transparent surface, a solid word when uniform opaque white. */
export async function tileOfCanvas(canvas: HTMLCanvasElement, fill = 0): Promise<Tile | null> {
  const d = ctx2d(canvas).getImageData(0, 0, canvas.width, canvas.height).data;
  let any = false, white = true;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3]) any = true;
    if (d[i] !== 255 || d[i + 1] !== 255 || d[i + 2] !== 255 || d[i + 3] !== 255) white = false;
    if (any && !white) break;
  }
  if (!any) return fill ? makeTile(canvas.width, canvas.height, { solid: 0 }) : null;
  if (white) return makeTile(canvas.width, canvas.height, { solid: 0xffffffff });
  return makeTile(canvas.width, canvas.height, { hot: await createImageBitmap(canvas) });
}

/** Publish a built surface: its identity canvas is what caches read content from. */
export function finishSurface(out: TiledSurface): TiledSurface {
  out.tilesVersion++;
  markDirty(out.identity, rect(0, 0, out.width, out.height));
  return out;
}

/** Give the event loop a turn every 4 ms (`changedLayers`) or 12 ms via MessageChannel (Part 11.5). */
let sliceStart = 0;
export async function breathe(): Promise<void> {
  const now = performance.now();
  const limit = flag('changedLayers') ? 4 : 12;
  if (now - sliceStart < limit) return;
  await new Promise<void>((resolve) => { const channel = new MessageChannel(); channel.port1.onmessage = () => resolve(); channel.port2.postMessage(0); });
  sliceStart = performance.now();
}

/** Clockwise quarter turns. */
export type QuarterTurn = 1 | 2 | 3;

/** The surface turned by quarter turns, pixel for pixel. */
export async function turnTiles(base: TiledSurface, q: QuarterTurn): Promise<TiledSurface> {
  base.flushRaster();
  const W = base.width, H = base.height, out = q === 2 ? new TiledSurface(W, H, base.fill) : new TiledSurface(H, W, base.fill);
  for (let index = 0; index < out.cols * Math.ceil(out.height / TILE); index++) {
    const r = tileRect(out, index);
    // The part of the source that lands on this tile.
    const src = q === 1 ? rect(r.y, H - r.x - r.w, r.h, r.w) : q === 2 ? rect(W - r.x - r.w, H - r.y - r.h, r.w, r.h) : rect(W - r.y - r.h, r.x, r.h, r.w);
    const parts: { tile: Tile | undefined; at: Rect }[] = [];
    for (let sy = Math.floor(src.y / TILE); sy < Math.ceil((src.y + src.h) / TILE); sy++) for (let sx = Math.floor(src.x / TILE); sx < Math.ceil((src.x + src.w) / TILE); sx++) {
      const i = sy * base.cols + sx;
      parts.push({ tile: base.tiles.get(i), at: tileRect(base, i) });
    }
    if (parts.every((p) => !p.tile)) continue;
    const one = parts[0]!.tile ? parts[0]!.tile.solid : base.fill;
    if (one !== undefined && parts.every((p) => (p.tile ? p.tile.solid : base.fill) === one)) { out.tiles.set(index, makeTile(r.w, r.h, { solid: one })); continue; }
    await breathe();
    const canvas = newCanvas(r.w, r.h), c = ctx2d(canvas);
    c.imageSmoothingEnabled = false;
    if (q === 1) c.setTransform(0, 1, -1, 0, H - r.x, -r.y);
    else if (q === 2) c.setTransform(-1, 0, 0, -1, W - r.x, H - r.y);
    else c.setTransform(0, -1, 1, 0, -r.x, W - r.y);
    for (const { tile, at } of parts) await drawTile(c, tile, at.x, at.y, at.w, at.h, base.fill);
    const tile = await tileOfCanvas(canvas, base.fill);
    if (tile) out.tiles.set(index, tile);
  }
  return finishSurface(out);
}

/** The tight box around a surface's pixels: `bounds()` stops at whole tiles. */
export async function surfaceExtent(s: TiledSurface): Promise<Rect | null> {
  s.flushRaster();
  if (s.fill >>> 24) return rect(0, 0, s.width, s.height);
  let box: Rect | null = null;
  const entries = [...s.tiles].filter(([, t]) => t.solid !== 0);
  // The last tile early: what lies between two far corners need not be read.
  if (entries.length > 1) entries.splice(1, 0, entries.pop()!);
  for (const [index, tile] of entries) {
    const r = tileRect(s, index);
    if (box && r.x >= box.x && r.y >= box.y && r.x + r.w <= box.x + box.w && r.y + r.h <= box.y + box.h) continue;
    if (tile.solid !== undefined) { box = box ? union(box, r) : r; continue; }
    await breathe();
    const canvas = newCanvas(r.w, r.h);
    await drawTile(ctx2d(canvas), tile, 0, 0, r.w, r.h);
    const b = measureBounds(canvas);
    if (b) { const at = rect(r.x + b.x, r.y + b.y, b.w, b.h); box = box ? union(box, at) : at; }
  }
  return box;
}

/** `flipped` (commands/pixels.ts) on tiles: the surface mirrored within its own extent. */
export async function flipTiles(base: TiledSurface, horizontal: boolean): Promise<TiledSurface> {
  base.flushRaster();
  const out = new TiledSurface(base.width, base.height, base.fill);
  const rows = Math.ceil(base.height / TILE);
  const aligned = horizontal ? base.width % TILE === 0 : base.height % TILE === 0;
  if (flag('kernelPool') && wasmTierEnabled() && aligned) {
    const dedup = new Map<number, Tile>();
    const solids: { index: number; tile: Tile }[] = [];
    const pending: { index: number; src: Tile; w: number; h: number }[] = [];
    let allBacked = true;
    outer: for (let ty = 0; ty < rows; ty++) for (let tx = 0; tx < out.cols; tx++) {
      const dstIdx = ty * out.cols + tx;
      const srcTx = horizontal ? out.cols - 1 - tx : tx;
      const srcTy = horizontal ? ty : rows - 1 - ty;
      const srcTile = base.tiles.get(srcTy * base.cols + srcTx);
      if (!srcTile) continue;
      if (srcTile.solid !== undefined) { solids.push({ index: dstIdx, tile: srcTile }); continue; }
      if (srcTile.wasmId === undefined) { allBacked = false; break outer; }
      pending.push({ index: dstIdx, src: srcTile, w: srcTile.width, h: srcTile.height });
    }
    if (allBacked) {
      for (const s of solids) out.tiles.set(s.index, s.tile);
      const tier = await wasmTier();
      const uniqueSrc: { src: Tile; w: number; h: number }[] = [];
      const seen = new Set<number>();
      for (const p of pending) { if (!seen.has(p.src.id)) { seen.add(p.src.id); uniqueSrc.push({ src: p.src, w: p.w, h: p.h }); } }
      for (let i = 0; i < uniqueSrc.length; i += 32) {
        const batch = uniqueSrc.slice(i, i + 32);
        const results = await tier.runKernels(batch.map(b => ({
          kernel: horizontal ? 'flip_h' : 'flip_v', params: [], srcWasmId: b.src.wasmId!,
          blockW: b.w, blockH: b.h, cropX: 0, cropY: 0, w: b.w, h: b.h,
        })));
        batch.forEach((b, k) => {
          const r = results[k]!;
          const t = r.solid !== undefined
            ? makeTile(b.w, b.h, { solid: r.solid, alphaBox: r.alphaBox })
            : makeTile(b.w, b.h, { alphaBox: r.alphaBox });
          if (r.wasmId !== undefined) adoptWasmTile(t, r.wasmId);
          dedup.set(b.src.id, t);
        });
      }
      for (const p of pending) out.tiles.set(p.index, dedup.get(p.src.id)!);
      return finishSurface(out);
    }
  }
  for (let index = 0; index < out.cols * rows; index++) {
    await breathe();
    const r = tileRect(out, index);
    const src = horizontal ? rect(base.width - r.x - r.w, r.y, r.w, r.h) : rect(r.x, base.height - r.y - r.h, r.w, r.h);
    const canvas = newCanvas(r.w, r.h), c = ctx2d(canvas);
    if (horizontal) c.setTransform(-1, 0, 0, 1, r.w, 0); else c.setTransform(1, 0, 0, -1, 0, r.h);
    let drew = false;
    for (let sy = Math.floor(src.y / TILE); sy < Math.ceil((src.y + src.h) / TILE); sy++) for (let sx = Math.floor(src.x / TILE); sx < Math.ceil((src.x + src.w) / TILE); sx++) {
      const s = tileRect(base, sy * base.cols + sx), tile = base.tiles.get(sy * base.cols + sx);
      if (!tile && !base.fill) continue;
      drew = true;
      await drawTile(c, tile, s.x - src.x, s.y - src.y, s.w, s.h, base.fill);
    }
    if (!drew) continue;
    const tile = await tileOfCanvas(canvas, base.fill);
    if (tile) out.tiles.set(index, tile);
  }
  return finishSurface(out);
}

/**
 * A layer-space picture composited onto every tile it reaches: `paint` draws
 * into a tile-sized canvas already translated to layer coordinates, the
 * selection (`mask`) cuts it, and it goes onto the tile with `mode`. This is a
 * tool drawing a layer-sized buffer and drawing that buffer onto the layer,
 * without either canvas.
 */
export async function paintTiles(
  base: TiledSurface,
  paint: (c: CanvasRenderingContext2D) => void,
  mask: ((x: number, y: number, w: number, h: number) => Promise<HTMLCanvasElement>) | null,
  area: Rect | null,
  mode: GlobalCompositeOperation,
): Promise<TiledSurface> {
  base.flushRaster();
  const out = new TiledSurface(base.width, base.height, base.fill);
  out.tiles = new Map(base.tiles);
  const a = area ?? rect(0, 0, base.width, base.height);
  for (let ty = Math.max(0, Math.floor(a.y / TILE)); ty < Math.min(Math.ceil(base.height / TILE), Math.ceil((a.y + a.h) / TILE)); ty++)
    for (let tx = Math.max(0, Math.floor(a.x / TILE)); tx < Math.min(base.cols, Math.ceil((a.x + a.w) / TILE)); tx++) {
      await breathe();
      const index = ty * base.cols + tx, r = tileRect(base, index), old = base.tiles.get(index);
      const layer = newCanvas(r.w, r.h), p = ctx2d(layer);
      p.setTransform(1, 0, 0, 1, -r.x, -r.y);
      paint(p);
      p.setTransform(1, 0, 0, 1, 0, 0);
      if (mask) { p.globalCompositeOperation = 'destination-in'; p.drawImage(await mask(r.x, r.y, r.w, r.h), 0, 0); }
      const canvas = newCanvas(r.w, r.h), c = ctx2d(canvas);
      await drawTile(c, old, 0, 0, r.w, r.h, base.fill);
      c.globalCompositeOperation = mode;
      c.drawImage(layer, 0, 0);
      const tile = await tileOfCanvas(canvas, base.fill);
      if (tile) out.tiles.set(index, tile); else out.tiles.delete(index);
    }
  return finishSurface(out);
}

/** `eraseSurface` / `clearLayerSelection` on tiles: the selected part taken out. */
export async function eraseTiles(
  base: TiledSurface,
  mask: (x: number, y: number, w: number, h: number) => Promise<HTMLCanvasElement>,
  area: Rect,
): Promise<TiledSurface> {
  base.flushRaster();
  const out = new TiledSurface(base.width, base.height, base.fill);
  out.tiles = new Map(base.tiles);
  for (let ty = Math.max(0, Math.floor(area.y / TILE)); ty < Math.min(Math.ceil(base.height / TILE), Math.ceil((area.y + area.h) / TILE)); ty++)
    for (let tx = Math.max(0, Math.floor(area.x / TILE)); tx < Math.min(base.cols, Math.ceil((area.x + area.w) / TILE)); tx++) {
      await breathe();
      const index = ty * base.cols + tx, r = tileRect(base, index), old = base.tiles.get(index);
      if (!old && !base.fill) continue;
      const canvas = newCanvas(r.w, r.h), c = ctx2d(canvas);
      await drawTile(c, old, 0, 0, r.w, r.h, base.fill);
      c.globalCompositeOperation = 'destination-out';
      c.drawImage(await mask(r.x, r.y, r.w, r.h), 0, 0);
      const tile = await tileOfCanvas(canvas, base.fill);
      if (tile) out.tiles.set(index, tile); else out.tiles.delete(index);
    }
  return finishSurface(out);
}

/**
 * `fillSurface` (commands/pixels.ts) on tiles: `color` painted over the
 * surface, inside `mask` when given (a function giving the selection over a
 * layer-space tile), keeping the original alpha when `keepAlpha`.
 */
export async function fillTiles(
  base: TiledSurface,
  color: string,
  mask: ((x: number, y: number, w: number, h: number) => Promise<HTMLCanvasElement>) | null,
  area: Rect | null,
  keepAlpha: boolean,
): Promise<TiledSurface> {
  base.flushRaster();
  if (flag('kernelPool') && !mask && !area && !keepAlpha) {
    const [r, g, b] = hexToRgb(color);
    const word = ((r & 255) | ((g & 255) << 8) | ((b & 255) << 16) | (255 << 24)) >>> 0;
    return finishSurface(new TiledSurface(base.width, base.height, word));
  }
  const out = new TiledSurface(base.width, base.height, base.fill);
  out.tiles = new Map(base.tiles);
  const a = area ?? rect(0, 0, base.width, base.height);
  for (let ty = Math.max(0, Math.floor(a.y / TILE)); ty < Math.min(Math.ceil(base.height / TILE), Math.ceil((a.y + a.h) / TILE)); ty++)
    for (let tx = Math.max(0, Math.floor(a.x / TILE)); tx < Math.min(base.cols, Math.ceil((a.x + a.w) / TILE)); tx++) {
      await breathe();
      const index = ty * base.cols + tx, r = tileRect(base, index), old = base.tiles.get(index);
      const canvas = newCanvas(r.w, r.h), c = ctx2d(canvas);
      await drawTile(c, old, 0, 0, r.w, r.h, base.fill);
      const before = keepAlpha ? c.getImageData(0, 0, r.w, r.h) : null;
      const paint = newCanvas(r.w, r.h), p = ctx2d(paint);
      p.fillStyle = color; p.fillRect(0, 0, r.w, r.h);
      if (mask) { p.globalCompositeOperation = 'destination-in'; p.drawImage(await mask(r.x, r.y, r.w, r.h), 0, 0); }
      c.drawImage(paint, 0, 0);
      if (before) {
        // `Store.preserveAlpha`: the old alpha, and the old colour where the edit erased it.
        const next = c.getImageData(0, 0, r.w, r.h);
        for (let i = 0; i < next.data.length; i += 4) {
          const alpha = before.data[i + 3]!;
          if (!next.data[i + 3] && alpha) for (let k = 0; k < 3; k++) next.data[i + k] = before.data[i + k]!;
          next.data[i + 3] = alpha;
        }
        c.putImageData(next, 0, 0);
      }
      const tile = await tileOfCanvas(canvas, base.fill);
      if (tile) out.tiles.set(index, tile); else out.tiles.delete(index);
    }
  return finishSurface(out);
}
