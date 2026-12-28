// The hand-written glue for fx_tiles.wasm: no wasm-bindgen, just the `fxio`
// imports the crate needs and a typed wrapper over its `extern "C"` exports.
//
// Everything crosses the boundary as integers and pointers into linear memory:
// `fx_alloc` hands out a buffer, the caller writes pixels into it, `fx_put`
// copies them into the store. Tile bytes are 262144 (256² RGBA8).

/** What the Rust side needs from the host. All of it runs synchronously. */
export interface FxIo {
  /** Fill `length` bytes at `ptr` from the file at `offset`; returns bytes read. */
  readAt(ptr: number, length: number, offset: number): number;
  /** Write `length` bytes from `ptr` at `offset`; returns bytes written. */
  writeAt(ptr: number, length: number, offset: number): number;
  /** Make everything written so far durable (OPFS `sync`). */
  flush(): number;
  /** Current file size in bytes. */
  size(): number;
  /** A monotonic clock in milliseconds (`performance.now`). */
  nowMs(): number;
  log(message: string): void;
}

export interface FxStats {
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
  handles: number;
}

export class FxTiles {
  /** 262144: one 256² RGBA8 tile. */
  static readonly TILE_BYTES = 256 * 256 * 4;
  readonly memory: WebAssembly.Memory;
  private exports: WebAssembly.Exports;
  private statsPtr: number;
  private errorPtr: number;

  private constructor(instance: WebAssembly.Instance, importedMemory?: WebAssembly.Memory) {
    this.exports = instance.exports;
    this.memory = importedMemory ?? this.exports.memory as WebAssembly.Memory;
    this.statsPtr = this.alloc(11 * 8);
    this.errorPtr = this.alloc(1024);
  }

  /** Compile, instantiate and initialise the module with the given host I/O. */
  static async load(url: string | URL, io: FxIo, importedMemory?: WebAssembly.Memory): Promise<FxTiles> {
    let memory: WebAssembly.Memory | undefined = importedMemory;
    const bytes = (ptr: number, length: number): Uint8Array => new Uint8Array(memory!.buffer, ptr, length);
    const imports = {
      ...(importedMemory ? {env:{memory:importedMemory}} : {}),
      fxio: {
        fxio_log: (ptr: number, length: number): void => {
          io.log(new TextDecoder().decode(bytes(ptr, length)));
        },
        fxio_now_ms: (): number => io.nowMs(),
        fxio_read_at: (ptr: number, length: number, offset: number): number => io.readAt(ptr, length, offset),
        fxio_write_at: (ptr: number, length: number, offset: number): number => io.writeAt(ptr, length, offset),
        fxio_flush: (): number => io.flush(),
        fxio_size: (): number => io.size(),
      },
    };
    const response = await fetch(url);
    if (!response.ok) throw new Error(`cannot fetch ${url}: HTTP ${response.status}`);
    // `instantiateStreaming` needs application/wasm; the dev server may not set
    // it for a file served as a static asset, so fall back to bytes.
    let instance: WebAssembly.Instance;
    try {
      ({ instance } = await WebAssembly.instantiateStreaming(response.clone(), imports));
    } catch {
      ({ instance } = await WebAssembly.instantiate(await response.arrayBuffer(), imports));
    }
    memory = importedMemory ?? instance.exports.memory as WebAssembly.Memory;
    const api = new FxTiles(instance, importedMemory);
    const version = (api.exports.fx_init as () => number)();
    if (version !== 1) throw new Error(`fx-tiles API ${version}, glue expects 1`);
    return api;
  }

  alloc(length: number): number {
    return (this.exports.fx_alloc as (n: number) => number)(length);
  }

  free(ptr: number, length: number): void {
    (this.exports.fx_free as (p: number, n: number) => void)(ptr, length);
  }

  newStore(hotMb: number, warmMb: number, scratchLimitMb: number): number {
    return (this.exports.fx_store_new as (h: number, w: number, s: number) => number)(hotMb, warmMb, scratchLimitMb);
  }

  freeStore(handle: number): void {
    (this.exports.fx_store_free as (h: number) => void)(handle);
  }

  put(store: number, ptr: number, length = FxTiles.TILE_BYTES): number {
    const before = this.memory.buffer.byteLength;
    const id = (this.exports.fx_put as (h: number, p: number, n: number) => number)(store, ptr, length);
    if (this.memory.buffer.byteLength !== before) this.growAhead();
    return id;
  }

  /** Room for a tile to be filled in place and given to `putBuffer`; 0 when memory is full. */
  tileBuffer(): number {
    const before = this.memory.buffer.byteLength;
    const ptr = (this.exports.fx_tile_buffer as () => number)();
    if (this.memory.buffer.byteLength !== before) this.growAhead();
    return ptr;
  }

  /** `put` without the copy: the store owns the buffer afterwards, which stays readable until it next trims. */
  putBuffer(store: number, ptr: number): number {
    return (this.exports.fx_put_buffer as (h: number, p: number) => number)(store, ptr);
  }

  /** Keep a tile that is packed already: `tilePack`'s block, or a project file's own (see codec.rs).
   *  `pixels`: 0, or a filled `tileBuffer` with the same tile, which the store owns afterwards. */
  putPacked(store: number, ptr: number, length: number, pixels = 0): number {
    const before = this.memory.buffer.byteLength;
    const id = (this.exports.fx_put_packed as (h: number, p: number, n: number, px: number) => number)(store, ptr, length, pixels);
    if (this.memory.buffer.byteLength !== before) this.growAhead();
    return id;
  }

  /** Check and inflate a project file's tile chunk into the tile at `dst`; negative when it is damaged. */
  fileTile(src: number, length: number, crc: number, width: number, height: number, dst: number): number {
    return (this.exports.fx_file_tile as (s: number, n: number, c: number, w: number, h: number, d: number) => number)(src, length, crc, width, height, dst);
  }

  /**
   * Memory was full: get the next 64 MB in one step. The allocator grows by
   * what one tile needs, and every growth costs about a millisecond, which
   * was a quarter of the time a large file took to open.
   */
  private growAhead(): void {
    // Near the limit the last of it goes to what is asked for, not to spare room,
    // but still in steps: grown for one tile at a time, 350 MB took 18 seconds.
    const mb = this.memory.buffer.byteLength / 1048576;
    if (mb > 1960) return;
    (this.exports.fx_reserve as (n: number) => number)((mb > 1536 ? 16 : 64) * 1048576);
  }

  /** Decode a tile into `ptr`. Returns bytes written, or a negative code. */
  get(store: number, id: number, ptr: number, cap = FxTiles.TILE_BYTES): number {
    return (this.exports.fx_get as (h: number, i: number, p: number, n: number) => number)(store, id, ptr, cap);
  }

  /** Decode without moving the tile between tiers. */
  getStreaming(store: number, id: number, ptr: number, cap = FxTiles.TILE_BYTES): number {
    return (this.exports.fx_get_streaming as (h: number, i: number, p: number, n: number) => number)(store, id, ptr, cap);
  }

  /**
   * Composite an 8-bit coverage mask into tile `id`; returns the id of the new
   * tile, or a negative code (`id` keeps its old pixels). Colour is
   * `0xAABBGGRR`, alpha 0..255 on top of the mask coverage. `mode` 0 is
   * source-over, 1 is destination-out; `clipPtr` is 0 or four `i32`s
   * (`x0, y0, x1, y1`) the blend must stay inside.
   */
  blendMask(store: number, id: number, maskPtr: number, maskLength: number, maskW: number, maskH: number, ox: number, oy: number, color: number, alpha: number, mode = 0, clipPtr = 0): number {
    const fn = this.exports.fx_blend_mask as (h: number, i: number, p: number, n: number, mw: number, mh: number, x: number, y: number, c: number, a: number, m: number, cp: number) => number;
    return fn(store, id, maskPtr, maskLength, maskW, maskH, ox, oy, color, alpha, mode, clipPtr);
  }

  /**
   * Blend into pixels the caller already has, in one call: the result is a new
   * tile and `pixels` is left alone. What a stroke uses the first time it
   * touches a tile that the store does not hold yet.
   */
  blendMaskNew(store: number, pixelsPtr: number, pixelsLength: number, maskPtr: number, maskLength: number, maskW: number, maskH: number, ox: number, oy: number, color: number, alpha: number, mode = 0, clipPtr = 0): number {
    const fn = this.exports.fx_blend_mask_new as (h: number, p: number, n: number, mp: number, ml: number, mw: number, mh: number, x: number, y: number, c: number, a: number, m: number, cp: number) => number;
    return fn(store, pixelsPtr, pixelsLength, maskPtr, maskLength, maskW, maskH, ox, oy, color, alpha, mode, clipPtr);
  }

  evict(store: number, id: number): number {
    return (this.exports.fx_evict as (h: number, i: number) => number)(store, id);
  }

  retain(store: number, id: number): number {
    return (this.exports.fx_retain as (h: number, i: number) => number)(store, id);
  }

  getPremultiplied(store: number, id: number, ptr: number, cap = FxTiles.TILE_BYTES): number {
    return (this.exports.fx_get_premultiplied as (h: number, i: number, p: number, n: number) => number)(store, id, ptr, cap);
  }

  gaussianRgba(src: number, len: number, width: number, height: number, radius: number, dst: number, dstLen: number): number {
    return (this.exports.fx_gaussian_rgba as (s: number, n: number, w: number, h: number, r: number, d: number, l: number) => number)(src, len, width, height, radius, dst, dstLen);
  }

  mini(src: number, stridePx: number, w: number, h: number, m4Out: number, m16Out: number, metaOut: number): number {
    const fn = this.exports.fx_mini as ((s: number, st: number, w: number, h: number, m4: number, m16: number, m: number) => number) | undefined;
    if (!fn) return -1;
    return fn(src, stridePx, w, h, m4Out, m16Out, metaOut);
  }

  dabDisc(covPtr: number, cellX: number, cellY: number, cx: number, cy: number, radius: number, hardness: number, flow: number, mode: number): number {
    const fn = this.exports.fx_dab_disc as ((...args: number[]) => number) | undefined;
    if (!fn) return -1;
    return fn(covPtr, cellX, cellY, cx, cy, radius, hardness, flow, mode);
  }

  kernel(
    kernelId: number, src: number, blockW: number, blockH: number,
    cropX: number, cropY: number, w: number, h: number,
    paramsPtr: number, paramsLen: number, covPtr: number, origPtr: number,
    lockAlpha: number, dst: number, m4Out: number, m16Out: number, metaOut: number,
  ): number {
    const fn = this.exports.fx_kernel as ((...args: number[]) => number) | undefined;
    if (!fn) return -1;
    return fn(kernelId, src, blockW, blockH, cropX, cropY, w, h, paramsPtr, paramsLen, covPtr, origPtr, lockAlpha, dst, m4Out, m16Out, metaOut);
  }

  coverageAlpha(cov: number, depth: number, length: number, x: number, y: number, amount: number, cell: number, out: number): number {
    return (this.exports.fx_coverage_alpha as (c: number, d: number, l: number, x: number, y: number, a: number, s: number, o: number) => number)(cov, depth, length, x, y, amount, cell, out);
  }

  coverageMask(cov: number, depth: number, x: number, y: number, amount: number, cell: number, out: number, mx: number, my: number, width: number, height: number): number {
    return (this.exports.fx_coverage_mask as (...args: number[]) => number)(cov, depth, x, y, amount, cell, out, mx, my, width, height);
  }

  blendCoverage(dst: number, dstLength: number, tileX: number, tileY: number, descriptors: number, count: number,
    color: number, alpha: number, mode: number, clipPtr: number, amount: number, cell: number): number {
    return (this.exports.fx_blend_coverage as (...args: number[]) => number)(
      dst, dstLength, tileX, tileY, descriptors, count, color, alpha, mode, clipPtr, amount, cell,
    );
  }

  pump(store: number, budgetMs: number): number {
    return (this.exports.fx_pump as (h: number, ms: number) => number)(store, budgetMs);
  }

  pumpWarm(store: number, budgetMs: number): number {
    return (this.exports.fx_pump_warm as (s:number,ms:number)=>number)(store,budgetMs);
  }

  compressionBegin(store:number,out:number,max:number):number {
    return (this.exports.fx_compression_begin as (...a:number[])=>number)(store,out,max);
  }
  compressionRead(store:number,ticket:number,out:number,cap:number):number {
    return (this.exports.fx_compression_read as (...a:number[])=>number)(store,ticket,out,cap);
  }
  compressionFinish(store:number,ticket:number,block:number,len:number):number {
    return (this.exports.fx_compression_finish as (...a:number[])=>number)(store,ticket,block,len);
  }

  trim(store: number): number {
    return (this.exports.fx_trim as (h: number) => number)(store);
  }

  scratchSize(store: number): number {
    return (this.exports.fx_scratch_size as (h: number) => number)(store);
  }

  lastError(store: number): string {
    const n = (this.exports.fx_last_error as (h: number, p: number, c: number) => number)(store, this.errorPtr, 1024);
    return new TextDecoder().decode(new Uint8Array(this.memory.buffer, this.errorPtr, n));
  }

  compress(src: number, length: number, dst: number, cap: number): number {
    return (this.exports.fx_lz4_compress as (s: number, n: number, d: number, c: number) => number)(src, length, dst, cap);
  }

  decompress(src: number, length: number, dst: number, cap: number): number {
    return (this.exports.fx_lz4_decompress as (s: number, n: number, d: number, c: number) => number)(src, length, dst, cap);
  }

  tilePack(src: number, dst: number, cap: number): number {
    const fn = this.exports.fx_tile_pack as ((s: number, d: number, c: number) => number) | undefined;
    return fn ? fn(src, dst, cap) : -1;
  }

  tileUnpack(src: number, len: number, dst: number): number {
    const fn = this.exports.fx_tile_unpack as ((s: number, n: number, d: number) => number) | undefined;
    return fn ? fn(src, len, dst) : -1;
  }

  /** Copy a tile's packed block to `ptr`; 0 when it has none to unpack (see `fx_get_packed`). */
  getPacked(store: number, id: number, ptr: number, cap: number): number {
    return (this.exports.fx_get_packed as (h: number, i: number, p: number, c: number) => number)(store, id, ptr, cap);
  }

  tileUnpackPremultiplied(src: number, len: number, dst: number): number {
    return (this.exports.fx_tile_unpack_premultiplied as (s: number, n: number, d: number) => number)(src, len, dst);
  }

  setStorageEstimate(free: number, total: number): void {
    (this.exports.fx_set_storage_estimate as (f: number, t: number) => void)(free, total);
  }

  stats(store: number): FxStats {
    (this.exports.fx_stats as (h: number, p: number, n: number) => number)(store, this.statsPtr, 11);
    const words = new BigUint64Array(this.memory.buffer, this.statsPtr, 11);
    return {
      liveTiles: Number(words[0]),
      hotTiles: Number(words[1]),
      hotBytes: Number(words[2]),
      warmTiles: Number(words[3]),
      warmBytes: Number(words[4]),
      coldTiles: Number(words[5]),
      coldBytes: Number(words[6]),
      evictedTiles: Number(words[7]),
      scratchUsed: Number(words[8]),
      scratchFull: words[9] === 1n,
      handles: Number(words[10]),
    };
  }

  /** A fresh view over linear memory: growth detaches older views. */
  view(ptr: number, length: number): Uint8Array {
    return new Uint8Array(this.memory.buffer, ptr, length);
  }
}
