/** An exact alpha box: `x1`/`y1` exclusive, the same convention as `exactBounds`. */
export interface AlphaBox { x0: number; y0: number; x1: number; y1: number }

/**
 * The box of a tile's non-transparent pixels, from its own bytes.
 *
 * The GPU engine needs each styled leaf's exact box to place overlays. Reading
 * it back from the store costs a tile read per tile (64 MB for one 4096-px
 * surface); a tile knows its box at the moment it is written, and a tile never
 * changes afterwards, so it can carry it instead.
 */
export function alphaBox(data: ArrayLike<number>, w: number, h: number, stride: number): AlphaBox | null {
  let x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (let y = 0; y < h; y++) {
    const row = y * stride;
    for (let x = 0; x < w; x++) if (data[row + x * 4 + 3]) { if (x < x0) x0 = x; if (x >= x1) x1 = x + 1; if (y < y0) y0 = y; y1 = y + 1; }
  }
  return x1 > x0 ? { x0, y0, x1, y1 } : null;
}

/** N14.2: True when every pixel in the tile has alpha === 255 (early-exits on first non-opaque pixel). */
export function isOpaqueRgba(data: ArrayLike<number>, w: number, h: number, stride: number): boolean {
  for (let y = 0; y < h; y++) {
    const row = y * stride;
    for (let x = 0; x < w; x++) if (data[row + x * 4 + 3] !== 255) return false;
  }
  return w > 0 && h > 0;
}
