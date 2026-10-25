import { ctx2d, newCanvas } from '../core/canvas';
import { Compositor } from '../core/compositor';
import { snapshotLayer } from '../core/tiles/layer';
import { TiledSurface, TILE } from '../core/tiles/surface';
import { breathe, finishSurface, tileOfCanvas } from '../core/tiles/ops';
import type { Size } from '../core/types';
import { proxyOf } from '../filters/tiled';
import type { ToolContext } from './types';

export interface SourceRect { x: number; y: number; width: number; height: number }
export interface ObjectSource {
  canvas: HTMLCanvasElement;
  identity: string;
  rect: SourceRect;
  /** Exact document-space crop, bounded by the canvas limit. */
  region?(reach: readonly number[]): Promise<ObjectSource>;
}

/** Model input capped to 1024 on its longest side, without flattening a layer. */
export async function tiledObjectSource(ctx: ToolContext, allLayers: boolean): Promise<ObjectSource | null> {
  const doc = ctx.store.doc, revision = ctx.store.revision(), active = ctx.store.activeLayer();
  const compositor = new Compositor();
  let surface: TiledSurface, bounds: SourceRect;
  if (allLayers) {
    surface = await compositor.compositeSurface(doc);
    bounds = { x: 0, y: 0, width: doc.width, height: doc.height };
  } else {
    if (!active?.surface) return null;
    surface = active.surface;
    const x = Math.max(0, Math.floor(active.x)), y = Math.max(0, Math.floor(active.y));
    bounds = { x, y, width: Math.min(doc.width, Math.ceil(active.x + surface.width * active.scale)) - x,
      height: Math.min(doc.height, Math.ceil(active.y + surface.height * active.scale)) - y };
    if (bounds.width < 4 || bounds.height < 4) return null;
  }
  const maxSide = Math.max(surface.width, surface.height);
  const budget = surface.width * surface.height * Math.min(1, 1024 / maxSide) ** 2;
  const proxy = await proxyOf(surface, budget);
  if (!allLayers && active?.maskEnabled && (active.maskSurface || active.mask)) {
    const m = active.maskSurface ? (await proxyOf(active.maskSurface, budget)).canvas : active.mask!;
    const c = ctx2d(proxy.canvas); c.globalCompositeOperation = 'destination-in';
    c.drawImage(m, 0, 0, proxy.canvas.width, proxy.canvas.height); c.globalCompositeOperation = 'source-over';
  }
  let canvas = proxy.canvas;
  if (!allLayers && active) {
    const k = Math.min(1, 1024 / Math.max(bounds.width, bounds.height));
    canvas = newCanvas(Math.max(1, Math.round(bounds.width * k)), Math.max(1, Math.round(bounds.height * k)));
    const c = ctx2d(canvas); c.imageSmoothingQuality = 'high';
    c.drawImage(proxy.canvas, (active.x - bounds.x) * k, (active.y - bounds.y) * k,
      surface.width * active.scale * k, surface.height * active.scale * k);
  }
  const current = (): boolean => ctx.store.doc === doc && ctx.store.revision() === revision &&
    (allLayers || (ctx.store.layers.includes(active!) && active!.surface === surface));
  if (!current()) return null;
  const identity = `${revision}#tile-source:${allLayers ? 'merged' : active!.id}`;
  const region = async (reach: readonly number[]): Promise<ObjectSource> => {
    const x = Math.max(bounds.x, Math.floor(reach[0]!)), y = Math.max(bounds.y, Math.floor(reach[1]!));
    const w = Math.min(bounds.x + bounds.width, Math.ceil(reach[2]!)) - x;
    const h = Math.min(bounds.y + bounds.height, Math.ceil(reach[3]!)) - y;
    if (w < 1 || h < 1 || Math.max(w, h) > 16384) throw new Error('The Object Selection close-up must fit within 16384 px.');
    if (!current()) throw new Error('Object Selection source changed.');
    const area = { x, y, w, h }, pixels = newCanvas(w, h);
    if (allLayers) await compositor.compositeBandAsync(doc, area, pixels);
    else {
      // A single layer, masked but without opacity, styles or blend mode, as
      // the original source() samples it. Copy descriptors, never spread it.
      const layer = snapshotLayer(active!); layer.opacity = 1; layer.blend = 'source-over';
      layer.visible = true; layer.styles = null; layer.parent = null; layer.clip = false;
      await compositor.compositeBandAsync({ ...doc, layers: [layer], matte: 'rgba(0,0,0,0)' }, area, pixels);
    }
    if (!current()) throw new Error('Object Selection source changed.');
    return { canvas: pixels, rect: { x, y, width: w, height: h }, identity: `${identity}#${x},${y},${w},${h}` };
  };
  return { canvas, identity, rect: bounds, region };
}

export function sourcePoint(src: ObjectSource, x: number, y: number): { x: number; y: number } {
  return { x: (x - src.rect.x) * src.canvas.width / src.rect.width,
    y: (y - src.rect.y) * src.canvas.height / src.rect.height };
}

/** Place a model's small mask directly into document tiles. */
export async function objectMaskSurface(mask: HTMLCanvasElement, bounds: SourceRect, doc: Size): Promise<TiledSurface> {
  const out = new TiledSurface(doc.width, doc.height);
  const x0 = Math.max(0, Math.floor(bounds.x / TILE)), y0 = Math.max(0, Math.floor(bounds.y / TILE));
  const x1 = Math.min(out.cols, Math.ceil((bounds.x + bounds.width) / TILE));
  const y1 = Math.min(Math.ceil(doc.height / TILE), Math.ceil((bounds.y + bounds.height) / TILE));
  for (let ty = y0; ty < y1; ty++) for (let tx = x0; tx < x1; tx++) {
    await breathe();
    const x = tx * TILE, y = ty * TILE;
    const canvas = newCanvas(Math.min(TILE, doc.width - x), Math.min(TILE, doc.height - y));
    const c = ctx2d(canvas); c.imageSmoothingQuality = 'high';
    c.drawImage(mask, bounds.x - x, bounds.y - y, bounds.width, bounds.height);
    const tile = await tileOfCanvas(canvas); if (tile) out.tiles.set(ty * out.cols + tx, tile);
  }
  finishSurface(out); return out;
}
