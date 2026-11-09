import { guidedFilter } from './guided';

/** The guided filter off the page: see refine.ts `refineMaskAsync`. */
self.onmessage = (e: MessageEvent<{ id: number; full: Uint8ClampedArray; fullW: number; img: Uint8ClampedArray; x0: number; y0: number; W: number; H: number; r: number; binarize: boolean }>) => {
  const m = e.data;
  const alpha = guidedFilter(m.full, m.fullW, m.img, m.x0, m.y0, m.W, m.H, m.r, m.binarize);
  (self as unknown as Worker).postMessage({ id: m.id, alpha }, [alpha.buffer]);
};
