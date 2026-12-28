import { Engine2SharedMem } from './sharedMem';
import { Engine2Atlas } from './atlas';
import { Engine2OpfsTier } from './opfsTier';
import { Engine2GpuBudget } from './gpuBudget';
import { Engine2TileScheduler } from './tileScheduler';
import { Engine2ScreenTileCache, screenTileFingerprint } from './readiness';
import { OP_ADJUSTMENT, type InlineAdjustmentParams } from './groupAdjustShader';
import {
  BLIT_WGSL,
  buildFullTileCompositorWGSL,
  DEFAULT_CHUNK_LAYERS,
  ENTRY_CLIP_BASE,
  ENTRY_CLIP_CHILD,
  ENTRY_CLIP_END,
  ENTRY_NOOP,
  SCREEN_TILE,
  TILE_FLAG_CACHED,
  TILE_FLAG_KEEP_PREV,
} from './tileShader';
import { drawTransformOverlay, warmTransformOverlayPipeline, type EngineTransformBox } from '../gpu/transformOverlay';
import { Arena } from '../gpu/arena';

declare function postMessage(message: unknown, transfer?: Transferable[]): void;

export interface Engine2LayerSnapshot {
  id: number;
  kind?: 'image' | 'paint' | 'group' | 'adjustment';
  parentId?: number | null;
  passThrough?: boolean;
  adjustment?: InlineAdjustmentParams | null;
  revision?: number;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  opacity: number;
  blendIndex: number;
  visible: boolean;
  clip: boolean;
  width: number;
  height: number;
  cols: number;
  fill: number;
  /** Interleaved `[tileKey, sharedTileId]` pairs. */
  tiles: Uint32Array;
  maskEnabled: boolean;
  maskWidth: number;
  maskHeight: number;
  maskCols: number;
  maskFill: number;
  maskTiles?: Uint32Array;
  opaque: boolean;
}

export interface Engine2WorkerRequest {
  id: number;
  op: 'init' | 'scene' | 'transformDelta' | 'render' | 'dispose';
  module?: WebAssembly.Module;
  memory?: WebAssembly.Memory;
  budgetBytes?: number;
  /** Shared Int32Array[1] incremented by main thread on any input to preempt background work. */
  inputEpochBuf?: SharedArrayBuffer;
  docWidth?: number;
  docHeight?: number;
  matte?: [number, number, number, number];
  layers?: Engine2LayerSnapshot[];
  /** Matrix-only delta updates: `[layerIndex, x, y, scaleX, scaleY, rotation]` tuples. */
  deltas?: Float32Array;
  view?: { x: number; y: number; w: number; h: number; scale: number };
  transformBox?: EngineTransformBox | null;
  directCanvas?: OffscreenCanvas;
  chunkLayers?: number;
}

export interface Engine2WorkerReply {
  id: number;
  ok: boolean;
  bitmap?: ImageBitmap;
  direct?: boolean;
  width?: number;
  height?: number;
  incomplete?: boolean;
  passes?: number;
  cpuMs?: number;
  error?: string;
}

let mem: Engine2SharedMem | null = null;
let opfs: Engine2OpfsTier | null = null;
let device: GPUDevice | null = null;
let atlas: Engine2Atlas | null = null;
let scheduler: Engine2TileScheduler | null = null;
const gpuBudget = new Engine2GpuBudget();
const screenCache = new Engine2ScreenTileCache();
let inputEpoch: Int32Array | null = null;
let lastEpochSeen = 0;

let canvas: OffscreenCanvas = new OffscreenCanvas(1, 1);
let context: GPUCanvasContext | null = null;
let directMode = false;
let canvasFormat: GPUTextureFormat = 'bgra8unorm';
let computePipeline: GPUComputePipeline | null = null;
let blitPipeline: GPURenderPipeline | null = null;
let accumA: GPUTexture | null = null;
let accumB: GPUTexture | null = null;
let finalA: GPUTexture | null = null;
let finalB: GPUTexture | null = null;
let finalFlip = 0;
let hasPrevFrame = false;
let prevViewKey = '';
let texW = 0;
let texH = 0;

let docMatte: [number, number, number, number] = [0.12, 0.14, 0.17, 1];
let sceneLayers: Engine2LayerSnapshot[] = [];
let sceneRev = 1;

function isPreempted(): boolean {
  if (!inputEpoch) return false;
  return Atomics.load(inputEpoch, 0) !== lastEpochSeen;
}

async function initGpu(): Promise<void> {
  if (device) return;
  if (!gpuBudget.canReviveNow()) throw new Error('WebGPU device recovery cooling down');
  if (!navigator.gpu) throw new Error('WebGPU unavailable in Engine 2 worker');
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU adapter unavailable');
  const features: GPUFeatureName[] = [];
  if (adapter.features.has('shader-f16')) features.push('shader-f16');
  device = await adapter.requestDevice({
    requiredFeatures: features,
    requiredLimits: { maxTextureArrayLayers: Math.min(2048, adapter.limits.maxTextureArrayLayers) },
  });
  canvasFormat = navigator.gpu.getPreferredCanvasFormat();
  context = canvas.getContext('webgpu');
  context?.configure({
    device,
    format: canvasFormat,
    alphaMode: 'premultiplied',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
  });

  const compMod = device.createShaderModule({ code: buildFullTileCompositorWGSL(features.includes('shader-f16')) });
  computePipeline = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: compMod, entryPoint: 'main' },
  });
  const blitMod = device.createShaderModule({ code: BLIT_WGSL });
  blitPipeline = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module: blitMod, entryPoint: 'vs' },
    fragment: { module: blitMod, entryPoint: 'fs', targets: [{ format: canvasFormat }] },
    primitive: { topology: 'triangle-list' },
  });
  void warmTransformOverlayPipeline(device, canvasFormat).catch(() => {});

  if (mem) {
    atlas = new Engine2Atlas(device, mem, gpuBudget.bytes);
    scheduler = new Engine2TileScheduler(atlas, opfs, isPreempted);
  }

  void device.lost.then(() => {
    gpuBudget.noteDeviceLost();
    screenCache.invalidateAll();
    hasPrevFrame = false;
    atlas?.destroy();
    atlas = null;
    scheduler = null;
    accumA?.destroy();
    accumB?.destroy();
    finalA?.destroy();
    finalB?.destroy();
    accumA = accumB = finalA = finalB = null;
    texW = texH = 0;
    computePipeline = null;
    blitPipeline = null;
    device = null;
  });
}

function ensureTargets(w: number, h: number): void {
  if (texW === w && texH === h && accumA && accumB && finalA && finalB) return;
  accumA?.destroy();
  accumB?.destroy();
  finalA?.destroy();
  finalB?.destroy();
  const accumUsage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING;
  const finalUsage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC;
  accumA = device!.createTexture({ size: [w, h], format: 'rgba16float', usage: accumUsage });
  accumB = device!.createTexture({ size: [w, h], format: 'rgba16float', usage: accumUsage });
  finalA = device!.createTexture({ size: [w, h], format: 'rgba8unorm', usage: finalUsage });
  finalB = device!.createTexture({ size: [w, h], format: 'rgba8unorm', usage: finalUsage });
  texW = w;
  texH = h;
  hasPrevFrame = false;
  screenCache.invalidateAll();
}

function layerBounds(l: Engine2LayerSnapshot): { x0: number; y0: number; x1: number; y1: number } {
  const c = Math.cos(l.rotation);
  const s = Math.sin(l.rotation);
  const a = l.scaleX * c;
  const b = l.scaleX * s;
  const cc = -l.scaleY * s;
  const d = l.scaleY * c;
  const w = l.width;
  const h = l.height;
  const x0 = l.x;
  const y0 = l.y;
  const x1 = a * w + l.x;
  const y1 = b * w + l.y;
  const x2 = cc * h + l.x;
  const y2 = d * h + l.y;
  const x3 = a * w + cc * h + l.x;
  const y3 = b * w + d * h + l.y;
  return {
    x0: Math.min(x0, x1, x2, x3),
    y0: Math.min(y0, y1, y2, y3),
    x1: Math.max(x0, x1, x2, x3),
    y1: Math.max(y0, y1, y2, y3),
  };
}

function renderFrame(
  view: { x: number; y: number; w: number; h: number; scale: number },
  transformBox: EngineTransformBox | null,
  chunkLayers: number,
): Engine2WorkerReply {
  if (!device || !atlas || !scheduler || !computePipeline || !blitPipeline || !context) {
    return { id: 0, ok: false, error: 'Engine 2 GPU not ready' };
  }
  const t0 = performance.now();
  const targetW = Math.max(1, Math.ceil(view.w * view.scale));
  const targetH = Math.max(1, Math.ceil(view.h * view.scale));
  ensureTargets(targetW, targetH);
  atlas.unpinAll();
  scheduler.cancelBackground();

  const viewKey = `${view.x},${view.y},${view.w},${view.h},${view.scale},${docMatte.join(',')}`;
  if (viewKey !== prevViewKey) {
    prevViewKey = viewKey;
    hasPrevFrame = false;
    screenCache.invalidateAll();
  }

  let frameIncomplete = false;
  const vis: Engine2LayerSnapshot[] = [];
  const bounds: { x0: number; y0: number; x1: number; y1: number }[] = [];
  const layerMissing = new Uint8Array(sceneLayers.length);
  const groups: { baseIdx: number; children: number[]; baseOpaque: boolean; isAdj: boolean }[] = [];

  for (let i = 0; i < sceneLayers.length; i++) {
    const l = sceneLayers[i]!;
    if (l.kind === 'group') continue;
    if (!l.visible || l.opacity <= 0) {
      if (!l.clip) while (i + 1 < sceneLayers.length && sceneLayers[i + 1]!.clip) i++;
      continue;
    }
    const isAdj = l.kind === 'adjustment' && !!l.adjustment;
    const b = isAdj
      ? { x0: view.x, y0: view.y, x1: view.x + view.w, y1: view.y + view.h }
      : layerBounds(l);
    if (!isAdj && (b.x1 < view.x || b.x0 > view.x + view.w || b.y1 < view.y || b.y0 > view.y + view.h)) {
      if (!l.clip) while (i + 1 < sceneLayers.length && sceneLayers[i + 1]!.clip) i++;
      continue;
    }
    const idx = vis.length;
    vis.push(l);
    bounds.push(b);
    const isOpaque = !isAdj && l.opaque && !l.clip && l.opacity >= 1 && l.blendIndex === 0 && !l.maskEnabled;
    if (!l.clip || groups.length === 0 || isAdj) {
      groups.push({ baseIdx: idx, children: [], baseOpaque: isOpaque, isAdj });
    } else {
      groups[groups.length - 1]!.children.push(idx);
    }
  }

  const layerU32 = new Uint32Array(Math.max(1, vis.length) * 22);
  const layerF32 = new Float32Array(layerU32.buffer);
  const adjU32 = new Uint32Array(Math.max(1, vis.length) * 8);
  const adjF32 = new Float32Array(adjU32.buffer);
  const pageTables: number[] = [];

  const packTable = (
    layerVisIdx: number,
    tiles: Uint32Array | undefined,
    visibleSet: Set<number> | null,
    lvl: 0 | 1 | 2,
  ): { offset: number; count: number } => {
    const offset = pageTables.length / 2;
    const pairCount = tiles ? tiles.length >>> 1 : 0;
    let count = 1;
    while (count < Math.max(1, pairCount) * 2) count *= 2;
    const entries = new Uint32Array(count * 2);
    if (tiles) {
      for (let k = 0; k < tiles.length; k += 2) {
        const key = tiles[k]!;
        const tileId = tiles[k + 1]!;
        if (visibleSet && !visibleSet.has(tileId)) continue;
        let status = atlas!.ensureUploaded(tileId, lvl);
        if (status === 'cold' && opfs) {
          if (opfs.restoreCold(tileId)) status = atlas!.ensureUploaded(tileId, lvl);
        }
        let slot = atlas!.slot(tileId, lvl);
        if (slot === undefined) {
          const fallback = atlas!.bestResidentSlot(tileId, lvl);
          if (fallback) {
            slot = fallback.encoded;
            frameIncomplete = true;
          } else if (status === 'cold' || status === 'oom') {
            layerMissing[layerVisIdx] = 1;
            frameIncomplete = true;
            continue;
          } else {
            continue;
          }
        }
        atlas!.pin(tileId, lvl);
        let h = (Math.imul(key + 1, 2654435761) >>> 0) & (count - 1);
        while (entries[h * 2] !== 0) h = (h + 1) & (count - 1);
        entries[h * 2] = key + 1;
        entries[h * 2 + 1] = slot + 1;
      }
    }
    for (let i = 0; i < entries.length; i++) pageTables.push(entries[i]!);
    return { offset, count };
  };

  for (let i = 0; i < vis.length; i++) {
    const l = vis[i]!;
    const visInfo = scheduler.visibleTileIds(l, view);
    const visSet = visInfo.tileIds.length > 0 ? new Set(visInfo.tileIds) : null;
    const lvl = visInfo.level;
    const body = l.kind === 'adjustment' ? packTable(i, undefined, null, lvl) : packTable(i, l.tiles, visSet, lvl);
    const mask = packTable(i, l.maskEnabled ? l.maskTiles : undefined, null, lvl);
    const at = i * 22;
    layerF32[at] = l.x;
    layerF32[at + 1] = l.y;
    layerF32[at + 2] = Math.max(Math.abs(l.scaleX), Math.abs(l.scaleY));
    layerF32[at + 3] = l.opacity;
    layerU32[at + 4] = l.width;
    layerU32[at + 5] = l.height;
    layerU32[at + 6] = l.cols;
    layerU32[at + 7] = (l.blendIndex | ((lvl & 3) << 29)) >>> 0;
    layerU32[at + 8] = body.offset;
    layerU32[at + 9] = body.count;
    layerU32[at + 10] = l.fill >>> 0;
    layerU32[at + 11] = l.maskEnabled ? 1 : 0;
    layerU32[at + 12] = l.maskEnabled ? l.maskWidth : l.width;
    layerU32[at + 13] = l.maskEnabled ? l.maskHeight : l.height;
    layerU32[at + 14] = l.maskEnabled ? l.maskCols : l.cols;
    layerU32[at + 15] = mask.offset;
    layerU32[at + 16] = mask.count;
    layerU32[at + 17] = (l.maskEnabled ? l.maskFill : 0xffffffff) >>> 0;
    if (l.rotation === 0 && l.scaleX === l.scaleY) {
      layerF32[at + 18] = 0;
      layerF32[at + 19] = 0;
      layerF32[at + 20] = 0;
      layerF32[at + 21] = 0;
    } else {
      layerF32[at + 18] = l.scaleX;
      layerF32[at + 19] = l.scaleY;
      layerF32[at + 20] = Math.cos(l.rotation);
      layerF32[at + 21] = Math.sin(l.rotation);
    }

    if (l.kind === 'adjustment' && l.adjustment) {
      const ao = i * 8;
      adjU32[ao] = l.adjustment.kind;
      adjF32[ao + 4] = l.adjustment.p0;
      adjF32[ao + 5] = l.adjustment.p1;
      adjF32[ao + 6] = l.adjustment.p2;
      adjF32[ao + 7] = l.adjustment.p3;
    }
  }

  const tilesX = Math.ceil(targetW / SCREEN_TILE);
  const tilesY = Math.ceil(targetH / SCREEN_TILE);
  const totalTiles = tilesX * tilesY;
  const buckets: number[][] = Array.from({ length: totalTiles }, () => []);
  const occluded = new Uint8Array(totalTiles);
  const invScale = 1 / view.scale;
  const tileDoc = SCREEN_TILE * invScale;

  for (let g = groups.length - 1; g >= 0; g--) {
    const grp = groups[g]!;
    const b = bounds[grp.baseIdx]!;
    const tx0 = Math.max(0, Math.floor(((b.x0 - view.x) * view.scale - 2) / SCREEN_TILE));
    const ty0 = Math.max(0, Math.floor(((b.y0 - view.y) * view.scale - 2) / SCREEN_TILE));
    const tx1 = Math.min(tilesX - 1, Math.floor(((b.x1 - view.x) * view.scale + 1) / SCREEN_TILE));
    const ty1 = Math.min(tilesY - 1, Math.floor(((b.y1 - view.y) * view.scale + 1) / SCREEN_TILE));
    if (tx0 > tx1 || ty0 > ty1) continue;
    const base = vis[grp.baseIdx]!;
    for (let ty = ty0; ty <= ty1; ty++) {
      const row = ty * tilesX;
      const dy0 = view.y + ty * tileDoc;
      const dy1 = dy0 + tileDoc;
      for (let tx = tx0; tx <= tx1; tx++) {
        const ti = row + tx;
        if (occluded[ti]) continue;
        buckets[ti]!.push(g);
        if (grp.baseOpaque && base.rotation === 0) {
          const dx0 = view.x + tx * tileDoc;
          const dx1 = dx0 + tileDoc;
          if (dx0 >= b.x0 + base.scaleX && dx1 <= b.x1 - base.scaleX && dy0 >= b.y0 + base.scaleY && dy1 <= b.y1 - base.scaleY) {
            occluded[ti] = 1;
          }
        }
      }
    }
  }

  // FullTileMeta = 4 u32s per tile: [start, count, flags, pad].
  const tileMetaU32 = new Uint32Array(totalTiles * 4);
  const flatEntries: number[] = [];
  let maxDepth = 0;

  for (let ty = 0; ty < tilesY; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      const ti = ty * tilesX + tx;
      const bucket = buckets[ti]!;
      const tileList: number[] = [];
      let tileMissing = false;

      for (let bi = bucket.length - 1; bi >= 0; bi--) {
        const grp = groups[bucket[bi]!]!;
        if (layerMissing[grp.baseIdx]) tileMissing = true;
        if (grp.isAdj) {
          tileList.push((grp.baseIdx | (OP_ADJUSTMENT << 27)) >>> 0);
        } else if (grp.children.length === 0) {
          tileList.push(grp.baseIdx);
        } else {
          const chainLen = 1 + grp.children.length;
          if (chainLen <= chunkLayers) {
            const localPos = tileList.length % chunkLayers;
            if (localPos + chainLen > chunkLayers) {
              for (let p = 0; p < chunkLayers - localPos; p++) tileList.push(ENTRY_NOOP);
            }
          }
          tileList.push((grp.baseIdx | (ENTRY_CLIP_BASE << 24)) >>> 0);
          for (let ci = 0; ci < grp.children.length; ci++) {
            if (layerMissing[grp.children[ci]!]) tileMissing = true;
            const fl = ENTRY_CLIP_CHILD | (ci === grp.children.length - 1 ? ENTRY_CLIP_END : 0);
            tileList.push((grp.children[ci]! | (fl << 24)) >>> 0);
          }
        }
      }

      const fp = screenTileFingerprint(viewKey, tileList, (idx) => vis[idx]?.revision ?? sceneRev);
      let flags = 0;
      if (hasPrevFrame && tileMissing) {
        flags = TILE_FLAG_KEEP_PREV;
        screenCache.record(tx, ty, fp, false);
      } else if (hasPrevFrame && screenCache.hasComplete(tx, ty, fp)) {
        flags = TILE_FLAG_CACHED;
      } else {
        screenCache.record(tx, ty, fp, !tileMissing && !frameIncomplete);
      }

      const start = flatEntries.length;
      if (flags === 0) {
        for (let i = 0; i < tileList.length; i++) flatEntries.push(tileList[i]!);
      }
      const count = flatEntries.length - start;
      tileMetaU32[ti * 4] = start;
      tileMetaU32[ti * 4 + 1] = count;
      tileMetaU32[ti * 4 + 2] = flags;
      tileMetaU32[ti * 4 + 3] = 0;
      if (count > maxDepth) maxDepth = count;
    }
  }

  const numChunks = Math.max(1, Math.ceil(maxDepth / chunkLayers));
  const layersBuf = device.createBuffer({ size: Math.max(16, layerU32.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(layersBuf, 0, layerU32);
  const pagesArr = new Uint32Array(Math.max(2, pageTables.length));
  if (pageTables.length) pagesArr.set(pageTables);
  const pagesBuf = device.createBuffer({ size: Math.max(16, pagesArr.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(pagesBuf, 0, pagesArr);
  const metaBuf = device.createBuffer({ size: Math.max(16, tileMetaU32.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(metaBuf, 0, tileMetaU32);
  const entriesArr = new Uint32Array(Math.max(1, flatEntries.length));
  if (flatEntries.length) entriesArr.set(flatEntries);
  const entriesBuf = device.createBuffer({ size: Math.max(16, entriesArr.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(entriesBuf, 0, entriesArr);
  const adjBuf = device.createBuffer({ size: Math.max(32, adjU32.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(adjBuf, 0, adjU32);

  const uniformStride = 256;
  const uniformBuf = device.createBuffer({ size: numChunks * uniformStride, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const uniformData = new ArrayBuffer(numChunks * uniformStride);
  for (let c = 0; c < numChunks; c++) {
    const off = c * uniformStride;
    const f = new Float32Array(uniformData, off, 16);
    const u = new Uint32Array(uniformData, off, 16);
    f[0] = view.x; f[1] = view.y; f[2] = view.scale; u[3] = 0;
    u[4] = targetW; u[5] = targetH; u[6] = tilesX; u[7] = c * chunkLayers;
    u[8] = chunkLayers; u[9] = c === 0 ? 1 : 0; u[10] = c === numChunks - 1 ? 1 : 0; u[11] = 0;
    f[12] = docMatte[0]; f[13] = docMatte[1]; f[14] = docMatte[2]; f[15] = docMatte[3];
  }
  device.queue.writeBuffer(uniformBuf, 0, uniformData);

  const outFinalTex = finalFlip === 0 ? finalA! : finalB!;
  const prevFinalTex = finalFlip === 0 ? finalB! : finalA!;
  const atlasView = atlas.texture.createView({ dimension: '2d-array' });
  const accAView = accumA!.createView();
  const accBView = accumB!.createView();
  const outFinalView = outFinalTex.createView();
  const prevFinalView = prevFinalTex.createView();

  device.pushErrorScope('out-of-memory');
  const encoder = device.createCommandEncoder();
  const arena = new Arena(device);

  for (let c = 0; c < numChunks; c++) {
    const bg = device.createBindGroup({
      layout: computePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: atlasView },
        { binding: 1, resource: { buffer: layersBuf } },
        { binding: 2, resource: { buffer: pagesBuf } },
        { binding: 3, resource: { buffer: metaBuf } },
        { binding: 4, resource: { buffer: entriesBuf } },
        { binding: 5, resource: c % 2 === 0 ? accAView : accBView },
        { binding: 6, resource: c % 2 === 0 ? accBView : accAView },
        { binding: 7, resource: outFinalView },
        { binding: 8, resource: { buffer: uniformBuf, offset: c * uniformStride, size: 64 } },
        { binding: 9, resource: { buffer: adjBuf } },
        { binding: 10, resource: prevFinalView },
      ],
    });
    const pass = encoder.beginComputePass();
    pass.setPipeline(computePipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(tilesX, tilesY, 1);
    pass.end();
  }

  if (canvas.width !== targetW) canvas.width = targetW;
  if (canvas.height !== targetH) canvas.height = targetH;
  const output = context.getCurrentTexture();
  const blitPass = encoder.beginRenderPass({
    colorAttachments: [{ view: output.createView(), loadOp: 'clear', storeOp: 'store' }],
  });
  blitPass.setPipeline(blitPipeline);
  blitPass.setBindGroup(
    0,
    device.createBindGroup({
      layout: blitPipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: outFinalView }],
    }),
  );
  blitPass.draw(3);
  blitPass.end();

  if (transformBox) {
    drawTransformOverlay(
      device,
      encoder,
      arena,
      output,
      canvasFormat,
      { rect: { x: view.x, y: view.y, w: view.w, h: view.h }, scale: view.scale },
      transformBox,
    );
  }

  arena.upload();
  device.queue.submit([encoder.finish()]);

  const activeAtlas = atlas;
  void device.popErrorScope().then((oomErr) => {
    if (oomErr) {
      const nextBudget = gpuBudget.noteAllocationFailed();
      activeAtlas.setBudgetBytes(nextBudget);
      screenCache.invalidateAll();
    } else if (gpuBudget.noteFrameSucceeded(activeAtlas.bytes)) {
      activeAtlas.setBudgetBytes(gpuBudget.bytes);
    }
  });

  layersBuf.destroy();
  pagesBuf.destroy();
  metaBuf.destroy();
  entriesBuf.destroy();
  adjBuf.destroy();
  uniformBuf.destroy();

  finalFlip ^= 1;
  hasPrevFrame = true;

  const cpuMs = performance.now() - t0;
  if (directMode) {
    return { id: 0, ok: true, direct: true, width: targetW, height: targetH, incomplete: frameIncomplete, passes: numChunks + 1, cpuMs };
  }
  const bitmap = canvas.transferToImageBitmap();
  return { id: 0, ok: true, bitmap, width: targetW, height: targetH, incomplete: frameIncomplete, passes: numChunks + 1, cpuMs };
}

addEventListener('message', async (ev: MessageEvent<Engine2WorkerRequest>) => {
  const req = ev.data;
  try {
    if (req.inputEpochBuf) {
      inputEpoch = new Int32Array(req.inputEpochBuf);
      lastEpochSeen = Atomics.load(inputEpoch, 0);
    }
    if (req.op === 'init') {
      if (!req.module || !req.memory) throw new Error('Engine 2 worker init requires module and shared memory');
      const res = await Engine2SharedMem.instantiate(req.module, req.memory, req.budgetBytes ?? 0);
      mem = res.api;
      opfs = new Engine2OpfsTier(mem, isPreempted);
      await opfs.open();
      if (req.directCanvas) {
        canvas = req.directCanvas;
        directMode = true;
      }
      await initGpu();
      postMessage({ id: req.id, ok: true } satisfies Engine2WorkerReply);
      return;
    }
    if (req.op === 'scene') {
      if (req.matte) docMatte = req.matte;
      sceneLayers = req.layers ?? [];
      sceneRev++;
      postMessage({ id: req.id, ok: true } satisfies Engine2WorkerReply);
      return;
    }
    if (req.op === 'transformDelta') {
      const d = req.deltas;
      if (d) {
        for (let i = 0; i + 5 < d.length; i += 6) {
          const idx = d[i]! | 0;
          const l = sceneLayers[idx];
          if (!l) continue;
          l.x = d[i + 1]!;
          l.y = d[i + 2]!;
          l.scaleX = d[i + 3]!;
          l.scaleY = d[i + 4]!;
          l.rotation = d[i + 5]!;
          l.revision = (l.revision ?? 0) + 1;
        }
        sceneRev++;
      }
      postMessage({ id: req.id, ok: true } satisfies Engine2WorkerReply);
      return;
    }
    if (req.op === 'render') {
      if (!device) await initGpu();
      if (inputEpoch) lastEpochSeen = Atomics.load(inputEpoch, 0);
      const reply = renderFrame(req.view!, req.transformBox ?? null, req.chunkLayers ?? DEFAULT_CHUNK_LAYERS);
      reply.id = req.id;
      postMessage(reply, reply.bitmap ? [reply.bitmap] : []);
      // If idle after frame, pump a small background OPFS/warm slice (immediately preempted on input).
      if (mem && opfs && !isPreempted()) {
        const s = mem.stats();
        if (s.hotBytes + s.warmBytes + s.miniBytes > s.budgetBytes * 0.9) {
          opfs.pumpBackground(Math.floor(s.budgetBytes * 0.85), 3);
        }
      }
      return;
    }
    if (req.op === 'dispose') {
      opfs?.close();
      atlas?.destroy();
      accumA?.destroy();
      accumB?.destroy();
      finalA?.destroy();
      finalB?.destroy();
      device?.destroy();
      device = null;
      postMessage({ id: req.id, ok: true } satisfies Engine2WorkerReply);
    }
  } catch (err) {
    postMessage({ id: req.id, ok: false, error: String(err) } satisfies Engine2WorkerReply);
  }
});
