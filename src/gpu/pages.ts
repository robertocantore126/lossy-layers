import { tileBudget } from '../core/budget';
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
  constructor(private device: GPUDevice) {
    this.capacity = Math.max(1, Math.min(device.limits.maxTextureArrayLayers, Math.floor(tileBudget() / (256 * 256 * 4)), 2048));
    this.texture = device.createTexture({ size: [256, 256, this.capacity], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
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
        const oldest = [...this.entries].filter(([id]) => !this.protected.has(id)).sort((a, b) => a[1].used - b[1].used)[0];
        if (!oldest) throw new Error('All GPU pages are pinned'); page = oldest[1].page; this.entries.delete(oldest[0]); this.generation++;
      }
      this.device.queue.copyExternalImageToTexture({ source: tile.hot! }, { texture: this.texture, origin: [0, 0, page], premultipliedAlpha: true }, [tile.width, tile.height]);
      this.entries.set(tile.id, { page, used: ++this.clock }); return page;
    } finally { release(); }
  }
  destroy(): void { this.destroyed = true; this.texture.destroy(); this.entries.clear(); }
}
