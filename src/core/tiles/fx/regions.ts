import { FxTiles } from './glue';

export interface RegionTile {
  x: number;
  y: number;
  wasmId?: number;
  solid?: number;
  /** First contact with a bitmap-backed tile; padded 256² RGBA. */
  bytes?: ArrayBuffer;
}

export interface GaussianRegionRequest {
  width: number;
  height: number;
  fill: number;
  x: number;
  y: number;
  radius: number;
  tiles: RegionTile[];
  preserveAlpha?: boolean;
}

export interface GaussianRegionReply {
  wasmId: number;
  width: number;
  height: number;
  inputBytes: number;
  /** Largest temporary Rust allocation; f64 RGBA intermediate. */
  kernelScratchBytes: number;
  tilesRead: number;
}

/** Kept separate so a region operation cannot accidentally call materialize. */
export class FxRegions {
  private tilePtr: number;
  private inputPtr = 0;
  private outputPtr = 0;
  private capacity = 0;

  constructor(private api: FxTiles, private store: number) {
    this.tilePtr = api.alloc(FxTiles.TILE_BYTES);
  }

  dispose(): void {
    this.api.free(this.tilePtr, FxTiles.TILE_BYTES);
    if (this.capacity) {
      this.api.free(this.inputPtr, this.capacity);
      this.api.free(this.outputPtr, this.capacity);
    }
    this.capacity = 0;
  }

  /** One immutable output tile. The caller owns rollback of earlier replies. */
  gaussian(request: GaussianRegionRequest): GaussianRegionReply {
    const { width, height, x, y, radius } = request;
    if (![width, height, x, y].every(Number.isSafeInteger) || width < 1 || height < 1 || x < 0 || y < 0 || x >= width || y >= height || x % 256 || y % 256) {
      throw new Error('invalid region dimensions or unaligned output tile');
    }
    if (!Number.isFinite(radius) || radius < 0 || radius > 60) throw new Error('invalid Gaussian radius');
    const halo = radius === 0 ? 0 : Math.ceil(radius * 3 + 1);
    const w = Math.min(256, width - x), h = Math.min(256, height - y);
    const pw = w + 2 * halo, ph = h + 2 * halo, length = pw * ph * 4;
    if (length > this.capacity) {
      if (this.capacity) {
        this.api.free(this.inputPtr, this.capacity);
        this.api.free(this.outputPtr, this.capacity);
      }
      this.capacity = length;
      this.inputPtr = this.api.alloc(length);
      this.outputPtr = this.api.alloc(length);
    }
    const bx = x - halo, by = y - halo;
    new Uint32Array(this.api.memory.buffer, this.inputPtr, length / 4).fill(request.fill >>> 0);
    let tilesRead = 0;
    const seen = new Set<string>();
    for (const tile of request.tiles) {
      if (!Number.isSafeInteger(tile.x) || !Number.isSafeInteger(tile.y) || tile.x < 0 || tile.y < 0 || tile.x >= width || tile.y >= height || tile.x % 256 || tile.y % 256) throw new Error('invalid source tile');
      const key = `${tile.x}:${tile.y}`;
      if (seen.has(key)) throw new Error('duplicate source tile');
      seen.add(key);
      const tw = Math.min(256, width - tile.x), th = Math.min(256, height - tile.y);
      const left = tile.x === 0 ? 0 : Math.max(0, tile.x - bx);
      const top = tile.y === 0 ? 0 : Math.max(0, tile.y - by);
      const right = tile.x + tw === width ? pw : Math.min(pw, tile.x + tw - bx);
      const bottom = tile.y + th === height ? ph : Math.min(ph, tile.y + th - by);
      if (right <= left || bottom <= top) continue;
      if (tile.solid === undefined) {
        if (tile.wasmId !== undefined) {
          const n = this.api.getStreaming(this.store, tile.wasmId, this.tilePtr);
          if (n !== FxTiles.TILE_BYTES) throw new Error(`region source ${tile.wasmId}: ${this.api.lastError(this.store)}`);
          tilesRead++;
        } else {
          if (tile.bytes?.byteLength !== FxTiles.TILE_BYTES) throw new Error('source tile has no pixels');
          this.api.view(this.tilePtr, FxTiles.TILE_BYTES).set(new Uint8Array(tile.bytes));
        }
      }
      // getStreaming can grow WASM memory: views are always reacquired after it.
      const input = new Uint32Array(this.api.memory.buffer, this.inputPtr, length / 4);
      const source = new Uint32Array(this.api.memory.buffer, this.tilePtr, 256 * 256);
      for (let py = top; py < bottom; py++) {
        const sy = Math.max(0, Math.min(height - 1, by + py)) - tile.y;
        if (tile.solid !== undefined) {
          input.fill(tile.solid >>> 0, py * pw + left, py * pw + right);
          continue;
        }
        for (let px = left; px < right; px++) {
          const sx = Math.max(0, Math.min(width - 1, bx + px)) - tile.x;
          input[py * pw + px] = source[sy * 256 + sx]!;
        }
      }
    }
    // The kernel is in Rust/WASM. No Canvas or ImageBitmap is created here.
    const result = this.api.gaussianRgba(this.inputPtr, length, pw, ph, radius, this.outputPtr, length);
    if (result !== 0) throw new Error(`Gaussian kernel rejected block (${result})`);
    const output = this.api.view(this.outputPtr, length);
    const tileBytes = this.api.view(this.tilePtr, FxTiles.TILE_BYTES);
    tileBytes.fill(0);
    const input = this.api.view(this.inputPtr, length);
    for (let row = 0; row < h; row++) {
      const from = ((row + halo) * pw + halo) * 4;
      tileBytes.set(output.subarray(from, from + w * 4), row * 256 * 4);
      if (request.preserveAlpha) for (let col = 0; col < w; col++) {
        const dst = (row * 256 + col) * 4, src = from + col * 4;
        const alpha = input[src + 3]!;
        if (tileBytes[dst + 3] === 0 && alpha) tileBytes.set(input.subarray(src, src + 3), dst);
        tileBytes[dst + 3] = alpha;
      }
    }
    const wasmId = this.api.put(this.store, this.tilePtr);
    if (wasmId < 0) throw new Error(`region output: ${this.api.lastError(this.store)}`);
    try {
      this.api.pump(this.store, 3);
      return { wasmId, width: w, height: h, inputBytes: length, kernelScratchBytes: radius === 0 ? 0 : length * 8, tilesRead };
    } catch (error) {
      this.api.evict(this.store, wasmId);
      throw error;
    }
  }
}
