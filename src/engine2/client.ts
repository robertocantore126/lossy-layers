import Engine2Worker from './engine2.worker?worker&inline';
import type { Engine2LayerSnapshot, Engine2WorkerReply, Engine2WorkerRequest } from './engine2.worker';
import { createSharedMemory64, Engine2SharedMem } from './sharedMem';
import { defaultEngine2BudgetBytes, Engine2MemoryBudget } from './memoryBudget';
import { Engine2DecodePool } from './decodePool';
import type { EngineTransformBox } from '../gpu/transformOverlay';
import type { BrushDabPoint } from './brush';
import wasm64MemUrl from './wasm/engine2_mem_64.wasm?url';

/**
 * Main-thread client for the Engine 2 WebGPU worker + shared wasm64 memory (Stage 2.1).
 */
export class Engine2Client {
  private worker: Worker | null = null;
  private memory: WebAssembly.Memory | null = null;
  private sharedMem: Engine2SharedMem | null = null;
  private budget: Engine2MemoryBudget | null = null;
  private decodePool: Engine2DecodePool | null = null;
  private inputEpochBuf: SharedArrayBuffer | null = null;
  private inputEpoch: Int32Array | null = null;
  private pending = new Map<number, { resolve: (r: Engine2WorkerReply) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  private initPromise: Promise<void> | null = null;

  /** Bump the shared atomic input epoch so background OPFS/warm work yields immediately. */
  noteInput(): void {
    if (this.inputEpoch) Atomics.add(this.inputEpoch, 0, 1);
  }

  get mem(): Engine2SharedMem | null {
    return this.sharedMem;
  }

  get decoder(): Engine2DecodePool | null {
    return this.decodePool;
  }

  async initialize(directCanvas?: OffscreenCanvas): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const budgetBytes = defaultEngine2BudgetBytes();
      this.memory = createSharedMemory64(16 * 1024 * 1024, budgetBytes);
      const { api, module } = await Engine2SharedMem.instantiate(wasm64MemUrl, this.memory, budgetBytes);
      this.sharedMem = api;
      this.budget = new Engine2MemoryBudget(api, undefined, budgetBytes);
      this.decodePool = new Engine2DecodePool(module, this.memory, this.budget);
      this.inputEpochBuf = new SharedArrayBuffer(4);
      this.inputEpoch = new Int32Array(this.inputEpochBuf);

      const worker = new Engine2Worker();
      this.worker = worker;
      worker.onmessage = (ev: MessageEvent<Engine2WorkerReply>) => {
        const slot = this.pending.get(ev.data.id);
        if (!slot) return;
        this.pending.delete(ev.data.id);
        if (ev.data.ok) slot.resolve(ev.data);
        else slot.reject(new Error(ev.data.error || 'Engine 2 worker error'));
      };
      worker.onerror = (e) => {
        const err = new Error(e.message || 'Engine 2 worker crashed');
        for (const s of this.pending.values()) s.reject(err);
        this.pending.clear();
      };

      const transfer: Transferable[] = directCanvas ? [directCanvas] : [];
      await this.call(
        {
          op: 'init',
          module,
          memory: this.memory,
          budgetBytes,
          inputEpochBuf: this.inputEpochBuf,
          directCanvas,
        },
        transfer,
      );
    })().catch((err) => {
      this.dispose();
      throw err;
    });
    return this.initPromise;
  }

  private call(req: Omit<Engine2WorkerRequest, 'id'>, transfer: Transferable[] = []): Promise<Engine2WorkerReply> {
    if (!this.worker) return Promise.reject(new Error('Engine 2 worker not started'));
    const id = this.nextId++;
    return new Promise<Engine2WorkerReply>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker!.postMessage({ ...req, id } satisfies Engine2WorkerRequest, transfer);
    });
  }

  async setScene(
    docWidth: number,
    docHeight: number,
    matte: [number, number, number, number],
    layers: Engine2LayerSnapshot[],
  ): Promise<void> {
    await this.initialize();
    await this.call({ op: 'scene', docWidth, docHeight, matte, layers });
  }

  async updateTransforms(deltas: Float32Array): Promise<void> {
    if (!this.worker) return;
    await this.call({ op: 'transformDelta', deltas }, [deltas.buffer as ArrayBuffer]);
  }

  async brushBegin(layerId: number, colorWord: number, opacity: number, erase: boolean): Promise<void> {
    await this.initialize();
    await this.call({ op: 'brushBegin', brushLayerId: layerId, brushColorWord: colorWord, brushOpacity: opacity, brushErase: erase });
  }

  async brushDabs(dabs: BrushDabPoint[]): Promise<void> {
    if (!this.worker || !dabs.length) return;
    await this.call({ op: 'brushDabs', brushDabs: dabs });
  }

  async brushCommit(layerId: number): Promise<void> {
    if (!this.worker) return;
    await this.call({ op: 'brushCommit', brushLayerId: layerId });
  }

  async render(
    view: { x: number; y: number; w: number; h: number; scale: number },
    transformBox: EngineTransformBox | null = null,
    chunkLayers = 64,
  ): Promise<Engine2WorkerReply> {
    await this.initialize();
    return this.call({ op: 'render', view, transformBox, chunkLayers });
  }

  dispose(): void {
    this.decodePool?.dispose();
    this.decodePool = null;
    if (this.worker) {
      try { this.worker.postMessage({ id: this.nextId++, op: 'dispose' } satisfies Engine2WorkerRequest); } catch {}
      this.worker.terminate();
      this.worker = null;
    }
    const err = new Error('Engine 2 client disposed');
    for (const s of this.pending.values()) s.reject(err);
    this.pending.clear();
    this.sharedMem?.dispose();
    this.sharedMem = null;
    this.initPromise = null;
  }
}
