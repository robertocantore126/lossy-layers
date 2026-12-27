import KernelWorker from './kernel.worker?worker&inline';
import type { KernelJob, KernelResult } from './kernel.worker';

export type { KernelId, KernelJob, KernelResult } from './kernel.worker';

interface Lane {
  worker: Worker;
  inFlight: number;
  pending: Map<number, { resolve: (r: KernelResult) => void; reject: (e: Error) => void }>;
}

/**
 * Parallel pool of WASM SIMD kernel workers (Part 4 `kernelPool`).
 * Size: hardware threads minus 3, clamped to [2, 8].
 */
export class KernelPool {
  readonly size: number;
  private lanes: Lane[] = [];
  private next = 0;
  private disposed = false;

  private constructor(size: number) {
    this.size = size;
  }

  static defaultSize(): number {
    const cores = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 4;
    return Math.max(2, Math.min(8, cores - 3));
  }

  static async create(url: string, size = KernelPool.defaultSize()): Promise<KernelPool> {
    const pool = new KernelPool(Math.max(1, Math.min(8, Math.floor(size))));
    try {
      const ready: Promise<void>[] = [];
      for (let i = 0; i < pool.size; i++) {
        const lane: Lane = { worker: new KernelWorker(), inFlight: 0, pending: new Map() };
        const initId = ++pool.next;
        ready.push(new Promise<void>((resolve, reject) => {
          lane.worker.onmessage = (event: MessageEvent<{ id: number; ready?: boolean; result?: KernelResult; error?: string }>) => {
            if (event.data.id === initId) {
              if (event.data.error) reject(new Error(event.data.error));
              else resolve();
              return;
            }
            const p = lane.pending.get(event.data.id);
            if (!p) return;
            lane.pending.delete(event.data.id);
            lane.inFlight = Math.max(0, lane.inFlight - 1);
            if (event.data.error) p.reject(new Error(event.data.error));
            else if (event.data.result) p.resolve(event.data.result);
            else p.reject(new Error('Kernel worker returned empty reply'));
          };
          lane.worker.onerror = (event) => {
            const err = new Error(event.message || 'Kernel worker error');
            reject(err);
            for (const p of lane.pending.values()) p.reject(err);
            lane.pending.clear();
            lane.inFlight = 0;
          };
          lane.worker.postMessage({ id: initId, url });
        }));
        pool.lanes.push(lane);
      }
      await Promise.all(ready);
      return pool;
    } catch (error) {
      pool.dispose();
      throw error;
    }
  }

  /** Total jobs currently in flight across all lanes. */
  get inFlight(): number {
    let n = 0;
    for (const l of this.lanes) n += l.inFlight;
    return n;
  }

  /** Dispatch one kernel job to the least-busy worker, transferring its buffers. */
  run(job: KernelJob): Promise<KernelResult> {
    if (this.disposed || !this.lanes.length) return Promise.reject(new Error('Kernel pool closed'));
    let best = this.lanes[0]!;
    for (let i = 1; i < this.lanes.length; i++) {
      if (this.lanes[i]!.inFlight < best.inFlight) best = this.lanes[i]!;
    }
    const id = ++this.next;
    best.inFlight++;
    const transfer: Transferable[] = [job.input];
    if (job.coverage) transfer.push(job.coverage);
    if (job.original) transfer.push(job.original);
    return new Promise<KernelResult>((resolve, reject) => {
      best.pending.set(id, { resolve, reject });
      try {
        best.worker.postMessage({ id, job }, transfer);
      } catch (error) {
        best.pending.delete(id);
        best.inFlight = Math.max(0, best.inFlight - 1);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const lane of this.lanes) {
      for (const p of lane.pending.values()) p.reject(new Error('Kernel pool closed'));
      lane.pending.clear();
      lane.worker.terminate();
    }
    this.lanes = [];
  }
}
