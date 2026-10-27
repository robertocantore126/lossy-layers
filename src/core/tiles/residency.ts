import { CHUNK_HEADER_SIZE, readChunkHeader } from '../../io/container';
import { writeScratch, readScratch, freeScratch } from './scratch';
import { tileBudget, warmBudget } from '../budget';
import { inIdle } from '../idle';
import { registerMemoryCounter } from '../memory';
import { ctx2d, newCanvas } from '../canvas';
import { encodeTile, rgba, tilePool, type Tile } from './surface';

const tiles = new Map<number, WeakRef<Tile>>();
const finalized = new FinalizationRegistry<number>(id => { tiles.delete(id); const extent = extents.get(id); if (extent) { freeScratch(extent); extents.delete(id); } });
const extents = new Map<number, { offset: number; length: number }>();
let frame = 0, frameScheduled = false, evicting: Promise<void> | null = null, scheduled = false;
const used = new WeakMap<Tile, number>();
export function registerTile(tile: Tile): void { tiles.set(tile.id, new WeakRef(tile)); finalized.register(tile, tile.id); schedule(); }
export function pinTile(tile: Tile): () => void { tile.pins++; return () => { tile.pins--; }; }
export function tileTouched(tile: Tile): void {
  tile.secondChance = true; used.set(tile, frame);
  if (!frameScheduled) { if (tileStats().hotBytes > tileBudget() * 1.25) void evictNow(); frameScheduled = true; setTimeout(() => { frame++; frameScheduled = false; schedule(); }, 16); }
}
export function tileStats(): { hot: number; warm: number; cold: number; hotBytes: number; warmBytes: number; coldBytes: number } {
  const result = { hot: 0, warm: 0, cold: 0, hotBytes: 0, warmBytes: 0, coldBytes: 0 };
  for (const [id, ref] of tiles) {
    const tile = ref.deref(); if (!tile) { tiles.delete(id); continue; }
    if (tile.hot) { result.hot++; result.hotBytes += tile.width * tile.height * 4; }
    if (tile.warm) { result.warm++; result.warmBytes += tile.warm.length; }
    if (tile.cold) { result.cold++; result.coldBytes += tile.cold.length; }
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
    if (tile.solid !== undefined) {
      const canvas = newCanvas(tile.width, tile.height);
      if (tile.solid) { const c = ctx2d(canvas); c.fillStyle = rgba(tile.solid); c.fillRect(0, 0, tile.width, tile.height); }
      tile.hot = await createImageBitmap(canvas);
    } else {
      const cold = tile.cold;
      if (cold?.file === 'pack' && !cold.length && cold.source) {
        const header = readChunkHeader(new Uint8Array(await cold.source.file.slice(cold.offset, cold.offset + CHUNK_HEADER_SIZE).arrayBuffer()));
        cold.length = CHUNK_HEADER_SIZE + header.length;
      }
      if (!tile.warm && cold?.file === 'scratch') tile.warm = await readScratch(cold);
      const file = tile.warm ? new Blob([tile.warm]) : cold?.source?.file.slice(cold.offset, cold.offset + cold.length);
      if (!file) throw new Error('Tile has no recoverable backing');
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
/**
 * How long one idle slice may spend freeing tiles before the rest waits for the
 * next one, in milliseconds.
 */
const SLICE_MS = 8;
const clock = (): number => performance.now();
/**
 * Free hot tiles until the hot budget is met, in one scan and one idle slice.
 *
 * The scan is synchronous and sorts candidates by what freeing them costs. A
 * tile that is already warm (its bytes stay) or packed (it lives in the project
 * file) is closed without touching the codec pool, so the residue of a zoom is
 * drained in a single pass. Only the rest needs an encode, and that is the
 * chain of codec round trips that used to run to completion inside the frame
 * where painting was busiest — competing for the same pool the next dab needs
 * to decode its tiles. It now stops at SLICE_MS and resumes on the next idle
 * tick, so eviction is bounded work per frame rather than a burst of it.
 */
export function evictNow(): Promise<void> {
  if (evicting) return evicting;
  evicting = (async () => {
    const started = clock(), budget = tileBudget() * .9;
    let bytes = tileStats().hotBytes;
    const free: Tile[] = [], encode: Tile[] = [];
    const scan = (secondChances: boolean): void => {
      for (const ref of tiles.values()) {
        const tile = ref.deref(); if (!tile?.hot || tile.pins || tile.pending || used.get(tile) === frame) continue;
        if (secondChances && tile.secondChance) { tile.secondChance = false; continue; }
        (tile.packed || tile.warm ? free : encode).push(tile);
      }
    };
    const drop = (tile: Tile): void => {
      const hot = tile.hot; if (!hot) return;
      bytes -= tile.width * tile.height * 4; hot.close(); tile.hot = undefined;
    };
    // Under budget nothing is scanned: a scan spends every second chance, and
    // an idle tick that frees nothing must not do that. `schedule` runs after
    // every touched frame, so this is the normal case, not the rare one.
    if (bytes > budget) {
      scan(true);
      // A sweep may only meet tiles on their second chance. Those have just been
      // spent, so one more synchronous sweep can act on them in this slice.
      if (!free.length && !encode.length) scan(false);
      for (const tile of free) {
        if (bytes <= budget) break;
        if (tile.packed) tile.cold = tile.packed;
        drop(tile);
      }
    }
    for (const tile of encode) {
      if (bytes <= budget) break;
      if (clock() - started > SLICE_MS) { schedule(); break; }
      try {
        if (!tile.hot) continue;
        if (!tile.warm && !tile.packed) tile.warm = await encodeTile(tile);
        if (tile.pins || used.get(tile) === frame) continue;
        if (tile.packed) tile.cold = tile.packed;
        drop(tile);
      } catch { /* Preserve the authoritative hot pixels on compression failure. */ }
    }
    if (tileStats().warmBytes > warmBudget()) await spillWarm();
  })().finally(() => { evicting = null; });
  return evicting;
}
/** Move warm bytes out of the heap, packed ones first: those need no write. */
async function spillWarm(): Promise<void> {
  const started = clock();
  let bytes = tileStats().warmBytes, budget = warmBudget() * .9;
  for (const ref of tiles.values()) {
    if (bytes <= budget) break;
    const tile = ref.deref(); if (!tile?.warm || tile.pins || tile.pending || used.get(tile) === frame) continue;
    if (!tile.packed && clock() - started > SLICE_MS) { schedule(); break; }
    const backing = tile.packed ?? await writeScratch(tile.warm);
    if (!backing) break;
    tile.cold = backing;
    if (backing.file === 'scratch') extents.set(tile.id, backing);
    bytes -= tile.warm.length; tile.warm = undefined;
  }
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
