import { intersect, rect, translate, union, type Rect } from './rect';

/** Canvas plumbing everything else builds on. */

export function newCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

/** A 2D context, or a thrown error — every caller needs one and none can recover. */
export function ctx2d(c: HTMLCanvasElement): CanvasRenderingContext2D {
  const x = c.getContext('2d');
  if (!x) throw new Error('2D canvas context unavailable');
  return x;
}

/** A copy with the same content id: same pixels, so caches carry over. */
export function copyCanvas(src: HTMLCanvasElement): HTMLCanvasElement {
  const c = newCanvas(src.width, src.height);
  const m = contentOf(src);
  // An empty canvas copies to an empty canvas, without allocating either.
  if (m.bounds) ctx2d(c).drawImage(src, 0, 0);
  contents.set(c, { id: m.id, bounds: m.bounds, from: 0, changed: null });
  return c;
}

/**
 * Set a canvas's size, touching it only if the size actually changes.
 *
 * Assigning `width` or `height` throws the backing store away and allocates a
 * new one even when the value is the same, which per frame costs more than
 * the drawing does. Callers that need a blank canvas must clear it
 * themselves; the return value says whether the resize already did.
 */
export function resizeCanvas(c: HTMLCanvasElement, w: number, h: number): boolean {
  const W = Math.max(1, Math.round(w));
  const H = Math.max(1, Math.round(h));
  if (c.width === W && c.height === H) return false;
  c.width = W;
  c.height = H;
  return true;
}

/**
 * What a canvas holds, as far as caches are concerned.
 *
 * Every canvas gets a content `id`. Two canvases with the same id hold the
 * same pixels, which is what copy-on-write produces: `copyCanvas` keeps the
 * id, so a detach does not look like an edit. Any write into a canvas that
 * already exists must go through `markDirty`, which hands out a new id and
 * records which area changed, so the compositor redraws that area alone.
 *
 * `bounds` is a conservative box around the pixels that can be non-transparent,
 * in the canvas's own coordinates, or null when the canvas is known to be
 * empty. A layer nobody has painted on is never drawn, never thumbnailed and
 * never even given a backing store.
 *
 * Kept outside the canvas, so none of it leaks into project files or history.
 */
interface Content {
  id: number;
  bounds: Rect | null;
  /** The id this content replaced, and the area that replacing it touched. */
  from: number;
  changed: Rect | null;
}

let nextContentId = 1;
const contents = new WeakMap<HTMLCanvasElement, Content>();

function contentOf(c: HTMLCanvasElement): Content {
  let m = contents.get(c);
  if (!m) {
    // Untracked canvases are assumed to be full: wrong only in being slow.
    m = { id: nextContentId++, bounds: rect(0, 0, c.width, c.height), from: 0, changed: null };
    contents.set(c, m);
  }
  return m;
}

export function contentId(c: HTMLCanvasElement): number {
  return contentOf(c).id;
}

/** Where the canvas can have visible pixels, clipped to the canvas, or null if nowhere. */
export function contentBounds(c: HTMLCanvasElement): Rect | null {
  return intersect(contentOf(c).bounds, rect(0, 0, c.width, c.height));
}

/**
 * Record an in-place write. `area` is what changed, in canvas pixels; leave
 * it out and the whole canvas counts. `grows` says whether the write can add
 * pixels (painting) or only remove them (erasing), which decides whether the
 * content bounds widen.
 */
export function markDirty(c: HTMLCanvasElement, area?: Rect | null, grows = true): void {
  const m = contentOf(c);
  const full = rect(0, 0, c.width, c.height);
  const changed = area ? intersect(area, full) : full;
  m.from = m.id;
  m.id = nextContentId++;
  m.changed = changed;
  if (grows) m.bounds = area ? union(m.bounds, changed) : full;
}

/** Declare a freshly made canvas transparent, so it costs nothing until drawn on. */
export function markEmpty(c: HTMLCanvasElement): void {
  contents.set(c, { id: nextContentId++, bounds: null, from: 0, changed: null });
}

/**
 * The area that differs between two states of a layer surface, when the
 * record of a single `markDirty` connects them (in either direction, so undo
 * and redo are as cheap as the edit was). Null means no record: the caller
 * has to assume everything changed.
 */
export function changeBetween(
  before: HTMLCanvasElement,
  beforeId: number,
  after: HTMLCanvasElement,
  afterId: number,
): Rect | null {
  const a = contentOf(after);
  if (a.id === afterId && a.from === beforeId && a.changed) return a.changed;
  const b = contentOf(before);
  if (b.id === beforeId && b.from === afterId && b.changed) return b.changed;
  return null;
}

/**
 * A copy of `src` on a canvas covering `area` of it (in `src` coordinates,
 * and free to extend past it). Used to grow a paint layer before a stroke and
 * to trim it back to its content afterwards. Nothing is drawn, and nothing
 * allocated, when the source is empty.
 */
export function reframe(src: HTMLCanvasElement, area: Rect): HTMLCanvasElement {
  const out = newCanvas(area.w, area.h);
  const b = contentBounds(src);
  const kept = intersect(b, area);
  if (kept) ctx2d(out).drawImage(src, -area.x, -area.y);
  contents.set(out, {
    id: nextContentId++,
    bounds: kept ? translate(kept, -area.x, -area.y) : null,
    from: 0,
    changed: null,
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
