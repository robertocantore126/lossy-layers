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
  if (tileStats().hotBytes > tileBudget() * 1.25) void evictNow();
  if (!frameScheduled) { frameScheduled = true; setTimeout(() => { frame++; frameScheduled = false; schedule(); }, 16); }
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
export async function ensureHot(tile: Tile): Promise<void> {
  if (tile.pending) await tile.pending;
  if (tile.hot) { tileTouched(tile); return; }
  const release = pinTile(tile);
  try {
    if (tile.solid !== undefined) {
      const canvas = newCanvas(tile.width, tile.height);
      if (tile.solid) { const c = ctx2d(canvas); c.fillStyle = rgba(tile.solid); c.fillRect(0, 0, tile.width, tile.height); }
      tile.hot = await createImageBitmap(canvas);
    } else {
      const cold = tile.cold;
      if (!tile.warm && cold?.file === 'scratch') tile.warm = await readScratch(cold);
      const file = tile.warm ? new Blob([tile.warm]) : cold?.source?.file.slice(cold.offset, cold.offset + cold.length);
      if (!file) throw new Error('Tile has no recoverable backing');
      const reply = await tilePool().run(() => [{ op: 'decode', file, width: tile.width, height: tile.height, y0: 0, bandHeight: tile.height, tiles: [0, 0, 0] }, []]);
      if (!('bitmap' in reply)) throw new Error('Tile decode failed'); tile.hot = reply.bitmap;
    }
    tileTouched(tile);
  } finally { release(); }
}
function schedule(): void {
  if (scheduled) return; scheduled = true;
  inIdle(() => { scheduled = false; void evictNow(); });
}
export function evictNow(): Promise<void> {
  if (evicting) return evicting;
  evicting = (async () => {
    let bytes = tileStats().hotBytes;
    for (let pass = 0; pass < 2 && bytes > tileBudget() * .9; pass++) for (const ref of tiles.values()) {
      const tile = ref.deref(); if (!tile?.hot || tile.pins || tile.pending || used.get(tile) === frame) continue;
      if (tile.secondChance) { tile.secondChance = false; continue; }
      try {
        if (!tile.warm && !tile.packed) tile.warm = await encodeTile(tile);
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
registerMemoryCounter('tilesHot', () => tileStats().hotBytes);
registerMemoryCounter('tilesWarm', () => tileStats().warmBytes);
registerMemoryCounter('tilesCold', () => tileStats().coldBytes);
