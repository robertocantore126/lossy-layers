import { E2_TILE_BYTES, E2_TILE_SIDE, Engine2SharedMem } from './sharedMem';

declare function postMessage(message: unknown, transfer?: Transferable[]): void;

export interface DecodeInitMsg {
  op: 'init';
  module: WebAssembly.Module;
  memory: WebAssembly.Memory;
}

export interface DecodeJobMsg {
  op: 'decode';
  id: number;
  blob: Blob;
}

export interface DecodeResultMsg {
  id: number;
  width?: number;
  height?: number;
  cols?: number;
  rows?: number;
  /** Compact array of [tileIndex, sharedTileId] pairs; empty tiles are omitted. */
  tiles?: Uint32Array;
  error?: string;
}

let mem: Engine2SharedMem | null = null;
let scratchPtr = 0;
let tileCanvas: OffscreenCanvas | null = null;
let tileCtx: OffscreenCanvasRenderingContext2D | null = null;

function ensureScratch(): OffscreenCanvasRenderingContext2D {
  if (!tileCanvas || !tileCtx) {
    tileCanvas = new OffscreenCanvas(E2_TILE_SIDE, E2_TILE_SIDE);
    tileCtx = tileCanvas.getContext('2d', { willReadFrequently: true });
    if (!tileCtx) throw new Error('OffscreenCanvas 2D context unavailable in decode worker');
  }
  return tileCtx;
}

addEventListener('message', async (ev: MessageEvent<DecodeInitMsg | DecodeJobMsg>) => {
  const msg = ev.data;
  if (msg.op === 'init') {
    try {
      const res = await Engine2SharedMem.instantiate(msg.module, msg.memory);
      mem = res.api;
      scratchPtr = mem.alloc(E2_TILE_BYTES);
      postMessage({ id: 0 });
    } catch (err) {
      postMessage({ id: 0, error: String(err) });
    }
    return;
  }

  if (msg.op === 'decode') {
    if (!mem || !scratchPtr) {
      postMessage({ id: msg.id, error: 'Decode worker not initialized' } satisfies DecodeResultMsg);
      return;
    }
    let bitmap: ImageBitmap | null = null;
    try {
      // Respect EXIF orientation and color profile identically to the main importer.
      bitmap = await createImageBitmap(msg.blob, {
        imageOrientation: 'from-image',
        colorSpaceConversion: 'default',
      });
      const width = bitmap.width;
      const height = bitmap.height;
      const cols = Math.ceil(width / E2_TILE_SIDE);
      const rows = Math.ceil(height / E2_TILE_SIDE);
      const ctx = ensureScratch();
      const pairs: number[] = [];

      for (let ty = 0; ty < rows; ty++) {
        const y0 = ty * E2_TILE_SIDE;
        const th = Math.min(E2_TILE_SIDE, height - y0);
        for (let tx = 0; tx < cols; tx++) {
          const x0 = tx * E2_TILE_SIDE;
          const tw = Math.min(E2_TILE_SIDE, width - x0);
          ctx.clearRect(0, 0, E2_TILE_SIDE, E2_TILE_SIDE);
          ctx.drawImage(bitmap, x0, y0, tw, th, 0, 0, tw, th);
          const img = ctx.getImageData(0, 0, E2_TILE_SIDE, E2_TILE_SIDE);
          // Write straight RGBA8 directly into shared wasm64 memory; Rust creates
          // the immutable tile handle and builds m4 + m16 minis in the same pass.
          mem.u8(scratchPtr, E2_TILE_BYTES).set(img.data);
          const tileId = mem.createTile(scratchPtr, tw, th);
          if (tileId > 0) {
            const info = mem.tileInfo(tileId);
            if (info && info.tier === 0) {
              // Empty tile: release handle and omit from sparse tile map.
              mem.release(tileId);
            } else {
              pairs.push(ty * cols + tx, tileId);
            }
          }
        }
      }

      const tiles = new Uint32Array(pairs);
      postMessage(
        { id: msg.id, width, height, cols, rows, tiles } satisfies DecodeResultMsg,
        [tiles.buffer],
      );
    } catch (err) {
      postMessage({ id: msg.id, error: String(err) } satisfies DecodeResultMsg);
    } finally {
      bitmap?.close();
    }
  }
});
