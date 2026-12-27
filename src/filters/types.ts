import type { ParamSpec, ParamValues } from '../core/types';

/**
 * A filter transforms one canvas into another. It never sees the layer stack,
 * the store, or the DOM, which keeps every filter trivially testable and means
 * the same filter can later run on a selection or a preview thumbnail.
 */
/** A colour in, a colour out, all channels 0..1; the result goes into `out`. */
export type ColourMap = (r: number, g: number, b: number, out: [number, number, number]) => void;

export interface Filter {
  /** Deterministic pixel-local or halo-bounded algorithm, safe in the worker registry. */
  readonly pure?: boolean;
  /** Pure only for the bitmap tile protocol; leaves legacy ImageData dispatch unchanged. */
  readonly tilePure?: boolean;
  readonly id: string;
  readonly label: string;
  /** Groups the filter list into sections. */
  readonly group: string;
  readonly params: readonly ParamSpec[];
  /** Full scanline transform, streamed a tile band at a time (causal/sort kernels). */
  scanline?(rgba: Uint8ClampedArray, values: ParamValues): void;
  scanlineVertical?(values: ParamValues): boolean;
  apply(src: HTMLCanvasElement, values: ParamValues): HTMLCanvasElement;
  /** Each channel's result depends on that channel alone: a 256-pixel ramp put through `apply` describes the filter. */
  readonly tone?: boolean;
  /** The result depends on the pixel's colour alone: the GPU renderers draw it from a sampled cube (cube.ts). */
  colourMap?(values: ParamValues): ColourMap;
  /** Retain the global vertical raster origin in bounded-width strips (native Canvas precision). */
  readonly rasterBands?: 'vertical' | 'horizontal';
  /** Position-aware block: origin is the block's top-left in the whole layer. */
  applyAt?(src: HTMLCanvasElement, values: ParamValues, originX: number, originY: number, layerW: number, layerH: number): HTMLCanvasElement;
  /**
   * A per-tile implementation (`applyAt`, `scanline`, `rasterBands`) exists but its result
   * is not byte-identical to `apply` yet. Saying so in the type keeps the filter refused
   * above 16384 px and inside a tiled selection, instead of letting the tile runner
   * silently produce pixels nothing compares against the canvas path.
   */
  readonly tileUnproven?: boolean;
  /**
   * The `rasterBands` result is byte-identical only while a strip spans the whole
   * layer in the band direction (wrapping slices, a block grid scaled to the
   * layer). Above the strip window (16384 px) the filter is refused instead.
   */
  readonly wholeBands?: boolean;
  /** Input reach for applyAt; unlike halo this does not promise translation invariance. */
  tileHalo?(values: ParamValues, layerW: number, layerH: number): number;
  /**
   * How far, in pixels, the filter reads past an output pixel. Declaring it
   * says the result depends only on a pixel's neighbourhood, not on where it
   * is, which lets the runner filter just a selection's area and repeat the
   * canvas edge into the halo instead of reading transparency (see
   * `filters/run.ts`). Leave it out for anything position-dependent.
   */
  halo?(values: ParamValues): number;
}

export function num(values: ParamValues, key: string, fallback = 0): number {
  const v = values[key];
  return typeof v === 'number' ? v : fallback;
}

export function bool(values: ParamValues, key: string, fallback = false): boolean {
  const v = values[key];
  return typeof v === 'boolean' ? v : fallback;
}

export function str(values: ParamValues, key: string, fallback = ''): string {
  const v = values[key];
  return typeof v === 'string' ? v : fallback;
}
