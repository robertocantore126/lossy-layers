import { pinTile } from './residency';
import { flag } from '../flags';
import type { Layer } from '../types';
import { TiledSurface } from './surface';

/** Preserve accessors without accidentally materializing all pixels in a snapshot. */
export function snapshotLayer(layer: Layer): Layer {
  layer.surface?.flushRaster();layer.maskSurface?.flushRaster();
  return Object.defineProperties({}, Object.getOwnPropertyDescriptors(layer)) as Layer;
}
export function attachSurface(layer: Layer, surface?: TiledSurface, maskSurface?: TiledSurface): Layer {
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
