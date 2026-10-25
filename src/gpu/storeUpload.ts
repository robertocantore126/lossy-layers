import type { Tile } from '../core/tiles/surface';

/** A fresh view of straight RGBA bytes, normally over the store's linear memory. */
export interface RawTileSource {
  (tile: Tile): Promise<Uint8Array<ArrayBufferLike> | undefined>;
  /** Upload from native premultiplied staging; true means no JS conversion. */
  upload?: (device: GPUDevice, texture: GPUTexture, page: number, tile: Tile) => Promise<boolean>;
}

/**
 * The atlas contains premultiplied pixels. writeTexture does not perform the
 * conversion that copyExternalImageToTexture({premultipliedAlpha:true}) does.
 * Keep the conversion bounded to a tile and never mutate authoritative bytes.
 * This staging copy is deliberate; a WASM premultiplied scratch export can
 * replace it without changing the page/engine contracts.
 */
export function uploadStoreTile(device: GPUDevice, texture: GPUTexture, page: number, tile: Pick<Tile, 'width' | 'height'>, source: Uint8Array<ArrayBufferLike>): void {
  if (tile.width < 1 || tile.height < 1 || tile.width > 256 || tile.height > 256 || source.length !== 256 * 256 * 4) throw new Error('Invalid raw store tile');
  const pixels = new Uint8Array(256 * 256 * 4);
  for (let y = 0; y < tile.height; y++) for (let x = 0; x < tile.width; x++) {
    const i = (y * 256 + x) * 4, alpha = source[i + 3]!;
    pixels[i] = Math.floor((source[i]! * alpha + 127) / 255);
    pixels[i + 1] = Math.floor((source[i + 1]! * alpha + 127) / 255);
    pixels[i + 2] = Math.floor((source[i + 2]! * alpha + 127) / 255);
    pixels[i + 3] = alpha;
  }
  device.queue.writeTexture(
    { texture, origin: [(page % 2) * 256, (Math.floor(page / 2) % 2) * 256, Math.floor(page / 4)] },
    pixels, { bytesPerRow: 256 * 4, rowsPerImage: 256 }, [tile.width, tile.height],
  );
}
