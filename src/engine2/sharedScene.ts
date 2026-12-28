/**
 * Leap 6: Zero-serialization `SharedArrayBuffer`-backed flat scene table.
 *
 * Main thread writes only changed layer indices directly into shared memory
 * and bumps the atomic revision + dirty range `[dirtyStart, dirtyEnd)`.
 * The engine worker reads the exact same typed arrays with zero structured-clone
 * copies and zero JS object allocations.
 */

const HEADER_U32S = 8; // [revision, count, capacity, dirtyStart, dirtyEnd, docW, docH, matteRgba]
// Per-layer stride = 12 words (48 bytes):
// [id(u32), parentIdx(i32), flags(u32), blend(u32), opacity(f32), x(f32), y(f32), sx(f32), sy(f32), rot(f32), w(u32), h(u32)]
export const SHARED_LAYER_STRIDE = 12;

export class SharedSceneBuffer {
  readonly buffer: SharedArrayBuffer;
  readonly header: Int32Array;
  readonly u32: Uint32Array;
  readonly i32: Int32Array;
  readonly f32: Float32Array;
  readonly capacity: number;

  constructor(bufferOrCapacity: SharedArrayBuffer | number) {
    if (typeof bufferOrCapacity === 'number') {
      this.capacity = Math.max(64, bufferOrCapacity);
      const byteLen = (HEADER_U32S + this.capacity * SHARED_LAYER_STRIDE) * 4;
      this.buffer = new SharedArrayBuffer(byteLen);
      this.header = new Int32Array(this.buffer, 0, HEADER_U32S);
      Atomics.store(this.header, 2, this.capacity);
      Atomics.store(this.header, 3, this.capacity);
      Atomics.store(this.header, 4, 0);
    } else {
      this.buffer = bufferOrCapacity;
      this.header = new Int32Array(this.buffer, 0, HEADER_U32S);
      this.capacity = Atomics.load(this.header, 2);
    }
    this.u32 = new Uint32Array(this.buffer, HEADER_U32S * 4);
    this.i32 = new Int32Array(this.buffer, HEADER_U32S * 4);
    this.f32 = new Float32Array(this.buffer, HEADER_U32S * 4);
  }

  get revision(): number {
    return Atomics.load(this.header, 0);
  }

  get count(): number {
    return Atomics.load(this.header, 1);
  }

  setCount(count: number, docW: number, docH: number, matteRgba: number): void {
    Atomics.store(this.header, 1, Math.min(this.capacity, count));
    Atomics.store(this.header, 5, docW);
    Atomics.store(this.header, 6, docH);
    Atomics.store(this.header, 7, matteRgba | 0);
    this.markDirtyRange(0, count);
  }

  writeLayer(
    idx: number,
    id: number,
    parentIdx: number,
    flags: number,
    blend: number,
    opacity: number,
    x: number,
    y: number,
    scaleX: number,
    scaleY: number,
    rotation: number,
    width: number,
    height: number,
  ): void {
    if (idx < 0 || idx >= this.capacity) return;
    const o = idx * SHARED_LAYER_STRIDE;
    this.u32[o] = id >>> 0;
    this.i32[o + 1] = parentIdx | 0;
    this.u32[o + 2] = flags >>> 0;
    this.u32[o + 3] = blend >>> 0;
    this.f32[o + 4] = opacity;
    this.f32[o + 5] = x;
    this.f32[o + 6] = y;
    this.f32[o + 7] = scaleX;
    this.f32[o + 8] = scaleY;
    this.f32[o + 9] = rotation;
    this.u32[o + 10] = width >>> 0;
    this.u32[o + 11] = height >>> 0;
  }

  /** Fast transform-only update for dragged layers (zero allocations). */
  writeTransform(idx: number, x: number, y: number, scaleX: number, scaleY: number, rotation: number): void {
    if (idx < 0 || idx >= this.capacity) return;
    const o = idx * SHARED_LAYER_STRIDE;
    this.f32[o + 5] = x;
    this.f32[o + 6] = y;
    this.f32[o + 7] = scaleX;
    this.f32[o + 8] = scaleY;
    this.f32[o + 9] = rotation;
  }

  /** Publish a dirty index range `[start, end)` and bump the atomic revision. */
  markDirtyRange(start: number, end: number): void {
    const curStart = Atomics.load(this.header, 3);
    const curEnd = Atomics.load(this.header, 4);
    Atomics.store(this.header, 3, Math.min(curStart, start));
    Atomics.store(this.header, 4, Math.max(curEnd, end));
    Atomics.add(this.header, 0, 1);
  }

  /** Consume the current dirty range on the engine worker side. */
  takeDirtyRange(): { start: number; end: number; revision: number } {
    const revision = Atomics.load(this.header, 0);
    const start = Atomics.exchange(this.header, 3, this.capacity);
    const end = Atomics.exchange(this.header, 4, 0);
    return { start, end, revision };
  }
}
