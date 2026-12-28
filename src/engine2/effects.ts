import type { GlobalLight, LayerStyle } from '../effects/style';

export interface EffectSlotInput {
  layerId: number;
  /** Complete input key: layer tilesVersion + maskVersion + style signature + scale + globalLight. */
  inputKey: string;
  width: number;
  height: number;
  blurRadiusPx: number;
}

export interface PackedEffectSlot {
  layerId: number;
  inputKey: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Downsample divisor (1, 2, or 4) chosen for large blurs so a 60 px shadow blurs at 1/4 res. */
  downsample: 1 | 2 | 4;
  sigma: number;
}

/** Choose blur downsample factor so large radii (>12 px) blur at 1/2 or 1/4 resolution. */
export function blurDownsampleForRadius(radiusPx: number): 1 | 2 | 4 {
  if (radiusPx >= 24) return 4;
  if (radiusPx >= 10) return 2;
  return 1;
}

/** Build a complete input fingerprint covering ALL effect inputs (Design #8). */
export function effectInputKey(
  layerId: number,
  pixelsVersion: number,
  maskVersion: number,
  maskEnabled: boolean,
  styles: LayerStyle | null | undefined,
  scale: number,
  light: GlobalLight,
): string {
  return `${layerId}|p${pixelsVersion}|m${maskEnabled ? maskVersion : 0}|s${scale.toFixed(4)}|l${light.angle},${light.altitude}|${JSON.stringify(styles ?? null)}`;
}

/**
 * Shelf-pack pending styled layers into one shared single-channel (`r32float`)
 * alpha atlas so many layers blur in a single compute dispatch (Stage 3.2).
 */
export function packEffectAtlasSlots(
  items: readonly EffectSlotInput[],
  maxSide = 4096,
): { width: number; height: number; slots: PackedEffectSlot[]; overflow: EffectSlotInput[] } {
  const sorted = [...items].sort((a, b) => b.height - a.height);
  const slots: PackedEffectSlot[] = [];
  const overflow: EffectSlotInput[] = [];
  let cursorX = 0;
  let cursorY = 0;
  let shelfH = 0;
  let usedW = 0;
  const pad = 4;

  for (const item of sorted) {
    const ds = blurDownsampleForRadius(item.blurRadiusPx);
    const w = Math.max(1, Math.ceil(item.width / ds));
    const h = Math.max(1, Math.ceil(item.height / ds));
    if (w + pad > maxSide || h + pad > maxSide) {
      overflow.push(item);
      continue;
    }
    if (cursorX + w + pad > maxSide) {
      cursorX = 0;
      cursorY += shelfH + pad;
      shelfH = 0;
    }
    if (cursorY + h + pad > maxSide) {
      overflow.push(item);
      continue;
    }
    slots.push({
      layerId: item.layerId,
      inputKey: item.inputKey,
      x: cursorX,
      y: cursorY,
      w,
      h,
      downsample: ds,
      sigma: item.blurRadiusPx / ds,
    });
    cursorX += w + pad;
    if (h > shelfH) shelfH = h;
    if (cursorX > usedW) usedW = cursorX;
  }

  return {
    width: Math.max(16, usedW),
    height: Math.max(16, cursorY + shelfH + pad),
    slots,
    overflow,
  };
}

/**
 * Single-channel (`r32float`) separable Gaussian blur compute shader operating
 * across all shelf-packed layer slots in one dispatch (4 bytes/px vs 16 bytes/px).
 */
export const BATCHED_ALPHA_BLUR_WGSL = /* wgsl */ `
struct BlurSlot {
  x: u32,
  y: u32,
  w: u32,
  h: u32,
  sigma: f32,
  _p0: u32,
  _p1: u32,
  _p2: u32,
};

struct BlurUniform {
  slotCount: u32,
  axis: u32, // 0 = horizontal, 1 = vertical
  atlasW: u32,
  atlasH: u32,
};

@group(0) @binding(0) var srcAlpha: texture_2d<f32>;
@group(0) @binding(1) var dstAlpha: texture_storage_2d<r32float, write>;
@group(0) @binding(2) var<storage, read> slots: array<BlurSlot>;
@group(0) @binding(3) var<uniform> u: BlurUniform;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= u.atlasW || gid.y >= u.atlasH) { return; }
  // Locate the slot containing (gid.x, gid.y).
  for (var i = 0u; i < u.slotCount; i++) {
    let s = slots[i];
    if (gid.x >= s.x && gid.x < s.x + s.w && gid.y >= s.y && gid.y < s.y + s.h) {
      let sigma = max(0.001, s.sigma);
      let radius = min(32i, i32(ceil(sigma * 3.0)));
      var acc = 0.0;
      var wsum = 0.0;
      for (var k = -radius; k <= radius; k++) {
        let w = exp(-f32(k * k) / (2.0 * sigma * sigma));
        let sx = select(i32(gid.x), clamp(i32(gid.x) + k, i32(s.x), i32(s.x + s.w) - 1), u.axis == 0u);
        let sy = select(i32(gid.y), clamp(i32(gid.y) + k, i32(s.y), i32(s.y + s.h) - 1), u.axis == 1u);
        acc += textureLoad(srcAlpha, vec2i(sx, sy), 0).r * w;
        wsum += w;
      }
      textureStore(dstAlpha, vec2i(gid.xy), vec4f(acc / max(1e-6, wsum), 0.0, 0.0, 1.0));
      return;
    }
  }
}
`;

export interface CachedEffectTexture {
  inputKey: string;
  texture: GPUTexture;
  width: number;
  height: number;
  bytes: number;
  lastUsed: number;
}

/** Complete-input-keyed LRU cache for batched Engine 2 layer effect textures. */
export class Engine2EffectCache {
  private entries = new Map<number, CachedEffectTexture>();
  private totalBytes = 0;
  private clock = 1;

  constructor(private readonly budgetBytes = 128 * 1024 * 1024) {}

  get(layerId: number, inputKey: string): CachedEffectTexture | null {
    const hit = this.entries.get(layerId);
    if (!hit || hit.inputKey !== inputKey) return null;
    hit.lastUsed = ++this.clock;
    return hit;
  }

  put(layerId: number, inputKey: string, texture: GPUTexture, width: number, height: number): void {
    const old = this.entries.get(layerId);
    if (old) {
      this.totalBytes -= old.bytes;
      old.texture.destroy();
    }
    const bytes = width * height * 4;
    this.entries.set(layerId, { inputKey, texture, width, height, bytes, lastUsed: ++this.clock });
    this.totalBytes += bytes;
    this.trim();
  }

  private trim(): void {
    if (this.totalBytes <= this.budgetBytes) return;
    const sorted = [...this.entries.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [id, entry] of sorted) {
      if (this.totalBytes <= this.budgetBytes) break;
      entry.texture.destroy();
      this.totalBytes -= entry.bytes;
      this.entries.delete(id);
    }
  }

  clear(): void {
    for (const e of this.entries.values()) e.texture.destroy();
    this.entries.clear();
    this.totalBytes = 0;
  }

  get bytes(): number {
    return this.totalBytes;
  }
}

/**
 * Batched single-channel (`r32float`) GPU blur pipeline (Stage 3.2).
 *
 * Packs all dirty styled layers for a frame into one shared `r32float` atlas,
 * runs horizontal + vertical separable Gaussian blur in 2 compute dispatches
 * across all layers at once, and stores per-layer blurred alpha textures in
 * `Engine2EffectCache` keyed by ALL inputs.
 */
export class Engine2EffectPipeline {
  private pipeline: GPUComputePipeline | null = null;
  readonly cache: Engine2EffectCache;

  constructor(private readonly device: GPUDevice, budgetBytes = 128 * 1024 * 1024) {
    this.cache = new Engine2EffectCache(budgetBytes);
  }

  private getPipeline(): GPUComputePipeline {
    if (!this.pipeline) {
      const mod = this.device.createShaderModule({ code: BATCHED_ALPHA_BLUR_WGSL });
      this.pipeline = this.device.createComputePipeline({
        layout: 'auto',
        compute: { module: mod, entryPoint: 'main' },
      });
    }
    return this.pipeline;
  }

  /**
   * Run batched separable Gaussian blur on a set of shelf-packed `r32float` slots.
   * `srcAtlas` contains the raw alpha shapes packed at each slot's `(x, y, w, h)`.
   * Returns a blurred `r32float` atlas texture (caller owns and destroys or caches crops).
   */
  runBatchedBlur(
    encoder: GPUCommandEncoder,
    srcAtlas: GPUTexture,
    atlasW: number,
    atlasH: number,
    slots: readonly PackedEffectSlot[],
  ): GPUTexture {
    const device = this.device;
    const pipe = this.getPipeline();
    const midAtlas = device.createTexture({
      size: [atlasW, atlasH],
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const outAtlas = device.createTexture({
      size: [atlasW, atlasH],
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    });

    const slotU32 = new Uint32Array(Math.max(1, slots.length) * 8);
    const slotF32 = new Float32Array(slotU32.buffer);
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i]!;
      const o = i * 8;
      slotU32[o] = s.x;
      slotU32[o + 1] = s.y;
      slotU32[o + 2] = s.w;
      slotU32[o + 3] = s.h;
      slotF32[o + 4] = s.sigma;
    }
    const slotBuf = device.createBuffer({
      size: Math.max(32, slotU32.byteLength),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(slotBuf, 0, slotU32);

    const uBuf = device.createBuffer({ size: 512, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const uData = new Uint32Array(128);
    uData[0] = slots.length; uData[1] = 0; uData[2] = atlasW; uData[3] = atlasH;
    uData[64] = slots.length; uData[65] = 1; uData[66] = atlasW; uData[67] = atlasH;
    device.queue.writeBuffer(uBuf, 0, uData);

    const wgX = Math.ceil(atlasW / 16);
    const wgY = Math.ceil(atlasH / 16);

    // Pass 1: horizontal blur across all packed layers at once.
    const passH = encoder.beginComputePass();
    passH.setPipeline(pipe);
    passH.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: srcAtlas.createView() },
          { binding: 1, resource: midAtlas.createView() },
          { binding: 2, resource: { buffer: slotBuf } },
          { binding: 3, resource: { buffer: uBuf, offset: 0, size: 16 } },
        ],
      }),
    );
    passH.dispatchWorkgroups(wgX, wgY, 1);
    passH.end();

    // Pass 2: vertical blur across all packed layers at once.
    const passV = encoder.beginComputePass();
    passV.setPipeline(pipe);
    passV.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: midAtlas.createView() },
          { binding: 1, resource: outAtlas.createView() },
          { binding: 2, resource: { buffer: slotBuf } },
          { binding: 3, resource: { buffer: uBuf, offset: 256, size: 16 } },
        ],
      }),
    );
    passV.dispatchWorkgroups(wgX, wgY, 1);
    passV.end();

    // Defer destruction until caller's command buffer has been submitted (never destroy mid-encoder).
    this.retired.push(() => {
      midAtlas.destroy();
      slotBuf.destroy();
      uBuf.destroy();
    });

    return outAtlas;
  }

  private retired: (() => void)[] = [];

  /** Destroy intermediate resources recorded by previous submitted frames. */
  flushRetired(): void {
    for (const fn of this.retired.splice(0)) fn();
  }

  dispose(): void {
    this.flushRetired();
    this.cache.clear();
    this.pipeline = null;
  }
}
