import CodecWorker from './codec.worker?worker&inline';
import type { CodecRequest, CodecResponse } from './codecTypes';

type Body = CodecRequest extends infer R ? R extends { id: number } ? Omit<R, 'id'> : never : never;

interface Pending {
  resolve(msg: CodecResponse): void;
  reject(e: Error): void;
}

/**
 * A few codec workers for one save or one open, then gone.
 *
 * A job's message is built only when a worker is free to take it, so a save
 * holds at most one band's ImageBitmap per worker rather than a bitmap of
 * every layer at once.
 */
export class CodecPool {
  private idle: Worker[] = [];
  private all: Worker[] = [];
  private waiting: (() => void)[] = [];
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private closed = false;

  constructor(size = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 4) - 1))) {
    for (let i = 0; i < size; i++) {
      const w = new CodecWorker();
      w.onmessage = (ev: MessageEvent<CodecResponse>) => {
        const p = this.pending.get(ev.data.id);
        if (!p) return;
        this.pending.delete(ev.data.id);
        this.release(w);
        if ('error' in ev.data) p.reject(new Error(ev.data.error));
        else p.resolve(ev.data);
      };
      w.onerror = (ev) => {
        ev.preventDefault();
        this.close(new Error(ev.message || 'A codec worker failed.'));
      };
      this.all.push(w);
      this.idle.push(w);
    }
  }

  private release(w: Worker): void {
    this.idle.push(w);
    this.waiting.shift()?.();
  }

  private async acquire(): Promise<Worker> {
    while (!this.idle.length) {
      if (this.closed) throw new Error('The codec pool was closed.');
      await new Promise<void>((res) => this.waiting.push(res));
    }
    if (this.closed) throw new Error('The codec pool was closed.');
    return this.idle.pop()!;
  }

  /** Runs one job; `make` builds its message once a worker is free. */
  async run(make: () => Promise<[Body, Transferable[]]>): Promise<CodecResponse> {
    const w = await this.acquire();
    let body: Body, transfer: Transferable[];
    try {
      [body, transfer] = await make();
    } catch (e) {
      this.release(w);
      throw e;
    }
    if (this.closed) throw new Error('The codec pool was closed.');
    const id = this.nextId++;
    return new Promise<CodecResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      w.postMessage({ ...body, id }, transfer);
    });
  }

  close(reason = new Error('The codec pool was closed.')): void {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.all) w.terminate();
    for (const p of this.pending.values()) p.reject(reason);
    this.pending.clear();
    for (const wake of this.waiting.splice(0)) wake();
  }
}
