/**
 * Engine 2 shared 64-bit WebAssembly memory glue (Stage 1.1).
 *
 * All pixels live in one shared `WebAssembly.Memory({ index: 'i64', shared: true })`
 * passed across the engine worker, decode workers, and OPFS worker.
 * 64-bit pointers cross the JS/WASM boundary as `BigInt`, converted in one
 * place (`toAddr` / `fromAddr`).
 */

export const E2_TILE_SIDE = 256;
export const E2_TILE_BYTES = E2_TILE_SIDE * E2_TILE_SIDE * 4;
export const E2_PAGE_BYTES = 65536;

export const E2_TIER_EMPTY = 0;
export const E2_TIER_SOLID = 1;
export const E2_TIER_HOT = 2;
export const E2_TIER_WARM = 3;
export const E2_TIER_COLD = 4;

export const E2_FLAG_OPAQUE = 1;
export const E2_FLAG_SOLID = 2;

export interface E2TileInfo {
  width: number;
  height: number;
  tier: number;
  opaque: boolean;
  solid: boolean;
  solidRgba: number;
  m4Width: number;
  m4Height: number;
  m16Width: number;
  m16Height: number;
}

export interface E2MemStats {
  tileCount: number;
  hotBytes: number;
  warmBytes: number;
  coldBytes: number;
  miniBytes: number;
  budgetBytes: number;
  linearMemoryBytes: number;
}

interface Mem64Exports {
  e2_init(budgetBytes: bigint): number;
  e2_set_budget(budgetBytes: bigint): void;
  e2_alloc(len: bigint): bigint;
  e2_free(ptr: bigint, len: bigint): void;
  e2_tile_create(rgbaPtr: bigint, w: number, h: number): number;
  e2_tile_create_solid(rgba32: number, w: number, h: number): number;
  e2_tile_retain(id: number): number;
  e2_tile_release(id: number): number;
  e2_tile_info(id: number, outPtr: bigint): number;
  e2_tile_read_premul(id: number, dstPtr: bigint, level: number): number;
  e2_tile_read_straight(id: number, dstPtr: bigint): number;
  e2_demote_to_warm(targetBytes: bigint, maxTiles: number): number;
  e2_peek_cold_candidate(outIdPtr: bigint, outPtr: bigint, outCap: bigint): number;
  e2_mark_cold(id: number, offset: bigint, len: number): number;
  e2_cold_location(id: number, outPtr: bigint): number;
  e2_restore_cold(id: number, packedPtr: bigint, packedLen: bigint): number;
  e2_tile_blend_coverage(
    baseId: number,
    covPtr: bigint,
    w: number,
    h: number,
    colorWord: number,
    alpha: number,
    erase: number,
  ): number;
  e2_dab_disc(
    covPtr: bigint,
    cellX: number,
    cellY: number,
    cx: number,
    cy: number,
    radius: number,
    hardness: number,
    flow: number,
    mode: number,
  ): number;
  e2_stats(outPtr: bigint): void;
}

/** Memory64 descriptor supported in Chromium (Chrome/Edge 133+). */
interface Memory64Descriptor {
  initial: bigint;
  maximum: bigint;
  shared: true;
  address?: 'i64';
  index?: 'i64';
}

/** Create the single shared 64-bit WebAssembly.Memory for Engine 2. */
export function createSharedMemory64(initialBytes: number, maxBytes: number): WebAssembly.Memory {
  const initialPages = BigInt(Math.max(16, Math.ceil(initialBytes / E2_PAGE_BYTES)));
  const maxPages = BigInt(Math.max(Number(initialPages), Math.ceil(maxBytes / E2_PAGE_BYTES)));
  try {
    const desc: Memory64Descriptor = {
      initial: initialPages,
      maximum: maxPages,
      shared: true,
      address: 'i64',
    };
    return new WebAssembly.Memory(desc as unknown as WebAssembly.MemoryDescriptor);
  } catch {
    const legacy: Memory64Descriptor = {
      initial: initialPages,
      maximum: maxPages,
      shared: true,
      index: 'i64',
    };
    return new WebAssembly.Memory(legacy as unknown as WebAssembly.MemoryDescriptor);
  }
}

/**
 * Typed handle to the shared wasm64 tile memory inside any thread (main thread,
 * engine worker, decode worker, or OPFS worker).
 */
export class Engine2SharedMem {
  readonly memory: WebAssembly.Memory;
  private readonly ex: Mem64Exports;
  private readonly infoScratch: number;
  private readonly statsScratch: number;
  private readonly coldLocScratch: number;
  private readonly coldIdScratch: number;

  private constructor(instance: WebAssembly.Instance, memory: WebAssembly.Memory) {
    this.memory = memory;
    this.ex = instance.exports as unknown as Mem64Exports;
    this.infoScratch = this.alloc(8 * 4);
    this.statsScratch = this.alloc(6 * 8);
    this.coldLocScratch = this.alloc(2 * 8);
    this.coldIdScratch = this.alloc(4);
    if (!this.infoScratch || !this.statsScratch || !this.coldLocScratch || !this.coldIdScratch) {
      this.dispose();
      throw new Error('Engine 2 shared memory exhausted during scratch allocation');
    }
  }

  dispose(): void {
    this.free(this.infoScratch, 8 * 4);
    this.free(this.statsScratch, 6 * 8);
    this.free(this.coldLocScratch, 2 * 8);
    this.free(this.coldIdScratch, 4);
  }

  /** Single conversion point: JS number -> wasm64 u64 (BigInt). */
  private toAddr(n: number): bigint {
    return BigInt(n);
  }

  /** Single conversion point: wasm64 u64 (BigInt) -> JS number. */
  private fromAddr(v: bigint): number {
    return Number(v);
  }

  static async instantiate(
    moduleOrUrl: WebAssembly.Module | string | URL,
    memory: WebAssembly.Memory,
    budgetBytes = 0,
  ): Promise<{ api: Engine2SharedMem; module: WebAssembly.Module }> {
    let mod: WebAssembly.Module;
    if (moduleOrUrl instanceof WebAssembly.Module) {
      mod = moduleOrUrl;
    } else {
      const resp = await fetch(moduleOrUrl);
      if (!resp.ok) throw new Error(`Failed to fetch Engine 2 wasm64 module: HTTP ${resp.status}`);
      try {
        mod = await WebAssembly.compileStreaming(resp.clone());
      } catch {
        mod = await WebAssembly.compile(await resp.arrayBuffer());
      }
    }
    const instance = await WebAssembly.instantiate(mod, { env: { memory } });
    const api = new Engine2SharedMem(instance, memory);
    if (budgetBytes > 0) {
      const ver = api.ex.e2_init(BigInt(Math.floor(budgetBytes)));
      if (ver !== 1) throw new Error(`Unexpected Engine 2 memory API version: ${ver}`);
    }
    return { api, module: mod };
  }

  setBudget(budgetBytes: number): void {
    this.ex.e2_set_budget(BigInt(Math.max(0, Math.floor(budgetBytes))));
  }

  alloc(len: number): number {
    return this.fromAddr(this.ex.e2_alloc(this.toAddr(len)));
  }

  free(ptr: number, len: number): void {
    if (ptr > 0 && len > 0) this.ex.e2_free(this.toAddr(ptr), this.toAddr(len));
  }

  /** View over shared linear memory (note: backed by SharedArrayBuffer). */
  u8(ptr: number, len: number): Uint8Array {
    return new Uint8Array(this.memory.buffer, ptr, len);
  }

  u32(ptr: number, count: number): Uint32Array {
    return new Uint32Array(this.memory.buffer, ptr, count);
  }

  f32(ptr: number, count: number): Float32Array {
    return new Float32Array(this.memory.buffer, ptr, count);
  }

  u64(ptr: number, count: number): BigUint64Array {
    return new BigUint64Array(this.memory.buffer, ptr, count);
  }

  createTile(rgbaPtr: number, width: number, height: number): number {
    return this.ex.e2_tile_create(this.toAddr(rgbaPtr), width, height);
  }

  createSolidTile(rgba32: number, width: number, height: number): number {
    return this.ex.e2_tile_create_solid(rgba32 >>> 0, width, height);
  }

  retain(id: number): number {
    return this.ex.e2_tile_retain(id);
  }

  release(id: number): number {
    return this.ex.e2_tile_release(id);
  }

  tileInfo(id: number): E2TileInfo | null {
    if (this.ex.e2_tile_info(id, this.toAddr(this.infoScratch)) !== 0) return null;
    const v = this.u32(this.infoScratch, 8);
    const flags = v[3]!;
    const m16 = v[7]!;
    return {
      width: v[0]!,
      height: v[1]!,
      tier: v[2]!,
      opaque: (flags & E2_FLAG_OPAQUE) !== 0,
      solid: (flags & E2_FLAG_SOLID) !== 0,
      solidRgba: v[4]!,
      m4Width: v[5]!,
      m4Height: v[6]!,
      m16Width: m16 & 0xffff,
      m16Height: m16 >>> 16,
    };
  }

  /** Read premultiplied RGBA8 into `dstPtr` at `level` (0=full, 1=m4, 2=m16). Returns bytes, 0=empty, -2=cold. */
  readPremul(id: number, dstPtr: number, level: 0 | 1 | 2): number {
    return this.ex.e2_tile_read_premul(id, this.toAddr(dstPtr), level);
  }

  /** Read straight RGBA8 into `dstPtr`. Returns bytes, -2=cold, -1=error. */
  readStraight(id: number, dstPtr: number): number {
    return this.ex.e2_tile_read_straight(id, this.toAddr(dstPtr));
  }

  demoteToWarm(targetBytes: number, maxTiles: number): number {
    return this.ex.e2_demote_to_warm(BigInt(Math.max(0, Math.floor(targetBytes))), maxTiles);
  }

  peekColdCandidate(outPtr: number, outCap: number): { id: number; len: number } | null {
    const len = this.ex.e2_peek_cold_candidate(
      this.toAddr(this.coldIdScratch),
      this.toAddr(outPtr),
      this.toAddr(outCap),
    );
    if (len <= 0) return null;
    const id = this.u32(this.coldIdScratch, 1)[0]!;
    return { id, len };
  }

  markCold(id: number, offset: number, len: number): number {
    return this.ex.e2_mark_cold(id, BigInt(Math.floor(offset)), len);
  }

  coldLocation(id: number): { offset: number; len: number } | null {
    if (this.ex.e2_cold_location(id, this.toAddr(this.coldLocScratch)) !== 0) return null;
    const v = this.u64(this.coldLocScratch, 2);
    return { offset: Number(v[0]!), len: Number(v[1]!) };
  }

  restoreCold(id: number, packedPtr: number, packedLen: number): number {
    return this.ex.e2_restore_cold(id, this.toAddr(packedPtr), this.toAddr(packedLen));
  }

  blendCoverage(
    baseId: number,
    covPtr: number,
    w: number,
    h: number,
    colorWord: number,
    alpha: number,
    erase: boolean,
  ): number {
    return this.ex.e2_tile_blend_coverage(baseId, this.toAddr(covPtr), w, h, colorWord >>> 0, alpha, erase ? 1 : 0);
  }

  dabDisc(
    covPtr: number,
    cellX: number,
    cellY: number,
    cx: number,
    cy: number,
    radius: number,
    hardness: number,
    flow: number,
    mode: 0 | 1,
  ): number {
    return this.ex.e2_dab_disc(this.toAddr(covPtr), cellX, cellY, cx, cy, radius, hardness, flow, mode);
  }

  stats(): E2MemStats {
    this.ex.e2_stats(this.toAddr(this.statsScratch));
    const v = this.u64(this.statsScratch, 6);
    return {
      tileCount: Number(v[0]!),
      hotBytes: Number(v[1]!),
      warmBytes: Number(v[2]!),
      coldBytes: Number(v[3]!),
      miniBytes: Number(v[4]!),
      budgetBytes: Number(v[5]!),
      linearMemoryBytes: this.memory.buffer.byteLength,
    };
  }
}
