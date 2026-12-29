/** Messages between the project code and its codec workers. */
import type { PackedTiles } from '../core/tiles/fx/packed';
import type { WorkerTiming } from '../core/trace';

/** Tile edge in pixels. Bands and tile tables are counted in these. */
export const TILE = 256;

export interface EncodedTile {
  /** Tile column and row in the surface. */
  col: number;
  row: number;
  type: number;
  codec: number;
  payload: Uint8Array;
  crc: number;
}

export type CodecRequest =
  | { id: number; op: 'encode'; bitmap: ImageBitmap; x0: number; y0: number; trace?: { worker: string } }
  | {
    id: number;
    op: 'decode';
    file: Blob;
    /** The whole surface's size, for the tiles at its right and bottom edges. */
    width: number;
    height: number;
    /** The band: its top in surface pixels and its height. */
    y0: number;
    bandHeight: number;
    /** [col, row, chunk offset] triples, all inside the band. */
    tiles: number[];
    /**
     * Each tile's chunk length, in the same order as `tiles`, when the manifest
     * knows it. Without them the reader has to assume a maximum-sized chunk
     * past the last offset.
     */
    lengths?: number[];
    trace?: { worker: string };
  }
  | {
    id: number;
    /** One tile as the 256² straight RGBA buffer the tile store holds, edge tiles padded. */
    op: 'decode-raw';
    file: Blob;
    width: number;
    height: number;
    trace?: { worker: string };
  }
  | {
    id: number;
    /** Batch of tiles decoded to 256² straight RGBA buffers in one worker round-trip. */
    op: 'decode-raw-batch';
    items: { file: Blob; width: number; height: number }[];
    trace?: { worker: string };
  }
  | {
    id: number;
    /** Coalesced pack-file span read + parallel decode of tiles to 256² straight RGBA buffers. */
    op: 'decode-raw-pack-batch';
    file: Blob;
    items: { offset: number; length: number; width: number; height: number }[];
    trace?: { worker: string };
  }
  | {
    id: number;
    /** Load the store's module now, before the first batch asks for it. */
    op: 'warm-store';
    wasmUrl: string;
    trace?: { worker: string };
  }
  | {
    id: number;
    /** The same tiles, reduced and packed for the tile store by its own module (see core/tiles/fx/packed.ts). */
    op: 'decode-store-batch';
    file: Blob;
    items: { offset: number; length: number; width: number; height: number; full?: boolean }[];
    wasmUrl: string;
    trace?: { worker: string };
  }
  | {
    id: number;
    /** Off-main-thread manifest chunk read + CRC32 + deflate inflate + JSON.parse. */
    op: 'inflate-json';
    file: Blob;
    offset: number;
    length: number;
    maxBytes: number;
    trace?: { worker: string };
  }
  | {
    id: number;
    /** Container v2: coalesced range read + LZ4/deflate mip decode directly into SharedTileSlab (or transferred ArrayBuffers). */
    op: 'decode-v2-mip-range';
    file: Blob;
    start: number;
    end: number;
    records: { localOff: number; byteLen: number; slabSlot?: number }[];
    slabBuffer?: SharedArrayBuffer;
    slabSlotCount?: number;
    trace?: { worker: string };
  };

export type CodecResponse =
  | { id: number; tiles: EncodedTile[]; workerTiming?: WorkerTiming; workerSpans?: WorkerTiming[] }
  | { id: number; raw: ArrayBuffer; workerTiming?: WorkerTiming; workerSpans?: WorkerTiming[] }
  | { id: number; raws: ArrayBuffer[]; workerTiming?: WorkerTiming; workerSpans?: WorkerTiming[] }
  | { id: number; warm: true; workerTiming?: WorkerTiming; workerSpans?: WorkerTiming[] }
  | { id: number; packed: PackedTiles; workerTiming?: WorkerTiming; workerSpans?: WorkerTiming[] }
  | { id: number; json: unknown; workerTiming?: WorkerTiming; workerSpans?: WorkerTiming[] }
  | { id: number; bitmap: ImageBitmap; workerTiming?: WorkerTiming; workerSpans?: WorkerTiming[] }
  | {
    id: number;
    v2Mips: { w: number; h: number; mip: number; byteLen: number; slabSlot?: number; buf?: ArrayBuffer }[];
    bytesRead: number;
    workerTiming?: WorkerTiming;
    workerSpans?: WorkerTiming[];
  }
  | { id: number; error: string; workerTiming?: WorkerTiming; workerSpans?: WorkerTiming[] };
