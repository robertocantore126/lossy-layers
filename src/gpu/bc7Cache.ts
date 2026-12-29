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
  readonly supported: boolean;

  constructor(device: GPUDevice, maxTiles = 512) {
    this.atlas = new Engine2Bc7Atlas(device, maxTiles);
    this.supported = this.atlas.supported;
  }

  get texture(): GPUTexture | null { return this.atlas.texture; }
  get count(): number { return this.slots.size; }
  get bytes(): number { return this.slots.size * BC7_TILE_BYTES; }
  get uncompressedEquivalentBytes(): number { return this.slots.size * 256 * 256 * 4; }

  has(tileId: number): boolean { return this.slots.has(tileId); }

  slot(tileId: number): number | undefined {
    return this.slots.get(tileId);
  }

  /**
   * Encode a 256×256 premultiplied RGBA8 tile into BC7 Mode-6 directly on the GPU
   * in 1 compute pass and cache its page index. Returns page index or -1 if unsupported/full.
   */
  encodeTile(tileId: number, rgbaPremul: Uint8Array<ArrayBuffer>): number {
    const existing = this.slots.get(tileId);
    if (existing !== undefined) return existing;
    const page = this.atlas.encodeAndUploadTile(rgbaPremul);
    if (page >= 0) this.slots.set(tileId, page);
    return page;
  }

  destroy(): void {
    this.slots.clear();
    this.atlas.destroy();
  }
}
