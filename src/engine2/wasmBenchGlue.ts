/**
 * Hand-written glue for `engine2_bench_32.wasm` and `engine2_bench_64.wasm`.
 *
 * No wasm-bindgen: all `usize` and pointer values cross the boundary as plain
 * numbers (wasm32) or BigInts (wasm64), converted in one place (`toAddr` /
 * `fromAddr`).
 */

type WasmAddr = number | bigint;

interface BenchExports {
  memory: WebAssembly.Memory;
  bench_ptr_size(): number;
  bench_alloc(len: WasmAddr): WasmAddr;
  bench_free(ptr: WasmAddr, len: WasmAddr): void;
  bench_blur(src: WasmAddr, dst: WasmAddr, width: WasmAddr, height: WasmAddr, radius: number): number;
  bench_dab(
    cov: WasmAddr,
    cellX: number,
    cellY: number,
    cx: number,
    cy: number,
    radius: number,
    hardness: number,
    flow: number,
    mode: number,
  ): number;
  bench_lz4_pack(src: WasmAddr, out: WasmAddr, outCap: WasmAddr): number;
  bench_lz4_unpack(packed: WasmAddr, packedLen: WasmAddr, out: WasmAddr): number;
}

export class WasmBenchModule {
  readonly memory: WebAssembly.Memory;
  readonly ptrSize: 4 | 8;
  readonly is64: boolean;
  private readonly ex: BenchExports;

  private constructor(instance: WebAssembly.Instance) {
    const ex = instance.exports as unknown as BenchExports;
    this.ex = ex;
    this.memory = ex.memory;
    const size = ex.bench_ptr_size();
    if (size !== 4 && size !== 8) {
      throw new Error(`Unexpected WASM pointer size: ${size}`);
    }
    this.ptrSize = size;
    this.is64 = size === 8;
  }

  /** Single conversion point for JS numbers -> wasm32 u32 / wasm64 u64 (BigInt). */
  private toAddr(value: number): WasmAddr {
    return this.is64 ? BigInt(value) : value;
  }

  /** Single conversion point for wasm32 u32 / wasm64 u64 (BigInt) -> JS number. */
  private fromAddr(value: WasmAddr): number {
    return typeof value === 'bigint' ? Number(value) : value;
  }

  static async load(url: string | URL): Promise<WasmBenchModule> {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to fetch ${String(url)}: HTTP ${response.status}`);
    }
    let instance: WebAssembly.Instance;
    try {
      ({ instance } = await WebAssembly.instantiateStreaming(response.clone()));
    } catch {
      ({ instance } = await WebAssembly.instantiate(await response.arrayBuffer()));
    }
    return new WasmBenchModule(instance);
  }

  alloc(len: number): number {
    return this.fromAddr(this.ex.bench_alloc(this.toAddr(len)));
  }

  free(ptr: number, len: number): void {
    this.ex.bench_free(this.toAddr(ptr), this.toAddr(len));
  }

  bytes(ptr: number, len: number): Uint8Array {
    return new Uint8Array(this.memory.buffer, ptr, len);
  }

  f32(ptr: number, count: number): Float32Array {
    return new Float32Array(this.memory.buffer, ptr, count);
  }

  blur(srcPtr: number, dstPtr: number, width: number, height: number, radius: number): number {
    return this.ex.bench_blur(
      this.toAddr(srcPtr),
      this.toAddr(dstPtr),
      this.toAddr(width),
      this.toAddr(height),
      radius,
    );
  }

  dab(
    covPtr: number,
    cellX: number,
    cellY: number,
    cx: number,
    cy: number,
    radius: number,
    hardness: number,
    flow: number,
    mode: number,
  ): number {
    return this.ex.bench_dab(this.toAddr(covPtr), cellX, cellY, cx, cy, radius, hardness, flow, mode);
  }

  lz4Pack(srcPtr: number, outPtr: number, outCap: number): number {
    return this.ex.bench_lz4_pack(this.toAddr(srcPtr), this.toAddr(outPtr), this.toAddr(outCap));
  }

  lz4Unpack(packedPtr: number, packedLen: number, outPtr: number): number {
    return this.ex.bench_lz4_unpack(this.toAddr(packedPtr), this.toAddr(packedLen), this.toAddr(outPtr));
  }
}
