import { flag } from '../flags';
import { rect } from '../rect';
import { adoptWasmTile, bytesOfTile, ensureHot, pinTile } from './residency';
import { TiledSurface, makeTile, TILE, type Tile } from './surface';
import { markDirty } from '../canvas';
import { wasmTier, wasmTierEnabled } from './wasmTier';
import type { GaussianRegionReply, GaussianRegionRequest, RegionTile } from './fx/regions';

export interface GaussianSurfaceOptions {
  signal?: AbortSignal;
  preserveAlpha?: boolean;
  onProgress?(completed: number, total: number, stats: GaussianRegionReply): void;
}

/**
 * An opt-in, bounded Rust/WASM Gaussian over immutable source tiles. The
 * complete result is published only on success. No source canvas is requested.
 * Selection masks and interactive filter-dialog previews are separate ports.
 */
export async function gaussianSurface(source: TiledSurface, radius: number, options: GaussianSurfaceOptions = {}): Promise<TiledSurface | null> {
  if (!flag('wasmRegions') || !wasmTierEnabled()) return null;
  if (!Number.isFinite(radius) || radius < 0 || radius > 60) throw new Error('Gaussian radius must be between 0 and 60');
  options.signal?.throwIfAborted();
  source.flushRaster();
  // Snapshot identities, not pixels. Edits while this awaits cannot change the
  // tiles being filtered; callers still validate the source before publishing.
  const inputs = new Map(source.tiles);
  const tier = await wasmTier();
  const halo = radius === 0 ? 0 : Math.ceil(radius * 3 + 1);
  const cols = Math.ceil(source.width / TILE), rows = Math.ceil(source.height / TILE);
  const results: { index: number; reply: GaussianRegionReply }[] = [];
  try {
    for (let ty = 0; ty < rows; ty++) for (let tx = 0; tx < cols; tx++) {
      options.signal?.throwIfAborted();
      const x = tx * TILE, y = ty * TILE;
      const descriptors: RegionTile[] = [];
      const held: (() => void)[] = [];
      try {
        const x0 = Math.max(0, Math.floor((x - halo) / TILE));
        const y0 = Math.max(0, Math.floor((y - halo) / TILE));
        const x1 = Math.min(cols, Math.ceil((Math.min(source.width, x + TILE) + halo) / TILE));
        const y1 = Math.min(rows, Math.ceil((Math.min(source.height, y + TILE) + halo) / TILE));
        for (let sy = y0; sy < y1; sy++) for (let sx = x0; sx < x1; sx++) {
          const tile = inputs.get(sy * cols + sx);
          if (!tile) continue;
          held.push(pinTile(tile));
          if (tile.pending) await tile.pending;
          const descriptor: RegionTile = { x: sx * TILE, y: sy * TILE };
          if (tile.solid !== undefined) descriptor.solid = tile.solid;
          else if (tile.wasmId !== undefined) descriptor.wasmId = tile.wasmId;
          else {
            await ensureHot(tile, false);
            descriptor.bytes = await bytesOfTile(tile);
          }
          descriptors.push(descriptor);
        }
        const request: GaussianRegionRequest = {
          width: source.width, height: source.height, fill: source.fill,
          x, y, radius, tiles: descriptors, preserveAlpha: options.preserveAlpha,
        };
        options.signal?.throwIfAborted();
        const reply = await tier.gaussianRegion(request);
        results.push({ index: ty * cols + tx, reply });
        options.onProgress?.(results.length, cols * rows, reply);
      } finally {
        for (const release of held) release();
      }
    }
    options.signal?.throwIfAborted();
    const output = new TiledSurface(source.width, source.height);
    for (const { index, reply } of results) {
      const tile: Tile = makeTile(reply.width, reply.height);
      adoptWasmTile(tile, reply.wasmId);
      output.tiles.set(index, tile);
    }
    output.tilesVersion++;
    markDirty(output.identity, rect(0, 0, source.width, source.height));
    return output;
  } catch (error) {
    // Replies have not been registered with Tile finalizers yet: each belongs
    // only to this transaction, and is released exactly once on cancellation,
    // progress callback failure, source read failure or a kernel/store error.
    await tier.evict(results.map(({ reply }) => reply.wasmId));
    throw error;
  }
}
