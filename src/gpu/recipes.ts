import { flag } from '../core/flags';
import { Arena, viewOf } from './arena';
import { acquirePooledTexture, releasePooledTexture } from './resources';
import { runGpuComputeFilterPass, type ComputeFilterSpec } from './computeFilters';
import type { TiledSurface } from '../core/tiles/surface';

/**
 * GPU deferred recipe preview nodes.
 * Pointwise filters preview at any zoom; spatial blur/sharpen filters (N12)
 * preview at <= 1/4 zoom with scaled radii while full-res tiles compute.
 */
export type RecipeNodeKind =
  | 'lut3'
  | 'levels'
  | 'hueSat'
  | 'threshold'
  | 'gradientMap'
  | 'fill'
  | 'gaussianBlur'
  | 'boxBlur'
  | 'motionBlur'
  | 'unsharpMask'
  | 'highPass';

export function isSpatialRecipeNode(node: RecipeNode): boolean {
  return node.kind === 'gaussianBlur' || node.kind === 'boxBlur' || node.kind === 'motionBlur'
    || node.kind === 'unsharpMask' || node.kind === 'highPass';
}

export interface LiveRecipePreview {
  layerId: number;
  node: RecipeNode;
  serial: number;
}

let liveRecipeSerial = 1;
let activeLiveRecipe: LiveRecipePreview | null = null;

export function setLiveRecipePreview(preview: { layerId: number; node: RecipeNode } | null): void {
  activeLiveRecipe = preview ? { layerId: preview.layerId, node: preview.node, serial: liveRecipeSerial++ } : null;
}

export function currentLiveRecipePreview(): LiveRecipePreview | null {
  return activeLiveRecipe;
}

export interface RecipeNode {
  kind: RecipeNodeKind;
  params?: readonly number[];
  lut?: Uint8Array;
  maskSurfaceId?: number;
}

export interface LayerRecipe {
  source: number;
  nodes: RecipeNode[];
}

export const MAX_GPU_RECIPE_NODES = 8;

const POINTWISE_WGSL = `
struct RecipeParams {
  kind: u32,
  p0: vec4f,
  p1: vec4f,
}
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var<uniform> rp: RecipeParams;
@group(0) @binding(2) var<storage, read> lut: array<u32>;

@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

fn hueValue(p: f32, q: f32, t0: f32) -> f32 {
  let t = fract(t0);
  if (t < 1.0 / 6.0) { return p + (q - p) * 6.0 * t; }
  if (t < 0.5) { return q; }
  if (t < 2.0 / 3.0) { return p + (q - p) * (2.0 / 3.0 - t) * 6.0; }
  return p;
}

@fragment fn fragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let px = textureLoad(srcTex, vec2i(pos.xy), 0);
  if (px.a <= 0.00001) {
    if (rp.kind == 5u) { return vec4f(rp.p0.rgb * rp.p0.a, rp.p0.a); }
    return vec4f(0.0);
  }
  var c = clamp(px.rgb / px.a, vec3f(0.0), vec3f(1.0));
  if (rp.kind == 0u) {
    // lut3: 256 packed 0x00BBGGRR entries
    let r = lut[u32(round(c.r * 255.0))] & 255u;
    let g = (lut[u32(round(c.g * 255.0))] >> 8u) & 255u;
    let b = (lut[u32(round(c.b * 255.0))] >> 16u) & 255u;
    c = vec3f(f32(r), f32(g), f32(b)) / 255.0;
  } else if (rp.kind == 1u) {
    // levels: p0 = (brightness, contrast, saturate, hueRad)
    c = clamp(c * rp.p0.x, vec3f(0.0), vec3f(1.0));
    c = clamp((c - vec3f(0.5)) * rp.p0.y + vec3f(0.5), vec3f(0.0), vec3f(1.0));
    let l = vec3f(dot(c, vec3f(0.213, 0.715, 0.072)));
    c = clamp(l + (c - l) * rp.p0.z, vec3f(0.0), vec3f(1.0));
    let co = cos(rp.p0.w); let si = sin(rp.p0.w);
    c = clamp(vec3f(
      dot(c, vec3f(0.213 + 0.787 * co - 0.213 * si, 0.715 - 0.715 * co - 0.715 * si, 0.072 - 0.072 * co + 0.928 * si)),
      dot(c, vec3f(0.213 - 0.213 * co + 0.143 * si, 0.715 + 0.285 * co + 0.140 * si, 0.072 - 0.072 * co - 0.283 * si)),
      dot(c, vec3f(0.213 - 0.213 * co - 0.787 * si, 0.715 - 0.715 * co + 0.715 * si, 0.072 + 0.928 * co + 0.072 * si))
    ), vec3f(0.0), vec3f(1.0));
  } else if (rp.kind == 2u) {
    // threshold
    c = vec3f(select(0.0, 1.0, dot(c, vec3f(0.299, 0.587, 0.114)) * 255.0 >= rp.p0.x));
  } else if (rp.kind == 3u) {
    // hueSat: p0 = (dh, ds, dl, colorize)
    let mx = max(c.r, max(c.g, c.b)); let mn = min(c.r, min(c.g, c.b)); let d = mx - mn;
    var l = (mx + mn) * 0.5; var s = 0.0; var h = 0.0;
    if (d > 0.0) {
      s = select(d / (mx + mn), d / (2.0 - mx - mn), l > 0.5);
      if (mx == c.r) { h = (c.g - c.b) / d + select(0.0, 6.0, c.g < c.b); }
      else if (mx == c.g) { h = (c.b - c.r) / d + 2.0; }
      else { h = (c.r - c.g) / d + 4.0; }
      h /= 6.0;
    }
    if (rp.p0.w > 0.0) { h = fract(rp.p0.x); s = clamp(0.25 + rp.p0.y * 0.75, 0.0, 1.0); }
    else { h = fract(h + rp.p0.x); s = select(s * (1.0 + rp.p0.y), s + (1.0 - s) * rp.p0.y * s, rp.p0.y >= 0.0); }
    l = select(l * (1.0 + rp.p0.z), l + (1.0 - l) * rp.p0.z, rp.p0.z >= 0.0);
    s = clamp(s, 0.0, 1.0); l = clamp(l, 0.0, 1.0);
    if (s <= 0.0) { c = vec3f(l); }
    else {
      let q = select(l + s - l * s, l * (1.0 + s), l < 0.5); let k = 2.0 * l - q;
      c = vec3f(hueValue(k, q, h + 1.0 / 3.0), hueValue(k, q, h), hueValue(k, q, h - 1.0 / 3.0));
    }
  } else if (rp.kind == 4u) {
    // gradientMap: p0=(r0,g0,b0,mix), p1=(r1,g1,b1,0)
    let lum = dot(c, vec3f(0.299, 0.587, 0.114));
    c = mix(c, mix(rp.p0.rgb, rp.p1.rgb, lum), rp.p0.w);
  } else if (rp.kind == 5u) {
    return vec4f(rp.p0.rgb * rp.p0.a, rp.p0.a);
  }
  return vec4f(c * px.a, px.a);
}
`;

const pointwisePipelines = new WeakMap<GPUDevice, Map<GPUTextureFormat, GPURenderPipeline>>();
const blurPipelines = new WeakMap<GPUDevice, Map<GPUTextureFormat, GPURenderPipeline>>();
const combinePipelines = new WeakMap<GPUDevice, Map<GPUTextureFormat, GPURenderPipeline>>();

// N12: Separable RGBA Gaussian / Box / Motion blur shader for zoomed-out preview (<= 1/4 zoom).
const SPATIAL_BLUR_WGSL = `
struct BlurParams {
  dir: vec2f,      // (1,0), (0,1), or (cos, sin) for motion blur
  radius: i32,
  mode: u32,       // 0 = gaussian, 1 = box/motion
  sigma: f32,
  pad0: f32,
  pad1: f32,
  pad2: f32,
}
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var<uniform> bp: BlurParams;

@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let dims = vec2i(textureDimensions(srcTex));
  let p = vec2f(pos.xy) - vec2f(0.5);
  var sum = vec4f(0.0);
  var wsum = 0.0;
  let inv2s2 = 0.5 / max(0.001, bp.sigma * bp.sigma);
  for (var i = -bp.radius; i <= bp.radius; i++) {
    let q = clamp(vec2i(round(p + bp.dir * f32(i))), vec2i(0), dims - vec2i(1));
    let w = select(1.0, exp(-f32(i * i) * inv2s2), bp.mode == 0u);
    sum += textureLoad(srcTex, q, 0) * w;
    wsum += w;
  }
  return sum / max(0.00001, wsum);
}
`;

// N12: Combine original + blurred for Unsharp Mask (mode 0) and High Pass (mode 1).
const SPATIAL_COMBINE_WGSL = `
struct CombineParams {
  mode: u32,       // 0 = unsharp, 1 = highPass
  amount: f32,
  threshold: f32,
  pad: f32,
}
@group(0) @binding(0) var origTex: texture_2d<f32>;
@group(0) @binding(1) var blurTex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> cp: CombineParams;

@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let ip = vec2i(pos.xy);
  let o = textureLoad(origTex, ip, 0);
  if (o.a <= 0.00001) { return vec4f(0.0); }
  let b = textureLoad(blurTex, ip, 0);
  let oc = clamp(o.rgb / o.a, vec3f(0.0), vec3f(1.0));
  let bc = select(oc, clamp(b.rgb / max(b.a, 0.00001), vec3f(0.0), vec3f(1.0)), b.a > 0.00001);
  if (cp.mode == 1u) {
    // High Pass: 0.5 + (orig - blur)
    let hp = clamp(vec3f(0.5) + (oc - bc), vec3f(0.0), vec3f(1.0));
    return vec4f(hp * o.a, o.a);
  }
  // Unsharp Mask: orig + amount * (orig - blur) where |diff| >= threshold
  let diff = oc - bc;
  let mask = step(vec3f(cp.threshold / 255.0), abs(diff));
  let sharp = clamp(oc + diff * cp.amount * mask, vec3f(0.0), vec3f(1.0));
  return vec4f(sharp * o.a, o.a);
}
`;

function getPipeline(
  cache: WeakMap<GPUDevice, Map<GPUTextureFormat, GPURenderPipeline>>,
  code: string,
  device: GPUDevice,
  format: GPUTextureFormat,
): GPURenderPipeline {
  let map = cache.get(device);
  if (!map) cache.set(device, map = new Map());
  let p = map.get(format);
  if (!p) {
    const module = device.createShaderModule({ code });
    p = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vertex' },
      fragment: { module, entryPoint: 'fragment', targets: [{ format }] },
    });
    map.set(format, p);
  }
  return p;
}

/** Check if a surface has a GPU-previewable deferred recipe node. */
export function surfaceGpuNode(surface: TiledSurface | undefined): RecipeNode | null {
  if (!surface) return null;
  for (const tile of surface.tiles.values()) {
    const node = tile.recipe?.shared.gpuNode as RecipeNode | undefined;
    if (node) return node;
    break;
  }
  return null;
}

/**
 * Apply a chain of up to 8 GPU recipe nodes to `sourceTex`, returning the
 * processed texture (caller disposes intermediates when done).
 */
export function applyGpuRecipe(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  arena: Arena,
  sourceTex: GPUTexture,
  nodes: readonly RecipeNode[],
  disposeList: GPUTexture[],
  viewScale = 1,
): GPUTexture {
  let cur = sourceTex;
  const format = sourceTex.format;
  const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC;
  const allocTex = (): GPUTexture => {
    const t = acquirePooledTexture(device, sourceTex.width, sourceTex.height, format, usage);
    disposeList.push(t);
    return t;
  };
  const runBlur1D = (input: GPUTexture, dx: number, dy: number, radius: number, mode: 0 | 1, sigma: number): GPUTexture => {
    const pipe = getPipeline(blurPipelines, SPATIAL_BLUR_WGSL, device, format);
    const out = allocTex();
    const ubuf = new ArrayBuffer(32);
    const f = new Float32Array(ubuf), i = new Int32Array(ubuf), u = new Uint32Array(ubuf);
    f[0] = dx; f[1] = dy; i[2] = radius; u[3] = mode; f[4] = sigma;
    const bg = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: viewOf(input) }, { binding: 1, resource: arena.alloc(new Uint8Array(ubuf)) }],
    });
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(out), loadOp: 'clear', storeOp: 'store' }] });
    pass.setPipeline(pipe); pass.setBindGroup(0, bg); pass.draw(3); pass.end();
    return out;
  };
  const runGaussian = (input: GPUTexture, docSigma: number): GPUTexture => {
    const s = Math.max(0.5, docSigma * viewScale);
    const r = Math.max(1, Math.min(32, Math.ceil(s * 3)));
    const h = runBlur1D(input, 1, 0, r, 0, s);
    return runBlur1D(h, 0, 1, r, 0, s);
  };

  for (const node of nodes.slice(0, MAX_GPU_RECIPE_NODES)) {
    // N12 + WebGPU Compute Filters: Spatial blur/sharpen/high-pass recipes run on GPU.
    if (isSpatialRecipeNode(node)) {
      if (!flag('gpuBlurRecipes') && !flag('gpuComputeFilters')) continue;
      if (!flag('gpuComputeFilters') && viewScale > 0.25) continue;
      const p = node.params ?? [];
      if (flag('gpuComputeFilters') && format === 'rgba16float') {
        const spec: ComputeFilterSpec =
          node.kind === 'gaussianBlur' ? { kind: 'gaussianBlur', radius: p[0] ?? 3 }
          : node.kind === 'boxBlur' ? { kind: 'boxBlur', radius: p[0] ?? 4 }
          : node.kind === 'motionBlur' ? { kind: 'motionBlur', distance: (p[0] ?? 10) * 2, angle: ((p[1] ?? 0) * 180) / Math.PI }
          : node.kind === 'highPass' ? { kind: 'highPass', radius: p[0] ?? 6 }
          : { kind: 'unsharpMask', radius: p[0] ?? 1.5, amount: p[1] ?? 1, threshold: p[2] ?? 0 };
        const res = runGpuComputeFilterPass(device, encoder, arena, cur, spec, viewScale);
        for (const t of res.owned) disposeList.push(t);
        cur = res.out;
        continue;
      }
      if (viewScale > 0.25) continue;
      if (node.kind === 'gaussianBlur') {
        cur = runGaussian(cur, p[0] ?? 3);
      } else if (node.kind === 'boxBlur') {
        const r = Math.max(1, Math.min(32, Math.round((p[0] ?? 4) * viewScale)));
        const h = runBlur1D(cur, 1, 0, r, 1, 1);
        cur = runBlur1D(h, 0, 1, r, 1, 1);
      } else if (node.kind === 'motionBlur') {
        const half = Math.max(1, Math.min(32, Math.round((p[0] ?? 10) * viewScale)));
        const angle = p[1] ?? 0;
        cur = runBlur1D(cur, Math.cos(angle), Math.sin(angle), half, 1, 1);
      } else if (node.kind === 'unsharpMask' || node.kind === 'highPass') {
        const blurred = runGaussian(cur, p[0] ?? (node.kind === 'highPass' ? 6 : 1.5));
        const pipe = getPipeline(combinePipelines, SPATIAL_COMBINE_WGSL, device, format);
        const out = allocTex();
        const ubuf = new ArrayBuffer(16);
        const u = new Uint32Array(ubuf), f = new Float32Array(ubuf);
        u[0] = node.kind === 'highPass' ? 1 : 0;
        f[1] = p[1] ?? 1;
        f[2] = p[2] ?? 0;
        const bg = device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: viewOf(cur) },
            { binding: 1, resource: viewOf(blurred) },
            { binding: 2, resource: arena.alloc(new Uint8Array(ubuf)) },
          ],
        });
        const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(out), loadOp: 'clear', storeOp: 'store' }] });
        pass.setPipeline(pipe); pass.setBindGroup(0, bg); pass.draw(3); pass.end();
        cur = out;
      }
      continue;
    }

    const kindCode =
      node.kind === 'lut3' ? 0
      : node.kind === 'levels' ? 1
      : node.kind === 'threshold' ? 2
      : node.kind === 'hueSat' ? 3
      : node.kind === 'gradientMap' ? 4
      : node.kind === 'fill' ? 5
      : -1;
    if (kindCode < 0) continue;

    const pipe = getPipeline(pointwisePipelines, POINTWISE_WGSL, device, format);
    const out = allocTex();
    const ubuf = new ArrayBuffer(48);
    const u32 = new Uint32Array(ubuf);
    const f32 = new Float32Array(ubuf);
    u32[0] = kindCode;
    const p = node.params ?? [];
    f32.set([p[0] ?? 0, p[1] ?? 0, p[2] ?? 0, p[3] ?? 0], 4);
    f32.set([p[4] ?? 0, p[5] ?? 0, p[6] ?? 0, p[7] ?? 0], 8);
    const lutWords = new Uint32Array(256);
    if (node.lut && node.lut.length >= 768) {
      for (let i = 0; i < 256; i++) {
        lutWords[i] = (node.lut[i]! | (node.lut[256 + i]! << 8) | (node.lut[512 + i]! << 16)) >>> 0;
      }
    }
    const bg = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: viewOf(cur) },
        { binding: 1, resource: arena.alloc(new Uint8Array(ubuf)) },
        { binding: 2, resource: arena.alloc(lutWords) },
      ],
    });
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(out), loadOp: 'clear', storeOp: 'store' }] });
    pass.setPipeline(pipe); pass.setBindGroup(0, bg); pass.draw(3); pass.end();
    cur = out;
  }

  return cur;
}

export function disposeRecipeTextures(list: GPUTexture[], device?: GPUDevice): void {
  for (const t of list) {
    if (device) releasePooledTexture(device, t);
    else t.destroy();
  }
  list.length = 0;
}
