import { flag } from '../flags';
import type { Layer } from '../types';
import { TiledSurface } from './surface';

/** Preserve accessors without accidentally materializing all pixels in a snapshot. */
export function snapshotLayer(layer: Layer): Layer {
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
export function rasterRef(layer: Layer): HTMLCanvasElement { return layer.surface?.identity ?? layer.canvas; }
export function maskRef(layer: Layer): HTMLCanvasElement | null { return layer.maskSurface?.identity ?? layer.mask; }
export async function prepareLayers(layers: readonly Layer[]): Promise<void> {
  await Promise.all(layers.flatMap(l => [l.surface?.ready(), l.maskSurface?.ready()]));
}
