import type { Rect } from '../core/rect';
import { BLEND_MODES, type Layer } from '../core/types';
import { groupMasked } from '../core/layerTree';
import { styleIsActive } from '../effects/style';
import { maxScaleOf } from '../core/transform';

/**
 * Flat TypedArray scene table for GPUCompositor.
 *
 * Keeps per-layer visibility, kind, flags, blend mode, maxScale, and document-space
 * bounds in contiguous typed arrays that grow on demand and are updated in place.
 * Eliminates per-frame `Rect` object allocations during culling, budget estimation,
 * and tile reach checks at 4,000-10,000 layers.
 */

export const SCENE_VISIBLE = 1;
export const SCENE_PASS_THROUGH = 2;
export const SCENE_GROUP_MASKED = 4;
export const SCENE_STYLED = 8;
export const SCENE_HAS_BOUNDS = 16;
export const SCENE_HAS_SURFACE = 32;
export const SCENE_CACHED_GROUP = 64;
export const SCENE_STYLED_LEAF = 128;

export const KIND_IMAGE = 0;
export const KIND_GROUP = 1;
export const KIND_ADJUSTMENT = 2;

export class FlatSceneTable {
  capacity = 0;
  count = 0;
  ids = new Int32Array(0);
  kind = new Uint8Array(0);
  flags = new Uint8Array(0);
  blend = new Uint8Array(0);
  opacity = new Float32Array(0);
  maxScale = new Float32Array(0);
  bx0 = new Float32Array(0);
  by0 = new Float32Array(0);
  bx1 = new Float32Array(0);
  by1 = new Float32Array(0);
  private idToIdx = new Map<number, number>();
  private lastLayers: readonly Layer[] | null = null;
  private lastRevision = -1;
  /** Observability: number of slots written in the most recent sync() call. */
  lastSyncedCount = 0;

  private ensureCapacity(n: number): void {
    if (n <= this.capacity) return;
    let cap = Math.max(256, this.capacity || 256);
    while (cap < n) cap *= 2;
    this.capacity = cap;
    this.ids = new Int32Array(cap);
    this.kind = new Uint8Array(cap);
    this.flags = new Uint8Array(cap);
    this.blend = new Uint8Array(cap);
    this.opacity = new Float32Array(cap);
    this.maxScale = new Float32Array(cap);
    this.bx0 = new Float32Array(cap);
    this.by0 = new Float32Array(cap);
    this.bx1 = new Float32Array(cap);
    this.by1 = new Float32Array(cap);
  }

  private writeSlot(i: number, l: Layer, boundsOf: (id: number) => Rect | null): void {
    this.ids[i] = l.id;
    const k = l.kind === 'group' ? KIND_GROUP : l.kind === 'adjustment' ? KIND_ADJUSTMENT : KIND_IMAGE;
    this.kind[i] = k;
    this.blend[i] = BLEND_MODES.indexOf(l.blend);
    this.opacity[i] = l.opacity;
    this.maxScale[i] = maxScaleOf(l);

    const styled = styleIsActive(l.styles);
    const gMasked = k === KIND_GROUP && groupMasked(l);
    const pt = l.passThrough !== false;
    let f = 0;
    if (l.visible && l.opacity > 0) f |= SCENE_VISIBLE;
    if (pt) f |= SCENE_PASS_THROUGH;
    if (gMasked) f |= SCENE_GROUP_MASKED;
    if (styled) f |= SCENE_STYLED;
    if (l.surface) f |= SCENE_HAS_SURFACE;
    if (k === KIND_GROUP && (!pt || l.opacity < 1 || gMasked || styled)) f |= SCENE_CACHED_GROUP;
    if (k !== KIND_GROUP && styled) f |= SCENE_STYLED_LEAF;

    const b = boundsOf(l.id);
    if (b && b.w > 0 && b.h > 0) {
      f |= SCENE_HAS_BOUNDS;
      this.bx0[i] = b.x;
      this.by0[i] = b.y;
      this.bx1[i] = b.x + b.w;
      this.by1[i] = b.y + b.h;
    } else {
      this.bx0[i] = 0;
      this.by0[i] = 0;
      this.bx1[i] = 0;
      this.by1[i] = 0;
    }
    this.flags[i] = f;
  }

  /**
   * Sync flat arrays from `layers` and `boundsOf`.
   * - O(1) no-op when scene revision & array match.
   * - O(|dirtyIds|) incremental update when structure is unchanged and `dirtyIds` is provided.
   * - O(N) full rebuild on structural changes or first sync.
   */
  sync(layers: readonly Layer[], revision: number, boundsOf: (id: number) => Rect | null, dirtyIds?: ReadonlySet<number> | null): void {
    if (layers === this.lastLayers && revision === this.lastRevision && layers.length === this.count) {
      this.lastSyncedCount = 0;
      return;
    }
    const n = layers.length;
    // Incremental dirty-slot sync is only valid when stepping by exactly 1 revision;
    // if multiple scene() calls ran between syncs, earlier dirtyIds would be missed.
    if (revision === this.lastRevision + 1 && dirtyIds && dirtyIds.size > 0 && dirtyIds.size <= 256 && n === this.count && this.idToIdx.size === n) {
      let valid = true;
      for (const id of dirtyIds) {
        const idx = this.idToIdx.get(id);
        if (idx === undefined || layers[idx]?.id !== id) { valid = false; break; }
      }
      if (valid) {
        let updated = 0;
        for (const id of dirtyIds) {
          const idx = this.idToIdx.get(id)!;
          this.writeSlot(idx, layers[idx]!, boundsOf);
          updated++;
        }
        this.lastLayers = layers;
        this.lastRevision = revision;
        this.lastSyncedCount = updated;
        return;
      }
    }
    this.ensureCapacity(n);
    const rebuildIds = layers !== this.lastLayers || n !== this.count;
    if (rebuildIds) this.idToIdx.clear();
    this.count = n;
    this.lastLayers = layers;
    this.lastRevision = revision;

    for (let i = 0; i < n; i++) {
      const l = layers[i]!;
      if (rebuildIds) this.idToIdx.set(l.id, i);
      this.writeSlot(i, l, boundsOf);
    }
    this.lastSyncedCount = n;
  }

  indexOf(id: number): number {
    return this.idToIdx.get(id) ?? -1;
  }

  /** Zero-allocation AABB overlap test by array index. */
  overlaps(idx: number, x0: number, y0: number, x1: number, y1: number): boolean {
    if ((this.flags[idx]! & SCENE_HAS_BOUNDS) === 0) return false;
    return this.bx1[idx]! > x0 && this.bx0[idx]! < x1 && this.by1[idx]! > y0 && this.by0[idx]! < y1;
  }

  /** Zero-allocation AABB overlap test by layer id (matches `!b || !!intersect(b, rect)`). */
  reachesById(id: number, x0: number, y0: number, x1: number, y1: number): boolean {
    const idx = this.idToIdx.get(id);
    if (idx === undefined) return true;
    if ((this.flags[idx]! & SCENE_HAS_BOUNDS) === 0) return true;
    return this.bx1[idx]! > x0 && this.bx0[idx]! < x1 && this.by1[idx]! > y0 && this.by0[idx]! < y1;
  }

  clear(): void {
    this.count = 0;
    this.idToIdx.clear();
    this.lastLayers = null;
    this.lastRevision = -1;
  }
}
