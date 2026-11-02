import { scaleXOf, scaleYOf } from './transform';
import { flag, flagNumber } from './flags';
import { intersect, rect, type Rect } from './rect';
import type { DocState } from './types';

/**
 * Which path draws the interactive view: the GPU engine, a view worker, or
 * this thread.
 *
 * Until now the rule was the layer count — at least 1024 layers went to the
 * worker, everything else was composed on the main thread — and the count is
 * the wrong variable. A 100 MP picture with six layers was drawn
 * synchronously and stuttered; a collage of 1100 stickers the size of a
 * postage stamp was sent to a worker whose frame is a round trip behind the
 * pointer. What a frame costs is the pixels it has to move, not how many
 * entries the layer list has, so that is what is counted here: for each
 * visible layer, the part of it inside the view, in megapixels, plus a small
 * charge per layer for its draw call.
 *
 * The result is a number in "layer-megapixels per frame", which is what the
 * thresholds below are set in, and it is comparable between documents of very
 * different shapes: 6 layers covering a 100 MP canvas costs ~600, and 1100
 * 64-pixel stickers cost ~26 (their pixels) rather than 1100 (their count).
 */
export type ViewRoute = 'engine' | 'worker' | 'sync';

/** The part of the document a frame shows, and how tightly. */
export interface ViewFrame {
  rect: Rect;
  scale: number;
}

const MP = 1e6;

/**
 * What one layer adds to a frame even when it covers almost nothing: a draw
 * call, a blend state, a clip. Without it, a thousand small stickers would be
 * counted as free and the worker would never see them.
 */
const PER_LAYER_MP = 0.02;

/**
 * Layer-megapixels one frame of `view` has to move, or the whole document when
 * `view` is not known yet (`viewSettled`, the engine pump).
 *
 * Only visible layers inside the view are counted, and layers outside it are
 * skipped by their rect: a frame zoomed into a corner of a heavy document is
 * cheap for the layers that are not in that corner, which is exactly what the
 * old count could not express.
 */
export function viewCost(doc: DocState, view: ViewFrame | null): number {
  const whole = rect(0, 0, doc.width, doc.height);
  const area = view ? intersect(view.rect, whole) : whole;
  if (!area) return 0;
  let px = 0, layers = 0;
  for (const l of doc.layers) {
    if (!l.visible || l.opacity <= 0) continue;
    const w = (l.surface?.width ?? l.canvas.width) * scaleXOf(l);
    const h = (l.surface?.height ?? l.canvas.height) * scaleYOf(l);
    const r = intersect(rect(l.x, l.y, w, h), area);
    if (!r) continue;
    const n = r.w * r.h;
    // A mask is a second pass over the same pixels. Read the surface field
    // first: `mask` is a getter that materialises the whole canvas, which this
    // cost probe must never pay for (and cannot over 16384 px a side).
    px += (l.maskEnabled !== false && (l.maskSurface || l.mask)) ? n * 2 : n;
    layers++;
  }
  return px / MP + layers * PER_LAYER_MP;
}

/**
 * Whether the view worker should compose this frame.
 *
 * Both gates have to pass: the document has to be big enough that moving the
 * composition off this thread is worth a round trip (a 4 MP picture with a
 * thousand stickers is answered faster here than in a worker, however much
 * per-layer work it has), and the frame has to carry enough layer pixels for
 * the worker to earn its latency back.
 */
export function admitsWorker(doc: DocState, view: ViewFrame | null): boolean {
  if (!flag('admitByCost')) return doc.layers.length >= 1024;
  if (doc.width * doc.height < flagNumber('workerMinDocMP', 8) * MP) return false;
  return viewCost(doc, view) >= flagNumber('workerMinCost', 24);
}

/** Whether the GPU engine should compose this frame; it has the same shape. */
export function admitsEngine(doc: DocState, view: ViewFrame | null): boolean {
  // The engine is the default for every interactive frame, small documents
  // included: choosing the route by size sent the same frames to a CPU worker
  // (or to this thread) and the view stuttered there. The engine returns null
  // and the frame falls back to the CPU when it is unavailable or a feature is
  // outside its shaders; the thresholds below still apply with
  // `?perf=-engineAlways`.
  if (flag('engineAlways')) return true;
  if (!flag('admitByCost')) return doc.layers.length >= flagNumber('gpuEngineMinLayers', 1024);
  if (doc.width * doc.height < flagNumber('engineMinDocMP', 16) * MP) return false;
  return viewCost(doc, view) >= flagNumber('engineMinCost', 64);
}
