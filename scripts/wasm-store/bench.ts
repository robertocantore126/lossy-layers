// M1 bench: today's tile store (A) against the vendored Fotox store in wasm (B),
// same workload, same machine, same process.
//
//   A = TiledSurface's tiles + residency.ts (hot ImageBitmap → deflate in a
//       codec worker → OPFS scratch through scratch.worker.ts) — what the app
//       uses today.
//   B = native/fx-tiles built for wasm32 (hot RGBA in RAM → LZ4 → OPFS sync
//       access handle), driven from scripts/wasm-store/store.worker.ts.
//
// Workload: `tiles` 256² RGBA tiles cut from one real photo (4 GiB at the
// default 16384), stored with a 512 MB budget so most of them spill, read back
// in random order with a byte comparison, then 10% rewritten.
//
// What is measured and how, because the two stores do not have the same API:
//
//   write  wall time of the whole write phase (tile generation included, it is
//          the same for both), MB/s of tile bytes.
//   read   wall time of the whole read phase, MB/s of tile bytes.
//   rewrite wall time of the 10% rewrite.
//   A compress   encodeTile() on 32 fresh tiles: bitmap → getImageData →
//                planar delta → deflate (the app's codec worker).
//   A decompress ensureHot() on 32 cold tiles: OPFS read + Inflate + un-filter
//                + ImageBitmap.
//   B compress   fx_put() per tile over the whole phase: copy into linear
//                memory + CRC32 + LZ4 (+ spill), plus LZ4 alone on 32 tiles.
//   B decompress fx_get() per tile: CRC32 + LZ4 + copy out, plus LZ4 alone.
//   stalls       longest gap between 4 ms timer ticks on the main thread while
//                the phase runs (A does its work there; B does not).
//   heap         peak performance.memory.usedJSHeapSize, sampled every 20 ms.
//   wasm memory  B only: memory.buffer.byteLength at the end (it never shrinks).
import { makeTile, encodeTile, type Tile } from '../../src/core/tiles/surface';
import { evictNow, ensureHot, tileStats } from '../../src/core/tiles/residency';
import { probeScratch, readScratch, scratchBytes, writeScratch } from '../../src/core/tiles/scratch';
import { tileBudget, warmBudget } from '../../src/core/budget';
import { saveFlags } from '../../src/core/flags';

const TILE = 256;
const TILE_BYTES = TILE * TILE * 4;
const MB = 1048576;
const PHOTO = '/scripts/wasm-store/assets/photo.jpg';

interface Photo {
  w: number;
  h: number;
  data: Uint8ClampedArray;
}

interface Result {
  store: 'A' | 'B';
  what: string;
  tiles: number;
  gib: number;
  budgetMb: number;
  writeMs: number;
  writeMBps: number;
  readMs: number;
  readMBps: number;
  rewriteMs: number;
  rewriteMBps: number;
  compressMsPerTile: number;
  decompressMsPerTile: number;
  compressWhat: string;
  decompressWhat: string;
  bytesOnDisk: number;
  coldTiles: number;
  evictions: number;
  peakHeapMb: number;
  peakWasmMb: number | null;
  longestStallMs: number;
  verified: number;
  mismatches: number;
  estimateUsageMb: number;
  extra?: Record<string, number | string | boolean>;
}

// --------------------------------------------------------------------------
// Fixtures
// --------------------------------------------------------------------------

async function loadPhoto(): Promise<Photo> {
  const response = await fetch(PHOTO);
  if (!response.ok) throw new Error(`needs a real photo at ${PHOTO} (HTTP ${response.status}); see docs/wasm-store-m1-results.md`);
  const bitmap = await createImageBitmap(await response.blob());
  // Read the size first: close() zeroes it.
  const width = bitmap.width;
  const height = bitmap.height;
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.drawImage(bitmap, 0, 0);
  const data = context.getImageData(0, 0, width, height).data;
  bitmap.close();
  if (width < TILE + 2 || height < TILE + 2) throw new Error(`photo is ${width}x${height}, smaller than one tile`);
  return { w: width, h: height, data };
}

/** Tile `index` is a 256² crop of the photo: real photographic content. */
function crop(photo: Photo, index: number, out: Uint8ClampedArray, variant = 0): void {
  const ox = (index * 37 + variant * 3) % (photo.w - TILE);
  const oy = (index * 101 + variant * 5) % (photo.h - TILE);
  for (let y = 0; y < TILE; y++) {
    const src = ((oy + y) * photo.w + ox) * 4;
    out.set(photo.data.subarray(src, src + TILE * 4), y * TILE * 4);
  }
}

function equalBytes(a: Uint8ClampedArray | Uint8Array, b: Uint8ClampedArray | Uint8Array): boolean {
  const x = new Uint32Array(a.buffer, a.byteOffset, a.byteLength >>> 2);
  const y = new Uint32Array(b.buffer, b.byteOffset, b.byteLength >>> 2);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

function order(count: number, seed: number): number[] {
  const a = Array.from({ length: count }, (_, i) => i);
  let s = seed >>> 0;
  for (let i = count - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    const t = a[i]!;
    a[i] = a[j]!;
    a[j] = t;
  }
  return a;
}

/** Longest main-thread gap and peak heap while a phase runs. */
class Monitor {
  longest = 0;
  peakHeap = 0;
  private last = 0;
  private gap = 0;
  private heap = 0;

  start(): void {
    this.longest = 0;
    this.peakHeap = 0;
    this.last = performance.now();
    this.gap = setInterval(() => {
      const now = performance.now();
      this.longest = Math.max(this.longest, now - this.last);
      this.last = now;
    }, 4) as unknown as number;
    this.heap = setInterval(() => {
      const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
      if (memory) this.peakHeap = Math.max(this.peakHeap, memory.usedJSHeapSize);
    }, 20) as unknown as number;
  }

  stop(): void {
    clearInterval(this.gap);
    clearInterval(this.heap);
  }
}

async function estimateUsageMb(): Promise<number> {
  const estimate = await navigator.storage.estimate();
  return (estimate.usage ?? 0) / MB;
}

const progress = (text: string): void => {
  const node = document.querySelector('#progress');
  if (node) node.textContent = text;
  console.log(`[bench] ${text}`);
};

/** The app reports a broken scratch file through this event; keep the text. */
const warnings: string[] = [];
globalThis.addEventListener('lossy-perf-warning', (event) => {
  const detail = String((event as CustomEvent).detail);
  warnings.push(detail);
  console.log(`[bench] warning: ${detail}`);
});

// --------------------------------------------------------------------------
// A — today's store: residency.ts + the deflate codec worker + OPFS scratch
// --------------------------------------------------------------------------

type Context2D = OffscreenCanvasRenderingContext2D;

function canvas(): Context2D {
  const surface = new OffscreenCanvas(TILE, TILE);
  return surface.getContext('2d', { willReadFrequently: true })!;
}

/** Drive the app's idle-sliced eviction until both tiers are inside budget. */
async function drain(): Promise<number> {
  const hot = tileBudget();
  const warm = warmBudget();
  let slices = 0;
  for (let guard = 0; guard < 400; guard++) {
    const stats = tileStats();
    // `evictNow` drives hot down to 90 % of its budget but only spills warm
    // once it is *over* 100 %, so these are the two levels it actually holds.
    if (stats.hotBytes <= hot * 0.9 && stats.warmBytes <= warm) return slices;
    await evictNow();
    slices++;
  }
  const stats = tileStats();
  throw new Error(
    `A eviction stalled after ${slices} slices: hot ${stats.hotBytes} bytes vs target ${hot * 0.9} ` +
      `(${stats.hot} tiles), warm ${stats.warmBytes} bytes vs target ${warm * 0.9} (${stats.warm} tiles), ` +
      `cold ${stats.cold} tiles ${stats.coldBytes} bytes, scratch file ${scratchBytes} bytes, ` +
      `warnings: ${warnings.join(' | ') || 'none'}`,
  );
}

async function bitmapOf(context: Context2D): Promise<ImageBitmap> {
  return createImageBitmap(context.canvas as unknown as ImageBitmapSource);
}

async function phaseA(photo: Photo, count: number, budgetMb: number, monitor: Monitor): Promise<Result> {
  saveFlags({ memMb: budgetMb, scratchDisk: true, tiles: true });
  if (!(await probeScratch())) throw new Error(`A: OPFS scratch is unavailable: ${warnings.join(' | ') || 'no reason reported'}`);
  // One megabyte through the scratch worker before the real workload: if this
  // fails, the eviction loop below would fail silently instead.
  {
    const probe = new Uint8Array(1 << 20).fill(0x5a);
    const extent = await writeScratch(probe);
    if (!extent) throw new Error(`A: scratch write failed: ${warnings.join(' | ') || 'no reason reported'}`);
    const back = await readScratch(extent);
    if (back.length !== probe.length || back[0] !== 0x5a || back[back.length - 1] !== 0x5a) throw new Error('A: scratch read back wrong bytes');
  }
  const estimateBefore = await estimateUsageMb();
  const context = canvas();
  const expected = new Uint8ClampedArray(TILE_BYTES);
  const tiles: Tile[] = new Array(count);
  const monitorSlices: number[] = [];
  const sample = 32;

  // --- write -------------------------------------------------------------
  progress(`A: writing ${count} tiles (${((count * TILE_BYTES) / 2 ** 30).toFixed(2)} GiB)`);
  // The first 8 tiles and their eviction run before the monitor starts: the
  // codec worker compiles its inline module on its first job (~150 ms here) and
  // that is a load cost, not a stall in the store.
  const warmup = Math.min(8, count);
  for (let index = 0; index < warmup; index++) {
    const bytes = new Uint8ClampedArray(TILE_BYTES);
    crop(photo, index, bytes);
    context.putImageData(new ImageData(bytes, TILE, TILE), 0, 0);
    const tile = makeTile(TILE, TILE);
    tile.hot = await bitmapOf(context);
    tiles[index] = tile;
  }
  await drain();
  monitor.start();
  let written = 0;
  const writeStart = performance.now();
  for (let index = warmup; index < count; index++) {
    const bytes = new Uint8ClampedArray(TILE_BYTES);
    crop(photo, index, bytes);
    context.putImageData(new ImageData(bytes, TILE, TILE), 0, 0);
    const tile = makeTile(TILE, TILE);
    tile.hot = await bitmapOf(context);
    tiles[index] = tile;
    written += TILE_BYTES;
    if ((index & 7) === 7) monitorSlices.push(await drain());
  }
  monitorSlices.push(await drain());
  const writeMs = performance.now() - writeStart;
  monitor.stop();
  const peakHeap = monitor.peakHeap;
  const longest = monitor.longest;
  let stats = tileStats();
  const originalHeap = peakHeap;

  // --- read, in random order, byte for byte ------------------------------
  const readOrder = order(count, 12345);
  let mismatches = 0;
  let verified = 0;
  let decodeSampleMs = 0;
  let decodeSampleCount = 0;
  progress('A: reading everything back in random order');
  monitor.start();
  const readStart = performance.now();
  for (const index of readOrder) {
    const tile = tiles[index]!;
    const wasCold = !tile.hot;
    const t0 = performance.now();
    await ensureHot(tile);
    if (wasCold && decodeSampleCount < sample) {
      decodeSampleMs += performance.now() - t0;
      decodeSampleCount++;
    }
    context.clearRect(0, 0, TILE, TILE);
    context.drawImage(tile.hot!, 0, 0);
    const pixels = context.getImageData(0, 0, TILE, TILE).data;
    crop(photo, index, expected);
    if (!equalBytes(pixels, expected)) mismatches++;
    verified++;
  }
  const readMs = performance.now() - readStart;
  monitor.stop();
  const readStall = monitor.longest;
  const readHeap = monitor.peakHeap;

  // --- compress cost on its own (32 fresh tiles, one deflate each) -------
  progress('A: timing encodeTile on 32 tiles');
  let encodeMs = 0;
  for (let i = 0; i < sample; i++) {
    const bytes = new Uint8ClampedArray(TILE_BYTES);
    crop(photo, count + i, bytes);
    context.putImageData(new ImageData(bytes, TILE, TILE), 0, 0);
    const tile = makeTile(TILE, TILE);
    tile.hot = await bitmapOf(context);
    const t0 = performance.now();
    const encoded = await encodeTile(tile);
    encodeMs += performance.now() - t0;
    if (!encoded.length) throw new Error('A: encodeTile returned no bytes for a photo tile');
  }

  // --- rewrite 10% -------------------------------------------------------
  const rewritten = order(count, 777).slice(0, Math.round(count * 0.1));
  progress(`A: rewriting ${rewritten.length} tiles`);
  monitor.start();
  const rewriteStart = performance.now();
  for (const [i, index] of rewritten.entries()) {
    const bytes = new Uint8ClampedArray(TILE_BYTES);
    crop(photo, index, bytes, 1);
    context.putImageData(new ImageData(bytes, TILE, TILE), 0, 0);
    const tile = makeTile(TILE, TILE);
    tile.hot = await bitmapOf(context);
    tiles[index] = tile; // the old tile is dropped; its extent is freed by GC
    if ((i & 7) === 7) await drain();
  }
  await drain();
  const rewriteMs = performance.now() - rewriteStart;
  monitor.stop();
  stats = tileStats();

  // The rewritten tiles must still be byte-exact.
  for (const index of rewritten) {
    const tile = tiles[index]!;
    await ensureHot(tile);
    context.clearRect(0, 0, TILE, TILE);
    context.drawImage(tile.hot!, 0, 0);
    const pixels = context.getImageData(0, 0, TILE, TILE).data;
    crop(photo, index, expected, 1);
    if (!equalBytes(pixels, expected)) mismatches++;
  }

  const estimateAfter = await estimateUsageMb();
  const bytes = written + rewritten.length * TILE_BYTES;
  return {
    store: 'A',
    what: 'TiledSurface tiles + residency.ts + scratch.worker.ts (deflate, OPFS)',
    tiles: count,
    gib: (count * TILE_BYTES) / 2 ** 30,
    budgetMb,
    writeMs,
    writeMBps: written / MB / (writeMs / 1000),
    readMs,
    readMBps: (count * TILE_BYTES) / MB / (readMs / 1000),
    rewriteMs,
    rewriteMBps: (rewritten.length * TILE_BYTES) / MB / (rewriteMs / 1000),
    compressMsPerTile: encodeMs / sample,
    decompressMsPerTile: decodeSampleCount ? decodeSampleMs / decodeSampleCount : Number.NaN,
    compressWhat: 'encodeTile: bitmap → getImageData → planar delta → deflate (codec worker), 32 tiles',
    decompressWhat: 'ensureHot: OPFS read + Inflate + un-filter + ImageBitmap, 32 cold tiles',
    // (readMBps above is the whole read phase: ensureHot + canvas readback +
    // the byte comparison, which is what the app pays to get pixels.)
    // Every cold tile's compressed length, which is what the scratch file holds.
    bytesOnDisk: stats.coldBytes,
    coldTiles: stats.cold,
    // Tiles that left RAM for the scratch file; `extra.evictionSlices` counts
    // the eviction passes that moved them.
    evictions: stats.cold,
    peakHeapMb: Math.max(originalHeap, readHeap) / MB,
    peakWasmMb: null,
    longestStallMs: Math.max(longest, readStall),
    verified,
    mismatches,
    estimateUsageMb: estimateAfter - estimateBefore,
    extra: {
      stallWriteMs: longest,
      stallReadMs: readStall,
      scratchFileBytes: scratchBytes,
      warmTiles: stats.warm,
      warmBytes: stats.warmBytes,
      hotTiles: stats.hot,
      hotBytes: stats.hotBytes,
      bytesTouchedGib: bytes / 2 ** 30,
      evictionSlices: monitorSlices.length,
      budgetHotMb: tileBudget() / MB,
      budgetWarmMb: warmBudget() / MB,
    },
  };
}

// --------------------------------------------------------------------------
// B — the wasm store, in a worker, on an OPFS sync access handle
// --------------------------------------------------------------------------

interface Reply {
  ok: boolean;
  error?: string;
  ids?: number[];
  tiles?: ArrayBuffer[];
  ms?: number;
  pumpMs?: number;
  moved?: number;
  getMs?: number;
  copyMs?: number;
  compressMs?: number;
  decompressMs?: number;
  bytes?: number;
  packed?: number;
  stats?: Record<string, number | boolean>;
  scratchSize?: number;
  wasmBytes?: number;
  quota?: number;
  usage?: number;
}

class StoreClient {
  private worker: Worker;
  private pending = new Map<number, { resolve: (r: Reply) => void; reject: (e: Error) => void }>();
  private next = 1;

  constructor() {
    this.worker = new Worker(new URL('./store.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (event: MessageEvent<Reply & { id: number; ready?: boolean }>) => {
      if (event.data.ready) return;
      const entry = this.pending.get(event.data.id);
      if (!entry) return;
      this.pending.delete(event.data.id);
      if (event.data.ok) entry.resolve(event.data);
      else entry.reject(new Error(event.data.error));
    };
    this.worker.onerror = (event) => {
      for (const entry of this.pending.values()) entry.reject(new Error(`worker: ${event.message}`));
      this.pending.clear();
    };
  }

  call(request: object, transfer: Transferable[] = []): Promise<Reply> {
    const id = this.next++;
    return new Promise<Reply>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...request, id }, transfer);
    });
  }

  terminate(): void {
    this.worker.terminate();
  }
}

async function phaseB(photo: Photo, count: number, budgetMb: number, monitor: Monitor): Promise<Result> {
  const client = new StoreClient();
  const batch = 32;
  const expected = new Uint8ClampedArray(TILE_BYTES);
  const estimateBefore = await estimateUsageMb();
  const started = await client.call({ op: 'init', hotMb: budgetMb / 2, warmMb: budgetMb / 2, scratchLimitMb: 6144 });
  if (started.quota === undefined) throw new Error('B: worker did not initialise');
  let peakHeap = 0;

  // --- write -------------------------------------------------------------
  progress(`B: writing ${count} tiles (${((count * TILE_BYTES) / 2 ** 30).toFixed(2)} GiB)`);
  const ids: number[] = new Array(count);
  let putMs = 0;
  let pumpMs = 0;
  let moved = 0;
  // One batch before the monitor starts, so the first message's cost (worker
  // module load, first memory growth) is not reported as a stall.
  const warmup = Math.min(batch, count);
  {
    const buffers: ArrayBuffer[] = [];
    for (let index = 0; index < warmup; index++) {
      const bytes = new Uint8ClampedArray(TILE_BYTES);
      crop(photo, index, bytes);
      buffers.push(bytes.buffer);
    }
    const reply = await client.call({ op: 'write', tiles: buffers }, buffers);
    for (const [i, id] of (reply.ids ?? []).entries()) ids[i] = id;
  }
  monitor.start();
  const timed = count - warmup;
  const writeStart = performance.now();
  for (let start = warmup; start < count; start += batch) {
    const buffers: ArrayBuffer[] = [];
    const end = Math.min(count, start + batch);
    for (let index = start; index < end; index++) {
      const bytes = new Uint8ClampedArray(TILE_BYTES);
      crop(photo, index, bytes);
      buffers.push(bytes.buffer);
    }
    const reply = await client.call({ op: 'write', tiles: buffers }, buffers);
    for (const [i, id] of (reply.ids ?? []).entries()) ids[start + i] = id;
    putMs += reply.ms ?? 0;
    pumpMs += reply.pumpMs ?? 0;
    moved += reply.moved ?? 0;
  }
  const writeMs = performance.now() - writeStart;
  monitor.stop();
  peakHeap = monitor.peakHeap;
  const writeStall = monitor.longest;
  let longest = writeStall;
  const writeStats = await client.call({ op: 'stats' });

  // --- read, in random order, byte for byte ------------------------------
  progress('B: reading everything back in random order');
  let mismatches = 0;
  let verified = 0;
  let getMs = 0;
  let readPumpMs = 0;
  monitor.start();
  const readStart = performance.now();
  const readOrder = order(count, 12345);
  for (let start = 0; start < count; start += batch) {
    const slice = readOrder.slice(start, Math.min(count, start + batch));
    const reply = await client.call({ op: 'read', ids: slice.map((index) => ids[index]!) });
    getMs += reply.getMs ?? 0;
    readPumpMs += reply.pumpMs ?? 0;
    for (const [i, buffer] of (reply.tiles ?? []).entries()) {
      const index = slice[i]!;
      crop(photo, index, expected);
      if (!equalBytes(new Uint8Array(buffer), expected)) mismatches++;
      verified++;
    }
  }
  const readMs = performance.now() - readStart;
  monitor.stop();
  const readStall = monitor.longest;
  longest = Math.max(longest, readStall);
  peakHeap = Math.max(peakHeap, monitor.peakHeap);

  // --- LZ4 on its own, same 32 tiles -------------------------------------
  progress('B: timing LZ4 on 32 tiles');
  const sampleBuffers: ArrayBuffer[] = [];
  for (let i = 0; i < 32; i++) {
    const bytes = new Uint8ClampedArray(TILE_BYTES);
    crop(photo, count + i, bytes);
    sampleBuffers.push(bytes.buffer);
  }
  const codec = await client.call({ op: 'codec', tiles: sampleBuffers, rounds: 1 }, sampleBuffers);

  // --- rewrite 10% -------------------------------------------------------
  const rewritten = order(count, 777).slice(0, Math.round(count * 0.1));
  progress(`B: rewriting ${rewritten.length} tiles`);
  monitor.start();
  const rewriteStart = performance.now();
  for (let start = 0; start < rewritten.length; start += batch) {
    const slice = rewritten.slice(start, start + batch);
    const buffers: ArrayBuffer[] = [];
    for (const index of slice) {
      const bytes = new Uint8ClampedArray(TILE_BYTES);
      crop(photo, index, bytes, 1);
      buffers.push(bytes.buffer);
    }
    const reply = await client.call({ op: 'rewrite', ids: slice.map((index) => ids[index]!), tiles: buffers }, buffers);
    for (const [i, id] of (reply.ids ?? []).entries()) ids[slice[i]!] = id;
  }
  const rewriteMs = performance.now() - rewriteStart;
  monitor.stop();

  // The rewritten tiles must still be byte-exact.
  for (let start = 0; start < rewritten.length; start += batch) {
    const slice = rewritten.slice(start, start + batch);
    const reply = await client.call({ op: 'read', ids: slice.map((index) => ids[index]!) });
    for (const [i, buffer] of (reply.tiles ?? []).entries()) {
      const index = slice[i]!;
      crop(photo, index, expected, 1);
      if (!equalBytes(new Uint8Array(buffer), expected)) mismatches++;
    }
  }

  const finalStats = await client.call({ op: 'stats' });
  const stats = finalStats.stats as Record<string, number | boolean>;
  const estimateAfter = await estimateUsageMb();
  await client.call({ op: 'close', remove: true });
  client.terminate();

  const coldBytes = Number(stats.coldBytes ?? 0);
  return {
    store: 'B',
    what: 'fx-tiles in wasm32 (RGBA hot → LZ4 → OPFS sync access handle)',
    tiles: count,
    gib: (count * TILE_BYTES) / 2 ** 30,
    budgetMb,
    writeMs,
    writeMBps: (count * TILE_BYTES) / MB / (writeMs / 1000),
    readMs,
    readMBps: (count * TILE_BYTES) / MB / (readMs / 1000),
    rewriteMs,
    rewriteMBps: (rewritten.length * TILE_BYTES) / MB / (rewriteMs / 1000),
    // A tile only costs LZ4 when it spills, and the spill happens in pump(),
    // so "what one tile costs to accept" is put + pump. LZ4 alone is in
    // extra.lz4CompressMsPerTile.
    compressMsPerTile: (putMs + pumpMs) / Math.max(1, timed),
    decompressMsPerTile: getMs / count,
    compressWhat: 'fx_put + pump: JS→wasm copy, CRC32, LZ4 and scratch write when it spills',
    decompressWhat: 'fx_get: CRC32 + LZ4 + copy out of linear memory',
    bytesOnDisk: finalStats.scratchSize ?? coldBytes,
    coldTiles: Number(stats.coldTiles ?? 0),
    evictions: Number(stats.coldTiles ?? 0),
    peakHeapMb: peakHeap / MB,
    peakWasmMb: (finalStats.wasmBytes ?? 0) / MB,
    longestStallMs: longest,
    verified,
    mismatches,
    estimateUsageMb: estimateAfter - estimateBefore,
    extra: {
      stallWriteMs: writeStall,
      stallReadMs: readStall,
      readPumpMs,
      coldBytes,
      warmBytes: Number(stats.warmBytes ?? 0),
      hotBytes: Number(stats.hotBytes ?? 0),
      liveTiles: Number(stats.liveTiles ?? 0),
      handles: Number(stats.handles ?? 0),
      scratchFull: Boolean(stats.scratchFull),
      putMs,
      pumpMs,
      pumpMoved: moved,
      writePumpShare: putMs + pumpMs > 0 ? pumpMs / (putMs + pumpMs) : 0,
      lz4CompressMsPerTile: (codec.compressMs ?? 0) / 32,
      lz4DecompressMsPerTile: (codec.decompressMs ?? 0) / 32,
      lz4Ratio: (codec.bytes ?? 0) ? (codec.packed ?? 0) / (codec.bytes ?? 1) : 0,
      quotaMb: (started.quota ?? 0) / MB,
      writeStatsCold: Number((writeStats.stats as Record<string, number> | undefined)?.coldTiles ?? 0),
    },
  };
}

// --------------------------------------------------------------------------
// The canvas round trip both stores' eviction paths pay for
// --------------------------------------------------------------------------

/**
 * What a tile costs to pull out of a canvas the way the app does it today:
 * `materialize()` draws the tile, `getImageData` reads the RGBA back out, and
 * those bytes are what the store worker receives.
 *
 * M2 moved the tiers into the worker but still sends it `ImageData`, so this
 * is the per-tile cost M3 has to remove. Measured on its own with
 * `?store=none`, because it does not depend on which store is running.
 */
async function measureReadback(photo: Photo, count = 32): Promise<Record<string, number>> {
  const context = canvas();
  const image = context.createImageData(TILE, TILE);
  // The bitmaps exist first: `bytesOfTile` receives a tile that is already hot,
  // so the cost being measured is the draw and the read, not the decode.
  const bitmaps: ImageBitmap[] = [];
  for (let i = 0; i < count; i++) {
    crop(photo, i * 7, image.data);
    context.putImageData(image, 0, 0);
    bitmaps.push(await createImageBitmap(context.canvas));
  }
  context.clearRect(0, 0, TILE, TILE);
  let drawMs = 0, readMs = 0;
  for (const bitmap of bitmaps) {
    let started = performance.now();
    context.clearRect(0, 0, TILE, TILE);
    context.drawImage(bitmap, 0, 0);
    drawMs += performance.now() - started;
    started = performance.now();
    context.getImageData(0, 0, TILE, TILE);
    readMs += performance.now() - started;
    bitmap.close();
  }
  return {
    tiles: count,
    drawMsPerTile: drawMs / count,
    readMsPerTile: readMs / count,
    totalMsPerTile: (drawMs + readMs) / count,
  };
}

async function run(): Promise<unknown> {
  const params = new URLSearchParams(location.search);
  const count = Number(params.get('tiles') ?? 16384);
  const budgetMb = Number(params.get('memMb') ?? 512);
  const which = (params.get('store') ?? 'both').toLowerCase();
  progress('loading photo');
  const photo = await loadPhoto();
  const monitor = new Monitor();
  const results: Result[] = [];
  if (which === 'a' || which === 'both') results.push(await phaseA(photo, count, budgetMb, monitor));
  if (which === 'b' || which === 'both') results.push(await phaseB(photo, count, budgetMb, monitor));
  // `?store=none` measures only this: it is fast and independent of the stores.
  const readback = await measureReadback(photo);
  return {
    readback,
    machine: { userAgent: navigator.userAgent, deviceMemory: (navigator as unknown as { deviceMemory?: number }).deviceMemory ?? null, hardwareConcurrency: navigator.hardwareConcurrency },
    photo: { path: PHOTO, width: photo.w, height: photo.h },
    workload: { tiles: count, tileBytes: TILE_BYTES, budgetMb, rewriteShare: 0.1, readOrder: 'seeded Fisher-Yates' },
    results,
  };
}

const output = document.querySelector('#result')!;
try {
  const data = await run();
  output.textContent = `DONE ${JSON.stringify(data)}`;
} catch (error) {
  output.textContent = `FAIL ${(error as Error)?.stack ?? error}`;
}
