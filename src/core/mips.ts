import { registerMemoryCounter } from './memory';
import { contentRef } from './canvas';
import { tileBudget } from './budget';
import { tracer } from './trace';

interface Mip { image: ImageBitmap; scale: number; used: number; owner: WeakRef<HTMLCanvasElement> }
const cache = new Map<string, Mip>();
const pending = new Set<string>();
const listeners = new Set<() => void>();
let generation = 0, clock = 0, revision = 0;
export function mipVersion(): number { return revision; }
export function onMipReady(fn: () => void): () => void { listeners.add(fn); return () => listeners.delete(fn); }
export function purgeMips(): void {
  generation++; for (const m of cache.values()) m.image.close(); cache.clear(); pending.clear(); revision++;
}
export function mipBytes(): number { let bytes = 0; for (const m of cache.values()) bytes += m.image.width * m.image.height * 4; return bytes; }
function trim(): void {
  let bytes = mipBytes();
  for (const [key, mip] of [...cache].sort((a, b) => a[1].used - b[1].used)) {
    if (mip.owner.deref() && bytes <= tileBudget() / 4) continue;
    bytes -= mip.image.width * mip.image.height * 4; mip.image.close(); cache.delete(key);
  }
}
/** Asynchronous proxy, using the nearest power-of-two level above the requested scale. */
export function mipFor(canvas: HTMLCanvasElement, scale: number): { image: CanvasImageSource; scale: number } {
  if (scale > .5 || scale <= 0 || typeof createImageBitmap !== 'function') return { image: canvas, scale: 1 };
  const level = Math.max(1, Math.floor(-Math.log2(scale))), k = 2 ** -level;
  const id = contentRef(canvas).id, key = `${id}:${canvas.width}:${canvas.height}:${level}`;
  const hit = cache.get(key); if (hit) { hit.used = ++clock; return hit; }
  if (!pending.has(key)) {
    pending.add(key); const epoch = generation, end = tracer.begin('mip', 'render', { level });
    void createImageBitmap(canvas, { resizeWidth: Math.max(1, Math.ceil(canvas.width * k)), resizeHeight: Math.max(1, Math.ceil(canvas.height * k)), resizeQuality: 'high' }).then(image => {
      if (epoch !== generation || contentRef(canvas).id !== id) { image.close(); return; }
      cache.set(key, { image, scale: k, used: ++clock, owner: new WeakRef(canvas) }); trim(); revision++;
      for (const fn of listeners) fn();
    }).catch(() => {}).finally(() => { if (epoch === generation) pending.delete(key); end(); });
  }
  return { image: canvas, scale: 1 };
}

registerMemoryCounter('compositor', mipBytes);
