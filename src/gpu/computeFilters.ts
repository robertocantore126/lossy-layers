import { Arena, viewOf } from './arena';
import { acquirePooledTexture, releasePooledTexture } from './resources';

/**
 * WebGPU Compute Shader filter engine for heavy spatial blur & sharpen filters.
 *
 * Runs Gaussian Blur, Box Blur, Motion Blur, Unsharp Mask, and High Pass in
 * `@workgroup_size(16, 16)` compute passes over `rgba16float` storage textures.
 * Used both for zero-readback GPU recipe previews (at any zoom) and for direct
 * GPU-accelerated filter execution on RGBA buffers.
 */

export type ComputeFilterSpec =
  | { kind: 'gaussianBlur'; radius: number }
  | { kind: 'boxBlur'; radius: number }
  | { kind: 'motionBlur'; distance: number; angle: number }
  | { kind: 'unsharpMask'; radius: number; amount: number; threshold: number }
  | { kind: 'highPass'; radius: number };

const BLUR_COMPUTE_WGSL = /* wgsl */ `
struct BlurParams {
  dir: vec2f,
  sigma: f32,
  mode: u32,    // 0 = gaussian, 1 = box/motion
  radius: i32,
  width: u32,
  height: u32,
  pad: u32,
}
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<uniform> bp: BlurParams;

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= bp.width || gid.y >= bp.height) { return; }
  let dims = vec2i(i32(bp.width), i32(bp.height));
  let p = vec2i(gid.xy);
  let r = bp.radius;
  if (r <= 0) {
    textureStore(dstTex, p, textureLoad(srcTex, p, 0));
    return;
  }
  var sum = vec4f(0.0);
  var wsum = 0.0;
  let inv2s2 = select(0.0, 0.5 / max(1e-4, bp.sigma * bp.sigma), bp.mode == 0u);
  for (var i = -r; i <= r; i++) {
    let offset = vec2i(round(bp.dir * f32(i)));
    let q = clamp(p + offset, vec2i(0), dims - vec2i(1));
    let w = select(1.0, exp(-f32(i * i) * inv2s2), bp.mode == 0u);
    sum += textureLoad(srcTex, q, 0) * w;
    wsum += w;
  }
  textureStore(dstTex, p, sum / max(1e-6, wsum));
}
`;

const COMBINE_COMPUTE_WGSL = /* wgsl */ `
struct CombineParams {
  mode: u32,      // 0 = unsharpMask, 1 = highPass
  amount: f32,
  threshold: f32,
  width: u32,
  height: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}
@group(0) @binding(0) var origTex: texture_2d<f32>;
@group(0) @binding(1) var blurTex: texture_2d<f32>;
@group(0) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var<uniform> cp: CombineParams;

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= cp.width || gid.y >= cp.height) { return; }
  let p = vec2i(gid.xy);
  let orig = textureLoad(origTex, p, 0);
  let blur = textureLoad(blurTex, p, 0);
  if (orig.a <= 0.00001) {
    textureStore(dstTex, p, vec4f(0.0));
    return;
  }
  let oc = clamp(orig.rgb / orig.a, vec3f(0.0), vec3f(1.0));
  let bc = select(vec3f(0.0), clamp(blur.rgb / blur.a, vec3f(0.0), vec3f(1.0)), blur.a > 0.00001);
  if (cp.mode == 1u) {
    let hp = clamp(vec3f(0.5) + (oc - bc), vec3f(0.0), vec3f(1.0));
    textureStore(dstTex, p, vec4f(hp * orig.a, orig.a));
    return;
  }
  let diff = oc - bc;
  let mask = step(vec3f(cp.threshold / 255.0), abs(diff));
  let sharp = clamp(oc + diff * cp.amount * mask, vec3f(0.0), vec3f(1.0));
  textureStore(dstTex, p, vec4f(sharp * orig.a, orig.a));
}
`;

interface ComputeFilterPipelines {
  blur: GPUComputePipeline;
  combine: GPUComputePipeline;
}

const pipelineCache = new WeakMap<GPUDevice, ComputeFilterPipelines>();

function getPipelines(device: GPUDevice): ComputeFilterPipelines {
  let cached = pipelineCache.get(device);
  if (cached) return cached;
  const blurMod = device.createShaderModule({ code: BLUR_COMPUTE_WGSL });
  const combineMod = device.createShaderModule({ code: COMBINE_COMPUTE_WGSL });
  cached = {
    blur: device.createComputePipeline({ layout: 'auto', compute: { module: blurMod, entryPoint: 'main' } }),
    combine: device.createComputePipeline({ layout: 'auto', compute: { module: combineMod, entryPoint: 'main' } }),
  };
  pipelineCache.set(device, cached);
  return cached;
}

export async function warmComputeFilterPipelines(device: GPUDevice): Promise<void> {
  if (pipelineCache.has(device)) return;
  const blurMod = device.createShaderModule({ code: BLUR_COMPUTE_WGSL });
  const combineMod = device.createShaderModule({ code: COMBINE_COMPUTE_WGSL });
  const [blur, combine] = await Promise.all([
    device.createComputePipelineAsync({ layout: 'auto', compute: { module: blurMod, entryPoint: 'main' } }),
    device.createComputePipelineAsync({ layout: 'auto', compute: { module: combineMod, entryPoint: 'main' } }),
  ]);
  if (!pipelineCache.has(device)) pipelineCache.set(device, { blur, combine });
}

const STORAGE_USAGE = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST;

/**
 * Record WebGPU compute passes for `spec` reading `srcTex` (`rgba16float` or `rgba8unorm`)
 * and returning `{ out, owned }` where `owned` lists every pooled texture to release via `releasePooledTexture`.
 */
export function runGpuComputeFilterPass(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  arena: Arena,
  srcTex: GPUTexture,
  spec: ComputeFilterSpec,
  viewScale = 1,
): { out: GPUTexture; owned: GPUTexture[] } {
  const pipes = getPipelines(device);
  const w = srcTex.width, h = srcTex.height;
  const wgX = Math.ceil(w / 16), wgY = Math.ceil(h / 16);
  const owned: GPUTexture[] = [];
  const alloc = () => {
    const t = acquirePooledTexture(device, w, h, 'rgba16float', STORAGE_USAGE);
    owned.push(t);
    return t;
  };

  const dispatchBlur = (input: GPUTexture, dirX: number, dirY: number, sigma: number, mode: 0 | 1, radius: number): GPUTexture => {
    const dst = alloc();
    const buf = new ArrayBuffer(32);
    const f = new Float32Array(buf), i32 = new Int32Array(buf), u = new Uint32Array(buf);
    f[0] = dirX; f[1] = dirY; f[2] = Math.max(0.1, sigma);
    u[3] = mode; i32[4] = Math.min(96, Math.max(0, Math.round(radius)));
    u[5] = w; u[6] = h; u[7] = 0;
    const bg = device.createBindGroup({
      layout: pipes.blur.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: viewOf(input) },
        { binding: 1, resource: viewOf(dst) },
        { binding: 2, resource: arena.alloc(new Uint8Array(buf)) },
      ],
    });
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipes.blur);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(wgX, wgY);
    pass.end();
    return dst;
  };

  const runGaussian = (input: GPUTexture, docRadius: number): GPUTexture => {
    const s = Math.max(0.25, docRadius * viewScale);
    const r = Math.min(96, Math.ceil(s * 3));
    const tmp = dispatchBlur(input, 1, 0, s, 0, r);
    return dispatchBlur(tmp, 0, 1, s, 0, r);
  };

  if (spec.kind === 'gaussianBlur') {
    return { out: runGaussian(srcTex, spec.radius), owned };
  }
  if (spec.kind === 'boxBlur') {
    const r = Math.min(64, Math.max(1, Math.round(spec.radius * viewScale)));
    const tmp = dispatchBlur(srcTex, 1, 0, r, 1, r);
    return { out: dispatchBlur(tmp, 0, 1, r, 1, r), owned };
  }
  if (spec.kind === 'motionBlur') {
    const rad = Math.min(64, Math.max(1, Math.round(spec.distance * 0.5 * viewScale)));
    const ang = (spec.angle * Math.PI) / 180;
    return { out: dispatchBlur(srcTex, Math.cos(ang), Math.sin(ang), rad, 1, rad), owned };
  }

  // Unsharp Mask / High Pass
  const blurred = runGaussian(srcTex, spec.radius);
  const dst = alloc();
  const buf = new ArrayBuffer(32);
  const f = new Float32Array(buf), u = new Uint32Array(buf);
  u[0] = spec.kind === 'highPass' ? 1 : 0;
  f[1] = spec.kind === 'unsharpMask' ? spec.amount : 1;
  f[2] = spec.kind === 'unsharpMask' ? spec.threshold : 0;
  u[3] = w; u[4] = h; u[5] = 0; u[6] = 0; u[7] = 0;
  const bg = device.createBindGroup({
    layout: pipes.combine.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: viewOf(srcTex) },
      { binding: 1, resource: viewOf(blurred) },
      { binding: 2, resource: viewOf(dst) },
      { binding: 3, resource: arena.alloc(new Uint8Array(buf)) },
    ],
  });
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipes.combine);
  pass.setBindGroup(0, bg);
  pass.dispatchWorkgroups(wgX, wgY);
  pass.end();
  return { out: dst, owned };
}

/**
 * Execute a heavy blur/sharpen filter directly on an RGBA8 pixel buffer via WebGPU compute shaders.
 * Converts straight RGBA8 -> premultiplied rgba16float -> compute filter -> straight RGBA8 readback.
 */
export async function runGpuComputeFilterRgba(
  device: GPUDevice,
  srcRgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  spec: ComputeFilterSpec,
): Promise<Uint8ClampedArray> {
  const srcTex = device.createTexture({
    size: [width, height],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  // Premultiply into upload buffer so alpha-edge blurs match Porter-Duff premultiplied blending.
  const premul = new Uint8Array(width * height * 4);
  for (let i = 0; i < premul.length; i += 4) {
    const a = srcRgba[i + 3]!;
    if (a === 255) {
      premul[i] = srcRgba[i]!; premul[i + 1] = srcRgba[i + 1]!; premul[i + 2] = srcRgba[i + 2]!; premul[i + 3] = 255;
    } else if (a > 0) {
      const k = a / 255;
      premul[i] = Math.round(srcRgba[i]! * k);
      premul[i + 1] = Math.round(srcRgba[i + 1]! * k);
      premul[i + 2] = Math.round(srcRgba[i + 2]! * k);
      premul[i + 3] = a;
    }
  }
  device.queue.writeTexture({ texture: srcTex }, premul, { bytesPerRow: width * 4, rowsPerImage: height }, [width, height]);

  const arena = new Arena(device);
  const encoder = device.createCommandEncoder();
  const { out, owned } = runGpuComputeFilterPass(device, encoder, arena, srcTex, spec, 1);

  // Convert rgba16float output to rgba8unorm via a tiny copy compute pass? Even simpler:
  // read rgba16float directly (8 bytes/px) and decode half-floats to straight RGBA8!
  const bytesPerRow = Math.ceil((width * 8) / 256) * 256;
  const readBuf = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  encoder.copyTextureToBuffer({ texture: out }, { buffer: readBuf, bytesPerRow, rowsPerImage: height }, [width, height]);
  arena.upload();
  device.queue.submit([encoder.finish()]);

  await readBuf.mapAsync(GPUMapMode.READ);
  const f16 = new Uint16Array(readBuf.getMappedRange());
  const dst = new Uint8ClampedArray(width * height * 4);
  const rowStride = bytesPerRow >>> 1;
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowStride;
    for (let x = 0; x < width; x++) {
      const s = rowOff + x * 4;
      const d = (y * width + x) * 4;
      const r = halfToFloat(f16[s]!);
      const g = halfToFloat(f16[s + 1]!);
      const b = halfToFloat(f16[s + 2]!);
      const a = Math.max(0, Math.min(1, halfToFloat(f16[s + 3]!)));
      if (a > 1e-5) {
        dst[d] = Math.round(Math.max(0, Math.min(1, r / a)) * 255);
        dst[d + 1] = Math.round(Math.max(0, Math.min(1, g / a)) * 255);
        dst[d + 2] = Math.round(Math.max(0, Math.min(1, b / a)) * 255);
        dst[d + 3] = Math.round(a * 255);
      }
    }
  }
  readBuf.unmap();
  readBuf.destroy();
  srcTex.destroy();
  for (const t of owned) releasePooledTexture(device, t);
  arena.destroy();
  return dst;
}

function halfToFloat(h: number): number {
  const s = (h >>> 15) ? -1 : 1;
  const e = (h >>> 10) & 0x1f;
  const m = h & 0x3ff;
  if (e === 0) return s * (m / 1024) * 2 ** -14;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}
