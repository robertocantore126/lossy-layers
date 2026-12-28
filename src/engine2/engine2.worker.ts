import { Engine2SharedMem } from './sharedMem';
import { Engine2Atlas } from './atlas';
import { Engine2OpfsTier } from './opfsTier';
import { Engine2GpuBudget } from './gpuBudget';
import { Engine2TileScheduler } from './tileScheduler';
import { Engine2ScreenTileCache, screenTileFingerprint } from './readiness';
import { type InlineAdjustmentParams } from './groupAdjustShader';
import { buildHierarchicalTileLists } from './tileListBuilder';
import { Engine2EffectPipeline } from './effects';
import { Engine2BrushController, type BrushDabPoint } from './brush';
import { Engine2Bc7Atlas } from './bc7Atlas';
import {
  buildGpuDrivenCompositeWGSL,
  GPU_BIN_MAX_PER_TILE,
  GPU_CULL_BIN_WGSL,
  GPU_SORT_COMPACT_WGSL,
} from './gpuBinner';
import {
  BLIT_WGSL,
  buildFullTileCompositorWGSL,
  DEFAULT_CHUNK_LAYERS,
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
  op: 'init' | 'scene' | 'transformDelta' | 'brushBegin' | 'brushDabs' | 'brushCommit' | 'render' | 'dispose';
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
  /** Brush stroke parameters for `brushBegin` / `brushDabs` / `brushCommit`. */
  brushLayerId?: number;
  brushColorWord?: number;
  brushOpacity?: number;
  brushErase?: boolean;
  brushDabs?: BrushDabPoint[];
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
  path?: 'gpu-driven' | 'full-tile';
  bc7Supported?: boolean;
  error?: string;
}

let mem: Engine2SharedMem | null = null;
let opfs: Engine2OpfsTier | null = null;
let device: GPUDevice | null = null;
let atlas: Engine2Atlas | null = null;
let scheduler: Engine2TileScheduler | null = null;
let effectPipeline: Engine2EffectPipeline | null = null;
let brushController: Engine2BrushController | null = null;
let bc7Atlas: Engine2Bc7Atlas | null = null;
const gpuBudget = new Engine2GpuBudget();
const screenCache = new Engine2ScreenTileCache();
let inputEpoch: Int32Array | null = null;
let lastEpochSeen = 0;

let canvas: OffscreenCanvas = new OffscreenCanvas(1, 1);
let context: GPUCanvasContext | null = null;
let directMode = false;
let canvasFormat: GPUTextureFormat = 'bgra8unorm';
let computePipeline: GPUComputePipeline | null = null;
let gpuBinPipe: GPUComputePipeline | null = null;
let gpuCompactPipe: GPUComputePipeline | null = null;
let gpuCompPipe: GPUComputePipeline | null = null;
let gdTileCountsBuf: GPUBuffer | null = null;
let gdTileListsBuf: GPUBuffer | null = null;
let gdTileSpansBuf: GPUBuffer | null = null;
let gdActiveTilesBuf: GPUBuffer | null = null;
let gdIndirectBuf: GPUBuffer | null = null;
let gdBinUniformBuf: GPUBuffer | null = null;
let gdCompactUniformBuf: GPUBuffer | null = null;
let gdCompUniformBuf: GPUBuffer | null = null;
let gdAllocTiles = 0;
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
  if (adapter.features.has('texture-compression-bc')) features.push('texture-compression-bc');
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

  const hasF16 = features.includes('shader-f16');
  const [compP, binP, compactP, gdCompP, blitP] = await Promise.all([
    device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code: buildFullTileCompositorWGSL(hasF16) }), entryPoint: 'main' },
    }),
    device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code: GPU_CULL_BIN_WGSL }), entryPoint: 'main' },
    }),
    device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code: GPU_SORT_COMPACT_WGSL }), entryPoint: 'main' },
    }),
    device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code: buildGpuDrivenCompositeWGSL(hasF16) }), entryPoint: 'main' },
    }),
    device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: device.createShaderModule({ code: BLIT_WGSL }), entryPoint: 'vs' },
      fragment: { module: device.createShaderModule({ code: BLIT_WGSL }), entryPoint: 'fs', targets: [{ format: canvasFormat }] },
      primitive: { topology: 'triangle-list' },
    }),
  ]);
  computePipeline = compP;
  gpuBinPipe = binP;
  gpuCompactPipe = compactP;
  gpuCompPipe = gdCompP;
  blitPipeline = blitP;
  gdBinUniformBuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  gdCompactUniformBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  gdCompUniformBuf = device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  gdIndirectBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
  void warmTransformOverlayPipeline(device, canvasFormat).catch(() => {});

  if (mem) {
    atlas = new Engine2Atlas(device, mem, gpuBudget.bytes);
    scheduler = new Engine2TileScheduler(atlas, opfs, isPreempted);
    effectPipeline = new Engine2EffectPipeline(device);
  }
  if (features.includes('texture-compression-bc')) {
    bc7Atlas = new Engine2Bc7Atlas(device, 512);
  }

  void device.lost.then(() => {
    gpuBudget.noteDeviceLost();
    screenCache.invalidateAll();
    hasPrevFrame = false;
    effectPipeline?.dispose();
    effectPipeline = null;
    bc7Atlas?.destroy();
    bc7Atlas = null;
    gdTileCountsBuf?.destroy(); gdTileListsBuf?.destroy(); gdTileSpansBuf?.destroy(); gdActiveTilesBuf?.destroy();
    gdIndirectBuf?.destroy(); gdBinUniformBuf?.destroy(); gdCompactUniformBuf?.destroy(); gdCompUniformBuf?.destroy();
    gdTileCountsBuf = gdTileListsBuf = gdTileSpansBuf = gdActiveTilesBuf = gdIndirectBuf = gdBinUniformBuf = gdCompactUniformBuf = gdCompUniformBuf = null;
    gdAllocTiles = 0;
    gpuBinPipe = gpuCompactPipe = gpuCompPipe = null;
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
  const layerMissingIds = new Set<number>();

  // 1. Compile hierarchical tree (nested groups, masks, clipping, inline adjustments, root occlusion).
  const initialTree = buildHierarchicalTileLists(sceneLayers, view, targetW, targetH, chunkLayers);
  const vis = initialTree.vis;

  const layerU32 = new Uint32Array(Math.max(1, vis.length) * 22);
  const layerF32 = new Float32Array(layerU32.buffer);
  const adjU32 = new Uint32Array(Math.max(1, vis.length) * 8);
  const adjF32 = new Float32Array(adjU32.buffer);
  const pageTables: number[] = [];

  const packTable = (
    layerId: number,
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
        let pinLvl: 0 | 1 | 2 = lvl;
        if (slot === undefined) {
          const fallback = atlas!.bestResidentSlot(tileId, lvl);
          if (fallback) {
            slot = fallback.encoded;
            pinLvl = fallback.level;
            frameIncomplete = true;
          } else if (status === 'cold' || status === 'oom') {
            layerMissingIds.add(layerId);
            frameIncomplete = true;
            continue;
          } else {
            continue;
          }
        }
        atlas!.pin(tileId, pinLvl);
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
    const visSet = new Set(visInfo.tileIds);
    const lvl = visInfo.level;
    const isMetaOnly = l.kind === 'group' || l.kind === 'adjustment';
    const body = isMetaOnly ? packTable(l.id, undefined, null, lvl) : packTable(l.id, l.tiles, visSet, lvl);
    const mask = packTable(l.id, l.maskEnabled ? l.maskTiles : undefined, null, lvl);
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

  const tree = layerMissingIds.size > 0
    ? buildHierarchicalTileLists(sceneLayers, view, targetW, targetH, chunkLayers, layerMissingIds)
    : initialTree;
  const { tilesX, tilesY, tileLists, tileHasMissing } = tree;
  const totalTiles = tilesX * tilesY;

  // FullTileMeta = 4 u32s per tile: [start, count, flags, pad].
  const tileMetaU32 = new Uint32Array(totalTiles * 4);
  const flatEntries: number[] = [];
  let maxDepth = 0;

  for (let ty = 0; ty < tilesY; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      const ti = ty * tilesX + tx;
      const tileList = tileLists[ti]!;
      const tileMissing = tileHasMissing[ti] !== 0;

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

  // Keep nested group BEGIN..END spans intact inside a single dispatch when groups are present.
  const effectiveChunk = tree.hasGroups ? Math.max(chunkLayers, maxDepth, 1) : chunkLayers;
  const numChunks = Math.max(1, Math.ceil(maxDepth / effectiveChunk));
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
    u[4] = targetW; u[5] = targetH; u[6] = tilesX; u[7] = c * effectiveChunk;
    u[8] = effectiveChunk; u[9] = c === 0 ? 1 : 0; u[10] = c === numChunks - 1 ? 1 : 0; u[11] = 0;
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

  const canGpuDriven =
    !!gpuBinPipe &&
    !!gpuCompactPipe &&
    !!gpuCompPipe &&
    vis.length >= 32 &&
    !tree.hasGroups &&
    !frameIncomplete &&
    vis.every((l) => l.kind !== 'group' && l.kind !== 'adjustment' && !l.clip);

  device.pushErrorScope('out-of-memory');
  const encoder = device.createCommandEncoder();
  const arena = transformBox ? new Arena(device) : null;
  let computePasses = 0;
  let flagsBuf: GPUBuffer | null = null;

  if (canGpuDriven) {
    if (totalTiles > gdAllocTiles) {
      gdTileCountsBuf?.destroy();
      gdTileListsBuf?.destroy();
      gdTileSpansBuf?.destroy();
      gdActiveTilesBuf?.destroy();
      gdAllocTiles = totalTiles;
      gdTileCountsBuf = device.createBuffer({ size: Math.max(16, totalTiles * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      gdTileListsBuf = device.createBuffer({ size: Math.max(16, totalTiles * GPU_BIN_MAX_PER_TILE * 4), usage: GPUBufferUsage.STORAGE });
      gdTileSpansBuf = device.createBuffer({ size: Math.max(16, totalTiles * 8), usage: GPUBufferUsage.STORAGE });
      gdActiveTilesBuf = device.createBuffer({ size: Math.max(16, totalTiles * 4), usage: GPUBufferUsage.STORAGE });
    }
    const flagsU32 = new Uint32Array(Math.max(1, vis.length));
    for (let i = 0; i < vis.length; i++) {
      const l = vis[i]!;
      let fl = 1;
      const fullOpaque = l.opacity >= 1 && l.blendIndex === 0 && !l.maskEnabled && l.rotation === 0 && l.opaque;
      if (fullOpaque) fl |= 2;
      if (fullOpaque && l.x <= view.x && l.y <= view.y && l.x + l.width * l.scaleX >= view.x + view.w && l.y + l.height * l.scaleY >= view.y + view.h) {
        fl |= 8;
      }
      flagsU32[i] = fl;
    }
    flagsBuf = device.createBuffer({ size: Math.max(16, flagsU32.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(flagsBuf, 0, flagsU32);

    const binU = new ArrayBuffer(64);
    const bf = new Float32Array(binU), bu = new Uint32Array(binU);
    bf[0] = view.x; bf[1] = view.y; bf[2] = view.scale; bu[3] = vis.length;
    bu[4] = tilesX; bu[5] = tilesY; bu[6] = GPU_BIN_MAX_PER_TILE; bu[7] = 0;
    bf[8] = 1; bf[9] = 0; bf[10] = 0; bf[11] = 1; bf[12] = 0; bf[13] = 0;
    device.queue.writeBuffer(gdBinUniformBuf!, 0, binU);
    device.queue.writeBuffer(gdCompactUniformBuf!, 0, new Uint32Array([tilesX, tilesY, GPU_BIN_MAX_PER_TILE, 0]));
    const compU = new ArrayBuffer(80);
    const cf = new Float32Array(compU), cu = new Uint32Array(compU);
    cf[0] = view.x; cf[1] = view.y; cf[2] = view.scale; cu[3] = tilesX;
    cu[4] = targetW; cu[5] = targetH; cu[6] = 0; cu[7] = 0;
    cf[8] = docMatte[0]; cf[9] = docMatte[1]; cf[10] = docMatte[2]; cf[11] = docMatte[3];
    cf[12] = 1; cf[13] = 0; cf[14] = 0; cf[15] = 1; cf[16] = 0; cf[17] = 0;
    device.queue.writeBuffer(gdCompUniformBuf!, 0, compU);
    device.queue.writeBuffer(gdIndirectBuf!, 0, new Uint32Array([0, 1, 1, 0]));
    encoder.clearBuffer(gdTileCountsBuf!, 0, totalTiles * 4);

    const p1 = encoder.beginComputePass();
    p1.setPipeline(gpuBinPipe!);
    p1.setBindGroup(0, device.createBindGroup({
      layout: gpuBinPipe!.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: layersBuf } },
        { binding: 1, resource: { buffer: flagsBuf } },
        { binding: 2, resource: { buffer: gdTileCountsBuf! } },
        { binding: 3, resource: { buffer: gdTileListsBuf! } },
        { binding: 4, resource: { buffer: gdBinUniformBuf! } },
      ],
    }));
    p1.dispatchWorkgroups(Math.max(1, Math.ceil(vis.length / 64)), 1, 1);
    p1.end();

    const p2 = encoder.beginComputePass();
    p2.setPipeline(gpuCompactPipe!);
    p2.setBindGroup(0, device.createBindGroup({
      layout: gpuCompactPipe!.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: gdTileCountsBuf! } },
        { binding: 1, resource: { buffer: gdTileListsBuf! } },
        { binding: 2, resource: { buffer: flagsBuf } },
        { binding: 3, resource: { buffer: gdTileSpansBuf! } },
        { binding: 4, resource: { buffer: gdActiveTilesBuf! } },
        { binding: 5, resource: { buffer: gdIndirectBuf! } },
        { binding: 6, resource: { buffer: gdCompactUniformBuf! } },
      ],
    }));
    p2.dispatchWorkgroups(Math.max(1, Math.ceil(totalTiles / 64)), 1, 1);
    p2.end();

    const p3 = encoder.beginComputePass();
    p3.setPipeline(gpuCompPipe!);
    p3.setBindGroup(0, device.createBindGroup({
      layout: gpuCompPipe!.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: atlasView },
        { binding: 1, resource: { buffer: layersBuf } },
        { binding: 2, resource: { buffer: flagsBuf } },
        { binding: 3, resource: { buffer: pagesBuf } },
        { binding: 4, resource: { buffer: gdTileSpansBuf! } },
        { binding: 5, resource: { buffer: gdTileListsBuf! } },
        { binding: 6, resource: { buffer: gdActiveTilesBuf! } },
        { binding: 7, resource: outFinalView },
        { binding: 8, resource: { buffer: gdCompUniformBuf! } },
      ],
    }));
    p3.dispatchWorkgroupsIndirect(gdIndirectBuf!, 0);
    p3.end();
    computePasses = 3;
  } else {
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
    computePasses = numChunks;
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

  if (transformBox && arena) {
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

  arena?.upload();
  device.queue.submit([encoder.finish()]);
  effectPipeline?.flushRetired();
  if (arena) {
    void device.queue.onSubmittedWorkDone().then(() => arena.destroy());
  }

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

  flagsBuf?.destroy();
  layersBuf.destroy();
  pagesBuf.destroy();
  metaBuf.destroy();
  entriesBuf.destroy();
  adjBuf.destroy();
  uniformBuf.destroy();

  finalFlip ^= 1;
  hasPrevFrame = true;

  const cpuMs = performance.now() - t0;
  const path = canGpuDriven ? 'gpu-driven' : 'full-tile';
  const bc7Supported = !!bc7Atlas?.supported;
  if (directMode) {
    return { id: 0, ok: true, direct: true, width: targetW, height: targetH, incomplete: frameIncomplete, passes: computePasses + 1, cpuMs, path, bc7Supported };
  }
  const bitmap = canvas.transferToImageBitmap();
  return { id: 0, ok: true, bitmap, width: targetW, height: targetH, incomplete: frameIncomplete, passes: computePasses + 1, cpuMs, path, bc7Supported };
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
      brushController = new Engine2BrushController(mem);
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
    if (req.op === 'brushBegin') {
      brushController?.beginStroke(
        req.brushLayerId ?? 0,
        req.brushColorWord ?? 0xff000000,
        req.brushOpacity ?? 1,
        !!req.brushErase,
      );
      postMessage({ id: req.id, ok: true } satisfies Engine2WorkerReply);
      return;
    }
    if (req.op === 'brushDabs') {
      if (brushController && req.brushDabs?.length) {
        brushController.addDabs(req.brushDabs, 1);
      }
      postMessage({ id: req.id, ok: true } satisfies Engine2WorkerReply);
      return;
    }
    if (req.op === 'brushCommit') {
      const targetLayer = sceneLayers.find((l) => l.id === req.brushLayerId);
      if (brushController && targetLayer) {
        const readExisting = () => {
          const m = new Map<number, number>();
          for (let i = 0; i < targetLayer.tiles.length; i += 2) {
            m.set(targetLayer.tiles[i]!, targetLayer.tiles[i + 1]!);
          }
          return m;
        };
        const existing = readExisting();
        await brushController.endStroke(targetLayer.width, targetLayer.height, existing, (committed) => {
          // Re-read current layer tiles so rapid consecutive strokes never clobber an earlier commit.
          const live = readExisting();
          for (const [k, id] of committed.replacedTiles) {
            const prevId = live.get(k);
            if (prevId !== undefined && prevId !== id) mem?.release(prevId);
            live.set(k, id);
          }
          const nextPairs = new Uint32Array(live.size * 2);
          let o = 0;
          for (const [k, id] of live) {
            nextPairs[o++] = k;
            nextPairs[o++] = id;
          }
          targetLayer.tiles = nextPairs;
          targetLayer.revision = (targetLayer.revision ?? 0) + 1;
          sceneRev++;
        });
      }
      postMessage({ id: req.id, ok: true } satisfies Engine2WorkerReply);
      return;
    }
    if (req.op === 'dispose') {
      opfs?.close();
      effectPipeline?.dispose();
      effectPipeline = null;
      bc7Atlas?.destroy();
      bc7Atlas = null;
      gdTileCountsBuf?.destroy(); gdTileListsBuf?.destroy(); gdTileSpansBuf?.destroy(); gdActiveTilesBuf?.destroy();
      gdIndirectBuf?.destroy(); gdBinUniformBuf?.destroy(); gdCompactUniformBuf?.destroy(); gdCompUniformBuf?.destroy();
      gdTileCountsBuf = gdTileListsBuf = gdTileSpansBuf = gdActiveTilesBuf = gdIndirectBuf = gdBinUniformBuf = gdCompactUniformBuf = gdCompUniformBuf = null;
      gdAllocTiles = 0;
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
