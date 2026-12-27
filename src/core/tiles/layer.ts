import { pinTile } from './residency';
import { flag } from '../flags';
import type { Layer } from '../types';
import { TiledSurface } from './surface';

/**
 * Which own keys of a layer hold data and which hold accessors, in order.
 * Reading every descriptor for every copy cost ~11 µs a layer, and a view
 * worker copies all of a 4096-layer document for each tile it renders (16 % of
 * the workers' time); with the shape kept, a copy is ~3.5 µs. The key count is
 * checked on every copy; a property turned from data into an accessor keeps the
 * count, so whatever redefines one on a live layer calls `forgetLayerShape`.
 */
const shapes = new WeakMap<Layer, { count: number; keys: (string | symbol)[]; accessors: Map<string | symbol, PropertyDescriptor> }>();
export function forgetLayerShape(layer: Layer): void { shapes.delete(layer); }
/** Preserve accessors without accidentally materializing all pixels in a snapshot. */
export function snapshotLayer(layer: Layer): Layer {
  layer.surface?.flushRaster();layer.maskSurface?.flushRaster();
  const keys = Reflect.ownKeys(layer);
  let shape = shapes.get(layer);
  if (!shape || shape.count !== keys.length) {
    const d = Object.getOwnPropertyDescriptors(layer), accessors = new Map<string | symbol, PropertyDescriptor>();
    for (const k of keys) if (!('value' in d[k as keyof typeof d]!)) accessors.set(k, d[k as keyof typeof d]!);
    shape = { count: keys.length, keys, accessors }; shapes.set(layer, shape);
  }
  const out: Record<string | symbol, unknown> = {}, source = layer as unknown as Record<string | symbol, unknown>;
  for (const k of shape.keys) { const a = shape.accessors.get(k); if (a) Object.defineProperty(out, k, a); else out[k] = source[k]; }
  return out as unknown as Layer;
}
/** Whether two layer records hold the very same values, accessors aside (they read the surfaces, which are compared). */
export function sameRecord(a: Layer, b: Layer): boolean {
  const keys = Reflect.ownKeys(a);
  if (keys.length !== Reflect.ownKeys(b).length) return false;
  const x = a as unknown as Record<string | symbol, unknown>, y = b as unknown as Record<string | symbol, unknown>;
  const tiled = a.surface !== undefined && b.surface !== undefined;
  for (const k of keys) {
    if (tiled && (k === 'canvas' || k === 'mask')) continue;
    if (!Object.hasOwn(b, k) || x[k] !== y[k]) return false;
  }
  return true;
}
export function attachSurface(layer: Layer, surface?: TiledSurface, maskSurface?: TiledSurface): Layer {
  forgetLayerShape(layer);
  if (!flag('tiles') && !surface) return layer;
  const pixels = surface ?? layer.surface ?? TiledSurface.fromCanvas(layer.canvas);
  const mask = maskSurface ?? layer.maskSurface ?? (layer.mask ? TiledSurface.fromCanvas(layer.mask) : undefined);
  layer.surface = pixels; layer.maskSurface = mask;
  Object.defineProperties(layer, {
    canvas: { configurable: true, enumerable: true,
      get(this: Layer) { return this.surface!.materialize(); },
      set(this: Layer, canvas: HTMLCanvasElement) { this.surface = TiledSurface.fromCanvas(canvas); },
    },
    mask: { configurable: true, enumerable: true,
      get(this: Layer) { return this.maskSurface?.materialize() ?? null; },
      set(this: Layer, canvas: HTMLCanvasElement | null) { this.maskSurface = canvas ? TiledSurface.fromCanvas(canvas) : undefined; },
    },
  });
  return layer;
}
export function rasterRef(layer: Layer): HTMLCanvasElement { layer.surface?.flushRaster();return layer.surface?.identity ?? layer.canvas; }
export function maskRef(layer: Layer): HTMLCanvasElement | null { layer.maskSurface?.flushRaster();return layer.maskSurface?.identity ?? layer.mask; }
export async function prepareLayers(layers: readonly Layer[]): Promise<void> {
  for(const layer of layers){layer.surface?.flushRaster();layer.maskSurface?.flushRaster();}
  await Promise.all(layers.flatMap(l => [l.surface?.ready(), l.maskSurface?.ready()]));
}

export function pinLayers(layers: readonly Layer[]): () => void {
  const releases: (() => void)[] = [], ids = new Set<number>();
  for (const layer of layers) for (const surface of [layer.surface, layer.maskSurface]) for (const tile of surface?.tiles.values() ?? []) if (!ids.has(tile.id)) { ids.add(tile.id); releases.push(pinTile(tile)); }
  return () => { for (const release of releases) release(); };
}
