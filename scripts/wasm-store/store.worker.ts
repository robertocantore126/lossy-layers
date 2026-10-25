// The WASM tile store, in a worker, with the OPFS scratch file behind it.
//
// `createSyncAccessHandle` only exists in a worker, so this is where the store
// has to live: the native side does synchronous positioned I/O, and this is the
// only browser API that gives it that. The worker is also where the store's
// `pump(budget_ms)` loop runs, because there is no background thread in a
// wasm32 build (see native/fx-tiles/README.md).
//
// Protocol: one request, one reply, keyed by id. Tile bytes travel as
// transferred ArrayBuffers (256² RGBA8 = 262144 bytes each).
import { FxTiles } from '../../src/core/tiles/fx/glue';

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
  op: 'init' | 'write' | 'rewrite' | 'read' | 'codec' | 'stats' | 'close';
  hotMb?: number;
  warmMb?: number;
  scratchLimitMb?: number;
  tiles?: ArrayBuffer[];
  ids?: number[];
  rounds?: number;
  remove?: boolean;
}

const api = { current: null as FxTiles | null };
let store = 0;
let writePtr = 0;
let readPtr = 0;
let file: SyncFile | null = null;
let fileHandle: FileSystemFileHandle | null = null;
let fileName = '';
let opened = 0;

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
    console.log(`[wasm-store] ${message}`);
  },
};

async function init(request: Request): Promise<unknown> {
  if (store) return { already: true };
  const root = await navigator.storage.getDirectory();
  fileName = `fx-scratch-${crypto.randomUUID()}.bin`;
  fileHandle = await root.getFileHandle(fileName, { create: true });
  file = await (fileHandle as unknown as { createSyncAccessHandle(): Promise<SyncFile> }).createSyncAccessHandle();
  opened = performance.now();
  api.current = await FxTiles.load(new URL('../../src/core/tiles/fx/fx_tiles.wasm', import.meta.url), io);
  const estimate = await navigator.storage.estimate();
  const quota = estimate.quota ?? 0;
  const usage = estimate.usage ?? 0;
  // The store's disk guard wants free/total of the origin's quota, the same
  // shape Win32's GetDiskFreeSpaceExW gives the native build.
  api.current.setStorageEstimate(Math.max(0, quota - usage), quota);
  writePtr = api.current.alloc(FxTiles.TILE_BYTES);
  readPtr = api.current.alloc(FxTiles.TILE_BYTES);
  store = api.current.newStore(request.hotMb ?? 256, request.warmMb ?? 256, request.scratchLimitMb ?? 6144);
  return {
    quota,
    usage,
    wasmBytes: api.current.memory.buffer.byteLength,
    scratchFile: fileName,
    initMs: performance.now() - opened,
  };
}

function put(buffer: ArrayBuffer): number {
  const tiles = api.current!;
  const target = tiles.view(writePtr, FxTiles.TILE_BYTES);
  target.set(new Uint8Array(buffer));
  const id = tiles.put(store, writePtr);
  if (id < 0) throw new Error(`fx_put failed: ${tiles.lastError(store)}`);
  return id;
}

function write(request: Request): unknown {
  const tiles = api.current!;
  const ids = request.ids ?? [];
  const out: number[] = [];
  let pumpMs = 0;
  let pumpRuns = 0;
  let moves = 0;
  const started = performance.now();
  for (const [index, buffer] of (request.tiles ?? []).entries()) {
    if (request.op === 'rewrite') {
      const old = ids[index];
      if (old !== undefined) tiles.evict(store, old);
    }
    out.push(put(buffer));
    // Between messages means between tiles here: a 4 ms slice keeps the worker
    // responsive and is the single-threaded stand-in for the trim thread.
    const t = performance.now();
    const moved = tiles.pump(store, 4);
    pumpMs += performance.now() - t;
    moves += moved;
    pumpRuns++;
  }
  // Settle at the end, like the app's last idle slice: between messages the
  // worker would keep pumping until the tiers are inside the budget again.
  for (let i = 0; i < 10_000; i++) {
    const t = performance.now();
    const demoted = tiles.pump(store, 8);
    pumpMs += performance.now() - t;
    moves += demoted;
    if (!demoted) break;
  }
  const total = performance.now() - started;
  return { ids: out, ms: total - pumpMs, pumpMs, pumpRuns, moved: moves };
}

function read(request: Request): unknown {
  const tiles = api.current!;
  const out: ArrayBuffer[] = [];
  let getMs = 0;
  let copyMs = 0;
  let pumpMs = 0;
  for (const id of request.ids ?? []) {
    const t = performance.now();
    const n = tiles.get(store, id, readPtr, FxTiles.TILE_BYTES);
    getMs += performance.now() - t;
    // `get` promotes the tile to the hot tier, so a scan over every tile has
    // to pump between reads exactly like the write path: without it the hot
    // tier grows to every tile and wasm32 runs out of memory (M1 measured
    // that: an OOM inside `decompress` at 16k tiles). Re-evicting a tile that
    // still has its cold extent only drops the hot copy — no second write.
    const p = performance.now();
    tiles.pump(store, 4);
    pumpMs += performance.now() - p;
    if (n !== FxTiles.TILE_BYTES) {
      throw new Error(`fx_get(${id}) returned ${n}: ${tiles.lastError(store)}`);
    }
    const c = performance.now();
    const copy = tiles.view(readPtr, n).slice();
    copyMs += performance.now() - c;
    out.push(copy.buffer);
  }
  return { tiles: out, getMs, copyMs, pumpMs };
}

/** LZ4 on its own, so the codec cost can be compared with deflate in the app. */
function codec(request: Request): unknown {
  const tiles = api.current!;
  const rounds = request.rounds ?? 1;
  let compressMs = 0;
  let decompressMs = 0;
  let bytes = 0;
  let packed = 0;
  const tile = tiles.alloc(FxTiles.TILE_BYTES);
  const out = tiles.alloc(FxTiles.TILE_BYTES + 4096);
  const back = tiles.alloc(FxTiles.TILE_BYTES);
  try {
    for (let r = 0; r < rounds; r++) {
      for (const buffer of request.tiles ?? []) {
        tiles.view(tile, FxTiles.TILE_BYTES).set(new Uint8Array(buffer));
        const t = performance.now();
        const n = tiles.compress(tile, FxTiles.TILE_BYTES, out, FxTiles.TILE_BYTES + 4096);
        compressMs += performance.now() - t;
        if (n < 0) throw new Error('lz4 compress overflow');
        packed += n;
        const d = performance.now();
        const m = tiles.decompress(out, n, back, FxTiles.TILE_BYTES);
        decompressMs += performance.now() - d;
        if (m !== FxTiles.TILE_BYTES) throw new Error(`lz4 decompress returned ${m}`);
        bytes += FxTiles.TILE_BYTES;
      }
    }
    return { compressMs, decompressMs, bytes, packed };
  } finally {
    tiles.free(tile, FxTiles.TILE_BYTES);
    tiles.free(out, FxTiles.TILE_BYTES + 4096);
    tiles.free(back, FxTiles.TILE_BYTES);
  }
}

function stats(): unknown {
  if (!store) return { store: 0 };
  return {
    stats: api.current!.stats(store),
    scratchSize: api.current!.scratchSize(store),
    wasmBytes: api.current!.memory.buffer.byteLength,
    fileSize: io.size(),
  };
}

async function close(request: Request): Promise<unknown> {
  if (!store) return { closed: true };
  api.current!.freeStore(store);
  store = 0;
  file?.close();
  file = null;
  if (request.remove && fileHandle) {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(fileName).catch(() => {});
  }
  fileHandle = null;
  return { closed: true };
}

globalThis.onmessage = (event: MessageEvent<Request>) => {
  const request = event.data;
  void (async () => {
    try {
      let reply: unknown;
      if (request.op === 'init') reply = await init(request);
      else if (request.op === 'write' || request.op === 'rewrite') reply = write(request);
      else if (request.op === 'read') reply = read(request);
      else if (request.op === 'codec') reply = codec(request);
      else if (request.op === 'stats') reply = stats();
      else if (request.op === 'close') reply = await close(request);
      else throw new Error(`unknown op ${request.op}`);
      const transfer = (reply as { tiles?: ArrayBuffer[] } | undefined)?.tiles ?? [];
      postMessage({ id: request.id, ok: true, ...(reply as object) }, transfer);
    } catch (error) {
      postMessage({ id: request.id, ok: false, error: String((error as Error)?.stack ?? error) });
    }
  })();
};

postMessage({ id: 0, ok: true, ready: true });
