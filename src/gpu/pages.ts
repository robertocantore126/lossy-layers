import { memoryBudgetMb } from '../core/budget';
import { flagNumber } from '../core/flags';
import { createTexture, destroyTexture } from './resources';
import { ensureHot, pinTile } from '../core/tiles/residency';
import type { Tile } from '../core/tiles/surface';
import { registerMemoryCounter } from '../core/memory';
import { uploadStoreTile, type RawTileSource } from './storeUpload';

export class Pages {
  /** The budget, in pages; `allocated` is what the texture holds now. */
  readonly capacity: number;
  texture: GPUTexture;
  private slices: number;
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
  private uploadQueue: Promise<unknown> = Promise.resolve();
  constructor(private device: GPUDevice, private rawTile?: RawTileSource) {
    const mb = flagNumber('gpuMemMb', 0), budget = (mb > 0 ? mb : memoryBudgetMb() * .75) * 1048576;
    // Four pages per array slice: the adapter's array-layer limit must not
    // silently reduce a 1.5 GB budget to 512 MB on desktop GPUs.
    this.capacity = Math.max(4, Math.min(device.limits.maxTextureArrayLayers * 4, Math.floor(budget / (256 * 256 * 4) / 4) * 4));
    // Start small and double on demand: allocating the whole budget up front
    // held 2 GiB of video memory for any document, however small.
    this.slices = Math.min(this.capacity / 4, 16);
    this.texture = this.make(this.slices);
    const weak = new WeakRef(this); registerMemoryCounter('compositor', () => weak.deref()?.bytes ?? 0);
  }
  private make(slices: number): GPUTexture { return createTexture(this.device, { size: [512, 512, slices], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT }); }
  get allocated(): number { return this.slices * 4; }
  /**
   * Grow to hold `pages` (doubling, up to the budget). Only call it when no
   * unsubmitted command reads the atlas: the old texture is copied into the
   * new one on the queue and destroyed, and views of it must be recreated.
   * Returns whether the texture changed.
   */
  reserve(pages: number): boolean {
    const want = Math.min(this.capacity, Math.max(4, pages));
    if (want <= this.allocated) return false;
    let slices = this.slices; while (slices * 4 < want) slices *= 2; slices = Math.min(slices, this.capacity / 4);
    const next = this.make(slices), encoder = this.device.createCommandEncoder();
    encoder.copyTextureToTexture({ texture: this.texture }, { texture: next }, [512, 512, this.slices]);
    this.device.queue.submit([encoder.finish()]); destroyTexture(this.texture);
    this.texture = next; this.slices = slices; return true;
  }
  get bytes(): number { return this.destroyed ? 0 : this.allocated * 256 * 256 * 4; }
  get count(): number { return this.entries.size; }
  begin(tiles: readonly Tile[]): void {
    if (new Set(tiles.map(t => t.id)).size > this.capacity) throw new Error('Visible GPU pages exceed the atlas budget');
    this.protected = new Set(tiles.map(t => t.id));
  }
  /** The page holding a tile, if resident. */
  slot(id: number): number | undefined { return this.entries.get(id)?.page; }
  /** Retain the next consumer's resident inputs. Oversized scenes still
   * stream, keeping the hard budget and the unsubmitted-command pins. */
  next(tiles: readonly Tile[]): void { const ids = new Set(tiles.map(t => t.id)); this.upcoming = ids.size <= this.allocated ? ids : new Set(); }
  /** Keep these tiles resident until unpinAll: commands still to be submitted read them. */
  pin(tiles: readonly Tile[]): void { for (const t of tiles) { this.protected.add(t.id); const e = this.entries.get(t.id); if (e) e.used = ++this.clock; } }
  unpinAll(): void { this.protected = new Set(); }
  /** Pages a new upload may still take without evicting a pinned one. */
  room(): number { let pinned = 0; for (const id of this.protected) if (this.entries.has(id)) pinned++; return this.allocated - pinned; }
  /** Pages it could still hold after growing to the budget. */
  headroom(): number { return this.capacity - this.entries.size; }
  async page(tile: Tile): Promise<number> {
    // A native upload hook may await; reserve/assignment must remain serialized
    // across distinct tiles, including external callers of the Pages API.
    if (this.rawTile?.upload) {
      const work = this.uploadQueue.then(() => this.loadPage(tile));
      this.uploadQueue = work.catch(() => {});
      return work;
    }
    return this.loadPage(tile);
  }
  private async loadPage(tile: Tile): Promise<number> {
    const found = this.entries.get(tile.id); if (found) { found.used = ++this.clock; return found.page; }
    const release = pinTile(tile);
    try {
      // The native hook owns decoding/premultiplication. Defer fallback reads
      // until it declines, so the successful path never creates a JS picture.
      const raw = !this.rawTile?.upload && this.rawTile ? await this.rawTile(tile) : undefined;
      if (!this.rawTile?.upload && !raw) await ensureHot(tile);
      // Another caller may have uploaded this tile while we waited.
      const raced = this.entries.get(tile.id); if (raced) { raced.used = ++this.clock; return raced.page; }
      let page = this.entries.size;
      if (this.entries.size >= this.allocated) {
        let oldest: [number, { page: number; used: number }] | undefined;
        for (const entry of this.entries) if (!this.protected.has(entry[0]) && !this.upcoming.has(entry[0]) && (!oldest || entry[1].used < oldest[1].used)) oldest = entry;
        if (!oldest) throw new Error('All GPU pages are pinned'); page = oldest[1].page; this.entries.delete(oldest[0]); this.generation++;
      }
      await this.write(tile, page, raw);
      this.entries.set(tile.id, { page, used: ++this.clock }); return page;
    } finally { release(); }
  }
  private async write(tile: Tile, page: number, raw?: Uint8Array): Promise<void> {
    const direct = this.rawTile?.upload ? await this.rawTile.upload(this.device, this.texture, page, tile) : false;
    if (!direct) {
      const fallbackRaw = raw ?? (this.rawTile?.upload ? await this.rawTile(tile) : undefined);
      if (fallbackRaw) uploadStoreTile(this.device, this.texture, page, tile, fallbackRaw);
      else {
        if (!tile.hot) await ensureHot(tile);
        this.device.queue.copyExternalImageToTexture({ source: tile.hot! }, { texture: this.texture, origin: [(page % 2) * 256, (Math.floor(page / 2) % 2) * 256, Math.floor(page / 4)], premultipliedAlpha: true }, [tile.width, tile.height]);
      }
    }
    this.uploads++; this.uploadBytes += tile.width * tile.height * 4; if (this.uploaded.has(tile)) this.reuploads++; this.uploaded.add(tile);
  }
  /**
   * Upload a tile again into the page its id holds: a bitmap tile replaced
   * by its store-backed copy (same id, same pixels), so the page comes from
   * the store and the bitmap can go. The slot stays: freeing it would let
   * `entries.size` hand out a page still in use.
   */
  async refresh(tile: Tile): Promise<void> {
    const work = this.uploadQueue.then(async () => {
      const entry = this.entries.get(tile.id); if (!entry || this.destroyed) return;
      const release = pinTile(tile); try { await this.write(tile, entry.page); } finally { release(); }
    });
    this.uploadQueue = work.catch(() => {}); return work;
  }
  destroy(): void { this.destroyed = true; destroyTexture(this.texture); this.entries.clear(); this.protected.clear(); this.upcoming.clear(); }
}
