import { boundsOf, matrixOf, placementOf } from '../core/transform';
import { ctx2d, newCanvas, newReadableCanvas } from '../core/canvas';
import { snapshotLayer } from '../core/tiles/layer';
import { TiledSurface, TILE } from '../core/tiles/surface';
import { breathe, finishSurface, tileOfCanvas } from '../core/tiles/ops';
import type { Size } from '../core/types';
import { proxyOf } from '../filters/tiled';
import type { ToolContext } from './types';

export interface SourceRect { x: number; y: number; width: number; height: number }
export interface ObjectSource {
  canvas: HTMLCanvasElement;
  /** Close-ups retain their original pixels for model input. */
  modelCanvas?: HTMLCanvasElement;
  identity: string;
  rect: SourceRect;
  /** Exact document-space crop, bounded by the canvas limit. */
  region?(reach: readonly number[]): Promise<ObjectSource>;
}

/** Model input capped to 1024 on its longest side, without flattening a layer. */
export async function tiledObjectSource(ctx: ToolContext, allLayers: boolean): Promise<ObjectSource | null> {
  const doc = ctx.store.doc, revision = ctx.store.revision(), active = ctx.store.activeLayer();
  const compositor = ctx.store.serviceCompositor;
  let surface: TiledSurface, bounds: SourceRect;
  if (allLayers) {
    // Stream bounded bands straight into the proxy. Do not build a temporary
    // tile for every pixel of a document whose pixels the model discards.
    const k = Math.min(1, 1024 / Math.max(doc.width, doc.height));
    const canvas = newCanvas(Math.max(1, Math.round(doc.width * k)), Math.max(1, Math.round(doc.height * k)));
    const c = ctx2d(canvas); c.imageSmoothingQuality = 'high';
    // Whole proxy pixels per band, each drawn from its exact source rectangle
    // with a tile-aligned margin, as `proxyOf` does and for the same measured
    // reason: rounding every band's destination warped the image on a grid.
    const kx = canvas.width / doc.width, ky = canvas.height / doc.height;
    const stepX = Math.max(1, Math.floor(2048 * kx)), stepY = Math.max(1, Math.floor(768 * ky)), margin = Math.ceil(8 / Math.min(kx, ky)) + 2;
    for (let dy = 0; dy < canvas.height; dy += stepY) for (let dx = 0; dx < canvas.width; dx += stepX) {
      await breathe();
      if (ctx.store.doc !== doc || ctx.store.revision() !== revision) return null;
      const dw = Math.min(stepX, canvas.width - dx), dh = Math.min(stepY, canvas.height - dy);
      const sx = dx / kx, sy = dy / ky, sw = dw / kx, sh = dh / ky;
      const x = Math.max(0, Math.floor((sx - margin) / TILE) * TILE), y = Math.max(0, Math.floor((sy - margin) / TILE) * TILE);
      const w = Math.min(doc.width, Math.ceil((sx + sw + margin) / TILE) * TILE) - x, h = Math.min(doc.height, Math.ceil((sy + sh + margin) / TILE) * TILE) - y;
      const band = await compositor.compositeBandAsync(doc, { x, y, w, h }, newCanvas(w, h));
      c.drawImage(band, sx - x, sy - y, sw, sh, dx, dy, dw, dh);
    }
    const region = async (reach: readonly number[]): Promise<ObjectSource> => {
      const x = Math.max(0, Math.floor(reach[0]!)), y = Math.max(0, Math.floor(reach[1]!));
      const w = Math.min(doc.width, Math.ceil(reach[2]!)) - x, h = Math.min(doc.height, Math.ceil(reach[3]!)) - y;
      if (w < 1 || h < 1 || Math.max(w, h) > 16384) throw new Error('The Object Selection close-up must fit within 16384 px.');
      const pixels = await compositor.compositeBandAsync(doc, { x, y, w, h }, newCanvas(w, h));
      if (ctx.store.doc !== doc || ctx.store.revision() !== revision) throw new Error('Object Selection source changed.');
      return { canvas: pixels, identity: `${revision}#merged:${x},${y},${w},${h}`, rect: { x, y, width: w, height: h } };
    };
    return { canvas, identity: `${revision}#tile-source:merged`, rect: { x: 0, y: 0, width: doc.width, height: doc.height }, region };
  } else {
    if (!active?.surface) return null;
    surface = active.surface;
    const b = boundsOf(placementOf(active), 0, 0, surface.width, surface.height);
    const x = Math.max(0, Math.floor(b.x)), y = Math.max(0, Math.floor(b.y));
    bounds = { x, y, width: Math.min(doc.width, Math.ceil(b.x + b.w)) - x,
      height: Math.min(doc.height, Math.ceil(b.y + b.h)) - y };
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
    // The proxy is laid out in layer pixels at its own resolution, then the
    // layer's whole plane maps it into the document, then the crop and `k`
    // map the document into this canvas. Building it from `x` and the scales
    // alone dropped a turn and folded a flip inside out.
    const m = matrixOf(placementOf(active));
    const s = k * surface.width / proxy.canvas.width;
    c.setTransform(m[0] * s, m[1] * s, m[2] * s, m[3] * s,
      (m[4] - bounds.x) * k, (m[5] - bounds.y) * k);
    c.drawImage(proxy.canvas, 0, 0);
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
    const canvas = newReadableCanvas(Math.min(TILE, doc.width - x), Math.min(TILE, doc.height - y));
    const c = ctx2d(canvas); c.imageSmoothingQuality = 'high';
    c.drawImage(mask, bounds.x - x, bounds.y - y, bounds.width, bounds.height);
    const tile = await tileOfCanvas(canvas); if (tile) out.tiles.set(ty * out.cols + tx, tile);
  }
  finishSurface(out); return out;
}
