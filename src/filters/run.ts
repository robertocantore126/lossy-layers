import FilterWorker from './filter.worker?worker&inline';
import { WorkerPool } from '../core/workerPool';
import { flag } from '../core/flags';
import { ctx2d, measureBounds, newCanvas, readableCopy } from '../core/canvas';
import { intersect, rect, type Rect } from '../core/rect';
import type { ParamSpec, ParamValues } from '../core/types';
import type { Filter } from './types';

/**
 * Running a filter on a layer's pixels, the way PhotoCraft's `algo` crate
 * does it, within what a canvas filter can promise:
 *
 * - Selection-aware: the result is mixed into the original by the
 *   selection's coverage, `o + (v − o) · k`, so a feathered selection gives a
 *   feathered edit.
 * - Region-aware: a filter that declares its `halo` (how far it reads past an
 *   output pixel) runs only over the selection's bounds plus that halo, which
 *   is what makes filtering a small selection on a big layer cheap.
 * - Edge-clamped: the same filters read past the canvas edge as the edge
 *   pixels repeated rather than as transparency, so a blur does not fade the
 *   border of a photo into nothing (Photoshop's behaviour).
 *
 * A filter without a halo (one whose result depends on where a pixel is: a
 * grid, a centre, a whole-image pass) gets the whole canvas, as before.
 */

/** A selection, already in the layer's pixel grid (see `maskToLayerSpace`). */
export interface RunOptions {
  mask?: HTMLCanvasElement | null;
}

/** Whether a range parameter is a size in pixels, which a downscaled preview must scale too. */
export function isPixelParam(spec: ParamSpec): boolean {
  return spec.kind === 'range' && (spec.unit ?? '').trim() === 'px';
}

/** Parameters for running at `k` times the size: pixel sizes shrink with the picture. */
export function scaleParams(f: Filter, values: ParamValues, k: number): ParamValues {
  if (k === 1) return values;
  const out: ParamValues = { ...values };
  for (const s of f.params) {
    if (!isPixelParam(s) || typeof out[s.key] !== 'number') continue;
    const v = (out[s.key] as number) * k;
    // Keep within the spec, except below its minimum: a 2 px block at quarter
    // size is a half-pixel block, which the filter rounds as it would anyway.
    out[s.key] = s.kind === 'range' ? Math.min(s.max, v) : v;
  }
  return out;
}

/**
 * The `w × h` area of `src` at (`x`, `y`), reading outside the canvas as its
 * nearest edge pixel.
 */
export function clampedArea(src: HTMLCanvasElement, x: number, y: number, w: number, h: number): HTMLCanvasElement {
  const out = newCanvas(w, h);
  const c = ctx2d(out);
  c.imageSmoothingEnabled = false;
  const W = src.width, H = src.height;
  // The part inside the canvas, then edge rows and columns stretched outward.
  const ix0 = Math.max(0, x), iy0 = Math.max(0, y);
  const ix1 = Math.min(W, x + w), iy1 = Math.min(H, y + h);
  if (ix1 <= ix0 || iy1 <= iy0) return out;
  const dx = ix0 - x, dy = iy0 - y, iw = ix1 - ix0, ih = iy1 - iy0;
  c.drawImage(src, ix0, iy0, iw, ih, dx, dy, iw, ih);
  const left = dx, right = w - dx - iw, top = dy, bottom = h - dy - ih;
  if (left > 0) c.drawImage(src, ix0, iy0, 1, ih, 0, dy, left, ih);
  if (right > 0) c.drawImage(src, ix1 - 1, iy0, 1, ih, dx + iw, dy, right, ih);
  if (top > 0) c.drawImage(out, 0, dy, w, 1, 0, 0, w, top);
  if (bottom > 0) c.drawImage(out, 0, dy + ih - 1, w, 1, 0, dy + ih, w, bottom);
  return out;
}

/** `src` with `result` laid over `area`, weighted by the mask's coverage there (all of it without one). */
function mixInto(src: HTMLCanvasElement, result: HTMLCanvasElement, area: Rect, mask: HTMLCanvasElement | null): HTMLCanvasElement {
  const out = newCanvas(src.width, src.height);
  const o = ctx2d(out);
  o.drawImage(src, 0, 0);
  if (!mask) {
    o.clearRect(area.x, area.y, area.w, area.h);
    o.drawImage(result, area.x, area.y);
    return out;
  }
  // source × (1 − m) + result × m, in premultiplied terms: two cut-outs added.
  o.globalCompositeOperation = 'destination-out';
  o.drawImage(mask, 0, 0);
  const inside = newCanvas(area.w, area.h);
  const ic = ctx2d(inside);
  ic.drawImage(result, 0, 0);
  ic.globalCompositeOperation = 'destination-in';
  ic.drawImage(mask, -area.x, -area.y);
  o.globalCompositeOperation = 'lighter';
  o.drawImage(inside, area.x, area.y);
  return out;
}

/** The filter applied to `src` (never modified), limited to the mask when there is one. */
export function runFilter(f: Filter, src: HTMLCanvasElement, values: ParamValues, opts: RunOptions = {}): HTMLCanvasElement {
  const mask = opts.mask ?? null;
  const full = rect(0, 0, src.width, src.height);
  if (!f.halo) {
    const result = f.apply(src, values);
    return mask ? mixInto(src, result, full, mask) : result;
  }
  const area = mask ? intersect(measureBounds(mask), full) : full;
  // Nothing selected on this layer: nothing changes.
  if (!area) return src;
  const halo = Math.max(0, Math.ceil(f.halo(values)));
  const padded = clampedArea(src, area.x - halo, area.y - halo, area.w + halo * 2, area.h + halo * 2);
  const filtered = f.apply(padded, values);
  const result = newCanvas(area.w, area.h);
  ctx2d(result).drawImage(filtered, -halo, -halo);
  // Alpha stays where the layer had it outside its own edge: the clamp only
  // fed the filter, it did not extend the layer.
  return mixInto(src, result, area, mask);
}

interface FilterJob { filter: string; values: ParamValues; width: number; height: number; pixels: Uint8ClampedArray<ArrayBuffer> }
interface FilterReply { id: number; error?: string; pixels: Uint8ClampedArray<ArrayBuffer> }
let filterPool: WorkerPool<FilterJob, FilterReply> | undefined;
/** Tile/halo worker path; plugins and position-dependent filters keep the synchronous runner. */
export async function runFilterAsync(f: Filter, src: HTMLCanvasElement, values: ParamValues, opts: RunOptions = {}, signal?: AbortSignal): Promise<HTMLCanvasElement> {
  if (!flag('filterWorkers') || !f.pure) return runFilter(f, src, values, opts);
  const pool = filterPool ??= new WorkerPool(() => new FilterWorker());
  const full = rect(0, 0, src.width, src.height), mask = opts.mask ?? null;
  if (!f.halo) {
    // A position-dependent filter cannot be cut into blocks, but it needs no
    // main thread either: the whole picture goes to one worker.
    const reply = await pool.run(() => {
      const pixels = readableCopy(src).getContext('2d')!.getImageData(0, 0, src.width, src.height).data;
      return [{ filter: f.id, values: { ...values }, width: src.width, height: src.height, pixels }, [pixels.buffer]];
    }, signal);
    signal?.throwIfAborted();
    const result = newCanvas(src.width, src.height);
    ctx2d(result).putImageData(new ImageData(reply.pixels, src.width, src.height), 0, 0);
    return mask ? mixInto(src, result, full, mask) : result;
  }
  const area = mask ? intersect(measureBounds(mask), full) : full;
  if (!area) return src;
  const halo = Math.max(0, Math.ceil(f.halo(values))), filtered = newCanvas(area.w, area.h);
  const jobs: Promise<void>[] = [];
  for (let y = area.y; y < area.y + area.h; y += 512) for (let x = area.x; x < area.x + area.w; x += 512) {
    const w = Math.min(512, area.x + area.w - x), h = Math.min(512, area.y + area.h - y);
    jobs.push(pool.run(() => {
      const padded = clampedArea(src, x - halo, y - halo, w + 2 * halo, h + 2 * halo);
      const pixels = ctx2d(padded).getImageData(0, 0, padded.width, padded.height).data;
      return [{ filter: f.id, values: { ...values }, width: padded.width, height: padded.height, pixels }, [pixels.buffer]];
    }, signal).then(reply => {
      const tile = newCanvas(w + 2 * halo, h + 2 * halo);
      ctx2d(tile).putImageData(new ImageData(reply.pixels, tile.width, tile.height), 0, 0);
      ctx2d(filtered).drawImage(tile, halo, halo, w, h, x - area.x, y - area.y, w, h);
    }));
  }
  await Promise.all(jobs); signal?.throwIfAborted();
  return mixInto(src, filtered, area, mask);
}
