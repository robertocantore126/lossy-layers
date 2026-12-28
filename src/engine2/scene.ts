import { SCREEN_TILE } from './tileShader';

export const LAYER_FLAG_VISIBLE = 1;
export const LAYER_FLAG_CLIP = 2;
export const LAYER_FLAG_MASK = 4;
export const LAYER_FLAG_OPAQUE = 8;
export const LAYER_FLAG_GROUP = 16;
export const LAYER_FLAG_PASS_THROUGH = 32;
export const LAYER_FLAG_ADJUSTMENT = 64;

/**
 * Flat typed-array scene representation (Design #5 & Stage 2.4).
 *
 * Every layer property lives in contiguous typed arrays indexed by `0..count-1`:
 * - `ids`: Uint32Array[count]
 * - `parents`: Int32Array[count] (-1 = root)
 * - `flags`: Uint32Array[count] (bitmask of LAYER_FLAG_*)
 * - `blend`: Uint8Array[count] (index into BLEND_MODES)
 * - `opacity`: Float32Array[count]
 * - `transform`: Float32Array[count * 5] = `[x, y, scaleX, scaleY, rotation]`
 * - `dims`: Uint32Array[count * 2] = `[width, height]`
 * - `firstTile` / `tileCount`: Uint32Array[count] (range in flat `tilePairs` array)
 *
 * Moving or transforming layers updates only `transform` entries and returns the
 * union of old + new touched screen tile indices so only affected tiles re-bin.
 */
export class Engine2Scene {
  count = 0;
  private cap = 0;
  ids = new Uint32Array(0);
  parents = new Int32Array(0);
  flags = new Uint32Array(0);
  blend = new Uint8Array(0);
  opacity = new Float32Array(0);
  transform = new Float32Array(0);
  dims = new Uint32Array(0);
  firstTile = new Uint32Array(0);
  tileCount = new Uint32Array(0);
  /** Cached document-space AABB per layer `[x0, y0, x1, y1]`. */
  bounds = new Float32Array(0);
  private idToIndex = new Map<number, number>();
  revision = 0;

  allocate(count: number): void {
    this.count = count;
    if (count > this.cap) {
      const next = Math.max(64, 1 << Math.ceil(Math.log2(count)));
      this.cap = next;
      this.ids = new Uint32Array(next);
      this.parents = new Int32Array(next);
      this.flags = new Uint32Array(next);
      this.blend = new Uint8Array(next);
      this.opacity = new Float32Array(next);
      this.transform = new Float32Array(next * 5);
      this.dims = new Uint32Array(next * 2);
      this.firstTile = new Uint32Array(next);
      this.tileCount = new Uint32Array(next);
      this.bounds = new Float32Array(next * 4);
    }
    this.idToIndex.clear();
    this.revision++;
  }

  setLayer(
    index: number,
    id: number,
    parentIndex: number,
    flags: number,
    blendIndex: number,
    opacity: number,
    x: number,
    y: number,
    scaleX: number,
    scaleY: number,
    rotation: number,
    width: number,
    height: number,
    firstTile: number,
    tileCount: number,
  ): void {
    this.ids[index] = id;
    this.parents[index] = parentIndex;
    this.flags[index] = flags;
    this.blend[index] = blendIndex;
    this.opacity[index] = opacity;
    const t = index * 5;
    this.transform[t] = x;
    this.transform[t + 1] = y;
    this.transform[t + 2] = scaleX;
    this.transform[t + 3] = scaleY;
    this.transform[t + 4] = rotation;
    this.dims[index * 2] = width;
    this.dims[index * 2 + 1] = height;
    this.firstTile[index] = firstTile;
    this.tileCount[index] = tileCount;
    this.idToIndex.set(id, index);
    this.recomputeBounds(index);
  }

  indexOf(id: number): number {
    return this.idToIndex.get(id) ?? -1;
  }

  recomputeBounds(index: number): void {
    const t = index * 5;
    const x = this.transform[t]!;
    const y = this.transform[t + 1]!;
    const sx = this.transform[t + 2]!;
    const sy = this.transform[t + 3]!;
    const rot = this.transform[t + 4]!;
    const w = this.dims[index * 2]!;
    const h = this.dims[index * 2 + 1]!;
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    const a = sx * c;
    const b = sx * s;
    const cc = -sy * s;
    const d = sy * c;
    const x1 = a * w + x;
    const y1 = b * w + y;
    const x2 = cc * h + x;
    const y2 = d * h + y;
    const x3 = a * w + cc * h + x;
    const y3 = b * w + d * h + y;
    const bo = index * 4;
    this.bounds[bo] = Math.min(x, x1, x2, x3);
    this.bounds[bo + 1] = Math.min(y, y1, y2, y3);
    this.bounds[bo + 2] = Math.max(x, x1, x2, x3);
    this.bounds[bo + 3] = Math.max(y, y1, y2, y3);
  }

  /**
   * Apply a batch of matrix-only updates (`[index, x, y, scaleX, scaleY, rotation]`)
   * and mark all screen tiles touched by the old OR new bounds in `dirtyTiles`.
   */
  applyTransformDeltas(
    deltas: Float32Array,
    view: { x: number; y: number; scale: number },
    tilesX: number,
    tilesY: number,
    dirtyTiles: Uint8Array,
  ): number {
    let touchedCount = 0;
    const markBounds = (bo: number) => {
      const tx0 = Math.max(0, Math.floor(((this.bounds[bo]! - view.x) * view.scale - 2) / SCREEN_TILE));
      const ty0 = Math.max(0, Math.floor(((this.bounds[bo + 1]! - view.y) * view.scale - 2) / SCREEN_TILE));
      const tx1 = Math.min(tilesX - 1, Math.floor(((this.bounds[bo + 2]! - view.x) * view.scale + 1) / SCREEN_TILE));
      const ty1 = Math.min(tilesY - 1, Math.floor(((this.bounds[bo + 3]! - view.y) * view.scale + 1) / SCREEN_TILE));
      for (let ty = ty0; ty <= ty1; ty++) {
        const row = ty * tilesX;
        for (let tx = tx0; tx <= tx1; tx++) {
          const ti = row + tx;
          if (!dirtyTiles[ti]) {
            dirtyTiles[ti] = 1;
            touchedCount++;
          }
        }
      }
    };

    for (let i = 0; i + 5 < deltas.length; i += 6) {
      const idx = deltas[i]! | 0;
      if (idx < 0 || idx >= this.count) continue;
      const bo = idx * 4;
      markBounds(bo);
      const t = idx * 5;
      this.transform[t] = deltas[i + 1]!;
      this.transform[t + 1] = deltas[i + 2]!;
      this.transform[t + 2] = deltas[i + 3]!;
      this.transform[t + 3] = deltas[i + 4]!;
      this.transform[t + 4] = deltas[i + 5]!;
      this.recomputeBounds(idx);
      markBounds(bo);
    }
    this.revision++;
    return touchedCount;
  }
}
