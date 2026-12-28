import { Arena, viewOf } from './arena';
import { acquirePooledTexture, releasePooledTexture } from './resources';
import { hexToRgb } from '../core/canvas';
import { contourOf, type DropShadowFx, type OuterGlowFx } from '../effects/style';

/**
 * 2.1: Batched GPU Effects Atlas.
 *
 * Shelf-packs up to 64 small/medium styled leaves' shapes into a single atlas
 * texture and runs ONE horizontal Gaussian pass, ONE vertical Gaussian pass,
 * and ONE tint/shade pass for the entire batch — clamping every blur tap
 * strictly within each slot's bounds so neighbors never bleed into each other.
 */

export interface BatchedEffectSlot {
  /** Source RGBA texture of the leaf's rendered shape (`gw x gh`). */
  raw: GPUTexture;
  /** Packed position inside the atlas (filled by packEffectSlots). */
  ox: number;
  oy: number;
  w: number;
  h: number;
  /** Effect kind: 1 = dropShadow, 2 = softer outerGlow (solid color). */
  op: 1 | 2;
  sigma: number;
  dx: number;
  dy: number;
  knockout: boolean;
  color: string;
  spread: number;
  contour: DropShadowFx['contour'] | OuterGlowFx['contour'];
  blend: number;
  alpha: number;
}

export interface PackedAtlas {
  width: number;
  height: number;
  slots: BatchedEffectSlot[];
}

const MAX_ATLAS_DIM = 2048;
const SLOT_CELL = 16;

/**
 * Shelf-pack slots into one or more atlases of at most 2048x2048.
 * Each slot is aligned to SLOT_CELL (16 px) so a tiny 128x128 u32 grid maps
 * any pixel `(x, y)` to its owning slot index in O(1) inside the compute shader.
 */
export function packEffectSlots(items: BatchedEffectSlot[]): PackedAtlas[] {
  const sorted = [...items].sort((a, b) => b.h - a.h || b.w - a.w);
  const atlases: PackedAtlas[] = [];
  let cur: BatchedEffectSlot[] = [];
  let penX = 0, penY = 0, rowH = 0, maxX = 0;

  const align = (n: number) => Math.ceil(n / SLOT_CELL) * SLOT_CELL;
  const finish = () => {
    if (!cur.length) return;
    atlases.push({
      width: Math.max(SLOT_CELL, Math.min(MAX_ATLAS_DIM, align(maxX))),
      height: Math.max(SLOT_CELL, Math.min(MAX_ATLAS_DIM, align(penY + rowH))),
      slots: cur,
    });
    cur = []; penX = 0; penY = 0; rowH = 0; maxX = 0;
  };

  for (const s of sorted) {
    const aw = align(s.w), ah = align(s.h);
    if (aw > MAX_ATLAS_DIM || ah > MAX_ATLAS_DIM) continue;
    if (penX + aw > MAX_ATLAS_DIM) {
      penX = 0;
      penY += rowH;
      rowH = 0;
    }
    if (penY + ah > MAX_ATLAS_DIM) {
      finish();
    }
    s.ox = penX;
    s.oy = penY;
    penX += aw;
    if (penX > maxX) maxX = penX;
    if (ah > rowH) rowH = ah;
    cur.push(s);
    if (cur.length >= 64) finish();
  }
  finish();
  return atlases;
}

// 16 u32/f32 fields = 64 bytes per SlotMeta
const SLOT_META_STRIDE = 16;

const BATCH_EFFECT_WGSL = `
struct SlotMeta {
  rect: vec4i,     // (ox, oy, w, h)
  color: vec4f,    // (r, g, b, 1)
  delta: vec2i,    // (dx, dy)
  op: u32,         // 1 = dropShadow, 2 = outerGlow
  flags: u32,      // bit 0 = knockout
  sigma: f32,
  radius: i32,
  lutOffset: u32,  // offset in 256-entry shaped LUT array
  pad: u32,
}
struct AtlasParams {
  axis: vec2i,
  gridCols: u32,
  gridRows: u32,
}
@group(0) @binding(0) var inputTex: texture_2d<f32>;
@group(0) @binding(1) var<storage, read> slots: array<SlotMeta>;
@group(0) @binding(2) var<storage, read> grid: array<i32>;
@group(0) @binding(3) var<storage, read> luts: array<f32>;
@group(0) @binding(4) var<uniform> ap: AtlasParams;

fn slotAt(p: vec2i) -> i32 {
  let gx = u32(p.x / 16);
  let gy = u32(p.y / 16);
  if (gx >= ap.gridCols || gy >= ap.gridRows) { return -1; }
  return grid[gy * ap.gridCols + gx];
}
fn q8(x: f32) -> f32 { return round(clamp(x, 0.0, 1.0) * 255.0) / 255.0; }
`;

const BLUR_CODE = `${BATCH_EFFECT_WGSL}
@group(0) @binding(5) var outAlpha: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8)
fn blur(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2i(id.xy);
  let dims = vec2i(textureDimensions(outAlpha));
  if (any(p >= dims)) { return; }
  let sid = slotAt(p);
  if (sid < 0) { textureStore(outAlpha, p, vec4f(0.0)); return; }
  let s = slots[u32(sid)];
  let lo = s.rect.xy;
  let hi = lo + s.rect.zw;
  if (any(p < lo) || any(p >= hi)) { textureStore(outAlpha, p, vec4f(0.0)); return; }
  let r = s.radius;
  if (r <= 0) {
    let v = textureLoad(inputTex, p, 0);
    let a = select(v.r, v.a, ap.axis.x != 0);
    textureStore(outAlpha, p, vec4f(a, 0.0, 0.0, 1.0));
    return;
  }
  let inv2s2 = 0.5 / max(0.0001, s.sigma * s.sigma);
  var wsum = 1.0;
  for (var i = 1; i <= r; i++) { wsum += 2.0 * exp(-f32(i * i) * inv2s2); }
  var sum = 0.0;
  for (var i = -r; i <= r; i++) {
    let q = p + ap.axis * i;
    if (all(q >= lo) && all(q < hi)) {
      let v = textureLoad(inputTex, q, 0);
      let a = select(v.r, v.a, ap.axis.x != 0);
      sum += a * exp(-f32(i * i) * inv2s2);
    }
  }
  textureStore(outAlpha, p, vec4f(sum / wsum, 0.0, 0.0, 1.0));
}
`;

const SHADE_CODE = `${BATCH_EFFECT_WGSL}
@group(0) @binding(5) var outRgba: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var rawTex: texture_2d<f32>;

@compute @workgroup_size(8, 8)
fn shade(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2i(id.xy);
  let dims = vec2i(textureDimensions(outRgba));
  if (any(p >= dims)) { return; }
  let sid = slotAt(p);
  if (sid < 0) { textureStore(outRgba, p, vec4f(0.0)); return; }
  let s = slots[u32(sid)];
  let lo = s.rect.xy;
  let hi = lo + s.rect.zw;
  if (any(p < lo) || any(p >= hi)) { textureStore(outRgba, p, vec4f(0.0)); return; }
  var rawA = 0.0;
  if (s.op == 1u) {
    let q = p - s.delta;
    if (all(q >= lo) && all(q < hi)) { rawA = textureLoad(inputTex, q, 0).r; }
  } else {
    rawA = textureLoad(inputTex, p, 0).r;
  }
  var a = luts[s.lutOffset + u32(round(clamp(q8(rawA), 0.0, 1.0) * 255.0))];
  if (s.op == 1u && (s.flags & 1u) != 0u) {
    let baseA = textureLoad(rawTex, p, 0).r;
    a = q8(a * (1.0 - baseA));
  }
  textureStore(outRgba, p, vec4f(s.color.rgb * a, a));
}
`;

interface AtlasPipelines {
  blurLayout: GPUBindGroupLayout;
  shadeLayout: GPUBindGroupLayout;
  blur: GPUComputePipeline;
  shade: GPUComputePipeline;
}
const atlasPipeCache = new WeakMap<GPUDevice, AtlasPipelines>();

function getAtlasPipelines(device: GPUDevice): AtlasPipelines {
  let found = atlasPipeCache.get(device);
  if (found) return found;
  const makeLayout = (fmt: 'r32float' | 'rgba16float', withRaw = false) => device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: fmt } },
      ...(withRaw ? [{ binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' as const } }] : []),
    ],
  });
  const blurLayout = makeLayout('r32float');
  const shadeLayout = makeLayout('rgba16float', true);
  const blur = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [blurLayout] }),
    compute: { module: device.createShaderModule({ code: BLUR_CODE }), entryPoint: 'blur' },
  });
  const shade = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [shadeLayout] }),
    compute: { module: device.createShaderModule({ code: SHADE_CODE }), entryPoint: 'shade' },
  });
  found = { blurLayout, shadeLayout, blur, shade };
  atlasPipeCache.set(device, found);
  return found;
}

export async function warmEffectAtlasPipelines(device: GPUDevice): Promise<void> {
  if (atlasPipeCache.has(device)) return;
  const makeLayout = (fmt: 'r32float' | 'rgba16float', withRaw = false) => device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: fmt } },
      ...(withRaw ? [{ binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' as const } }] : []),
    ],
  });
  const blurLayout = makeLayout('r32float');
  const shadeLayout = makeLayout('rgba16float', true);
  const [blur, shade] = await Promise.all([
    device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [blurLayout] }),
      compute: { module: device.createShaderModule({ code: BLUR_CODE }), entryPoint: 'blur' },
    }),
    device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [shadeLayout] }),
      compute: { module: device.createShaderModule({ code: SHADE_CODE }), entryPoint: 'shade' },
    }),
  ]);
  if (!atlasPipeCache.has(device)) atlasPipeCache.set(device, { blurLayout, shadeLayout, blur, shade });
}

/**
 * Run batched Gaussian blur + shade for all slots in a PackedAtlas in 3 compute passes total.
 * Returns the `rgba16float` output atlas and a `dispose()` that releases all pooled intermediates.
 */
export function runBatchedEffectAtlas(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  arena: Arena,
  atlas: PackedAtlas,
): { planeAtlas: GPUTexture; dispose(): void } {
  const P = getAtlasPipelines(device);
  const W = atlas.width, H = atlas.height;
  const gridCols = Math.ceil(W / SLOT_CELL), gridRows = Math.ceil(H / SLOT_CELL);
  const grid = new Int32Array(gridCols * gridRows).fill(-1);
  const slotBuf = new Uint32Array(atlas.slots.length * SLOT_META_STRIDE);
  const sf = new Float32Array(slotBuf.buffer), si = new Int32Array(slotBuf.buffer);
  const luts = new Float32Array(atlas.slots.length * 256);

  const rawAtlas = acquirePooledTexture(device, W, H, 'rgba16float', GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST);
  const blurH = acquirePooledTexture(device, W, H, 'r32float', GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING);
  const blurV = acquirePooledTexture(device, W, H, 'r32float', GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING);
  const planeAtlas = acquirePooledTexture(device, W, H, 'rgba16float', GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC);

  for (let idx = 0; idx < atlas.slots.length; idx++) {
    const s = atlas.slots[idx]!;
    encoder.copyTextureToTexture({ texture: s.raw }, { texture: rawAtlas, origin: [s.ox, s.oy] }, [s.w, s.h]);
    const gx0 = Math.floor(s.ox / SLOT_CELL), gy0 = Math.floor(s.oy / SLOT_CELL);
    const gx1 = Math.min(gridCols, Math.ceil((s.ox + s.w) / SLOT_CELL));
    const gy1 = Math.min(gridRows, Math.ceil((s.oy + s.h) / SLOT_CELL));
    for (let gy = gy0; gy < gy1; gy++) for (let gx = gx0; gx < gx1; gx++) grid[gy * gridCols + gx] = idx;

    const at = idx * SLOT_META_STRIDE;
    const rgb = hexToRgb(s.color);
    si[at] = s.ox; si[at + 1] = s.oy; si[at + 2] = s.w; si[at + 3] = s.h;
    sf[at + 4] = rgb[0] / 255; sf[at + 5] = rgb[1] / 255; sf[at + 6] = rgb[2] / 255; sf[at + 7] = 1;
    si[at + 8] = s.dx; si[at + 9] = s.dy;
    slotBuf[at + 10] = s.op;
    slotBuf[at + 11] = s.knockout ? 1 : 0;
    sf[at + 12] = s.sigma;
    si[at + 13] = s.sigma < 0.3 ? 0 : Math.min(64, Math.ceil(s.sigma * 4));
    slotBuf[at + 14] = idx * 256;
    slotBuf[at + 15] = 0;

    const spread = Math.min(0.99, Math.max(0, s.spread / 100));
    const inv = 1 / (1 - spread), cf = contourOf(s.contour);
    for (let i = 0; i < 256; i++) {
      luts[idx * 256 + i] = spread <= 0 && s.contour === 'linear' ? i / 255 : Math.round(cf(Math.min(1, (i / 255) * inv)) * 255) / 255;
    }
  }

  const slotsBinding = arena.alloc(slotBuf);
  const gridBinding = arena.alloc(grid);
  const lutsBinding = arena.alloc(luts);
  const wgX = Math.ceil(W / 8), wgY = Math.ceil(H / 8);

  const dispatchBlur = (src: GPUTexture, dst: GPUTexture, ax: number, ay: number) => {
    const u = new Int32Array([ax, ay, gridCols, gridRows]);
    const bg = device.createBindGroup({
      layout: P.blurLayout,
      entries: [
        { binding: 0, resource: viewOf(src) },
        { binding: 1, resource: slotsBinding },
        { binding: 2, resource: gridBinding },
        { binding: 3, resource: lutsBinding },
        { binding: 4, resource: arena.alloc(u) },
        { binding: 5, resource: viewOf(dst) },
      ],
    });
    const pass = encoder.beginComputePass();
    pass.setPipeline(P.blur); pass.setBindGroup(0, bg); pass.dispatchWorkgroups(wgX, wgY); pass.end();
  };

  dispatchBlur(rawAtlas, blurH, 1, 0);
  dispatchBlur(blurH, blurV, 0, 1);

  const shadeBg = device.createBindGroup({
    layout: P.shadeLayout,
    entries: [
      { binding: 0, resource: viewOf(blurV) },
      { binding: 1, resource: slotsBinding },
      { binding: 2, resource: gridBinding },
      { binding: 3, resource: lutsBinding },
      { binding: 4, resource: arena.alloc(new Int32Array([0, 0, gridCols, gridRows])) },
      { binding: 5, resource: viewOf(planeAtlas) },
      { binding: 6, resource: viewOf(rawAtlas) },
    ],
  });
  const shadePass = encoder.beginComputePass();
  shadePass.setPipeline(P.shade); shadePass.setBindGroup(0, shadeBg); shadePass.dispatchWorkgroups(wgX, wgY); shadePass.end();

  let disposed = false;
  return {
    planeAtlas,
    dispose() {
      if (disposed) return;
      disposed = true;
      releasePooledTexture(device, rawAtlas);
      releasePooledTexture(device, blurH);
      releasePooledTexture(device, blurV);
      releasePooledTexture(device, planeAtlas);
    },
  };
}
