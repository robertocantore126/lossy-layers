import { tracer } from './trace';

type Message = { id: number; error?: string };
interface Pending<R> { resolve(value: R): void; reject(error: Error): void }
/** Transfer-only worker pool; builders run only after a worker has been leased. */
export class WorkerPool<B extends object, R extends Message> {
  private idle: Worker[] = [];
  private all: Worker[] = [];
  private waiting: (() => void)[] = [];
  private pending = new Map<number, Pending<R>>();
  private workerIds = new WeakMap<Worker, number>();
  private nextWorkerId = 1;
  private nextId = 1;
  private closed = false;
  constructor(private factory: () => Worker, private size = Math.max(2, Math.min(8, (navigator.hardwareConcurrency || 4) - 1))) {}
  get capacity(): number { return this.size; }
  private create(): Worker {
    const worker = this.factory(); this.all.push(worker); this.workerIds.set(worker, this.nextWorkerId++);
    worker.onmessage = (event: MessageEvent<R>) => {
      const p = this.pending.get(event.data.id);
      if (!p) return;
      this.pending.delete(event.data.id); this.release(worker);
      if (event.data.error) p.reject(new Error(event.data.error)); else p.resolve(event.data);
    };
    worker.onerror = event => { event.preventDefault(); this.close(new Error(event.message || 'Worker failed')); };
    worker.onmessageerror = () => this.close(new Error('Worker message could not be decoded'));
    return worker;
  }
  private release(worker: Worker): void { if (!this.closed) { this.idle.push(worker); this.waiting.shift()?.(); } }
  private async acquire(signal?: AbortSignal, priority: 'high' | 'normal' = 'normal'): Promise<Worker> {
    for (;;) {
      if (this.closed) throw new Error('Worker pool closed');
      signal?.throwIfAborted();
      const worker = this.idle.pop(); if (worker) return worker;
      if (this.all.length < this.size) return this.create();
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          const idx = this.waiting.indexOf(wake);
          if (idx >= 0) this.waiting.splice(idx, 1);
          reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        if (priority === 'high') this.waiting.unshift(wake);
        else this.waiting.push(wake);
      });
    }
  }
  async run(make: () => Promise<[B, Transferable[]]> | [B, Transferable[]], signal?: AbortSignal, priority: 'high' | 'normal' = 'normal'): Promise<R> {
    const tracing = tracer.enabled;
    const queuedAt = tracing ? performance.now() : 0;
    const waitEnd = tracing ? tracer.begin('worker pool wait', 'worker-message', { pool: 'codec' }) : (_args?: Record<string, unknown>) => {};
    let worker: Worker;
    try { worker = await this.acquire(signal, priority); }
    catch (error) { waitEnd({ error: String(error) }); throw error; }
    const waitMs = tracing ? performance.now() - queuedAt : 0;
    waitEnd(tracing ? { waitMs: +waitMs.toFixed(2) } : undefined);
    let body: B, transfer: Transferable[];
    const prepareEnd = tracer.begin('worker request preparation', 'worker-message', { pool: 'codec' });
    try { signal?.throwIfAborted(); [body, transfer] = await make(); signal?.throwIfAborted(); }
    catch (error) { this.release(worker); throw error; }
    finally { prepareEnd(); }
    if (this.closed) throw new Error('Worker pool closed');
    const id = this.nextId++;
    const workerName = `Codec worker ${this.workerIds.get(worker) ?? 0}`;
    const end = tracing ? tracer.begin('worker message round-trip', 'worker-message', {
      pool: 'codec',
      worker: workerName,
      operation: (body as { op?: string }).op ?? 'unknown',
      queueMs: +waitMs.toFixed(2),
      transferables: transfer.length,
    }) : (_args?: Record<string, unknown>) => {};
    const sentAt = tracing ? performance.now() : 0;
    let result: R;
    try {
      result = await new Promise<R>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        try { worker.postMessage({ ...body, id, ...(tracing ? { trace: { worker: workerName } } : {}) }, transfer); }
        catch (error) { this.pending.delete(id); this.release(worker); reject(error as Error); }
      });
    } catch (error) { end({ error: String(error) }); throw error; }
    const timed = result as R & { workerTiming?: import('./trace').WorkerTiming; workerSpans?: import('./trace').WorkerTiming[] };
    const elapsedMs = tracing ? performance.now() - sentAt : 0;
    end({
      workerMs: timed.workerTiming?.durationMs,
      transportMs: tracing ? +Math.max(0, elapsedMs - (timed.workerTiming?.durationMs ?? 0)).toFixed(2) : undefined,
      ...(result.error ? { error: result.error } : {}),
    });
    if (tracing && timed.workerTiming) tracer.remoteSpan(workerName, timed.workerTiming, { pool: 'codec' });
    if (tracing) for (const span of timed.workerSpans ?? []) tracer.remoteSpan(workerName, span, { pool: 'codec' });
    signal?.throwIfAborted(); return result;
  }
  /** Start every worker now and give each one `body`, so the first real jobs do not wait for them to load. */
  warm(body: B): void {
    for (let n = this.size - this.all.length; n > 0; n--) void this.run(() => [body, []]).catch(() => {/* the job that needs it reports it */});
  }
  close(reason = new Error('Worker pool closed')): void {
    if (this.closed) return; this.closed = true;
    for (const worker of this.all) worker.terminate();
    for (const p of this.pending.values()) p.reject(reason); this.pending.clear();
    for (const wake of this.waiting.splice(0)) wake();
  }
}
