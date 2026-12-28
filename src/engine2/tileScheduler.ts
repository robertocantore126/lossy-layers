import { E2_TILE_SIDE } from './sharedMem';
import { mipLevelForScale, type E2MipLevel, type Engine2Atlas } from './atlas';
import type { Engine2OpfsTier } from './opfsTier';
import type { Engine2LayerSnapshot } from './engine2.worker';

export interface TileLoadRequest {
  tileId: number;
  level: E2MipLevel;
  priority: number;
}

/**
 * Zoom-aware demand tile scheduler (Stage 2.2).
 *
 * - Computes only the tiles intersecting `view` at the exact mip level needed
 *   for the current zoom (`m16` when zoomed far out, `m4` at medium zoom, full
 *   only when zoomed in).
 * - Never loads full-size tiles when zoomed out, not even in the background.
 * - Preempts any background OPFS/atlas work immediately when `isPreempted()`
 *   reports newer user input.
 */
export class Engine2TileScheduler {
  private bgQueue: TileLoadRequest[] = [];

  constructor(
    private readonly atlas: Engine2Atlas,
    private readonly opfs: Engine2OpfsTier | null,
    private readonly isPreempted: () => boolean,
  ) {}

  /** Collect only the tile keys of `layer` that intersect `view` in document space. */
  visibleTileIds(
    layer: Engine2LayerSnapshot,
    view: { x: number; y: number; w: number; h: number; scale: number },
  ): { level: E2MipLevel; tileIds: number[] } {
    const effScale = view.scale * Math.max(Math.abs(layer.scaleX), Math.abs(layer.scaleY));
    const level = mipLevelForScale(effScale);
    const tileIds: number[] = [];

    // Compute inverse AABB of the view in layer pixel coordinates.
    const cos = Math.cos(layer.rotation);
    const sin = Math.sin(layer.rotation);
    const corners: [number, number][] = [
      [view.x, view.y],
      [view.x + view.w, view.y],
      [view.x, view.y + view.h],
      [view.x + view.w, view.y + view.h],
    ];
    let minU = Infinity;
    let minV = Infinity;
    let maxU = -Infinity;
    let maxV = -Infinity;
    for (const [cx, cy] of corners) {
      const dx = cx - layer.x;
      const dy = cy - layer.y;
      const u = (cos * dx + sin * dy) / (layer.scaleX || 1);
      const v = (-sin * dx + cos * dy) / (layer.scaleY || 1);
      if (u < minU) minU = u;
      if (v < minV) minV = v;
      if (u > maxU) maxU = u;
      if (v > maxV) maxV = v;
    }

    const tx0 = Math.max(0, Math.floor((minU - 2) / E2_TILE_SIDE));
    const ty0 = Math.max(0, Math.floor((minV - 2) / E2_TILE_SIDE));
    const tx1 = Math.min(layer.cols - 1, Math.floor((maxU + 2) / E2_TILE_SIDE));
    const rows = Math.ceil(layer.height / E2_TILE_SIDE);
    const ty1 = Math.min(rows - 1, Math.floor((maxV + 2) / E2_TILE_SIDE));
    if (tx0 > tx1 || ty0 > ty1) return { level, tileIds };

    for (let k = 0; k < layer.tiles.length; k += 2) {
      const key = layer.tiles[k]!;
      const tx = key % layer.cols;
      const ty = Math.floor(key / layer.cols);
      if (tx >= tx0 && tx <= tx1 && ty >= ty0 && ty <= ty1) {
        tileIds.push(layer.tiles[k + 1]!);
      }
    }
    return { level, tileIds };
  }

  /**
   * Queue background pre-uploads strictly at `level` (never promoting to level 0
   * when zoomed out). Replaces any previous background queue.
   */
  scheduleBackground(requests: TileLoadRequest[], maxLevelAllowed: E2MipLevel): void {
    this.bgQueue = requests
      .filter((r) => r.level >= maxLevelAllowed)
      .sort((a, b) => a.priority - b.priority);
  }

  /** Cancel all pending background work immediately (called on any user input). */
  cancelBackground(): void {
    this.bgQueue.length = 0;
  }

  /** Process background tile uploads within `budgetMs`, stopping immediately on input. */
  pumpBackground(budgetMs = 3): number {
    if (!this.bgQueue.length || this.isPreempted()) return 0;
    const start = performance.now();
    let done = 0;
    while (this.bgQueue.length > 0 && !this.isPreempted() && performance.now() - start < budgetMs) {
      const req = this.bgQueue.shift()!;
      if (this.atlas.slot(req.tileId, req.level) !== undefined) continue;
      const status = this.atlas.ensureUploaded(req.tileId, req.level);
      if (status === 'cold' && this.opfs && !this.isPreempted()) {
        if (this.opfs.restoreCold(req.tileId)) {
          this.atlas.ensureUploaded(req.tileId, req.level);
        }
      }
      done++;
    }
    return done;
  }
}
