import { BLEND_MODES, type DocState, type Layer } from '../core/types';
import { boundsOf, maxScaleOf, placementOf, type Placement } from '../core/transform';
import { TILE, type Tile, type TiledSurface } from '../core/tiles/surface';
import { levelForScale, Pages, type MiniLevel } from '../gpu/pages';
import {
  BLIT_WGSL,
  buildTileCompositorWGSL,
  DEFAULT_CHUNK_LAYERS,
  ENTRY_CLIP_BASE,
  ENTRY_CLIP_CHILD,
  ENTRY_CLIP_END,
  ENTRY_NOOP,
  SCREEN_TILE,
} from './tileShader';

export interface Engine2RenderOptions {
  chunkLayers?: number;
  opaqueOcclusion?: boolean;
  /** Quantize intermediate blend steps to f16 to match GPUCompositor's rgba16float path. */
  quantizeHalf?: boolean;
}

export interface Engine2RenderStats {
  passes: number;
  computeDispatches: number;
  blitPasses: number;
  tilesX: number;
  tilesY: number;
  maxTileDepth: number;
  avgTileDepth: number;
  totalEntries: number;
  occludedEntries: number;
  listBuildMs: number;
  uploadMs: number;
  encodeMs: number;
  cpuMs: number;
  gpuMs: number | null;
  gpuTimestampsAvailable: boolean;
  width: number;
  height: number;
}

function parseHexMatte(matte: string): [number, number, number, number] {
  if (matte === 'transparent') return [0, 0, 0, 0];
  const m = /^#?([0-9a-f]{6})$/i.exec(matte.trim());
  if (!m) return [1, 1, 1, 1];
  const n = parseInt(m[1]!, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
}

/** Check if an opaque axis-aligned or rotated layer completely covers a document-space tile rect. */
function layerCoversDocRect(
  place: Placement,
  surfW: number,
  surfH: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): boolean {
  if (place.rotation === 0) {
    const lx0 = Math.min(place.x, place.x + surfW * place.scaleX);
    const lx1 = Math.max(place.x, place.x + surfW * place.scaleX);
    const ly0 = Math.min(place.y, place.y + surfH * place.scaleY);
    const ly1 = Math.max(place.y, place.y + surfH * place.scaleY);
    // Keep 1 layer-px inset for bilinear edge safety.
    const padX = Math.abs(place.scaleX);
    const padY = Math.abs(place.scaleY);
    return x0 >= lx0 + padX && x1 <= lx1 - padX && y0 >= ly0 + padY && y1 <= ly1 - padY;
  }
  // Rotated: transform all 4 corners of the tile rect into layer space and check containment.
  const cos = Math.cos(place.rotation);
  const sin = Math.sin(place.rotation);
  const corners: [number, number][] = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]];
  for (const [cx, cy] of corners) {
    const dx = cx - place.x;
    const dy = cy - place.y;
    const u = (cos * dx + sin * dy) / place.scaleX;
    const v = (-sin * dx + cos * dy) / place.scaleY;
    if (u < 1 || v < 1 || u > surfW - 1 || v > surfH - 1) return false;
  }
  return true;
}

/** Check whether every tile of a surface is known opaque (solid with alpha 255, or opaque flag). */
function surfaceIsFullyOpaque(surface: TiledSurface): boolean {
  const fillAlpha = (surface.fill >>> 24) & 255;
  const totalTiles = surface.cols * Math.ceil(surface.height / TILE);
  if (surface.tiles.size < totalTiles && fillAlpha < 255) return false;
  for (const tile of surface.tiles.values()) {
    if (tile.opaque) continue;
    if (tile.solid !== undefined && ((tile.solid >>> 24) & 255) === 255) continue;
    return false;
  }
  return true;
}

/**
 * Stage 0 prototype of the Engine 2 single-pass tiled compute compositor.
 *
 * Uses flat typed arrays for layer metadata, a shared 256px tile atlas
 * (`Pages`), CPU screen-tile binning with top-down opaque occlusion, and
 * chunked compute dispatches so deep stacks never hit GPU TDR timeouts.
 */
export class Engine2TileRenderer {
  private device: GPUDevice | null = null;
  private format: GPUTextureFormat = 'bgra8unorm';
  private hasTimestamps = false;
  private hasF16 = false;
  private pages: Pages | null = null;
  private computePipelines = new Map<boolean, GPUComputePipeline>();
  private blitPipeline: GPURenderPipeline | null = null;
  private accumA: GPUTexture | null = null;
  private accumB: GPUTexture | null = null;
  private outFinal: GPUTexture | null = null;
  private texW = 0;
  private texH = 0;
  private preparedDoc: DocState | null = null;
  lastError = '';

  async initialize(): Promise<boolean> {
    if (this.device) return true;
    if (!navigator.gpu) return false;
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return false;
    const requiredFeatures: GPUFeatureName[] = [];
    if (adapter.features.has('shader-f16')) {
      requiredFeatures.push('shader-f16');
      this.hasF16 = true;
    }
    if (adapter.features.has('timestamp-query')) {
      requiredFeatures.push('timestamp-query');
      this.hasTimestamps = true;
    }
    const device = await adapter.requestDevice({
      requiredFeatures,
      requiredLimits: {
        maxTextureArrayLayers: Math.min(2048, adapter.limits.maxTextureArrayLayers),
      },
    });
    this.device = device;
    device.addEventListener('uncapturederror', (e) => {
      this.lastError = (this.lastError ? this.lastError + ' | ' : '') + e.error.message;
    });
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.pages = new Pages(device);

    const blitModule = device.createShaderModule({ code: BLIT_WGSL });
    this.blitPipeline = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: blitModule, entryPoint: 'vs' },
      fragment: { module: blitModule, entryPoint: 'fs', targets: [{ format: this.format }] },
      primitive: { topology: 'triangle-list' },
    });
    return true;
  }

  get timestampsAvailable(): boolean {
    return this.hasTimestamps;
  }

  get halfFloatAvailable(): boolean {
    return this.hasF16;
  }

  private getComputePipeline(quantizeHalf: boolean): GPUComputePipeline {
    let pipe = this.computePipelines.get(quantizeHalf);
    if (!pipe) {
      const device = this.device!;
      const module = device.createShaderModule({ code: buildTileCompositorWGSL(quantizeHalf) });
      pipe = device.createComputePipeline({
        layout: 'auto',
        compute: { module, entryPoint: 'main' },
      });
      this.computePipelines.set(quantizeHalf, pipe);
    }
    return pipe;
  }

  private ensureTargets(w: number, h: number): void {
    if (this.texW === w && this.texH === h && this.accumA && this.accumB && this.outFinal) return;
    this.accumA?.destroy();
    this.accumB?.destroy();
    this.outFinal?.destroy();
    const device = this.device!;
    const accumUsage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING;
    this.accumA = device.createTexture({ size: [w, h], format: 'rgba16float', usage: accumUsage });
    this.accumB = device.createTexture({ size: [w, h], format: 'rgba16float', usage: accumUsage });
    this.outFinal = device.createTexture({
      size: [w, h],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this.texW = w;
    this.texH = h;
  }

  /** Upload all unique tiles of `doc` into the GPU atlas ahead of timed rendering (or on demand). */
  async uploadDocument(doc: DocState, viewScale: number): Promise<number> {
    if (!this.device || !this.pages) throw new Error('Engine2TileRenderer not initialized');
    const t0 = performance.now();
    const pages = this.pages;
    const needed = new Map<string, { tile: Tile; lvl: MiniLevel }>();
    for (const l of doc.layers) {
      if (!l.visible || l.opacity <= 0) continue;
      const lvl = levelForScale(viewScale * maxScaleOf(l));
      for (const s of [l.surface, l.maskEnabled ? l.maskSurface : undefined]) {
        if (!s) continue;
        for (const tile of s.tiles.values()) {
          if (tile.solid !== undefined && tile.solid === s.fill) continue;
          const k = `${tile.id}:${lvl}`;
          if (!needed.has(k)) needed.set(k, { tile, lvl });
        }
      }
    }
    // Estimate pages needed and reserve once.
    let fullCount = 0;
    let mini1 = 0;
    let mini2 = 0;
    for (const { lvl } of needed.values()) {
      if (lvl === 0) fullCount++;
      else if (lvl === 1) mini1++;
      else mini2++;
    }
    const wantPages = fullCount + Math.ceil(mini1 / 16) + Math.ceil(mini2 / 256) + 8;
    pages.reserve(wantPages);
    for (const { tile, lvl } of needed.values()) {
      if (pages.slot(tile.id, lvl) === undefined) {
        await pages.pageLevel(tile, lvl);
      }
    }
    this.preparedDoc = doc;
    return performance.now() - t0;
  }

  /**
   * Render `doc` at `view` into `canvas` (optional) and return detailed stats + premultiplied RGBA8 pixels.
   */
  async render(
    doc: DocState,
    view: { rect: { x: number; y: number; w: number; h: number }; scale: number },
    canvas: HTMLCanvasElement | null,
    options: Engine2RenderOptions = {},
  ): Promise<{ stats: Engine2RenderStats; pixels: Uint8Array }> {
    if (!this.device || !this.pages || !this.blitPipeline) {
      throw new Error('Engine2TileRenderer not initialized');
    }
    const device = this.device;
    const pages = this.pages;
    const chunkLayers = Math.max(8, options.chunkLayers ?? DEFAULT_CHUNK_LAYERS);
    const useOcclusion = options.opaqueOcclusion !== false;
    const quantizeHalf = options.quantizeHalf ?? this.hasF16;

    const targetW = Math.max(1, Math.ceil(view.rect.w * view.scale));
    const targetH = Math.max(1, Math.ceil(view.rect.h * view.scale));
    this.ensureTargets(targetW, targetH);

    const uploadMs = this.preparedDoc === doc ? 0 : await this.uploadDocument(doc, view.scale);
    // Ensure any tiles at this zoom level's mip are resident.
    const tUpload2 = performance.now();
    for (const l of doc.layers) {
      if (!l.visible || l.opacity <= 0) continue;
      const lvl = levelForScale(view.scale * maxScaleOf(l));
      for (const s of [l.surface, l.maskEnabled ? l.maskSurface : undefined]) {
        if (!s) continue;
        for (const tile of s.tiles.values()) {
          if (tile.solid !== undefined && tile.solid === s.fill) continue;
          if (pages.slot(tile.id, lvl) === undefined) {
            await pages.pageLevel(tile, lvl);
          }
        }
      }
    }
    const totalUploadMs = uploadMs + (performance.now() - tUpload2);

    const cpuStart = performance.now();
    const listStart = cpuStart;

    // 1. Pack flat layer descriptor array & page tables for visible layers.
    const visibleLayers: Layer[] = [];
    const layerPlacements: Placement[] = [];
    const layerBoundsArr: { x: number; y: number; w: number; h: number }[] = [];
    const layerOpaque: boolean[] = [];

    // Group clipping chains: a non-clip layer followed by consecutive clip layers.
    interface LayerGroup {
      baseIdx: number;
      childIndices: number[];
      baseOpaque: boolean;
    }
    const groups: LayerGroup[] = [];

    const docLayers = doc.layers;
    for (let i = 0; i < docLayers.length; i++) {
      const l = docLayers[i]!;
      if (l.kind === 'group' || l.kind === 'adjustment') continue;
      const s = l.surface;
      if (!s) continue;
      if (!l.visible || l.opacity <= 0) {
        // If an invisible base has clipped children, skip them too (matching GPUCompositor).
        if (!l.clip) {
          while (i + 1 < docLayers.length && docLayers[i + 1]!.clip) i++;
        }
        continue;
      }

      const place = placementOf(l);
      const b = boundsOf(place, 0, 0, s.width, s.height);
      const idx = visibleLayers.length;
      visibleLayers.push(l);
      layerPlacements.push(place);
      layerBoundsArr.push(b);
      const isOpaque =
        useOcclusion &&
        !l.clip &&
        l.opacity >= 1 &&
        l.blend === 'source-over' &&
        !(l.maskEnabled && l.maskSurface) &&
        surfaceIsFullyOpaque(s);
      layerOpaque.push(isOpaque);

      if (!l.clip) {
        groups.push({ baseIdx: idx, childIndices: [], baseOpaque: isOpaque });
      } else if (groups.length > 0) {
        groups[groups.length - 1]!.childIndices.push(idx);
      } else {
        // Orphan clip layer with no base below it draws normally.
        groups.push({ baseIdx: idx, childIndices: [], baseOpaque: false });
      }
    }

    const layerCount = visibleLayers.length;
    const layerU32 = new Uint32Array(Math.max(1, layerCount) * 22);
    const layerF32 = new Float32Array(layerU32.buffer);
    const pageTables: number[] = [];

    const addTable = (surface: TiledSurface | undefined, lvl: MiniLevel): { offset: number; count: number } => {
      const offset = pageTables.length / 2;
      const tileCount = surface ? surface.tiles.size : 0;
      let count = 1;
      while (count < Math.max(1, tileCount) * 2) count *= 2;
      const entries = new Uint32Array(count * 2);
      if (surface) {
        for (const [key, tile] of surface.tiles) {
          const slot = pages.slot(tile.id, lvl) ?? (lvl > 0 ? pages.slot(tile.id, 0) : undefined);
          if (slot === undefined) continue;
          let h = (Math.imul(key + 1, 2654435761) >>> 0) & (count - 1);
          while (entries[h * 2] !== 0) h = (h + 1) & (count - 1);
          entries[h * 2] = key + 1;
          entries[h * 2 + 1] = slot + 1;
        }
      }
      for (let k = 0; k < entries.length; k++) pageTables.push(entries[k]!);
      return { offset, count };
    };

    for (let i = 0; i < layerCount; i++) {
      const l = visibleLayers[i]!;
      const s = l.surface!;
      const m = l.maskEnabled ? l.maskSurface : undefined;
      const place = layerPlacements[i]!;
      const lvl = levelForScale(view.scale * maxScaleOf(l));
      const body = addTable(s, lvl);
      const mask = addTable(m, lvl);
      const at = i * 22;
      layerF32[at] = l.x;
      layerF32[at + 1] = l.y;
      layerF32[at + 2] = maxScaleOf(l);
      layerF32[at + 3] = l.opacity;
      const modeBits = (BLEND_MODES.indexOf(l.blend) | ((lvl & 3) << 29)) >>> 0;
      layerU32[at + 4] = s.width;
      layerU32[at + 5] = s.height;
      layerU32[at + 6] = s.cols;
      layerU32[at + 7] = modeBits;
      layerU32[at + 8] = body.offset;
      layerU32[at + 9] = body.count;
      layerU32[at + 10] = s.fill >>> 0;
      layerU32[at + 11] = m ? 1 : 0;
      layerU32[at + 12] = m ? m.width : s.width;
      layerU32[at + 13] = m ? m.height : s.height;
      layerU32[at + 14] = m ? m.cols : s.cols;
      layerU32[at + 15] = mask.offset;
      layerU32[at + 16] = mask.count;
      layerU32[at + 17] = (m ? m.fill : 0xffffffff) >>> 0;
      if (place.rotation === 0 && place.scaleX === place.scaleY) {
        layerF32[at + 18] = 0;
        layerF32[at + 19] = 0;
        layerF32[at + 20] = 0;
        layerF32[at + 21] = 0;
      } else {
        layerF32[at + 18] = place.scaleX;
        layerF32[at + 19] = place.scaleY;
        layerF32[at + 20] = Math.cos(place.rotation);
        layerF32[at + 21] = Math.sin(place.rotation);
      }
    }

    // 2. Build per-screen-tile layer lists with top-down opaque occlusion & chunk-safe clip chains.
    const tilesX = Math.ceil(targetW / SCREEN_TILE);
    const tilesY = Math.ceil(targetH / SCREEN_TILE);
    const totalTiles = tilesX * tilesY;
    const invScale = 1 / view.scale;
    const tileDocW = SCREEN_TILE * invScale;

    // Bin groups into screen tiles (top-down so we can stop as soon as an opaque base covers a tile).
    const tileBuckets: number[][] = Array.from({ length: totalTiles }, () => []);
    const tileOccluded = new Uint8Array(totalTiles);
    let occludedEntries = 0;

    for (let g = groups.length - 1; g >= 0; g--) {
      const grp = groups[g]!;
      const b = layerBoundsArr[grp.baseIdx]!;
      // Pad by 2 screen pixels for bilinear filtering around layer edges.
      const sx0 = Math.floor((b.x - view.rect.x) * view.scale - 2);
      const sy0 = Math.floor((b.y - view.rect.y) * view.scale - 2);
      const sx1 = Math.ceil((b.x + b.w - view.rect.x) * view.scale + 2);
      const sy1 = Math.ceil((b.y + b.h - view.rect.y) * view.scale + 2);
      const tx0 = Math.max(0, Math.floor(sx0 / SCREEN_TILE));
      const ty0 = Math.max(0, Math.floor(sy0 / SCREEN_TILE));
      const tx1 = Math.min(tilesX - 1, Math.floor((sx1 - 1) / SCREEN_TILE));
      const ty1 = Math.min(tilesY - 1, Math.floor((sy1 - 1) / SCREEN_TILE));
      if (tx0 > tx1 || ty0 > ty1) continue;

      const baseLayer = visibleLayers[grp.baseIdx]!;
      const basePlace = layerPlacements[grp.baseIdx]!;
      const baseSurf = baseLayer.surface!;

      for (let ty = ty0; ty <= ty1; ty++) {
        const rowOff = ty * tilesX;
        const docY0 = view.rect.y + ty * tileDocW;
        const docY1 = docY0 + tileDocW;
        for (let tx = tx0; tx <= tx1; tx++) {
          const ti = rowOff + tx;
          if (tileOccluded[ti]) {
            occludedEntries += 1 + grp.childIndices.length;
            continue;
          }
          tileBuckets[ti]!.push(g);
          if (grp.baseOpaque) {
            const docX0 = view.rect.x + tx * tileDocW;
            const docX1 = docX0 + tileDocW;
            if (layerCoversDocRect(basePlace, baseSurf.width, baseSurf.height, docX0, docY0, docX1, docY1)) {
              tileOccluded[ti] = 1;
            }
          }
        }
      }
    }

    // Flatten tile buckets in bottom-to-top order, expanding clip groups and aligning clip chains to chunk boundaries.
    const tileMetaU32 = new Uint32Array(totalTiles * 2);
    const flatEntries: number[] = [];
    let maxTileDepth = 0;
    let totalEntries = 0;

    for (let ty = 0; ty < tilesY; ty++) {
      const docY0 = view.rect.y + ty * tileDocW - 2 * invScale;
      const docY1 = view.rect.y + (ty + 1) * tileDocW + 2 * invScale;
      for (let tx = 0; tx < tilesX; tx++) {
        const ti = ty * tilesX + tx;
        const bucket = tileBuckets[ti]!;
        const start = flatEntries.length;
        const docX0 = view.rect.x + tx * tileDocW - 2 * invScale;
        const docX1 = view.rect.x + (tx + 1) * tileDocW + 2 * invScale;

        for (let bi = bucket.length - 1; bi >= 0; bi--) {
          const grp = groups[bucket[bi]!]!;
          if (grp.childIndices.length === 0) {
            flatEntries.push(grp.baseIdx);
            continue;
          }
          // Filter clipped children to those actually overlapping this tile.
          const activeChildren: number[] = [];
          for (let ci = 0; ci < grp.childIndices.length; ci++) {
            const childIdx = grp.childIndices[ci]!;
            const cb = layerBoundsArr[childIdx]!;
            if (cb.x + cb.w < docX0 || cb.x > docX1 || cb.y + cb.h < docY0 || cb.y > docY1) continue;
            activeChildren.push(childIdx);
          }
          if (activeChildren.length === 0) {
            flatEntries.push(grp.baseIdx);
            continue;
          }
          const chainLen = 1 + activeChildren.length;
          // Ensure a clipping chain never straddles a chunk boundary.
          if (chainLen <= chunkLayers) {
            const localPos = (flatEntries.length - start) % chunkLayers;
            if (localPos + chainLen > chunkLayers) {
              const padCount = chunkLayers - localPos;
              for (let p = 0; p < padCount; p++) flatEntries.push(ENTRY_NOOP);
            }
          }
          flatEntries.push((grp.baseIdx | (ENTRY_CLIP_BASE << 24)) >>> 0);
          for (let ci = 0; ci < activeChildren.length; ci++) {
            const isEnd = ci === activeChildren.length - 1;
            const fl = ENTRY_CLIP_CHILD | (isEnd ? ENTRY_CLIP_END : 0);
            flatEntries.push((activeChildren[ci]! | (fl << 24)) >>> 0);
          }
        }

        const count = flatEntries.length - start;
        tileMetaU32[ti * 2] = start;
        tileMetaU32[ti * 2 + 1] = count;
        totalEntries += count;
        if (count > maxTileDepth) maxTileDepth = count;
      }
    }

    const listBuildMs = performance.now() - listStart;
    const encodeStart = performance.now();

    // 3. Upload storage buffers for this frame.
    const layersBuf = device.createBuffer({
      size: Math.max(16, layerU32.byteLength),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(layersBuf, 0, layerU32);

    const pagesArr = new Uint32Array(Math.max(2, pageTables.length));
    if (pageTables.length) pagesArr.set(pageTables);
    const pagesBuf = device.createBuffer({
      size: Math.max(16, pagesArr.byteLength),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(pagesBuf, 0, pagesArr);

    const tileMetaBuf = device.createBuffer({
      size: Math.max(16, tileMetaU32.byteLength),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(tileMetaBuf, 0, tileMetaU32);

    const entriesArr = new Uint32Array(Math.max(1, flatEntries.length));
    if (flatEntries.length) entriesArr.set(flatEntries);
    const tileEntriesBuf = device.createBuffer({
      size: Math.max(16, entriesArr.byteLength),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(tileEntriesBuf, 0, entriesArr);

    // 4. Split deep tile lists into bounded compute dispatches.
    const numChunks = Math.max(1, Math.ceil(maxTileDepth / chunkLayers));
    const matte = parseHexMatte(doc.matte);
    const pipeline = this.getComputePipeline(quantizeHalf);
    const atlasView = pages.texture.createView({ dimension: '2d-array' });
    const accumAView = this.accumA!.createView();
    const accumBView = this.accumB!.createView();
    const outFinalView = this.outFinal!.createView();

    const uniformStride = 256;
    const uniformBuf = device.createBuffer({
      size: numChunks * uniformStride,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const uniformData = new ArrayBuffer(numChunks * uniformStride);
    for (let c = 0; c < numChunks; c++) {
      const off = c * uniformStride;
      const f = new Float32Array(uniformData, off, 16);
      const u = new Uint32Array(uniformData, off, 16);
      f[0] = view.rect.x;
      f[1] = view.rect.y;
      f[2] = view.scale;
      u[3] = 0; // snap
      u[4] = targetW;
      u[5] = targetH;
      u[6] = tilesX;
      u[7] = c * chunkLayers;
      u[8] = chunkLayers;
      u[9] = c === 0 ? 1 : 0;
      u[10] = c === numChunks - 1 ? 1 : 0;
      u[11] = 0;
      f[12] = matte[0];
      f[13] = matte[1];
      f[14] = matte[2];
      f[15] = matte[3];
    }
    device.queue.writeBuffer(uniformBuf, 0, uniformData);

    // Optional GPU timestamp query set covering all compute chunks + optional blit.
    let querySet: GPUQuerySet | null = null;
    let resolveBuf: GPUBuffer | null = null;
    let readStampBuf: GPUBuffer | null = null;
    if (this.hasTimestamps) {
      querySet = device.createQuerySet({ type: 'timestamp', count: numChunks * 2 });
      resolveBuf = device.createBuffer({
        size: numChunks * 2 * 8,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      readStampBuf = device.createBuffer({
        size: numChunks * 2 * 8,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
    }

    const encoder = device.createCommandEncoder();
    for (let c = 0; c < numChunks; c++) {
      const prevView = c % 2 === 0 ? accumAView : accumBView;
      const nextView = c % 2 === 0 ? accumBView : accumAView;
      const bg = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: atlasView },
          { binding: 1, resource: { buffer: layersBuf } },
          { binding: 2, resource: { buffer: pagesBuf } },
          { binding: 3, resource: { buffer: tileMetaBuf } },
          { binding: 4, resource: { buffer: tileEntriesBuf } },
          { binding: 5, resource: prevView },
          { binding: 6, resource: nextView },
          { binding: 7, resource: outFinalView },
          { binding: 8, resource: { buffer: uniformBuf, offset: c * uniformStride, size: 64 } },
        ],
      });
      const passDesc: GPUComputePassDescriptor = querySet
        ? { timestampWrites: { querySet, beginningOfPassWriteIndex: c * 2, endOfPassWriteIndex: c * 2 + 1 } }
        : {};
      const pass = encoder.beginComputePass(passDesc);
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(tilesX, tilesY, 1);
      pass.end();
    }

    let blitPasses = 0;
    if (canvas) {
      if (canvas.width !== targetW) canvas.width = targetW;
      if (canvas.height !== targetH) canvas.height = targetH;
      const ctx = canvas.getContext('webgpu');
      if (ctx) {
        ctx.configure({ device, format: this.format, alphaMode: 'premultiplied' });
        const blitBg = device.createBindGroup({
          layout: this.blitPipeline.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: outFinalView }],
        });
        const rpass = encoder.beginRenderPass({
          colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }],
        });
        rpass.setPipeline(this.blitPipeline);
        rpass.setBindGroup(0, blitBg);
        rpass.draw(3);
        rpass.end();
        blitPasses = 1;
      }
    }

    if (querySet && resolveBuf && readStampBuf) {
      encoder.resolveQuerySet(querySet, 0, numChunks * 2, resolveBuf, 0);
      encoder.copyBufferToBuffer(resolveBuf, 0, readStampBuf, 0, numChunks * 2 * 8);
    }

    // Readback buffer for pixel comparison.
    const bytesPerRow = Math.ceil((targetW * 4) / 256) * 256;
    const readPixBuf = device.createBuffer({
      size: bytesPerRow * targetH,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    encoder.copyTextureToBuffer({ texture: this.outFinal! }, { buffer: readPixBuf, bytesPerRow }, [targetW, targetH]);

    const encodeMs = performance.now() - encodeStart;
    const cpuMs = performance.now() - cpuStart;
    device.queue.submit([encoder.finish()]);

    let gpuMs: number | null = null;
    if (readStampBuf) {
      await readStampBuf.mapAsync(GPUMapMode.READ);
      const stamps = new BigInt64Array(readStampBuf.getMappedRange().slice(0));
      readStampBuf.unmap();
      let ns = 0n;
      for (let c = 0; c < numChunks; c++) {
        const dt = stamps[c * 2 + 1]! - stamps[c * 2]!;
        if (dt > 0n) ns += dt;
      }
      gpuMs = Number(ns) / 1e6;
    }

    await readPixBuf.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(readPixBuf.getMappedRange());
    const pixels = new Uint8Array(targetW * targetH * 4);
    for (let y = 0; y < targetH; y++) {
      pixels.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + targetW * 4), y * targetW * 4);
    }
    readPixBuf.unmap();

    // Cleanup per-frame buffers.
    layersBuf.destroy();
    pagesBuf.destroy();
    tileMetaBuf.destroy();
    tileEntriesBuf.destroy();
    uniformBuf.destroy();
    readPixBuf.destroy();
    querySet?.destroy();
    resolveBuf?.destroy();
    readStampBuf?.destroy();

    return {
      pixels,
      stats: {
        passes: numChunks + blitPasses,
        computeDispatches: numChunks,
        blitPasses,
        tilesX,
        tilesY,
        maxTileDepth,
        avgTileDepth: totalTiles > 0 ? totalEntries / totalTiles : 0,
        totalEntries,
        occludedEntries,
        listBuildMs,
        uploadMs: totalUploadMs,
        encodeMs,
        cpuMs,
        gpuMs,
        gpuTimestampsAvailable: this.hasTimestamps,
        width: targetW,
        height: targetH,
      },
    };
  }

  dispose(): void {
    this.accumA?.destroy();
    this.accumB?.destroy();
    this.outFinal?.destroy();
    this.pages?.destroy();
    this.device?.destroy();
    this.device = null;
  }
}
