import { memoryBudgetMb } from '../core/budget';
import { flagNumber } from '../core/flags';
import { createTexture, destroyTexture } from './resources';
import { ensureHot, pinTile } from '../core/tiles/residency';
import type { Tile } from '../core/tiles/surface';
import { registerMemoryCounter } from '../core/memory';

export class Pages {
  readonly capacity: number;
  readonly texture: GPUTexture;
  private entries = new Map<number, { page: number; used: number }>();
  private clock = 0;
  /** Bumped whenever a page changes hands, so cached page tables expire. */
  generation = 0;
  private destroyed = false;
  private protected = new Set<number>();
  private upcoming = new Set<number>();
  private uploaded = new WeakSet<Tile>();
  uploads = 0;
  reuploads = 0;
  uploadBytes = 0;
  constructor(private device: GPUDevice) {
    const mb = flagNumber('gpuMemMb', 0), budget = (mb > 0 ? mb : memoryBudgetMb() * .75) * 1048576;
    // Four pages per array slice: the adapter's array-layer limit must not
    // silently reduce a 1.5 GB budget to 512 MB on desktop GPUs.
    this.capacity = Math.max(4, Math.min(device.limits.maxTextureArrayLayers * 4, Math.floor(budget / (256 * 256 * 4) / 4) * 4));
    this.texture = createTexture(device, { size: [512, 512, this.capacity / 4], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    const weak = new WeakRef(this); registerMemoryCounter('compositor', () => weak.deref()?.bytes ?? 0);
  }
  get bytes(): number { return this.destroyed ? 0 : this.capacity * 256 * 256 * 4; }
  get count(): number { return this.entries.size; }
  begin(tiles: readonly Tile[]): void {
    if (new Set(tiles.map(t => t.id)).size > this.capacity) throw new Error('Visible GPU pages exceed the atlas budget');
    this.protected = new Set(tiles.map(t => t.id));
  }
  /** The page holding a tile, if resident. */
  slot(id: number): number | undefined { return this.entries.get(id)?.page; }
  /** Retain the next consumer's resident inputs. Oversized scenes still
   * stream, keeping the hard budget and the unsubmitted-command pins. */
  next(tiles: readonly Tile[]): void { const ids = new Set(tiles.map(t => t.id)); this.upcoming = ids.size <= this.capacity ? ids : new Set(); }
  /** Keep these tiles resident until unpinAll: commands still to be submitted read them. */
  pin(tiles: readonly Tile[]): void { for (const t of tiles) { this.protected.add(t.id); const e = this.entries.get(t.id); if (e) e.used = ++this.clock; } }
  unpinAll(): void { this.protected = new Set(); }
  /** Pages a new upload may still take without evicting a pinned one. */
  room(): number { let pinned = 0; for (const id of this.protected) if (this.entries.has(id)) pinned++; return this.capacity - pinned; }
  async page(tile: Tile): Promise<number> {
    const found = this.entries.get(tile.id); if (found) { found.used = ++this.clock; return found.page; }
    const release = pinTile(tile);
    try {
      await ensureHot(tile);
      // Another caller may have uploaded this tile while we waited.
      const raced = this.entries.get(tile.id); if (raced) { raced.used = ++this.clock; return raced.page; }
      let page = this.entries.size;
      if (this.entries.size >= this.capacity) {
        let oldest: [number, { page: number; used: number }] | undefined;
        for (const entry of this.entries) if (!this.protected.has(entry[0]) && !this.upcoming.has(entry[0]) && (!oldest || entry[1].used < oldest[1].used)) oldest = entry;
        if (!oldest) throw new Error('All GPU pages are pinned'); page = oldest[1].page; this.entries.delete(oldest[0]); this.generation++;
      }
      this.device.queue.copyExternalImageToTexture({ source: tile.hot! }, { texture: this.texture, origin: [(page % 2) * 256, (Math.floor(page / 2) % 2) * 256, Math.floor(page / 4)], premultipliedAlpha: true }, [tile.width, tile.height]);
      this.uploads++; this.uploadBytes += tile.width * tile.height * 4; if (this.uploaded.has(tile)) this.reuploads++; this.uploaded.add(tile);
      this.entries.set(tile.id, { page, used: ++this.clock }); return page;
    } finally { release(); }
  }
  destroy(): void { this.destroyed = true; destroyTexture(this.texture); this.entries.clear(); this.protected.clear(); this.upcoming.clear(); }
}
