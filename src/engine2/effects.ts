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
