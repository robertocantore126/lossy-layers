import type { DocState } from './types';

export type Category = 'layers' | 'historyOnly' | 'compositor' | 'fx' | 'crunch' | 'viewport' | 'tilesHot' | 'tilesWarm' | 'tilesCold' | 'tilesRaster';
const canvases = new Map<number, { ref: WeakRef<HTMLCanvasElement>; category: Category }>();
const ids = new WeakMap<HTMLCanvasElement, number>();
let nextId = 0;
const finalized = new FinalizationRegistry<number>(id => canvases.delete(id));
export function trackCanvas<T extends HTMLCanvasElement>(canvas: T, category: Category): T {
  let id = ids.get(canvas);
  if (id === undefined) { id = ++nextId; ids.set(canvas, id); finalized.register(canvas, id); }
  canvases.set(id, { ref: new WeakRef(canvas), category });
  return canvas;
}
export function documentCanvases(doc: Pick<DocState, 'layers'>, selection: HTMLCanvasElement | null = null): Set<HTMLCanvasElement> {
  const result = new Set<HTMLCanvasElement>();
  for (const l of doc.layers) { if (!l.surface) result.add(l.canvas); if (!l.maskSurface && l.mask) result.add(l.mask); }
  if (selection) result.add(selection);
  return result;
}
export function notebookCanvases(pages: readonly Pick<DocState, 'layers'>[], selection: HTMLCanvasElement | null = null): Set<HTMLCanvasElement> {
  const result = new Set<HTMLCanvasElement>();
  for (const doc of pages) {
    for (const c of documentCanvases(doc)) result.add(c);
  }
  if (selection) result.add(selection);
  return result;
}
export function canvasBytes(c: HTMLCanvasElement): number { return c.width * c.height * 4; }
const sources = new Set<() => { current: Set<HTMLCanvasElement>; history: Iterable<HTMLCanvasElement> }>();
export function registerMemorySource(source: () => { current: Set<HTMLCanvasElement>; history: Iterable<HTMLCanvasElement> }): () => void {
  sources.add(source); return () => sources.delete(source);
}
const byteSources = new Set<{ category: Category; read: () => number }>();
export function registerMemoryCounter(category: Category, read: () => number): () => void {
  const source = { category, read }; byteSources.add(source); return () => byteSources.delete(source);
}
export function bytesByCategory(): Record<Category, number> {
  const out = { layers: 0, historyOnly: 0, compositor: 0, fx: 0, crunch: 0, viewport: 0, tilesHot: 0, tilesWarm: 0, tilesCold: 0, tilesRaster: 0 };
  const live = new Set<HTMLCanvasElement>(), history = new Set<HTMLCanvasElement>();
  for (const source of sources) { const s = source(); for (const c of s.current) live.add(c); for (const c of s.history) history.add(c); }
  for (const c of live) out.layers += canvasBytes(c);
  for (const c of history) if (!live.has(c)) out.historyOnly += canvasBytes(c);
  for (const [id, entry] of canvases) {
    const c = entry.ref.deref();
    if (!c) { canvases.delete(id); continue; }
    if (!live.has(c) && !history.has(c)) out[entry.category] += canvasBytes(c);
  }
  for (const source of byteSources) out[source.category] += source.read();
  return out;
}
