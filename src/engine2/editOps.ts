import { E2_TILE_BYTES, E2_TILE_SIDE, type Engine2SharedMem } from './sharedMem';

export interface SharedTileSurface {
  width: number;
  height: number;
  cols: number;
  rows: number;
  /** Sparse map of `tileIndex -> sharedTileId` in shared wasm64 memory. */
  tiles: Map<number, number>;
}

/** Optional active selection mask represented as shared tiles (alpha channel = selection weight 0..255). */
export interface SharedSelectionMask {
  width: number;
  height: number;
  cols: number;
  tiles: ReadonlyMap<number, number>;
  /** Layer-space offset of the selection mask relative to the target layer. */
  offsetX: number;
  offsetY: number;
}

/**
 * Fill a shared-tile surface with a packed straight-RGBA8 `colorWord` (`0xAABBGGRR`),
 * clipped to `selection` when an active selection is present.
 * Returns a NEW `SharedTileSurface` sharing every untouched tile (copy-on-write).
 */
export function fillSharedSurface(
  mem: Engine2SharedMem,
  surface: SharedTileSurface,
  colorWord: number,
  opacity: number,
  selection: SharedSelectionMask | null,
): SharedTileSurface {
  const nextTiles = new Map<number, number>(surface.tiles);
  const alphaByte = Math.round(Math.max(0, Math.min(1, opacity)) * 255);
  if (alphaByte === 0) return { ...surface, tiles: nextTiles };

  // Fast path: no selection & full-opacity solid fill replaces every tile with a zero-RAM solid handle.
  if (!selection && alphaByte === 255 && ((colorWord >>> 24) & 255) === 255) {
    const out = new Map<number, number>();
    for (let ty = 0; ty < surface.rows; ty++) {
      const th = Math.min(E2_TILE_SIDE, surface.height - ty * E2_TILE_SIDE);
      for (let tx = 0; tx < surface.cols; tx++) {
        const tw = Math.min(E2_TILE_SIDE, surface.width - tx * E2_TILE_SIDE);
        const id = mem.createSolidTile(colorWord, tw, th);
        if (id > 0) out.set(ty * surface.cols + tx, id);
      }
    }
    return { ...surface, tiles: out };
  }

  const covPtr = mem.alloc(E2_TILE_SIDE * E2_TILE_SIDE);
  const selScratch = mem.alloc(E2_TILE_BYTES);
  if (!covPtr || !selScratch) {
    if (covPtr) mem.free(covPtr, E2_TILE_SIDE * E2_TILE_SIDE);
    if (selScratch) mem.free(selScratch, E2_TILE_BYTES);
    throw new Error('Engine 2 shared memory exhausted during fill');
  }

  try {
    for (let ty = 0; ty < surface.rows; ty++) {
      const y0 = ty * E2_TILE_SIDE;
      const th = Math.min(E2_TILE_SIDE, surface.height - y0);
      for (let tx = 0; tx < surface.cols; tx++) {
        const x0 = tx * E2_TILE_SIDE;
        const tw = Math.min(E2_TILE_SIDE, surface.width - x0);
        const cov = mem.u8(covPtr, tw * th);

        if (!selection) {
          cov.fill(255);
        } else {
          const selKey = readSelectionTileAlpha(mem, selection, x0, y0, tw, th, selScratch, cov);
          if (!selKey) continue; // Tile completely outside selection: share old tile untouched.
        }

        const key = ty * surface.cols + tx;
        const baseId = surface.tiles.get(key) ?? 0;
        const nextId = mem.blendCoverage(baseId, covPtr, tw, th, colorWord, alphaByte, false);
        if (nextId > 0) nextTiles.set(key, nextId);
      }
    }
    // Retain every untouched tile shared from `surface` so copy-on-write refcounts stay balanced.
    for (const [k, id] of nextTiles) {
      if (surface.tiles.get(k) === id) mem.retain(id);
    }
  } finally {
    mem.free(covPtr, E2_TILE_SIDE * E2_TILE_SIDE);
    mem.free(selScratch, E2_TILE_BYTES);
  }
  return { ...surface, tiles: nextTiles };
}

/**
 * Clear (erase) pixels on a shared-tile surface, clipped to `selection` when active.
 * Returns a NEW `SharedTileSurface` sharing untouched tiles.
 */
export function clearSharedSurface(
  mem: Engine2SharedMem,
  surface: SharedTileSurface,
  selection: SharedSelectionMask | null,
): SharedTileSurface {
  if (!selection) {
    return { ...surface, tiles: new Map() };
  }
  const nextTiles = new Map<number, number>(surface.tiles);
  const covPtr = mem.alloc(E2_TILE_SIDE * E2_TILE_SIDE);
  const selScratch = mem.alloc(E2_TILE_BYTES);
  if (!covPtr || !selScratch) {
    if (covPtr) mem.free(covPtr, E2_TILE_SIDE * E2_TILE_SIDE);
    if (selScratch) mem.free(selScratch, E2_TILE_BYTES);
    throw new Error('Engine 2 shared memory exhausted during clear');
  }

  try {
    for (const [key, baseId] of surface.tiles) {
      const tx = key % surface.cols;
      const ty = Math.floor(key / surface.cols);
      const x0 = tx * E2_TILE_SIDE;
      const y0 = ty * E2_TILE_SIDE;
      const tw = Math.min(E2_TILE_SIDE, surface.width - x0);
      const th = Math.min(E2_TILE_SIDE, surface.height - y0);
      const cov = mem.u8(covPtr, tw * th);
      if (!readSelectionTileAlpha(mem, selection, x0, y0, tw, th, selScratch, cov)) continue;
      const nextId = mem.blendCoverage(baseId, covPtr, tw, th, 0xffffffff, 255, true);
      if (nextId > 0) {
        const info = mem.tileInfo(nextId);
        if (info && info.tier === 0) {
          mem.release(nextId);
          nextTiles.delete(key);
        } else {
          nextTiles.set(key, nextId);
        }
      }
    }
    for (const [k, id] of nextTiles) {
      if (surface.tiles.get(k) === id) mem.retain(id);
    }
  } finally {
    mem.free(covPtr, E2_TILE_SIDE * E2_TILE_SIDE);
    mem.free(selScratch, E2_TILE_BYTES);
  }
  return { ...surface, tiles: nextTiles };
}

/**
 * Apply a per-pixel filter function `(r, g, b, a) -> [r, g, b, a]` across all
 * tiles of a shared-tile surface, respecting `selection` when active.
 */
export function filterSharedSurface(
  mem: Engine2SharedMem,
  surface: SharedTileSurface,
  pixelFn: (rgba: Uint8Array, len: number) => void,
  selection: SharedSelectionMask | null,
): SharedTileSurface {
  const nextTiles = new Map<number, number>(surface.tiles);
  const srcPtr = mem.alloc(E2_TILE_BYTES);
  const dstPtr = mem.alloc(E2_TILE_BYTES);
  const selScratch = mem.alloc(E2_TILE_BYTES);
  const covPtr = mem.alloc(E2_TILE_SIDE * E2_TILE_SIDE);
  if (!srcPtr || !dstPtr || !selScratch || !covPtr) {
    if (srcPtr) mem.free(srcPtr, E2_TILE_BYTES);
    if (dstPtr) mem.free(dstPtr, E2_TILE_BYTES);
    if (selScratch) mem.free(selScratch, E2_TILE_BYTES);
    if (covPtr) mem.free(covPtr, E2_TILE_SIDE * E2_TILE_SIDE);
    throw new Error('Engine 2 shared memory exhausted during filter');
  }

  try {
    const workBuf = new Uint8Array(E2_TILE_BYTES);
    for (const [key, baseId] of surface.tiles) {
      const tx = key % surface.cols;
      const ty = Math.floor(key / surface.cols);
      const x0 = tx * E2_TILE_SIDE;
      const y0 = ty * E2_TILE_SIDE;
      const tw = Math.min(E2_TILE_SIDE, surface.width - x0);
      const th = Math.min(E2_TILE_SIDE, surface.height - y0);

      const cov = mem.u8(covPtr, tw * th);
      if (selection && !readSelectionTileAlpha(mem, selection, x0, y0, tw, th, selScratch, cov)) {
        continue;
      }

      if (mem.readStraight(baseId, srcPtr) <= 0) continue;
      const orig = mem.u8(srcPtr, E2_TILE_BYTES);
      workBuf.set(orig);
      pixelFn(workBuf, E2_TILE_BYTES);

      const dst = mem.u8(dstPtr, E2_TILE_BYTES);
      if (!selection) {
        dst.set(workBuf);
      } else {
        dst.set(orig);
        for (let y = 0; y < th; y++) {
          const row = y * E2_TILE_SIDE * 4;
          const crow = y * tw;
          for (let x = 0; x < tw; x++) {
            const w = cov[crow + x]!;
            if (w === 0) continue;
            const i = row + x * 4;
            if (w === 255) {
              dst[i] = workBuf[i]!;
              dst[i + 1] = workBuf[i + 1]!;
              dst[i + 2] = workBuf[i + 2]!;
              dst[i + 3] = workBuf[i + 3]!;
            } else {
              const t = w / 255;
              const it = 1 - t;
              dst[i] = Math.round(orig[i]! * it + workBuf[i]! * t);
              dst[i + 1] = Math.round(orig[i + 1]! * it + workBuf[i + 1]! * t);
              dst[i + 2] = Math.round(orig[i + 2]! * it + workBuf[i + 2]! * t);
              dst[i + 3] = Math.round(orig[i + 3]! * it + workBuf[i + 3]! * t);
            }
          }
        }
      }

      const nextId = mem.createTile(dstPtr, tw, th);
      if (nextId > 0) nextTiles.set(key, nextId);
    }
    for (const [k, id] of nextTiles) {
      if (surface.tiles.get(k) === id) mem.retain(id);
    }
  } finally {
    mem.free(srcPtr, E2_TILE_BYTES);
    mem.free(dstPtr, E2_TILE_BYTES);
    mem.free(selScratch, E2_TILE_BYTES);
    mem.free(covPtr, E2_TILE_SIDE * E2_TILE_SIDE);
  }
  return { ...surface, tiles: nextTiles };
}

/** Sample selection alpha into `outCov` (`tw × th`). Returns true if any pixel is non-zero. */
function readSelectionTileAlpha(
  mem: Engine2SharedMem,
  sel: SharedSelectionMask,
  x0: number,
  y0: number,
  tw: number,
  th: number,
  selScratch: number,
  outCov: Uint8Array,
): boolean {
  outCov.fill(0);
  const sx0 = x0 - sel.offsetX;
  const sy0 = y0 - sel.offsetY;
  const stx0 = Math.max(0, Math.floor(sx0 / E2_TILE_SIDE));
  const sty0 = Math.max(0, Math.floor(sy0 / E2_TILE_SIDE));
  const stx1 = Math.min(sel.cols - 1, Math.floor((sx0 + tw - 1) / E2_TILE_SIDE));
  const sty1 = Math.min(Math.ceil(sel.height / E2_TILE_SIDE) - 1, Math.floor((sy0 + th - 1) / E2_TILE_SIDE));
  let any = false;

  for (let sty = sty0; sty <= sty1; sty++) {
    for (let stx = stx0; stx <= stx1; stx++) {
      const selId = sel.tiles.get(sty * sel.cols + stx);
      if (!selId) continue;
      if (mem.readStraight(selId, selScratch) <= 0) continue;
      const src = mem.u8(selScratch, E2_TILE_BYTES);
      const tileX = stx * E2_TILE_SIDE;
      const tileY = sty * E2_TILE_SIDE;
      const ix0 = Math.max(sx0, tileX);
      const iy0 = Math.max(sy0, tileY);
      const ix1 = Math.min(sx0 + tw, tileX + E2_TILE_SIDE);
      const iy1 = Math.min(sy0 + th, tileY + E2_TILE_SIDE);
      for (let y = iy0; y < iy1; y++) {
        const srow = (y - tileY) * E2_TILE_SIDE * 4;
        const drow = (y - sy0) * tw;
        for (let x = ix0; x < ix1; x++) {
          const a = src[srow + (x - tileX) * 4 + 3]!;
          if (a > 0) {
            outCov[drow + (x - sx0)] = a;
            any = true;
          }
        }
      }
    }
  }
  return any;
}
