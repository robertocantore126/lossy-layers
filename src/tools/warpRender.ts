import WarpWorker from '../core/warp.worker?worker&inline';
import { WorkerPool } from '../core/workerPool';
import { renderWarp, type WarpParams, type WarpSource } from '../core/warp';

/**
 * Warps render pixel by pixel, which on a large layer takes seconds. Here they
 * run in workers, so the app stays live; the sandboxed build, which cannot
 * start workers, renders them in place as before.
 */
interface Job { params: WarpParams; src?: WarpSource; key?: number }
interface Reply { id: number; error?: string; pixels: Uint8ClampedArray<ArrayBuffer>; width: number; height: number }

const canUseWorkers = (): boolean => typeof Worker !== 'undefined' && globalThis.origin !== 'null';
const toImage = (r: Reply): ImageData => new ImageData(r.pixels, r.width, r.height);

let previewPool: WorkerPool<Job, Reply> | undefined;
let sentKey: number | null = null;
/** One worker, which keeps the source: a drag sends its pixels once. */
export async function warpPreview(src: WarpSource, key: number, params: WarpParams): Promise<ImageData> {
  if (!canUseWorkers()) return renderWarp(src, params);
  const pool = previewPool ??= new WorkerPool<Job, Reply>(() => new WarpWorker(), 1);
  const reply = await pool.run(() => [sentKey === key ? { params, key } : { params, key, src }, []]);
  sentKey = key;
  return toImage(reply);
}

let applyPool: WorkerPool<Job, Reply> | undefined;
/** The full-size result, cut into bands, one per worker. */
export async function warpFull(src: WarpSource, params: WarpParams): Promise<ImageData> {
  const { out, k } = params, width = Math.max(1, Math.round(out.w * k)), height = Math.max(1, Math.round(out.h * k));
  if (!canUseWorkers() || height < 256) return renderWarp(src, params);
  const pool = applyPool ??= new WorkerPool<Job, Reply>(() => new WarpWorker());
  const bands = Math.min(4, pool.capacity), result = new ImageData(width, height);
  await Promise.all(Array.from({ length: bands }, async (_, i) => {
    const r0 = Math.floor((height * i) / bands), r1 = Math.floor((height * (i + 1)) / bands);
    const band = { ...params, out: { x: out.x, y: out.y + r0 / k, w: out.w, h: (r1 - r0) / k } };
    const reply = await pool.run(() => [{ params: band, src }, []]);
    result.data.set(reply.pixels, r0 * width * 4);
  }));
  return result;
}
