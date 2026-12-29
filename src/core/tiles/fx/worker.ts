// The warm and cold tile tiers, in a worker, in WASM, on OPFS.
//
// M2 of docs/wasm-tile-store-architecture.md. `residency.ts` sends the RGBA of a
// tile that is leaving RAM here instead of deflating it; reading a tile back
// asks for the same bytes. The store's own tiers (raw → LZ4 → OPFS) do the rest,
// so the JS side no longer deflates tiles or talks to the scratch file.
//
// Why a worker: `createSyncAccessHandle` only exists in one. Why `pump`: the
// wasm build has no threads, so the trimming the native store runs on a thread
// runs here between messages — the same `pump(budget_ms)` the M1 bench drives.
// Not pumping after a read is what ran wasm32 out of memory in M1.
import { FxTiles } from './glue';
import type { AlphaBox } from '../alphaBox';
import { CompressionPool } from './compressPool';
import { DecodeAhead, DecodeLanes } from './decodeAhead';
import { KernelPool, type KernelId, type KernelJob } from './kernelPool';
import { TileMinis } from './minis';
import { PACKED_META, type PackedTiles } from './packed';
import { DeferredScheduler, type JobPriority } from './scheduler';
import type { CoverageSnapshot } from '../../brush-coverage';
import { FxRegions, type GaussianRegionRequest } from './regions';
import { EngineRuntime } from '../../../gpu/engineRuntime';
import type { EngineRequest } from '../../../gpu/engineClient';
import type { RawTileSource } from '../../../gpu/storeUpload';

declare function postMessage(message: unknown, transfer?: Transferable[]): void;

interface SyncFile {
  read(data: Uint8Array, options: { at: number }): number;
  write(data: Uint8Array, options: { at: number }): number;
  getSize(): number;
  flush(): void;
  close(): void;
}

interface Request {
  id: number;
  op: 'init' | 'put' | 'putBatch' | 'putPacked' | 'get' | 'evict' | 'pump' | 'stats' | 'close' | 'blend' | 'commit' | 'gaussianRegion' | 'engine' | 'engineReset' | 'decoder' | 'readPort' | 'closeReadPort' | 'minis' | 'kernel' | 'defer' | 'deferReach' | 'deferPriority' | 'schedulerNote';
  batchBytes?: ArrayBuffer[];
  batchDims?: [number, number][];
  /** `putPacked`: see packed.ts. */
  packed?: PackedTiles;
  deferSpec?: {
    kernel: KernelId;
    params: number[] | ArrayBuffer;
    halo: number;
    lockAlpha?: boolean;
    tileIds: Uint32Array;
    srcWasmIds: Int32Array;
    srcSolids: Uint32Array;
    hasSolid: Uint8Array;
    widths: Uint16Array;
    heights: Uint16Array;
    priority: JobPriority;
  };
  deferReachSpec?: {
    kernel: KernelId;
    params: number[] | ArrayBuffer;
    halo: number;
    lockAlpha?: boolean;
    priority: JobPriority;
    items: {
      tileId: number;
      w: number;
      h: number;
      blockW: number;
      blockH: number;
      cropX: number;
      cropY: number;
      fill: number;
      inputs: { wasmId: number; solid: number; hasSolid: number; dx: number; dy: number; w: number; h: number }[];
    }[];
  };
  deferTileIds?: number[];
  deferPriority?: JobPriority;
  activeGesture?: boolean;
  wake?: boolean;
  kernelJobs?: {
    kernel: KernelId;
    params: number[] | ArrayBuffer;
    srcWasmId?: number;
    srcSolid?: number;
    srcBytes?: ArrayBuffer;
    blockW: number;
    blockH: number;
    cropX: number;
    cropY: number;
    w: number;
    h: number;
    coverage?: ArrayBuffer;
    origWasmId?: number;
    origSolid?: number;
    lockAlpha?: boolean;
  }[];
  level?: 1 | 2;
  width?: number;
  height?: number;
  widths?: number[];
  heights?: number[];
  trace?: boolean;
  port?: MessagePort;
  sharedBuffer?: SharedArrayBuffer;
  sharedSlots?: number;
  readPortId?: number;
  engine?: EngineRequest;
  session?: number;
  region?: GaussianRegionRequest;
  hotMb?: number;
  warmMb?: number;
  compressionWorkers?: number;
  /** Diagnostic accumulation before an explicitly measured drain. */
  deferPump?:boolean;
  drain?:boolean;
  scratchMb?: number;
  bytes?: ArrayBuffer;
  /** `blend`: one coverage byte per pixel, `maskW * maskH` of them. */
  mask?: ArrayBuffer;
  coverage?: CoverageSnapshot;
  /** The coverage buffers were transferred: send them back for reuse. */
  returnCoverage?: boolean;
  maskW?: number;
  maskH?: number;
  ox?: number;
  oy?: number;
  color?: number;
  alpha?: number;
  /** `blend`: 0 source-over, 1 destination-out. */
  mode?: number;
  /** `blend`: `[x0, y0, x1, y1]` in tile space, or absent for the whole tile. */
  clip?: [number, number, number, number];
  /** `commit`: the mask's top-left corner in **layer** space. */
  maskX?: number;
  maskY?: number;
  /**
   * `commit`: the tiles one stroke touched, with their top-left corner in layer
   * space. `wasmId` is -1 for a tile the store does not hold yet, in which case
   * `bytes` carries its current pixels; the store returns a new tile either way.
   */
  tiles?: CommitTile[];
  wasmId?: number;
  wasmIds?: number[];
  /** Where to fetch the module. Passed in because the app bundles this worker
   *  inline (a blob URL), where `import.meta.url` cannot resolve a sibling file. */
  wasmUrl?: string;
}

interface CommitTile {
  wasmId: number;
  bytes?: ArrayBuffer;
  x: number;
  y: number;
  w?: number;
  h?: number;
}

/** One pump slice, in milliseconds: the worker must answer messages between slices. */
const SLICE_MS = 3;

const api = { current: null as FxTiles | null };
let store = 0;
let writePtr = 0;
let readPtr = 0;
let mini4Ptr = 0;
let mini16Ptr = 0;
let miniMetaPtr = 0;
const minis = new TileMinis(128);
const scheduler = new DeferredScheduler();
interface WorkerRecipe {
  tileId: number;
  kernel: KernelId;
  params: number[] | ArrayBuffer;
  halo: number;
  lockAlpha?: boolean;
  srcWasmId: number;
  srcSolid: number;
  hasSolid: boolean;
  w: number;
  h: number;
  reach?: {
    blockW: number;
    blockH: number;
    cropX: number;
    cropY: number;
    fill: number;
    inputs: { wasmId: number; solid: number; hasSolid: number; dx: number; dy: number; w: number; h: number }[];
  };
}
const deferredRecipes = new Map<number, WorkerRecipe>();
let deferredBatchOut: { tileId: number; wasmId?: number; solid?: number; alphaBox: AlphaBox | null }[] = [];
let deferredFlushTimer: ReturnType<typeof setTimeout> | undefined;

function emitDeferredResult(item: { tileId: number; wasmId?: number; solid?: number; alphaBox: AlphaBox | null }): void {
  deferredBatchOut.push(item);
  if (deferredFlushTimer !== undefined) return;
  deferredFlushTimer = setTimeout(() => {
    deferredFlushTimer = undefined;
    if (!deferredBatchOut.length) return;
    const results = deferredBatchOut;
    deferredBatchOut = [];
    postMessage({ op: 'deferredDone', results });
  }, 16);
}

/** One pool, created once: jobs that arrive while it starts wait for the same one. */
function kernels(): Promise<KernelPool> {
  return kernelPoolStarting ??= KernelPool.create(kernelWasmUrl).then(pool => {
    if (closing) { pool.dispose(); throw new Error('Tile store closed'); }
    return kernelPool = pool;
  }).catch((error: unknown) => { kernelPoolStarting = null; throw error; });
}

async function runWorkerRecipe(rec: WorkerRecipe): Promise<void> {
  // Whatever happens, the recipe is spent. A tile whose source is gone, or whose
  // kernel failed, is computed by the main thread when something asks for it.
  try { await computeWorkerRecipe(rec); }
  finally { if (deferredRecipes.get(rec.tileId) === rec) deferredRecipes.delete(rec.tileId); }
}

async function computeWorkerRecipe(rec: WorkerRecipe): Promise<void> {
  if (!store || closing) return;
  const pool = await kernels();
  if (!store || closing) return;
  const tiles = api.current!;
  let input: ArrayBuffer;
  let blockW = rec.w, blockH = rec.h, cropX = 0, cropY = 0;
  if (rec.reach) {
    const r = rec.reach;
    blockW = r.blockW; blockH = r.blockH; cropX = r.cropX; cropY = r.cropY;
    const block = new Uint8Array(blockW * blockH * 4);
    const fr = r.fill & 255, fg = (r.fill >>> 8) & 255, fb = (r.fill >>> 16) & 255, fa = (r.fill >>> 24) & 255;
    if (fa) for (let i = 0; i < block.length; i += 4) { block[i] = fr; block[i + 1] = fg; block[i + 2] = fb; block[i + 3] = fa; }
    for (const inp of r.inputs) {
      const sx0 = Math.max(0, -inp.dx), sy0 = Math.max(0, -inp.dy);
      const dx0 = Math.max(0, inp.dx), dy0 = Math.max(0, inp.dy);
      const cw = Math.min(inp.w - sx0, blockW - dx0), ch = Math.min(inp.h - sy0, blockH - dy0);
      if (cw <= 0 || ch <= 0) continue;
      if (inp.hasSolid) {
        const sr = inp.solid & 255, sg = (inp.solid >>> 8) & 255, sb = (inp.solid >>> 16) & 255, sa = (inp.solid >>> 24) & 255;
        for (let y = 0; y < ch; y++) {
          let p = ((dy0 + y) * blockW + dx0) * 4;
          for (let x = 0; x < cw; x++, p += 4) { block[p] = sr; block[p + 1] = sg; block[p + 2] = sb; block[p + 3] = sa; }
        }
      } else if (inp.wasmId >= 0) {
        const n = tiles.getStreaming(store, inp.wasmId, readPtr);
        if (n !== FxTiles.TILE_BYTES) return;
        const view = tiles.view(readPtr, FxTiles.TILE_BYTES);
        for (let y = 0; y < ch; y++) {
          const srcOff = ((sy0 + y) * 256 + sx0) * 4;
          const dstOff = ((dy0 + y) * blockW + dx0) * 4;
          block.set(view.subarray(srcOff, srcOff + cw * 4), dstOff);
        }
      }
    }
    input = block.buffer;
  } else if (rec.hasSolid) {
    const buf = new Uint8Array(rec.w * rec.h * 4);
    const r = rec.srcSolid & 255, g = (rec.srcSolid >>> 8) & 255, b = (rec.srcSolid >>> 16) & 255, a = (rec.srcSolid >>> 24) & 255;
    if (a) for (let i = 0; i < buf.length; i += 4) { buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a; }
    input = buf.buffer;
  } else {
    const n = tiles.getStreaming(store, rec.srcWasmId, readPtr);
    if (n !== FxTiles.TILE_BYTES) return;
    if (rec.w === 256 && rec.h === 256) {
      input = tiles.view(readPtr, FxTiles.TILE_BYTES).slice().buffer;
    } else {
      const tight = new Uint8Array(rec.w * rec.h * 4);
      const view = tiles.view(readPtr, FxTiles.TILE_BYTES);
      for (let y = 0; y < rec.h; y++) tight.set(view.subarray(y * 256 * 4, y * 256 * 4 + rec.w * 4), y * rec.w * 4);
      input = tight.buffer;
    }
  }
  const job: KernelJob = {
    kernel: rec.kernel, params: rec.params instanceof ArrayBuffer ? rec.params.slice(0) : rec.params,
    input, blockW, blockH, cropX, cropY, w: rec.w, h: rec.h,
    lockAlpha: rec.lockAlpha,
  };
  const res = await pool.run(job);
  if (res.solid !== undefined) {
    emitDeferredResult({ tileId: rec.tileId, solid: res.solid, alphaBox: res.alphaBox });
    return;
  }
  if (!res.rgba || !store || closing) return;
  tiles.view(writePtr, FxTiles.TILE_BYTES).set(new Uint8Array(res.rgba));
  const wasmId = tiles.put(store, writePtr);
  if (wasmId < 0) return;
  minis.put(wasmId, rec.w, rec.h, new Uint8Array(res.m4), new Uint8Array(res.m16));
  schedulePump();
  emitDeferredResult({ tileId: rec.tileId, wasmId, alphaBox: res.alphaBox });
}

function buildMini(wasmId: number, srcPtr: number, w = 256, h = 256): { solid?: number; alphaBox: AlphaBox | null } {
  const tiles = api.current!;
  const mw = Math.ceil(w / 4), mh = Math.ceil(h / 4);
  const nw = Math.ceil(mw / 4), nh = Math.ceil(mh / 4);
  const rc = tiles.mini(srcPtr, 256, w, h, mini4Ptr, mini16Ptr, miniMetaPtr);
  if (rc !== 0) return { alphaBox: null };
  const meta = new Int32Array(tiles.memory.buffer, miniMetaPtr, 6);
  const solid = meta[0] === 1 ? (meta[1]! >>> 0) : undefined;
  const box: AlphaBox | null = meta[2]! >= 0 ? { x0: meta[2]!, y0: meta[3]!, x1: meta[4]!, y1: meta[5]! } : null;
  minis.put(wasmId, w, h, tiles.view(mini4Ptr, mw * mh * 4), tiles.view(mini16Ptr, nw * nh * 4));
  return { ...(solid !== undefined ? { solid } : {}), alphaBox: box };
}

function getOrBuildMini(wasmId: number, level: 1 | 2, w = 256, h = 256): { bytes: Uint8Array; w: number; h: number } | undefined {
  let entry = minis.get(wasmId);
  if (!entry || (level === 1 && !entry.m4)) {
    const tiles = api.current!;
    const n = tiles.getStreaming(store, wasmId, readPtr);
    if (n !== FxTiles.TILE_BYTES) return undefined;
    buildMini(wasmId, readPtr, entry?.w ?? w, entry?.h ?? h);
    entry = minis.get(wasmId);
  }
  if (!entry) return undefined;
  const mw = Math.ceil(entry.w / 4), mh = Math.ceil(entry.h / 4);
  if (level === 1 && entry.m4) return { bytes: entry.m4, w: mw, h: mh };
  return { bytes: entry.m16, w: Math.ceil(mw / 4), h: Math.ceil(mh / 4) };
}
/** Scratch for one coverage mask, grown to the largest mask seen and kept. */
const MASK_BYTES = 256 * 256;
let maskPtr = 0;
let maskCapacity = 0;
/** Four `i32`s for the clip rectangle (`fx_blend_mask` reads them directly). */
let clipPtr = 0;
let file: SyncFile | null = null;
let fileHandle: FileSystemFileHandle | null = null;
let fileName = '';
let peakWasm = 0;
let regions: FxRegions | undefined;
let coveragePtr = 0, depthPtr = 0, coverageTilesPtr = 0;
const engines = new Map<number, { runtime: EngineRuntime; retained: Set<number>; ahead: DecodeAhead; uploads: number; bytes: number }>();
let uploadPtr = 0;
const decodeLanes = new DecodeLanes();
let decodersAsked = false, packedTiles = 0;
/** Ask the page for the unpacking workers, once there is enough to unpack. */
function askDecoders(): void {
  if (decodersAsked) return;
  decodersAsked = true;
  (globalThis as unknown as { postMessage(m: unknown): void }).postMessage({ op: 'needDecoders' });
}
let hotLimit = 0, warmLimit = 0;
let pumpTimer: ReturnType<typeof setTimeout> | undefined;
let compressionPool:CompressionPool|null=null,compressionBusy:Promise<number>|null=null;
let compressionPoolStarting: Promise<void> | null = null;
let compressionWorkerCount = 0;
let kernelPool: KernelPool | null = null;
let kernelPoolStarting: Promise<KernelPool> | null = null;
let kernelWasmUrl = '';
let compressionIdsPtr=0,compressionBlockPtr=0,closing=false;
const COMPRESSION_CAP=FxTiles.TILE_BYTES+4096;
let parallelJobs=0,parallelBatches=0,parallelCancelled=0,parallelFallbacks=0,parallelWorkerMs=0;
let deferPump=false;

async function compressionBatch():Promise<number>{
  const pool=compressionPool,tiles=api.current!;
  if(!pool||closing||!store)return 0;
  const handle=store,count=tiles.compressionBegin(handle,compressionIdsPtr,Math.min(16,pool.size*4));
  if(!count)return 0;
  const ids=Array.from(new Uint32Array(tiles.memory.buffer,compressionIdsPtr,count));
  parallelBatches++;
  // Read before launching so every worker receives an immutable detached copy.
  try{
    const jobs=ids.map(ticket=>{
      const n=tiles.compressionRead(handle,ticket,readPtr,FxTiles.TILE_BYTES);
      if(n!==FxTiles.TILE_BYTES)throw Error('Compression ticket lost its pixels');
      return tiles.view(readPtr,n).slice().buffer;
    });
    const replies=await pool.compressJobs(jobs);
    for(let i=0;i<ids.length;i++){
      const reply=replies[i]!;
        const bytes=new Uint8Array(reply.bytes);
        if(bytes.length>COMPRESSION_CAP)throw Error('Oversized compression result');
        tiles.view(compressionBlockPtr,bytes.length).set(bytes);
        const installed=tiles.compressionFinish(handle,ids[i]!,compressionBlockPtr,bytes.length);
        if(installed===1)parallelJobs++;else parallelCancelled++;
        parallelWorkerMs+=reply.ms;
    }
    return count;
  }catch(error){
    parallelFallbacks++;console.warn('Parallel tile compression declined; using serial pump',error);
    pool.dispose();if(compressionPool===pool)compressionPool=null;
    return 0;
  }finally{
    // Already published tickets return -1. Every other ticket drops its pins.
    for(const id of ids)tiles.compressionFinish(handle,id,0,0);
  }
}

async function runCompressionBatch():Promise<number>{
  if(compressionBusy)return compressionBusy;
  const pending=compressionBatch();compressionBusy=pending;
  try{return await pending;}finally{if(compressionBusy===pending)compressionBusy=null;}
}
const readPorts = new Map<number,MessagePort>();

function attachReadPort(id: number, port: MessagePort): void {
  readPorts.get(id)?.close(); readPorts.set(id, port);
  port.onmessage = (event: MessageEvent<{id:number;wasmId:number;trace?:boolean}>) => {
    const {id,wasmId,trace} = event.data;
    const started = trace ? performance.now() : 0;
    try {
      if (!store) throw new Error('Tile store closed');
      const reply = get({op:'get',id,wasmId}) as {bytes:ArrayBuffer};
      const workerTiming = trace ? { name: 'store get worker task', startTimeOriginMs: performance.timeOrigin + started, durationMs: performance.now() - started } : undefined;
      port.postMessage({id,...reply,...(workerTiming ? {workerTiming} : {})},[reply.bytes]);
    } catch(error) {
      const workerTiming = trace ? { name: 'store get worker task', startTimeOriginMs: performance.timeOrigin + started, durationMs: performance.now() - started } : undefined;
      port.postMessage({id,error:String(error),...(workerTiming ? {workerTiming} : {})});
    }
  };
  port.start();
}

/** Finish compression/spill after acknowledging an edit, in bounded worker
 * slices. A quiet worker must also settle its budget; no next put is required.
 */
function schedulePump(): void {
  if (pumpTimer !== undefined || !store || closing || deferPump) return;
  pumpTimer = setTimeout(() => {
    pumpTimer = undefined;
    if (!store) return;
    void(async()=>{
      if(!compressionPool&&compressionWorkerCount>0&&!compressionPoolStarting){
        const statsNow=api.current!.stats(store);
        if(statsNow.hotBytes>hotLimit*.5){
          compressionPoolStarting=CompressionPool.create(compressionWorkerCount,kernelWasmUrl)
            .then(p=>{if(!closing&&store)compressionPool=p;else p.dispose();})
            .catch(error=>{parallelFallbacks++;/* Not again: every pump started a new set of workers that failed the same way. */compressionWorkerCount=0;console.warn('Parallel compression initialization failed; serial pump retained',error);})
            .finally(()=>{compressionPoolStarting=null;});
        }
      }
      let jobs=0;
      if(compressionPool&&!compressionBusy){
        jobs=await runCompressionBatch();
      }
      if(!store||closing)return;
      const moved = pump();
      const stats = api.current!.stats(store);
      if ((jobs>0||moved>0) && (stats.hotBytes > hotLimit*.9 || stats.warmBytes > warmLimit)) schedulePump();
    })();
  }, 0);
}

async function engine(request: Request): Promise<unknown> {
  // Somebody is looking at frames: tiles nobody sees wait for a quiet moment.
  scheduler.noteInput();
  const session = request.session ?? 0, job = request.engine!;
  let entry = engines.get(session);
  if (!entry) {
    const retained = new Set<number>();
    const source: RawTileSource = async tile => {
      if (tile.wasmId === undefined) return undefined;
      const n = api.current!.getStreaming(store, tile.wasmId, readPtr);
      if (n !== FxTiles.TILE_BYTES) throw new Error(`GPU source tile ${tile.wasmId}: ${api.current!.lastError(store)}`);
      // CPU/style fallbacks can request several tiles concurrently. Each
      // promise needs its own bytes; the next read reuses readPtr. Native GPU
      // upload below consumes its linear-memory view synchronously instead.
      return api.current!.view(readPtr, n).slice();
    };
    const ahead = new DecodeAhead(decodeLanes, id => {
      if (!store) return null;
      const n = api.current!.getPacked(store, id, compressionBlockPtr, COMPRESSION_CAP);
      return n > 0 ? api.current!.view(compressionBlockPtr, n).slice() : null;
    });
    source.ahead = tiles => {
      const ids = tiles.flatMap(t => t.wasmId === undefined ? [] : [t.wasmId]);
      if (ids.length >= 32) askDecoders();
      ahead.plan(ids);
    };
    source.soon = tiles => { if (decodeLanes.size) ahead.soon(tiles.flatMap(t => t.wasmId === undefined ? [] : [t.wasmId])); };
    let slabUploadCopy: Uint8Array<ArrayBuffer> | null = null;
    source.upload = async (device, texture, page, tile) => {
      if (tile.wasmId === undefined) return false;
      const early = await ahead.take(tile.wasmId);
      if (early) {
        // Snapshot shared slab bytes into a reusable non-shared staging buffer before freeing the
        // SharedTileSlab slot so concurrent decode workers can never overwrite bytes in flight.
        let src: Uint8Array<ArrayBuffer>;
        if (typeof SharedArrayBuffer !== 'undefined' && early.bytes.buffer instanceof SharedArrayBuffer) {
          if (!slabUploadCopy || slabUploadCopy.byteLength < early.bytes.byteLength) {
            slabUploadCopy = new Uint8Array(early.bytes.byteLength);
          }
          slabUploadCopy.set(early.bytes);
          early.release();
          src = slabUploadCopy.subarray(0, early.bytes.byteLength);
        } else {
          src = early.bytes as Uint8Array<ArrayBuffer>;
        }
        device.queue.writeTexture({ texture, origin: [(page % 2) * 256, (Math.floor(page / 2) % 2) * 256, Math.floor(page / 4)] },
          src, { bytesPerRow: 1024, rowsPerImage: 256 }, [tile.width, tile.height]);
        if (src === early.bytes) early.release();
        const current = engines.get(session); if (current) { current.uploads++; current.bytes += tile.width * tile.height * 4; }
        return true;
      }
      uploadPtr ||= api.current!.alloc(FxTiles.TILE_BYTES);
      const n = api.current!.getPremultiplied(store, tile.wasmId, uploadPtr);
      if (n !== FxTiles.TILE_BYTES) throw new Error(`GPU upload tile ${tile.wasmId}: ${api.current!.lastError(store)}`);
      // writeTexture snapshots its input synchronously. The only premultiplication
      // buffer lives in WASM; authoritative tile bytes remain straight RGBA.
      device.queue.writeTexture({ texture, origin: [(page % 2) * 256, (Math.floor(page / 2) % 2) * 256, Math.floor(page / 4)] },
        api.current!.view(uploadPtr, n), { bytesPerRow: 1024, rowsPerImage: 256 }, [tile.width, tile.height]);
      const current = engines.get(session); if (current) { current.uploads++; current.bytes += tile.width * tile.height * 4; }
      return true;
    };
    source.mini = async (tile, level) => {
      if (tile.wasmId === undefined) return undefined;
      return getOrBuildMini(tile.wasmId, level, tile.width, tile.height);
    };
    entry = { retained, ahead, uploads: 0, bytes: 0, runtime: new EngineRuntime({ rawTile: source,
      releaseTile: tile => { if (tile.wasmId !== undefined && retained.delete(tile.wasmId)) { minis.delete(tile.wasmId); api.current!.evict(store, tile.wasmId); } },
    }) };
    engines.set(session, entry);
  }
  // Acquire independent native references before awaiting GPU work, so main
  // thread tile finalization cannot free scene inputs while they are displayed.
  const acquired: number[] = [];
  let handed = false;
  try {
    const hold = <T extends { storeId?: number }>(tile: T): T => {
      if (tile.storeId === undefined) return tile;
      const id = api.current!.retain(store, tile.storeId);
      if (id < 0) throw new Error(`cannot retain scene tile ${tile.storeId}`);
      minis.alias(tile.storeId, id);
      acquired.push(id); entry!.retained.add(id);
      return { ...tile, storeId: id };
    };
    const copied = { ...job, tiles: job.tiles?.map(hold), swaps: job.swaps?.map(hold) };
    handed = true;
    const result = await entry.runtime.handle(copied);
    result.stats = { ...result.stats, wasmDirectUploads: entry.uploads, wasmUploadBytes: entry.bytes, wasmSceneHandles: entry.retained.size };
    return { engine: result };
  } catch (error) {
    // The runtime refused the scene after the handles were taken (or a reset
    // disposed it while this job was queued). It only releases what it adopted,
    // so the session is dropped and the rest of `retained` is freed here; a
    // reset that already removed the entry owns the same cleanup.
    if (engines.get(session) === entry) {
      engines.delete(session);
      try { await entry.runtime.dispose(); } catch { /* the original error wins */ }
      dropRetained(entry);
    }
    throw error;
  } finally {
    if (!handed) for (const id of acquired) { entry.retained.delete(id); api.current!.evict(store, id); }
  }
}

/** Free the store handles a session still holds after its runtime let go. */
function dropRetained(entry: { retained: Set<number>; ahead: DecodeAhead }): void {
  entry.ahead.clear();
  for (const id of entry.retained) { minis.delete(id); api.current!.evict(store, id); }
  entry.retained.clear();
}

async function resetEngine(session: number): Promise<void> {
  const entry = engines.get(session);
  if (!entry) return;
  engines.delete(session);
  try { await entry.runtime.dispose(); } finally { dropRetained(entry); }
}

const io = {
  readAt(ptr: number, length: number, offset: number): number {
    if (!file || !api.current) return -1;
    const buffer = api.current.view(ptr, length);
    let done = 0;
    while (done < length) {
      const n = file.read(buffer.subarray(done), { at: offset + done });
      if (n <= 0) break;
      done += n;
    }
    return done;
  },
  writeAt(ptr: number, length: number, offset: number): number {
    if (!file || !api.current) return -1;
    const buffer = api.current.view(ptr, length);
    let done = 0;
    while (done < length) {
      const n = file.write(buffer.subarray(done), { at: offset + done });
      if (n <= 0) break;
      done += n;
    }
    return done;
  },
  flush(): number {
    if (!file) return -1;
    file.flush();
    return 0;
  },
  size(): number {
    return file ? file.getSize() : -1;
  },
  nowMs: (): number => performance.now(),
  log(message: string): void {
    console.warn(`[tiles] ${message}`);
  },
};

async function init(request: Request): Promise<unknown> {
  if (store) return { already: true };
  const url = request.wasmUrl ?? new URL('./fx_tiles.wasm', import.meta.url);
  // Run OPFS open, WASM compile/instantiate, and storage estimate in parallel instead of serially.
  const [opfs, loadedApi, estimate] = await Promise.all([
    (async () => {
      const root = await navigator.storage.getDirectory();
      // Reap orphaned fx-tiles-*.bin files left by closed/crashed sessions.
      if (navigator.locks) {
        try {
          for await (const [existing] of (root as FileSystemDirectoryHandle & { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
            if (!existing.startsWith('fx-tiles-') || !existing.endsWith('.bin')) continue;
            await navigator.locks.request(`lossy-${existing}`, { ifAvailable: true }, async (lock) => {
              if (lock) await root.removeEntry(existing).catch(() => {});
            });
          }
        } catch {}
      }
      const name = `fx-tiles-${crypto.randomUUID()}.bin`;
      if (navigator.locks) {
        await new Promise<void>((resolve) => {
          void navigator.locks.request(`lossy-${name}`, async () => {
            resolve();
            await new Promise(() => {});
          }).catch(() => resolve());
        });
      }
      const handle = await root.getFileHandle(name, { create: true });
      const sync = await (handle as unknown as { createSyncAccessHandle(): Promise<SyncFile> }).createSyncAccessHandle();
      return { name, handle, sync };
    })(),
    FxTiles.load(url, io),
    navigator.storage.estimate(),
  ]);
  fileName = opfs.name;
  fileHandle = opfs.handle;
  file = opfs.sync;
  api.current = loadedApi;
  const quota = estimate.quota ?? 0;
  api.current.setStorageEstimate(Math.max(0, quota - (estimate.usage ?? 0)), quota);
  writePtr = api.current.alloc(FxTiles.TILE_BYTES);
  packedPtr = packedBytes = 0;
  readPtr = api.current.alloc(FxTiles.TILE_BYTES);
  mini4Ptr = api.current.alloc(64 * 64 * 4);
  mini16Ptr = api.current.alloc(16 * 16 * 4);
  miniMetaPtr = api.current.alloc(6 * 4);
  maskPtr = api.current.alloc(MASK_BYTES);
  maskCapacity = MASK_BYTES;
  clipPtr = api.current.alloc(16);
  compressionIdsPtr=api.current.alloc(16*4);
  compressionBlockPtr=api.current.alloc(COMPRESSION_CAP);
  hotLimit = (request.hotMb ?? 64) * 1048576; warmLimit = (request.warmMb ?? 192) * 1048576;
  store = api.current.newStore(request.hotMb ?? 64, request.warmMb ?? 192, request.scratchMb ?? 2048);
  closing=false;
  deferPump=!!request.deferPump;
  kernelWasmUrl = typeof url === 'string' ? url : url.href;
  // Defer CompressionPool worker creation until RAM actually approaches hotLimit (zero startup lag).
  compressionWorkerCount = request.compressionWorkers ?? 0;
  peakWasm = api.current.memory.buffer.byteLength;
  return { store: true, quota };
}

/** Trim a slice and keep the growth-only memory figure up to date. */
function pump(budgetMs = SLICE_MS): number {
  const moved = compressionPool?api.current!.pumpWarm(store,budgetMs):api.current!.pump(store, budgetMs);
  peakWasm = Math.max(peakWasm, api.current!.memory.buffer.byteLength);
  return moved;
}

function put(request: Request): unknown {
  const tiles = api.current!;
  const source = new Uint8Array(request.bytes!);
  if (source.length !== FxTiles.TILE_BYTES) throw new Error(`tile is ${source.length} bytes`);
  tiles.view(writePtr, FxTiles.TILE_BYTES).set(source);
  const wasmId = tiles.put(store, writePtr);
  if (wasmId < 0) throw new Error(`fx_put: ${tiles.lastError(store)}`);
  const meta = buildMini(wasmId, writePtr, request.width ?? 256, request.height ?? 256);
  if(!deferPump)pump();
  schedulePump();
  return { wasmId, ...meta };
}

function putBatch(request: Request): unknown {
  const tiles = api.current!;
  const list = request.batchBytes ?? [];
  const dims = request.batchDims;
  const ids = new Array<number>(list.length);
  const boxes = new Array<AlphaBox | null | undefined>(list.length);
  const solids = new Array<number | undefined>(list.length);
  try {
  for (let i = 0; i < list.length; i++) {
    const source = new Uint8Array(list[i]!);
    if (source.length !== FxTiles.TILE_BYTES) throw new Error(`tile is ${source.length} bytes`);
    const at = tiles.tileBuffer();
    if (!at) throw new Error('tile store is out of memory');
    tiles.view(at, FxTiles.TILE_BYTES).set(source);
    const wasmId = tiles.putBuffer(store, at);
    if (wasmId < 0) throw new Error(`fx_put: ${tiles.lastError(store)}`);
    const d = dims?.[i];
    // Nothing trims the store before pump() below: the pixels are still there.
    const meta = buildMini(wasmId, at, d ? d[0] : 256, d ? d[1] : 256);
    ids[i] = wasmId;
    boxes[i] = meta.alphaBox;
    solids[i] = meta.solid;
  }
  } catch (error) {
    // The caller falls back to one put per tile: these would never be freed.
    for (const id of ids) if (id !== undefined) { minis.delete(id); tiles.evict(store, id); }
    throw error;
  }
  if (!deferPump) pump();
  schedulePump();
  return { ids, boxes, solids };
}

/** Where a packed batch is put down, kept from one to the next. */
let packedPtr = 0, packedBytes = 0;
/**
 * A batch the codec workers have already packed and reduced: this thread, which
 * also draws, only files it.
 */
function putPacked(request: Request): unknown {
  // A large file is being opened: have them running before the first zoom asks for its tiles.
  packedTiles += request.batchDims?.length ?? 0;
  if (packedTiles > 1024) askDecoders();
  const tiles = api.current!, { bytes, meta } = request.packed!, dims = request.batchDims!;
  const source = new Uint8Array(bytes), at = new Int32Array(meta), n = dims.length;
  if (at.length !== n * PACKED_META) throw new Error('Packed tiles lost their table');
  const ids: number[] = [], boxes: (AlphaBox | null)[] = [], solids: (number | undefined)[] = [];
  if (packedBytes < bytes.byteLength) {
    if (packedPtr) tiles.free(packedPtr, packedBytes);
    packedBytes = 0; packedPtr = tiles.alloc(bytes.byteLength);
    if (!packedPtr) throw new Error('tile store is out of memory');
    packedBytes = bytes.byteLength;
  }
  const staging = packedPtr;
  // Pixels that come along are a head start, not a reason to go over budget:
  // a file of 10,000 layers brought 1.5 GB of them.
  let room = Math.floor((hotLimit * .9 - tiles.stats(store).hotBytes) / FxTiles.TILE_BYTES);
  try {
    tiles.view(staging, bytes.byteLength).set(source);
    for (let i = 0; i < n; i++) {
      const row = i * PACKED_META, from = at[row]!, length = at[row + 1]!, solid = at[row + 2]!, colour = at[row + 3]!, x0 = at[row + 4]!, y0 = at[row + 5]!, x1 = at[row + 6]!, y1 = at[row + 7]!, full = at[row + 8]!;
      // No room for its pixels: they are unpacked when they are wanted.
      const pixels = full < 0 || --room < 0 ? 0 : tiles.tileBuffer();
      if (pixels) tiles.view(pixels, FxTiles.TILE_BYTES).set(source.subarray(full, full + FxTiles.TILE_BYTES));
      const wasmId = tiles.putPacked(store, staging + from, length, pixels);
      if (wasmId < 0) throw new Error(`fx_put_packed: ${tiles.lastError(store)}`);
      ids.push(wasmId);
      const [w, h] = dims[i]!, mw = Math.ceil(w / 4), mh = Math.ceil(h / 4), m4 = from + length, m16 = m4 + mw * mh * 4;
      minis.put(wasmId, w, h, source.subarray(m4, m16), source.subarray(m16, m16 + Math.ceil(mw / 4) * Math.ceil(mh / 4) * 4));
      boxes.push(x0 >= 0 ? { x0, y0, x1, y1 } : null); solids.push(solid ? colour >>> 0 : undefined);
    }
  } catch (error) {
    for (const id of ids) { minis.delete(id); tiles.evict(store, id); }
    throw error;
  }
  if (!deferPump) pump();
  schedulePump();
  return { ids, boxes, solids };
}

/**
 * Composite a mask into a tile, in place in the store: no canvas, no codec.
 * Tiles are immutable, so this inserts a new one and leaves `wasmId` readable —
 * the caller decides when the old handle goes (undo keeps it).
 */
function blend(request: Request): unknown {
  const tiles = api.current!;
  const mask = new Uint8Array(request.mask!);
  const w = request.maskW!, h = request.maskH!;
  if (mask.length !== w * h) throw new Error(`mask is ${mask.length} bytes for ${w}x${h}`);
  if (mask.length > maskCapacity) {
    // Masks are cropped per tile by the caller, but a dab that overhangs its
    // tile arrives full size; grow once and keep the block.
    tiles.free(maskPtr, maskCapacity);
    maskCapacity = Math.max(mask.length, maskCapacity * 2);
    maskPtr = tiles.alloc(maskCapacity);
  }
  tiles.view(maskPtr, mask.length).set(mask);
  let clip = 0;
  if (request.clip) {
    new Int32Array(tiles.memory.buffer, clipPtr, 4).set(request.clip);
    clip = clipPtr;
  }
  const wasmId = tiles.blendMask(store, request.wasmId!, maskPtr, mask.length, w, h, request.ox!, request.oy!, request.color!, request.alpha!, request.mode ?? 0, clip);
  if (wasmId < 0) throw new Error(`fx_blend_mask(${request.wasmId}) returned ${wasmId}: ${tiles.lastError(store)}`);
  let meta: { solid?: number; alphaBox?: AlphaBox | null } = {};
  if (tiles.getStreaming(store, wasmId, readPtr) === FxTiles.TILE_BYTES) meta = buildMini(wasmId, readPtr, request.width ?? 256, request.height ?? 256);
  pump();
  return { wasmId, ...meta };
}

/**
 * One stroke's worth of mask composites, in one message: the mask is uploaded
 * once and each touched tile is blended from it. Without the batch every tile
 * would pay a mask copy and a message round trip, which at a stroke's ~20 tiles
 * is most of the latency the user feels on pointer-up.
 *
 * Returns one new tile id per input tile, in order. The old ones stay readable
 * (tiles are immutable) so the caller can keep them for undo.
 */
async function commit(request: Request): Promise<unknown> {
  const tiles = api.current!;
  const start = performance.now();
  const w = request.maskW!, h = request.maskH!;
  const length = w * h;
  if (!Number.isSafeInteger(length) || w < 1 || h < 1) throw new Error('invalid mask dimensions');
  const mask = request.coverage ? null : new Uint8Array(request.mask!);
  // The mask buffer is shared by every commit and blend: after handing the loop
  // back, another one may have written its own mask there.
  const loadMask = (): void => {
    if (!mask) return;
    if (length > maskCapacity) {
      tiles.free(maskPtr, maskCapacity);
      maskCapacity = Math.max(length, maskCapacity * 2);
      maskPtr = tiles.alloc(maskCapacity);
    }
    tiles.view(maskPtr, length).set(mask);
  };
  if (request.coverage) {
    if (!coveragePtr) {
      coveragePtr = tiles.alloc(16 * 4096 * 4);
      depthPtr = tiles.alloc(16 * 4096 * 4);
      coverageTilesPtr = tiles.alloc(16 * 4 * 4);
    }
    for (const sample of request.coverage.tiles) {
      if (sample.cov.length !== 4096 || sample.depth && sample.depth.length !== 4096) throw new Error('invalid coverage tile');
    }
  } else {
    if (mask!.length !== length) throw new Error(`mask is ${mask!.length} bytes for ${w}x${h}`);
    loadMask();
  }
  const maskMs = performance.now() - start;
  const blendStart = performance.now();
  const layerClip = request.clip;
  const ids: number[] = [];
  // The alpha box of each output tile, where it is free to know: a coverage
  // commit blends in place in this buffer, so the box is a scan of bytes that
  // are already here. The mask path writes into the store instead and leaves
  // its box to the reader.
  const boxes: (AlphaBox | null | undefined)[] = [];
  const solids: (number | undefined)[] = [];
  try {
  let stepped = 0;
  for (const tile of request.tiles ?? []) {
    // A frame asked for while this batch runs is answered between tiles: a
    // commit used to hold the worker for the whole batch, and the engine's
    // next frame waited 16 ms (p95 47) behind it before it even started. Each
    // tile is independent, so handing the loop back lets the queued engine
    // message run first.
    if (stepped++ % 4 === 3) {
      await new Promise<void>(resolve => { const ch = new MessageChannel(); ch.port1.onmessage = () => { ch.port1.close(); resolve(); }; ch.port2.postMessage(0); });
      if (!store || closing) throw new Error('Tile store closed');
      loadMask();
    }
    if (request.coverage) {
      if (tile.wasmId >= 0) {
        const count = tiles.getStreaming(store, tile.wasmId, writePtr);
        if (count !== FxTiles.TILE_BYTES) throw new Error(`fx_get_streaming(${tile.wasmId}) returned ${count}: ${tiles.lastError(store)}`);
      } else {
        if (!tile.bytes) throw new Error(`tile at ${tile.x},${tile.y} has no handle and no bytes`);
        if (tile.bytes.byteLength !== FxTiles.TILE_BYTES) throw new Error(`tile bytes are ${tile.bytes.byteLength}`);
        tiles.view(writePtr, FxTiles.TILE_BYTES).set(new Uint8Array(tile.bytes));
      }
      let clip = 0;
      if (layerClip) {
        new Int32Array(tiles.memory.buffer, clipPtr, 4).set([
          layerClip[0] - tile.x, layerClip[1] - tile.y, layerClip[2] - tile.x, layerClip[3] - tile.y,
        ]);
        clip = clipPtr;
      }
      const breakup = request.coverage.breakup;
      let coverageCount = 0;
      const metadata = new Int32Array(tiles.memory.buffer, coverageTilesPtr, 16 * 4);
      for (const sample of request.coverage.tiles) {
        const x = sample.tx * 64, y = sample.ty * 64;
        if (x >= tile.x + 256 || y >= tile.y + 256 || x + 64 <= tile.x || y + 64 <= tile.y) continue;
        if (coverageCount >= 16) throw new Error('coverage tile batch exceeded a destination tile');
        const slot = coverageCount++, byteOffset = slot * 4096 * 4;
        new Float32Array(tiles.memory.buffer, coveragePtr + byteOffset, 4096).set(sample.cov);
        if (sample.depth) new Float32Array(tiles.memory.buffer, depthPtr + byteOffset, 4096).set(sample.depth);
        metadata.set([x, y, coveragePtr + byteOffset, sample.depth ? depthPtr + byteOffset : 0], slot * 4);
      }
      const touched = coverageCount ? tiles.blendCoverage(writePtr, FxTiles.TILE_BYTES, tile.x, tile.y,
        coverageTilesPtr, coverageCount, request.color!, request.alpha!, request.mode ?? 0,
        clip, breakup?.amount ?? 0, breakup?.cell ?? 1) : 0;
      if (touched < 0) throw new Error(`coverage blend of tile at ${tile.x},${tile.y} failed`);
      // Before `put`: it may grow the store's memory, which would detach this view.
      const id = tiles.put(store, writePtr);
      if (id < 0) throw new Error(`coverage output at ${tile.x},${tile.y}: ${tiles.lastError(store)}`);
      const meta = buildMini(id, writePtr, tile.w ?? 256, tile.h ?? 256);
      ids.push(id); boxes.push(meta.alphaBox); solids.push(meta.solid);
      continue;
    }
    // The mask's top-left in tile space: what `fx_blend_mask` wants, since it
    // places mask pixel (0, 0) at tile (ox, oy).
    const ox = request.maskX! - tile.x;
    const oy = request.maskY! - tile.y;
    let clip = 0;
    if (layerClip) {
      new Int32Array(tiles.memory.buffer, clipPtr, 4).set([
        layerClip[0] - tile.x, layerClip[1] - tile.y, layerClip[2] - tile.x, layerClip[3] - tile.y,
      ]);
      clip = clipPtr;
    }
    let id: number;
    if (tile.wasmId >= 0) {
      id = tiles.blendMask(store, tile.wasmId, maskPtr, length, w, h, ox, oy, request.color!, request.alpha!, request.mode ?? 0, clip);
    } else {
      if (!tile.bytes) throw new Error(`tile at ${tile.x},${tile.y} has no handle and no bytes`);
      const source = new Uint8Array(tile.bytes);
      if (source.length !== FxTiles.TILE_BYTES) throw new Error(`tile bytes are ${source.length}`);
      tiles.view(writePtr, FxTiles.TILE_BYTES).set(source);
      id = tiles.blendMaskNew(store, writePtr, FxTiles.TILE_BYTES, maskPtr, length, w, h, ox, oy, request.color!, request.alpha!, request.mode ?? 0, clip);
    }
    if (id < 0) throw new Error(`blend of the tile at ${tile.x},${tile.y} returned ${id}: ${tiles.lastError(store)}`);
    if (tiles.getStreaming(store, id, readPtr) === FxTiles.TILE_BYTES) {
      const meta = buildMini(id, readPtr, tile.w ?? 256, tile.h ?? 256);
      ids.push(id); boxes.push(meta.alphaBox); solids.push(meta.solid);
    } else {
      ids.push(id); boxes.push(undefined); solids.push(undefined);
    }
  }
  } catch (error) {
    // A batch publishes only on success. Release partial results while keeping
    // every input handle alive for fallback or a retry.
    for (const id of ids) { minis.delete(id); if (store) tiles.evict(store, id); }
    throw error;
  }
  schedulePump();
  const coverageBuffers = request.returnCoverage && request.coverage
    ? [...new Set(request.coverage.tiles.flatMap(t => t.depth ? [t.cov.buffer, t.depth.buffer] : [t.cov.buffer]))] as ArrayBuffer[]
    : undefined;
  return { ids, boxes, solids, commitTiming: { maskMs, blendMs: performance.now() - blendStart }, coverageBuffers };
}

function get(request: Request): unknown {
  const tiles = api.current!;
  const n = tiles.get(store, request.wasmId!, readPtr, FxTiles.TILE_BYTES);
  if (n !== FxTiles.TILE_BYTES) throw new Error(`fx_get(${request.wasmId}) returned ${n}: ${tiles.lastError(store)}`);
  const copy = tiles.view(readPtr, n).slice();
  pump();
  schedulePump();
  return { bytes: copy.buffer };
}

function stats(): unknown {
  if (!store) return { store: 0 };
  peakWasm = Math.max(peakWasm, api.current!.memory.buffer.byteLength);
  return {
    stats: {...api.current!.stats(store),decodeWorkers:decodeLanes.size,decodedAhead:decodeLanes.decoded,sharedDecodedAhead:decodeLanes.sharedDecoded,readPorts:readPorts.size,parallelWorkers:compressionPool?.size??0,parallelJobs,parallelBatches,parallelCancelled,parallelFallbacks,parallelWorkerMs,parallelInFlight:compressionBusy?compressionPool?.size??0:0},
    scratchSize: api.current!.scratchSize(store),
    wasmBytes: api.current!.memory.buffer.byteLength,
    peakWasmBytes: peakWasm,
  };
}

async function close(): Promise<unknown> {
  closing=true;
  compressionPool?.dispose();
  if(compressionBusy)await compressionBusy;
  compressionPool=null;
  kernelPool?.dispose();
  kernelPool=null; kernelPoolStarting=null;
  scheduler.clear();
  deferredRecipes.clear();
  if (deferredFlushTimer !== undefined) { clearTimeout(deferredFlushTimer); deferredFlushTimer = undefined; }
  for (const port of readPorts.values()) port.close(); readPorts.clear();
  if (!store) return { closed: true };
  if (pumpTimer !== undefined) clearTimeout(pumpTimer); pumpTimer = undefined;
  for (const session of [...engines.keys()]) await resetEngine(session);
  regions?.dispose(); regions = undefined;
  minis.clear();
  api.current!.freeStore(store);
  store = 0;
  file?.close();
  file = null;
  if (fileHandle) {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(fileName).catch(() => {});
  }
  fileHandle = null;
  return { closed: true };
}

globalThis.onmessage = (event: MessageEvent<Request>) => {
  const request = event.data;
  const started = request.trace ? performance.now() : 0;
  void (async () => {
    try {
      let reply: unknown = {};
      if (request.op === 'init') reply = await init(request);
      else if (request.op === 'put') reply = put(request);
      else if (request.op === 'putBatch') reply = putBatch(request);
      else if (request.op === 'putPacked') reply = putPacked(request);
      else if (request.op === 'get') reply = get(request);
      else if (request.op === 'readPort') { if (!request.port || request.readPortId === undefined) throw new Error('Missing store read port or id'); attachReadPort(request.readPortId, request.port); }
      else if (request.op === 'decoder') { if (request.sharedBuffer && request.sharedSlots) decodeLanes.setSharedSlab(request.sharedBuffer, request.sharedSlots); if (request.port) decodeLanes.add(request.port); else decodeLanes.lost(); }
      else if (request.op === 'closeReadPort') { const port = readPorts.get(request.readPortId!); port?.close(); readPorts.delete(request.readPortId!); }
      else if (request.op === 'blend') reply = blend(request);
      else if (request.op === 'commit') reply = await commit(request);
      else if (request.op === 'gaussianRegion') reply = { region: (regions ??= new FxRegions(api.current!, store)).gaussian(request.region!) };
      else if (request.op === 'engine') reply = await engine(request);
      else if (request.op === 'engineReset') await resetEngine(request.session ?? 0);
      else if (request.op === 'defer') {
        const s = request.deferSpec;
        if (s) {
          for (let i = 0; i < s.tileIds.length; i++) {
            const tileId = s.tileIds[i]!;
            const rec: WorkerRecipe = {
              tileId, kernel: s.kernel, params: s.params, halo: s.halo, lockAlpha: s.lockAlpha,
              srcWasmId: s.srcWasmIds[i]!, srcSolid: s.srcSolids[i]!, hasSolid: s.hasSolid[i] === 1,
              w: s.widths[i]!, h: s.heights[i]!,
            };
            deferredRecipes.set(tileId, rec);
            scheduler.enqueue({ tileId, priority: s.priority, run: () => runWorkerRecipe(rec) });
          }
        }
        reply = { queued: request.deferSpec?.tileIds.length ?? 0 };
      }
      else if (request.op === 'deferReach') {
        const s = request.deferReachSpec;
        if (s) {
          for (const it of s.items) {
            const rec: WorkerRecipe = {
              tileId: it.tileId, kernel: s.kernel, params: s.params, halo: s.halo, lockAlpha: s.lockAlpha,
              srcWasmId: -1, srcSolid: it.fill, hasSolid: false, w: it.w, h: it.h,
              reach: { blockW: it.blockW, blockH: it.blockH, cropX: it.cropX, cropY: it.cropY, fill: it.fill, inputs: it.inputs },
            };
            deferredRecipes.set(it.tileId, rec);
            scheduler.enqueue({ tileId: it.tileId, priority: s.priority, run: () => runWorkerRecipe(rec) });
          }
        }
        reply = { queued: request.deferReachSpec?.items.length ?? 0 };
      }
      else if (request.op === 'deferPriority') {
        const prio = request.deferPriority ?? 1;
        for (const tileId of request.deferTileIds ?? []) {
          const rec = deferredRecipes.get(tileId);
          if (rec) scheduler.enqueue({ tileId, priority: prio, run: () => runWorkerRecipe(rec) });
        }
      }
      else if (request.op === 'schedulerNote') {
        if (request.wake) scheduler.wake();
        else scheduler.noteInput(Boolean(request.activeGesture));
      }
      else if (request.op === 'kernel') {
        const jobs = request.kernelJobs ?? [];
        const pool = jobs.length ? await kernels() : null;
        if (!store || closing) throw new Error('Tile store closed');
        const tiles = api.current!;
        const solidBuf = (word: number, w: number, h: number): ArrayBuffer => {
          const out = new Uint8Array(w * h * 4);
          const r = word & 255, g = (word >>> 8) & 255, b = (word >>> 16) & 255, a = (word >>> 24) & 255;
          if (a) for (let i = 0; i < out.length; i += 4) { out[i] = r; out[i + 1] = g; out[i + 2] = b; out[i + 3] = a; }
          return out.buffer;
        };
        const inserted: number[] = [];
        let results;
        try {
        results = await Promise.all(jobs.map(async (spec) => {
          let input: ArrayBuffer;
          if (spec.srcBytes) {
            input = spec.srcBytes;
          } else if (spec.srcWasmId !== undefined) {
            const n = tiles.getStreaming(store, spec.srcWasmId, readPtr);
            if (n !== FxTiles.TILE_BYTES) throw new Error(`kernel input tile ${spec.srcWasmId} missing`);
            if (spec.blockW === 256 && spec.blockH === 256) {
              input = tiles.view(readPtr, FxTiles.TILE_BYTES).slice().buffer;
            } else {
              const tight = new Uint8Array(spec.blockW * spec.blockH * 4);
              const view = tiles.view(readPtr, FxTiles.TILE_BYTES);
              for (let y = 0; y < spec.blockH; y++) tight.set(view.subarray(y * 256 * 4, y * 256 * 4 + spec.blockW * 4), y * spec.blockW * 4);
              input = tight.buffer;
            }
          } else {
            input = solidBuf(spec.srcSolid ?? 0, spec.blockW, spec.blockH);
          }
          let original: ArrayBuffer | undefined;
          if (spec.origWasmId !== undefined) {
            const n = tiles.getStreaming(store, spec.origWasmId, readPtr);
            if (n === FxTiles.TILE_BYTES) {
              const tight = new Uint8Array(spec.w * spec.h * 4);
              const view = tiles.view(readPtr, FxTiles.TILE_BYTES);
              for (let y = 0; y < spec.h; y++) tight.set(view.subarray(y * 256 * 4, y * 256 * 4 + spec.w * 4), y * spec.w * 4);
              original = tight.buffer;
            }
          } else if (spec.origSolid !== undefined) {
            original = solidBuf(spec.origSolid, spec.w, spec.h);
          }
          const job: KernelJob = {
            kernel: spec.kernel, params: spec.params, input,
            blockW: spec.blockW, blockH: spec.blockH,
            cropX: spec.cropX, cropY: spec.cropY, w: spec.w, h: spec.h,
            coverage: spec.coverage, original, lockAlpha: spec.lockAlpha,
          };
          const res = await pool!.run(job);
          if (!store || closing) throw new Error('Tile store closed');
          if (res.solid !== undefined) return { solid: res.solid, alphaBox: res.alphaBox };
          if (!res.rgba) throw new Error('Kernel returned neither solid nor rgba');
          tiles.view(writePtr, FxTiles.TILE_BYTES).set(new Uint8Array(res.rgba));
          const wasmId = tiles.put(store, writePtr);
          if (wasmId < 0) throw new Error(`kernel fx_put failed: ${tiles.lastError(store)}`);
          inserted.push(wasmId);
          minis.put(wasmId, spec.w, spec.h, new Uint8Array(res.m4), new Uint8Array(res.m16));
          return { wasmId, alphaBox: res.alphaBox };
        }));
        } catch (err) {
          for (const id of inserted) {
            minis.delete(id);
            if (store) tiles.evict(store, id);
          }
          throw err;
        }
        schedulePump();
        reply = { kernelResults: results };
      }
      else if (request.op === 'minis') {
        const level = request.level ?? 2;
        const out: (ArrayBuffer | null)[] = [];
        const dims: [number, number][] = [];
        const wasmIds = request.wasmIds ?? [];
        for (let i = 0; i < wasmIds.length; i++) {
          const got = getOrBuildMini(wasmIds[i]!, level, request.widths?.[i] ?? 256, request.heights?.[i] ?? 256);
          if (got) { out.push(got.bytes.slice().buffer); dims.push([got.w, got.h]); }
          else { out.push(null); dims.push([0, 0]); }
        }
        reply = { minis: out, miniDims: dims };
      }
      else if (request.op === 'evict') {
        for (const wasmId of request.wasmIds ?? []) { minis.delete(wasmId); api.current!.evict(store, wasmId); }
        pump();
      } else if (request.op === 'pump') {
        if(request.drain){
          if(compressionBusy)await compressionBusy;
          let moved=0;
          for(let attempt=0;attempt<100000;attempt++){
            if(closing||!store)break;
            const s=api.current!.stats(store);
            if(s.hotBytes<=hotLimit&&s.warmBytes<=warmLimit)break;
            const jobs=compressionPool?await runCompressionBatch():0;
            if(closing||!store)break;
            const count=pump();moved+=count+jobs;
            if(!jobs&&!count)break;
          }
          reply={moved};
        }else reply = { moved: pump() };
      }
      else if (request.op === 'stats') reply = stats();
      else if (request.op === 'close') reply = await close();
      else throw new Error(`unknown op ${request.op}`);
      const transfer: Transferable[] = (reply as { bytes?: ArrayBuffer }).bytes ? [(reply as { bytes: ArrayBuffer }).bytes] : [];
      const miniList = (reply as { minis?: (ArrayBuffer | null)[] }).minis;
      if (miniList) for (const buf of miniList) if (buf) transfer.push(buf);
      const bitmap = (reply as { engine?: { bitmap?: ImageBitmap } }).engine?.bitmap;
      if (bitmap) transfer.push(bitmap);
      transfer.push(...((reply as { coverageBuffers?: ArrayBuffer[] }).coverageBuffers ?? []));
      const workerTiming = request.trace ? {
        name: `store ${request.op} worker task`,
        startTimeOriginMs: performance.timeOrigin + started,
        durationMs: performance.now() - started,
      } : undefined;
      postMessage({ id: request.id, ok: true, ...(reply as object), ...(workerTiming ? {workerTiming} : {}) }, transfer);
    } catch (error) {
      const workerTiming = request.trace ? {
        name: `store ${request.op} worker task`,
        startTimeOriginMs: performance.timeOrigin + started,
        durationMs: performance.now() - started,
      } : undefined;
      postMessage({ id: request.id, ok: false, error: String((error as Error)?.stack ?? error), ...(workerTiming ? {workerTiming} : {}) });
    }
  })();
};
