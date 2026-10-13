/** Axis-aligned rectangles, for dirty regions and content bounds. */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function rect(x: number, y: number, w: number, h: number): Rect {
  return { x, y, w, h };
}

export function isEmpty(r: Rect | null): r is null {
  return !r || r.w <= 0 || r.h <= 0;
}

/** The smallest rect holding both. `null` stands for nothing. */
export function union(a: Rect | null, b: Rect | null): Rect | null {
  if (isEmpty(a)) return isEmpty(b) ? null : b;
  if (isEmpty(b)) return a;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  };
}

export function intersect(a: Rect | null, b: Rect | null): Rect | null {
  if (isEmpty(a) || isEmpty(b)) return null;
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

export function intersects(a: Rect | null, b: Rect | null): boolean {
  if (isEmpty(a) || isEmpty(b)) return false;
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

export function contains(outer: Rect, inner: Rect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y
    && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
}

/** Grow outward to whole pixels, then by `pad` on every side. */
export function roundOut(r: Rect, pad = 0): Rect {
  const x = Math.floor(r.x) - pad;
  const y = Math.floor(r.y) - pad;
  return { x, y, w: Math.ceil(r.x + r.w) + pad - x, h: Math.ceil(r.y + r.h) + pad - y };
}

/** Grow outward to multiples of `grid`. */
export function snapOut(r: Rect, grid: number): Rect {
  const x = Math.floor(r.x / grid) * grid;
  const y = Math.floor(r.y / grid) * grid;
  return { x, y, w: Math.ceil((r.x + r.w) / grid) * grid - x, h: Math.ceil((r.y + r.h) / grid) * grid - y };
}

export function translate(r: Rect, dx: number, dy: number): Rect {
  return { x: r.x + dx, y: r.y + dy, w: r.w, h: r.h };
}
