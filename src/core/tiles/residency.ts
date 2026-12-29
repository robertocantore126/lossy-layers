import { CHUNK_HEADER_SIZE, readChunkHeader } from '../../io/container';
import { partAt, readAt } from '../../io/bytes';
import { writeScratch, readScratch, freeScratch } from './scratch';
import { tileBudget, warmBudget } from '../budget';
import { alphaBox, isOpaqueRgba, type AlphaBox } from './alphaBox';
import { inIdle } from '../idle';
import { flag } from '../flags';
import { registerMemoryCounter } from '../memory';
import { ctx2d, newCanvas, newReadableCanvas } from '../canvas';
import type { DocState } from '../types';
import { encodeTile, rgba, tilePool, TILE, type Tile } from './surface';
import { WASM_TILE_BYTES, wasmTierEnabled, wasmTierEvict, wasmTierGet, wasmTierPut, wasmTierPutBatch, wasmTierPutPacked, tileWasmUrl } from './wasmTier';

const tiles = new Map<number, WeakRef<Tile>>();
/** Running counters for `tileStats()` (Part 10.10: avoid walking all WeakRefs). */
const running = { hot: 0, warm: 0, cold: 0, wasm: 0, hotBytes: 0, warmBytes: 0, coldBytes: 0 };
const trackedState = new Map<number, { hot: number; warm: number; cold: number; wasm: boolean }>();
/**
 * Brings the counters up to date with one tile. Call it after any change to a
 * tile's hot, warm, cold or wasm backing: eviction trusts these numbers, so a
 * missed change either hoards bitmaps or drops ones that are in use.
 */
function syncTileCounters(tile: Tile): void {
  // A deferred tile without pixels is not registered yet: registerTile counts it.
  if (!tiles.has(tile.id)) return;
  const prev = trackedState.get(tile.id);
  const hot = tile.hot ? tile.width * tile.height * 4 : 0;
  const warm = tile.warm ? tile.warm.length : 0;
  const cold = tile.cold ? tile.cold.length : 0;
  const wasm = tile.wasmId !== undefined;
  if (prev && prev.hot === hot && prev.warm === warm && prev.cold === cold && prev.wasm === wasm) return;
  if (prev) {
    if (prev.hot) { running.hot--; running.hotBytes -= prev.hot; }
    if (prev.warm) { running.warm--; running.warmBytes -= prev.warm; }
    if (prev.cold) { running.cold--; running.coldBytes -= prev.cold; }
    if (prev.wasm) running.wasm--;
  }
  if (hot) { running.hot++; running.hotBytes += hot; }
  if (warm) { running.warm++; running.warmBytes += warm; }
  if (cold) { running.cold++; running.coldBytes += cold; }
  if (wasm) running.wasm++;
  trackedState.set(tile.id, { hot, warm, cold, wasm });
}
const finalized = new FinalizationRegistry<number>(id => {
  tiles.delete(id);
  const prev = trackedState.get(id);
  if (prev) {
    if (prev.hot) { running.hot--; running.hotBytes -= prev.hot; }
    if (prev.warm) { running.warm--; running.warmBytes -= prev.warm; }
    if (prev.cold) { running.cold--; running.coldBytes -= prev.cold; }
    if (prev.wasm) running.wasm--;
    trackedState.delete(id);
  }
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
export function registerTile(tile: Tile): void {
  if (!tiles.has(tile.id)) { tiles.set(tile.id, new WeakRef(tile)); finalized.register(tile, tile.id); }
  syncTileCounters(tile); schedule();
}
/** Close a tile's bitmap and take it out of the counters. */
export function closeHot(tile: Tile): void {
  if (!tile.hot) return;
  tile.hot.close(); tile.hot = undefined; syncTileCounters(tile);
}
/** Free a closed document's tiles in 4 ms idle slices (Part 10.11). */
export function freeTilesIdle(list: Tile[]): void {
  if (!list.length) return;
  let i = 0;
  const step = (): void => {
    const start = performance.now();
    while (i < list.length && performance.now() - start < 4) {
      const t = list[i++]!;
      // Only what can be read back: a tile can still be shared with a history page.
      if (t.pins === 0 && !t.pending && (t.packed || t.warm || t.cold || t.wasmId !== undefined || t.solid !== undefined)) closeHot(t);
    }
    if (i < list.length) setTimeout(step, 16);
  };
  setTimeout(step, 0);
}
export function pinTile(tile: Tile): () => void {
  tile.pins++;
  return () => {
    // A preview tile released while pinned is closed by its last reader.
    if (--tile.pins === 0 && tile.released) closeHot(tile);
  };
}
export function tileTouched(tile: Tile): void {
  tile.secondChance = true; used.set(tile, frame); syncTileCounters(tile);
  if (!frameScheduled) { if (tileStats().hotBytes > tileBudget() * 1.25) void evictNow(); frameScheduled = true; setTimeout(() => { frame++; frameScheduled = false; schedule(); }, 16); }
}
type TileStats = { hot: number; warm: number; cold: number; wasm: number; hotBytes: number; warmBytes: number; coldBytes: number };
/**
 * One walk of every tile per synchronous task. The three memory counters and
 * the status line each asked for it in the same frame, four walks of tens of
 * thousands of weak references. A caller after an `await` gets a fresh count.
 */
let statsOfTask: Readonly<TileStats> | null = null;
export function tileStats(): Readonly<TileStats> {
  if (flag('memoryLedger')) return { ...running };
  if (statsOfTask) return statsOfTask;
  const result: TileStats = { hot: 0, warm: 0, cold: 0, wasm: 0, hotBytes: 0, warmBytes: 0, coldBytes: 0 };
  statsOfTask = result; queueMicrotask(() => { statsOfTask = null; });
  for (const [id, ref] of tiles) {
    const tile = ref.deref(); if (!tile) { tiles.delete(id); continue; }
    if (tile.hot) { result.hot++; result.hotBytes += tile.width * tile.height * 4; }
    if (tile.warm) { result.warm++; result.warmBytes += tile.warm.length; }
    if (tile.cold) { result.cold++; result.coldBytes += tile.cold.length; }
    if (tile.wasmId !== undefined) result.wasm++;
  }
  return result;
}
let recipeResolver: ((tile: Tile) => Promise<void>) | null = null;
export function setRecipeResolver(fn: (tile: Tile) => Promise<void>): void { recipeResolver = fn; }

const loading = new WeakMap<Tile,Promise<void>>();
export async function ensureHot(tile: Tile, markUsed = true): Promise<void> {
  if (tile.pending) await tile.pending;
  if (tile.recipe && !tile.hot && tile.wasmId === undefined && tile.solid === undefined && recipeResolver) {
    await recipeResolver(tile);
  }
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
      // The context even when there is nothing to fill: a worker cannot take a
      // bitmap of a canvas without one, and an empty tile under a stroke failed
      // the engine's frame.
      const canvas = newCanvas(tile.width, tile.height), c = ctx2d(canvas);
      if (tile.solid) { c.fillStyle = rgba(tile.solid); c.fillRect(0, 0, tile.width, tile.height); }
      tile.hot = await createImageBitmap(canvas);
    } else if (tile.wasmId !== undefined && !tile.warm && !tile.packed) {
      // `wasmStore`: the pixels live in the store (raw → LZ4 → OPFS on its
      // side). No deflate, no scratch worker, no codec pool round trip.
      tile.hot = await bitmapOfTile(await wasmTierGet(tile.wasmId), tile.width, tile.height);
    } else {
      const file = await codedBytes(tile);
      const reply = await tilePool().run(() => [{ op: 'decode', file, width: tile.width, height: tile.height, y0: 0, bandHeight: tile.height, tiles: [0, 0, 0] }, []]);
      if (!('bitmap' in reply)) throw new Error('Tile decode failed'); tile.hot = reply.bitmap;
    }
    syncTileCounters(tile);
    if(markUsed)tileTouched(tile);
  } finally { release(); }
}
/** The tile's compressed chunk, from memory, the scratch file or the project file. */
async function codedBytes(tile: Tile): Promise<Blob> {
  const cold = tile.cold ?? tile.packed;
  if (cold?.file === 'pack' && !cold.length && cold.source) {
    const header = readChunkHeader(await readAt(cold.source.file, cold.offset, CHUNK_HEADER_SIZE));
    cold.length = CHUNK_HEADER_SIZE + header.length;
  }
  if (!tile.warm && cold?.file === 'scratch') { tile.warm = await readScratch(cold); syncTileCounters(tile); }
  if (!tile.warm && !cold?.source) throw new Error('Tile has no recoverable backing');
  return tile.warm ? new Blob([tile.warm]) : partAt(cold!.source!.file, cold!.offset, cold!.length);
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
    const started = clock(), budget = tileBudget() * .9, wasm = wasmTierEnabled();
    let bytes = tileStats().hotBytes;
    // Free to close: bytes that stay elsewhere (warm, packed, or in the wasm
    // store, which is already out of RAM's budget and skips the second chance).
    const backed = (tile: Tile): boolean => !!(tile.packed || tile.warm || (wasm && tile.wasmId !== undefined));
    const free: Tile[] = [], encode: Tile[] = [];
    const scan = (secondChances: boolean): void => {
      for (const ref of tiles.values()) {
        const tile = ref.deref(); if (!tile?.hot || tile.pins || tile.pending || used.get(tile) === frame) continue;
        // A preview tile has no backing to fall back on: closing it would lose
        // the pixels the gesture is showing. Its surface releases it instead.
        if (tile.transient) continue;
        if (secondChances && tile.secondChance && !(wasm && tile.wasmId !== undefined)) { tile.secondChance = false; continue; }
        (backed(tile) ? free : encode).push(tile);
      }
    };
    const drop = (tile: Tile): void => {
      if (!tile.hot) return;
      bytes -= tile.width * tile.height * 4; closeHot(tile);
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
        if (!tile.warm && !tile.packed && tile.wasmId === undefined) {
          if (wasm) {
            // Hand the pixels to the store instead of deflating them here. Its
            // own tiers (LZ4, then the OPFS file) take it from there, and its
            // budget is the one that decides when it reaches the disk.
            const wasmId = await ensureWasmTile(tile);
            // Store unavailable: deflate it as before. Keeping the bitmap
            // instead would leave memory over budget for good.
            if (wasmId === undefined) tile.warm = await encodeTile(tile);
          } else {
            tile.warm = await encodeTile(tile);
          }
          syncTileCounters(tile);
        }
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
    if (backing.file === 'scratch') {
      const prev = extents.get(tile.id);
      if (prev && prev !== backing) freeScratch(prev);
      extents.set(tile.id, backing);
    }
    bytes -= tile.warm.length; tile.warm = undefined;
    syncTileCounters(tile);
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
  if (tile.solid !== undefined) {
    const out = new Uint32Array(TILE * TILE);
    if (tile.solid) out.fill(tile.solid);
    return out.buffer;
  }
  if (tile.recipe && !tile.hot && tile.wasmId === undefined && tile.solid === undefined && recipeResolver) {
    await recipeResolver(tile);
  }
  if (!tile.hot) await ensureHot(tile, false);
  // Use a CPU-backed readable canvas (`willReadFrequently: true`) so reading a
  // 256x256 tile never triggers a 70–107 ms Chromium GPU pipeline flush stall.
  tileCanvas ??= newReadableCanvas(TILE, TILE);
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
  syncTileCounters(tile);
}

async function rawOfCoded(tile: Tile): Promise<ArrayBuffer> {
  const file = await codedBytes(tile);
  const reply = await tilePool().run(() => [{ op: 'decode-raw', file, width: tile.width, height: tile.height }, []], undefined, 'high');
  if (!('raw' in reply)) throw new Error('Tile decode failed');
  return reply.raw;
}

const storing = new WeakMap<Tile, Promise<number | undefined>>();
/** Acquire one authoritative store handle, sharing concurrent staging requests. */
export function ensureWasmTile(tile: Tile): Promise<number | undefined> {
  // A preview's pixels are replaced by the commit that ends the gesture; the
  // readback and the round trip would be paid for nothing.
  if (tile.transient) return Promise.resolve(undefined);
  if (tile.wasmId !== undefined) return Promise.resolve(tile.wasmId);
  const known = storing.get(tile); if (known) return known;
  const release = pinTile(tile);
  const work = (async () => {
    if (tile.pending) await tile.pending;
    if (tile.recipe && !tile.hot && tile.wasmId === undefined && tile.solid === undefined && recipeResolver) {
      await recipeResolver(tile);
    }
    if (tile.wasmId !== undefined) return tile.wasmId;
    if (tile.solid !== undefined) return undefined;
    // A tile that only exists compressed goes to the store without ever being
    // a bitmap. If that fails for any reason, the ordinary path below decides.
    const direct = flag('decodeToStore') && !tile.hot && !tile.load && tile.solid === undefined && (tile.warm || tile.cold)
      ? await rawOfCoded(tile).catch(() => undefined) : undefined;
    if (!direct) await ensureHot(tile, false);
    const put = await wasmTierPut(direct ?? await bytesOfTile(tile), tile.width, tile.height), id = put?.id;
    if (tile.alphaBox === undefined && put?.box !== undefined) tile.alphaBox = put.box;
    if (id !== undefined) {
      // An eviction already in flight may have published another handle.
      if (tile.wasmId !== undefined) { wasmTierEvict(id); return tile.wasmId; }
      adoptWasmTile(tile, id);
    }
    return id;
  })().finally(() => { release(); storing.delete(tile); });
  storing.set(tile, work); return work;
}

let scan: CanvasRenderingContext2D | null = null;
/** The box of a tile whose bitmap is here, measured once; undefined when it is not. */
export function measureHot(tile: Tile): AlphaBox | null | undefined {
  if (tile.opaque) return tile.alphaBox = { x0: 0, y0: 0, x1: tile.width, y1: tile.height };
  if (!tile.hot) return undefined;
  scan ??= ctx2d(newReadableCanvas(TILE, TILE));
  scan.clearRect(0, 0, TILE, TILE);
  scan.drawImage(tile.hot, 0, 0);
  const image = scan.getImageData(0, 0, tile.width, tile.height);
  if (tile.opaque === undefined) tile.opaque = isOpaqueRgba(image.data, tile.width, tile.height, tile.width * 4);
  return tile.alphaBox = alphaBox(image.data, tile.width, tile.height, tile.width * 4);
}

const unmeasured = new Set<Tile>();
let measuring = false;
/**
 * Find out where these tiles have pixels, and keep it (`alphaBox`). The store
 * measures what it is given, so a tile goes there and is never a bitmap here.
 * Loading them as bitmaps did not end: thousands were asked for at once, most
 * were closed again for room before anyone looked, and the next click on the
 * canvas asked for the same ones.
 */
export function measureTiles(list: Iterable<Tile>): void {
  for (const tile of list) if (tile.alphaBox === undefined) unmeasured.add(tile);
  if (measuring || !unmeasured.size) return;
  measuring = true;
  void (async () => {
    try {
      while (unmeasured.size) {
        // The last asked for first: while a file loads, it brings the others itself.
        const batch = [...unmeasured].slice(-128);
        for (const tile of batch) unmeasured.delete(tile);
        const wanted = batch.filter(t => t.alphaBox === undefined && t.solid === undefined);
        if (!wanted.length) continue;
        await ensureWasmTilesBatch(wanted).catch(() => {/* one by one below */});
        await Promise.all(wanted.map(async (tile) => {
          if (tile.alphaBox !== undefined || tile.solid !== undefined) return;
          await ensureWasmTile(tile).catch(() => undefined);
          if (tile.alphaBox !== undefined || tile.solid !== undefined || tile.transient) return;
          // In the store without its box, or not wanted there: look at it here, while it is.
          const release = pinTile(tile);
          try { await ensureHot(tile, false); measureHot(tile); } catch { /* still unknown */ } finally { release(); }
        }));
      }
    } finally { measuring = false; }
  })();
}

/** Start the workers that read a project's tiles, module loaded, before a project is opened. */
export function warmTileReaders(): void {
  if (flag('decodeToStore') && wasmTierEnabled()) tilePool().warm({ op: 'warm-store', wasmUrl: tileWasmUrl() });
}

/**
 * Batch-decode compressed tiles straight into the WASM store in 32-tile chunks:
 * cuts ~9,700 worker round-trips on a 4,096-layer open down to ~300.
 * `full` names the tiles about to be read whole, not only reduced: their pixels
 * come along, instead of being unpacked one by one by the thread that draws.
 */
export async function ensureWasmTilesBatch(list: readonly Tile[], full?: (tile: Tile) => boolean): Promise<void> {
  if (!flag('decodeToStore') || !wasmTierEnabled() || list.length < 2) return;
  const eligible: Tile[] = [];
  for (const t of list) {
    if (!t.pending && !t.hot && !t.load && !t.recipe && t.solid === undefined && t.wasmId === undefined && !t.transient && (t.warm || t.cold) && !storing.has(t)) {
      eligible.push(t);
    }
  }
  if (eligible.length < 2) return;

  const commitChunk = async (chunk: Tile[], raws: ArrayBuffer[]): Promise<void> => {
    adopt(chunk, await wasmTierPutBatch(raws, chunk.map((t) => [t.width, t.height])));
  };
  const adopt = (chunk: Tile[], put: Awaited<ReturnType<typeof wasmTierPutPacked>>): void => {
    if (!put || put.ids.length !== chunk.length) return;
    for (let i = 0; i < chunk.length; i++) {
      const t = chunk[i]!;
      const id = put.ids[i]!;
      if (t.wasmId !== undefined) { wasmTierEvict(id); continue; }
      adoptWasmTile(t, id);
      if (t.alphaBox === undefined && put.boxes?.[i] !== undefined) t.alphaBox = put.boxes[i];
    }
  };

  // Fast path: group pack-backed Blob tiles by Blob, sort by file offset, and
  // coalesce nearby ranges into contiguous reads inside the codec worker.
  interface PackEntry { tile: Tile; offset: number; length: number }
  const byBlob = new Map<Blob, PackEntry[]>();
  const rest: Tile[] = [];
  for (const t of eligible) {
    const cold = t.cold;
    if (!t.warm && cold?.file === 'pack' && cold.length > 0 && cold.source?.file instanceof Blob) {
      const b = cold.source.file;
      let arr = byBlob.get(b);
      if (!arr) byBlob.set(b, arr = []);
      arr.push({ tile: t, offset: cold.offset, length: cold.length });
    } else {
      rest.push(t);
    }
  }

  const jobs: Promise<void>[] = [];
  const MAX_GAP = 128 * 1024;
  const MAX_SPAN = 8 * 1024 * 1024;
  const PACK_CHUNK = 64;

  const runChunk = (chunkTiles: Tile[], work: () => Promise<void>): void => {
    const releases = chunkTiles.map(pinTile);
    const p = (async (): Promise<number | undefined> => {
      try {
        await work();
      } catch { /* Individual tiles fall back cleanly to ensureWasmTile / ensureHot. */ }
      finally {
        for (const t of chunkTiles) storing.delete(t);
        for (const r of releases) r();
      }
      return undefined;
    })();
    for (const t of chunkTiles) storing.set(t, p.then(() => t.wasmId));
    jobs.push(p.then(() => undefined));
  };

  for (const [blob, group] of byBlob) {
    group.sort((a, b) => a.offset - b.offset);
    let cur: PackEntry[] = [];
    let spanStart = 0;
    let spanEnd = 0;
    const flush = () => {
      if (!cur.length) return;
      const chunk = cur;
      cur = [];
      const chunkTiles = chunk.map((e) => e.tile);
      runChunk(chunkTiles, async () => {
        const items = chunk.map((e) => ({ offset: e.offset, length: e.length, width: e.tile.width, height: e.tile.height }));
        // Packed and reduced where it is decoded, one worker per chunk: the
        // store's thread is also the one that draws. Raw pixels if that fails.
        const wanted = items.map((it, i) => ({ ...it, full: full?.(chunkTiles[i]!) ?? false }));
        const ready = await tilePool().run(() => [{ op: 'decode-store-batch', file: blob, items: wanted, wasmUrl: tileWasmUrl() }, []]).catch(() => null);
        if (ready && 'packed' in ready) { adopt(chunkTiles, await wasmTierPutPacked(ready.packed, items.map((it) => [it.width, it.height]))); return; }
        const reply = await tilePool().run(() => [{ op: 'decode-raw-pack-batch', file: blob, items }, []]);
        if (!('raws' in reply) || reply.raws.length !== chunk.length) return;
        await commitChunk(chunkTiles, reply.raws);
      });
    };
    for (const e of group) {
      const end = e.offset + e.length;
      if (cur.length && (cur.length >= PACK_CHUNK || e.offset - spanEnd > MAX_GAP || end - spanStart > MAX_SPAN)) {
        flush();
      }
      if (!cur.length) spanStart = e.offset;
      spanEnd = Math.max(spanEnd, end);
      cur.push(e);
    }
    flush();
  }

  const CHUNK = 32;
  for (let i = 0; i < rest.length; i += CHUNK) {
    const chunk = rest.slice(i, i + CHUNK);
    runChunk(chunk, async () => {
      const files = await Promise.all(chunk.map(codedBytes));
      const items = chunk.map((t, k) => ({ file: files[k]!, width: t.width, height: t.height }));
      const reply = await tilePool().run(() => [{ op: 'decode-raw-batch', items }, []]);
      if (!('raws' in reply) || reply.raws.length !== chunk.length) return;
      await commitChunk(chunk, reply.raws);
    });
  }

  await Promise.all(jobs);
}

/** The store's handle for a tile, if it has one (undefined for RAM-only tiles). */
export function wasmIdOf(tile: Tile | undefined): number | undefined {
  return tile?.wasmId;
}

async function bitmapOfTile(bytes: Uint8Array<ArrayBuffer>, width: number, height: number): Promise<ImageBitmap> {
  if (width === TILE && height === TILE) {
    return createImageBitmap(new ImageData(new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, WASM_TILE_BYTES), TILE, TILE));
  }
  return bitmapOfRaw(bytes, width, height);
}

/**
 * A bitmap of a tile's raw store bytes, whose rows are always TILE wide. Copies,
 * so `bytes` may be a view of the store's own (possibly shared) memory.
 */
export function bitmapOfRaw(bytes: Uint8Array<ArrayBufferLike>, width: number, height: number): Promise<ImageBitmap> {
  const image = new ImageData(width, height);
  for (let y = 0; y < height; y++) image.data.set(bytes.subarray(y * TILE * 4, y * TILE * 4 + width * 4), y * width * 4);
  return createImageBitmap(image);
}

registerMemoryCounter('tilesHot', () => tileStats().hotBytes);
registerMemoryCounter('tilesWarm', () => tileStats().warmBytes);
registerMemoryCounter('tilesCold', () => tileStats().coldBytes);

/** Before replacing a pack, preserve every referenced old extent, including history-only tiles. */
export async function preservePack(source: import('./surface').PackSource): Promise<void> {
  let started = clock();
  for (const ref of tiles.values()) {
    const tile = ref.deref(), packed = tile?.packed;
    if (!tile || !packed || packed.source !== source) continue;
    if (tile.wasmId === undefined) {
      if (!packed.length) packed.length = CHUNK_HEADER_SIZE + readChunkHeader(await readAt(source.file, packed.offset, CHUNK_HEADER_SIZE)).length;
      if (!tile.warm) tile.warm = await readAt(source.file, packed.offset, packed.length);
      syncTileCounters(tile);
      if (tileStats().warmBytes > warmBudget()) {
        const backing = await writeScratch(tile.warm);
        if (backing) {
          tile.cold = backing;
          extents.set(tile.id, backing);
          tile.warm = undefined;
        }
      }
    }
    tile.packed = undefined;
    if (tile.cold?.file === 'pack') tile.cold = undefined;
    syncTileCounters(tile);
    if (clock() - started > SLICE_MS) { await new Promise<void>(r => setTimeout(r, 0)); started = clock(); }
  }
}

/** Drop redundant preserved copies once a tile's packed chunk is verified on disk. */
export function releasePreservedTile(tile: Tile): void {
  tile.warm = undefined;
  const ext = extents.get(tile.id);
  if (ext) {
    freeScratch(ext);
    extents.delete(tile.id);
  }
  if (tile.packed && (!tile.cold || tile.cold.file === 'scratch' || tile.cold.file === 'pack')) {
    tile.cold = tile.packed;
  }
  syncTileCounters(tile);
}

const pendingEvictQueue: Tile[] = [];
const pendingEvictSeen = new Set<Tile>();
let pendingEvictKeep: Set<number> | undefined;
let pendingEvictScheduled = false;

async function evictSingleTile(tile: Tile, wasm: boolean, keepHotTiles?: Set<number>): Promise<boolean> {
  if (!tile.hot || tile.pins || tile.pending || tile.transient || keepHotTiles?.has(tile.id)) return false;
  try {
    if (wasm && tile.wasmId === undefined) {
      await ensureWasmTile(tile);
    }
    if (!tile.warm && !tile.packed && tile.wasmId === undefined) {
      tile.warm = await encodeTile(tile);
      const backing = await writeScratch(tile.warm);
      if (backing) {
        tile.cold = backing;
        extents.set(tile.id, backing);
        tile.warm = undefined;
      }
      syncTileCounters(tile);
    }
    if (!tile.hot || tile.pins || tile.pending || keepHotTiles?.has(tile.id)) return false;
    if (tile.warm || tile.cold || tile.packed || (wasm && tile.wasmId !== undefined)) {
      if (tile.packed) tile.cold = tile.packed;
      closeHot(tile);
      return true;
    }
  } catch { /* Keep hot pixels if staging fails. */ }
  return false;
}

async function drainPendingEvictions(): Promise<void> {
  pendingEvictScheduled = false;
  if (!pendingEvictQueue.length) return;
  const wasm = wasmTierEnabled();
  const started = clock();
  while (pendingEvictQueue.length > 0 && clock() - started <= SLICE_MS) {
    const tile = pendingEvictQueue.shift()!;
    pendingEvictSeen.delete(tile);
    await evictSingleTile(tile, wasm, pendingEvictKeep);
  }
  if (pendingEvictQueue.length > 0 && !pendingEvictScheduled) {
    pendingEvictScheduled = true;
    inIdle(() => { void drainPendingEvictions(); });
  }
}

/**
 * Demote hot tiles and cached raster canvases on far-off notebook pages back to
 * their warm/cold/pack backing tiers so memory stays flat across hundreds of pages.
 */
export async function evictPageTiles(pages: readonly DocState[], keepHotTiles?: Set<number>): Promise<number> {
  const wasm = wasmTierEnabled();
  const started = clock();
  let freed = 0;
  pendingEvictKeep = keepHotTiles;
  const encodeQueue: Tile[] = [];

  for (const page of pages) {
    for (const layer of page.layers) {
      for (const surface of [layer.surface, layer.maskSurface]) {
        if (!surface) continue;
        surface.releaseCachedRaster();
        for (const tile of surface.tiles.values()) {
          if (!tile.hot || tile.pins || tile.pending || tile.transient || keepHotTiles?.has(tile.id)) continue;
          if (tile.packed || tile.warm || (wasm && tile.wasmId !== undefined)) {
            if (tile.packed) tile.cold = tile.packed;
            closeHot(tile);
            freed++;
          } else {
            encodeQueue.push(tile);
          }
        }
      }
    }
  }

  let idx = 0;
  for (; idx < encodeQueue.length; idx++) {
    if (clock() - started > SLICE_MS) break;
    if (await evictSingleTile(encodeQueue[idx]!, wasm, keepHotTiles)) freed++;
  }
  if (idx < encodeQueue.length) {
    for (; idx < encodeQueue.length; idx++) {
      const tile = encodeQueue[idx]!;
      if (!pendingEvictSeen.has(tile)) {
        pendingEvictSeen.add(tile);
        pendingEvictQueue.push(tile);
      }
    }
    if (!pendingEvictScheduled) {
      pendingEvictScheduled = true;
      inIdle(() => { void drainPendingEvictions(); });
    }
  }
  return freed;
}
