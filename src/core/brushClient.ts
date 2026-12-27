import BrushWorker from './brushWorker?worker&inline';
import type { Dab } from './brush-coverage';

/** What a stroke hears back from the worker. */
export interface BrushListener {
  /** The cells the batch in flight changed, whole: every dab up to that batch is in them. */
  cells(cells: { tx: number; ty: number; cov: Float32Array }[]): void;
  /** The worker is gone, or works for a newer stroke: finish on the main thread. */
  lost(): void;
}

/**
 * Main-thread end of the brush worker (flag `dabKernel`).
 *
 * The worker runs the same `CoverageMap.stamp` as the main thread, on doubles,
 * so a stroke is the same picture whichever side laid a dab. One batch is in
 * flight at a time and the dabs laid meanwhile make the next one, so a slow
 * machine gets bigger batches instead of a queue of stale answers.
 */
export class BrushWorkerClient {
  private worker: Worker | null = null;
  private ready = false;
  private failed = false;
  private strokeId = 0;
  private listener: BrushListener | null = null;

  /** Loaded and usable now. The first call starts the worker; strokes stay on the main thread until it answers. */
  get available(): boolean {
    if (this.failed || typeof Worker === 'undefined') return false;
    if (!this.worker) this.start();
    return this.ready;
  }

  /** A stroke is being computed in the worker. */
  get active(): boolean { return this.listener !== null; }

  private start(): void {
    try {
      const w = new BrushWorker();
      w.onmessage = (event: MessageEvent<{ op: string; strokeId?: number; cells?: { tx: number; ty: number; cov: Float32Array }[]; error?: string }>) => {
        const m = event.data;
        if (m.op === 'ready') { this.ready = true; return; }
        if (m.op === 'error') { this.fail(m.error ?? 'unknown'); return; }
        if (m.op === 'cells' && m.strokeId === this.strokeId) this.listener?.cells(m.cells ?? []);
      };
      w.onerror = (event) => { event.preventDefault(); this.fail(event.message); };
      this.worker = w;
    } catch (error) { this.fail(String(error)); }
  }

  private fail(message: string): void {
    console.warn('Brush worker stopped; strokes are drawn on the main thread:', message);
    this.failed = true;
    this.ready = false;
    this.worker?.terminate();
    this.worker = null;
    const l = this.listener;
    this.listener = null;
    l?.lost();
  }

  /** Start a stroke. The one before it, if it is still open, goes on by itself. */
  begin(width: number, height: number, hardness: number, listener: BrushListener): number {
    const before = this.listener;
    this.listener = null;
    before?.lost();
    this.strokeId++;
    this.listener = listener;
    this.worker!.postMessage({ op: 'begin', strokeId: this.strokeId, width, height, hardness });
    return this.strokeId;
  }

  send(strokeId: number, dabs: readonly Dab[]): void {
    if (strokeId !== this.strokeId || !this.listener || !this.worker) return;
    const packed = new Float64Array(dabs.length * 7);
    dabs.forEach((d, i) => packed.set([d.x, d.y, d.radius, d.angle, d.roundness, d.flow, d.ceiling], i * 7));
    this.worker.postMessage({ op: 'dabs', strokeId, dabs: packed }, [packed.buffer]);
  }

  finish(strokeId: number): void {
    if (strokeId !== this.strokeId || !this.listener) return;
    this.listener = null;
    this.worker?.postMessage({ op: 'end', strokeId });
  }
}
