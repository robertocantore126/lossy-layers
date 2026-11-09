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
  private readonly floor: number;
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
    // Its own starting size: trim() gives back growth, never the floor it opens with.
    this.floor = this.slices;
    this.texture = this.make(this.slices);
    const weak = new WeakRef(this); registerMemoryCounter('compositor', () => weak.deref()?.bytes ?? 0);
  }
  private make(slices: number): GPUTexture { return createTexture(this.device, { size: [512, 512, slices], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT }); }
  get allocated(): number { return this.slices * 4; }
  /**
   * Grow to hold `pages`, rounded to a whole array slice. Only call it when no
   * unsubmitted command reads the atlas: the old texture is copied into the
   * new one on the queue and destroyed, and views of it must be recreated.
   * Returns whether the texture changed.
   */
  reserve(pages: number): boolean {
    const want = Math.min(this.capacity, Math.max(4, pages));
    if (want <= this.allocated) return false;
    const slices = Math.min(Math.ceil(want / 4), this.capacity / 4);
    const next = this.make(slices), encoder = this.device.createCommandEncoder();
    encoder.copyTextureToTexture({ texture: this.texture }, { texture: next }, [512, 512, this.slices]);
    this.device.queue.submit([encoder.finish()]); destroyTexture(this.texture);
    this.texture = next; this.slices = slices; return true;
  }
  /**
   * Give back the pages the next consumer does not read.
   *
   * `reserve()` only grows, so one zoomed-in frame left the atlas holding its
   * peak for the life of the engine: a document zoomed back out kept video
   * memory for the tiles it no longer draws. The tiles the caller names are
   * packed to the front of the texture, the rest are dropped, and the texture
   * is recreated short. A dropped tile streams back in when it is read again,
   * exactly as in a scene larger than the atlas.
   *
   * The target is the same size `reserve()` would be asked for, so a steady
   * working set does not grow the atlas back on the next frame. Call it once
   * the frame's commands are submitted: the old texture is copied on the
   * queue, then destroyed, and cached page tables expire through `generation`.
   */
  trim(want: number, keepTiles: readonly Tile[]): boolean {
    if (this.destroyed || !keepTiles.length && want > 0) return false;
    // Never below the size the atlas opens with, and never for a marginal saving.
    const target = Math.min(this.allocated, Math.max(this.floor * 4, Math.ceil(want / 4) * 4));
    // Only worth it when the atlas can at least halve: a marginal saving would
    // recreate the texture, and copy it, on every zoom.
    if (target > this.allocated / 2) return false;
    const keep = new Set(keepTiles.map((t) => t.id));
    const kept = [...this.entries].filter(([id]) => keep.has(id)).sort((a, b) => a[1].page - b[1].page);
    if (kept.length > target) return false;
    // The kept tiles end up in exactly pages 0..n-1: loadPage() hands a new
    // tile page `entries.size`, so a gap below that number would give it a
    // page another tile still holds, and that tile would show its pixels.
    const n = kept.length;
    const taken = new Set(kept.map(([, e]) => e.page).filter((p) => p < n));
    const holes: number[] = [];
    for (let p = 0; p < n; p++) if (!taken.has(p)) holes.push(p);
    const moves: { from: number; to: number }[] = [], resident = new Map<number, { page: number; used: number }>();
    for (const [id, entry] of kept) {
      let page = entry.page;
      if (page >= n) { const to = holes.shift()!; moves.push({ from: page, to }); page = to; }
      resident.set(id, { page, used: entry.used });
    }
    // The pages that stay come across slice by slice; a moved page is copied
    // from the old texture into its new place in the new one, never within one
    // texture, where source and destination can share an array layer.
    const slices = target / 4, next = this.make(slices), encoder = this.device.createCommandEncoder();
    const at = (p: number): [number, number, number] => [(p % 2) * 256, (Math.floor(p / 2) % 2) * 256, Math.floor(p / 4)];
    encoder.copyTextureToTexture({ texture: this.texture }, { texture: next }, [512, 512, Math.min(slices, this.slices)]);
    for (const m of moves) encoder.copyTextureToTexture({ texture: this.texture, origin: at(m.from) }, { texture: next, origin: at(m.to) }, [256, 256, 1]);
    this.device.queue.submit([encoder.finish()]);
    destroyTexture(this.texture); this.texture = next; this.slices = slices;
    this.entries = resident; this.victims = null; this.generation++; this.protected.clear();
    return true;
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
  unpinAll(): void { this.protected = new Set(); this.victims = null; }
  /** Oldest last: sorted once when pages start being evicted, then popped. */
  private victims: [number, number][] | null = null;
  /**
   * The least recently used page nothing needs. Scanning every page for every
   * evicted tile made a scene larger than the atlas quadratic. An entry used or
   * pinned since the list was sorted is skipped, and the list is rebuilt once
   * before saying that nothing can go.
   */
  private oldest(): [number, { page: number; used: number }] | undefined {
    for (let pass = 0; pass < 2; pass++) {
      this.victims ??= [...this.entries].map(([id, e]): [number, number] => [id, e.used]).sort((a, b) => b[1] - a[1]);
      while (this.victims.length) {
        const [id, used] = this.victims.pop()!, entry = this.entries.get(id);
        if (entry && entry.used === used && !this.protected.has(id) && !this.upcoming.has(id)) return [id, entry];
      }
      this.victims = null;
    }
    return undefined;
  }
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
  /**
   * Read (or bake) a batch of tiles before their ordered turn on the atlas.
   *
   * The upload loop has to stay in order: page assignment and the atlas writes
   * depend on it. The *reads* do not, and on the first frame of a large
   * document there are thousands of them, each waiting for the last upload
   * before it even started. The caller passes a bounded batch, so the bytes
   * held here are a few tiles, not the document.
   */
  async prefetch(tiles: readonly Tile[]): Promise<void> {
    await Promise.all(tiles.map(tile => this.warm(tile)));
  }
  /** Bytes read ahead for a tile, consumed by `loadPage`. */
  private rawAhead = new Map<number, Uint8Array>();
  private async warm(tile: Tile): Promise<void> {
    if (this.destroyed || this.entries.get(tile.id)) return;
    // The native upload reads the store's own memory and writes the page
    // itself: there is nothing to read ahead of it.
    if (this.rawTile?.upload) return;
    const release = pinTile(tile);
    try {
      if (this.rawTile) {
        const raw = await this.rawTile(tile);
        if (raw) this.rawAhead.set(tile.id, raw);
        else if (!tile.hot) await ensureHot(tile);
      } else if (!tile.hot) await ensureHot(tile);
    } catch { /* The ordered path reports what it cannot read. */ }
    finally { release(); }
  }
  private async loadPage(tile: Tile): Promise<number> {
    const found = this.entries.get(tile.id); if (found) { found.used = ++this.clock; return found.page; }
    const release = pinTile(tile);
    try {
      // The native hook owns decoding/premultiplication. Defer fallback reads
      // until it declines, so the successful path never creates a JS picture.
      const ahead = this.rawAhead.get(tile.id);
      if (ahead) this.rawAhead.delete(tile.id);
      const raw = !this.rawTile?.upload && this.rawTile ? (ahead ?? await this.rawTile(tile)) : undefined;
      if (!this.rawTile?.upload && !raw) await ensureHot(tile);
      // Another caller may have uploaded this tile while we waited.
      const raced = this.entries.get(tile.id); if (raced) { raced.used = ++this.clock; return raced.page; }
      let page = this.entries.size;
      if (this.entries.size >= this.allocated) {
        const oldest = this.oldest();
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
  /**
   * Hand `old`'s page to `next`, with `next`'s pixels. For a tile replaced by
   * its own newer version: nothing reads `old` any more. Not resident: nothing
   * to do, `next` takes a page when it is first drawn.
   */
  async replace(old: Tile, next: Tile): Promise<void> {
    const work = this.uploadQueue.then(async () => {
      const entry = this.entries.get(old.id); if (!entry || this.destroyed) return;
      const release = pinTile(next);
      try {
        await this.write(next, entry.page);
        this.entries.delete(old.id); this.entries.set(next.id, { page: entry.page, used: ++this.clock }); this.generation++;
      } finally { release(); }
    });
    this.uploadQueue = work.catch(() => {}); return work;
  }
  destroy(): void { this.destroyed = true; destroyTexture(this.texture); this.entries.clear(); this.protected.clear(); this.upcoming.clear(); this.rawAhead.clear(); }
}
