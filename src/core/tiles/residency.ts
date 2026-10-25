import { CHUNK_HEADER_SIZE, readChunkHeader } from '../../io/container';
import { writeScratch, readScratch, freeScratch } from './scratch';
import { tileBudget, warmBudget } from '../budget';
import { inIdle } from '../idle';
import { registerMemoryCounter } from '../memory';
import { ctx2d, newCanvas } from '../canvas';
import { encodeTile, rgba, tilePool, TILE, type Tile } from './surface';
import { WASM_TILE_BYTES, wasmTierEnabled, wasmTierEvict, wasmTierGet, wasmTierPut } from './wasmTier';

const tiles = new Map<number, WeakRef<Tile>>();
const finalized = new FinalizationRegistry<number>(id => {
  tiles.delete(id);
  const extent = extents.get(id);
  if (extent) { freeScratch(extent); extents.delete(id); }
  // With `wasmStore` the store holds the tile: its RAM copy and scratch extent
  // have to be freed with the tile, not when the worker is closed.
  const wasmId = wasmIds.get(id);
  if (wasmId !== undefined) { wasmTierEvict(wasmId); wasmIds.delete(id); }
});
const extents = new Map<number, { offset: number; length: number }>();
const wasmIds = new Map<number, number>();
let frame = 0, frameScheduled = false, evicting: Promise<void> | null = null, scheduled = false;
const used = new WeakMap<Tile, number>();
export function registerTile(tile: Tile): void { tiles.set(tile.id, new WeakRef(tile)); finalized.register(tile, tile.id); schedule(); }
export function pinTile(tile: Tile): () => void { tile.pins++; return () => { tile.pins--; }; }
export function tileTouched(tile: Tile): void {
  tile.secondChance = true; used.set(tile, frame);
  if (!frameScheduled) { if (tileStats().hotBytes > tileBudget() * 1.25) void evictNow(); frameScheduled = true; setTimeout(() => { frame++; frameScheduled = false; schedule(); }, 16); }
}
export function tileStats(): { hot: number; warm: number; cold: number; wasm: number; hotBytes: number; warmBytes: number; coldBytes: number } {
  const result = { hot: 0, warm: 0, cold: 0, wasm: 0, hotBytes: 0, warmBytes: 0, coldBytes: 0 };
  for (const [id, ref] of tiles) {
    const tile = ref.deref(); if (!tile) { tiles.delete(id); continue; }
    if (tile.hot) { result.hot++; result.hotBytes += tile.width * tile.height * 4; }
    if (tile.warm) { result.warm++; result.warmBytes += tile.warm.length; }
    if (tile.cold) { result.cold++; result.coldBytes += tile.cold.length; }
    if (tile.wasmId !== undefined) result.wasm++;
  }
  return result;
}
const loading = new WeakMap<Tile,Promise<void>>();
export async function ensureHot(tile: Tile, markUsed = true): Promise<void> {
  if (tile.pending) await tile.pending;
  if (tile.hot) { if(markUsed)tileTouched(tile); return; }
  const existing = loading.get(tile); if(existing){await existing;if(markUsed)tileTouched(tile);return;}
  const work = loadHot(tile,markUsed).finally(()=>loading.delete(tile));loading.set(tile,work);await work;
}
async function loadHot(tile:Tile,markUsed:boolean):Promise<void>{
  const release = pinTile(tile);
  try {
    if (tile.load) {
      tile.hot = await tile.load();
    } else if (tile.solid !== undefined) {
      const canvas = newCanvas(tile.width, tile.height);
      if (tile.solid) { const c = ctx2d(canvas); c.fillStyle = rgba(tile.solid); c.fillRect(0, 0, tile.width, tile.height); }
      tile.hot = await createImageBitmap(canvas);
    } else if (tile.wasmId !== undefined && !tile.warm && !tile.packed) {
      // `wasmStore`: the pixels live in the store (raw → LZ4 → OPFS on its
      // side). No deflate, no scratch worker, no codec pool round trip.
      tile.hot = await bitmapOfTile(await wasmTierGet(tile.wasmId), tile.width, tile.height);
    } else {
      const cold = tile.cold;
      if (cold?.file === 'pack' && !cold.length && cold.source) {
        const header = readChunkHeader(new Uint8Array(await cold.source.file.slice(cold.offset, cold.offset + CHUNK_HEADER_SIZE).arrayBuffer()));
        cold.length = CHUNK_HEADER_SIZE + header.length;
      }
      if (!tile.warm && cold?.file === 'scratch') tile.warm = await readScratch(cold);
      if (!tile.warm && !cold?.source) throw new Error('Tile has no recoverable backing');
      const file = tile.warm ? new Blob([tile.warm]) : cold!.source!.file.slice(cold!.offset, cold!.offset + cold!.length);
      const reply = await tilePool().run(() => [{ op: 'decode', file, width: tile.width, height: tile.height, y0: 0, bandHeight: tile.height, tiles: [0, 0, 0] }, []]);
      if (!('bitmap' in reply)) throw new Error('Tile decode failed'); tile.hot = reply.bitmap;
    }
    if(markUsed)tileTouched(tile);
  } finally { release(); }
}
function schedule(): void {
  if (scheduled) return; scheduled = true;
  inIdle(() => { scheduled = false; void evictNow(); });
}
export function evictNow(): Promise<void> {
  if (evicting) return evicting;
  evicting = (async () => {
    const wasm = wasmTierEnabled();
    let bytes = tileStats().hotBytes;
    for (let pass = 0; pass < 2 && bytes > tileBudget() * .9; pass++) for (const ref of tiles.values()) {
      const tile = ref.deref(); if (!tile?.hot || tile.pins || tile.pending || used.get(tile) === frame) continue;
      // A wasm-backed tile is already out of RAM's budget: nothing to redo.
      if (tile.secondChance && !(wasm && tile.wasmId !== undefined)) { tile.secondChance = false; continue; }
      try {
        if (!tile.warm && !tile.packed && tile.wasmId === undefined) {
          if (wasm) {
            // Hand the pixels to the store instead of deflating them here. Its
            // own tiers (LZ4, then the OPFS file) take it from there, and its
            // budget is the one that decides when it reaches the disk.
            const wasmId = await ensureWasmTile(tile);
            if (wasmId === undefined) continue; // store unavailable: keep the bitmap
            tile.wasmId = wasmId; wasmIds.set(tile.id, wasmId);
          } else {
            tile.warm = await encodeTile(tile);
          }
        }
        if (tile.pins || used.get(tile) === frame) continue;
        if (tile.packed) tile.cold = tile.packed;
        bytes -= tile.width * tile.height * 4; tile.hot.close(); tile.hot = undefined;
      } catch { /* Preserve the authoritative hot pixels on compression failure. */ }
      if (bytes <= tileBudget() * .9) break;
    }
    if (tileStats().warmBytes > warmBudget()) await spillWarm();
  })().finally(() => { evicting = null; });
  return evicting;
}
async function spillWarm(): Promise<void> {
  let bytes = tileStats().warmBytes;
  for (const ref of tiles.values()) {
    const tile = ref.deref(); if (!tile?.warm || tile.pins || tile.pending || used.get(tile) === frame) continue;
    const backing = tile.packed ?? await writeScratch(tile.warm);
    if (!backing) break;
    tile.cold = backing;
    if (backing.file === 'scratch') extents.set(tile.id, backing);
    bytes -= tile.warm.length; tile.warm = undefined;
    if (bytes <= warmBudget() * .9) break;
  }
}

// ---------------------------------------------------------------------------
// `wasmStore`: the two pixel conversions the store cannot do itself
// ---------------------------------------------------------------------------

let tileCanvas: HTMLCanvasElement | undefined;
/**
 * A tile's pixels as one full 256² RGBA buffer, which is the only shape the
 * store holds. Edge tiles are padded transparent; `tile.width`/`height` say how
 * much of it is real. This is the canvas readback the design calls out (§2.1):
 * M3 removes it by painting into the store's memory instead.
 */
export async function bytesOfTile(tile: Tile): Promise<ArrayBuffer> {
  tileCanvas ??= newCanvas(TILE, TILE);
  const c = ctx2d(tileCanvas);
  c.clearRect(0, 0, TILE, TILE);
  if (tile.hot) c.drawImage(tile.hot, 0, 0);
  return c.getImageData(0, 0, TILE, TILE).data.buffer;
}

/**
 * Take ownership of a tile the store already holds: the handle is registered
 * for release with the tile, so the store's RAM copy and scratch extent go
 * when the tile does instead of when the worker closes.
 */
export function adoptWasmTile(tile: Tile, wasmId: number): void {
  tile.wasmId = wasmId;
  wasmIds.set(tile.id, wasmId);
}

const storing = new WeakMap<Tile, Promise<number | undefined>>();
/** Acquire one authoritative store handle, sharing concurrent staging requests. */
export function ensureWasmTile(tile: Tile): Promise<number | undefined> {
  if (tile.wasmId !== undefined) return Promise.resolve(tile.wasmId);
  const known = storing.get(tile); if (known) return known;
  const release = pinTile(tile);
  const work = (async () => {
    if (tile.pending) await tile.pending;
    if (tile.wasmId !== undefined) return tile.wasmId;
    await ensureHot(tile, false);
    const id = await wasmTierPut(await bytesOfTile(tile));
    if (id !== undefined) {
      // An eviction already in flight may have published another handle.
      if (tile.wasmId !== undefined) { wasmTierEvict(id); return tile.wasmId; }
      adoptWasmTile(tile, id);
    }
    return id;
  })().finally(() => { release(); storing.delete(tile); });
  storing.set(tile, work); return work;
}

/** The store's handle for a tile, if it has one (undefined for RAM-only tiles). */
export function wasmIdOf(tile: Tile | undefined): number | undefined {
  return tile?.wasmId;
}

async function bitmapOfTile(bytes: Uint8Array<ArrayBuffer>, width: number, height: number): Promise<ImageBitmap> {
  if (width === TILE && height === TILE) {
    return createImageBitmap(new ImageData(new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, WASM_TILE_BYTES), TILE, TILE));
  }
  const image = new ImageData(width, height);
  for (let y = 0; y < height; y++) image.data.set(bytes.subarray(y * TILE * 4, y * TILE * 4 + width * 4), y * width * 4);
  return createImageBitmap(image);
}

registerMemoryCounter('tilesHot', () => tileStats().hotBytes);
registerMemoryCounter('tilesWarm', () => tileStats().warmBytes);
registerMemoryCounter('tilesCold', () => tileStats().coldBytes);

/** Before replacing a pack, preserve every referenced old extent, including history-only tiles. */
export async function preservePack(source: import('./surface').PackSource): Promise<void> {
  for (const ref of tiles.values()) {
    const tile = ref.deref(), packed = tile?.packed;
    if (!tile || !packed || packed.source !== source) continue;
    if (!packed.length) packed.length = CHUNK_HEADER_SIZE + readChunkHeader(new Uint8Array(await source.file.slice(packed.offset, packed.offset + CHUNK_HEADER_SIZE).arrayBuffer())).length;
    if (!tile.warm) tile.warm = new Uint8Array(await source.file.slice(packed.offset, packed.offset + packed.length).arrayBuffer());
    tile.packed = undefined; if (tile.cold?.file === 'pack') tile.cold = undefined;
  }
}
