type Message = { id: number; error?: string };
interface Pending<R> { resolve(value: R): void; reject(error: Error): void }
/** Transfer-only worker pool; builders run only after a worker has been leased. */
export class WorkerPool<B extends object, R extends Message> {
  private idle: Worker[] = [];
  private all: Worker[] = [];
  private waiting: (() => void)[] = [];
  private pending = new Map<number, Pending<R>>();
  private nextId = 1;
  private closed = false;
  constructor(private factory: () => Worker, private size = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 2))) {}
  get capacity(): number { return this.size; }
  private create(): Worker {
    const worker = this.factory(); this.all.push(worker);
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
  private async acquire(signal?: AbortSignal): Promise<Worker> {
    for (;;) {
      if (this.closed) throw new Error('Worker pool closed');
      signal?.throwIfAborted();
      const worker = this.idle.pop(); if (worker) return worker;
      if (this.all.length < this.size) return this.create();
      await new Promise<void>(resolve => this.waiting.push(resolve));
    }
  }
  async run(make: () => Promise<[B, Transferable[]]> | [B, Transferable[]], signal?: AbortSignal): Promise<R> {
    const worker = await this.acquire(signal);
    let body: B, transfer: Transferable[];
    try { signal?.throwIfAborted(); [body, transfer] = await make(); signal?.throwIfAborted(); }
    catch (error) { this.release(worker); throw error; }
    if (this.closed) throw new Error('Worker pool closed');
    const id = this.nextId++;
    const result = await new Promise<R>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { worker.postMessage({ ...body, id }, transfer); }
      catch (error) { this.pending.delete(id); this.release(worker); reject(error as Error); }
    });
    signal?.throwIfAborted(); return result;
  }
  close(reason = new Error('Worker pool closed')): void {
    if (this.closed) return; this.closed = true;
    for (const worker of this.all) worker.terminate();
    for (const p of this.pending.values()) p.reject(reason); this.pending.clear();
    for (const wake of this.waiting.splice(0)) wake();
  }
}
