/*
 * Which way for a new command:
 *
 * | The new pixel depends on                      | Write it as                                            |
 * |-----------------------------------------------|--------------------------------------------------------|
 * | Only itself                                   | `deferMap`                                             |
 * | Its neighbours within a known distance        | `deferReach`                                           |
 * | Another position (flip, move, crop, scale)    | `deferFlip`, `deferShift`, `deferCrop`, `resample`     |
 * | The whole picture                             | A background job that installs its result when done    |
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
import { adoptWasmTile, bitmapOfRaw, bytesOfTile, ensureWasmTile, registerTile, setRecipeResolver } from './residency';
import { hasPixels, makeTile, notifyTiles, standIn, TILE, TiledSurface, type RecipeParams, type Tile, type TileRecipe } from './surface';
import { onDeferredTilesDone, wasmTier, wasmTierEnabled, wasmTierEvict } from './wasmTier';

const deferredRegistry = new Map<number, WeakRef<Tile>>();
/** Whether a command may defer its tiles: the kernels run in the store worker. */
export const canDefer = (): boolean => wasmTierEnabled();

/**
 * Give a deferred tile its result. The background pass and an explicit read can
 * both compute the same tile: the first one in wins, and the other's store
 * handle is freed here, since no tile will ever own it.
 */
function publish(tile: Tile, res: { wasmId?: number; solid?: number; alphaBox: AlphaBox | null }): void {
  deferredRegistry.delete(tile.id);
  if (hasPixels(tile)) {
    if (res.wasmId !== undefined && res.wasmId !== tile.wasmId) wasmTierEvict(res.wasmId);
    return;
  }
  if (res.solid !== undefined) tile.solid = res.solid;
  else if (res.wasmId !== undefined) adoptWasmTile(tile, res.wasmId);
  tile.alphaBox = res.alphaBox;
  // The recipe keeps the tiles from before the command alive: done with it.
  tile.recipe = undefined;
  registerTile(tile);
}

onDeferredTilesDone((results) => {
  let any = false;
  for (const r of results) {
    const tile = deferredRegistry.get(r.tileId)?.deref();
    if (!tile) {
      deferredRegistry.delete(r.tileId);
      // The tile is gone or was computed another way: nobody owns this handle.
      if (r.wasmId !== undefined) wasmTierEvict(r.wasmId);
      continue;
    }
    any = true;
    publish(tile, r);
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
  // The chain is drawn from the pixels before the commands: they have to exist.
  // Without a node for every step (a blur has none) it would skip that step.
  if (!gpuNode) return;
  if (!source.gpuRecipe) for (const t of source.tiles.values()) if (!hasPixels(t) && !t.pending) return;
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
  const out = new TiledSurface(surface.width, surface.height, opts.outFill ?? surface.fill);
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

  const selected = sel ? rect(-selOff.x, -selOff.y, sel.width, sel.height) : null;
  for (const [index, src] of surface.tiles) {
    const r = tileRect(surface.cols, surface.width, surface.height, index);
    const hasCov = !!sel;
    // Out of the selection's reach nothing changes: the tile stays itself.
    if (selected && !intersect(r, selected)) { out.tiles.set(index, src); continue; }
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
    // A kernel that fills transparent pixels can reach past the old box.
    const outer = !preservesEmpty ? undefined : src.outerBox !== undefined ? src.outerBox : src.alphaBox;
    const tile = makeTile(r.w, r.h, {
      recipe,
      outerBox: outer,
      previous: standIn(src),
    });
    if (depth > MAX_RECIPE_DEPTH) void resolveDeferredTile(src).catch(() => {});
    if (!hasCov) { dedup.set(src.id, tile); toSchedule.push({ tile, src, fill: surface.fill }); }
    out.tiles.set(index, tile);
  }
  // A missing tile stands for the surface's fill. Unless the caller gave the
  // new fill, those tiles have to be computed too wherever the kernel changes them.
  if (opts.outFill === undefined && (surface.fill !== 0 || !preservesEmpty && !opts.lockAlpha)) {
    for (let ty = 0; ty < rows; ty++) for (let tx = 0; tx < surface.cols; tx++) {
      const index = ty * surface.cols + tx;
      if (out.tiles.has(index)) continue;
      const r = tileRect(surface.cols, surface.width, surface.height, index);
      if (selected && !intersect(r, selected)) continue;
      const recipe: TileRecipe = {
        shared, inputs: [null], inputCols: 1, inputRows: 1,
        block: rect(0, 0, r.w, r.h), fill: surface.fill, tileIndex: index, depth: 1,
        ...(sel ? { coverage: { selection: sel, x: r.x + selOff.x, y: r.y + selOff.y } } : {}),
      };
      const tile = makeTile(r.w, r.h, { recipe });
      out.tiles.set(index, tile);
      if (!sel) toSchedule.push({ tile, src: null, fill: surface.fill });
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
      block: rect(bx0 - tx0 * TILE, by0 - ty0 * TILE, bx1 - bx0, by1 - by0),
      cropX: r.x - bx0,
      cropY: r.y - by0,
      fill: surface.fill,
      tileIndex: index,
      ...(sel ? { coverage: { selection: sel, x: r.x + selOff.x, y: r.y + selOff.y } } : {}),
      depth: maxDepth + 1,
    };
    // Pixels can arrive from the neighbours as well, so this tile's own box
    // says nothing about the result unless it has none.
    const outer = inputs.length === 1 ? growBox(prev?.outerBox ?? prev?.alphaBox, hPx, r.w, r.h) : undefined;
    const tile = makeTile(r.w, r.h, { recipe, outerBox: outer, previous: prev && standIn(prev) });
    if (maxDepth >= MAX_RECIPE_DEPTH) for (const t of inputs) if (t?.recipe) void resolveDeferredTile(t).catch(() => {});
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

/** The recipe's selection over one tile, a coverage byte per pixel. */
async function coverageOf(tile: Tile, recipe: TileRecipe): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (!recipe.coverage) return undefined;
  const cov = new Uint8Array(tile.width * tile.height);
  const { selection: sel, x: ox, y: oy } = recipe.coverage;
  const area = intersect(rect(ox, oy, tile.width, tile.height), rect(0, 0, sel.width, sel.height));
  if (!area) return cov;
  await sel.ready(area);
  const canvas = sel.materialize(area);
  const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
  for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
    cov[(area.y - oy + y) * tile.width + (area.x - ox + x)] = data[(y * canvas.width + x) * 4 + 3]!;
  }
  return cov;
}

/** The pixels a recipe reads, tightly packed: `recipe.block` cut out of its input tiles. */
async function assembleBlock(recipe: TileRecipe): Promise<Uint8Array<ArrayBuffer>> {
  const { block, inputCols, inputRows, inputs } = recipe;
  const out = new Uint8Array(block.w * block.h * 4), words = new Uint32Array(out.buffer);
  if (recipe.fill) words.fill(recipe.fill);
  for (let r = 0; r < inputRows; r++) for (let c = 0; c < inputCols; c++) {
    const inp = inputs[r * inputCols + c];
    if (!inp) continue;
    const at = rect(c * TILE, r * TILE, inp.width, inp.height), part = intersect(at, block);
    if (!part) continue;
    let bytes: Uint8Array | null = null;
    if (inp.solid === undefined) {
      if (wasmTierEnabled() && inp.wasmId === undefined) await ensureWasmTile(inp);
      if (inp.solid === undefined) bytes = inp.wasmId !== undefined ? await (await wasmTier()).get(inp.wasmId) : new Uint8Array(await bytesOfTile(inp));
    }
    for (let y = 0; y < part.h; y++) {
      const to = (part.y - block.y + y) * block.w + part.x - block.x;
      if (!bytes) { words.fill(inp.solid!, to, to + part.w); continue; }
      const from = ((part.y - at.y + y) * TILE + part.x - at.x) * 4;
      out.set(bytes.subarray(from, from + part.w * 4), to * 4);
    }
  }
  return out;
}

/**
 * The same kernels in JS, for a tile whose command ran before the store worker
 * failed. A kernel without a version here leaves the pixels as they were: the
 * layer stays usable, and the console says which filter is missing.
 */
function runKernelHere(tile: Tile, recipe: TileRecipe, src: Uint8Array, coverage?: Uint8Array): Uint8Array<ArrayBuffer> {
  const { shared, block } = recipe, { kernel, params, lockAlpha } = shared;
  const cx = recipe.cropX ?? 0, cy = recipe.cropY ?? 0, w = tile.width, h = tile.height;
  const out = new Uint8Array(TILE * TILE * 4);
  const known = ['lut3', 'flip_h', 'flip_v', 'shift', 'fill', 'erase', 'mask_invert'].includes(kernel);
  if (!known) console.error(`The tile worker is not running: ${kernel} was not applied to a tile.`);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const own = ((cy + y) * block.w + cx + x) * 4, o = (y * TILE + x) * 4;
    const s = kernel === 'flip_h' ? ((cy + y) * block.w + cx + w - 1 - x) * 4 : kernel === 'flip_v' ? ((cy + h - 1 - y) * block.w + cx + x) * 4 : own;
    let r = src[s]!, g = src[s + 1]!, b = src[s + 2]!, a = src[s + 3]!;
    if (kernel === 'lut3') { r = params[r]!; g = params[256 + g]!; b = params[512 + b]!; }
    else if (kernel === 'fill') { r = params[0]!; g = params[1]!; b = params[2]!; a = params[3] ?? 255; }
    else if (kernel === 'erase') a = 0;
    else if (kernel === 'mask_invert') { r = g = b = 255; a = 255 - a; }
    const oa = src[own + 3]!, t = coverage ? coverage[y * w + x]! / 255 : 1;
    if (t < 1) {
      const keep = oa * (1 - t), add = a * t, sum = keep + add;
      if (sum > 0) { r = (src[own]! * keep + r * add) / sum; g = (src[own + 1]! * keep + g * add) / sum; b = (src[own + 2]! * keep + b * add) / sum; }
      a = sum;
    }
    if (lockAlpha) a = oa;
    if (Math.round(a) > 0) { out[o] = Math.round(r); out[o + 1] = Math.round(g); out[o + 2] = Math.round(b); out[o + 3] = Math.round(a); }
  }
  return out;
}

/**
 * Compute a deferred tile now, its inputs first. The result goes to the tile
 * store (or becomes a solid colour) and the recipe is dropped with everything
 * it kept alive.
 */
export async function resolveDeferredTile(tile: Tile): Promise<void> {
  const recipe = tile.recipe;
  if (!recipe || hasPixels(tile)) return;
  if (recipe.computing) { await recipe.computing; return; }

  const work = (async () => {
    for (const inp of recipe.inputs) if (inp?.recipe) await resolveDeferredTile(inp);
    // The background pass may have delivered it while the inputs were computed.
    if (hasPixels(tile)) return;
    const { shared, inputs, block } = recipe;
    const cropX = recipe.cropX ?? 0, cropY = recipe.cropY ?? 0;
    const inp = inputs[0] ?? null;
    const single = inputs.length === 1 && block.x === 0 && block.y === 0 && cropX === 0 && cropY === 0
      && block.w === tile.width && block.h === tile.height && (!inp || inp.width === tile.width && inp.height === tile.height);

    if (wasmTierEnabled()) {
      try {
        const tier = await wasmTier();
        const params: number[] | ArrayBuffer = shared.params instanceof Uint8Array
          ? (shared.params.buffer.slice(shared.params.byteOffset, shared.params.byteOffset + shared.params.byteLength) as ArrayBuffer)
          : [...shared.params];
        const coverage = (await coverageOf(tile, recipe))?.buffer;
        let srcWasmId: number | undefined, srcSolid: number | undefined, srcBytes: ArrayBuffer | undefined;
        if (single) {
          if (inp && inp.solid === undefined && inp.wasmId === undefined) await ensureWasmTile(inp);
          srcSolid = inp ? inp.solid : recipe.fill;
          if (srcSolid === undefined) srcWasmId = inp?.wasmId;
        }
        if (srcSolid === undefined && srcWasmId === undefined) srcBytes = (await assembleBlock(recipe)).buffer;
        const [res] = await tier.runKernels([{
          kernel: shared.kernel, params, srcWasmId, srcSolid, srcBytes,
          blockW: block.w, blockH: block.h, cropX, cropY, w: tile.width, h: tile.height,
          coverage, lockAlpha: shared.lockAlpha,
        }]);
        if (res) { publish(tile, res); return; }
      } catch (error) {
        console.warn('Tile worker could not compute a tile; computing it here', error);
      }
      if (hasPixels(tile)) return;
    }
    const raw = runKernelHere(tile, recipe, await assembleBlock(recipe), await coverageOf(tile, recipe));
    const hot = await bitmapOfRaw(raw, tile.width, tile.height);
    if (hasPixels(tile)) { hot.close(); return; }
    deferredRegistry.delete(tile.id);
    tile.hot = hot;
    tile.recipe = undefined;
    registerTile(tile);
  })().finally(() => { recipe.computing = undefined; });

  recipe.computing = work;
  await work;
}

setRecipeResolver(resolveDeferredTile);
