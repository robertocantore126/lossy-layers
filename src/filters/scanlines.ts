import { clamp, ctx2d, newCanvas } from '../core/canvas';
import { rect } from '../core/rect';
import { breathe, finishSurface } from '../core/tiles/ops';
import { evictNow } from '../core/tiles/residency';
import { makeTile, TiledSurface, TILE } from '../core/tiles/surface';
import type { ParamValues } from '../core/types';
import { bool, num, str, type Filter } from './types';

/** A whole line, not a halo: causal state and sort runs survive tile boundaries. */
export async function scanlineSurface(source: TiledSurface, f: Filter, values: ParamValues, signal?: AbortSignal): Promise<TiledSurface> {
  const vertical = f.scanlineVertical?.(values) ?? false;
  const length = vertical ? source.height : source.width, lines = vertical ? source.width : source.height;
  const out = new TiledSurface(source.width, source.height);
  // Only one 256-line band of straight RGBA and one line of working storage.
  for (let band = 0; band < lines; band += TILE) {
    const count = Math.min(TILE, lines - band), chunks: { x: number; y: number; w: number; h: number; data: Uint8ClampedArray<ArrayBuffer> }[] = [];
    for (let offset = 0; offset < length; offset += TILE) {
      await breathe(); signal?.throwIfAborted();
      const span = Math.min(TILE, length - offset);
      const r = vertical ? rect(band, offset, count, span) : rect(offset, band, span, count);
      await source.ready(r);
      const pixels = source.materialize(r);
      chunks.push({ ...r, data: ctx2d(pixels).getImageData(0, 0, r.w, r.h).data });
    }
    const line = new Uint8ClampedArray(length * 4);
    for (let k = 0; k < count; k++) {
      await breathe(); signal?.throwIfAborted();
      for (const chunk of chunks) {
        const start = vertical ? chunk.y : chunk.x, span = vertical ? chunk.h : chunk.w;
        for (let j = 0; j < span; j++) {
          const from = (vertical ? j * chunk.w + k : k * chunk.w + j) * 4;
          line.set(chunk.data.subarray(from, from + 4), (start + j) * 4);
        }
      }
      f.scanline!(line, values);
      for (const chunk of chunks) {
        const start = vertical ? chunk.y : chunk.x, span = vertical ? chunk.h : chunk.w;
        for (let j = 0; j < span; j++) {
          const to = (vertical ? j * chunk.w + k : k * chunk.w + j) * 4;
          chunk.data.set(line.subarray((start + j) * 4, (start + j + 1) * 4), to);
        }
      }
    }
    for (const chunk of chunks) {
      await breathe(); signal?.throwIfAborted();
      const canvas = newCanvas(chunk.w, chunk.h);
      ctx2d(canvas).putImageData(new ImageData(chunk.data, chunk.w, chunk.h), 0, 0);
      out.tiles.set(Math.floor(chunk.y / TILE) * out.cols + Math.floor(chunk.x / TILE), makeTile(chunk.w, chunk.h, { hot: await createImageBitmap(canvas) }));
    }
    await evictNow();
  }
  return finishSurface(out);
}

export function sortLine(d: Uint8ClampedArray, values: ParamValues): void {
  const lo = num(values, 'low', 60), hi = num(values, 'high', 220), rev = bool(values, 'reverse');
  const u32 = new Uint32Array(d.buffer, d.byteOffset, d.length >> 2), run: number[] = [], keys: number[] = [];
  const flush = (end: number): void => {
    if (run.length > 1) {
      const order = run.map((_, k) => k).sort((a, b) => rev ? keys[b]! - keys[a]! : keys[a]! - keys[b]!);
      const vals = order.map(k => run[k]!), start = end - run.length;
      for (let k = 0; k < vals.length; k++) u32[start + k] = vals[k]!;
    }
    run.length = keys.length = 0;
  };
  for (let i = 0; i < u32.length; i++) {
    const p = i * 4, l = 0.299 * d[p]! + 0.587 * d[p + 1]! + 0.114 * d[p + 2]!;
    if (l >= lo && l <= hi && d[p + 3]! > 0) { run.push(u32[i]!); keys.push(l); }
    else flush(i);
  }
  flush(u32.length);
}

export const sortVertical = (values: ParamValues): boolean => str(values, 'dir', 'h') === 'v';

function lowpass(row: Float32Array, g: number, k: number, passes: number): void {
  const a1 = 1 / (1 + g * (g + k)), a2 = g * a1, a3 = g * a2;
  for (let p = 0; p < passes; p++) {
    let ic1 = 0, ic2 = row[0]!;
    for (let i = 0; i < row.length; i++) {
      const v3 = row[i]! - ic2, v1 = a1 * ic1 + a2 * v3, v2 = ic2 + a2 * ic1 + a3 * v3;
      ic1 = 2 * v1 - ic1; ic2 = 2 * v2 - ic2; row[i] = v2;
    }
  }
}

export function tapeLine(d: Uint8ClampedArray, values: ParamValues): void {
  const w = d.length / 4, k = 1 / Math.max(0.1, num(values, 'q', 0.71)), passes = Math.max(1, Math.round(num(values, 'stages', 1)));
  const rate = w / 52e-6, gain = (hz: number): number => Math.tan(Math.PI * clamp(hz / rate, 1e-5, 0.49));
  const gl = gain(num(values, 'luma', 1200) * 1000), gc = gain(num(values, 'chroma', 200) * 1000);
  const y = new Float32Array(w), u = new Float32Array(w), v = new Float32Array(w), a = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const i = x * 4, al = d[i + 3]! / 255, r = d[i]! * al, g = d[i + 1]! * al, b = d[i + 2]! * al;
    y[x] = 0.299 * r + 0.587 * g + 0.114 * b;
    u[x] = -0.14713 * r - 0.28886 * g + 0.436 * b;
    v[x] = 0.615 * r - 0.51499 * g - 0.10001 * b;
    a[x] = al;
  }
  lowpass(y, gl, k, passes); lowpass(u, gc, k, passes); lowpass(v, gc, k, passes); lowpass(a, gl, k, passes);
  for (let x = 0; x < w; x++) {
    const i = x * 4, al = clamp(a[x]!, 0, 1);
    if (al < 1 / 512) { d.fill(0, i, i + 4); continue; }
    const yy = y[x]!, uu = u[x]!, vv = v[x]!;
    d[i] = clamp((yy + 1.13983 * vv) / al, 0, 255);
    d[i + 1] = clamp((yy - 0.39465 * uu - 0.58060 * vv) / al, 0, 255);
    d[i + 2] = clamp((yy + 2.03211 * uu) / al, 0, 255);
    d[i + 3] = Math.round(al * 255);
  }
}
