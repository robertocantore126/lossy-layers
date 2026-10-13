import StreamWorker from './stream.worker?worker&inline';
import { WorkerPool } from '../core/workerPool';
import type { Rect } from '../core/rect';
import { tracer } from '../core/trace';

interface Job { op: 'begin' | 'band' | 'finish'; width?: number; height?: number; quality?: number; passes?: number; pixels?: Uint8Array<ArrayBuffer> }
interface Reply { id: number; rows: number; error?: string; bytes?: Uint8Array<ArrayBuffer> }
export const BAND_PIXELS = 8_000_000;
export async function streamJpeg(width: number, height: number, quality: number, passes: number,
  read: (rect: Rect) => Promise<Uint8Array<ArrayBuffer>>, signal?: AbortSignal): Promise<Blob> {
  const pool = new WorkerPool<Job, Reply>(() => new StreamWorker(), 1);
  const end = tracer.begin('stream JPEG', 'encode', { width, height, passes });
  try {
    await pool.run(() => [{ op: 'begin', width, height, quality }, []], signal);
    const bandHeight = Math.max(1, Math.floor(BAND_PIXELS / width));
    for (let y = 0; y < height; y += bandHeight) {
      signal?.throwIfAborted();
      const pixels = await read({ x: 0, y, w: width, h: Math.min(bandHeight, height - y) });
      await pool.run(() => [{ op: 'band', pixels }, [pixels.buffer]], signal);
    }
    const result = await pool.run(() => [{ op: 'finish', passes }, []], signal);
    if (!result.bytes) throw new Error('JPEG stream returned no file');
    return new Blob([result.bytes], { type: 'image/jpeg' });
  } finally { pool.close(); end(); }
}
