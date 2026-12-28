import { E2_TILE_SIDE, type Engine2SharedMem } from './sharedMem';

export interface BrushDabPoint {
  x: number;
  y: number;
  radius: number;
  hardness: number;
  flow: number;
}

export interface LiveStrokeState {
  strokeId: number;
  layerId: number;
  colorWord: number;
  opacity: number;
  erase: boolean;
  /** Accumulated 64×64 coverage cells keyed by `${cx},${cy}` in shared wasm64 memory. */
  cells: Map<string, { cellX: number; cellY: number; ptr: number }>;
  /** Dirty layer-space bounds touched by this stroke. */
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface CommittedStrokeResult {
  strokeId: number;
  layerId: number;
  /** Map of `tileKey -> newSharedTileId` to swap atomically into the scene in the same frame that clears the live stroke. */
  replacedTiles: Map<number, number>;
  /** Old tile IDs to release once the atomic swap is committed (or kept in undo history). */
  previousTiles: Map<number, number>;
}

/**
 * WGSL compute shader for drawing brush dabs directly into a live stroke
 * coverage texture on the GPU (`r32float` or `r8unorm` coverage accumulation).
 */
export const GPU_DAB_WGSL = /* wgsl */ `
struct DabUniform {
  cx: f32,
  cy: f32,
  radius: f32,
  hardness: f32,
  flow: f32,
  mode: u32, // 0 = max, 1 = over
  originX: i32,
  originY: i32,
};

@group(0) @binding(0) var prevCov: texture_2d<f32>;
@group(0) @binding(1) var nextCov: texture_storage_2d<r32float, write>;
@group(0) @binding(2) var<uniform> d: DabUniform;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(nextCov);
  if (gid.x >= dims.x || gid.y >= dims.y) { return; }
  let px = vec2f(f32(d.originX + i32(gid.x)) + 0.5, f32(d.originY + i32(gid.y)) + 0.5);
  let dist = distance(px, vec2f(d.cx, d.cy));
  let cur = textureLoad(prevCov, vec2i(gid.xy), 0).r;
  if (dist >= d.radius) {
    textureStore(nextCov, vec2i(gid.xy), vec4f(cur, 0.0, 0.0, 1.0));
    return;
  }
  let hard = clamp(d.hardness, 0.0, 0.999);
  let t = clamp((d.radius - dist) / max(1e-4, d.radius * (1.0 - hard)), 0.0, 1.0);
  let s = t * t * (3.0 - 2.0 * t);
  let a = s * d.flow;
  let outCov = select(cur + (1.0 - cur) * a, max(cur, a), d.mode == 0u);
  textureStore(nextCov, vec2i(gid.xy), vec4f(outCov, 0.0, 0.0, 1.0));
}
`;

const CELL_SIDE = 64;
const CELL_BYTES = CELL_SIDE * CELL_SIDE * 4;

/**
 * Engine 2 live brush controller (Stage 4.1).
 *
 * - Accumulates dabs into 64×64 shared-memory coverage cells via SIMD `e2_dab_disc`
 *   (and mirrors to the GPU live stroke coverage texture for instant display).
 * - On stroke end, commits coverage into NEW immutable shared tiles and returns
 *   the exact tile-ID swap map so the Engine 2 worker swaps tile IDs and clears
 *   the live stroke in the SAME frame — preventing white flashes and double-dark dabs.
 * - Serializes commits in a queue so rapid consecutive strokes never race or drop dabs.
 */
export class Engine2BrushController {
  private nextStrokeId = 1;
  private active: LiveStrokeState | null = null;
  private commitQueue: Promise<void> = Promise.resolve();

  constructor(private readonly mem: Engine2SharedMem) {}

  get currentStroke(): LiveStrokeState | null {
    return this.active;
  }

  beginStroke(layerId: number, colorWord: number, opacity: number, erase: boolean): LiveStrokeState {
    if (this.active) this.discardStroke(this.active);
    this.active = {
      strokeId: this.nextStrokeId++,
      layerId,
      colorWord: colorWord >>> 0,
      opacity,
      erase,
      cells: new Map(),
      minX: Infinity,
      minY: Infinity,
      maxX: -Infinity,
      maxY: -Infinity,
    };
    return this.active;
  }

  /** Stamp one or more dabs into the active stroke's shared-memory coverage cells. */
  addDabs(dabs: readonly BrushDabPoint[], mode: 0 | 1 = 1): void {
    const s = this.active;
    if (!s) return;
    for (const dab of dabs) {
      if (dab.radius <= 0 || dab.flow <= 0) continue;
      const x0 = Math.floor(dab.x - dab.radius - 1);
      const y0 = Math.floor(dab.y - dab.radius - 1);
      const x1 = Math.ceil(dab.x + dab.radius + 1);
      const y1 = Math.ceil(dab.y + dab.radius + 1);
      if (x0 < s.minX) s.minX = x0;
      if (y0 < s.minY) s.minY = y0;
      if (x1 > s.maxX) s.maxX = x1;
      if (y1 > s.maxY) s.maxY = y1;

      const cx0 = Math.floor(x0 / CELL_SIDE);
      const cy0 = Math.floor(y0 / CELL_SIDE);
      const cx1 = Math.floor((x1 - 1) / CELL_SIDE);
      const cy1 = Math.floor((y1 - 1) / CELL_SIDE);
      for (let cy = cy0; cy <= cy1; cy++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const key = `${cx},${cy}`;
          let cell = s.cells.get(key);
          if (!cell) {
            const ptr = this.mem.alloc(CELL_BYTES);
            if (!ptr) continue;
            this.mem.u8(ptr, CELL_BYTES).fill(0);
            cell = { cellX: cx * CELL_SIDE, cellY: cy * CELL_SIDE, ptr };
            s.cells.set(key, cell);
          }
          this.mem.dabDisc(cell.ptr, cell.cellX, cell.cellY, dab.x, dab.y, dab.radius, dab.hardness, dab.flow, mode);
        }
      }
    }
  }

  /**
   * End the active stroke and enqueue an atomic commit into immutable shared tiles.
   * Rapid consecutive strokes can call `beginStroke()` immediately while the previous
   * stroke's commit finishes in FIFO order.
   */
  endStroke(
    layerWidth: number,
    layerHeight: number,
    existingTiles: ReadonlyMap<number, number>,
    onCommitted: (result: CommittedStrokeResult) => void,
  ): Promise<CommittedStrokeResult | null> {
    const stroke = this.active;
    this.active = null;
    if (!stroke || stroke.cells.size === 0 || stroke.minX >= stroke.maxX) {
      if (stroke) this.discardStroke(stroke);
      return Promise.resolve(null);
    }

    const work = this.commitQueue.then(() => {
      try {
        const res = this.commitSync(stroke, layerWidth, layerHeight, existingTiles);
        onCommitted(res);
        return res;
      } finally {
        this.discardStroke(stroke);
      }
    });
    this.commitQueue = work.then(() => {}, () => {});
    return work;
  }

  private commitSync(
    stroke: LiveStrokeState,
    layerWidth: number,
    layerHeight: number,
    existingTiles: ReadonlyMap<number, number>,
  ): CommittedStrokeResult {
    const cols = Math.ceil(layerWidth / E2_TILE_SIDE);
    const rows = Math.ceil(layerHeight / E2_TILE_SIDE);
    const tx0 = Math.max(0, Math.floor(stroke.minX / E2_TILE_SIDE));
    const ty0 = Math.max(0, Math.floor(stroke.minY / E2_TILE_SIDE));
    const tx1 = Math.min(cols - 1, Math.floor((stroke.maxX - 1) / E2_TILE_SIDE));
    const ty1 = Math.min(rows - 1, Math.floor((stroke.maxY - 1) / E2_TILE_SIDE));

    const replacedTiles = new Map<number, number>();
    const previousTiles = new Map<number, number>();
    const covTilePtr = this.mem.alloc(E2_TILE_SIDE * E2_TILE_SIDE);
    if (!covTilePtr) return { strokeId: stroke.strokeId, layerId: stroke.layerId, replacedTiles, previousTiles };

    try {
      const alphaByte = Math.round(Math.max(0, Math.min(1, stroke.opacity)) * 255);
      for (let ty = ty0; ty <= ty1; ty++) {
        const y0 = ty * E2_TILE_SIDE;
        const th = Math.min(E2_TILE_SIDE, layerHeight - y0);
        for (let tx = tx0; tx <= tx1; tx++) {
          const x0 = tx * E2_TILE_SIDE;
          const tw = Math.min(E2_TILE_SIDE, layerWidth - x0);
          const dstCov = this.mem.u8(covTilePtr, tw * th);
          dstCov.fill(0);

          let touched = false;
          const cMinX = Math.floor(x0 / CELL_SIDE);
          const cMaxX = Math.floor((x0 + tw - 1) / CELL_SIDE);
          const cMinY = Math.floor(y0 / CELL_SIDE);
          const cMaxY = Math.floor((y0 + th - 1) / CELL_SIDE);
          for (let cy = cMinY; cy <= cMaxY; cy++) {
            for (let cx = cMinX; cx <= cMaxX; cx++) {
              const cell = stroke.cells.get(`${cx},${cy}`);
              if (!cell) continue;
              const srcF32 = this.mem.f32(cell.ptr, CELL_SIDE * CELL_SIDE);
              const ox = Math.max(0, x0 - cell.cellX);
              const oy = Math.max(0, y0 - cell.cellY);
              const ex = Math.min(CELL_SIDE, x0 + tw - cell.cellX);
              const ey = Math.min(CELL_SIDE, y0 + th - cell.cellY);
              for (let y = oy; y < ey; y++) {
                const dy = cell.cellY + y - y0;
                for (let x = ox; x < ex; x++) {
                  const v = srcF32[y * CELL_SIDE + x]!;
                  if (v > 0) {
                    const dx = cell.cellX + x - x0;
                    dstCov[dy * tw + dx] = Math.min(255, Math.round(v * 255));
                    touched = true;
                  }
                }
              }
            }
          }
          if (!touched) continue;

          const tileKey = ty * cols + tx;
          const baseId = existingTiles.get(tileKey) ?? 0;
          const nextId = this.mem.blendCoverage(baseId, covTilePtr, tw, th, stroke.colorWord, alphaByte, stroke.erase);
          if (nextId > 0) {
            replacedTiles.set(tileKey, nextId);
            if (baseId > 0) previousTiles.set(tileKey, baseId);
          }
        }
      }
    } finally {
      this.mem.free(covTilePtr, E2_TILE_SIDE * E2_TILE_SIDE);
    }

    return { strokeId: stroke.strokeId, layerId: stroke.layerId, replacedTiles, previousTiles };
  }

  private discardStroke(stroke: LiveStrokeState): void {
    for (const cell of stroke.cells.values()) {
      this.mem.free(cell.ptr, CELL_BYTES);
    }
    stroke.cells.clear();
  }
}
