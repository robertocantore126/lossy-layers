import { BLEND_MODES, type DocState, type Layer } from '../core/types';
import { placementOf } from '../core/transform';
import { currentDragSession } from '../core/layerDrag';
import type { Rect } from '../core/rect';
import type { TiledSurface } from '../core/tiles/surface';
import type { TransformFrame } from '../tools/types';
import { Engine2Client } from './client';
import { Engine2Presenter, type Engine2PresentTarget } from './presenter';
import type { Engine2LayerSnapshot } from './engine2.worker';
import { extractInlineAdjustment } from './groupAdjustShader';
import { engine2UnsupportedReason, formatEngine2FallbackMessage } from './unsupported';
import { toEngine2TransformBox } from './overlays';
import { ingestSurfaceToSharedMem } from './lossyIo';
import type { SharedTileSurface } from './editOps';

function parseHexMatte(matte: string): [number, number, number, number] {
  if (matte === 'transparent') return [0, 0, 0, 0];
  const m = /^#?([0-9a-f]{6})$/i.exec(matte.trim());
  if (!m) return [1, 1, 1, 1];
  const n = parseInt(m[1]!, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
}

function packTileMap(tiles: ReadonlyMap<number, number>): Uint32Array {
  const out = new Uint32Array(tiles.size * 2);
  let i = 0;
  for (const [k, id] of tiles) {
    out[i++] = k;
    out[i++] = id;
  }
  return out;
}

const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;
const idOf = (o: object | null | undefined): number => {
  if (!o) return 0;
  let id = objectIds.get(o);
  if (!id) objectIds.set(o, id = nextObjectId++);
  return id;
};

/** Everything `buildSnapshots` reads. The document is edited in place, so the object alone says nothing. */
function sceneKey(doc: DocState): string {
  const out: unknown[] = [doc.width, doc.height, doc.matte];
  for (const l of doc.layers) {
    const p = placementOf(l);
    out.push(l.id, l.kind, l.parent ?? '', l.passThrough !== false, l.visible, l.opacity, l.blend, !!l.clip, l.maskEnabled,
      p.x, p.y, p.scaleX, p.scaleY, p.rotation, idOf(l.surface), l.surface?.tilesVersion ?? 0,
      idOf(l.maskSurface), l.maskSurface?.tilesVersion ?? 0, idOf(l.adjustment));
  }
  return out.join();
}

/**
 * Live application bridge for Engine 2 (strictly behind `flag('engine2')`).
 *
 * - Inspects the WHOLE document via `engine2UnsupportedReason()`; if anything
 *   is unsupported, returns `false` and reports the reason so the entire
 *   document stays on the current engine (never mixing two engines).
 * - Caches `TiledSurface -> SharedTileSurface` per `tilesVersion`, so unchanged
 *   layers are never re-ingested into shared wasm64 memory, and releases the
 *   tiles of every surface the scene no longer holds (deleted, undone, closed).
 * - Presents frames through `Engine2Presenter` (ImageBitmap by default).
 */
export class Engine2AppBridge {
  private readonly client = new Engine2Client();
  private readonly presenter: Engine2Presenter;
  private surfaceCache = new Map<TiledSurface, { version: number; shared: SharedTileSurface; packed: Uint32Array; opaque: boolean }>();
  private lastRefusalKey = '';
  private lastSceneDoc: DocState | null = null;
  private lastDragActive = false;
  private lastSceneKey = '';
  private failed = false;
  private pumping = false;
  private queued: {
    doc: DocState;
    view: { rect: Rect; scale: number };
    transform: TransformFrame | null;
    docScale: number;
  } | null = null;

  constructor(
    target: Engine2PresentTarget,
    private readonly onStatus: (msg: string) => void,
    private readonly onFallback?: () => void,
  ) {
    this.presenter = new Engine2Presenter(this.client, target);
  }

  noteInput(): void {
    this.client.noteInput();
  }

  /**
   * Attempt to route this interactive frame to Engine 2.
   * Returns `true` if Engine 2 owns the whole document, or `false` to fall back
   * cleanly to the current engine.
   */
  tryRender(
    doc: DocState,
    view: { rect: Rect; scale: number },
    transform: TransformFrame | null,
    docScale: number,
  ): boolean {
    if (this.failed) return false;
    const refusal = engine2UnsupportedReason(doc);
    if (refusal) {
      const key = `${refusal.reason}:${refusal.layerId ?? 0}`;
      if (key !== this.lastRefusalKey) {
        this.lastRefusalKey = key;
        this.onStatus(formatEngine2FallbackMessage(refusal));
      }
      return false;
    }
    this.lastRefusalKey = '';
    this.noteInput();
    this.queued = { doc, view: { rect: { ...view.rect }, scale: view.scale }, transform, docScale };
    if (!this.pumping) void this.pump();
    return true;
  }

  private async ingestCached(surface: TiledSurface): Promise<{ shared: SharedTileSurface; packed: Uint32Array; opaque: boolean }> {
    const hit = this.surfaceCache.get(surface);
    if (hit && hit.version === surface.tilesVersion) return hit;
    const mem = this.client.mem!;
    const shared = await ingestSurfaceToSharedMem(surface, mem);
    if (hit) for (const id of hit.shared.tiles.values()) mem.release(id);
    const packed = packTileMap(shared.tiles);
    let opaque = shared.tiles.size >= shared.cols * shared.rows;
    if (opaque) {
      for (const id of shared.tiles.values()) {
        const info = mem.tileInfo(id);
        if (!info || !info.opaque) {
          opaque = false;
          break;
        }
      }
    }
    const entry = { version: surface.tilesVersion, shared, packed, opaque };
    this.surfaceCache.set(surface, entry);
    return entry;
  }

  /** Release the tiles of surfaces outside `used`; the worker must already hold the scene without them. */
  private releaseUnused(used: ReadonlySet<TiledSurface>): void {
    const mem = this.client.mem;
    for (const [surface, { shared }] of this.surfaceCache) {
      if (used.has(surface)) continue;
      this.surfaceCache.delete(surface);
      if (mem) for (const id of shared.tiles.values()) mem.release(id);
    }
  }

  private async buildSnapshots(doc: DocState, used: Set<TiledSurface>): Promise<Engine2LayerSnapshot[]> {
    const out: Engine2LayerSnapshot[] = [];
    for (let i = 0; i < doc.layers.length; i++) {
      const l: Layer = doc.layers[i]!;
      const p = placementOf(l);
      let tiles: Uint32Array = new Uint32Array(0);
      let width = doc.width;
      let height = doc.height;
      let cols = Math.ceil(width / 256);
      let fill = 0;
      let opaque = false;

      if (l.surface) {
        used.add(l.surface);
        const ingested = await this.ingestCached(l.surface);
        tiles = ingested.packed;
        width = l.surface.width;
        height = l.surface.height;
        cols = l.surface.cols;
        fill = l.surface.fill >>> 0;
        opaque = ingested.opaque;
      }

      let maskTiles: Uint32Array | undefined;
      let maskWidth = width;
      let maskHeight = height;
      let maskCols = cols;
      let maskFill = 0xffffffff;
      if (l.maskEnabled && l.maskSurface) {
        used.add(l.maskSurface);
        const ingestedMask = await this.ingestCached(l.maskSurface);
        maskTiles = ingestedMask.packed;
        maskWidth = l.maskSurface.width;
        maskHeight = l.maskSurface.height;
        maskCols = l.maskSurface.cols;
        maskFill = l.maskSurface.fill >>> 0;
      }

      const adj = l.kind === 'adjustment' ? extractInlineAdjustment(l) : null;
      const blendIndex = Math.max(0, BLEND_MODES.indexOf(l.blend));
      let rev = 2166136261 >>> 0;
      const mix = (v: number) => { rev = Math.imul(rev ^ (v | 0), 16777619) >>> 0; };
      // Undo can bring back another surface at the same version.
      mix(idOf(l.surface));
      mix(idOf(l.maskSurface));
      mix(l.surface?.tilesVersion ?? 0);
      mix(l.maskSurface?.tilesVersion ?? 0);
      mix(Math.round(p.x * 16));
      mix(Math.round(p.y * 16));
      mix(Math.round(p.scaleX * 1000));
      mix(Math.round(p.scaleY * 1000));
      mix(Math.round(p.rotation * 10000));
      mix(Math.round(l.opacity * 10000));
      mix(blendIndex);
      mix((l.visible ? 1 : 0) | (l.clip ? 2 : 0) | (l.maskEnabled ? 4 : 0) | (l.passThrough === false ? 8 : 0));
      if (adj) {
        mix(adj.kind);
        mix(Math.round(adj.p0 * 1000));
        mix(Math.round(adj.p1 * 1000));
        mix(Math.round(adj.p2 * 1000));
        mix(Math.round(adj.p3 * 1000));
      }

      out.push({
        id: l.id,
        kind: l.kind,
        parentId: l.parent ?? null,
        passThrough: l.passThrough,
        adjustment: adj,
        revision: rev,
        x: p.x,
        y: p.y,
        scaleX: p.scaleX,
        scaleY: p.scaleY,
        rotation: p.rotation,
        opacity: l.opacity,
        blendIndex,
        visible: l.visible,
        clip: !!l.clip,
        width,
        height,
        cols,
        fill,
        tiles,
        maskEnabled: !!(l.maskEnabled && l.maskSurface),
        maskWidth,
        maskHeight,
        maskCols,
        maskFill,
        maskTiles,
        opaque,
      });
    }
    return out;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      await this.presenter.ensureStarted();
      while (this.queued) {
        const req = this.queued;
        this.queued = null;
        const drag = currentDragSession();
        if (drag?.dirty && this.lastSceneDoc === req.doc) {
          // Stage 2.4 fast path: send only flat matrix deltas for dragged layers.
          const [a, b, c, d, e, f] = drag.matrix;
          const rotDelta = Math.atan2(b, a);
          const sxMul = Math.hypot(a, b);
          const syMul = Math.hypot(c, d);
          const out: number[] = [];
          for (let i = 0; i < req.doc.layers.length; i++) {
            const l = req.doc.layers[i]!;
            if (!drag.ids.has(l.id)) continue;
            const p = placementOf(l);
            const nx = a * p.x + c * p.y + e;
            const ny = b * p.x + d * p.y + f;
            out.push(i, nx, ny, p.scaleX * sxMul, p.scaleY * syMul, p.rotation + rotDelta);
          }
          if (out.length > 0) {
            await this.client.updateTransforms(new Float32Array(out));
          }
          this.lastDragActive = true;
        } else if (this.lastSceneDoc !== req.doc || this.lastDragActive || this.lastSceneKey !== sceneKey(req.doc)) {
          const key = sceneKey(req.doc);
          const used = new Set<TiledSurface>();
          const layers = await this.buildSnapshots(req.doc, used);
          await this.client.setScene(req.doc.width, req.doc.height, parseHexMatte(req.doc.matte), layers);
          this.releaseUnused(used);
          this.lastSceneDoc = req.doc;
          this.lastSceneKey = key;
          this.lastDragActive = false;
        }
        const box = toEngine2TransformBox(req.transform, req.doc.width, req.doc.height, req.docScale);
        await this.presenter.present(req.view, box);
      }
    } catch (err) {
      this.failed = true;
      this.queued = null;
      this.onStatus(`Engine 2 error (falling back to current engine): ${String(err)}`);
      this.onFallback?.();
    } finally {
      this.pumping = false;
      if (this.queued && !this.failed) void this.pump();
    }
  }

  dispose(): void {
    this.queued = null;
    this.releaseUnused(new Set());
    this.client.dispose();
  }
}
