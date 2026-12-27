import BrushWorker from './brushWorker?worker&inline';
import wasmUrl from './tiles/fx/fx_tiles.wasm?url';
import { flag } from './flags';

/**
 * Main-thread client for the dedicated Rust SIMD brush worker (Part 8.4 `dabKernel`).
 *
 * Collects disc dabs into a small Float32Array and transfers them once per
 * animation frame to `brushWorker.ts`, which runs `fx_dab_disc` in WASM SIMD
 * and posts back changed 64×64 coverage cells (or forwards them over a
 * `MessagePort` directly to the store worker).
 */
export class BrushWorkerClient {
  private worker: Worker | null = null;
  private ready = false;
  private failed = false;
  private strokeId = 0;
  private pendingDabs: number[] = [];
  private onCells: ((strokeId: number, cells: { tx: number; ty: number; cov: Float32Array }[], done: boolean) => void) | null = null;

  constructor(onCells?: (strokeId: number, cells: { tx: number; ty: number; cov: Float32Array }[], done: boolean) => void) {
    this.onCells = onCells ?? null;
  }

  get available(): boolean {
    return flag('dabKernel') && !this.failed && typeof Worker !== 'undefined';
  }

  private ensureWorker(storePort?: MessagePort): boolean {
    if (!this.available) return false;
    if (this.worker) return true;
    try {
      const w = new BrushWorker();
      w.onmessage = (event: MessageEvent<{ op: string; strokeId?: number; cells?: { tx: number; ty: number; cov: ArrayBuffer }[]; done?: boolean; error?: string }>) => {
        if (event.data.op === 'ready') {
          this.ready = true;
          this.flush();
          return;
        }
        if (event.data.op === 'coverageCells' && event.data.cells) {
          const decoded = event.data.cells.map(c => ({ tx: c.tx, ty: c.ty, cov: new Float32Array(c.cov) }));
          this.onCells?.(event.data.strokeId ?? this.strokeId, decoded, Boolean(event.data.done));
          return;
        }
        if (event.data.op === 'error') {
          console.warn('BrushWorker error:', event.data.error);
        }
      };
      w.onerror = () => { this.failed = true; this.dispose(); };
      const transfer: Transferable[] = storePort ? [storePort] : [];
      w.postMessage({ op: 'init', wasmUrl, ...(storePort ? { port: storePort } : {}) }, transfer);
      this.worker = w;
      return true;
    } catch {
      this.failed = true;
      return false;
    }
  }

  beginStroke(storePort?: MessagePort): number {
    this.strokeId++;
    this.pendingDabs = [];
    if (this.ensureWorker(storePort) && this.worker) {
      this.worker.postMessage({ op: 'reset' });
    }
    return this.strokeId;
  }

  pushDab(cx: number, cy: number, radius: number, hardness: number, flow: number, mode: 0 | 1): void {
    this.pendingDabs.push(cx, cy, radius, hardness, flow, mode);
  }

  flush(view?: [number, number, number, number]): void {
    if (!this.worker || !this.ready || !this.pendingDabs.length) return;
    const arr = new Float32Array(this.pendingDabs);
    this.pendingDabs = [];
    this.worker.postMessage({ op: 'dabs', strokeId: this.strokeId, dabs: arr.buffer, view }, [arr.buffer]);
  }

  finishStroke(): void {
    this.flush();
    if (this.worker && this.ready) {
      this.worker.postMessage({ op: 'finish', strokeId: this.strokeId });
    }
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
    this.ready = false;
    this.pendingDabs = [];
  }
}
