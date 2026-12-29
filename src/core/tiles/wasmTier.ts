// The client for the app's tile-store worker: the warm and cold tiers of
// `residency.ts`, moved out of the JS heap and off the main thread.
//
// M2 of docs/wasm-tile-store-architecture.md. Behind the `wasmStore` flag: with
// it off nothing imports this module and the deflate/scratch path is unchanged.
import StoreWorker from './fx/worker?worker&inline';
import DecodeWorker from './fx/decode.worker?worker&inline';
import wasmUrl from './fx/fx_tiles.wasm?url';
import type { PackedTiles } from './fx/packed';
import { flag, flagNumber } from '../flags';
import { warmBudget } from '../budget';
import { tracer, type WorkerTiming } from '../trace';
import type { CoverageSnapshot } from '../brush-coverage';
import { returnCoverageBuffer } from '../coverage-pool';
import type { GaussianRegionReply, GaussianRegionRequest } from './fx/regions';
import type { AlphaBox } from './alphaBox';
import type { EngineRequest, EngineReply } from '../../gpu/engineClient';
import type { KernelId } from './fx/kernelPool';
import type { JobPriority } from './fx/scheduler';
import { ctx2d, newCanvas } from '../canvas';
import type { TiledSurface } from './surface';
import { canUseSharedTileSlab, SharedTileSlab } from './sharedSlab';

export interface DeferredTileDone {
  tileId: number;
  wasmId?: number;
  solid?: number;
  alphaBox: AlphaBox | null;
}
const deferredDoneListeners = new Set<(results: DeferredTileDone[]) => void>();
export function onDeferredTilesDone(fn: (results: DeferredTileDone[]) => void): () => void {
  deferredDoneListeners.add(fn);
  return () => deferredDoneListeners.delete(fn);
}

export type StoreMask = Uint8Array | CoverageSnapshot;

/** 256² RGBA8, the only tile shape the store holds. */
export const WASM_TILE_BYTES = 256 * 256 * 4;

export interface WasmTierStats {
  liveTiles: number;
  hotTiles: number;
  hotBytes: number;
  warmTiles: number;
  warmBytes: number;
  coldTiles: number;
  coldBytes: number;
  evictedTiles: number;
  scratchUsed: number;
  scratchFull: boolean;
  /** Handles the client still holds open; 0 means nothing was leaked. */
  handles: number;
  readPorts: number;
  /** Helpers unpacking tiles for the engine, and how many tiles they have unpacked. */
  decodeWorkers: number;
  decodedAhead: number;
  sharedDecodedAhead?: number;
  parallelWorkers:number;parallelJobs:number;parallelBatches:number;parallelCancelled:number;parallelFallbacks:number;parallelWorkerMs:number;parallelInFlight:number;
  /** Bytes the OPFS scratch file physically holds. */
  scratchSize: number;
  /** wasm linear memory now / at its peak (it never shrinks). */
  wasmBytes: number;
  peakWasmBytes: number;
}

/** One tile a stroke touched: its handle, or -1 and the pixels to start from. */
export interface CommitTile {
  wasmId: number;
  bytes?: ArrayBuffer;
  /** Top-left corner in layer space. */
  x: number;
  y: number;
  /** The tile's real size: an edge tile is padded transparent up to 256. */
  w?: number;
  h?: number;
}

interface Reply {
  ok: boolean;
  error?: string;
  wasmId?: number;
  ids?: number[];
  /** One alpha box per committed tile, where the store could know it without a read. */
  boxes?: (AlphaBox | null | undefined)[];
  solids?: (number | undefined)[];
  solid?: number;
  alphaBox?: AlphaBox | null;
  minis?: (ArrayBuffer | null)[];
  miniDims?: [number, number][];
  kernelResults?: { wasmId?: number; solid?: number; alphaBox: AlphaBox | null }[];
  bytes?: ArrayBuffer;
  moved?: number;
  stats?: Record<string, number | boolean>;
  scratchSize?: number;
  wasmBytes?: number;
  peakWasmBytes?: number;
  commitTiming?: { maskMs: number; blendMs: number };
  workerTiming?: WorkerTiming;
  coverageBuffers?: ArrayBuffer[];
  region?: GaussianRegionReply;
  engine?: EngineReply;
}

class WasmTier {
  lastCommitTiming?: { maskMs: number; blendMs: number };
  private worker: Worker;
  private pending = new Map<number, { resolve: (r: Reply) => void; reject: (e: Error) => void }>();
  private next = 1;
  private failed: string | undefined;
  private init: Promise<void>;

  constructor(ready: Promise<unknown>) {
    this.worker = new StoreWorker();
    this.worker.onmessage = (event: MessageEvent<Reply & { id?: number; op?: string; results?: DeferredTileDone[] }>) => {
      if (event.data.op === 'deferredDone' && event.data.results) {
        for (const fn of deferredDoneListeners) fn(event.data.results);
        return;
      }
      if (event.data.op === 'needDecoders') { this.startDecoders(); return; }
      if (event.data.id === undefined) return;
      const entry = this.pending.get(event.data.id);
      if (!entry) return;
      this.pending.delete(event.data.id);
      if (event.data.workerTiming) tracer.remoteSpan('Tile store worker', event.data.workerTiming);
      if (event.data.ok) entry.resolve(event.data);
      else {
        // An individual operation can decline without terminating the worker.
        // Only onerror is terminal; otherwise recovery/rollback requests must
        // still be able to read and release the authoritative source handles.
        entry.reject(new Error(event.data.error));
      }
    };
    this.worker.onerror = (event) => {
      this.failed = event.message;
      for (const entry of this.pending.values()) entry.reject(new Error(`tile store worker: ${event.message}`));
      this.pending.clear();
      markUnavailable(event.message);
    };
    this.init = this.start(ready);
    this.init.catch((error: unknown) => markUnavailable(String(error)));
  }

  private async start(ready: Promise<unknown>): Promise<void> {
    // The store's own hot tier is raw RGBA staging; the rest is LZ4 and disk,
    // which is the old warm budget. OPFS scratch limit from `wasmScratchMb`.
    // The budget the store replaces is `warmBudget()`: it must not be given
    // more, or the memory bar would be reporting a tier that is not the one
    // holding the pixels. The floor keeps a tiny document usable.
    const warmMb = Math.max(4, Math.round(warmBudget() / 1048576));
    await ready;
    await this.send({
      op: 'init',
      hotMb: Math.round(warmMb * 0.25),
      warmMb: Math.round(warmMb * 0.75),
      scratchMb: flagNumber('wasmScratchMb', 2048),
      wasmUrl,
      compressionWorkers:flagNumber('wasmPumpWorkers',0),
    });
  }

  private decoders: Worker[] = [];
  /** Workers that unpack tiles for the engine, each with a port of its own to the store worker. */
  private startDecoders(): void {
    // Never fewer than two on account of the core count: Brave reports a random one, as low as 2.
    const count = Math.min(8, flagNumber('gpuDecodeWorkers', 4), Math.max(2, (navigator.hardwareConcurrency || 4) - 2));
    const slab = canUseSharedTileSlab() ? new SharedTileSlab(64) : null;
    for (let i = 0; i < count; i++) {
      const worker = new DecodeWorker(), channel = new MessageChannel();
      worker.onerror = () => { for (const w of this.decoders) w.terminate(); this.decoders = []; void this.send({ op: 'decoder' }).catch(() => {}); };
      this.decoders.push(worker);
      worker.postMessage({ url: new URL(wasmUrl, location.href).href, port: channel.port1, ...(slab ? { sharedBuffer: slab.buffer, sharedSlots: slab.slotCount } : {}) }, [channel.port1]);
      void this.send({ op: 'decoder', port: channel.port2, ...(slab && i === 0 ? { sharedBuffer: slab.buffer, sharedSlots: slab.slotCount } : {}) }, [channel.port2]).catch(() => {});
    }
  }

  /** The raw request: `init` uses it, and must not wait for `init`. */
  private send(request: object, transfer: Transferable[] = []): Promise<Reply> {
    if (this.failed) return Promise.reject(new Error(this.failed));
    const id = this.next++;
    const operation = (request as { op?: string }).op ?? 'unknown';
    const tracing = tracer.enabled;
    const end = tracing ? tracer.begin('tile store worker round-trip', 'store-message', {
      operation,
      transferables: transfer.length,
      transferredBytes: transfer.reduce<number>((n, item) => n + (item instanceof ArrayBuffer ? item.byteLength : 0), 0),
    }) : (_args?: Record<string, unknown>) => {};
    return new Promise<Reply>((resolve, reject) => {
      this.pending.set(id, {
        resolve: reply => {
          end({ workerMs: reply.workerTiming?.durationMs, bytes: reply.bytes?.byteLength });
          resolve(reply);
        },
        reject: error => { end({ error: String(error) }); reject(error); },
      });
      try { this.worker.postMessage({ ...request, id, ...(tracing ? { trace: true } : {}) }, transfer); }
      catch (error) {
        this.pending.delete(id);
        const failure = error instanceof Error ? error : new Error(String(error));
        end({ error: String(failure) });
        reject(failure);
      }
    });
  }

  /** A request once the store exists: the worker executes messages in order. */
  private async call(request: object, transfer: Transferable[] = []): Promise<Reply> {
    await this.init;
    return this.send(request, transfer);
  }

  /** Store one 256² RGBA tile; resolves to the handle to read it back with. */
  async put(bytes: ArrayBuffer, width = 256, height = 256): Promise<{ id: number; box?: AlphaBox | null }> {
    const reply = await this.call({ op: 'put', bytes, width, height }, [bytes]);
    if (reply.wasmId === undefined) throw new Error('tile store returned no handle');
    return { id: reply.wasmId, ...(reply.alphaBox !== undefined ? { box: reply.alphaBox } : {}) };
  }

  /** Store a batch of 256² RGBA tiles in one worker round-trip. */
  async putBatch(batchBytes: ArrayBuffer[], batchDims?: [number, number][]): Promise<{ ids: number[]; boxes?: (AlphaBox | null | undefined)[]; solids?: (number | undefined)[] }> {
    const reply = await this.call({ op: 'putBatch', batchBytes, ...(batchDims ? { batchDims } : {}) }, batchBytes);
    if (!reply.ids) throw new Error('tile store returned no batch handles');
    return { ids: reply.ids, boxes: reply.boxes, solids: reply.solids };
  }

  /** Store a batch the codec workers have packed. */
  async putPacked(packed: PackedTiles, batchDims: [number, number][]): Promise<{ ids: number[]; boxes?: (AlphaBox | null | undefined)[] }> {
    const reply = await this.call({ op: 'putPacked', packed, batchDims }, [packed.bytes, packed.meta]);
    if (!reply.ids) throw new Error('tile store returned no batch handles');
    return { ids: reply.ids, boxes: reply.boxes };
  }

  /** Store one tile and also return solid-colour / alphaBox metadata computed in the mini pass. */
  async putWithMeta(bytes: ArrayBuffer, width = 256, height = 256): Promise<{ wasmId: number; solid?: number; alphaBox?: AlphaBox | null }> {
    const reply = await this.call({ op: 'put', bytes, width, height }, [bytes]);
    if (reply.wasmId === undefined) throw new Error('tile store returned no handle');
    return { wasmId: reply.wasmId, solid: reply.solid, alphaBox: reply.alphaBox };
  }

  /** Enqueue deferred single-input tile recipes in the store worker scheduler (Part 5.3). */
  deferBatch(spec: {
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
  }): void {
    const transfer: Transferable[] = [spec.tileIds.buffer as ArrayBuffer, spec.srcWasmIds.buffer as ArrayBuffer, spec.srcSolids.buffer as ArrayBuffer, spec.hasSolid.buffer as ArrayBuffer, spec.widths.buffer as ArrayBuffer, spec.heights.buffer as ArrayBuffer];
    void this.call({ op: 'defer', deferSpec: spec }, transfer).catch(() => {});
  }

  /** Enqueue multi-tile halo (`deferReach`) recipes on the worker scheduler. */
  deferReachBatch(spec: {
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
  }): void {
    void this.call({ op: 'deferReach', deferReachSpec: spec }).catch(() => {});
  }

  /** Raise priority of deferred tiles (e.g. visible or awaited). */
  prioritizeDeferred(tileIds: number[], priority: JobPriority = 1): void {
    if (!tileIds.length) return;
    void this.call({ op: 'deferPriority', deferTileIds: tileIds, deferPriority: priority }).catch(() => {});
  }

  /** Notify or wake the worker scheduler (undo, redo, page change, open, input). */
  schedulerNote(opts: { wake?: boolean; activeGesture?: boolean }): void {
    void this.call({ op: 'schedulerNote', ...opts }).catch(() => {});
  }

  /** Run a batch of tile kernels on the store worker's parallel Rust/WASM SIMD pool (Part 4). */
  async runKernels(jobs: {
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
  }[]): Promise<{ wasmId?: number; solid?: number; alphaBox: AlphaBox | null }[]> {
    if (!jobs.length) return [];
    const transfer: Transferable[] = [];
    for (const j of jobs) {
      if (j.srcBytes) transfer.push(j.srcBytes);
      if (j.coverage) transfer.push(j.coverage);
    }
    const reply = await this.call({ op: 'kernel', kernelJobs: jobs }, transfer);
    return reply.kernelResults ?? [];
  }

  /** Read tile miniatures (`level` 1 = m4, 2 = m16) for a batch of store handles. */
  async minis(wasmIds: number[], level: 1 | 2, widths?: number[], heights?: number[]): Promise<{ bytes: Uint8Array<ArrayBuffer> | null; w: number; h: number }[]> {
    if (!wasmIds.length) return [];
    const reply = await this.call({ op: 'minis', wasmIds, level, widths, heights });
    const list = reply.minis ?? [], dims = reply.miniDims ?? [];
    return list.map((buf, i) => ({ bytes: buf ? new Uint8Array(buf) : null, w: dims[i]?.[0] ?? 0, h: dims[i]?.[1] ?? 0 }));
  }

  /**
   * Build a reduced canvas of `surface` at `level` (1 = 1/4, 2 = 1/16) using
   * only stored tile minis, solid tiles and hot bitmaps — never decoding full
   * tiles from LZ4/OPFS. Returns null if any tile lacks both a store handle,
   * a solid colour and a hot bitmap.
   */
  async surfaceMiniCanvas(surface: TiledSurface, level: 1 | 2): Promise<HTMLCanvasElement | null> {
    const f = level === 1 ? 4 : 16;
    const cell = 256 / f;
    const w = Math.max(1, Math.ceil(surface.width / f));
    const h = Math.max(1, Math.ceil(surface.height / f));
    const wasmIds: number[] = [], widths: number[] = [], heights: number[] = [], keys: number[] = [];
    for (const [key, tile] of surface.tiles) {
      if (tile.solid !== undefined || tile.hot) continue;
      if (tile.wasmId === undefined) return null;
      wasmIds.push(tile.wasmId); widths.push(tile.width); heights.push(tile.height); keys.push(key);
    }
    const fetched = wasmIds.length ? await this.minis(wasmIds, level, widths, heights) : [];
    const byKey = new Map<number, { bytes: Uint8Array<ArrayBuffer>; w: number; h: number }>();
    for (let i = 0; i < keys.length; i++) {
      const m = fetched[i];
      if (!m?.bytes || !m.w || !m.h) return null;
      byKey.set(keys[i]!, { bytes: m.bytes, w: m.w, h: m.h });
    }
    const out = newCanvas(w, h), c = ctx2d(out);
    if (surface.fill >>> 24) {
      const r = surface.fill & 255, g = (surface.fill >>> 8) & 255, b = (surface.fill >>> 16) & 255, a = (surface.fill >>> 24) / 255;
      c.fillStyle = `rgba(${r},${g},${b},${a})`;
      c.fillRect(0, 0, w, h);
    }
    for (const [key, tile] of surface.tiles) {
      const tx = key % surface.cols, ty = Math.floor(key / surface.cols);
      const dx = tx * cell, dy = ty * cell;
      const dw = Math.ceil(tile.width / f), dh = Math.ceil(tile.height / f);
      if (tile.solid !== undefined) {
        c.clearRect(dx, dy, dw, dh);
        if (tile.solid >>> 24) {
          const r = tile.solid & 255, g = (tile.solid >>> 8) & 255, b = (tile.solid >>> 16) & 255, a = (tile.solid >>> 24) / 255;
          c.fillStyle = `rgba(${r},${g},${b},${a})`;
          c.fillRect(dx, dy, dw, dh);
        }
      } else if (tile.hot) {
        c.clearRect(dx, dy, dw, dh);
        c.drawImage(tile.hot, 0, 0, tile.width, tile.height, dx, dy, dw, dh);
      } else {
        const m = byKey.get(key)!;
        c.putImageData(new ImageData(new Uint8ClampedArray(m.bytes.buffer, m.bytes.byteOffset, m.bytes.byteLength), m.w, m.h), dx, dy);
      }
    }
    return out;
  }

  /** A read-only connection to this store, for CPU view workers. */
  async readPort(): Promise<{port:MessagePort;close:()=>void}> {
    const channel = new MessageChannel(), readPortId = this.next++;
    try { await this.call({ op: 'readPort', readPortId, port: channel.port2 }, [channel.port2]); }
    catch (error) { channel.port1.close(); channel.port2.close(); throw error; }
    return {port:channel.port1,close:()=>{channel.port1.close();void this.call({op:'closeReadPort',readPortId}).catch(()=>{});}};
  }

  async get(wasmId: number): Promise<Uint8Array<ArrayBuffer>> {
    const reply = await this.call({ op: 'get', wasmId });
    if (!reply.bytes) throw new Error('tile store returned no bytes');
    return new Uint8Array(reply.bytes);
  }

  /**
   * Composite a coverage mask into a stored tile. Resolves to the handle of the
   * new tile; `wasmId` keeps its pixels (tiles are immutable).
   */
  async blend(
    wasmId: number,
    mask: Uint8Array,
    maskW: number,
    maskH: number,
    ox: number,
    oy: number,
    color: number,
    alpha: number,
    mode: 0 | 1 = 0,
    clip?: [number, number, number, number],
  ): Promise<number> {
    const buffer = mask.buffer.slice(mask.byteOffset, mask.byteOffset + mask.byteLength) as ArrayBuffer;
    const reply = await this.call({ op: 'blend', wasmId, mask: buffer, maskW, maskH, ox, oy, color, alpha, mode, clip }, [buffer]);
    if (reply.wasmId === undefined) throw new Error('tile store returned no handle');
    return reply.wasmId;
  }

  /**
   * Composite one stroke into every tile it touched, in one message. `mask` is
   * `maskW * maskH` coverage bytes with its top-left at (`maskX`, `maskY`) in
   * layer space; `clip` is a rectangle in layer space. Resolves to one new
   * handle per input tile, in the same order, and each output tile's alpha box
   * where the store could count it while blending (a coverage commit).
   */
  async commit(
    tiles: CommitTile[],
    mask: StoreMask,
    maskW: number,
    maskH: number,
    maskX: number,
    maskY: number,
    color: number,
    alpha: number,
    mode: 0 | 1 = 0,
    clip?: [number, number, number, number],
    transferCoverage = false,
  ): Promise<{ ids: number[]; boxes: (AlphaBox | null | undefined)[]; solids: (number | undefined)[] }> {
    if (!tiles.length) return { ids: [], boxes: [], solids: [] };
    const buffer = mask instanceof Uint8Array ? mask.buffer.slice(mask.byteOffset, mask.byteOffset + mask.byteLength) as ArrayBuffer : undefined;
    const transfer: Transferable[] = buffer ? [buffer] : [];
    // The app can regenerate a mask from its retained stroke on failure. In
    // that case transfer the owned snapshot copies instead of cloning twice.
    // Other callers retain their snapshots for the ordinary fallback.
    // Snapshot tiles are views into one pooled buffer, which the worker hands
    // back with its reply.
    if (!buffer && transferCoverage) {
      const owned = new Set<ArrayBuffer>();
      for (const tile of (mask as CoverageSnapshot).tiles) {
        owned.add(tile.cov.buffer as ArrayBuffer);
        if (tile.depth) owned.add(tile.depth.buffer as ArrayBuffer);
      }
      transfer.push(...owned);
    }
    for (const tile of tiles) if (tile.bytes) transfer.push(tile.bytes);
    const reply = await this.call({ op: 'commit', tiles, mask: buffer, coverage: buffer ? undefined : mask, maskW, maskH, maskX, maskY, color, alpha, mode, clip, returnCoverage: transferCoverage }, transfer);
    for (const spare of reply.coverageBuffers ?? []) returnCoverageBuffer(spare);
    this.lastCommitTiming = reply.commitTiming;
    if (!reply.ids || reply.ids.length !== tiles.length) throw new Error('tile store returned the wrong number of handles');
    return { ids: reply.ids, boxes: reply.boxes ?? [], solids: reply.solids ?? [] };
  }

  /** Drop handles: the store frees their RAM copy and their scratch extent. */
  async evict(wasmIds: number[]): Promise<void> {
    if (!wasmIds.length) return;
    await this.call({ op: 'evict', wasmIds }).catch(() => {});
  }

  async gaussianRegion(request: GaussianRegionRequest): Promise<GaussianRegionReply> {
    const transfer: Transferable[] = request.tiles.flatMap(tile => tile.bytes ? [tile.bytes] : []);
    const reply = await this.call({ op: 'gaussianRegion', region: request }, transfer);
    if (!reply.region) throw new Error('region operation returned no tile');
    return reply.region;
  }

  async engine(job: EngineRequest, transfer: Transferable[] = [], session = 0): Promise<EngineReply> {
    const reply = await this.call({ op: 'engine', engine: job, session }, transfer);
    if (!reply.engine) throw new Error('store GPU engine returned no reply');
    return reply.engine;
  }

  async engineReset(session = 0): Promise<void> {
    await this.call({ op: 'engineReset', session });
  }

  async stats(): Promise<WasmTierStats | null> {
    const reply = await this.call({ op: 'stats' });
    const s = reply.stats;
    if (!s) return null;
    return {
      liveTiles: Number(s.liveTiles),
      hotTiles: Number(s.hotTiles),
      hotBytes: Number(s.hotBytes),
      warmTiles: Number(s.warmTiles),
      warmBytes: Number(s.warmBytes),
      coldTiles: Number(s.coldTiles),
      coldBytes: Number(s.coldBytes),
      evictedTiles: Number(s.evictedTiles),
      scratchUsed: Number(s.scratchUsed),
      scratchFull: Boolean(s.scratchFull),
      handles: Number(s.handles),
      readPorts: Number(s.readPorts),
      decodeWorkers: Number(s.decodeWorkers),
      decodedAhead: Number(s.decodedAhead),
      parallelWorkers:Number(s.parallelWorkers),parallelJobs:Number(s.parallelJobs),parallelBatches:Number(s.parallelBatches),parallelCancelled:Number(s.parallelCancelled),parallelFallbacks:Number(s.parallelFallbacks),parallelWorkerMs:Number(s.parallelWorkerMs),parallelInFlight:Number(s.parallelInFlight),
      scratchSize: reply.scratchSize ?? 0,
      wasmBytes: reply.wasmBytes ?? 0,
      peakWasmBytes: reply.peakWasmBytes ?? 0,
    };
  }
}

let tier: WasmTier | undefined;
let starting: Promise<WasmTier> | undefined;
let unavailable: string | undefined;

/**
 * The store is on by default, so it has to be able to fail: no OPFS (an
 * opaque origin, some private windows), a worker that cannot start or dies.
 * From then on the session uses the old tiers, or eviction would keep every
 * bitmap waiting for a store that never answers and memory would only grow.
 * Tiles already handed to the store keep their handles; only new work moves.
 */
function markUnavailable(reason: string): void {
  if (unavailable !== undefined) return;
  unavailable = reason;
  console.warn('tile store unavailable; using the deflate tiers for this session:', reason);
}

/** True when the next call will use the worker: flag on, and the store has not failed. */
export function wasmTierEnabled(): boolean {
  return flag('wasmStore') && unavailable === undefined;
}

/** The worker, started once; a failed start falls back to the old tiers. */
export function wasmTier(): Promise<WasmTier> {
  if (tier) return Promise.resolve(tier);
  starting ??= (async () => {
    if (!navigator.storage?.getDirectory) { markUnavailable('OPFS unavailable'); throw new Error('OPFS unavailable'); }
    tier = new WasmTier(navigator.storage.getDirectory());
    return tier;
  })();
  return starting;
}

/** `undefined` on any failure: the caller keeps the tile in RAM or deflates it. */
export async function wasmTierPut(bytes: ArrayBuffer, width?: number, height?: number): Promise<{ id: number; box?: AlphaBox | null } | undefined> {
  try {
    return await (await wasmTier()).put(bytes, width, height);
  } catch (error) {
    console.warn('tile store put failed; keeping tiles in RAM', error);
    return undefined;
  }
}

export async function wasmTierPutBatch(
  batchBytes: ArrayBuffer[],
  batchDims?: [number, number][],
): Promise<{ ids: number[]; boxes?: (AlphaBox | null | undefined)[]; solids?: (number | undefined)[] } | undefined> {
  try {
    return await (await wasmTier()).putBatch(batchBytes, batchDims);
  } catch (error) {
    console.warn('tile store putBatch failed; falling back to per-tile put', error);
    return undefined;
  }
}

/** The store's module, for the codec workers that pack tiles for it. */
export const tileWasmUrl = (): string => new URL(wasmUrl, globalThis.location?.href).href;
/** `undefined` on failure: the tiles are still in the file, to be read one by one. */
export async function wasmTierPutPacked(packed: PackedTiles, dims: [number, number][]): Promise<{ ids: number[]; boxes?: (AlphaBox | null | undefined)[] } | undefined> {
  try { return await (await wasmTier()).putPacked(packed, dims); }
  catch (error) { console.warn('tile store putPacked failed; falling back to per-tile put', error); return undefined; }
}

export async function wasmTierGet(wasmId: number): Promise<Uint8Array<ArrayBuffer>> {
  return (await wasmTier()).get(wasmId);
}

/** `undefined` on failure, like `wasmTierPut`: the caller keeps its own pixels. */
export async function wasmTierBlend(
  wasmId: number,
  mask: Uint8Array,
  maskW: number,
  maskH: number,
  ox: number,
  oy: number,
  color: number,
  alpha: number,
  mode: 0 | 1 = 0,
  clip?: [number, number, number, number],
): Promise<number | undefined> {
  try {
    return await (await wasmTier()).blend(wasmId, mask, maskW, maskH, ox, oy, color, alpha, mode, clip);
  } catch (error) {
    console.warn('tile store blend failed', error);
    return undefined;
  }
}

export function wasmTierEvict(wasmId: number): void {
  try {
    void wasmTier().then((t) => t.evict([wasmId])).catch(() => {});
  } catch {
    /* the tier never started: nothing to free */
  }
}

export async function wasmTierStats(): Promise<WasmTierStats | null> {
  try {
    return await (await wasmTier()).stats();
  } catch {
    return null;
  }
}
