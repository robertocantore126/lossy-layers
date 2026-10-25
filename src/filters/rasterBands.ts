import { ctx2d, newCanvas } from '../core/canvas';
import { rect } from '../core/rect';
import { breathe, finishSurface } from '../core/tiles/ops';
import { evictNow } from '../core/tiles/residency';
import { makeTile, TiledSurface, TILE } from '../core/tiles/surface';
import type { ParamValues } from '../core/types';
import type { Filter } from './types';

/** Native raster kernels can depend on absolute scanline coordinates after float normalisation.
 * Keep the original vertical origin for all canvas-sized layers, while bounding working memory
 * to one narrow strip. Larger layers use 16384-line windows; no layer-sized canvas is made.
 */
export async function rasterBandSurface(source: TiledSurface, f: Filter, values: ParamValues, signal?: AbortSignal): Promise<TiledSurface> {
  const W = source.width, H = source.height, halo = Math.ceil(f.tileHalo?.(values, W, H) ?? 0);
  const out = new TiledSurface(W, H);
  const horizontal = f.rasterBands === 'horizontal', length = horizontal ? W : H;
  const stride = length <= 16384 ? length : Math.max(TILE, Math.floor((16384 - 2 * halo) / TILE) * TILE);
  const stepX = horizontal ? stride : TILE, stepY = horizontal ? TILE : stride;
  for (let y = 0; y < H; y += stepY) for (let x = 0; x < W; x += stepX) {
    await breathe(); signal?.throwIfAborted();
    const w = Math.min(stepX, W - x), h = Math.min(stepY, H - y);
    const left = Math.max(0, x - halo), top = Math.max(0, y - halo);
    const right = Math.min(W, x + w + halo), bottom = Math.min(H, y + h + halo);
    if (right - left > 16384 || bottom - top > 16384) throw new Error('Positional filter strip exceeds the bounded raster window');
    const r = rect(left, top, right - left, bottom - top);
    await source.ready(r); signal?.throwIfAborted();
    const input = source.materialize(r), result = f.applyAt!(input, values, left, top, W, H);
    for (let row = y; row < y + h; row += TILE) for (let col = x; col < x + w; col += TILE) {
      await breathe(); signal?.throwIfAborted();
      const th = Math.min(TILE, H - row), tw = Math.min(TILE, W - col), tile = newCanvas(tw, th);
      ctx2d(tile).drawImage(result, col - left, row - top, tw, th, 0, 0, tw, th);
      out.tiles.set(Math.floor(row / TILE) * out.cols + Math.floor(col / TILE), makeTile(tw, th, { hot: await createImageBitmap(tile) }));
    }
    await evictNow();
  }
  return finishSurface(out);
}
