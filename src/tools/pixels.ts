import PixelWorker from './pixels.worker?worker&inline';
import { ctx2d, newCanvas } from '../core/canvas';
interface Reply { id: number; bitmap?: ImageBitmap; empty?: boolean; edges?: Float32Array; width?: number; height?: number; error?: string }
let worker: Worker | null = null, serial = 0;
const pending = new Map<number, { resolve(reply: Reply): void; reject(error: Error): void }>();
async function run(source: HTMLCanvasElement, args: Record<string, unknown>): Promise<Reply> {
  if (!worker) {
    worker = new PixelWorker();
    worker.onmessage = (event: MessageEvent<Reply>) => {
      const reply = event.data, job = pending.get(reply.id); pending.delete(reply.id);
      if (!job) { reply.bitmap?.close(); return; }
      if (reply.error) job.reject(new Error(reply.error)); else job.resolve(reply);
    };
    const target = worker;
    const fail = (error: Error): void => {
      if (worker !== target) return;
      for (const job of pending.values()) job.reject(error);
      pending.clear(); target.terminate(); worker = null;
    };
    worker.onerror = event => fail(new Error(event.message || 'Pixel worker failed.'));
    worker.onmessageerror = () => fail(new Error('Pixel worker response could not be read.'));
  }
  const target = worker, bitmap = await createImageBitmap(source), id = ++serial;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try { if (!target || worker !== target) throw new Error('Pixel worker unavailable.'); target.postMessage({ id, bitmap, ...args }, [bitmap]); }
    catch (e) { bitmap.close(); pending.delete(id); reject(e); }
  });
}
export async function floodAsync(source: HTMLCanvasElement, x: number, y: number, tolerance: number, contiguous: boolean, antiAlias = false): Promise<HTMLCanvasElement | null> {
  const reply = await run(source, { kind: 'flood', x, y, tolerance, contiguous, antiAlias });
  if (!reply.bitmap) return null;
  const out = newCanvas(reply.bitmap.width, reply.bitmap.height);
  ctx2d(out).drawImage(reply.bitmap, 0, 0); reply.bitmap.close(); return out;
}
export async function edgesAsync(source: HTMLCanvasElement, cap: number): Promise<{ edges: Float32Array; width: number; height: number }> {
  const reply = await run(source, { kind: 'edges', cap });
  return { edges: reply.edges!, width: reply.width!, height: reply.height! };
}
