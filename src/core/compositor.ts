import type { BlendMode, DocState, Layer, StrokeOverlay } from './types';
import { changeBetween, contentBounds, contentRef, ctx2d, newCanvas, resizeCanvas, type ContentRef } from './canvas';
import { intersect, intersects, rect, roundOut, snapOut, union, type Rect } from './rect';
import { tracer } from './trace';

/** Cache granularity. Small enough that a brush dab revalidates little. */
const TILE = 64;
/** Scratch canvases kept per size. */
const SCRATCH_POOL = 12;

/** One layer as the compositor last drew it. */
interface Snap {
  id: number;
  pixels: ContentRef;
  mask: ContentRef | null;
  maskEnabled: boolean;
  /** Where the pixels' reference frame sits in the document (see `ContentRef`). */
  x: number;
  y: number;
  /** The layer's own placement, which the mask shares. */
  rawX: number;
  rawY: number;
  scale: number;
  visible: boolean;
  opacity: number;
  blend: BlendMode;
  /** The document area this layer can paint, or null if it paints nothing. */
  reach: Rect | null;
}

interface Placement {
  x: number;
  y: number;
  scale: number;
}

/** Layer pixels to the document area they can affect, padded for filtering. */
function toDoc(r: Rect, t: Placement): Rect {
  return roundOut(
    { x: t.x + r.x * t.scale, y: t.y + r.y * t.scale, w: r.w * t.scale, h: r.h * t.scale },
    2 + Math.ceil(t.scale),
  );
}

function snapLayer(l: Layer): Snap {
  const b = l.visible && l.opacity > 0 ? contentBounds(l.canvas) : null;
  const pixels = contentRef(l.canvas);
  return {
    id: l.id,
    pixels,
    mask: l.mask ? contentRef(l.mask) : null,
    maskEnabled: l.maskEnabled,
    x: l.x - pixels.dx * l.scale,
    y: l.y - pixels.dy * l.scale,
    rawX: l.x,
    rawY: l.y,
    scale: l.scale,
    visible: l.visible,
    opacity: l.opacity,
    blend: l.blend,
    reach: b ? toDoc(b, l) : null,
  };
}

/**
 * The document area that differs between two states of the same layer.
 * `shown` is the live-stroke buffer the last frame drew; a commit of exactly
 * that preview only needs what the preview never showed. `adopt` is called
 * when that happens, so the caller knows the preview's area is already right.
 */
function changeArea(a: Snap, b: Snap, shown: HTMLCanvasElement | null, adopt: () => void): Rect | null {
  if (!a.reach && !b.reach) return null;
  const both = union(a.reach, b.reach);
  if (
    a.x !== b.x || a.y !== b.y || a.scale !== b.scale || a.visible !== b.visible
    || a.opacity !== b.opacity || a.blend !== b.blend || a.maskEnabled !== b.maskEnabled
    || (a.mask === null) !== (b.mask === null)
    || (a.mask !== null && (a.rawX !== b.rawX || a.rawY !== b.rawY))
  ) {
    return both;
  }
  let area: Rect | null = null;
  for (const [before, after, isMask] of [
    [a.pixels, b.pixels, false],
    [a.mask, b.mask, true],
  ] as const) {
    if (!before || !after || before.id === after.id) continue;
    const c = changeBetween(before, after, shown);
    if (!c) return both;
    if (c.shown) adopt();
    if (!c.area) continue;
    // Each surface's change is in its own reference frame.
    const frame = { x: b.rawX - after.dx * b.scale, y: b.rawY - after.dy * b.scale, scale: b.scale };
    const doc = toDoc(c.area, frame);
    // A mask only shows or hides the layer's own pixels.
    area = union(area, isMask ? intersect(doc, both) : doc);
  }
  return area;
}

function sameIds(a: readonly Snap[], ai: number, b: readonly Snap[], bi: number, n: number): boolean {
  for (let k = 0; k < n; k++) if (a[ai + k]!.id !== b[bi + k]!.id) return false;
  return true;
}

function sameKey(a: readonly unknown[] | null, b: readonly unknown[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function clipTo(c: CanvasRenderingContext2D, r: Rect): void {
  c.beginPath();
  c.rect(r.x, r.y, r.w, r.h);
  c.clip();
}

/**
 * A document-sized canvas whose content is trusted tile by tile.
 *
 * Invalidation only clears flags. Pixels are re-rendered when, and where,
 * a frame actually needs them, so a cache whose layers changed all over the
 * document costs nothing until something looks at that part of it.
 */
class TileCache {
  readonly canvas = newCanvas(1, 1);
  private w = 0;
  private h = 0;
  private cols = 0;
  private rows = 0;
  private valid = new Uint8Array(0);
  private key: unknown[] | null = null;

  /** Size the cache and name what it holds; a different name starts it over. */
  prepare(w: number, h: number, key: unknown[]): void {
    if (w !== this.w || h !== this.h) {
      resizeCanvas(this.canvas, w, h);
      this.w = w;
      this.h = h;
      this.cols = Math.ceil(w / TILE);
      this.rows = Math.ceil(h / TILE);
      this.valid = new Uint8Array(this.cols * this.rows);
      this.key = null;
    }
    if (!sameKey(this.key, key)) {
      this.valid.fill(0);
      this.key = key;
    }
  }

  private range(r: Rect): [number, number, number, number] | null {
    const c0 = Math.max(0, Math.floor(r.x / TILE));
    const r0 = Math.max(0, Math.floor(r.y / TILE));
    const c1 = Math.min(this.cols - 1, Math.ceil((r.x + r.w) / TILE) - 1);
    const r1 = Math.min(this.rows - 1, Math.ceil((r.y + r.h) / TILE) - 1);
    return c0 <= c1 && r0 <= r1 ? [c0, r0, c1, r1] : null;
  }

  invalidate(r: Rect | null): void {
    const t = r && this.range(r);
    if (!t) return;
    for (let y = t[1]; y <= t[3]; y++) this.valid.fill(0, y * this.cols + t[0], y * this.cols + t[2] + 1);
  }

  /**
   * Make `r` trustworthy, re-rendering the invalid tiles it touches in one
   * clipped pass. Returns the area re-rendered, or null if it was all valid.
   */
  ensure(r: Rect, render: (c: CanvasRenderingContext2D, area: Rect) => void): Rect | null {
    const t = this.range(r);
    if (!t) return null;
    let minC = Infinity;
    let minR = Infinity;
    let maxC = -1;
    let maxR = -1;
    for (let y = t[1]; y <= t[3]; y++) {
      for (let x = t[0]; x <= t[2]; x++) {
        if (this.valid[y * this.cols + x]) continue;
        if (x < minC) minC = x;
        if (x > maxC) maxC = x;
        if (y < minR) minR = y;
        if (y > maxR) maxR = y;
      }
    }
    if (maxC < 0) return null;

    const area = intersect(
      rect(minC * TILE, minR * TILE, (maxC + 1 - minC) * TILE, (maxR + 1 - minR) * TILE),
      rect(0, 0, this.w, this.h),
    )!;
    const c = ctx2d(this.canvas);
    c.save();
    c.imageSmoothingQuality = 'high';
    clipTo(c, area);
    render(c, area);
    c.restore();
    for (let y = minR; y <= maxR; y++) this.valid.fill(1, y * this.cols + minC, y * this.cols + maxC + 1);
    return area;
  }
}

/**
 * Flattens the layer stack into one canvas.
 *
 * A mask, if present and enabled, is applied as a `destination-in` so the
 * layer shows only where the mask is opaque. A stroke in progress is drawn
 * over whichever surface it targets, so neither the layer's pixels nor its
 * mask are touched until the pointer lifts and the tool commits.
 *
 * Built to stay fast at a thousand layers, which takes three things:
 *
 * - **Dirty regions.** Each frame compares the stack with the last one it
 *   drew and repaints only the area that differs: a brush dab, a moved
 *   layer's old and new place. Nothing changed means nothing is drawn.
 * - **Caches around the active layer.** Edits land on one layer. Everything
 *   below it, matte included, is kept flattened; so is the run of plain
 *   `source-over` layers at the top, which composites the same as a group.
 *   Other blend modes above are drawn one by one, because they depend on
 *   what is under them. Both caches track validity per tile.
 * - **Culling.** A layer is only drawn where its content reaches, so layers
 *   away from the change, and empty layers anywhere, cost nothing.
 */
export class Compositor {
  /**
   * Bumped whenever `output` changes. Lets the caller skip re-showing and
   * re-encoding a composite it has already handled.
   */
  version = 0;

  private prev: Snap[] | null = null;
  private prevMatte = '';
  private prevOverlay: { buffer: HTMLCanvasElement; reach: Rect } | null = null;
  /** Everything drawn since `takeChanged` was last called. */
  private changed: Rect | null = null;
  /** Where the output was last drawn with the grouped approximation. */
  private approx: Rect | null = null;
  /** Set by `diff` when a layer committed the very preview the last frame showed. */
  private adopted = false;

  private below = new TileCache();
  private group = new TileCache();

  private pixelPool = new Map<string, HTMLCanvasElement>();
  private maskPool = new Map<string, HTMLCanvasElement>();

  /** What the last composite did, for the tracer. Plain counters, so always kept. */
  private stats = { drawn: 0, culled: 0, resolved: 0 };

  /**
   * Pass the visible canvas to composite straight onto the screen and save a
   * full-size copy every frame.
   */
  constructor(readonly output: HTMLCanvasElement = newCanvas(1, 1)) {}

  /**
   * `exact: false` (while dragging) lets the top run of plain layers be drawn
   * as one cached group. That is the same picture up to a level or two of
   * rounding, so the next exact render redraws whatever the group touched,
   * and a settled or exported image never depends on which layer was selected.
   */
  composite(doc: DocState, overlay: StrokeOverlay | null, exact = true): HTMLCanvasElement {
    if (!tracer.enabled) return this.run(doc, overlay, exact, null);
    const info: Record<string, unknown> = {};
    const end = tracer.begin('composite', 'render', { layers: doc.layers.length, stroke: Boolean(overlay) });
    this.stats = { drawn: 0, culled: 0, resolved: 0 };
    const before = this.version;
    try {
      return this.run(doc, overlay, exact, info);
    } finally {
      end({ ...info, ...this.stats, changed: this.version !== before });
    }
  }

  /** `info`, when tracing, collects what this frame did. */
  private run(
    doc: DocState,
    overlay: StrokeOverlay | null,
    exact: boolean,
    info: Record<string, unknown> | null,
  ): HTMLCanvasElement {
    const layers = doc.layers;
    const n = layers.length;
    const W = doc.width;
    const H = doc.height;
    const docRect = rect(0, 0, W, H);
    const snaps = layers.map(snapLayer);

    const focusId = overlay ? overlay.layerId : doc.activeId;
    let split = layers.findIndex((l) => l.id === focusId);
    if (split < 0) split = n;
    const focus = layers[split] ?? null;

    // ---- what changed since the last frame
    let dirty: Rect | null;
    let cacheDirty: Rect | null;
    const resized = resizeCanvas(this.output, W, H);
    if (resized || !this.prev || this.prevMatte !== doc.matte) {
      dirty = docRect;
      cacheDirty = docRect;
    } else {
      [dirty, cacheDirty] = this.diff(this.prev, snaps, focusId);
    }
    // A stroke just committed exactly as previewed: its area is already on screen.
    const adopted = this.adopted;
    this.adopted = false;
    this.prev = snaps;
    this.prevMatte = doc.matte;

    const live = overlay && focus && overlay.layerId === focus.id ? overlay : null;
    if (live && focus) {
      const fullBuffer = rect(0, 0, live.buffer.width, live.buffer.height);
      const continuing = this.prevOverlay?.buffer === live.buffer;
      if (!continuing && this.prevOverlay) dirty = union(dirty, this.prevOverlay.reach);
      const fresh = live.takeDirty ? live.takeDirty() : fullBuffer;
      // A stroke seen for the first time is drawn whole, however much of it
      // an earlier frame may already have been told about.
      const area = continuing ? fresh : union(live.bounds?.() ?? fullBuffer, fresh);
      if (area) dirty = union(dirty, toDoc(area, focus));
      this.prevOverlay = { buffer: live.buffer, reach: toDoc(live.bounds?.() ?? fullBuffer, focus) };
    } else if (this.prevOverlay) {
      if (!adopted) dirty = union(dirty, this.prevOverlay.reach);
      this.prevOverlay = null;
    }
    if (info) info['previewAdopted'] = adopted;

    if (exact && this.approx) {
      dirty = union(dirty, this.approx);
      this.approx = null;
    }
    if (resized) this.approx = null;
    dirty = intersect(dirty, docRect);
    if (info) {
      info['dirty'] = dirty;
      info['dirtyPct'] = dirty ? Math.round((dirty.w * dirty.h * 1000) / (W * H)) / 10 : 0;
      info['cacheInvalidated'] = cacheDirty;
      info['focusIndex'] = split;
    }
    if (!dirty) return this.output;
    this.changed = union(this.changed, dirty);

    // ---- the caches either side of the focus
    const belowKey: unknown[] = [doc.matte];
    for (let i = 0; i < split; i++) belowKey.push(snaps[i]!.id);
    this.below.prepare(W, H, belowKey);
    this.below.invalidate(cacheDirty);

    // The top run of plain layers, which can be flattened as one group.
    let top = n;
    let members = 0;
    for (let i = n - 1; i > split; i--) {
      const s = snaps[i]!;
      if (s.reach && s.blend !== 'source-over') break;
      top = i;
      if (s.reach) members++;
    }
    if (members < 2 || exact) top = n;
    if (top < n) {
      const groupKey: unknown[] = [];
      for (let i = top; i < n; i++) groupKey.push(snaps[i]!.id);
      this.group.prepare(W, H, groupKey);
      this.group.invalidate(cacheDirty);
    }

    // ---- repaint the dirty region
    const d = dirty;
    const belowRebuilt = this.below.ensure(d, (c, area) => {
      c.clearRect(area.x, area.y, area.w, area.h);
      c.fillStyle = doc.matte;
      c.fillRect(area.x, area.y, area.w, area.h);
      this.drawRange(c, layers, snaps, 0, split, area);
    });

    const o = ctx2d(this.output);
    o.save();
    o.imageSmoothingQuality = 'high';
    clipTo(o, d);
    o.clearRect(d.x, d.y, d.w, d.h);
    // Whole-image draws under the clip, never source sub-rectangles: Chrome
    // rounds a sub-rectangle draw differently, which shows up as a seam.
    o.drawImage(this.below.canvas, 0, 0);

    if (focus && focus.visible && focus.opacity > 0) {
      if (live || intersects(snaps[split]!.reach, d)) this.drawLayer(o, focus, d, live);
    }
    this.drawRange(o, layers, snaps, split + 1, top, d);

    let groupRebuilt: Rect | null = null;
    if (top < n) {
      groupRebuilt = this.group.ensure(d, (c, area) => {
        c.clearRect(area.x, area.y, area.w, area.h);
        this.drawRange(c, layers, snaps, top, n, area);
      });
      o.drawImage(this.group.canvas, 0, 0);
      this.approx = union(this.approx, d);
    }
    o.restore();

    if (info) {
      info['belowRebuilt'] = belowRebuilt;
      info['groupLayers'] = n - top;
      info['groupRebuilt'] = groupRebuilt;
      info['drawnOneByOneAbove'] = top - split - 1;
    }
    this.version++;
    return this.output;
  }

  /**
   * The area of the output that has changed since the last call, or null if
   * none. An encoder working in blocks only needs to redo this much.
   */
  takeChanged(): Rect | null {
    const c = this.changed;
    this.changed = null;
    return c;
  }

  /**
   * Where two frames' stacks differ, as [everything, everything but the
   * focus]. The focus is in neither cache, so its edits never invalidate one.
   */
  private diff(prev: Snap[], next: Snap[], focusId: number | null): [Rect | null, Rect | null] {
    let all: Rect | null = null;
    let cached: Rect | null = null;
    const shown = this.prevOverlay?.buffer ?? null;
    const adopt = (): void => { this.adopted = true; };
    const add = (r: Rect | null, id: number): void => {
      if (!r) return;
      all = union(all, r);
      if (id !== focusId) cached = union(cached, r);
    };

    if (prev.length === next.length && sameIds(prev, 0, next, 0, prev.length)) {
      for (let i = 0; i < next.length; i++) add(changeArea(prev[i]!, next[i]!, shown, adopt), next[i]!.id);
      return [all, cached];
    }

    // Layers added, removed or reordered.
    const before = new Map(prev.map((s) => [s.id, s]));
    const after = new Map(next.map((s) => [s.id, s]));
    for (const s of next) {
      const p = before.get(s.id);
      add(p ? changeArea(p, s, shown, adopt) : s.reach, p ? s.id : -1);
    }
    for (const p of prev) if (!after.has(p.id)) add(p.reach, -1);

    // Only layers whose order relative to the others changed need redrawing.
    const a = prev.filter((s) => after.has(s.id));
    const b = next.filter((s) => before.has(s.id));
    let lo = 0;
    while (lo < a.length && a[lo]!.id === b[lo]!.id) lo++;
    if (lo < a.length) {
      let hi = a.length - 1;
      while (a[hi]!.id === b[hi]!.id) hi--;
      const span = hi - lo;
      let moved: Snap | null = null;
      if (sameIds(a, lo + 1, b, lo, span)) moved = a[lo]!;
      else if (sameIds(a, lo, b, lo + 1, span)) moved = a[hi]!;
      if (moved) {
        add(union(moved.reach, after.get(moved.id)!.reach), -1);
      } else {
        for (let k = lo; k <= hi; k++) {
          add(a[k]!.reach, -1);
          add(b[k]!.reach, -1);
        }
      }
    }
    return [all, cached];
  }

  private drawRange(
    c: CanvasRenderingContext2D,
    layers: readonly Layer[],
    snaps: readonly Snap[],
    from: number,
    to: number,
    clip: Rect,
  ): void {
    for (let i = from; i < to; i++) {
      if (intersects(snaps[i]!.reach, clip)) {
        this.drawLayer(c, layers[i]!, clip, null);
        this.stats.drawn++;
      } else {
        this.stats.culled++;
      }
    }
  }

  /** Draw one layer as it should appear within `clip`. */
  private drawLayer(c: CanvasRenderingContext2D, l: Layer, clip: Rect, overlay: StrokeOverlay | null): void {
    const hasMask = Boolean(l.mask) && l.maskEnabled;
    c.save();
    c.globalAlpha = l.opacity;
    c.globalCompositeOperation = l.blend;
    if (!overlay && !hasMask) {
      if (contentBounds(l.canvas)) {
        c.drawImage(l.canvas, l.x, l.y, l.canvas.width * l.scale, l.canvas.height * l.scale);
      }
    } else {
      const part = this.resolve(l, overlay, clip);
      if (part) {
        const { r, canvas } = part;
        c.drawImage(canvas, l.x + r.x * l.scale, l.y + r.y * l.scale, r.w * l.scale, r.h * l.scale);
      }
    }
    c.restore();
  }

  /**
   * The layer's final pixels inside `clip` — its own, plus any live stroke,
   * minus its mask — on a scratch canvas exactly the size of the layer-space
   * rect resolved, or null if none of the layer is in view.
   *
   * Only the part in view is worked on, so a mask or a stroke costs in
   * proportion to the area being redrawn, not to the size of the layer.
   *
   * Every draw here is a whole image at an integer offset. Chrome rounds a
   * source sub-rectangle draw with alpha differently from a whole-image one,
   * by a level or two, which would make a redrawn region visibly disagree
   * with its surroundings. Exact-size scratch canvases avoid sub-rectangles
   * altogether, and pooling them by size keeps that from allocating per frame.
   */
  private resolve(l: Layer, overlay: StrokeOverlay | null, clip: Rect): { r: Rect; canvas: HTMLCanvasElement } | null {
    const s = l.scale;
    const local = { x: (clip.x - l.x) / s, y: (clip.y - l.y) / s, w: clip.w / s, h: clip.h / s };
    // Padded so filtering at the edge reads real neighbours, and aligned so a
    // downscaled draw samples the same way whichever part is resolved.
    const r = intersect(
      snapOut(roundOut(local, Math.ceil(2 / s) + 2), TILE),
      rect(0, 0, l.canvas.width, l.canvas.height),
    );
    if (!r) return null;
    this.stats.resolved++;

    const pixels = this.scratch(this.pixelPool, r);
    const px = ctx2d(pixels);
    px.clearRect(0, 0, r.w, r.h);
    if (contentBounds(l.canvas)) px.drawImage(l.canvas, -r.x, -r.y);
    if (overlay?.target === 'pixels') {
      px.save();
      px.globalCompositeOperation = overlay.mode;
      px.globalAlpha = overlay.alpha;
      px.drawImage(overlay.buffer, -r.x, -r.y);
      px.restore();
    }

    // Then the mask, again including any live stroke aimed at it.
    let mask: HTMLCanvasElement | null = null;
    let mx = -r.x;
    let my = -r.y;
    if (overlay?.target === 'mask' && l.mask) {
      mask = this.scratch(this.maskPool, r);
      const m = ctx2d(mask);
      m.clearRect(0, 0, r.w, r.h);
      m.drawImage(l.mask, -r.x, -r.y);
      m.save();
      m.globalCompositeOperation = overlay.mode;
      m.globalAlpha = overlay.alpha;
      m.drawImage(overlay.buffer, -r.x, -r.y);
      m.restore();
      mx = 0;
      my = 0;
    } else if (l.mask && l.maskEnabled) {
      mask = l.mask;
    }
    if (mask) {
      px.save();
      px.globalCompositeOperation = 'destination-in';
      px.drawImage(mask, mx, my);
      px.restore();
    }
    return { r, canvas: pixels };
  }

  /**
   * A scratch canvas exactly `r` in size, reused across frames. Regions are
   * tile-aligned, so a handful of sizes covers almost every frame.
   */
  private scratch(pool: Map<string, HTMLCanvasElement>, r: Rect): HTMLCanvasElement {
    const key = `${r.w}x${r.h}`;
    let c = pool.get(key);
    if (c) {
      // Most recently used goes last, so the oldest is first out.
      pool.delete(key);
    } else {
      c = newCanvas(r.w, r.h);
      if (pool.size >= SCRATCH_POOL) pool.delete(pool.keys().next().value!);
    }
    pool.set(key, c);
    return c;
  }
}

/** Document space to a layer's own pixel space. */
export function toLayerSpace(p: { x: number; y: number }, l: Layer): { x: number; y: number } {
  return { x: (p.x - l.x) / l.scale, y: (p.y - l.y) / l.scale };
}
