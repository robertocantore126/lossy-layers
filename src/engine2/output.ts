import type { DocState, Layer } from '../core/types';
import type { Rect } from '../core/rect';
import { E2_TILE_BYTES, E2_TILE_SIDE, type Engine2SharedMem } from './sharedMem';
import { Engine2TileRenderer } from './tileRenderer';

export interface Engine2OutputResult {
  width: number;
  height: number;
  cols: number;
  rows: number;
  /** Interleaved `[tileIndex, sharedTileId]` pairs in shared wasm64 memory. */
  tiles: Uint32Array;
}

/**
 * Unpremultiply a premultiplied RGBA8 buffer in place to straight RGBA8
 * (matching Lossy's immutable tile storage and export format).
 */
function unpremultiplyInPlace(buf: Uint8Array): void {
  for (let i = 0; i < buf.length; i += 4) {
    const a = buf[i + 3]!;
    if (a === 0) {
      buf[i] = 0;
      buf[i + 1] = 0;
      buf[i + 2] = 0;
    } else if (a < 255) {
      const k = 255 / a;
      buf[i] = Math.min(255, Math.round(buf[i]! * k));
      buf[i + 1] = Math.min(255, Math.round(buf[i + 1]! * k));
      buf[i + 2] = Math.min(255, Math.round(buf[i + 2]! * k));
    }
  }
}

/**
 * Unified output renderer for Engine 2 (Design #7 & Stage 4.2):
 * Merge Down, Merge Visible, Flatten, Thumbnails, and Export all render through
 * the exact same `Engine2TileRenderer` compute pipeline.
 *
 * Every mutating operation builds all output tiles into shared memory first and
 * commits them atomically; if any band fails, allocated tiles are released and
 * the caller's document stays completely untouched.
 */
export class Engine2Output {
  private renderer: Engine2TileRenderer | null = null;

  private async ensureRenderer(): Promise<Engine2TileRenderer> {
    if (!this.renderer) {
      const r = new Engine2TileRenderer();
      if (!(await r.initialize())) throw new Error('Engine 2 WebGPU renderer unavailable for output');
      this.renderer = r;
    }
    return this.renderer;
  }

  /** Render one bounded document band as straight RGBA8 (for streaming JPEG/PNG export). */
  async renderExportBand(doc: DocState, area: Rect, scale = 1): Promise<Uint8Array> {
    const r = await this.ensureRenderer();
    const { pixels } = await r.render(doc, { rect: area, scale }, null, { opaqueOcclusion: true });
    unpremultiplyInPlace(pixels);
    return pixels;
  }

  /** Render a whole-document thumbnail through the same Engine 2 renderer. */
  async renderThumbnail(doc: DocState, maxSide = 256): Promise<{ width: number; height: number; pixels: Uint8Array }> {
    const scale = Math.min(1, maxSide / Math.max(1, doc.width, doc.height));
    const r = await this.ensureRenderer();
    const { pixels, stats } = await r.render(
      doc,
      { rect: { x: 0, y: 0, w: doc.width, h: doc.height }, scale },
      null,
      { opaqueOcclusion: true },
    );
    unpremultiplyInPlace(pixels);
    return { width: stats.width, height: stats.height, pixels };
  }

  /**
   * Render a subset of layers (for Merge Down, Merge Visible, or Flatten) in
   * bounded bands into NEW immutable shared wasm64 tiles.
   *
   * On any error, every newly allocated tile is released before rethrowing so
   * the document and shared memory remain unchanged.
   */
  async flattenLayersToSharedTiles(
    doc: DocState,
    layers: readonly Layer[],
    matte: string,
    mem: Engine2SharedMem,
  ): Promise<Engine2OutputResult> {
    const r = await this.ensureRenderer();
    const subDoc: DocState = { ...doc, matte, layers: [...layers] };
    const width = doc.width;
    const height = doc.height;
    const cols = Math.ceil(width / E2_TILE_SIDE);
    const rows = Math.ceil(height / E2_TILE_SIDE);
    // Render in bounded bands (at most 1024px tall, aligned to 256px tile rows).
    const bandRows = Math.max(1, Math.min(4, Math.floor((4 * 1024 * 1024) / Math.max(1, width * E2_TILE_SIDE))));
    const bandH = bandRows * E2_TILE_SIDE;

    const scratch = mem.alloc(E2_TILE_BYTES);
    if (!scratch) throw new Error('Engine 2 shared memory exhausted during flatten');
    const createdIds: number[] = [];
    const pairs: number[] = [];

    try {
      for (let y0 = 0; y0 < height; y0 += bandH) {
        const bh = Math.min(bandH, height - y0);
        const { pixels } = await r.render(
          subDoc,
          { rect: { x: 0, y: y0, w: width, h: bh }, scale: 1 },
          null,
          { opaqueOcclusion: true },
        );
        unpremultiplyInPlace(pixels);

        const rowStart = Math.floor(y0 / E2_TILE_SIDE);
        const rowEnd = Math.ceil((y0 + bh) / E2_TILE_SIDE);
        for (let ty = rowStart; ty < rowEnd; ty++) {
          const ly0 = ty * E2_TILE_SIDE - y0;
          const th = Math.min(E2_TILE_SIDE, bh - ly0);
          for (let tx = 0; tx < cols; tx++) {
            const lx0 = tx * E2_TILE_SIDE;
            const tw = Math.min(E2_TILE_SIDE, width - lx0);
            const dst = mem.u8(scratch, E2_TILE_BYTES);
            if (tw < E2_TILE_SIDE || th < E2_TILE_SIDE) dst.fill(0);
            for (let y = 0; y < th; y++) {
              const srcOff = ((ly0 + y) * width + lx0) * 4;
              dst.set(pixels.subarray(srcOff, srcOff + tw * 4), y * E2_TILE_SIDE * 4);
            }
            const tileId = mem.createTile(scratch, tw, th);
            if (tileId <= 0) throw new Error('Engine 2 shared memory exhausted while creating output tile');
            const info = mem.tileInfo(tileId);
            if (info && info.tier === 0) {
              mem.release(tileId);
            } else {
              createdIds.push(tileId);
              pairs.push(ty * cols + tx, tileId);
            }
          }
        }
      }
      return { width, height, cols, rows, tiles: new Uint32Array(pairs) };
    } catch (err) {
      // Atomic rollback: release every newly created tile on failure.
      for (const id of createdIds) mem.release(id);
      throw err;
    } finally {
      mem.free(scratch, E2_TILE_BYTES);
    }
  }

  /** Merge Down helper: merges `topLayer` onto `bottomLayer` over transparency. */
  mergeDown(
    doc: DocState,
    bottomLayer: Layer,
    topLayer: Layer,
    mem: Engine2SharedMem,
  ): Promise<Engine2OutputResult> {
    return this.flattenLayersToSharedTiles(doc, [bottomLayer, topLayer], 'transparent', mem);
  }

  private visibleLayers(doc: DocState): Layer[] {
    const byId = new Map<number, Layer>(doc.layers.map((l) => [l.id, l]));
    const isShown = (l: Layer): boolean => {
      let cur: Layer | undefined = l;
      for (let d = 0; cur && d < 64; d++) {
        if (!cur.visible || cur.opacity <= 0) return false;
        cur = cur.parent != null ? byId.get(cur.parent) : undefined;
      }
      return true;
    };
    return doc.layers.filter(isShown);
  }

  /** Merge Visible helper: merges all visible layers over transparency. */
  mergeVisible(doc: DocState, mem: Engine2SharedMem): Promise<Engine2OutputResult> {
    return this.flattenLayersToSharedTiles(doc, this.visibleLayers(doc), 'transparent', mem);
  }

  /** Flatten Image helper: merges all visible layers onto the document matte. */
  flatten(doc: DocState, mem: Engine2SharedMem): Promise<Engine2OutputResult> {
    return this.flattenLayersToSharedTiles(doc, this.visibleLayers(doc), doc.matte, mem);
  }

  dispose(): void {
    this.renderer?.dispose();
    this.renderer = null;
  }
}
