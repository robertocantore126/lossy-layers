import { renderTextToCanvas } from '../core/text';
import { renderArrowsLayerCanvas } from '../core/arrows';
import { ctx2d } from '../core/canvas';
import type { DocState, Layer } from '../core/types';
import type { TransformFrame } from '../tools/types';
import type { EngineTransformBox } from '../gpu/transformOverlay';
import { E2_TILE_BYTES, E2_TILE_SIDE, type Engine2SharedMem } from './sharedMem';

export interface SharedRasterTiles {
  width: number;
  height: number;
  cols: number;
  /** Interleaved `[tileIndex, sharedTileId]` pairs in shared wasm64 memory. */
  tiles: Uint32Array;
}

/** Upload an HTMLCanvasElement (from crisp text, vector shapes, or arrows) into shared wasm64 tiles. */
export function canvasToSharedTiles(canvas: HTMLCanvasElement, mem: Engine2SharedMem): SharedRasterTiles {
  const width = Math.max(1, canvas.width);
  const height = Math.max(1, canvas.height);
  const cols = Math.ceil(width / E2_TILE_SIDE);
  const rows = Math.ceil(height / E2_TILE_SIDE);
  const ctx = ctx2d(canvas);
  const scratch = mem.alloc(E2_TILE_BYTES);
  const pairs: number[] = [];
  try {
    for (let ty = 0; ty < rows; ty++) {
      const y0 = ty * E2_TILE_SIDE;
      const th = Math.min(E2_TILE_SIDE, height - y0);
      for (let tx = 0; tx < cols; tx++) {
        const x0 = tx * E2_TILE_SIDE;
        const tw = Math.min(E2_TILE_SIDE, width - x0);
        const img = ctx.getImageData(x0, y0, tw, th).data;
        const dst = mem.u8(scratch, E2_TILE_BYTES);
        if (tw === E2_TILE_SIDE && th === E2_TILE_SIDE) {
          dst.set(img);
        } else {
          dst.fill(0);
          for (let y = 0; y < th; y++) {
            dst.set(img.subarray(y * tw * 4, (y + 1) * tw * 4), y * E2_TILE_SIDE * 4);
          }
        }
        const tileId = mem.createTile(scratch, tw, th);
        if (tileId > 0) {
          const info = mem.tileInfo(tileId);
          if (info && info.tier === 0) mem.release(tileId);
          else pairs.push(ty * cols + tx, tileId);
        }
      }
    }
  } finally {
    mem.free(scratch, E2_TILE_BYTES);
  }
  return { width, height, cols, tiles: new Uint32Array(pairs) };
}

/** Rasterize a text or vector-shape layer at screen resolution directly into shared wasm64 tiles. */
export function rasterizeTextOrShapeLayer(
  layer: Layer,
  viewScale: number,
  mem: Engine2SharedMem,
): SharedRasterTiles | null {
  if (!layer.text) return null;
  const scaleX = Math.max(0.1, Math.min(8, (layer.scaleX ?? 1) * viewScale));
  const scaleY = Math.max(0.1, Math.min(8, (layer.scaleY ?? 1) * viewScale));
  const rendered = renderTextToCanvas(layer.text, scaleX, null, scaleY);
  return canvasToSharedTiles(rendered.canvas, mem);
}

/** Rasterize document arrows at `viewScale` into shared wasm64 tiles, or null if none. */
export function rasterizeArrowsOverlay(
  doc: DocState,
  viewScale: number,
  mem: Engine2SharedMem,
): { raster: SharedRasterTiles; x: number; y: number; scaleX: number; scaleY: number } | null {
  if (!doc.arrows?.length) return null;
  const rendered = renderArrowsLayerCanvas(doc, viewScale);
  if (!rendered) return null;
  return {
    raster: canvasToSharedTiles(rendered.canvas, mem),
    x: rendered.x,
    y: rendered.y,
    scaleX: rendered.scaleX,
    scaleY: rendered.scaleY,
  };
}

/** Convert a tool's `TransformFrame` into `EngineTransformBox` for same-submit GPU rendering. */
export function toEngine2TransformBox(
  frame: TransformFrame | null,
  docWidth: number,
  docHeight: number,
  docScale: number,
  dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
): EngineTransformBox | null {
  if (!frame) return null;
  const cos = Math.abs(Math.cos(frame.angle));
  const sin = Math.abs(Math.sin(frame.angle));
  const hw = Math.abs(frame.width) * 0.5;
  const hh = Math.abs(frame.height) * 0.5;
  const pad = 12 / Math.max(1e-4, docScale);
  const ex = hw * cos + hh * sin + pad;
  const ey = hw * sin + hh * cos + pad;
  if (frame.cx - ex < 0 || frame.cy - ey < 0 || frame.cx + ex > docWidth || frame.cy + ey > docHeight) {
    return null;
  }
  return {
    cx: frame.cx,
    cy: frame.cy,
    width: frame.width,
    height: frame.height,
    angle: frame.angle,
    activeHandle: frame.activeHandle ?? -1,
    dpr,
  };
}
