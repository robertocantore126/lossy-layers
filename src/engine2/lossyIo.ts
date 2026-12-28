import { readProject, writeProject, type WriteOptions } from '../io/lossyFile';
import { TiledSurface, TILE, type Tile } from '../core/tiles/surface';
import { ensureHot } from '../core/tiles/residency';
import { attachSurface, snapshotLayer } from '../core/tiles/layer';
import type { DocState } from '../core/types';
import { E2_TILE_BYTES, E2_TILE_SIDE, type Engine2SharedMem } from './sharedMem';
import type { Engine2OpfsTier } from './opfsTier';
import type { SharedTileSurface } from './editOps';

let scratchCanvas: OffscreenCanvas | null = null;
let scratchCtx: OffscreenCanvasRenderingContext2D | null = null;

function getTileCtx(): OffscreenCanvasRenderingContext2D {
  if (!scratchCanvas || !scratchCtx) {
    scratchCanvas = new OffscreenCanvas(E2_TILE_SIDE, E2_TILE_SIDE);
    scratchCtx = scratchCanvas.getContext('2d', { willReadFrequently: true });
    if (!scratchCtx) throw new Error('OffscreenCanvas 2D unavailable for .lossy tile ingest');
  }
  return scratchCtx;
}

/**
 * Ingest a `TiledSurface` (opened from a `.lossy` file) into Engine 2's shared
 * 64-bit WebAssembly tile memory. Solid tiles take zero pixel storage; pixel
 * tiles are written straight into shared memory with m4 + m16 minis generated
 * in the same pass.
 */
export async function ingestSurfaceToSharedMem(
  surface: TiledSurface,
  mem: Engine2SharedMem,
): Promise<SharedTileSurface> {
  const width = surface.width;
  const height = surface.height;
  const cols = surface.cols;
  const rows = Math.ceil(height / E2_TILE_SIDE);
  const tiles = new Map<number, number>();
  const ptr = mem.alloc(E2_TILE_BYTES);
  if (!ptr) throw new Error('Engine 2 shared memory exhausted during .lossy ingest');

  try {
    const ctx = getTileCtx();
    for (const [key, tile] of surface.tiles) {
      if (tile.solid !== undefined) {
        const id = mem.createSolidTile(tile.solid, tile.width, tile.height);
        if (id > 0) tiles.set(key, id);
        continue;
      }
      await ensureHot(tile, false);
      if (!tile.hot) continue;
      ctx.clearRect(0, 0, E2_TILE_SIDE, E2_TILE_SIDE);
      ctx.drawImage(tile.hot, 0, 0, tile.width, tile.height);
      const img = ctx.getImageData(0, 0, E2_TILE_SIDE, E2_TILE_SIDE).data;
      mem.u8(ptr, E2_TILE_BYTES).set(img);
      const id = mem.createTile(ptr, tile.width, tile.height);
      if (id > 0) {
        const info = mem.tileInfo(id);
        if (info && info.tier === 0) mem.release(id);
        else tiles.set(key, id);
      }
    }
  } finally {
    mem.free(ptr, E2_TILE_BYTES);
  }

  return { width, height, cols, rows, tiles };
}

/**
 * Export a `SharedTileSurface` from Engine 2's shared wasm64 memory back into a
 * `TiledSurface` for `writeProject()`, restoring cold OPFS tiles on demand.
 * Preserves the exact `.lossy` file format unchanged.
 */
let nextExportTileId = 1;

export async function exportSharedTilesToSurface(
  shared: SharedTileSurface,
  mem: Engine2SharedMem,
  opfs?: Engine2OpfsTier | null,
  fill = 0,
): Promise<TiledSurface> {
  const surface = new TiledSurface(shared.width, shared.height, fill);
  const ptr = mem.alloc(E2_TILE_BYTES);
  if (!ptr) throw new Error('Engine 2 shared memory exhausted during .lossy save');

  try {
    const tmp = new Uint8ClampedArray(E2_TILE_BYTES);
    for (const [key, tileId] of shared.tiles) {
      const info = mem.tileInfo(tileId);
      if (!info || info.tier === 0) continue;
      const tile: Tile = {
        id: nextExportTileId++,
        width: info.width,
        height: info.height,
        opaque: info.opaque,
        pins: 0,
        secondChance: true,
      };
      if (info.solid) {
        tile.solid = info.solidRgba;
        surface.tiles.set(key, tile);
        continue;
      }
      let n = mem.readStraight(tileId, ptr);
      if (n === -2 && opfs && opfs.restoreCold(tileId)) {
        n = mem.readStraight(tileId, ptr);
      }
      if (n <= 0) continue;
      tmp.set(mem.u8(ptr, E2_TILE_BYTES));
      const imgData = new ImageData(tmp, TILE, TILE);
      tile.hot = await createImageBitmap(imgData, 0, 0, info.width, info.height);
      surface.tiles.set(key, tile);
    }
  } finally {
    mem.free(ptr, E2_TILE_BYTES);
  }
  surface.tilesVersion++;
  return surface;
}

/** Open an existing `.lossy` file and ingest its layer surfaces into Engine 2 shared memory. */
export async function openLossyIntoEngine2(
  file: Blob,
  mem: Engine2SharedMem,
): Promise<{
  doc: DocState;
  sharedByLayer: Map<number, { body?: SharedTileSurface; mask?: SharedTileSurface }>;
}> {
  const doc = await readProject(file);
  const sharedByLayer = new Map<number, { body?: SharedTileSurface; mask?: SharedTileSurface }>();
  for (const layer of doc.layers) {
    const entry: { body?: SharedTileSurface; mask?: SharedTileSurface } = {};
    if (layer.surface) entry.body = await ingestSurfaceToSharedMem(layer.surface, mem);
    if (layer.maskSurface) entry.mask = await ingestSurfaceToSharedMem(layer.maskSurface, mem);
    if (entry.body || entry.mask) sharedByLayer.set(layer.id, entry);
  }
  return { doc, sharedByLayer };
}

/** Save an Engine 2 document to the exact existing `.lossy` file format. */
export async function saveEngine2ToLossy(
  doc: DocState,
  sharedByLayer: ReadonlyMap<number, { body?: SharedTileSurface; mask?: SharedTileSurface }>,
  mem: Engine2SharedMem,
  opfs?: Engine2OpfsTier | null,
  opts: WriteOptions = {},
): Promise<Blob> {
  const layers = await Promise.all(
    doc.layers.map(async (layer) => {
      const shared = sharedByLayer.get(layer.id);
      if (!shared) return layer;
      const body = shared.body
        ? await exportSharedTilesToSurface(shared.body, mem, opfs, layer.surface?.fill ?? 0)
        : layer.surface;
      const mask = shared.mask
        ? await exportSharedTilesToSurface(shared.mask, mem, opfs, layer.maskSurface?.fill ?? 0)
        : layer.maskSurface;
      return attachSurface(snapshotLayer(layer), body, mask);
    }),
  );
  return writeProject({ ...doc, layers }, opts);
}
