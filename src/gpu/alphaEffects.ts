import { acquirePooledTexture, releasePooledTexture } from './resources';
import { viewOf, type Arena } from './arena';
interface BlurPipeline {
  blur: GPUComputePipeline;
  blurLayout: GPUBindGroupLayout;
  scaleLayout: GPUBindGroupLayout;
  downsample: GPUComputePipeline;
  upsample: GPUComputePipeline;
}
const pipelines = new WeakMap<GPUDevice, BlurPipeline>();

const blurCode = `
struct Params { axis:vec2i, radius:i32, readAlpha:i32 }
@group(0) @binding(0) var input:texture_2d<f32>;
@group(0) @binding(1) var output:texture_storage_2d<r32float,write>;
@group(0) @binding(2) var<uniform> params:Params;
@group(0) @binding(3) var<storage,read> weights:array<f32>;
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id:vec3u) {
  let size=vec2i(textureDimensions(input));let p=vec2i(id.xy);
  if(any(p>=size)){return;}
  let coordinate=p.x*params.axis.x+p.y*params.axis.y;let extent=size.x*params.axis.x+size.y*params.axis.y;
  // Missing samples stay zero; do not renormalize near texture boundaries.
  let first=max(-params.radius,-coordinate);let last=min(params.radius,extent-coordinate-1);
  var alpha=0.0;
  if(params.readAlpha!=0){
    for(var i=first;i<=last;i++){alpha+=textureLoad(input,p+params.axis*i,0).a*weights[u32(abs(i))];}
  }else{
    for(var i=first;i<=last;i++){alpha+=textureLoad(input,p+params.axis*i,0).r*weights[u32(abs(i))];}
  }
  textureStore(output,p,vec4f(alpha,0.0,0.0,1.0));
}`;

// 2.4: Box-average downsample & bilinear upsample for large blurs (sigma >= 10).
const scaleCode = `
struct ScaleParams { factor:i32, readAlpha:i32, pad0:i32, pad1:i32 }
@group(0) @binding(0) var input:texture_2d<f32>;
@group(0) @binding(1) var output:texture_storage_2d<r32float,write>;
@group(0) @binding(2) var<uniform> sp:ScaleParams;

fn loadVal(q:vec2i, dims:vec2i) -> f32 {
  if (any(q < vec2i(0)) || any(q >= dims)) { return 0.0; }
  let v = textureLoad(input, q, 0);
  return select(v.r, v.a, sp.readAlpha != 0);
}

@compute @workgroup_size(8,8)
fn downsample(@builtin(global_invocation_id) id:vec3u) {
  let outSize = vec2i(textureDimensions(output));
  let p = vec2i(id.xy);
  if (any(p >= outSize)) { return; }
  let inSize = vec2i(textureDimensions(input));
  let f = sp.factor;
  let base = p * f;
  var sum = 0.0;
  for (var dy = 0; dy < f; dy++) {
    for (var dx = 0; dx < f; dx++) {
      sum += loadVal(base + vec2i(dx, dy), inSize);
    }
  }
  textureStore(output, p, vec4f(sum / f32(f * f), 0.0, 0.0, 1.0));
}

@compute @workgroup_size(8,8)
fn upsample(@builtin(global_invocation_id) id:vec3u) {
  let outSize = vec2i(textureDimensions(output));
  let p = vec2i(id.xy);
  if (any(p >= outSize)) { return; }
  let inSize = vec2i(textureDimensions(input));
  let uv = (vec2f(p) + vec2f(0.5)) / f32(sp.factor) - vec2f(0.5);
  let a = vec2i(floor(uv));
  let t = fract(uv);
  let v00 = loadVal(a, inSize);
  let v10 = loadVal(a + vec2i(1, 0), inSize);
  let v01 = loadVal(a + vec2i(0, 1), inSize);
  let v11 = loadVal(a + vec2i(1, 1), inSize);
  let val = mix(mix(v00, v10, t.x), mix(v01, v11, t.x), t.y);
  textureStore(output, p, vec4f(val, 0.0, 0.0, 1.0));
}`;

function makeLayouts(device: GPUDevice) {
  const blurLayout = device.createBindGroupLayout({entries:[
    {binding:0,visibility:GPUShaderStage.COMPUTE,texture:{sampleType:'unfilterable-float'}},
    {binding:1,visibility:GPUShaderStage.COMPUTE,storageTexture:{access:'write-only',format:'r32float'}},
    {binding:2,visibility:GPUShaderStage.COMPUTE,buffer:{type:'uniform'}},
    {binding:3,visibility:GPUShaderStage.COMPUTE,buffer:{type:'read-only-storage'}},
  ]});
  const scaleLayout = device.createBindGroupLayout({entries:[
    {binding:0,visibility:GPUShaderStage.COMPUTE,texture:{sampleType:'unfilterable-float'}},
    {binding:1,visibility:GPUShaderStage.COMPUTE,storageTexture:{access:'write-only',format:'r32float'}},
    {binding:2,visibility:GPUShaderStage.COMPUTE,buffer:{type:'uniform'}},
  ]});
  return { blurLayout, scaleLayout };
}

export async function warmAlphaEffectsPipeline(device: GPUDevice): Promise<void> {
  if (pipelines.has(device)) return;
  const { blurLayout, scaleLayout } = makeLayouts(device);
  const blurMod = device.createShaderModule({ code: blurCode });
  const scaleMod = device.createShaderModule({ code: scaleCode });
  const blurPL = device.createPipelineLayout({ bindGroupLayouts: [blurLayout] });
  const scalePL = device.createPipelineLayout({ bindGroupLayouts: [scaleLayout] });
  const [blur, downsample, upsample] = await Promise.all([
    device.createComputePipelineAsync({ layout: blurPL, compute: { module: blurMod, entryPoint: 'main' } }),
    device.createComputePipelineAsync({ layout: scalePL, compute: { module: scaleMod, entryPoint: 'downsample' } }),
    device.createComputePipelineAsync({ layout: scalePL, compute: { module: scaleMod, entryPoint: 'upsample' } }),
  ]);
  if (!pipelines.has(device)) pipelines.set(device, { blur, blurLayout, scaleLayout, downsample, upsample });
}

/** Alpha-only Gaussian in two passes, stored in r32float (4 bytes/px).
 * For large blurs (sigma >= 10), runs at 1/2 or 1/4 resolution (2.4) for up to 16x speedup. */
export function gaussianAlpha(device: GPUDevice, encoder: GPUCommandEncoder, source: GPUTexture, sigma: number, arena?: Arena): { texture: GPUTexture; dispose(): void } {
  if (!Number.isFinite(sigma) || sigma < 0) throw new RangeError('Gaussian sigma must be finite and nonnegative');
  let cached = pipelines.get(device);
  if (!cached) {
    const { blurLayout, scaleLayout } = makeLayouts(device);
    const blurMod = device.createShaderModule({ code: blurCode });
    const scaleMod = device.createShaderModule({ code: scaleCode });
    const blurPL = device.createPipelineLayout({ bindGroupLayouts: [blurLayout] });
    const scalePL = device.createPipelineLayout({ bindGroupLayouts: [scaleLayout] });
    cached = {
      blurLayout,
      scaleLayout,
      blur: device.createComputePipeline({ layout: blurPL, compute: { module: blurMod, entryPoint: 'main' } }),
      downsample: device.createComputePipeline({ layout: scalePL, compute: { module: scaleMod, entryPoint: 'downsample' } }),
      upsample: device.createComputePipeline({ layout: scalePL, compute: { module: scaleMod, entryPoint: 'upsample' } }),
    };
    pipelines.set(device, cached);
  }
  const buffers: GPUBuffer[] = [], textures: GPUTexture[] = [];
  const buffer = (data: Float32Array | Int32Array, usage: number): GPUBufferBinding => {
    if (arena) return arena.alloc(data);
    const b = device.createBuffer({ size: Math.max(4, data.byteLength), usage: usage | GPUBufferUsage.COPY_DST });
    buffers.push(b); device.queue.writeBuffer(b, 0, data); return { buffer: b };
  };
  const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC;
  const alloc = (w: number, h: number) => {
    const t = acquirePooledTexture(device, w, h, 'r32float', usage);
    textures.push(t);
    return t;
  };
  const srcIsAlpha = source.format !== 'r32float' && source.format !== 'r16float' ? 1 : 0;

  // 2.4: Downsample large blurs (sigma >= 10 -> 2x, sigma >= 20 -> 4x) when texture is large enough.
  const factor = sigma >= 20 && source.width >= 64 && source.height >= 64 ? 4
    : sigma >= 10 && source.width >= 32 && source.height >= 32 ? 2 : 1;

  let workSrc = source;
  let workIsAlpha = srcIsAlpha;
  let workW = source.width, workH = source.height;
  if (factor > 1) {
    workW = Math.max(1, Math.ceil(source.width / factor));
    workH = Math.max(1, Math.ceil(source.height / factor));
    const down = alloc(workW, workH);
    const sp = buffer(new Int32Array([factor, srcIsAlpha, 0, 0]), GPUBufferUsage.UNIFORM);
    const bg = device.createBindGroup({
      layout: cached.scaleLayout,
      entries: [{ binding: 0, resource: viewOf(source) }, { binding: 1, resource: viewOf(down) }, { binding: 2, resource: sp }],
    });
    const pass = encoder.beginComputePass();
    pass.setPipeline(cached.downsample);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(workW / 8), Math.ceil(workH / 8));
    pass.end();
    workSrc = down;
    workIsAlpha = 0;
  }

  const effSigma = sigma / factor;
  const radius = effSigma < .3 ? 0 : Math.ceil(effSigma * 4), weights = new Float32Array(radius + 1);
  let total = 0;
  for (let i = 0; i <= radius; i++) { const weight = radius ? Math.exp(-i * i / (2 * effSigma * effSigma)) : 1; weights[i] = weight; total += weight * (i ? 2 : 1); }
  for (let i = 0; i < weights.length; i++) weights[i]! /= total;
  const kernel = buffer(weights, GPUBufferUsage.STORAGE);

  const horizontal = alloc(workW, workH), vertical = alloc(workW, workH);
  for (const [input, output, axis, readAlpha] of [[workSrc, horizontal, [1, 0], workIsAlpha], [horizontal, vertical, [0, 1], 0]] as const) {
    const params = buffer(new Int32Array([axis[0], axis[1], radius, readAlpha]), GPUBufferUsage.UNIFORM);
    const group = device.createBindGroup({ layout: cached.blurLayout, entries: [{ binding: 0, resource: viewOf(input) }, { binding: 1, resource: viewOf(output) }, { binding: 2, resource: params }, { binding: 3, resource: kernel }] });
    const pass = encoder.beginComputePass(); pass.setPipeline(cached.blur); pass.setBindGroup(0, group); pass.dispatchWorkgroups(Math.ceil(workW / 8), Math.ceil(workH / 8)); pass.end();
  }

  let finalTex = vertical;
  if (factor > 1) {
    const up = alloc(source.width, source.height);
    const sp = buffer(new Int32Array([factor, 0, 0, 0]), GPUBufferUsage.UNIFORM);
    const bg = device.createBindGroup({
      layout: cached.scaleLayout,
      entries: [{ binding: 0, resource: viewOf(vertical) }, { binding: 1, resource: viewOf(up) }, { binding: 2, resource: sp }],
    });
    const pass = encoder.beginComputePass();
    pass.setPipeline(cached.upsample);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(source.width / 8), Math.ceil(source.height / 8));
    pass.end();
    finalTex = up;
  }

  let disposed = false;
  return { texture: finalTex, dispose() { if (disposed) return; disposed = true; for (const t of textures) releasePooledTexture(device, t); for (const b of buffers) b.destroy(); } };
}
