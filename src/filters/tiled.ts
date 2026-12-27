import { bandWindow, rasterBandSurface } from './rasterBands';
import { scanlineSurface } from './scanlines';
import FilterWorker from './filter.worker?worker&inline';
import { WorkerPool } from '../core/workerPool';
import { flag } from '../core/flags';
import { wasmTier, wasmTierEnabled } from '../core/tiles/wasmTier';
import { ctx2d, markDirty, newCanvas } from '../core/canvas';
import { intersect, rect } from '../core/rect';
import { ensureHot, evictNow, pinTile } from '../core/tiles/residency';
import { makeTile, rgba, TiledSurface, TILE, type Tile } from '../core/tiles/surface';
import type { ParamValues } from '../core/types';
import { breathe, maskTile, selectionArea, type DocSelection } from '../core/selectionTiles';
export { maskTile, selectionArea, type DocSelection };
import { clampedArea } from './run';
import type { Filter } from './types';

/**
 * Filters on a tiled layer, one 256² output tile at a time (M4).
 *
 * `runFilter` needs the whole layer as one canvas, which is where the 16384²
 * wall is. A filter that declares a `halo` promises its output pixel depends
 * only on the input within that distance, so each output tile can be made from
 * the tile plus its halo: the neighbouring tiles drawn into a block, the layer
 * edge repeated outward exactly as `clampedArea` does, the filter run on the
 * block, the centre kept. Nothing larger than (256 + 2·halo)² is allocated,
 * and the result is the same bytes `runFilter` gives on the materialized layer
 * (`scripts/tile-filters-regression.html` compares every halo filter).
 *
 * A selection is read straight from the document-space mask into each tile,
 * so no layer-sized mask is built either; tiles outside its bounds keep their
 * identity. Position-dependent filters must explicitly implement `applyAt`.
 */

export function isTileFilter(f: Filter, width?: number, height?: number): boolean {
  // A written-but-unproven tile path must not be promoted: it would run where the
  // canvas path cannot, so a wrong result would never be compared against anything.
  if (f.tileUnproven) return false;
  if (f.wholeBands && width !== undefined && height !== undefined && cutBands(f, width, height)) return false;
  return typeof f.halo === 'function' || typeof f.applyAt === 'function' || typeof f.scanline === 'function';
}

/** Whether a layer this size cuts the filter's strips into windows. */
export function cutBands(f: Filter, width: number, height: number): boolean {
  return !!f.rasterBands && (f.rasterBands === 'horizontal' ? width : height) > bandWindow.px;
}

interface TileJob {
  filter: string; values: ParamValues; width: number; height: number; bitmap: ImageBitmap;
  position?: [number, number, number, number];
}
interface TileReply { id: number; error?: string; bitmap: ImageBitmap }
let tilePool: WorkerPool<TileJob, TileReply> | undefined;

export interface TiledFilterOptions {
  selection?: DocSelection | null;
  /** Transparency lock: keep every pixel's alpha, as `Store.preserveAlpha` does. */
  preserveAlpha?: boolean;
  signal?: AbortSignal;
  onProgress?(done: number, total: number): void;
}

/** `Store.preserveAlpha` on one tile: alpha from `before`, colour from `before` where the filter erased it. */
function keepAlpha(tile: HTMLCanvasElement, before: HTMLCanvasElement): void {
  const c = ctx2d(tile);
  const next = c.getImageData(0, 0, tile.width, tile.height);
  const original = ctx2d(before).getImageData(0, 0, tile.width, tile.height);
  for (let i = 0; i < next.data.length; i += 4) {
    const alpha = original.data[i + 3]!;
    if (!next.data[i + 3] && alpha) for (let k = 0; k < 3; k++) next.data[i + k] = original.data[i + k]!;
    next.data[i + 3] = alpha;
  }
  c.putImageData(next, 0, 0);
}

function isTransparent(c: HTMLCanvasElement): boolean {
  const d = ctx2d(c).getImageData(0, 0, c.width, c.height).data;
  for (let i = 3; i < d.length; i += 4) if (d[i]) return false;
  return true;
}

/**
 * `f` over `source` (never modified), as a new surface sharing every tile the
 * filter cannot change. Resolves to null when a selection covers none of the
 * layer. Rejects with an `AbortError` when `signal` aborts.
 */
export async function filterSurface(source: TiledSurface, f: Filter, values: ParamValues, opts: TiledFilterOptions = {}): Promise<TiledSurface | null> {
  if (!isTileFilter(f, source.width, source.height)) throw new Error(`${f.id} is position-dependent and cannot run per tile`);
  source.flushRaster();
  const W = source.width, H = source.height, full = rect(0, 0, W, H);
  const selection = opts.selection ?? null;
  const area = selection ? selectionArea(selection, W, H) : full;
  if (!area) return null;
  const streamed = f.scanline ? await scanlineSurface(source, f, values, opts.signal) : f.rasterBands ? await rasterBandSurface(source, f, values, opts.signal) : null;
  const halo = streamed ? 0 : Math.max(0, Math.ceil(f.applyAt ? (f.tileHalo?.(values, W, H) ?? 0) : f.halo!(values)));
  // Identities, not pixels: tiles are immutable, so edits made while this
  // awaits cannot change what is filtered. Callers validate before publishing.
  const inputs = new Map(source.tiles);
  const cols = source.cols;
  const output = new TiledSurface(W, H, source.fill);
  output.tiles = new Map(inputs);

  /** A block whose every input pixel is one colour gives the same tile anywhere (the halo contract), for a deterministic filter. */
  const uniform = new Map<string, Tile | null>();
  const colourOf = (index: number): number | undefined => {
    const t = inputs.get(index);
    return t ? t.solid : source.fill;
  };

  const tx0 = Math.floor(area.x / TILE), ty0 = Math.floor(area.y / TILE);
  const tx1 = Math.ceil((area.x + area.w) / TILE), ty1 = Math.ceil((area.y + area.h) / TILE);
  const total = (tx1 - tx0) * (ty1 - ty0);
  let done = 0;
  const pool = !streamed && flag('tileFilterWorkers') && (f.pure || f.tilePure) ? tilePool ??= new WorkerPool(() => new FilterWorker()) : null;
  const processTile = async (tx: number, ty: number): Promise<void> => {
    await breathe();
    opts.signal?.throwIfAborted();
    const x = tx * TILE, y = ty * TILE, w = Math.min(TILE, W - x), h = Math.min(TILE, H - y);
    const index = ty * cols + tx;
    const reach = rect(x - halo, y - halo, w + 2 * halo, h + 2 * halo);
    // Positional filters retain the canvas edge (transparent beyond it), unlike halo filters.
    const block = f.applyAt ? intersect(reach, full)! : reach;
    const cropX = x - block.x, cropY = y - block.y;
    const inner = intersect(block, full)!;
    const sx0 = Math.floor(inner.x / TILE), sy0 = Math.floor(inner.y / TILE);
    const sx1 = Math.ceil((inner.x + inner.w) / TILE), sy1 = Math.ceil((inner.y + inner.h) / TILE);

    // Uniform input and no selection: one filtered tile per colour and size.
    let colour = colourOf(sy0 * cols + sx0);
    for (let sy = sy0; sy < sy1 && colour !== undefined; sy++) for (let sx = sx0; sx < sx1; sx++) {
      if (colourOf(sy * cols + sx) !== colour) { colour = undefined; break; }
    }
    // Only a `pure` filter is deterministic: Noise would repeat one tile.
    const uniformKey = colour !== undefined && !selection && f.pure && !f.applyAt ? `${colour}:${w}:${h}` : null;
    if (uniformKey && uniform.has(uniformKey)) {
      const shared = uniform.get(uniformKey)!;
      if (shared) output.tiles.set(index, shared); else output.tiles.delete(index);
      opts.onProgress?.(++done, total);
      return;
    }

    const held: (() => void)[] = [];
    try {
      const pixels = newCanvas(inner.w, inner.h), p = ctx2d(pixels);
      for (let sy = sy0; sy < sy1; sy++) for (let sx = sx0; sx < sx1; sx++) {
        const sw = Math.min(TILE, W - sx * TILE), sh = Math.min(TILE, H - sy * TILE);
        const dx = sx * TILE - inner.x, dy = sy * TILE - inner.y;
        const tile = inputs.get(sy * cols + sx);
        if (!tile) {
          if (source.fill) { p.fillStyle = rgba(source.fill); p.fillRect(dx, dy, sw, sh); }
          continue;
        }
        held.push(pinTile(tile));
        // Drawn exactly as `TiledSurface.draw` draws a tile into `materialize`.
        if (tile.solid !== undefined) { if (tile.solid) { p.fillStyle = rgba(tile.solid); p.fillRect(dx, dy, sw, sh); } continue; }
        await ensureHot(tile, false);
        if (!tile.hot) throw new Error('tile has no pixels');
        p.drawImage(tile.hot, dx, dy, sw, sh);
      }
      opts.signal?.throwIfAborted();
      const padded = clampedArea(pixels, block.x - inner.x, block.y - inner.y, block.w, block.h);
      let filtered: HTMLCanvasElement | ImageBitmap;
      if (streamed) {
        const r = rect(x, y, w, h);
        await streamed.ready(r);
        filtered = streamed.materialize(r);
      } else if (pool) {
        // Transfer premultiplied raster storage, avoiding a get/put ImageData roundtrip.
        const reply = await pool.run(async () => {
          const bitmap = await createImageBitmap(padded);
          return [{ filter: f.id, values, width: padded.width, height: padded.height, bitmap,
            position: f.applyAt ? [block.x, block.y, W, H] : undefined }, [bitmap]];
        });
        filtered = reply.bitmap;
      } else filtered = f.applyAt ? f.applyAt(padded, values, block.x, block.y, W, H) : f.apply(padded, values);
      try {
        opts.signal?.throwIfAborted();
        const out = newCanvas(w, h), o = ctx2d(out);
        const before = (): HTMLCanvasElement => {
          const b = newCanvas(w, h);
          ctx2d(b).drawImage(pixels, inner.x - x, inner.y - y);
          return b;
        };
        if (!selection) {
          o.drawImage(filtered, -cropX, -cropY);
        } else {
          // `mixInto`: source × (1 − m) + result × m, two premultiplied cut-outs added.
          const mask = await maskTile(selection, x, y, w, h);
          o.drawImage(pixels, inner.x - x, inner.y - y);
          o.globalCompositeOperation = 'destination-out';
          o.drawImage(mask, 0, 0);
          const inside = newCanvas(w, h), ic = ctx2d(inside);
          ic.drawImage(filtered, -cropX, -cropY);
          ic.globalCompositeOperation = 'destination-in';
          ic.drawImage(mask, 0, 0);
          o.globalCompositeOperation = 'lighter';
          o.drawImage(inside, 0, 0);
          o.globalCompositeOperation = 'source-over';
        }
        opts.signal?.throwIfAborted();
        if (opts.preserveAlpha) keepAlpha(out, before());
        let result: Tile | null;
        if (!source.fill && isTransparent(out)) result = null;
        else result = makeTile(w, h, { hot: await createImageBitmap(out) });
        if (result) output.tiles.set(index, result); else output.tiles.delete(index);
        if (uniformKey) uniform.set(uniformKey, result);
      } finally { if ('close' in filtered) filtered.close(); }
    } finally {
      for (const release of held) release();
    }
    opts.signal?.throwIfAborted();
    opts.onProgress?.(++done, total);
    // New tiles are hot bitmaps; let eviction compress them as they pile up
    // instead of at the end, or a whole-layer filter holds the layer in RAM.
    if (done % 32 === 0) await evictNow();
  };
  if (!pool) {
    for (let ty = ty0; ty < ty1; ty++) for (let tx = tx0; tx < tx1; tx++) await processTile(tx, ty);
  } else {
    // At most capacity tile+halo blocks exist at once, including loading and result installation.
    let cursor = 0;
    const lanes = Array.from({ length: Math.min(total, pool.capacity) }, async () => {
      for (;;) {
        opts.signal?.throwIfAborted();
        const i = cursor++;
        if (i >= total) return;
        await processTile(tx0 + i % (tx1 - tx0), ty0 + Math.floor(i / (tx1 - tx0)));
      }
    });
    const results = await Promise.allSettled(lanes);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
  opts.signal?.throwIfAborted();
  output.tilesVersion++;
  // The identity canvas is what the compositor and caches read content from.
  markDirty(output.identity, full);
  return output;
}

/**
 * A downscaled preview of `f` on `source`, at most `maxPixels`, made without a
 * layer-sized canvas: the surface draws itself at the proxy scale and pixel
 * sizes scale with it (as the dialog's proxy preview does). Returns the small
 * result and its scale; the compositor draws it enlarged.
 */
/** A tile-aligned `area` of `source` as one canvas, built from the tiles one at
 * a time (solid tiles as fills), never through `materialize`. */
async function tileBlock(source: TiledSurface, area: { x: number; y: number; w: number; h: number }, signal?: AbortSignal): Promise<HTMLCanvasElement> {
  const block = newCanvas(area.w, area.h), b = ctx2d(block), cols = source.cols;
  for (let ty = Math.floor(area.y / TILE); ty * TILE < area.y + area.h; ty++) for (let tx = Math.floor(area.x / TILE); tx * TILE < area.x + area.w; tx++) {
    signal?.throwIfAborted();
    const x = tx * TILE - area.x, y = ty * TILE - area.y, tile = source.tiles.get(ty * cols + tx);
    const solid = tile ? tile.solid : source.fill;
    if (solid !== undefined) { if (solid) { b.fillStyle = rgba(solid); b.fillRect(x, y, Math.min(TILE, source.width - tx * TILE), Math.min(TILE, source.height - ty * TILE)); } continue; }
    const release = pinTile(tile!);
    try { await ensureHot(tile!, false); if (tile!.hot) b.drawImage(tile!.hot, x, y); } finally { release(); }
  }
  return block;
}

export async function proxyOf(source: TiledSurface, maxPixels: number, signal?: AbortSignal): Promise<{ canvas: HTMLCanvasElement; k: number }> {
  source.flushRaster();
  const W = source.width, H = source.height;
  const k0 = Math.min(1, Math.sqrt(maxPixels / (W * H)));
  const canvas = newCanvas(Math.max(1, Math.round(W * k0)), Math.max(1, Math.round(H * k0)));
  const k = canvas.width / W, ky = canvas.height / H;
  const c = ctx2d(canvas);
  c.imageSmoothingQuality = 'high';
  if (flag('tileMinis') && wasmTierEnabled() && k <= 0.25 && ky <= 0.25) {
    try {
      const mini = await (await wasmTier()).surfaceMiniCanvas(source, k <= 0.0625 && ky <= 0.0625 ? 2 : 1);
      signal?.throwIfAborted();
      if (mini) { c.drawImage(mini, 0, 0, canvas.width, canvas.height); return { canvas, k }; }
    } catch { /* fall through to block path */ }
  }
  if (k === 1 && ky === 1) {
    for (let y = 0; y < H; y += 2048) for (let x = 0; x < W; x += 2048) {
      signal?.throwIfAborted();
      const r = rect(x, y, Math.min(2048, W - x), Math.min(2048, H - y));
      c.drawImage(await tileBlock(source, r, signal), x, y); await evictNow();
    }
    return { canvas, k };
  }
  // Block by block of the proxy, each drawn from its exact source rectangle.
  // Drawing every tile into a rounded rectangle (87.4 px as 87 or 88) warped
  // the image on a grid; the segmentation models read that as content (IoU
  // against one whole-image downscale fell to 0.16 on a 3000-px document).
  // A source block is about 2048 px, plus the reach of the downscale filter,
  // and its tiles are loaded only while drawn: `ready()` would make the whole
  // layer hot.
  // Its edges sit on the tile grid with a margin of 8 proxy pixels: against one
  // whole-image downscale (3000x2100 photo) that measured mean 0.0006, max 1,
  // where unaligned blocks gave 0.06 / 14 and rounded tiles 1.13 / 84. A side
  // with an odd length still differs (5000x3333: 0.14 / 11): the browser
  // filters that whole level differently than any block of it.
  const step = Math.max(1, Math.floor(2048 * Math.min(k, ky))), margin = Math.ceil(8 / Math.min(k, ky)) + 2;
  for (let dy = 0; dy < canvas.height; dy += step) for (let dx = 0; dx < canvas.width; dx += step) {
    signal?.throwIfAborted();
    const dw = Math.min(step, canvas.width - dx), dh = Math.min(step, canvas.height - dy);
    const sx = dx / k, sy = dy / ky, sw = dw / k, sh = dh / ky;
    const x0 = Math.max(0, Math.floor((sx - margin) / TILE) * TILE), y0 = Math.max(0, Math.floor((sy - margin) / TILE) * TILE);
    const area = intersect(rect(0, 0, W, H), rect(x0, y0, Math.ceil((sx + sw + margin) / TILE) * TILE - x0, Math.ceil((sy + sh + margin) / TILE) * TILE - y0));
    if (!area) continue;
    c.drawImage(await tileBlock(source, area, signal), sx - area.x, sy - area.y, sw, sh, dx, dy, dw, dh);
    await evictNow();
  }
  return { canvas, k };
}
