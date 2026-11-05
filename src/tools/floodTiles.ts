import { ctx2d, newCanvas } from '../core/canvas';
import { intersect, rect, type Rect } from '../core/rect';
import { bytesOfTile, ensureHot } from '../core/tiles/residency';
import { breathe, finishSurface, paintTiles, tileRect, tileOfCanvas } from '../core/tiles/ops';
import { TILE, TiledSurface } from '../core/tiles/surface';

/**
 * A flood fill that crosses tiles (M4).
 *
 * `floodMask` reads the layer as one canvas, which is where the 16384-px wall
 * is. This one reads the same pixels tile by tile, on demand: the tiles of a
 * row are loaded when the fill first reaches it, and the selection it builds is
 * a byte a pixel per tile, only for the tiles it reached. The colour test is
 * the formula `floodMask` uses — every channel within `tolerance` of the pixel
 * that was clicked, alpha included — so the mask is the same one the canvas
 * path produces (`scripts/flood-tiles-regression.html` compares them).
 */
export interface TileMask {
  width: number;
  height: number;
  cols: number;
  /** One byte a pixel, 1 where the fill reached. Only the tiles it reached exist. */
  tiles: Map<number, Uint8Array>;
  bounds: Rect | null;
}

/** The mask as a picture for a layer-space rect, at `mask`'s own resolution. */
export function maskRegion(mask: TileMask, x: number, y: number, w: number, h: number): HTMLCanvasElement {
  const out = newCanvas(Math.max(1, w), Math.max(1, h));
  const c = ctx2d(out);
  const image = c.createImageData(out.width, out.height);
  for (let ty = Math.floor(y / TILE); ty < Math.ceil((y + h) / TILE); ty++)
    for (let tx = Math.floor(x / TILE); tx < Math.ceil((x + w) / TILE); tx++) {
      const tile = mask.tiles.get(ty * mask.cols + tx);
      if (!tile) continue;
      const x0 = Math.max(x, tx * TILE), y0 = Math.max(y, ty * TILE);
      const x1 = Math.min(x + w, tx * TILE + TILE), y1 = Math.min(y + h, ty * TILE + TILE);
      for (let py = y0; py < y1; py++) for (let px = x0; px < x1; px++) {
        if (!tile[(py % TILE) * TILE + px % TILE]) continue;
        const i = ((py - y) * out.width + px - x) * 4;
        image.data[i] = 255; image.data[i + 1] = 255; image.data[i + 2] = 255; image.data[i + 3] = 255;
      }
    }
  c.putImageData(image, 0, 0);
  return out;
}

/** The fill as a selection: a tiled surface of white where it reached. */
export async function maskSurface(mask: TileMask): Promise<TiledSurface> {
  const out = new TiledSurface(mask.width, mask.height);
  for (const [index, bytes] of mask.tiles) {
    await breathe();
    const r = tileRect(out, index);
    const canvas = newCanvas(r.w, r.h), c = ctx2d(canvas);
    const image = c.createImageData(r.w, r.h);
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
      if (!bytes[y * TILE + x]) continue;
      const i = (y * r.w + x) * 4;
      image.data[i] = 255; image.data[i + 1] = 255; image.data[i + 2] = 255; image.data[i + 3] = 255;
    }
    c.putImageData(image, 0, 0);
    const tile = await tileOfCanvas(canvas);
    if (tile) out.tiles.set(index, tile);
  }
  finishSurface(out);
  return out;
}

/**
 * The fill, restricted to the edge of each tile by a blur of `radius`.
 *
 * A canvas blur reads beyond the tile it writes; the block around it is built
 * from the neighbouring mask tiles, so the centre matches what blurring the
 * whole mask would give there. `radius` 0.5 is the wand's anti-alias.
 */
export async function featherMaskTiles(mask: TileMask, radius: number): Promise<TiledSurface> {
  const out = new TiledSurface(mask.width, mask.height);
  const halo = Math.ceil(radius * 3) + 1;
  for (const [index] of mask.tiles) {
    await breathe();
    const r = tileRect(out, index);
    const block = rect(r.x - halo, r.y - halo, r.w + 2 * halo, r.h + 2 * halo);
    const canvas = newCanvas(block.w, block.h), c = ctx2d(canvas);
    c.filter = `blur(${radius}px)`;
    c.drawImage(maskRegion(mask, block.x, block.y, block.w, block.h), 0, 0);
    c.filter = 'none';
    const centre = newCanvas(r.w, r.h);
    ctx2d(centre).drawImage(canvas, -halo, -halo);
    const tile = await tileOfCanvas(centre);
    if (tile) out.tiles.set(index, tile);
  }
  finishSurface(out);
  return out;
}

/** PhotoCraft-style wand antialiasing: soften only boundary pixels using a 3x3 coverage. */
export async function antiAliasMaskTiles(mask: TileMask): Promise<TiledSurface> {
  const out = new TiledSurface(mask.width, mask.height);
  const bounds = mask.bounds;
  if (!bounds) return out;
  const x0 = Math.max(0, bounds.x - 1), y0 = Math.max(0, bounds.y - 1);
  const x1 = Math.min(mask.width, bounds.x + bounds.w + 1), y1 = Math.min(mask.height, bounds.y + bounds.h + 1);
  const minTx = Math.floor(x0 / TILE), minTy = Math.floor(y0 / TILE);
  const maxTx = Math.ceil(x1 / TILE), maxTy = Math.ceil(y1 / TILE);
  for (let ty = minTy; ty < maxTy; ty++) for (let tx = minTx; tx < maxTx; tx++) {
    await breathe();
    const index = ty * out.cols + tx, r = tileRect(out, index);
    const block = maskRegion(mask, r.x - 1, r.y - 1, r.w + 2, r.h + 2);
    const source = ctx2d(block).getImageData(0, 0, block.width, block.height).data;
    const canvas = newCanvas(r.w, r.h), c = ctx2d(canvas), image = c.createImageData(r.w, r.h);
    let hasCoverage = false;
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
      const sourceIndex = ((y + 1) * block.width + x + 1) * 4 + 3;
      const center = source[sourceIndex]! / 255;
      const marked = center > 0;
      let sum = 0, edge = false;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const px = r.x + x + dx, py = r.y + y + dy;
        const neighbor = px < 0 || py < 0 || px >= mask.width || py >= mask.height
          ? center
          : source[((y + dy + 1) * block.width + x + dx + 1) * 4 + 3]! / 255;
        edge ||= neighbor !== center;
        sum += neighbor;
      }
      const coverage = edge ? (marked ? 0.5 + 0.5 * sum / 9 : 0.5 * sum / 9) : center;
      if (coverage <= 0) continue;
      const i = (y * r.w + x) * 4;
      image.data[i] = 255; image.data[i + 1] = 255; image.data[i + 2] = 255;
      image.data[i + 3] = Math.floor(coverage * 255 + 0.500001);
      hasCoverage = true;
    }
    if (!hasCoverage) continue;
    c.putImageData(image, 0, 0);
    const tile = await tileOfCanvas(canvas);
    if (tile) out.tiles.set(index, tile);
  }
  finishSurface(out);
  return out;
}

/** `paintTiles` with the fill as its mask (and the selection, when there is one). */
export async function paintFlood(
  base: TiledSurface,
  mask: TileMask,
  color: string,
  opacity: number,
  mode: GlobalCompositeOperation,
  selection?: ((x: number, y: number, w: number, h: number) => Promise<HTMLCanvasElement>) | null,
): Promise<TiledSurface> {
  const area = intersect(mask.bounds ?? rect(0, 0, 0, 0), rect(0, 0, base.width, base.height));
  if (!area) return base;
  return paintTiles(base, (c) => {
    // The tile's own rect: the context is already in layer coordinates.
    c.fillStyle = color;
    c.globalAlpha = opacity;
    c.fillRect(area.x, area.y, area.w, area.h);
    c.globalAlpha = 1;
  }, async (x, y, w, h) => {
    const own = maskRegion(mask, x, y, w, h);
    if (!selection) return own;
    const sel = await selection(x, y, w, h);
    const c = ctx2d(own);
    c.globalCompositeOperation = 'destination-in';
    c.drawImage(sel, 0, 0);
    return own;
  }, area, mode);
}

/**
 * The flood from (x, y). Null when the click is outside the layer.
 *
 * The tiles of a row are loaded the first time the fill reaches it, and the
 * loop yields every ~12 ms (`breathe`) so a fill over a huge layer does not
 * freeze the interface. `signal` aborts it, which a new click does.
 */
export async function floodTiles(
  base: TiledSurface,
  x: number,
  y: number,
  tolerance: number,
  contiguous: boolean,
  signal?: AbortSignal,
): Promise<TileMask | null> {
  const W = base.width, H = base.height, cols = base.cols;
  if (x < 0 || y < 0 || x >= W || y >= H) return null;
  base.flushRaster();
  /** The bytes of a tile, or a colour word when the whole tile is one colour. */
  const bytes = new Map<number, Uint8ClampedArray>();
  const solids = new Map<number, number>();
  const bands = new Set<number>();

  const load = async (tx: number, ty: number): Promise<void> => {
    const index = ty * cols + tx;
    if (bytes.has(index) || solids.has(index)) return;
    const tile = base.tiles.get(index);
    if (!tile) { solids.set(index, base.fill); return; }
    if (tile.solid !== undefined) { solids.set(index, tile.solid); return; }
    await ensureHot(tile, false);
    bytes.set(index, new Uint8ClampedArray(await bytesOfTile(tile)));
  };
  const band = async (ty: number): Promise<void> => {
    if (bands.has(ty)) return;
    for (let tx = 0; tx < cols; tx++) await load(tx, ty);
    bands.add(ty);
    await breathe();
  };

  // The clicked tile has to be on hand before its pixel can be the reference.
  await band(Math.floor(y / TILE));
  const origin = (() => {
    const index = Math.floor(y / TILE) * cols + Math.floor(x / TILE);
    const solid = solids.get(index);
    if (solid !== undefined) return [solid & 255, (solid >>> 8) & 255, (solid >>> 16) & 255, (solid >>> 24) & 255] as const;
    const b = bytes.get(index)!;
    const o = ((y % TILE) * TILE + (x % TILE)) * 4;
    return [b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!] as const;
  })();
  const [r, g, bl, a] = origin;

  /** `floodMask`'s test: every channel within `tolerance`, alpha included. */
  const near = (px: number, py: number): boolean => {
    const index = Math.floor(py / TILE) * cols + Math.floor(px / TILE);
    const solid = solids.get(index);
    if (solid !== undefined) {
      if (a === 0 && ((solid >>> 24) & 255) === 0) return true;
      return Math.abs((solid & 255) - r) <= tolerance && Math.abs(((solid >>> 8) & 255) - g) <= tolerance
        && Math.abs(((solid >>> 16) & 255) - bl) <= tolerance && Math.abs(((solid >>> 24) & 255) - a) <= tolerance;
    }
    const b = bytes.get(index);
    if (!b) return false;
    const o = ((py % TILE) * TILE + (px % TILE)) * 4;
    if (a === 0 && b[o + 3] === 0) return true;
    return Math.abs(b[o]! - r) <= tolerance && Math.abs(b[o + 1]! - g) <= tolerance
      && Math.abs(b[o + 2]! - bl) <= tolerance && Math.abs(b[o + 3]! - a) <= tolerance;
  };

  const mask: TileMask = { width: W, height: H, cols, tiles: new Map(), bounds: null };
  const marked = (px: number, py: number): boolean => mask.tiles.get(Math.floor(py / TILE) * cols + Math.floor(px / TILE))?.[(py % TILE) * TILE + (px % TILE)] === 1;
  const mark = (px: number, py: number): void => {
    const index = Math.floor(py / TILE) * cols + Math.floor(px / TILE);
    let tile = mask.tiles.get(index);
    if (!tile) { tile = new Uint8Array(TILE * TILE); mask.tiles.set(index, tile); }
    tile[(py % TILE) * TILE + (px % TILE)] = 1;
    const b = mask.bounds;
    if (!b) mask.bounds = rect(px, py, 1, 1);
    else {
      const x0 = Math.min(b.x, px), y0 = Math.min(b.y, py), x1 = Math.max(b.x + b.w, px + 1), y1 = Math.max(b.y + b.h, py + 1);
      mask.bounds = rect(x0, y0, x1 - x0, y1 - y0);
    }
  };

  if (!near(x, y)) return null;

  if (!contiguous) {
    for (let py = 0; py < H; py++) {
      await band(Math.floor(py / TILE));
      signal?.throwIfAborted();
      for (let px = 0; px < W; px++) if (near(px, py)) mark(px, py);
      await breathe();
    }
    return mask;
  }

  // Scanline flood, as `floodMask`: each span is filled whole and only its ends
  // push work.
  const stack = [y * W + x];
  while (stack.length) {
    signal?.throwIfAborted();
    const i = stack.pop()!;
    const py = Math.floor(i / W), px = i - py * W;
    await band(Math.floor(py / TILE));
    if (marked(px, py) || !near(px, py)) continue;
    const row = py * W;
    let lx = i;
    while (lx > row && !marked((lx - 1) % W, py) && near((lx - 1) % W, py)) lx--;
    let rx = i;
    while (rx < row + W - 1 && !marked((rx + 1) % W, py) && near((rx + 1) % W, py)) rx++;
    for (let k = lx; k <= rx; k++) {
      mark(k % W, py);
      if (k - W >= 0 && !marked((k - W) % W, py - 1)) stack.push(k - W);
      if (k + W < W * H && !marked((k + W) % W, py + 1)) stack.push(k + W);
    }
    await breathe();
  }
  return mask;
}
