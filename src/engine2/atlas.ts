import { E2_TILE_BYTES, type Engine2SharedMem } from './sharedMem';

export type E2MipLevel = 0 | 1 | 2;

export function encodeAtlasSlot(page: number, subSlot: number, level: E2MipLevel): number {
  return ((page & 0x3fffff) | ((subSlot & 0xff) << 22) | ((level & 3) << 30)) >>> 0;
}

export function mipLevelForScale(effectiveScale: number): E2MipLevel {
  if (effectiveScale > 0.25) return 0;
  if (effectiveScale >= 0.0625) return 1;
  return 2;
}

interface AtlasEntry {
  key: string;
  tileId: number;
  level: E2MipLevel;
  page: number;
  subSlot: number;
  encoded: number;
  used: number;
}

/**
 * Engine 2 GPU tile atlas (Stage 2.1).
 *
 * Stores 256×256 full tiles (level 0), 64×64 m4 minis (level 1, 16 per page),
 * and 16×16 m16 minis (level 2, 256 per page) in a single `rgba8unorm`
 * `texture_2d_array` (512×512 per slice = 4 pages/slice).
 *
 * Uploads premultiplied pixels directly from shared wasm64 linear memory via
 * `Engine2SharedMem.readPremul()` without page-side bitmaps or JS premultiply.
 */
export class Engine2Atlas {
  texture: GPUTexture;
  private slices: number;
  private maxPages: number;
  private nextPage = 0;
  private freePages: number[] = [];
  private entries = new Map<string, AtlasEntry>();
  private miniPages = new Map<number, { level: 1 | 2; free: number[]; used: number }>();
  private pinned = new Set<string>();
  private clock = 1;
  private stagingPtr = 0;
  private uploadCopy = new Uint8Array(E2_TILE_BYTES);

  constructor(
    private readonly device: GPUDevice,
    private readonly mem: Engine2SharedMem,
    budgetBytes = 256 * 1024 * 1024,
  ) {
    const maxLayers = Math.min(2048, device.limits.maxTextureArrayLayers);
    this.maxPages = Math.max(16, Math.min(maxLayers * 4, Math.floor(budgetBytes / E2_TILE_BYTES / 4) * 4));
    this.slices = Math.min(this.maxPages / 4, 16);
    this.texture = this.allocTexture(this.slices);
    this.stagingPtr = mem.alloc(E2_TILE_BYTES);
  }

  private allocTexture(slices: number): GPUTexture {
    return this.device.createTexture({
      size: [512, 512, slices],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
    });
  }

  get allocatedPages(): number {
    return this.slices * 4;
  }

  get capacityPages(): number {
    return this.maxPages;
  }

  get bytes(): number {
    return this.allocatedPages * E2_TILE_BYTES;
  }

  setBudgetBytes(budgetBytes: number): void {
    const maxLayers = Math.min(2048, this.device.limits.maxTextureArrayLayers);
    this.maxPages = Math.max(16, Math.min(maxLayers * 4, Math.floor(budgetBytes / E2_TILE_BYTES / 4) * 4));
  }

  unpinAll(): void {
    this.pinned.clear();
  }

  pin(tileId: number, level: E2MipLevel): void {
    this.pinned.add(`${tileId}:${level}`);
  }

  slot(tileId: number, level: E2MipLevel): number | undefined {
    const e = this.entries.get(`${tileId}:${level}`);
    if (e) e.used = ++this.clock;
    return e?.encoded;
  }

  /** Return the best resident slot for `tileId` at or below `preferredLevel` (for safe readiness fallback). */
  bestResidentSlot(tileId: number, preferredLevel: E2MipLevel): { encoded: number; level: E2MipLevel } | null {
    const order: E2MipLevel[] =
      preferredLevel === 0 ? [0, 1, 2] : preferredLevel === 1 ? [1, 2, 0] : [2, 1, 0];
    for (const lvl of order) {
      const s = this.slot(tileId, lvl);
      if (s !== undefined) return { encoded: s, level: lvl };
    }
    return null;
  }

  private growIfNeeded(wantPages: number): boolean {
    if (wantPages <= this.allocatedPages) return true;
    const clamped = Math.min(this.maxPages, Math.ceil(wantPages / 4) * 4);
    if (clamped <= this.allocatedPages) return false;
    const nextSlices = Math.min(this.maxPages / 4, Math.max(this.slices * 2, clamped / 4));
    try {
      const next = this.allocTexture(nextSlices);
      const enc = this.device.createCommandEncoder();
      enc.copyTextureToTexture({ texture: this.texture }, { texture: next }, [512, 512, this.slices]);
      this.device.queue.submit([enc.finish()]);
      this.texture.destroy();
      this.texture = next;
      this.slices = nextSlices;
      return true;
    } catch {
      return false;
    }
  }

  private acquirePage(): number | null {
    if (this.freePages.length > 0) return this.freePages.pop()!;
    if (this.nextPage < this.allocatedPages) return this.nextPage++;
    if (this.growIfNeeded(this.nextPage + 4)) return this.nextPage++;
    // Evict LRU unpinned full page.
    let oldest: AtlasEntry | null = null;
    for (const e of this.entries.values()) {
      if (e.level !== 0 || this.pinned.has(e.key)) continue;
      if (!oldest || e.used < oldest.used) oldest = e;
    }
    if (oldest) {
      this.entries.delete(oldest.key);
      return oldest.page;
    }
    // Fall back to evicting the LRU mini-page whose sub-entries are all unpinned.
    let bestPage = -1;
    let bestUsed = Infinity;
    for (const [page] of this.miniPages) {
      let pagePinned = false;
      let maxUsed = 0;
      for (const e of this.entries.values()) {
        if (e.page !== page) continue;
        if (this.pinned.has(e.key)) { pagePinned = true; break; }
        if (e.used > maxUsed) maxUsed = e.used;
      }
      if (!pagePinned && maxUsed < bestUsed) {
        bestUsed = maxUsed;
        bestPage = page;
      }
    }
    if (bestPage < 0) return null;
    for (const [k, e] of [...this.entries]) {
      if (e.page === bestPage) this.entries.delete(k);
    }
    this.miniPages.delete(bestPage);
    return bestPage;
  }

  private acquireMiniSlot(level: 1 | 2): { page: number; subSlot: number } | null {
    for (const [page, mp] of this.miniPages) {
      if (mp.level === level && mp.free.length > 0) {
        const subSlot = mp.free.pop()!;
        mp.used++;
        return { page, subSlot };
      }
    }
    const page = this.acquirePage();
    if (page === null) return null;
    const total = level === 1 ? 16 : 256;
    const free: number[] = [];
    for (let i = total - 1; i >= 1; i--) free.push(i);
    this.miniPages.set(page, { level, free, used: 1 });
    return { page, subSlot: 0 };
  }

  /**
   * Ensure `tileId` at `level` is uploaded into the GPU atlas from shared wasm64 memory.
   * Returns `'ready'` if resident/uploaded, `'cold'` if the tile is on OPFS and needs
   * restoration, `'empty'` if empty, or `'oom'` if no atlas page could be acquired.
   */
  ensureUploaded(tileId: number, level: E2MipLevel): 'ready' | 'cold' | 'empty' | 'oom' {
    const key = `${tileId}:${level}`;
    const existing = this.entries.get(key);
    if (existing) {
      existing.used = ++this.clock;
      return 'ready';
    }
    if (!this.stagingPtr) return 'oom';
    const info = this.mem.tileInfo(tileId);
    if (!info || info.tier === 0) return 'empty';

    const nBytes = this.mem.readPremul(tileId, this.stagingPtr, level);
    if (nBytes === -2) return 'cold';
    if (nBytes <= 0) return 'empty';

    let page: number;
    let subSlot = 0;
    let w: number;
    let h: number;
    let bytesPerRow: number;
    if (level === 0) {
      const p = this.acquirePage();
      if (p === null) return 'oom';
      page = p;
      w = info.width;
      h = info.height;
      bytesPerRow = 256 * 4;
    } else {
      const slot = this.acquireMiniSlot(level);
      if (!slot) return 'oom';
      page = slot.page;
      subSlot = slot.subSlot;
      w = level === 1 ? info.m4Width : info.m16Width;
      h = level === 1 ? info.m4Height : info.m16Height;
      bytesPerRow = w * 4;
    }

    // Copy from SharedArrayBuffer into non-shared view for WebGPU writeTexture().
    const view = this.uploadCopy.subarray(0, nBytes);
    view.set(this.mem.u8(this.stagingPtr, nBytes));

    const grid = level === 0 ? 1 : level === 1 ? 4 : 16;
    const cell = 256 / grid;
    const px = (page % 2) * 256 + (subSlot % grid) * cell;
    const py = (Math.floor(page / 2) % 2) * 256 + Math.floor(subSlot / grid) * cell;
    const slice = Math.floor(page / 4);

    this.device.queue.writeTexture(
      { texture: this.texture, origin: [px, py, slice] },
      view,
      { bytesPerRow, rowsPerImage: h },
      [w, h],
    );

    const encoded = encodeAtlasSlot(page, subSlot, level);
    this.entries.set(key, { key, tileId, level, page, subSlot, encoded, used: ++this.clock });
    return 'ready';
  }

  destroy(): void {
    this.texture.destroy();
    this.entries.clear();
    this.miniPages.clear();
    this.freePages = [];
    this.pinned.clear();
    if (this.stagingPtr) {
      this.mem.free(this.stagingPtr, E2_TILE_BYTES);
      this.stagingPtr = 0;
    }
  }
}
