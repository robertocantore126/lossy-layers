import DecodeWorker from './decode.worker?worker&inline';
import type { DecodeInitMsg, DecodeJobMsg, DecodeResultMsg } from './decode.worker';
import type { Engine2MemoryBudget } from './memoryBudget';

export interface DecodedSharedImage {
  width: number;
  height: number;
  cols: number;
  rows: number;
  /** Interleaved `[tileIndex, sharedTileId]` pairs in shared wasm64 memory. */
  tiles: Uint32Array;
}

interface PendingJob {
  id: number;
  blob: Blob;
  estimatedBytes: number;
  resolve: (res: DecodedSharedImage) => void;
  reject: (err: Error) => void;
}

/**
 * Parallel image decode pool (Stage 1.4).
 *
 * Each worker shares the single 64-bit WebAssembly.Memory, decodes its File/Blob
 * directly into immutable 256×256 shared tiles (with m4 and m16 minis built in
 * the same pass), and respects EXIF orientation and color profiles. Concurrency
 * is bounded by both CPU cores and remaining memory headroom.
 */
export class Engine2DecodePool {
  private workers: { worker: Worker; busy: boolean }[] = [];
  private queue: PendingJob[] = [];
  private nextId = 1;
  private inFlightBytes = 0;
  private readyPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(
    private readonly module: WebAssembly.Module,
    private readonly memory: WebAssembly.Memory,
    private readonly budget?: Engine2MemoryBudget,
    private readonly maxWorkers = Math.max(2, Math.min(6, (typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 4) - 1)),
  ) {}

  private ensureReady(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = (async () => {
      const initPromises: Promise<void>[] = [];
      for (let i = 0; i < this.maxWorkers; i++) {
        const worker = new DecodeWorker();
        const slot = { worker, busy: true };
        this.workers.push(slot);
        initPromises.push(
          new Promise<void>((resolve, reject) => {
            worker.onmessage = (ev: MessageEvent<DecodeResultMsg>) => {
              if (ev.data.error) reject(new Error(ev.data.error));
              else {
                slot.busy = false;
                resolve();
              }
            };
            worker.onerror = (e) => reject(new Error(e.message || 'Decode worker failed'));
            const init: DecodeInitMsg = { op: 'init', module: this.module, memory: this.memory };
            worker.postMessage(init);
          }),
        );
      }
      await Promise.all(initPromises);
    })();
    return this.readyPromise;
  }

  /** Decode one File/Blob directly into shared wasm64 tiles. */
  async decode(blob: Blob): Promise<DecodedSharedImage> {
    if (this.disposed) throw new Error('Engine2DecodePool disposed');
    await this.ensureReady();
    // Conservative memory estimate for one decoded image (~100 MB for a 24 MP photo).
    const estimatedBytes = Math.max(16 * 1024 * 1024, Math.min(256 * 1024 * 1024, blob.size * 12));
    return new Promise<DecodedSharedImage>((resolve, reject) => {
      this.queue.push({ id: this.nextId++, blob, estimatedBytes, resolve, reject });
      void this.pump();
    });
  }

  /** Decode multiple Files/Blobs in parallel, bounded by worker count and memory budget. */
  decodeMany(blobs: readonly Blob[]): Promise<DecodedSharedImage[]> {
    return Promise.all(blobs.map((b) => this.decode(b)));
  }

  private async pump(): Promise<void> {
    if (this.disposed || !this.queue.length) return;
    const maxConcurrentBytes = Math.max(256 * 1024 * 1024, Math.floor((this.budget?.bytes ?? 2 * 1024 * 1024 * 1024) * 0.5));
    for (const slot of this.workers) {
      if (slot.busy || !this.queue.length) continue;
      const next = this.queue[0]!;
      // Allow at least one decode in flight; gate additional parallel decodes by memory headroom.
      if (this.inFlightBytes > 0 && this.inFlightBytes + next.estimatedBytes > maxConcurrentBytes) {
        break;
      }
      this.queue.shift();
      slot.busy = true;
      this.inFlightBytes += next.estimatedBytes;
      if (this.budget) {
        await this.budget.enforce(next.estimatedBytes);
      }
      const finish = (err: Error | null, res?: DecodedSharedImage) => {
        slot.busy = false;
        this.inFlightBytes = Math.max(0, this.inFlightBytes - next.estimatedBytes);
        if (err) next.reject(err);
        else next.resolve(res!);
        void this.pump();
      };
      slot.worker.onmessage = (ev: MessageEvent<DecodeResultMsg>) => {
        const d = ev.data;
        if (d.id !== next.id) return;
        if (d.error) finish(new Error(d.error));
        else finish(null, { width: d.width!, height: d.height!, cols: d.cols!, rows: d.rows!, tiles: d.tiles! });
      };
      slot.worker.onerror = (e) => finish(new Error(e.message || 'Decode worker error'));
      const msg: DecodeJobMsg = { op: 'decode', id: next.id, blob: next.blob };
      slot.worker.postMessage(msg);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const slot of this.workers) slot.worker.terminate();
    this.workers = [];
    for (const j of this.queue) j.reject(new Error('Engine2DecodePool disposed'));
    this.queue = [];
  }
}
