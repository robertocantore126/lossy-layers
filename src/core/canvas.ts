import { intersect, rect, translate, union, type Rect } from './rect';
import { trackAllocation } from './trace';

/** Canvas plumbing everything else builds on. */

/**
 * The most pixels a canvas can hold and still give out a 2D context.
 *
 * Every browser caps a canvas by area, not by side: Chrome's limit is 16384 on
 * a side and about 268 Mpx of area, so 16384² works and 20000×20000 does not,
 * however legal the document is. `newCanvas` sets the size and says nothing;
 * the failure arrives later, from the first `ctx2d`, as "2D canvas context
 * unavailable" — far from the operation that asked for it. Paths that can be
 * handed a whole document go through `docCanvas` instead.
 */
export const MAX_CANVAS_PIXELS = 268_435_456;
/** Chrome's limit on one canvas side, the same one `TiledSurface` materializes under. */
export const MAX_CANVAS_SIDE = 16384;

/** A document area too large to be one canvas, caught where it is asked for. */
export class DocumentTooLarge extends Error {
  constructor(readonly width: number, readonly height: number, readonly what: string) {
    super(`${what} needs a ${width}×${height} canvas (${(width * height / 1e6).toFixed(1)} MP); a canvas holds at most ${MAX_CANVAS_SIDE} px a side and ${(MAX_CANVAS_PIXELS / 1e6).toFixed(0)} MP`);
    this.name = 'DocumentTooLarge';
  }
}

/** Whether a canvas of this size can still give out a 2D context. */
export function canHoldCanvas(w: number, h: number): boolean {
  return w > 0 && h > 0 && w <= MAX_CANVAS_SIDE && h <= MAX_CANVAS_SIDE && w * h <= MAX_CANVAS_PIXELS;
}

/**
 * A canvas for a document-sized area, or a typed refusal.
 *
 * For the paths that still work on the whole document at once. Callers that
 * can check first should — a tool can put the refusal in the status bar and
 * leave the document alone — but one that cannot should let this throw rather
 * than fail later inside the canvas.
 */
export function docCanvas(w: number, h: number, what: string): HTMLCanvasElement {
  if (!canHoldCanvas(w, h)) throw new DocumentTooLarge(Math.round(w), Math.round(h), what);
  return newCanvas(w, h);
}

export function newCanvas(w: number, h: number): HTMLCanvasElement {
  const c = typeof document === 'undefined' ? new OffscreenCanvas(Math.max(1, Math.round(w)), Math.max(1, Math.round(h))) as unknown as HTMLCanvasElement : document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  // A document-sized buffer is the cost most tools hide; charge it to the span
  // that asked for it, while a trace records (a no-op otherwise).
  trackAllocation(c.width * c.height, 'canvas');
  if (typeof document !== 'undefined') c.addEventListener('contextlost', event => { event.preventDefault(); globalThis.dispatchEvent(new Event('lossy-canvas-lost')); });
  return c;
}

/** CPU pixel-work surface: choose this before its first draw/readback. */
export function newReadableCanvas(w: number, h: number): HTMLCanvasElement {
  const c = newCanvas(w, h);
  if (!c.getContext('2d', { willReadFrequently: true })) throw new Error('2D canvas context unavailable');
  return c;
}

/**
 * A copy for pixel work: `getImageData`, a loop, `putImageData`. The context
 * is created with `willReadFrequently`, which keeps the canvas in CPU memory;
 * on a GPU-backed canvas every `getImageData` is a slow readback, and Chrome
 * warns about exactly this pattern. Must be the canvas's first context.
 */
export function readableCopy(src: HTMLCanvasElement): HTMLCanvasElement {
  const c = newCanvas(src.width, src.height);
  const x = c.getContext('2d', { willReadFrequently: true });
  if (!x) throw new Error('2D canvas context unavailable');
  x.drawImage(src, 0, 0);
  return c;
}

/** A 2D context, or a thrown error — every caller needs one and none can recover. */
export function ctx2d(c: HTMLCanvasElement): CanvasRenderingContext2D {
  const x = c.getContext('2d');
  if (!x) throw new Error('2D canvas context unavailable');
  return x;
}

/**
 * A copy of `src`. By default it is new content as far as caches know, since
 * whoever asked for a copy usually means to draw on it without saying where.
 * `keepId` is for a copy-on-write detach whose every later write is reported
 * through `markDirty`: the copy keeps the source's content id and bounds, so
 * the detach itself costs no redraw.
 */
export function copyCanvas(src: HTMLCanvasElement, keepId = false): HTMLCanvasElement {
  const c = newCanvas(src.width, src.height);
  const m = contentOf(src);
  // An empty canvas copies to an empty canvas, without allocating either.
  if (m.bounds) ctx2d(c).drawImage(src, 0, 0);
  // A plain copy is about to be drawn on without saying where, so its bounds
  // are unknown, whatever the source's were.
  if (keepId) contents.set(c, { ...m });
  return c;
}

/**
 * Resize a canvas, unless it is already that size.
 *
 * Assigning `width` resets the bitmap even when the value has not changed, and
 * a reset drops the backing store. The composite output and both viewport
 * canvases come through here once per frame, so at a 3000 square document that
 * is a 36 MB buffer handed back to the allocator two or three times per pointer
 * move, before any encoding has happened at all. Callers that relied on the
 * reset to clear a canvas of the size they asked for must clear it themselves.
 */
export function resizeCanvas(c: HTMLCanvasElement, w: number, h: number): boolean {
  const W = Math.max(1, Math.round(w));
  const H = Math.max(1, Math.round(h));
  if (c.width === W && c.height === H) return false;
  c.width = W;
  c.height = H;
  trackAllocation(W * H, 'resize');
  // Bounds recorded at the old size would cap a reused canvas (a scratch
  // shared by layers of different sizes) to the first one's area: whatever
  // is drawn next can reach the whole new canvas.
  const m = contents.get(c);
  if (m) contents.set(c, { id: nextContentId++, from: 0, changed: null, dx: 0, dy: 0, bounds: rect(0, 0, W, H) });
  return true;
}

/**
 * What a canvas holds, as far as caches are concerned.
 *
 * Every canvas gets a content `id`. Two canvases with the same id hold the
 * same pixels. A new canvas, or a plain copy, gets an id of its own; writes
 * into a canvas that keeps its identity are reported with `markDirty`
 * (`Store.touchPixels` does it), which hands out a new id and records which
 * area changed, so the compositor redraws that area alone.
 *
 * Ids are relative to a reference frame. `reframe` (cropping a paint layer to
 * its content, or widening it again before an edit) keeps the id and records
 * the offset to that frame in `dx`/`dy`, because the layer's position moves by
 * the same amount: the document looks exactly the same, and the compositor,
 * comparing in the reference frame, sees no change at all.
 *
 * `bounds` is a conservative box around the pixels that can be non-transparent,
 * in the canvas's own coordinates, or null when the canvas is known to be
 * empty. Unknown means the whole canvas: wrong only in being slow.
 *
 * Kept outside the canvas, so none of it leaks into project files or history.
 */
export interface ContentRef {
  id: number;
  /** The id this content replaced, and what replacing it touched (reference frame), null if unknown. */
  from: number;
  changed: Rect | null;
  /** Pixel (u, v) of this canvas is pixel (u + dx, v + dy) of the reference frame. */
  dx: number;
  dy: number;
}

interface Content extends ContentRef {
  bounds: Rect | null;
}

let nextContentId = 1;
const contents = new WeakMap<HTMLCanvasElement, Content>();

function contentOf(c: HTMLCanvasElement): Content {
  let m = contents.get(c);
  if (!m) {
    m = { id: nextContentId++, from: 0, changed: null, dx: 0, dy: 0, bounds: rect(0, 0, c.width, c.height) };
    contents.set(c, m);
  }
  return m;
}

/**
 * The live content record, for change detection only: its `id`, `dx`, `dy`
 * and `bounds` object change exactly when `contentRef` or `contentBounds`
 * could answer differently. Callers never write it.
 */
export function contentStamp(c: HTMLCanvasElement): Readonly<ContentRef & { bounds: Rect | null }> {
  return contentOf(c);
}

/** A snapshot of the canvas's content identity, for comparing frames. */
export function contentRef(c: HTMLCanvasElement): ContentRef {
  const m = contentOf(c);
  return { id: m.id, from: m.from, changed: m.changed, dx: m.dx, dy: m.dy };
}

/** Where the canvas can have visible pixels, clipped to the canvas, or null if nowhere. */
export function contentBounds(c: HTMLCanvasElement): Rect | null {
  return intersect(contentOf(c).bounds, rect(0, 0, c.width, c.height));
}

/** Whether the bounds are only the canvas itself, i.e. nobody has said where the pixels are. */
export function boundsUnknown(c: HTMLCanvasElement): boolean {
  const b = contentOf(c).bounds;
  return b !== null && b.x <= 0 && b.y <= 0 && b.x + b.w >= c.width && b.y + b.h >= c.height;
}

/**
 * Record an in-place write. `area` is what changed, in canvas pixels; leave
 * it out when unknown and the whole canvas counts as changed. `grows` says
 * whether the write can add pixels (painting) or only remove them, which
 * decides whether the content bounds widen.
 */
export function markDirty(c: HTMLCanvasElement, area?: Rect | null, grows = true): void {
  const m = contentOf(c);
  const full = rect(0, 0, c.width, c.height);
  const changed = area ? intersect(area, full) : full;
  m.from = m.id;
  m.id = nextContentId++;
  m.changed = changed ? translate(changed, m.dx, m.dy) : null;
  if (grows) m.bounds = area ? union(m.bounds, changed) : full;
}

/** Declare a canvas transparent, so it is never drawn until something is drawn on it. */
export function markEmpty(c: HTMLCanvasElement): void {
  contents.set(c, { id: nextContentId++, from: 0, changed: null, dx: 0, dy: 0, bounds: null });
}

/**
 * Measure where the pixels really are, reading the canvas back. For after an
 * edit that did not say where it drew; the read costs one transfer.
 */
export function measureBounds(c: HTMLCanvasElement): Rect | null {
  const m = contentOf(c);
  const b = intersect(m.bounds, rect(0, 0, c.width, c.height));
  if (!b) { m.bounds = null; return null; }
  const a = ctx2d(c).getImageData(b.x, b.y, b.w, b.h).data;
  let x0 = b.w, y0 = b.h, x1 = -1, y1 = -1;
  for (let y = 0; y < b.h; y++) {
    const o = y * b.w * 4 + 3;
    let first = -1;
    for (let x = 0; x < b.w; x++) if (a[o + x * 4] !== 0) { first = x; break; }
    if (first < 0) continue;
    let last = first;
    for (let x = b.w - 1; x > first; x--) if (a[o + x * 4] !== 0) { last = x; break; }
    if (first < x0) x0 = first;
    if (last > x1) x1 = last;
    if (y < y0) y0 = y;
    y1 = y;
  }
  m.bounds = x1 < 0 ? null : rect(b.x + x0, b.y + y0, x1 + 1 - x0, y1 + 1 - y0);
  return m.bounds;
}

/**
 * The area, in the reference frame, that differs between two states of a
 * surface, when the record of a single `markDirty` connects them, in either
 * direction, so undo and redo cost what the edit did. Null means no record,
 * and everything must be assumed changed.
 */
export function changeBetween(before: ContentRef, after: ContentRef): Rect | null | undefined {
  if (before.id === after.id) return null;
  if (after.from === before.id && after.changed) return after.changed;
  if (before.from === after.id && before.changed) return before.changed;
  return undefined;
}

/**
 * A copy of `src` on a canvas covering `area` of it (in `src` coordinates,
 * and free to extend past it). Used to grow a paint layer before an edit and
 * to trim it back to its content afterwards. The content keeps its id, with
 * the offset recorded, so the swap costs no redraw. Nothing is drawn when the
 * source is empty.
 */
export function reframe(src: HTMLCanvasElement, area: Rect): HTMLCanvasElement {
  const out = newCanvas(area.w, area.h);
  const m = contentOf(src);
  const kept = intersect(contentBounds(src), area);
  if (kept) ctx2d(out).drawImage(src, -area.x, -area.y);
  contents.set(out, {
    ...m,
    bounds: kept ? translate(kept, -area.x, -area.y) : null,
    dx: m.dx + area.x,
    dy: m.dy + area.y,
  });
  return out;
}

export function clear(c: HTMLCanvasElement): void {
  ctx2d(c).clearRect(0, 0, c.width, c.height);
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Scale factor that fits `w x h` inside `maxW x maxH`, never enlarging past 1. */
export function fitScale(w: number, h: number, maxW: number, maxH: number): number {
  return Math.min(1, Math.min(maxW / w, maxH / h));
}

export function toBlob(c: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((res) => c.toBlob((b) => res(b), type, quality));
}

export function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = () => rej(new Error('image failed to decode'));
    i.src = src;
  });
}

export function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1048576).toFixed(2)} MB`;
}

export function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  if (!m) return [255, 255, 255];
  return [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16)];
}

/** Copy content bookkeeping without copying pixels (tile-surface COW metadata). */
export function inheritContent(source: HTMLCanvasElement, target: HTMLCanvasElement): void {
  contents.set(target, { ...contentOf(source) });
}
