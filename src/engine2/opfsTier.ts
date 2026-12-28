import { E2_TILE_BYTES, type Engine2SharedMem } from './sharedMem';

interface SyncAccessHandle {
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  truncate(newSize: number): void;
  getSize(): number;
  close(): void;
}

const SCRATCH_FILENAME = 'lossy-engine2-cold.bin';
const PACK_CAP = E2_TILE_BYTES + 65536;

/**
 * Three-tier residency manager (Stage 1.3):
 *   Tier 1 (Hot):  Raw 256x256 straight-RGBA8 in shared wasm64 memory.
 *   Tier 2 (Warm): Planar/sparse LZ4-compressed bytes in shared wasm64 memory.
 *   Tier 3 (Cold): Append-only OPFS scratch file written in bounded background
 *                  slices via SyncAccessHandle so user input is never blocked.
 */
export class Engine2OpfsTier {
  private handle: SyncAccessHandle | null = null;
  private writeOffset = 0;
  private scratchPtr = 0;
  private staging: Uint8Array | null = null;
  private closed = false;
  private available = false;

  constructor(
    private readonly mem: Engine2SharedMem,
    private readonly isPreempted: () => boolean = () => false,
  ) {}

  get isAvailable(): boolean {
    return this.available && !this.closed;
  }

  /** Open or create the OPFS scratch file inside a worker context. */
  async open(): Promise<boolean> {
    if (this.closed) return false;
    if (this.handle) return true;
    try {
      const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
      if (!storage || typeof storage.getDirectory !== 'function') return false;
      const root = await storage.getDirectory();
      const fileHandle = await root.getFileHandle(SCRATCH_FILENAME, { create: true });
      const createSync = (fileHandle as unknown as { createSyncAccessHandle?: () => Promise<SyncAccessHandle> })
        .createSyncAccessHandle;
      if (typeof createSync !== 'function') return false;
      this.handle = await createSync.call(fileHandle);
      this.handle.truncate(0);
      this.writeOffset = 0;
      this.scratchPtr = this.mem.alloc(PACK_CAP);
      this.staging = new Uint8Array(PACK_CAP);
      this.available = this.scratchPtr > 0;
      return this.available;
    } catch {
      this.available = false;
      return false;
    }
  }

  /**
   * Background pump: demotes LRU hot tiles to LZ4 warm, then spills LRU warm
   * tiles to OPFS until RAM usage is below `targetBytes` or `budgetMs` elapses.
   * Stops immediately if `isPreempted()` signals active user input.
   */
  pumpBackground(targetBytes: number, budgetMs = 4): number {
    if (this.closed || this.isPreempted()) return 0;
    const start = performance.now();
    // Step 1: Hot -> Warm (LZ4 in shared memory).
    this.mem.demoteToWarm(targetBytes, 32);
    if (!this.handle || !this.staging || !this.scratchPtr) return 0;

    // Step 2: Warm -> Cold (OPFS), bounded by time slice and preempted on input.
    let spilled = 0;
    while (!this.isPreempted() && performance.now() - start < budgetMs) {
      const s = this.mem.stats();
      if (s.hotBytes + s.warmBytes + s.miniBytes <= targetBytes) break;
      const cand = this.mem.peekColdCandidate(this.scratchPtr, PACK_CAP);
      if (!cand) break;
      // Copy out of SharedArrayBuffer into a non-shared view for SyncAccessHandle.write().
      const view = this.staging.subarray(0, cand.len);
      view.set(this.mem.u8(this.scratchPtr, cand.len));
      const offset = this.writeOffset;
      const written = this.handle.write(view, { at: offset });
      if (written !== cand.len) break;
      this.writeOffset += written;
      this.mem.markCold(cand.id, offset, written);
      spilled++;
    }
    return spilled;
  }

  /**
   * Restore a cold tile from OPFS back into Warm shared memory.
   * Returns true if the tile is now readable in shared memory.
   */
  restoreCold(tileId: number): boolean {
    if (this.closed || !this.handle || !this.staging || !this.scratchPtr) return false;
    const loc = this.mem.coldLocation(tileId);
    if (!loc || loc.len <= 0 || loc.len > PACK_CAP) return false;
    const view = this.staging.subarray(0, loc.len);
    const read = this.handle.read(view, { at: loc.offset });
    if (read !== loc.len) return false;
    this.mem.u8(this.scratchPtr, loc.len).set(view);
    return this.mem.restoreCold(tileId, this.scratchPtr, loc.len) === 0;
  }

  close(): void {
    this.closed = true;
    this.available = false;
    try {
      this.handle?.flush();
      this.handle?.truncate(0);
      this.handle?.close();
    } catch {
      // Best-effort cleanup.
    }
    this.handle = null;
    if (this.scratchPtr) {
      this.mem.free(this.scratchPtr, PACK_CAP);
      this.scratchPtr = 0;
    }
    this.staging = null;
  }
}
