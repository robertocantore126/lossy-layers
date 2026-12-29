import { flag } from '../flags';

/**
 * Zero-copy `SharedArrayBuffer`-backed tile slab for worker pools.
 *
 * Allocates one shared buffer of `slotCount` fixed 256×256 RGBA8 (256 KB) slots
 * plus an atomic lock-free slot state table in the first 256 bytes.
 * Workers write decoded/filtered tiles directly into assigned slots with zero
 * `ArrayBuffer` allocations and zero `postMessage` buffer transfers.
 *
 * Automatically falls back when `!crossOriginIsolated`, `SharedArrayBuffer` is
 * unavailable, or `flag('sharedTileBuffers')` is off.
 */

export const SLAB_TILE_BYTES = 256 * 256 * 4;
const DATA_OFFSET = 1024; // Up to 256 Int32 slot states (256 * 4 = 1024 bytes), 256-byte aligned

export function canUseSharedTileSlab(): boolean {
  return typeof SharedArrayBuffer !== 'undefined' && globalThis.crossOriginIsolated === true && flag('sharedTileBuffers');
}

export class SharedTileSlab {
  readonly buffer: SharedArrayBuffer;
  readonly slotCount: number;
  private readonly states: Int32Array;
  private cursor = 0;

  constructor(slotCount = 64, existing?: SharedArrayBuffer) {
    this.slotCount = Math.max(1, Math.min(256, slotCount));
    const byteLen = DATA_OFFSET + this.slotCount * SLAB_TILE_BYTES;
    this.buffer = existing ?? new SharedArrayBuffer(byteLen);
    this.states = new Int32Array(this.buffer, 0, this.slotCount);
  }

  static attach(buffer: SharedArrayBuffer, slotCount: number): SharedTileSlab {
    return new SharedTileSlab(slotCount, buffer);
  }

  /** Atomically claim `count` free tile slots, or return null if the slab is full. */
  alloc(count: number): number[] | null {
    if (count <= 0 || count > this.slotCount) return null;
    const claimed: number[] = [];
    for (let k = 0; k < count; k++) {
      let found = -1;
      for (let i = 0; i < this.slotCount; i++) {
        const idx = (this.cursor + i) % this.slotCount;
        if (Atomics.compareExchange(this.states, idx, 0, 1) === 0) {
          found = idx;
          this.cursor = (idx + 1) % this.slotCount;
          break;
        }
      }
      if (found < 0) {
        for (const s of claimed) Atomics.store(this.states, s, 0);
        return null;
      }
      claimed.push(found);
    }
    return claimed;
  }

  /** Release one slot back to the slab. */
  free(slot: number): void {
    if (slot >= 0 && slot < this.slotCount) Atomics.store(this.states, slot, 0);
  }

  /** Release multiple slots back to the slab. */
  freeAll(slots: readonly number[]): void {
    for (const s of slots) this.free(s);
  }

  /** Zero-copy view of one 256×256 RGBA8 tile slot. */
  view(slot: number): Uint8Array {
    return new Uint8Array(this.buffer, DATA_OFFSET + slot * SLAB_TILE_BYTES, SLAB_TILE_BYTES);
  }

  /** Number of currently claimed slots (for diagnostics/tests). */
  inUse(): number {
    let n = 0;
    for (let i = 0; i < this.slotCount; i++) if (Atomics.load(this.states, i) !== 0) n++;
    return n;
  }
}
