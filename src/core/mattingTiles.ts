import { ctx2d, newCanvas } from './canvas';
import { refineMask, type RefinePlan, type RefineSettings } from './matting';
import { intersect, rect, roundOut, type Rect } from './rect';
import { surfaceBounds } from './selectionTiles';
import { TiledSurface, TILE } from './tiles/surface';
import { breathe, finishSurface, tileOfCanvas } from './tiles/ops';

/** The existing matting algorithm, with one global Smart Radius and strip grid. */
export async function refineSurface(
  source: TiledSurface, guide: (area: Rect) => Promise<HTMLCanvasElement>, settings: RefineSettings,
  plan: RefinePlan, signal?: AbortSignal,
): Promise<TiledSurface> {
  const out = new TiledSurface(source.width, source.height), bounds = surfaceBounds(source, 1);
  if (!bounds) return out;
  const pad = Math.ceil(2 * plan.band + 3 * (settings.smooth + settings.feather) + 4);
  const area = intersect(roundOut(rect(bounds.x, bounds.y, bounds.width, bounds.height), pad), rect(0,0,source.width,source.height));
  if (!area) return out;
  for (let y = Math.floor(area.y/TILE)*TILE; y < area.y+area.h; y += TILE) for (let x = Math.floor(area.x/TILE)*TILE; x < area.x+area.w; x += TILE) {
    await breathe(); signal?.throwIfAborted();
    const w = Math.min(TILE, source.width-x), h = Math.min(TILE,source.height-y);
    const block = intersect(roundOut(rect(x,y,w,h),pad),rect(0,0,source.width,source.height))!;
    await source.ready(block); const mask = source.materialize(block), picture = await guide(block);
    signal?.throwIfAborted();
    const filtered = refineMask(mask,picture,{width:block.w,height:block.h},settings,{plan,x:block.x,y:block.y});
    const canvas = newCanvas(w,h); ctx2d(canvas).drawImage(filtered,block.x-x,block.y-y);
    const tile = await tileOfCanvas(canvas); if (tile) out.tiles.set(Math.floor(y/TILE)*out.cols+Math.floor(x/TILE),tile);
  }
  return finishSurface(out);
}
