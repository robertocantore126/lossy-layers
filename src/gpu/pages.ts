import { gpuBudgetMb } from '../core/budget';
import { ctx2d, newReadableCanvas } from '../core/canvas';
import { flag, flagNumber } from '../core/flags';
import { createTexture, destroyTexture } from './resources';
import { ensureHot, pinTile } from '../core/tiles/residency';
import type { Tile } from '../core/tiles/surface';
import { registerMemoryCounter } from '../core/memory';
import { uploadMiniTile, uploadStoreTile, type RawTileSource } from './storeUpload';
import { readPackedMini4 } from '../io/lossyFile';
import { Bc7TileCache } from './bc7Cache';

export type MiniLevel = 0 | 1 | 2;

export function encodeSlot(page: number, subSlot: number, level: MiniLevel): number {
  return ((page & 0x3fffff) | ((subSlot & 0xff) << 22) | ((level & 3) << 30)) >>> 0;
}

export function levelForScale(effectiveScale: number): MiniLevel {
  if (!flag('tileMinis') || effectiveScale > 0.25) return 0;
  if (effectiveScale >= 0.0625) return 1;
  return 2;
}

let reduceCtx: CanvasRenderingContext2D | null = null;
/**
 * A bitmap tile averaged over `f` x `f` pixels, straight RGBA, as the store
 * reduces its own. Without it a tile not in the store yet (just painted, or
 * read for a thumbnail) was drawn zoomed out from one pixel in `f`, and stayed
 * jagged: the store's copy taking its place is no change of pixels.
 */
function reduceBitmap(source: CanvasImageSource, width: number, height: number, f: number): { data: Uint8Array; w: number; h: number } {
  reduceCtx ??= ctx2d(newReadableCanvas(256, 256));
  reduceCtx.clearRect(0, 0, 256, 256); reduceCtx.drawImage(source, 0, 0);
  const px = reduceCtx.getImageData(0, 0, width, height).data, w = Math.ceil(width / f), h = Math.ceil(height / f), data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r = 0, g = 0, b = 0, a = 0, n = 0;
    for (let yy = y * f, y1 = Math.min(height, yy + f); yy < y1; yy++) for (let xx = x * f, x1 = Math.min(width, xx + f); xx < x1; xx++) {
      const i = (yy * width + xx) * 4, k = px[i + 3]!; r += px[i]! * k; g += px[i + 1]! * k; b += px[i + 2]! * k; a += k; n++;
    }
    const o = (y * w + x) * 4;
    if (a) { data[o] = Math.round(r / a); data[o + 1] = Math.round(g / a); data[o + 2] = Math.round(b / a); data[o + 3] = Math.round(a / n); }
  }
  return { data, w, h };
}

interface PageEntry {
  id: number;
  page: number;
  used: number;
  full256: boolean;
  prev: PageEntry | null;
  next: PageEntry | null;
}
interface MiniEntry {
  key: string;
  id: number;
  page: number;
  subSlot: number;
  level: 1 | 2;
  encoded: number;
  used: number;
  prev: MiniEntry | null;
  next: MiniEntry | null;
}

export class Pages {
  /** The budget, in pages; `allocated` is what the texture holds now. */
  readonly capacity: number;
  texture: GPUTexture;
  private slices: number;
  private readonly floor: number;
  private entries = new Map<number, PageEntry>();
  /** O(1) intrusive doubly-linked LRU list for full pages (head = oldest, tail = newest). */
  private lruHead: PageEntry | null = null;
  private lruTail: PageEntry | null = null;
  /** Sub-allocated mini entries keyed by `${tileId}:${level}` (level 1 = m4, 2 = m16). */
  private miniEntries = new Map<string, MiniEntry>();
  /** O(1) intrusive doubly-linked LRU lists for mini entries per level (head = oldest, tail = newest). */
  private miniLruHead: Record<1 | 2, MiniEntry | null> = { 1: null, 2: null };
  private miniLruTail: Record<1 | 2, MiniEntry | null> = { 1: null, 2: null };
  /** Pages currently dedicated to level 1 (16 sub-slots) or level 2 (256 sub-slots). */
  private miniPages = new Map<number, { level: 1 | 2; free: number[]; usedCount: number }>();
  /** Full pages freed when a mini page becomes completely empty. */
  private freePages: number[] = [];
  private nextPage = 0;
  private protectedMinis = new Set<string>();
  /** The pages `protectedMinis` are on. Kept, not looked up: every layer of a frame asks. */
  private protectedMiniPages = new Set<number>();
  /** The page of each level that still has free slots: only the one opened last can. */
  private openMini: Record<1 | 2, number> = { 1: -1, 2: -1 };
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
  bc7Hits = 0;
  private bc7: Bc7TileCache | null = null;
  private uploadQueue: Promise<unknown> = Promise.resolve();
  constructor(private device: GPUDevice, private rawTile?: RawTileSource) {
    const mb = flagNumber('gpuMemMb', 0), budget = (mb > 0 ? mb : gpuBudgetMb(device) * .75) * 1048576;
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
    // Skip trim while mini pages are active so page numbering stays contiguous.
    if (this.miniPages.size) return false;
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
    const moves: { from: number; to: number }[] = [], resident = new Map<number, PageEntry>();
    this.lruHead = null; this.lruTail = null;
    kept.sort((a, b) => a[1].used - b[1].used);
    for (const [id, entry] of kept) {
      let page = entry.page;
      if (page >= n) { const to = holes.shift()!; moves.push({ from: page, to }); page = to; }
      const fresh: PageEntry = { id, page, used: entry.used, full256: entry.full256, prev: null, next: null };
      resident.set(id, fresh);
      this.lruAppend(fresh);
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
    this.entries = resident; this.nextPage = resident.size; this.freePages = []; this.generation++; this.protected.clear();
    return true;
  }
  get bytes(): number { return this.destroyed ? 0 : this.allocated * 256 * 256 * 4 + (this.bc7?.bytes ?? 0); }
  get bc7Count(): number { return this.bc7?.count ?? 0; }
  get count(): number { return this.entries.size + this.miniPages.size; }
  begin(tiles: readonly Tile[]): void {
    if (new Set(tiles.map(t => t.id)).size > this.capacity) throw new Error('Visible GPU pages exceed the atlas budget');
    this.protected = new Set(tiles.map(t => t.id));
  }
  /** The encoded slot holding a tile at `level` (0 = full, 1 = m4, 2 = m16), if resident. */
  slot(id: number, level: MiniLevel = 0): number | undefined {
    if (level === 0) return this.entries.get(id)?.page;
    return this.miniEntries.get(`${id}:${level}`)?.encoded;
  }
  /** Retain the next consumer's resident inputs. Oversized scenes still
   * stream, keeping the hard budget and the unsubmitted-command pins. */
  next(tiles: readonly Tile[]): void { const ids = new Set(tiles.map(t => t.id)); this.upcoming = ids.size <= this.allocated ? ids : new Set(); }
  private lruAppend(e: PageEntry): void {
    e.prev = this.lruTail;
    e.next = null;
    if (this.lruTail) this.lruTail.next = e; else this.lruHead = e;
    this.lruTail = e;
  }
  private lruTouch(e: PageEntry): void {
    e.used = ++this.clock;
    if (this.lruTail === e) return;
    if (e.prev) e.prev.next = e.next; else this.lruHead = e.next;
    if (e.next) e.next.prev = e.prev;
    e.prev = this.lruTail;
    e.next = null;
    if (this.lruTail) this.lruTail.next = e; else this.lruHead = e;
    this.lruTail = e;
  }
  private lruRemove(e: PageEntry): void {
    if (e.prev) e.prev.next = e.next; else this.lruHead = e.next;
    if (e.next) e.next.prev = e.prev; else this.lruTail = e.prev;
    e.prev = null;
    e.next = null;
  }
  private miniLruAppend(e: MiniEntry): void {
    const lvl = e.level;
    e.prev = this.miniLruTail[lvl];
    e.next = null;
    if (this.miniLruTail[lvl]) this.miniLruTail[lvl]!.next = e; else this.miniLruHead[lvl] = e;
    this.miniLruTail[lvl] = e;
  }
  private miniLruTouch(e: MiniEntry): void {
    e.used = ++this.clock;
    const lvl = e.level;
    if (this.miniLruTail[lvl] === e) return;
    if (e.prev) e.prev.next = e.next; else this.miniLruHead[lvl] = e.next;
    if (e.next) e.next.prev = e.prev;
    e.prev = this.miniLruTail[lvl];
    e.next = null;
    if (this.miniLruTail[lvl]) this.miniLruTail[lvl]!.next = e; else this.miniLruHead[lvl] = e;
    this.miniLruTail[lvl] = e;
  }
  private miniLruRemove(e: MiniEntry): void {
    const lvl = e.level;
    if (e.prev) e.prev.next = e.next; else this.miniLruHead[lvl] = e.next;
    if (e.next) e.next.prev = e.prev; else this.miniLruTail[lvl] = e.prev;
    e.prev = null;
    e.next = null;
  }
  /** Keep these tiles resident until unpinAll: commands still to be submitted read them. */
  pin(tiles: readonly Tile[], level: MiniLevel = 0): void {
    for (const t of tiles) {
      if (level === 0) {
        this.protected.add(t.id);
        const e = this.entries.get(t.id);
        if (e) this.lruTouch(e);
      } else {
        const k = `${t.id}:${level}`;
        this.protectedMinis.add(k);
        const e = this.miniEntries.get(k);
        if (e) { this.miniLruTouch(e); this.protectedMiniPages.add(e.page); }
      }
    }
  }
  unpinAll(): void { this.protected = new Set(); this.protectedMinis = new Set(); this.protectedMiniPages = new Set(); }
  /**
   * The least recently used page nothing needs, found in O(1) amortized via the
   * intrusive doubly-linked LRU list (zero sorting, zero array allocations).
   */
  private oldest(): PageEntry | undefined {
    let fallback: PageEntry | undefined;
    for (let cur = this.lruHead; cur; cur = cur.next) {
      if (this.protected.has(cur.id)) continue;
      if (!this.upcoming.has(cur.id)) return cur;
      if (!fallback) fallback = cur;
    }
    return fallback;
  }
  /** Pages a new upload may still take without evicting a pinned one. */
  room(): number {
    let pinned = this.pinnedMiniPages().size;
    for (const id of this.protected) if (this.entries.has(id)) pinned++;
    return Math.max(0, this.allocated - pinned);
  }
  /**
   * Pages these tiles already hold that nothing protects yet. room() counts
   * them as free to take, and pinning the tiles takes them away again: a layer
   * mostly resident then found every page pinned at its first upload.
   */
  unprotected(tiles: readonly Tile[], level: MiniLevel = 0): number {
    const full = new Set<number>(), minis = new Set<number>(), pinned = level > 0 ? this.pinnedMiniPages() : null;
    for (const t of tiles) {
      const mini = level > 0 ? this.miniEntries.get(`${t.id}:${level}`) : undefined;
      if (mini) { if (!pinned!.has(mini.page)) minis.add(mini.page); }
      else if (this.entries.has(t.id) && !this.protected.has(t.id)) full.add(t.id);
    }
    return full.size + minis.size;
  }
  /** Pages it could still hold after growing to the budget. */
  headroom(): number { return Math.max(0, this.capacity - this.count); }
  private allocFullPage(): number {
    if (this.freePages.length) return this.freePages.pop()!;
    if (this.nextPage < this.allocated) return this.nextPage++;
    const oldest = this.oldest();
    if (!oldest) {
      const mini = this.releaseMiniPage();
      if (mini === null) throw new Error('All GPU pages are pinned');
      return mini;
    }
    const page = oldest.page;
    // Compress evicted 256x256 full tiles into the GPU-resident BC7 L2 cache (4x smaller VRAM)
    // so re-accessing them decompresses directly on the GPU with zero CPU decode or PCIe upload.
    if (oldest.full256 && flag('gpuBc7Pages') && this.device.features.has('texture-compression-bc')) {
      this.bc7 ??= new Bc7TileCache(this.device, Math.min(512, Math.max(16, this.capacity)));
      this.bc7.encodeFromAtlasPage(oldest.id, this.texture, page);
    }
    this.lruRemove(oldest);
    this.entries.delete(oldest.id);
    this.generation++;
    return page;
  }
  /** The pages of reduced tiles that commands still to be submitted read. */
  private pinnedMiniPages(): ReadonlySet<number> { return this.protectedMiniPages; }
  private setMini(key: string, entry: Omit<MiniEntry, 'key' | 'prev' | 'next'>): void {
    const existing = this.miniEntries.get(key);
    if (existing) this.miniLruRemove(existing);
    const node: MiniEntry = { ...entry, key, prev: null, next: null };
    this.miniEntries.set(key, node);
    this.miniLruAppend(node);
    if (this.protectedMinis.has(key)) this.protectedMiniPages.add(node.page);
  }
  /** Take back the page of reduced tiles used longest ago, or null when all of them are in use. */
  private releaseMiniPage(): number | null {
    const pinned = this.pinnedMiniPages(), used = new Map<number, number>();
    for (const e of this.miniEntries.values()) used.set(e.page, Math.max(used.get(e.page) ?? 0, e.used));
    let page: number | null = null, oldest = Infinity;
    for (const at of this.miniPages.keys()) { const t = used.get(at) ?? 0; if (!pinned.has(at) && t < oldest) { oldest = t; page = at; } }
    if (page === null) return null;
    for (const [k, e] of this.miniEntries) if (e.page === page) { this.miniLruRemove(e); this.miniEntries.delete(k); }
    this.miniPages.delete(page);
    this.generation++;
    return page;
  }
  private allocMiniSlot(level: 1 | 2): { page: number; subSlot: number } {
    const cap = level === 1 ? 16 : 256;
    const open = this.openMini[level], info = this.miniPages.get(open);
    if (info?.level === level && info.free.length) {
      info.usedCount++;
      return { page: open, subSlot: info.free.pop()! };
    }
    // Try to evict an unpinned mini slot of the same level in O(1) amortized via miniLruHead.
    if (this.freePages.length === 0 && this.nextPage >= this.allocated && !this.oldest()) {
      for (let cur = this.miniLruHead[level]; cur; cur = cur.next) {
        if (!this.protectedMinis.has(cur.key)) {
          this.miniLruRemove(cur);
          this.miniEntries.delete(cur.key);
          this.generation++;
          return { page: cur.page, subSlot: cur.subSlot };
        }
      }
    }
    const page = this.allocFullPage();
    const free: number[] = [];
    for (let i = cap - 1; i >= 1; i--) free.push(i);
    this.miniPages.set(page, { level, free, usedCount: 1 }); this.openMini[level] = page;
    return { page, subSlot: 0 };
  }
  /** Upload or fetch a tile at `level` (0 = full, 1 = m4, 2 = m16). Returns encoded slot u32. */
  async pageLevel(tile: Tile, level: MiniLevel): Promise<number> {
    if (level === 0) return this.page(tile);
    const key = `${tile.id}:${level}`;
    const found = this.miniEntries.get(key);
    if (found) { this.miniLruTouch(found); return found.encoded; }
    const mini = this.rawTile?.mini ? await this.rawTile.mini(tile, level) : undefined;
    if (!mini) {
      // Fallback for non-store / bitmap / solid tiles: compute mini or use full page.
      if (tile.solid !== undefined) {
        const mw = Math.ceil(tile.width / (level === 1 ? 4 : 16)), mh = Math.ceil(tile.height / (level === 1 ? 4 : 16));
        const solidBytes = new Uint8Array(mw * mh * 4);
        const r = tile.solid & 255, g = (tile.solid >>> 8) & 255, b = (tile.solid >>> 16) & 255, a = (tile.solid >>> 24) & 255;
        for (let i = 0; i < solidBytes.length; i += 4) { solidBytes[i] = r; solidBytes[i + 1] = g; solidBytes[i + 2] = b; solidBytes[i + 3] = a; }
        const raced = this.miniEntries.get(key); if (raced) { this.miniLruTouch(raced); return raced.encoded; }
        const { page, subSlot } = this.allocMiniSlot(level);
        uploadMiniTile(this.device, this.texture, page, subSlot, level, mw, mh, solidBytes);
        const encoded = encodeSlot(page, subSlot, level);
        this.setMini(key, { id: tile.id, page, subSlot, level, encoded, used: ++this.clock });
        return encoded;
      }
      if (tile.hot) {
        const bytes = reduceBitmap(tile.hot, tile.width, tile.height, level === 1 ? 4 : 16);
        const { page, subSlot } = this.allocMiniSlot(level), encoded = encodeSlot(page, subSlot, level);
        uploadMiniTile(this.device, this.texture, page, subSlot, level, bytes.w, bytes.h, bytes.data);
        this.setMini(key, { id: tile.id, page, subSlot, level, encoded, used: ++this.clock });
        this.uploads++; this.uploadBytes += bytes.data.length;
        return encoded;
      }
      if (level === 1 && tile.packedMini && flag('fileMipTiles')) {
        const pm = await readPackedMini4(tile);
        if (pm) {
          const raced = this.miniEntries.get(key); if (raced) { this.miniLruTouch(raced); return raced.encoded; }
          const { page, subSlot } = this.allocMiniSlot(1), encoded = encodeSlot(page, subSlot, 1);
          uploadMiniTile(this.device, this.texture, page, subSlot, 1, pm.w, pm.h, pm.bytes);
          this.setMini(key, { id: tile.id, page, subSlot, level: 1, encoded, used: ++this.clock });
          this.uploads++; this.uploadBytes += pm.bytes.length;
          return encoded;
        }
      }
      return this.page(tile);
    }
    const raced = this.miniEntries.get(key);
    if (raced) { this.miniLruTouch(raced); return raced.encoded; }
    const { page, subSlot } = this.allocMiniSlot(level);
    uploadMiniTile(this.device, this.texture, page, subSlot, level, mini.w, mini.h, mini.bytes);
    const encoded = encodeSlot(page, subSlot, level);
    this.setMini(key, { id: tile.id, page, subSlot, level, encoded, used: ++this.clock });
    this.uploads++; this.uploadBytes += mini.w * mini.h * 4;
    return encoded;
  }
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
    const found = this.entries.get(tile.id); if (found) { this.lruTouch(found); return found.page; }
    // Fast path: promote from GPU-resident BC7 L2 cache via hardware BC7 decompression (zero CPU/PCIe).
    if (tile.width === 256 && tile.height === 256 && this.bc7?.has(tile.id)) {
      const page = this.allocFullPage();
      if (this.bc7.decodeToAtlasPage(tile.id, this.texture, page)) {
        const entry: PageEntry = { id: tile.id, page, used: ++this.clock, full256: true, prev: null, next: null };
        this.entries.set(tile.id, entry);
        this.lruAppend(entry);
        this.bc7Hits++;
        return page;
      }
      this.freePages.push(page);
    }
    const release = pinTile(tile);
    try {
      // The native hook owns decoding/premultiplication. Defer fallback reads
      // until it declines, so the successful path never creates a JS picture.
      const ahead = this.rawAhead.get(tile.id);
      if (ahead) this.rawAhead.delete(tile.id);
      const raw = !this.rawTile?.upload && this.rawTile ? (ahead ?? await this.rawTile(tile)) : undefined;
      if (!this.rawTile?.upload && !raw) await ensureHot(tile);
      // Another caller may have uploaded this tile while we waited.
      const raced = this.entries.get(tile.id); if (raced) { this.lruTouch(raced); return raced.page; }
      const page = this.allocFullPage();
      try { await this.write(tile, page, raw); } catch (error) { this.freePages.push(page); throw error; }
      const entry: PageEntry = { id: tile.id, page, used: ++this.clock, full256: tile.width === 256 && tile.height === 256 && tile.solid === undefined, prev: null, next: null };
      this.entries.set(tile.id, entry);
      this.lruAppend(entry);
      return page;
    } finally { release(); }
  }
  private async write(tile: Tile, page: number, raw?: Uint8Array): Promise<void> {
    const direct = this.rawTile?.upload ? await this.rawTile.upload(this.device, this.texture, page, tile) : false;
    if (!direct) {
      if (tile.solid !== undefined) {
        const rowBytes = tile.width * 4;
        const stride = Math.ceil(rowBytes / 256) * 256;
        const buf = new Uint8Array(stride * tile.height);
        const a = (tile.solid >>> 24) & 255;
        if (a) {
          const r = Math.round(((tile.solid & 255) * a) / 255);
          const g = Math.round((((tile.solid >>> 8) & 255) * a) / 255);
          const b = Math.round((((tile.solid >>> 16) & 255) * a) / 255);
          for (let y = 0; y < tile.height; y++) {
            const base = y * stride;
            for (let x = 0; x < rowBytes; x += 4) { buf[base + x] = r; buf[base + x + 1] = g; buf[base + x + 2] = b; buf[base + x + 3] = a; }
          }
        }
        this.device.queue.writeTexture(
          { texture: this.texture, origin: [(page % 2) * 256, (Math.floor(page / 2) % 2) * 256, Math.floor(page / 4)] },
          buf,
          { bytesPerRow: stride, rowsPerImage: tile.height },
          [tile.width, tile.height],
        );
      } else {
        const fallbackRaw = raw ?? (this.rawTile?.upload ? await this.rawTile(tile) : undefined);
        if (fallbackRaw) uploadStoreTile(this.device, this.texture, page, tile, fallbackRaw);
        else {
          if (!tile.hot) await ensureHot(tile);
          this.device.queue.copyExternalImageToTexture({ source: tile.hot! }, { texture: this.texture, origin: [(page % 2) * 256, (Math.floor(page / 2) % 2) * 256, Math.floor(page / 4)], premultipliedAlpha: true }, [tile.width, tile.height]);
        }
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
        this.bc7?.evict(old.id);
        this.lruRemove(entry);
        this.entries.delete(old.id);
        const fresh: PageEntry = { id: next.id, page: entry.page, used: ++this.clock, full256: next.width === 256 && next.height === 256 && next.solid === undefined, prev: null, next: null };
        this.entries.set(next.id, fresh);
        this.lruAppend(fresh);
        this.generation++;
      } finally { release(); }
    });
    this.uploadQueue = work.catch(() => {}); return work;
  }
  destroy(): void { this.destroyed = true; destroyTexture(this.texture); this.bc7?.destroy(); this.bc7 = null; this.entries.clear(); this.lruHead = null; this.lruTail = null; this.miniEntries.clear(); this.miniLruHead = { 1: null, 2: null }; this.miniLruTail = { 1: null, 2: null }; this.miniPages.clear(); this.freePages = []; this.nextPage = 0; this.protected.clear(); this.protectedMinis.clear(); this.upcoming.clear(); this.rawAhead.clear(); }
}
