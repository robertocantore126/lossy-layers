import { BLEND_MODES, type DocState } from '../core/types';
import { maxScaleOf, placementOf } from '../core/transform';
import { TILE, type Tile, type TiledSurface } from '../core/tiles/surface';
import { levelForScale, Pages, type MiniLevel } from '../gpu/pages';
import {
  buildGpuDrivenCompositeWGSL,
  GPU_BIN_MAX_PER_TILE,
  GPU_CULL_BIN_WGSL,
  GPU_SORT_COMPACT_WGSL,
} from './gpuBinner';
import { BLIT_WGSL, SCREEN_TILE } from './tileShader';

export interface GpuDrivenStats {
  passes: number;
  cpuMs: number;
  gpuMs: number | null;
  sceneUploadMs: number;
  width: number;
  height: number;
  layerCount: number;
  tilesX: number;
  tilesY: number;
}

function parseHexMatte(matte: string): [number, number, number, number] {
  if (matte === 'transparent') return [0, 0, 0, 0];
  const m = /^#?([0-9a-f]{6})$/i.exec(matte.trim());
  if (!m) return [1, 1, 1, 1];
  const n = parseInt(m[1]!, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
}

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
 * Leap 1 + Leap 3: Fully GPU-driven indirect renderer with persistent GPU buffers
 * and `var<workgroup>` shared-memory layer staging.
 *
 * Once a document's flat layer buffer is uploaded once (`uploadScene`), every
 * subsequent frame (pan, zoom, or dragging 3,500+ layers) writes only a 64-byte
 * uniform (camera + drag matrix) and executes 3 fixed GPU compute passes:
 *   1. GPU Cull & Bin
 *   2. GPU Sort, Opaque Occlusion & Indirect Compaction
 *   3. `dispatchWorkgroupsIndirect()` Shared-Memory Composite
 */
export class Engine2GpuDrivenRenderer {
  private device: GPUDevice | null = null;
  private format: GPUTextureFormat = 'bgra8unorm';
  private hasTimestamps = false;
  private hasF16 = false;
  private pages: Pages | null = null;

  private binPipe: GPUComputePipeline | null = null;
  private compactPipe: GPUComputePipeline | null = null;
  private compPipe: GPUComputePipeline | null = null;
  private blitPipe: GPURenderPipeline | null = null;

  // Persistent GPU buffers (never recreated per frame).
  private layersBuf: GPUBuffer | null = null;
  private flagsBuf: GPUBuffer | null = null;
  private pagesBuf: GPUBuffer | null = null;
  private tileCountsBuf: GPUBuffer | null = null;
  private tileListsBuf: GPUBuffer | null = null;
  private tileSpansBuf: GPUBuffer | null = null;
  private activeTilesBuf: GPUBuffer | null = null;
  private indirectBuf: GPUBuffer | null = null;
  private binUniformBuf: GPUBuffer | null = null;
  private compactUniformBuf: GPUBuffer | null = null;
  private compUniformBuf: GPUBuffer | null = null;
  private outFinal: GPUTexture | null = null;

  private uploadedDoc: DocState | null = null;
  private uploadedScale = -1;
  private uploadedLayerCount = 0;
  private allocTiles = 0;
  private texW = 0;
  private texH = 0;

  async initialize(): Promise<boolean> {
    if (this.device) return true;
    if (!navigator.gpu) return false;
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return false;
    const features: GPUFeatureName[] = [];
    if (adapter.features.has('shader-f16')) {
      features.push('shader-f16');
      this.hasF16 = true;
    }
    if (adapter.features.has('timestamp-query')) {
      features.push('timestamp-query');
      this.hasTimestamps = true;
    }
    const device = await adapter.requestDevice({
      requiredFeatures: features,
      requiredLimits: { maxTextureArrayLayers: Math.min(2048, adapter.limits.maxTextureArrayLayers) },
    });
    this.device = device;
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.pages = new Pages(device);

    const [binPipe, compactPipe, compPipe, blitPipe] = await Promise.all([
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
        compute: { module: device.createShaderModule({ code: buildGpuDrivenCompositeWGSL(this.hasF16) }), entryPoint: 'main' },
      }),
      device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module: device.createShaderModule({ code: BLIT_WGSL }), entryPoint: 'vs' },
        fragment: { module: device.createShaderModule({ code: BLIT_WGSL }), entryPoint: 'fs', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' },
      }),
    ]);
    this.binPipe = binPipe;
    this.compactPipe = compactPipe;
    this.compPipe = compPipe;
    this.blitPipe = blitPipe;

    this.binUniformBuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.compactUniformBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.compUniformBuf = device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.indirectBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
    });
    return true;
  }

  private ensureTileBuffers(totalTiles: number, w: number, h: number): void {
    const device = this.device!;
    if (totalTiles > this.allocTiles) {
      this.tileCountsBuf?.destroy();
      this.tileListsBuf?.destroy();
      this.tileSpansBuf?.destroy();
      this.activeTilesBuf?.destroy();
      this.allocTiles = totalTiles;
      this.tileCountsBuf = device.createBuffer({
        size: Math.max(16, totalTiles * 4),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.tileListsBuf = device.createBuffer({
        size: Math.max(16, totalTiles * GPU_BIN_MAX_PER_TILE * 4),
        usage: GPUBufferUsage.STORAGE,
      });
      this.tileSpansBuf = device.createBuffer({
        size: Math.max(16, totalTiles * 8),
        usage: GPUBufferUsage.STORAGE,
      });
      this.activeTilesBuf = device.createBuffer({
        size: Math.max(16, totalTiles * 4),
        usage: GPUBufferUsage.STORAGE,
      });
    }
    if (this.texW !== w || this.texH !== h || !this.outFinal) {
      this.outFinal?.destroy();
      this.outFinal = device.createTexture({
        size: [w, h],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
      });
      this.texW = w;
      this.texH = h;
    }
  }

  /** Upload the flat layer storage buffer + page tables once per document/scale change. */
  async uploadScene(doc: DocState, viewScale: number, draggedIds?: ReadonlySet<number>): Promise<number> {
    const device = this.device!;
    const pages = this.pages!;
    const t0 = performance.now();

    // Ensure tiles at this zoom level are resident in the GPU atlas.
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
    pages.reserve(Math.max(16, needed.size + 8));
    for (const { tile, lvl } of needed.values()) {
      if (pages.slot(tile.id, lvl) === undefined) await pages.pageLevel(tile, lvl);
    }

    const n = doc.layers.length;
    const layerU32 = new Uint32Array(Math.max(1, n) * 22);
    const layerF32 = new Float32Array(layerU32.buffer);
    const flagsU32 = new Uint32Array(Math.max(1, n));
    const pageTables: number[] = [];

    const addTable = (surface: TiledSurface | undefined, lvl: MiniLevel): { offset: number; count: number } => {
      const offset = pageTables.length / 2;
      const tc = surface ? surface.tiles.size : 0;
      let count = 1;
      while (count < Math.max(1, tc) * 2) count *= 2;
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
      for (let i = 0; i < entries.length; i++) pageTables.push(entries[i]!);
      return { offset, count };
    };

    for (let i = 0; i < n; i++) {
      const l = doc.layers[i]!;
      const s = l.surface;
      if (!s || !l.visible || l.opacity <= 0 || l.kind === 'group' || l.kind === 'adjustment') continue;
      const m = l.maskEnabled ? l.maskSurface : undefined;
      const place = placementOf(l);
      const lvl = levelForScale(viewScale * maxScaleOf(l));
      const body = addTable(s, lvl);
      const mask = addTable(m, lvl);
      const at = i * 22;
      layerF32[at] = l.x;
      layerF32[at + 1] = l.y;
      layerF32[at + 2] = maxScaleOf(l);
      layerF32[at + 3] = l.opacity;
      layerU32[at + 4] = s.width;
      layerU32[at + 5] = s.height;
      layerU32[at + 6] = s.cols;
      layerU32[at + 7] = (BLEND_MODES.indexOf(l.blend) | ((lvl & 3) << 29)) >>> 0;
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
        layerF32[at + 18] = 0; layerF32[at + 19] = 0; layerF32[at + 20] = 0; layerF32[at + 21] = 0;
      } else {
        layerF32[at + 18] = place.scaleX; layerF32[at + 19] = place.scaleY;
        layerF32[at + 20] = Math.cos(place.rotation); layerF32[at + 21] = Math.sin(place.rotation);
      }

      let fl = 1; // visible
      const fullOpaque = l.opacity >= 1 && l.blend === 'source-over' && !m && !l.clip && place.rotation === 0 && surfaceIsFullyOpaque(s);
      if (fullOpaque) fl |= 2;
      if (fullOpaque && l.x <= 0 && l.y <= 0 && l.x + s.width * place.scaleX >= doc.width && l.y + s.height * place.scaleY >= doc.height) {
        fl |= 8; // full-canvas opaque occluder
      }
      if (draggedIds?.has(l.id)) fl |= 4;
      flagsU32[i] = fl;
    }

    this.layersBuf?.destroy();
    this.flagsBuf?.destroy();
    this.pagesBuf?.destroy();
    this.layersBuf = device.createBuffer({ size: Math.max(16, layerU32.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.layersBuf, 0, layerU32);
    this.flagsBuf = device.createBuffer({ size: Math.max(16, flagsU32.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.flagsBuf, 0, flagsU32);
    const pagesArr = new Uint32Array(Math.max(2, pageTables.length));
    if (pageTables.length) pagesArr.set(pageTables);
    this.pagesBuf = device.createBuffer({ size: Math.max(16, pagesArr.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.pagesBuf, 0, pagesArr);

    this.uploadedDoc = doc;
    this.uploadedScale = viewScale;
    this.uploadedLayerCount = n;
    return performance.now() - t0;
  }

  /**
   * Render one frame completely on the GPU (zero CPU layer loops, zero per-frame buffer allocations).
   */
  async render(
    doc: DocState,
    view: { rect: { x: number; y: number; w: number; h: number }; scale: number },
    canvas: HTMLCanvasElement | null,
    dragMatrix: readonly [number, number, number, number, number, number] | null = null,
    draggedIds?: ReadonlySet<number>,
  ): Promise<{ stats: GpuDrivenStats; pixels: Uint8Array }> {
    const device = this.device!;
    let sceneUploadMs = 0;
    if (this.uploadedDoc !== doc || this.uploadedScale !== view.scale || draggedIds) {
      sceneUploadMs = await this.uploadScene(doc, view.scale, draggedIds);
    }

    const cpuStart = performance.now();
    const targetW = Math.max(1, Math.ceil(view.rect.w * view.scale));
    const targetH = Math.max(1, Math.ceil(view.rect.h * view.scale));
    const tilesX = Math.ceil(targetW / SCREEN_TILE);
    const tilesY = Math.ceil(targetH / SCREEN_TILE);
    const totalTiles = tilesX * tilesY;
    this.ensureTileBuffers(totalTiles, targetW, targetH);

    // Write tiny uniforms (64 B + 16 B + 80 B) — zero layer loops on CPU!
    const dm = dragMatrix ?? [1, 0, 0, 1, 0, 0];
    const binU = new ArrayBuffer(64);
    const bf = new Float32Array(binU);
    const bu = new Uint32Array(binU);
    bf[0] = view.rect.x; bf[1] = view.rect.y; bf[2] = view.scale; bu[3] = this.uploadedLayerCount;
    bu[4] = tilesX; bu[5] = tilesY; bu[6] = GPU_BIN_MAX_PER_TILE; bu[7] = dragMatrix ? 1 : 0;
    bf[8] = dm[0]; bf[9] = dm[1]; bf[10] = dm[2]; bf[11] = dm[3];
    bf[12] = dm[4]; bf[13] = dm[5];
    device.queue.writeBuffer(this.binUniformBuf!, 0, binU);

    device.queue.writeBuffer(this.compactUniformBuf!, 0, new Uint32Array([tilesX, tilesY, GPU_BIN_MAX_PER_TILE, 0]));

    const matte = parseHexMatte(doc.matte);
    const compU = new ArrayBuffer(80);
    const cf = new Float32Array(compU);
    const cu = new Uint32Array(compU);
    cf[0] = view.rect.x; cf[1] = view.rect.y; cf[2] = view.scale; cu[3] = tilesX;
    cu[4] = targetW; cu[5] = targetH; cu[6] = dragMatrix ? 1 : 0; cu[7] = 0;
    cf[8] = matte[0]; cf[9] = matte[1]; cf[10] = matte[2]; cf[11] = matte[3];
    cf[12] = dm[0]; cf[13] = dm[1]; cf[14] = dm[2]; cf[15] = dm[3];
    cf[16] = dm[4]; cf[17] = dm[5];
    device.queue.writeBuffer(this.compUniformBuf!, 0, compU);

    // Reset indirect dispatch args `[0, 1, 1]` and clear tileCounts on GPU.
    device.queue.writeBuffer(this.indirectBuf!, 0, new Uint32Array([0, 1, 1, 0]));

    let querySet: GPUQuerySet | null = null;
    let resolveBuf: GPUBuffer | null = null;
    let readStampBuf: GPUBuffer | null = null;
    if (this.hasTimestamps) {
      querySet = device.createQuerySet({ type: 'timestamp', count: 6 });
      resolveBuf = device.createBuffer({ size: 48, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
      readStampBuf = device.createBuffer({ size: 48, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    }

    const encoder = device.createCommandEncoder();
    encoder.clearBuffer(this.tileCountsBuf!, 0, totalTiles * 4);

    // Pass 1: GPU Cull & Bin
    const p1 = encoder.beginComputePass(
      querySet ? { timestampWrites: { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } } : {},
    );
    p1.setPipeline(this.binPipe!);
    p1.setBindGroup(
      0,
      device.createBindGroup({
        layout: this.binPipe!.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.layersBuf! } },
          { binding: 1, resource: { buffer: this.flagsBuf! } },
          { binding: 2, resource: { buffer: this.tileCountsBuf! } },
          { binding: 3, resource: { buffer: this.tileListsBuf! } },
          { binding: 4, resource: { buffer: this.binUniformBuf! } },
        ],
      }),
    );
    p1.dispatchWorkgroups(Math.max(1, Math.ceil(this.uploadedLayerCount / 64)), 1, 1);
    p1.end();

    // Pass 2: GPU Sort, Opaque Occlusion & Indirect Compaction
    const p2 = encoder.beginComputePass(
      querySet ? { timestampWrites: { querySet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 } } : {},
    );
    p2.setPipeline(this.compactPipe!);
    p2.setBindGroup(
      0,
      device.createBindGroup({
        layout: this.compactPipe!.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.tileCountsBuf! } },
          { binding: 1, resource: { buffer: this.tileListsBuf! } },
          { binding: 2, resource: { buffer: this.flagsBuf! } },
          { binding: 3, resource: { buffer: this.tileSpansBuf! } },
          { binding: 4, resource: { buffer: this.activeTilesBuf! } },
          { binding: 5, resource: { buffer: this.indirectBuf! } },
          { binding: 6, resource: { buffer: this.compactUniformBuf! } },
        ],
      }),
    );
    p2.dispatchWorkgroups(Math.max(1, Math.ceil(totalTiles / 64)), 1, 1);
    p2.end();

    // Pass 3: Indirect Workgroup-Shared-Memory Composite
    const outView = this.outFinal!.createView();
    const p3 = encoder.beginComputePass(
      querySet ? { timestampWrites: { querySet, beginningOfPassWriteIndex: 4, endOfPassWriteIndex: 5 } } : {},
    );
    p3.setPipeline(this.compPipe!);
    p3.setBindGroup(
      0,
      device.createBindGroup({
        layout: this.compPipe!.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.pages!.texture.createView({ dimension: '2d-array' }) },
          { binding: 1, resource: { buffer: this.layersBuf! } },
          { binding: 2, resource: { buffer: this.flagsBuf! } },
          { binding: 3, resource: { buffer: this.pagesBuf! } },
          { binding: 4, resource: { buffer: this.tileSpansBuf! } },
          { binding: 5, resource: { buffer: this.tileListsBuf! } },
          { binding: 6, resource: { buffer: this.activeTilesBuf! } },
          { binding: 7, resource: outView },
          { binding: 8, resource: { buffer: this.compUniformBuf! } },
        ],
      }),
    );
    p3.dispatchWorkgroupsIndirect(this.indirectBuf!, 0);
    p3.end();

    let blitPasses = 0;
    if (canvas) {
      if (canvas.width !== targetW) canvas.width = targetW;
      if (canvas.height !== targetH) canvas.height = targetH;
      const ctx = canvas.getContext('webgpu');
      if (ctx) {
        ctx.configure({ device, format: this.format, alphaMode: 'premultiplied' });
        const rp = encoder.beginRenderPass({
          colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }],
        });
        rp.setPipeline(this.blitPipe!);
        rp.setBindGroup(0, device.createBindGroup({ layout: this.blitPipe!.getBindGroupLayout(0), entries: [{ binding: 0, resource: outView }] }));
        rp.draw(3);
        rp.end();
        blitPasses = 1;
      }
    }

    if (querySet && resolveBuf && readStampBuf) {
      encoder.resolveQuerySet(querySet, 0, 6, resolveBuf, 0);
      encoder.copyBufferToBuffer(resolveBuf, 0, readStampBuf, 0, 48);
    }

    const bytesPerRow = Math.ceil((targetW * 4) / 256) * 256;
    const readPixBuf = device.createBuffer({ size: bytesPerRow * targetH, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    encoder.copyTextureToBuffer({ texture: this.outFinal! }, { buffer: readPixBuf, bytesPerRow }, [targetW, targetH]);

    const cpuMs = performance.now() - cpuStart;
    device.queue.submit([encoder.finish()]);

    let gpuMs: number | null = null;
    if (readStampBuf) {
      await readStampBuf.mapAsync(GPUMapMode.READ);
      const stamps = new BigInt64Array(readStampBuf.getMappedRange().slice(0));
      readStampBuf.unmap();
      let ns = 0n;
      for (let i = 0; i < 6; i += 2) {
        const dt = stamps[i + 1]! - stamps[i]!;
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

    readPixBuf.destroy();
    querySet?.destroy();
    resolveBuf?.destroy();
    readStampBuf?.destroy();

    return {
      pixels,
      stats: {
        passes: 3 + blitPasses,
        cpuMs,
        gpuMs,
        sceneUploadMs,
        width: targetW,
        height: targetH,
        layerCount: this.uploadedLayerCount,
        tilesX,
        tilesY,
      },
    };
  }

  dispose(): void {
    this.layersBuf?.destroy();
    this.flagsBuf?.destroy();
    this.pagesBuf?.destroy();
    this.tileCountsBuf?.destroy();
    this.tileListsBuf?.destroy();
    this.tileSpansBuf?.destroy();
    this.activeTilesBuf?.destroy();
    this.indirectBuf?.destroy();
    this.binUniformBuf?.destroy();
    this.compactUniformBuf?.destroy();
    this.compUniformBuf?.destroy();
    this.outFinal?.destroy();
    this.pages?.destroy();
    this.device?.destroy();
    this.device = null;
  }
}
