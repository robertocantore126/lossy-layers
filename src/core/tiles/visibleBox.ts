import { contentBounds, ctx2d, newReadableCanvas } from '../canvas';
import { intersect, rect, type Rect } from '../rect';
import type { Layer } from '../types';
import { alphaBox, isOpaqueRgba, type AlphaBox } from './alphaBox';
import { rasterRef } from './layer';
import { ensureHot } from './residency';
import { TILE, type Tile, type TiledSurface } from './surface';

/*
 * What a layer shows, for picking it on the canvas. Most tiles of an open
 * document sit in the store, not in memory, and these answers cannot wait for
 * them: they are made of what is known about the tile, and exact once its
 * pixels are here.
 */

let pixel: CanvasRenderingContext2D | null = null;
let scan: CanvasRenderingContext2D | null = null;

/**
 * Alpha at one pixel of a surface, 0-255.
 *
 * A tile whose pixels are not in memory answers from its box (inside: opaque)
 * and is fetched, so the hover that comes before a click makes the click
 * exact. Reading such a tile as empty made every layer of a freshly opened
 * document impossible to pick at the first try.
 */
export function alphaAt(s: TiledSurface, x: number, y: number): number {
  const tile = s.tiles.get(Math.floor(y / TILE) * s.cols + Math.floor(x / TILE));
  if (!tile) return s.fill >>> 24;
  if (tile.solid !== undefined) return tile.solid >>> 24;
  if (tile.opaque) return 255;
  const tx = x % TILE, ty = y % TILE;
  if (tile.alphaBox === null) return 0;
  if (tile.alphaBox && (tx < tile.alphaBox.x0 || ty < tile.alphaBox.y0 || tx >= tile.alphaBox.x1 || ty >= tile.alphaBox.y1)) return 0;
  if (tile.hot) {
    pixel ??= ctx2d(newReadableCanvas(1, 1));
    pixel.clearRect(0, 0, 1, 1);
    pixel.drawImage(tile.hot, -tx, -ty);
    return pixel.getImageData(0, 0, 1, 1).data[3]!;
  }
  void ensureHot(tile).catch(() => {});
  const b = tile.alphaBox !== undefined ? tile.alphaBox : tile.outerBox;
  return b === undefined || b && tx >= b.x0 && ty >= b.y0 && tx < b.x1 && ty < b.y1 ? 255 : 0;
}

/** The exact box of a tile's pixels; undefined while they are in the store and nobody measured them. */
function tileBox(tile: Tile): AlphaBox | null | undefined {
  if (tile.alphaBox !== undefined) return tile.alphaBox;
  if (tile.opaque) return tile.alphaBox = { x0: 0, y0: 0, x1: tile.width, y1: tile.height };
  if (!tile.hot) return undefined;
  scan ??= ctx2d(newReadableCanvas(TILE, TILE));
  scan.clearRect(0, 0, TILE, TILE);
  scan.drawImage(tile.hot, 0, 0);
  const image = scan.getImageData(0, 0, tile.width, tile.height);
  if (tile.opaque === undefined) tile.opaque = isOpaqueRgba(image.data, tile.width, tile.height, tile.width * 4);
  return tile.alphaBox = alphaBox(image.data, tile.width, tile.height, tile.width * 4);
}

const boxes = new WeakMap<TiledSurface, { version: number; box: Rect | null }>();

/** The box of a surface's visible pixels. Kept only once every tile's box is exact. */
export function surfacePixelBox(surface: TiledSurface): Rect | null {
  const hit = boxes.get(surface);
  if (hit && hit.version === surface.tilesVersion) return hit.box;
  if (surface.fill >>> 24) return rect(0, 0, surface.width, surface.height);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, exact = true;
  for (const [index, tile] of surface.tiles) {
    if (tile.solid !== undefined && tile.solid >>> 24 === 0) continue;
    let b: AlphaBox | null | undefined = tile.solid !== undefined ? { x0: 0, y0: 0, x1: tile.width, y1: tile.height } : tileBox(tile);
    if (b === undefined) { exact = false; void ensureHot(tile).catch(() => {}); b = tile.outerBox !== undefined ? tile.outerBox : { x0: 0, y0: 0, x1: tile.width, y1: tile.height }; }
    if (!b) continue;
    const tx = (index % surface.cols) * TILE, ty = Math.floor(index / surface.cols) * TILE;
    x0 = Math.min(x0, tx + b.x0); y0 = Math.min(y0, ty + b.y0);
    x1 = Math.max(x1, tx + b.x1); y1 = Math.max(y1, ty + b.y1);
  }
  const box = x0 < x1 && y0 < y1 ? rect(x0, y0, x1 - x0, y1 - y0) : null;
  if (exact) boxes.set(surface, { version: surface.tilesVersion, box });
  return box;
}

const painted = new WeakMap<TiledSurface, { version: number; box: Rect | null }>();

/**
 * `surfacePixelBox`, reading only the tiles that can decide a side: from each
 * edge inwards until a row or column has pixels. The whole surface of a large
 * layer takes seconds to read, and this is asked for when its box is shown.
 */
export function paintedBox(surface: TiledSurface): Rect | null {
  const hit = painted.get(surface);
  if (hit && hit.version === surface.tilesVersion) return hit.box;
  if (surface.fill >>> 24) return rect(0, 0, surface.width, surface.height);
  let exact = true;
  const boxOf = (index: number, tile: Tile): AlphaBox | null => {
    const b = tile.solid !== undefined ? (tile.solid >>> 24 ? { x0: 0, y0: 0, x1: tile.width, y1: tile.height } : null) : tileBox(tile);
    if (b !== undefined) return b && offset(index, b);
    exact = false; void ensureHot(tile).catch(() => {});
    const outer = tile.outerBox !== undefined ? tile.outerBox : { x0: 0, y0: 0, x1: tile.width, y1: tile.height };
    return outer && offset(index, outer);
  };
  const offset = (index: number, b: AlphaBox): AlphaBox => {
    const tx = (index % surface.cols) * TILE, ty = Math.floor(index / surface.cols) * TILE;
    return { x0: tx + b.x0, y0: ty + b.y0, x1: tx + b.x1, y1: ty + b.y1 };
  };
  const rows = new Map<number, [number, Tile][]>(), cols = new Map<number, [number, Tile][]>();
  for (const entry of surface.tiles) {
    const c = entry[0] % surface.cols, r = Math.floor(entry[0] / surface.cols);
    const row = rows.get(r), col = cols.get(c);
    if (row) row.push(entry); else rows.set(r, [entry]);
    if (col) col.push(entry); else cols.set(c, [entry]);
  }
  /** The outermost pixel on one side: lines in order, stopping at the first that has any. */
  const side = (lines: Map<number, [number, Tile][]>, key: keyof AlphaBox, far: boolean): number | null => {
    for (const n of [...lines.keys()].sort((a, b) => far ? b - a : a - b)) {
      let best: number | null = null;
      for (const [index, tile] of lines.get(n)!) {
        const b = boxOf(index, tile); if (!b) continue;
        best = best === null ? b[key] : far ? Math.max(best, b[key]) : Math.min(best, b[key]);
      }
      if (best !== null) return best;
    }
    return null;
  };
  const y0 = side(rows, 'y0', false), y1 = side(rows, 'y1', true), x0 = side(cols, 'x0', false), x1 = side(cols, 'x1', true);
  const box = x0 === null || y0 === null || x1 === null || y1 === null ? null : rect(x0, y0, x1 - x0, y1 - y0);
  if (exact) painted.set(surface, { version: surface.tilesVersion, box });
  return box;
}

/** The box of what `l` shows in its own pixels, cut by its enabled mask. A text box counts whole. */
export function layerVisibleBox(l: Layer): Rect | null {
  const local = l.text
    ? rect(0, 0, rasterRef(l).width, rasterRef(l).height)
    : l.surface ? surfacePixelBox(l.surface) : contentBounds(rasterRef(l));
  if (!local || !l.maskEnabled || !l.maskSurface && !l.mask) return local;
  const mask = l.maskSurface ? surfacePixelBox(l.maskSurface) : contentBounds(l.mask!);
  return mask && intersect(local, mask);
}
