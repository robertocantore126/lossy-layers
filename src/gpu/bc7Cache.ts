import { BC7_TILE_BYTES, Engine2Bc7Atlas } from '../engine2/bc7Atlas';

/**
 * Hardware-compressed BC7 (`bc7-rgba-unorm`) GPU tile cache for static layers.
 *
 * Wraps the GPU Mode-6 BC7 compute encoder (64 KiB per 256×256 tile = 4× VRAM
 * savings vs 256 KiB RGBA8) with O(1) tile lookup.
 * Only active when `device.features.has('texture-compression-bc')` is true.
 */

export { BC7_TILE_BYTES };

export class Bc7TileCache {
  private readonly atlas: Engine2Bc7Atlas;
  private readonly slots = new Map<number, number>();
  private readonly pageOwner = new Map<number, number>();
  private readonly freePages: number[] = [];
  private cursor = 0;
  readonly supported: boolean;

  constructor(device: GPUDevice, maxTiles = 512) {
    this.atlas = new Engine2Bc7Atlas(device, maxTiles);
    this.supported = this.atlas.supported;
  }

  get texture(): GPUTexture | null { return this.atlas.texture; }
  get capacity(): number { return this.atlas.capacity; }
  get count(): number { return this.slots.size; }
  get bytes(): number { return this.slots.size * BC7_TILE_BYTES; }
  get uncompressedEquivalentBytes(): number { return this.slots.size * 256 * 256 * 4; }

  has(tileId: number): boolean { return this.slots.has(tileId); }

  slot(tileId: number): number | undefined {
    return this.slots.get(tileId);
  }

  private allocPage(): number {
    if (this.freePages.length) return this.freePages.pop()!;
    const page = this.cursor;
    this.cursor = (this.cursor + 1) % this.atlas.capacity;
    const prevOwner = this.pageOwner.get(page);
    if (prevOwner !== undefined) {
      this.slots.delete(prevOwner);
      this.pageOwner.delete(page);
    }
    return page;
  }

  /**
   * Encode a 256×256 premultiplied RGBA8 tile into BC7 Mode-6 directly on the GPU
   * in 1 compute pass and cache its page index. Returns page index or -1 if unsupported.
   */
  encodeTile(tileId: number, rgbaPremul: Uint8Array<ArrayBuffer>): number {
    if (!this.supported) return -1;
    const existing = this.slots.get(tileId);
    if (existing !== undefined) return existing;
    const target = this.allocPage();
    const page = this.atlas.encodeAndUploadTile(rgbaPremul, target);
    if (page >= 0) {
      this.slots.set(tileId, page);
      this.pageOwner.set(page, tileId);
    }
    return page;
  }

  /** Compress an evicted 256×256 RGBA8 atlas page into BC7 L2 cache directly on the GPU. */
  encodeFromAtlasPage(tileId: number, srcAtlas: GPUTexture, srcPage: number): number {
    if (!this.supported) return -1;
    const existing = this.slots.get(tileId);
    if (existing !== undefined) return existing;
    const target = this.allocPage();
    const page = this.atlas.encodeFromAtlasPage(srcAtlas, srcPage, target);
    if (page >= 0) {
      this.slots.set(tileId, page);
      this.pageOwner.set(page, tileId);
    }
    return page;
  }

  /** Hardware-decompress a cached BC7 tile straight back into an RGBA8 atlas page on the GPU. */
  decodeToAtlasPage(tileId: number, dstAtlas: GPUTexture, dstPage: number): boolean {
    const page = this.slots.get(tileId);
    if (page === undefined) return false;
    return this.atlas.decodeToAtlasPage(page, dstAtlas, dstPage);
  }

  /** Drop a tile from the BC7 cache (e.g. when replaced by a newer tile version). */
  evict(tileId: number): void {
    const page = this.slots.get(tileId);
    if (page === undefined) return;
    this.slots.delete(tileId);
    this.pageOwner.delete(page);
    this.freePages.push(page);
  }

  destroy(): void {
    this.slots.clear();
    this.pageOwner.clear();
    this.freePages.length = 0;
    this.atlas.destroy();
  }
}
