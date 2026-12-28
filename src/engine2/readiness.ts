/**
 * Safe screen-tile readiness & finished-tile cache (Stage 2.5 & Design #8).
 *
 * Guarantees:
 * 1. Every cached screen tile is keyed by ALL of its inputs (view origin/scale,
 *    matte, and the exact list of `(layerId, tileHandle, transform, opacity, blend)`
 *    contributing to that screen tile).
 * 2. A screen tile rendered while ANY input tile was missing or substituted by a
 *    smaller mip copy is marked `incomplete` and is NEVER stored as finished.
 * 3. When a tile is not ready and has no smaller copy, the renderer keeps the
 *    previous valid screen tile on screen rather than writing blank or white pixels.
 */

export type TileReadiness = 'ready' | 'fallback_mini' | 'keep_previous';

export interface CachedScreenTile {
  /** Full input fingerprint (view + every contributing layer/tile/transform/opacity/blend). */
  key: string;
  /** True only when every input tile was present at its target mip level. */
  complete: boolean;
  /** Screen-tile coordinates `(tx, ty)`. */
  tx: number;
  ty: number;
  /** Frame counter when last used (for LRU eviction). */
  lastUsed: number;
}

/** Compute an FNV-1a 64-bit hex fingerprint over all inputs of a screen tile. */
export function screenTileFingerprint(
  viewKey: string,
  entries: readonly number[],
  layerRevisions: (layerIdx: number) => number,
): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < viewKey.length; i++) {
    const c = viewKey.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x01000193) >>> 0;
  }
  for (let i = 0; i < entries.length; i++) {
    const packed = entries[i]!;
    const layerIdx = packed & 0x00ffffff;
    const rev = layerRevisions(layerIdx);
    h1 = Math.imul(h1 ^ packed, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ rev, 0x01000193) >>> 0;
  }
  return `${h1.toString(16)}:${h2.toString(16)}:${entries.length}`;
}

export class Engine2ScreenTileCache {
  private tiles = new Map<string, CachedScreenTile>();
  private clock = 1;

  constructor(private readonly maxEntries = 8192) {}

  /**
   * Look up whether screen tile `(tx, ty)` already has a complete cached render
   * matching `key`. Incomplete tiles are never returned as cache hits.
   */
  hasComplete(tx: number, ty: number, key: string): boolean {
    const slot = `${tx},${ty}`;
    const hit = this.tiles.get(slot);
    if (!hit || !hit.complete || hit.key !== key) return false;
    hit.lastUsed = ++this.clock;
    return true;
  }

  /**
   * Store a screen tile ONLY when `complete === true` (zero missing tiles,
   * zero smaller-mip substitutions). Incomplete renders invalidate any stale entry.
   */
  record(tx: number, ty: number, key: string, complete: boolean): void {
    const slot = `${tx},${ty}`;
    if (!complete) {
      // Never store an incomplete tile as finished.
      const existing = this.tiles.get(slot);
      if (existing && existing.key === key) this.tiles.delete(slot);
      return;
    }
    this.tiles.set(slot, { key, complete: true, tx, ty, lastUsed: ++this.clock });
    if (this.tiles.size > this.maxEntries) {
      this.evictOldest(Math.floor(this.maxEntries * 0.1));
    }
  }

  invalidateAll(): void {
    this.tiles.clear();
  }

  invalidateTile(tx: number, ty: number): void {
    this.tiles.delete(`${tx},${ty}`);
  }

  private evictOldest(count: number): void {
    const sorted = [...this.tiles.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (let i = 0; i < count && i < sorted.length; i++) {
      this.tiles.delete(sorted[i]![0]);
    }
  }

  get size(): number {
    return this.tiles.size;
  }
}
