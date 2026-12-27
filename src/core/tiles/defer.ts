/*
 * Which way for a new command:
 *
 * | The new pixel depends on                      | Write it as                                            |
 * |-----------------------------------------------|--------------------------------------------------------|
 * | Only itself                                   | `deferMap`                                             |
 * | Its neighbours within a known distance        | `deferReach`                                           |
 * | Another position (flip, move, crop, scale)    | `deferFlip`, `deferShift`, `deferCrop`, `resample`     |
 * | The whole picture                             | `deferWhole`                                           |
 * | A layer effect                                | The effect node, rebuilt later (Part 9)                |
 * | Nothing: only a property changes              | No pixels; change the property                         |
 *
 * No command may call `layer.canvas`, `materialize()` on a whole layer, or
 * `getImageData` on the main thread.
 */
import { hexToRgb, markDirty } from '../canvas';
import { intersect, rect, type Rect } from '../rect';
import type { AlphaBox } from './alphaBox';
import type { KernelId } from './fx/kernelPool';
import { adoptWasmTile, ensureHot, ensureWasmTile, registerTile, setRecipeResolver } from './residency';
import { makeTile, notifyTiles, TILE, TiledSurface, type RecipeParams, type Tile, type TileRecipe } from './surface';
import { onDeferredTilesDone, wasmTier, wasmTierEnabled } from './wasmTier';

const deferredRegistry = new Map<number, WeakRef<Tile>>();
onDeferredTilesDone((results) => {
  let any = false;
  for (const r of results) {
    const tile = deferredRegistry.get(r.tileId)?.deref();
    if (!tile) { deferredRegistry.delete(r.tileId); continue; }
    if (r.rough) { any = true; continue; }
    deferredRegistry.delete(r.tileId);
    if (tile.hot || tile.wasmId !== undefined || tile.solid !== undefined) continue;
    if (r.solid !== undefined) tile.solid = r.solid;
    else if (r.wasmId !== undefined) adoptWasmTile(tile, r.wasmId);
    tile.alphaBox = r.alphaBox;
    registerTile(tile);
    if (tile.recipe && !tile.recipe.shared.cheap) tile.recipe.inputs = [];
    any = true;
  }
  if (any) notifyTiles();
});

function enqueueWorkerDefer(
  list: { tile: Tile; src: Tile | null; fill: number }[],
  shared: RecipeParams,
): void {
  if (!list.length || !wasmTierEnabled()) return;
  const backed = list.filter(item => !item.src || item.src.solid !== undefined || item.src.wasmId !== undefined);
  if (!backed.length) return;
  for (const item of backed) deferredRegistry.set(item.tile.id, new WeakRef(item.tile));
  void wasmTier().then((tier) => {
    const CHUNK = 512;
    for (let i = 0; i < backed.length; i += CHUNK) {
      const slice = backed.slice(i, i + CHUNK);
      const n = slice.length;
      const tileIds = new Uint32Array(n);
      const srcWasmIds = new Int32Array(n);
      const srcSolids = new Uint32Array(n);
      const hasSolid = new Uint8Array(n);
      const widths = new Uint16Array(n);
      const heights = new Uint16Array(n);
      for (let k = 0; k < n; k++) {
        const it = slice[k]!;
        tileIds[k] = it.tile.id;
        widths[k] = it.tile.width;
        heights[k] = it.tile.height;
        if (!it.src) { hasSolid[k] = 1; srcSolids[k] = it.fill; srcWasmIds[k] = -1; }
        else if (it.src.solid !== undefined) { hasSolid[k] = 1; srcSolids[k] = it.src.solid; srcWasmIds[k] = -1; }
        else { hasSolid[k] = 0; srcWasmIds[k] = it.src.wasmId!; }
      }
      const params: number[] | ArrayBuffer = shared.params instanceof Uint8Array
        ? (shared.params.buffer.slice(shared.params.byteOffset, shared.params.byteOffset + shared.params.byteLength) as ArrayBuffer)
        : [...shared.params];
      tier.deferBatch({
        kernel: shared.kernel, params, halo: shared.halo, lockAlpha: shared.lockAlpha,
        tileIds, srcWasmIds, srcSolids, hasSolid, widths, heights, priority: 5,
      });
    }
  }).catch(() => {});
}

function attachGpuRecipe(out: TiledSurface, source: TiledSurface, gpuNode?: unknown): void {
  if (!gpuNode) return;
  if (source.gpuRecipe && source.gpuRecipe.nodes.length < 8) {
    out.gpuRecipe = { source: source.gpuRecipe.source, nodes: [...source.gpuRecipe.nodes, gpuNode] };
  } else {
    out.gpuRecipe = { source, nodes: [gpuNode] };
  }
}

function enqueueWorkerReachDefer(
  list: {
    tile: Tile;
    blockW: number;
    blockH: number;
    cropX: number;
    cropY: number;
    fill: number;
    inputs: { wasmId: number; solid: number; hasSolid: number; dx: number; dy: number; w: number; h: number }[];
  }[],
  shared: RecipeParams,
): void {
  if (!list.length || !wasmTierEnabled()) return;
  for (const item of list) deferredRegistry.set(item.tile.id, new WeakRef(item.tile));
  void wasmTier().then((tier) => {
    const CHUNK = 128;
    for (let i = 0; i < list.length; i += CHUNK) {
      const slice = list.slice(i, i + CHUNK);
      const params: number[] | ArrayBuffer = shared.params instanceof Uint8Array
        ? (shared.params.buffer.slice(shared.params.byteOffset, shared.params.byteOffset + shared.params.byteLength) as ArrayBuffer)
        : [...shared.params];
      tier.deferReachBatch({
        kernel: shared.kernel,
        params,
        halo: shared.halo,
        lockAlpha: shared.lockAlpha,
        priority: 5,
        items: slice.map(it => ({
          tileId: it.tile.id,
          w: it.tile.width,
          h: it.tile.height,
          blockW: it.blockW,
          blockH: it.blockH,
          cropX: it.cropX,
          cropY: it.cropY,
          fill: it.fill,
          inputs: it.inputs,
        })),
      });
    }
  }).catch(() => {});
}

const MAX_RECIPE_DEPTH = 16;

function tileRect(cols: number, width: number, height: number, index: number): Rect {
  const x = (index % cols) * TILE;
  const y = Math.floor(index / cols) * TILE;
  return rect(x, y, Math.min(TILE, width - x), Math.min(TILE, height - y));
}

function growBox(box: AlphaBox | null | undefined, halo: number, w: number, h: number): AlphaBox | null | undefined {
  if (box === undefined) return undefined;
  if (box === null) return null;
  if (halo <= 0) return box;
  return {
    x0: Math.max(0, box.x0 - halo),
    y0: Math.max(0, box.y0 - halo),
    x1: Math.min(w, box.x1 + halo),
    y1: Math.min(h, box.y1 + halo),
  };
}

function finishDeferred(out: TiledSurface): TiledSurface {
  out.tilesVersion++;
  markDirty(out.identity, rect(0, 0, out.width, out.height));
  return out;
}

export interface DeferOptions {
  lockAlpha?: boolean;
  selection?: TiledSurface | null;
  selectionOffset?: { x: number; y: number };
  cheap?: boolean;
  /** Whether the kernel keeps transparent (0,0,0,0) transparent (default true). */
  preservesEmpty?: boolean;
  /** Optional explicit fill word for the resulting surface (e.g., inverted mask fill). */
  outFill?: number;
  gpuNode?: unknown;
}

/** Pointwise deferred transform (Invert, Levels, Curves, Posterize, Threshold, Hue/Sat, Gradient Map). */
export function deferMap(
  surface: TiledSurface,
  kernel: KernelId,
  params: readonly number[] | Uint8Array,
  opts: DeferOptions = {},
): TiledSurface {
  surface.flushRaster();
  const preservesEmpty = opts.preservesEmpty !== false;
  const out = new TiledSurface(surface.width, surface.height, opts.outFill ?? (preservesEmpty && surface.fill === 0 ? 0 : surface.fill));
  const shared: RecipeParams = {
    kernel,
    params,
    cheap: opts.cheap !== false,
    halo: 0,
    lockAlpha: opts.lockAlpha,
    gpuNode: opts.gpuNode,
  };
  const sel = opts.selection ?? null;
  const selOff = opts.selectionOffset ?? { x: 0, y: 0 };
  const rows = Math.ceil(surface.height / TILE);
  const dedup = new Map<number, Tile>();
  const toSchedule: { tile: Tile; src: Tile | null; fill: number }[] = [];

  for (const [index, src] of surface.tiles) {
    const r = tileRect(surface.cols, surface.width, surface.height, index);
    const hasCov = !!sel;
    if (!hasCov) {
      const reused = dedup.get(src.id);
      if (reused) { out.tiles.set(index, reused); continue; }
    }
    const depth = (src.recipe?.depth ?? 0) + 1;
    const recipe: TileRecipe = {
      shared,
      inputs: [src],
      inputCols: 1,
      inputRows: 1,
      block: rect(0, 0, r.w, r.h),
      fill: surface.fill,
      tileIndex: index,
      ...(hasCov ? { coverage: { selection: sel!, x: r.x + selOff.x, y: r.y + selOff.y } } : {}),
      depth,
    };
    const outer = src.outerBox !== undefined ? src.outerBox : src.alphaBox;
    const tile = makeTile(r.w, r.h, {
      recipe,
      outerBox: outer,
      previous: src,
    });
    if (depth > MAX_RECIPE_DEPTH) void resolveDeferredTile(src);
    if (!hasCov) { dedup.set(src.id, tile); toSchedule.push({ tile, src, fill: surface.fill }); }
    out.tiles.set(index, tile);
  }
  // Handle non-empty fill on tiles not explicitly in `surface.tiles` when !preservesEmpty
  if (!preservesEmpty && surface.fill !== 0) {
    for (let ty = 0; ty < rows; ty++) for (let tx = 0; tx < surface.cols; tx++) {
      const index = ty * surface.cols + tx;
      if (out.tiles.has(index)) continue;
      const r = tileRect(surface.cols, surface.width, surface.height, index);
      const recipe: TileRecipe = {
        shared, inputs: [null], inputCols: 1, inputRows: 1,
        block: rect(0, 0, r.w, r.h), fill: surface.fill, tileIndex: index, depth: 1,
      };
      out.tiles.set(index, makeTile(r.w, r.h, { recipe }));
    }
  }
  if (toSchedule.length) enqueueWorkerDefer(toSchedule, shared);
  attachGpuRecipe(out, surface, opts.gpuNode);
  return finishDeferred(out);
}

/** Neighbourhood/halo deferred transform (Gaussian, Box, Motion Blur, Unsharp, High Pass). */
export function deferReach(
  surface: TiledSurface,
  kernel: KernelId,
  params: readonly number[] | Uint8Array,
  halo: number,
  opts: DeferOptions = {},
): TiledSurface {
  surface.flushRaster();
  const hPx = Math.max(0, Math.ceil(halo));
  const out = new TiledSurface(surface.width, surface.height, surface.fill);
  const shared: RecipeParams = {
    kernel, params, cheap: false, halo: hPx, lockAlpha: opts.lockAlpha, gpuNode: opts.gpuNode,
  };
  const rows = Math.ceil(surface.height / TILE);
  const sel = opts.selection ?? null;
  const selOff = opts.selectionOffset ?? { x: 0, y: 0 };

  // Find which output tiles can be affected (any tile within halo of a non-empty source tile).
  const active = new Set<number>();
  const tileHalo = Math.ceil(hPx / TILE);
  if (surface.fill !== 0) {
    for (let i = 0; i < surface.cols * rows; i++) active.add(i);
  } else {
    for (const index of surface.tiles.keys()) {
      const tx = index % surface.cols, ty = Math.floor(index / surface.cols);
      for (let dy = -tileHalo; dy <= tileHalo; dy++) {
        const ny = ty + dy;
        if (ny < 0 || ny >= rows) continue;
        for (let dx = -tileHalo; dx <= tileHalo; dx++) {
          const nx = tx + dx;
          if (nx < 0 || nx >= surface.cols) continue;
          active.add(ny * surface.cols + nx);
        }
      }
    }
  }

  const toSchedule: {
    tile: Tile;
    blockW: number;
    blockH: number;
    cropX: number;
    cropY: number;
    fill: number;
    inputs: { wasmId: number; solid: number; hasSolid: number; dx: number; dy: number; w: number; h: number }[];
  }[] = [];

  for (const index of active) {
    const r = tileRect(surface.cols, surface.width, surface.height, index);
    const bx0 = Math.max(0, r.x - hPx);
    const by0 = Math.max(0, r.y - hPx);
    const bx1 = Math.min(surface.width, r.x + r.w + hPx);
    const by1 = Math.min(surface.height, r.y + r.h + hPx);
    const tx0 = Math.floor(bx0 / TILE), ty0 = Math.floor(by0 / TILE);
    const tx1 = Math.ceil(bx1 / TILE), ty1 = Math.ceil(by1 / TILE);
    const inputs: (Tile | null)[] = [];
    const workerInputs: { wasmId: number; solid: number; hasSolid: number; dx: number; dy: number; w: number; h: number }[] = [];
    let allBacked = !sel;
    let maxDepth = 0;
    for (let ty = ty0; ty < ty1; ty++) {
      for (let tx = tx0; tx < tx1; tx++) {
        const t = surface.tiles.get(ty * surface.cols + tx) ?? null;
        inputs.push(t);
        if (t?.recipe && t.recipe.depth > maxDepth) maxDepth = t.recipe.depth;
        if (allBacked) {
          if (!t) {
            workerInputs.push({ wasmId: -1, solid: surface.fill, hasSolid: 1, dx: tx * TILE - bx0, dy: ty * TILE - by0, w: Math.min(TILE, surface.width - tx * TILE), h: Math.min(TILE, surface.height - ty * TILE) });
          } else if (t.solid !== undefined) {
            workerInputs.push({ wasmId: -1, solid: t.solid, hasSolid: 1, dx: tx * TILE - bx0, dy: ty * TILE - by0, w: t.width, h: t.height });
          } else if (t.wasmId !== undefined) {
            workerInputs.push({ wasmId: t.wasmId, solid: 0, hasSolid: 0, dx: tx * TILE - bx0, dy: ty * TILE - by0, w: t.width, h: t.height });
          } else {
            allBacked = false;
          }
        }
      }
    }
    const prev = surface.tiles.get(index);
    const recipe: TileRecipe = {
      shared,
      inputs,
      inputCols: tx1 - tx0,
      inputRows: ty1 - ty0,
      block: rect(bx0 - r.x, by0 - r.y, bx1 - bx0, by1 - by0),
      fill: surface.fill,
      tileIndex: index,
      ...(sel ? { coverage: { selection: sel, x: r.x + selOff.x, y: r.y + selOff.y } } : {}),
      depth: maxDepth + 1,
    };
    const outer = growBox(prev?.outerBox ?? prev?.alphaBox, hPx, r.w, r.h);
    const tile = makeTile(r.w, r.h, { recipe, outerBox: outer, previous: prev });
    out.tiles.set(index, tile);
    if (allBacked) {
      toSchedule.push({
        tile,
        blockW: bx1 - bx0,
        blockH: by1 - by0,
        cropX: r.x - bx0,
        cropY: r.y - by0,
        fill: surface.fill,
        inputs: workerInputs,
      });
    }
  }
  if (toSchedule.length) enqueueWorkerReachDefer(toSchedule, shared);
  attachGpuRecipe(out, surface, opts.gpuNode);
  return finishDeferred(out);
}

/** Synchronous deferred flip (Part 5.2). */
export function deferFlip(surface: TiledSurface, horizontal: boolean): TiledSurface {
  surface.flushRaster();
  const out = new TiledSurface(surface.width, surface.height, surface.fill);
  const rows = Math.ceil(surface.height / TILE);
  const shared: RecipeParams = {
    kernel: horizontal ? 'flip_h' : 'flip_v',
    params: [],
    cheap: true,
    halo: 0,
  };
  const aligned = horizontal ? surface.width % TILE === 0 : surface.height % TILE === 0;
  for (let ty = 0; ty < rows; ty++) {
    for (let tx = 0; tx < out.cols; tx++) {
      const dstIdx = ty * out.cols + tx;
      const r = tileRect(out.cols, out.width, out.height, dstIdx);
      const srcRect = horizontal
        ? rect(surface.width - r.x - r.w, r.y, r.w, r.h)
        : rect(r.x, surface.height - r.y - r.h, r.w, r.h);
      if (aligned) {
        const srcTx = horizontal ? out.cols - 1 - tx : tx;
        const srcTy = horizontal ? ty : rows - 1 - ty;
        const src = surface.tiles.get(srcTy * surface.cols + srcTx);
        if (!src) continue;
        if (src.solid !== undefined) { out.tiles.set(dstIdx, src); continue; }
        const recipe: TileRecipe = {
          shared, inputs: [src], inputCols: 1, inputRows: 1,
          block: rect(0, 0, r.w, r.h), fill: surface.fill, tileIndex: dstIdx,
          depth: (src.recipe?.depth ?? 0) + 1,
        };
        // Never set `previous` for a flip (Part 3.7: pixels moved to another position).
        out.tiles.set(dstIdx, makeTile(r.w, r.h, { recipe }));
      } else {
        const tx0 = Math.floor(srcRect.x / TILE), ty0 = Math.floor(srcRect.y / TILE);
        const tx1 = Math.ceil((srcRect.x + srcRect.w) / TILE), ty1 = Math.ceil((srcRect.y + srcRect.h) / TILE);
        const inputs: (Tile | null)[] = [];
        let any = surface.fill !== 0;
        let maxDepth = 0;
        for (let sy = ty0; sy < ty1; sy++) {
          for (let sx = tx0; sx < tx1; sx++) {
            const t = surface.tiles.get(sy * surface.cols + sx) ?? null;
            if (t) { any = true; if (t.recipe && t.recipe.depth > maxDepth) maxDepth = t.recipe.depth; }
            inputs.push(t);
          }
        }
        if (!any) continue;
        const recipe: TileRecipe = {
          shared, inputs, inputCols: tx1 - tx0, inputRows: ty1 - ty0,
          block: rect(srcRect.x - tx0 * TILE, srcRect.y - ty0 * TILE, srcRect.w, srcRect.h),
          fill: surface.fill, tileIndex: dstIdx, depth: maxDepth + 1,
        };
        out.tiles.set(dstIdx, makeTile(r.w, r.h, { recipe }));
      }
    }
  }
  return finishDeferred(out);
}

/** Synchronous deferred shift/crop. Whole-tile-aligned moves share input tiles with NO recipe. */
export function deferShift(surface: TiledSurface, dx: number, dy: number, newWidth = surface.width, newHeight = surface.height): TiledSurface {
  surface.flushRaster();
  const out = new TiledSurface(newWidth, newHeight, surface.fill);
  const rows = Math.ceil(newHeight / TILE);
  const aligned = dx % TILE === 0 && dy % TILE === 0;
  const shared: RecipeParams = { kernel: 'shift', params: [], cheap: true, halo: 0 };

  for (let ty = 0; ty < rows; ty++) {
    for (let tx = 0; tx < out.cols; tx++) {
      const dstIdx = ty * out.cols + tx;
      const r = tileRect(out.cols, newWidth, newHeight, dstIdx);
      const sx0 = r.x - dx, sy0 = r.y - dy;
      const overlap = intersect(rect(sx0, sy0, r.w, r.h), rect(0, 0, surface.width, surface.height));
      if (!overlap) continue;
      if (aligned && overlap.w === r.w && overlap.h === r.h) {
        const stx = Math.floor(sx0 / TILE), sty = Math.floor(sy0 / TILE);
        const src = surface.tiles.get(sty * surface.cols + stx);
        if (src && src.width === r.w && src.height === r.h) {
          out.tiles.set(dstIdx, src);
          continue;
        }
      }
      const tx0 = Math.floor(overlap.x / TILE), ty0 = Math.floor(overlap.y / TILE);
      const tx1 = Math.ceil((overlap.x + overlap.w) / TILE), ty1 = Math.ceil((overlap.y + overlap.h) / TILE);
      const inputs: (Tile | null)[] = [];
      let any = surface.fill !== 0;
      let maxDepth = 0;
      for (let sy = ty0; sy < ty1; sy++) {
        for (let sx = tx0; sx < tx1; sx++) {
          const t = surface.tiles.get(sy * surface.cols + sx) ?? null;
          if (t) { any = true; if (t.recipe && t.recipe.depth > maxDepth) maxDepth = t.recipe.depth; }
          inputs.push(t);
        }
      }
      if (!any) continue;
      const recipe: TileRecipe = {
        shared, inputs, inputCols: tx1 - tx0, inputRows: ty1 - ty0,
        block: rect(sx0 - tx0 * TILE, sy0 - ty0 * TILE, r.w, r.h),
        fill: surface.fill, tileIndex: dstIdx, depth: maxDepth + 1,
      };
      out.tiles.set(dstIdx, makeTile(r.w, r.h, { recipe }));
    }
  }
  return finishDeferred(out);
}

/** Synchronous deferred crop: delegates to `deferShift`. */
export function deferCrop(surface: TiledSurface, area: Rect): TiledSurface {
  return deferShift(surface, -Math.round(area.x), -Math.round(area.y), Math.max(1, Math.round(area.w)), Math.max(1, Math.round(area.h)));
}

/** Synchronous deferred fill (Part 5.2). */
export function deferFill(
  surface: TiledSurface,
  color: string,
  opts: { lockAlpha?: boolean; selection?: TiledSurface | null; selectionOffset?: { x: number; y: number } } = {},
): TiledSurface {
  surface.flushRaster();
  const [r, g, b] = hexToRgb(color);
  const word = ((r & 255) | ((g & 255) << 8) | ((b & 255) << 16) | (255 << 24)) >>> 0;
  if (!opts.selection && !opts.lockAlpha) {
    return finishDeferred(new TiledSurface(surface.width, surface.height, word));
  }
  return deferMap(surface, 'fill', [r, g, b, 255], {
    lockAlpha: opts.lockAlpha,
    selection: opts.selection,
    selectionOffset: opts.selectionOffset,
    cheap: true,
    preservesEmpty: false,
  });
}

/** Synchronous wrapper for a whole-picture background job (Part 5.5). */
export function deferWhole(surface: TiledSurface, job: { promise: Promise<TiledSurface>; cancel?: () => void }): TiledSurface {
  surface.flushRaster();
  const out = new TiledSurface(surface.width, surface.height, surface.fill);
  const shared: RecipeParams = { kernel: 'shift', params: [], cheap: false, halo: 0, wholeJob: job };
  const rows = Math.ceil(surface.height / TILE);
  for (let i = 0; i < out.cols * rows; i++) {
    const r = tileRect(out.cols, out.width, out.height, i);
    const prev = surface.tiles.get(i);
    const recipe: TileRecipe = {
      shared, inputs: prev ? [prev] : [null], inputCols: 1, inputRows: 1,
      block: rect(0, 0, r.w, r.h), fill: surface.fill, tileIndex: i, depth: 1,
    };
    out.tiles.set(i, makeTile(r.w, r.h, { recipe, previous: prev }));
  }
  return finishDeferred(out);
}

/**
 * Materialize a deferred tile on demand (resolving any deferred inputs first).
 * Stores the result in the WASM tile store (or solid colour), registers the
 * tile, and releases `recipe.inputs` unless `cheap`.
 */
export async function resolveDeferredTile(tile: Tile): Promise<void> {
  const recipe = tile.recipe;
  if (!recipe) return;
  if (tile.hot || tile.wasmId !== undefined || tile.solid !== undefined) return;
  if (recipe.computing) { await recipe.computing; return; }

  const work = (async () => {
    if (recipe.shared.wholeJob) {
      const doneSurface = await recipe.shared.wholeJob.promise;
      const src = doneSurface.tiles.get(recipe.tileIndex);
      if (!src) {
        tile.solid = doneSurface.fill;
        tile.alphaBox = doneSurface.fill >>> 24 ? { x0: 0, y0: 0, x1: tile.width, y1: tile.height } : null;
      } else {
        await resolveDeferredTile(src);
        if (src.solid !== undefined) tile.solid = src.solid;
        else if (src.wasmId !== undefined) adoptWasmTile(tile, src.wasmId);
        else if (src.hot) tile.hot = src.hot;
        tile.alphaBox = src.alphaBox;
      }
      tile.recipe = undefined;
      registerTile(tile);
      return;
    }

    // Ensure all input tiles are resolved first.
    for (const inp of recipe.inputs) {
      if (inp?.recipe) await resolveDeferredTile(inp);
    }

    const { shared, inputs, inputCols, inputRows, block } = recipe;
    const single = inputs.length === 1 && inputCols === 1 && inputRows === 1 && block.x === 0 && block.y === 0;

    if (wasmTierEnabled()) {
      const tier = await wasmTier();
      const params: number[] | ArrayBuffer = shared.params instanceof Uint8Array
        ? (shared.params.buffer.slice(shared.params.byteOffset, shared.params.byteOffset + shared.params.byteLength) as ArrayBuffer)
        : [...shared.params];

      let coverage: ArrayBuffer | undefined;
      if (recipe.coverage) {
        const cov = new Uint8Array(tile.width * tile.height);
        const sel = recipe.coverage.selection;
        const ox = recipe.coverage.x, oy = recipe.coverage.y;
        const cArea = intersect(rect(ox, oy, tile.width, tile.height), rect(0, 0, sel.width, sel.height));
        if (cArea) {
          await sel.ready(cArea);
          const mc = sel.materialize(cArea);
          const data = mc.getContext('2d')!.getImageData(0, 0, mc.width, mc.height).data;
          for (let y = 0; y < mc.height; y++) {
            for (let x = 0; x < mc.width; x++) {
              cov[(cArea.y - oy + y) * tile.width + (cArea.x - ox + x)] = data[(y * mc.width + x) * 4 + 3]!;
            }
          }
        }
        coverage = cov.buffer;
      }

      if (single) {
        const inp = inputs[0];
        let srcWasmId: number | undefined;
        let srcSolid: number | undefined;
        if (!inp) {
          srcSolid = recipe.fill;
        } else if (inp.solid !== undefined) {
          srcSolid = inp.solid;
        } else {
          if (inp.wasmId === undefined) await ensureWasmTile(inp);
          srcWasmId = inp.wasmId;
        }
        const [res] = await tier.runKernels([{
          kernel: shared.kernel, params,
          srcWasmId, srcSolid,
          blockW: tile.width, blockH: tile.height,
          cropX: 0, cropY: 0, w: tile.width, h: tile.height,
          coverage,
          origWasmId: shared.lockAlpha || coverage ? srcWasmId : undefined,
          origSolid: shared.lockAlpha || coverage ? srcSolid : undefined,
          lockAlpha: shared.lockAlpha,
        }]);
        if (res) {
          if (res.solid !== undefined) tile.solid = res.solid;
          else if (res.wasmId !== undefined) adoptWasmTile(tile, res.wasmId);
          tile.alphaBox = res.alphaBox;
          registerTile(tile);
          if (!shared.cheap) recipe.inputs = [];
          return;
        }
      } else {
        // Assemble multi-tile halo/shift block.
        const bw = inputCols * TILE;
        const bh = inputRows * TILE;
        const assembled = new Uint8Array(bw * bh * 4);
        const fill = recipe.fill;
        if (fill >>> 24) {
          const fr = fill & 255, fg = (fill >>> 8) & 255, fb = (fill >>> 16) & 255, fa = (fill >>> 24) & 255;
          for (let i = 0; i < assembled.length; i += 4) { assembled[i] = fr; assembled[i + 1] = fg; assembled[i + 2] = fb; assembled[i + 3] = fa; }
        }
        for (let r = 0; r < inputRows; r++) {
          for (let c = 0; c < inputCols; c++) {
            const inp = inputs[r * inputCols + c];
            if (!inp) continue;
            const dx = c * TILE, dy = r * TILE;
            if (inp.solid !== undefined) {
              const sr = inp.solid & 255, sg = (inp.solid >>> 8) & 255, sb = (inp.solid >>> 16) & 255, sa = (inp.solid >>> 24) & 255;
              for (let y = 0; y < inp.height; y++) {
                let row = ((dy + y) * bw + dx) * 4;
                for (let x = 0; x < inp.width; x++) { assembled[row++] = sr; assembled[row++] = sg; assembled[row++] = sb; assembled[row++] = sa; }
              }
            } else {
              if (inp.wasmId === undefined) await ensureWasmTile(inp);
              const bytes = inp.wasmId !== undefined ? await tier.get(inp.wasmId) : null;
              if (bytes) {
                for (let y = 0; y < inp.height; y++) {
                  assembled.set(bytes.subarray(y * TILE * 4, y * TILE * 4 + inp.width * 4), ((dy + y) * bw + dx) * 4);
                }
              }
            }
          }
        }
        const cropX = Math.max(0, Math.min(bw - tile.width, -block.x));
        const cropY = Math.max(0, Math.min(bh - tile.height, -block.y));
        const [res] = await tier.runKernels([{
          kernel: shared.kernel, params,
          srcBytes: assembled.buffer,
          blockW: bw, blockH: bh,
          cropX, cropY, w: tile.width, h: tile.height,
          coverage, lockAlpha: shared.lockAlpha,
        }]);
        if (res) {
          if (res.solid !== undefined) tile.solid = res.solid;
          else if (res.wasmId !== undefined) adoptWasmTile(tile, res.wasmId);
          tile.alphaBox = res.alphaBox;
          registerTile(tile);
          if (!shared.cheap) recipe.inputs = [];
          return;
        }
      }
    }

    // Fallback when WASM store is unavailable: copy first input hot bitmap.
    const first = inputs[0];
    if (first) {
      await ensureHot(first, false);
      tile.hot = first.hot;
      tile.solid = first.solid;
    } else {
      tile.solid = recipe.fill;
    }
    registerTile(tile);
  })().finally(() => { recipe.computing = undefined; });

  recipe.computing = work;
  await work;
}

setRecipeResolver(resolveDeferredTile);
