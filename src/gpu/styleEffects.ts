import { acquirePooledTexture, createTexture, emptyTexture1x1, releasePooledTexture } from './resources';
import { gaussianAlpha } from './alphaEffects';
import { viewOf, type Arena } from './arena';
import { signedDistanceAlpha } from './distance';
import { hexToRgb } from '../core/canvas';
import { BLEND_MODES } from '../core/types';
import { contourOf, sampleGradient, type ContourId, type Effect, type GlobalLight, type GradientDef } from '../effects/style';

/**
 * Layer styles on the GPU, as `renderStyle` builds them on the CPU: the same
 * planes (below the layer, inside its body, above it), each with its blend
 * mode, from the same steps in the same order. Scalar alpha/height intermediates
 * use r32float (4 bytes/px, ping-ponged in boxes and stored as r32float in
 * sdfCache) and 8-bit RGBA effect planes use rgba8unorm (4 bytes/px, half the
 * VRAM/bandwidth of rgba16float with identical 8-bit paint8/q8 precision),
 * with fused dual highlight+shadow bevel passes.
 */
export interface GpuPlane { texture: GPUTexture; blend: number; alpha: number }
/** 'destination-over', which only outside strokes use: under the body. */
export const DESTINATION_OVER = 100;

const commonCode = `
struct P { color:vec4f, a:vec4f, b:vec4f, delta:vec2i, axis:vec2i, op:u32, flags:u32, radius:i32, pad:u32, color2:vec4f }
@group(0) @binding(0) var shape:texture_2d<f32>;
@group(0) @binding(1) var auxA:texture_2d<f32>;
@group(0) @binding(2) var auxB:texture_2d<f32>;
@group(0) @binding(4) var<uniform> p:P;
@group(0) @binding(5) var<storage,read> lut:array<f32>;
fn q8(x:f32)->f32 {return round(clamp(x,0.,1.)*255.)/255.;}
// What Uint8ClampedArray keeps of v*255+.5, the CPU's paint() of a float map.
fn paint8(v:f32)->f32 {if(v<=0.){return 0.;}if(v>=1.){return 1.;}return min(255.,round(v*255.+.5))/255.;}
fn load(t:texture_2d<f32>,q:vec2i)->vec4f {let n=vec2i(textureDimensions(t));if(any(q<vec2i(0))||any(q>=n)){return vec4f(0.);}return textureLoad(t,q,0);}
fn alphaAt(q:vec2i)->f32 {return q8(load(shape,q).a);}
// Spread or choke, then the contour, on an eight-bit alpha: shapeAlpha().
fn shaped(a:f32)->f32 {return lut[u32(round(clamp(a,0.,1.)*255.))];}
fn gloss(x:f32)->f32 {let t=clamp(x,0.,1.)*1023.;let i=u32(floor(t));let j=min(i+1u,1023u);return mix(lut[256u+i],lut[256u+j],t-floor(t));}
fn contour(x:f32)->f32 {let t=clamp(x,0.,1.)*1023.;let i=u32(floor(t));let j=min(i+1u,1023u);return mix(lut[1280u+i],lut[1280u+j],t-floor(t));}
// Solid colour, or the gradient picked by the alpha itself: tint/tintGradient.
fn tinted(a:f32)->vec4f {
 if((p.flags&4u)!=0u){if(a<=0.){return vec4f(0.);}let o=2304u+u32(round(a*255.))*4u;let alpha=round(a*255.*lut[o+3u])/255.;return vec4f(vec3f(lut[o],lut[o+1u],lut[o+2u])*alpha,alpha);}
 return vec4f(p.color.rgb*a,a);
}`;

/** Single-channel r32float passes: seed, hole, box, height, copyR (4 bytes/px). */
const scalarCode = `${commonCode}
@group(0) @binding(3) var result:texture_storage_2d<r32float,write>;
@compute @workgroup_size(8,8) fn seed(@builtin(global_invocation_id) id:vec3u){let q=vec2i(id.xy);if(any(id.xy>=textureDimensions(result))){return;}textureStore(result,q,vec4f(alphaAt(q),0.,0.,1.));}
@compute @workgroup_size(8,8) fn copyR(@builtin(global_invocation_id) id:vec3u){let q=vec2i(id.xy);if(any(id.xy>=textureDimensions(result))){return;}textureStore(result,q,vec4f(load(auxA,q).r,0.,0.,1.));}
// White everywhere the shape (moved by delta) is not: hole().
@compute @workgroup_size(8,8) fn hole(@builtin(global_invocation_id) id:vec3u){let q=vec2i(id.xy);if(any(id.xy>=textureDimensions(result))){return;}textureStore(result,q,vec4f(1.-alphaAt(q-p.delta),0.,0.,1.));}
// One box pass with the CPU's constant 1/(2r+1): what lies past the edge is empty.
@compute @workgroup_size(8,8) fn box(@builtin(global_invocation_id) id:vec3u){
 let q=vec2i(id.xy);if(any(id.xy>=textureDimensions(result))){return;}var s=0.;
 for(var i=-p.radius;i<=p.radius;i++){s+=load(auxA,q+p.axis*i).r;}
 textureStore(result,q,vec4f(s/f32(2*p.radius+1),0.,0.,1.));
}
// Chisel height fields from the exact edge distance (auxA.r): bevelMaps().
@compute @workgroup_size(8,8) fn height(@builtin(global_invocation_id) id:vec3u){
 let q=vec2i(id.xy);if(any(id.xy>=textureDimensions(result))){return;}
 if(p.op==3u){textureStore(result,q,vec4f(contour(load(auxA,q).r),0.,0.,1.));return;}
 let d=load(auxA,q).r;let din=max(0.,-d);let dout=max(0.,d);let size=p.a.x;let ramp=size+1.;var h=0.;
 if(p.op==1u){let top=(size+2.)/ramp;if((p.flags&1u)!=0u){h=select(top,1.-clamp((dout+.5)/ramp,0.,1.),dout>0.);}else{h=select(top,clamp((size+1.5-dout)/ramp,0.,top),dout>0.);}}
 else if(p.op==2u){let half=size/2.+.5;h=select(.5-.5*min(1.,dout/half),.5+.5*min(1.,din/half),din>0.);}
 else if((p.flags&1u)!=0u){h=select(0.,clamp((din+1.5)/ramp,0.,(size+2.)/ramp),din>0.);}
 else{h=select(0.,clamp((din+.5)/ramp,0.,1.),din>0.);}
 h=contour(h);
 textureStore(result,q,vec4f(h,0.,0.,1.));
}`;

/** RGBA rgba8unorm output passes: bevel, plane (4 bytes/px — exact 8-bit paint8/q8 parity). */
const rgbaCode = `${commonCode}
@group(0) @binding(3) var result:texture_storage_2d<rgba8unorm,write>;
// Lit height field (auxA.r): highlight (flags&16 clear) or shadow, inside or outside (flags&8).
@compute @workgroup_size(8,8) fn bevel(@builtin(global_invocation_id) id:vec3u){
 let q=vec2i(id.xy);let n=vec2i(textureDimensions(result));if(any(q>=n)){return;}
 var out=vec4f(0.);
 if(all(q>vec2i(0))&&all(q<n-vec2i(1))){
  let a=alphaAt(q);let h=load(auxA,q).r;let outer=(p.flags&8u)!=0u;
  let adjacent=max(max(load(auxA,q+vec2i(1,0)).r,load(auxA,q-vec2i(1,0)).r),max(load(auxA,q+vec2i(0,1)).r,load(auxA,q-vec2i(0,1)).r));
  let onBevel=h>1e-5||((p.flags&32u)!=0u&&adjacent>1e-5);
  let region=select(a,select(0.,1.-a,a<.999&&onBevel),outer);
  if(region>0.){
   let dep=p.a.z;let gx=(load(auxA,q+vec2i(1,0)).r-load(auxA,q-vec2i(1,0)).r)*.5*dep;let gy=(load(auxA,q+vec2i(0,1)).r-load(auxA,q-vec2i(0,1)).r)*.5*dep;
   let l=p.b.xyz;let s=(-gx*l.x-gy*l.y+l.z)/sqrt(gx*gx+gy*gy+1.);let k=gloss(s)-gloss(l.z);var v=0.;
   if((p.flags&16u)==0u){if(k>0.){v=clamp(k/max(.001,1.-l.z),0.,1.)*region;}}else if(k<=0.){v=clamp(-k/max(.001,l.z),0.,1.)*region;}
   let m=paint8(v);out=vec4f(p.color.rgb*m,m);
  }
 }
 textureStore(result,q,out);
}
@compute @workgroup_size(8,8) fn plane(@builtin(global_invocation_id) id:vec3u){
 let q=vec2i(id.xy);if(any(id.xy>=textureDimensions(result))){return;}
 let size=p.a.x;var out=vec4f(0.);
 switch p.op {
  // The CPU leaves blurredCopy's canvas filter set, so a later destination
  // out/in on that canvas draws the shape blurred too: knockout removes the
  // unshifted blurred shape, and the inner shadow and edge glow are cut to it.
  case 1u:{ // drop shadow: blurredCopy, shapeAlpha, tint, knockout
   var a=shaped(q8(load(auxA,q-p.delta).r));if((p.flags&1u)!=0u){a=q8(a*(1.-load(auxA,q).r));}out=tinted(a);}
  case 2u:{out=tinted(shaped(q8(load(auxA,q).r)));} // softer outer glow
  case 3u:{let d=load(auxA,q).r;out=tinted(shaped(paint8(select(max(0.,1.-d/size),1.,d<=0.))));} // precise outer glow
  case 4u:{ // satin
   let d=abs(q8(load(auxA,q-p.delta).r)-q8(load(auxA,q+p.delta).r));var v=lut[u32(round(d*255.))];if((p.flags&2u)!=0u){v=1.-v;}
   let m=paint8(v*alphaAt(q));out=vec4f(p.color.rgb*m,m);}
  case 5u:{ // softer inner glow: the blurred outside, seen from within
   var b=q8(load(auxA,q).r);var cut=load(auxB,q).r;if((p.flags&32u)!=0u){b=1.-b;cut=alphaAt(q);}let t=tinted(shaped(b));out=t*cut;out=vec4f(out.rgb,q8(out.a));}
  case 6u:{ // precise inner glow
   let d=load(auxA,q).r;var c=paint8(select(min(1.,-d/size),0.,d>=0.));if((p.flags&32u)==0u){c=1.-c;}let t=tinted(shaped(c));out=t*alphaAt(q);out=vec4f(out.rgb,q8(out.a));}
  case 7u:{let t=tinted(shaped(q8(load(auxA,q).r)));out=t*load(auxB,q).r;out=vec4f(out.rgb,q8(out.a));} // inner shadow
  case 8u:{ // stroke ring from the signed distance
   let d=load(auxA,q).r;var v=size/2.-abs(d)+.5;if(p.flags==1u){v=select(size-d,0.,d< -.499);}else if(p.flags==2u){v=min(size+d,alphaAt(q));}
   let m=paint8(v);out=vec4f(p.color.rgb*m,m);}
  default:{}
 }
 textureStore(result,q,out);
}`;

/** Fused dual-output bevel pass: computes gradient + lighting once for both highlight and shadow. */
const dualBevelCode = `${commonCode}
@group(0) @binding(3) var outHi:texture_storage_2d<rgba8unorm,write>;
@group(0) @binding(6) var outSh:texture_storage_2d<rgba8unorm,write>;
@compute @workgroup_size(8,8) fn bevelDual(@builtin(global_invocation_id) id:vec3u){
 let q=vec2i(id.xy);let n=vec2i(textureDimensions(outHi));if(any(q>=n)){return;}
 var hi=vec4f(0.);var sh=vec4f(0.);
 if(all(q>vec2i(0))&&all(q<n-vec2i(1))){
  let a=alphaAt(q);let h=load(auxA,q).r;let outer=(p.flags&8u)!=0u;
  let adjacent=max(max(load(auxA,q+vec2i(1,0)).r,load(auxA,q-vec2i(1,0)).r),max(load(auxA,q+vec2i(0,1)).r,load(auxA,q-vec2i(0,1)).r));
  let onBevel=h>1e-5||((p.flags&32u)!=0u&&adjacent>1e-5);
  let region=select(a,select(0.,1.-a,a<.999&&onBevel),outer);
  if(region>0.){
   let dep=p.a.z;let gx=(load(auxA,q+vec2i(1,0)).r-load(auxA,q-vec2i(1,0)).r)*.5*dep;let gy=(load(auxA,q+vec2i(0,1)).r-load(auxA,q-vec2i(0,1)).r)*.5*dep;
   let l=p.b.xyz;let s=(-gx*l.x-gy*l.y+l.z)/sqrt(gx*gx+gy*gy+1.);let k=gloss(s)-gloss(l.z);
   if(k>0.){let m=paint8(clamp(k/max(.001,1.-l.z),0.,1.)*region);hi=vec4f(p.color.rgb*m,m);}
   else{let m=paint8(clamp(-k/max(.001,l.z),0.,1.)*region);sh=vec4f(p.color2.rgb*m,m);}
  }
 }
 textureStore(outHi,q,hi);
 textureStore(outSh,q,sh);
}`;

type ScalarEntry = 'seed' | 'copyR' | 'hole' | 'box' | 'height';
type RgbaEntry = 'bevel' | 'plane';
interface Pipelines {
  scalarLayout: GPUBindGroupLayout;
  rgbaLayout: GPUBindGroupLayout;
  dualBevelLayout: GPUBindGroupLayout;
  bevelDual: GPUComputePipeline;
  entry: Record<ScalarEntry | RgbaEntry, GPUComputePipeline>;
}
const cache = new WeakMap<GPUDevice, Pipelines>();
function makeLayout(device: GPUDevice, format: 'r32float' | 'rgba8unorm'): GPUBindGroupLayout {
  const texture = { sampleType: 'unfilterable-float' as const };
  return device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, texture }, { binding: 1, visibility: GPUShaderStage.COMPUTE, texture }, { binding: 2, visibility: GPUShaderStage.COMPUTE, texture },
    { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format } },
    { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } }, { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
  ] });
}
function makeDualBevelLayout(device: GPUDevice): GPUBindGroupLayout {
  const texture = { sampleType: 'unfilterable-float' as const };
  return device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, texture }, { binding: 1, visibility: GPUShaderStage.COMPUTE, texture }, { binding: 2, visibility: GPUShaderStage.COMPUTE, texture },
    { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm' } },
    { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } }, { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm' } },
  ] });
}
export async function warmStylePipelines(device: GPUDevice): Promise<void> {
  if (cache.has(device)) return;
  const scalarLayout = makeLayout(device, 'r32float'), rgbaLayout = makeLayout(device, 'rgba8unorm'), dualBevelLayout = makeDualBevelLayout(device);
  const scalarMod = device.createShaderModule({ code: scalarCode }), rgbaMod = device.createShaderModule({ code: rgbaCode }), dualMod = device.createShaderModule({ code: dualBevelCode });
  const scalarPL = device.createPipelineLayout({ bindGroupLayouts: [scalarLayout] });
  const rgbaPL = device.createPipelineLayout({ bindGroupLayouts: [rgbaLayout] });
  const dualPL = device.createPipelineLayout({ bindGroupLayouts: [dualBevelLayout] });
  const [seed, copyR, hole, box, height, bevel, plane, bevelDual] = await Promise.all([
    device.createComputePipelineAsync({ layout: scalarPL, compute: { module: scalarMod, entryPoint: 'seed' } }),
    device.createComputePipelineAsync({ layout: scalarPL, compute: { module: scalarMod, entryPoint: 'copyR' } }),
    device.createComputePipelineAsync({ layout: scalarPL, compute: { module: scalarMod, entryPoint: 'hole' } }),
    device.createComputePipelineAsync({ layout: scalarPL, compute: { module: scalarMod, entryPoint: 'box' } }),
    device.createComputePipelineAsync({ layout: scalarPL, compute: { module: scalarMod, entryPoint: 'height' } }),
    device.createComputePipelineAsync({ layout: rgbaPL, compute: { module: rgbaMod, entryPoint: 'bevel' } }),
    device.createComputePipelineAsync({ layout: rgbaPL, compute: { module: rgbaMod, entryPoint: 'plane' } }),
    device.createComputePipelineAsync({ layout: dualPL, compute: { module: dualMod, entryPoint: 'bevelDual' } }),
  ]);
  if (!cache.has(device)) cache.set(device, { scalarLayout, rgbaLayout, dualBevelLayout, bevelDual, entry: { seed, copyR, hole, box, height, bevel, plane } });
}
function pipelines(device: GPUDevice): Pipelines {
  let found = cache.get(device); if (found) return found;
  const scalarLayout = makeLayout(device, 'r32float'), rgbaLayout = makeLayout(device, 'rgba8unorm'), dualBevelLayout = makeDualBevelLayout(device);
  const scalarMod = device.createShaderModule({ code: scalarCode }), rgbaMod = device.createShaderModule({ code: rgbaCode }), dualMod = device.createShaderModule({ code: dualBevelCode });
  const scalarPL = device.createPipelineLayout({ bindGroupLayouts: [scalarLayout] });
  const rgbaPL = device.createPipelineLayout({ bindGroupLayouts: [rgbaLayout] });
  const dualPL = device.createPipelineLayout({ bindGroupLayouts: [dualBevelLayout] });
  const mkScalar = (entryPoint: string) => device.createComputePipeline({ layout: scalarPL, compute: { module: scalarMod, entryPoint } });
  const mkRgba = (entryPoint: string) => device.createComputePipeline({ layout: rgbaPL, compute: { module: rgbaMod, entryPoint } });
  const bevelDual = device.createComputePipeline({ layout: dualPL, compute: { module: dualMod, entryPoint: 'bevelDual' } });
  found = { scalarLayout, rgbaLayout, dualBevelLayout, bevelDual, entry: { seed: mkScalar('seed'), copyR: mkScalar('copyR'), hole: mkScalar('hole'), box: mkScalar('box'), height: mkScalar('height'), bevel: mkRgba('bevel'), plane: mkRgba('plane') } };
  cache.set(device, found); return found;
}

/** Contour after spread or choke, as shapeAlpha() builds it, then gloss and gradient tables. */
function tables(contour: ContourId, spreadPercent: number, glossId: ContourId | null, gradient: GradientDef | null): Float32Array {
  const t = new Float32Array(2304 + 1024), s = Math.min(.99, Math.max(0, spreadPercent / 100)), k = 1 / (1 - s), f = contourOf(contour);
  for (let i = 0; i < 256; i++) t[i] = s <= 0 && contour === 'linear' ? i / 255 : Math.round(f(Math.min(1, i / 255 * k)) * 255) / 255;
  if (glossId) { const g = contourOf(glossId); for (let i = 0; i < 1024; i++) t[256 + i] = g(i / 1023); }
  for (let i = 0; i < 1024; i++) t[1280 + i] = f(i / 1023);
  // tintGradient: the opaque end is the gradient's start.
  if (gradient) for (let i = 0; i < 256; i++) { const c = sampleGradient(gradient, 1 - i / 255); t.set([c[0] / 255, c[1] / 255, c[2] / 255, c[3] / 255], 2304 + i * 4); }
  return t;
}

/** Where the light is, as the offset a shadow is cast along: castOffset(). */
function cast(angleDeg: number, distance: number): [number, number] { const a = angleDeg * Math.PI / 180; return [Math.round(-Math.cos(a) * distance), Math.round(Math.sin(a) * distance)]; }

/**
 * The planes of `effects` (the dialog's list, top first) for the shape `raw`.
 * `overlay` makes the plane of a colour, gradient or pattern overlay in the
 * caller's main pipeline; its textures belong to the caller (owned false).
 * Dispose only after the submitted commands complete.
 */
export function stylePlanes(device: GPUDevice, encoder: GPUCommandEncoder, arena: Arena, raw: GPUTexture, effects: readonly Effect[], k: number, light: GlobalLight,
  overlay: (e: Effect) => GPUTexture,
  sdfCache?: { get(): GPUTexture | null; put(tex: GPUTexture): void }): { below: GpuPlane[]; inner: GpuPlane[]; above: GpuPlane[]; foreign: Set<GPUTexture>; dispose(): void } {
  const P = pipelines(device), owned: GPUTexture[] = [], buffers: GPUBuffer[] = [], helpers: { dispose(): void }[] = [], foreign = new Set<GPUTexture>();
  const w = raw.width, h = raw.height, empty = emptyTexture1x1(device);
  const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC;
  const target = (format: 'r32float' | 'rgba8unorm') => { const t = acquirePooledTexture(device, w, h, format, usage); owned.push(t); return t; };
  // One storage buffer per table actually used; passes without one share an empty buffer.
  const tableBuffers = new Map<Float32Array, GPUBufferBinding>(), noTable = new Float32Array(4);
  const tableBuffer = (t: Float32Array): GPUBufferBinding => { let b = tableBuffers.get(t); if (!b) { b = arena.alloc(t); tableBuffers.set(t, b); } return b; };
  const makeUniform = (o: { color?: string; color2?: string; f?: number[]; light?: number[]; delta?: [number, number]; axis?: [number, number]; op?: number; flags?: number; radius?: number }): GPUBufferBinding => {
    const data = new ArrayBuffer(96), f = new Float32Array(data), i = new Int32Array(data), u = new Uint32Array(data);
    const c = o.color ? hexToRgb(o.color) : [0, 0, 0]; f.set([c[0]! / 255, c[1]! / 255, c[2]! / 255, 1], 0);
    f.set(o.f ?? [0, 0, 0, 0], 4); f.set(o.light ?? [0, 0, 0, 0], 8);
    i.set(o.delta ?? [0, 0], 12); i.set(o.axis ?? [0, 0], 14); u[16] = o.op ?? 0; u[17] = o.flags ?? 0; i[18] = o.radius ?? 0;
    const c2 = o.color2 ? hexToRgb(o.color2) : [0, 0, 0]; f.set([c2[0]! / 255, c2[1]! / 255, c2[2]! / 255, 1], 20);
    return arena.alloc(new Uint8Array(data));
  };
  const run = (entry: keyof Pipelines['entry'], o: { a?: GPUTexture; b?: GPUTexture; out?: GPUTexture; color?: string; f?: number[]; light?: number[]; delta?: [number, number]; axis?: [number, number]; op?: number; flags?: number; radius?: number; table?: Float32Array }): GPUTexture => {
    const isRgba = entry === 'bevel' || entry === 'plane';
    const out = o.out ?? target(isRgba ? 'rgba8unorm' : 'r32float');
    const uniform = makeUniform(o);
    const storage = tableBuffer(o.table ?? noTable);
    const group = device.createBindGroup({ layout: isRgba ? P.rgbaLayout : P.scalarLayout, entries: [{ binding: 0, resource: viewOf(raw) }, { binding: 1, resource: viewOf(o.a ?? empty) }, { binding: 2, resource: viewOf(o.b ?? empty) }, { binding: 3, resource: viewOf(out) }, { binding: 4, resource: uniform }, { binding: 5, resource: storage }] });
    const pass = encoder.beginComputePass(); pass.setPipeline(P.entry[entry]); pass.setBindGroup(0, group); pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8)); pass.end(); return out;
  };
  const runDualBevel = (o: { a: GPUTexture; color: string; color2: string; f: number[]; light: number[]; flags: number; table: Float32Array }): [GPUTexture, GPUTexture] => {
    const hi = target('rgba8unorm'), sh = target('rgba8unorm');
    const uniform = makeUniform(o);
    const storage = tableBuffer(o.table);
    const group = device.createBindGroup({ layout: P.dualBevelLayout, entries: [
      { binding: 0, resource: viewOf(raw) }, { binding: 1, resource: viewOf(o.a) }, { binding: 2, resource: viewOf(empty) },
      { binding: 3, resource: viewOf(hi) }, { binding: 4, resource: uniform }, { binding: 5, resource: storage }, { binding: 6, resource: viewOf(sh) },
    ] });
    const pass = encoder.beginComputePass(); pass.setPipeline(P.bevelDual); pass.setBindGroup(0, group); pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8)); pass.end();
    return [hi, sh];
  };
  // 2.5: Share one Gaussian blur across shadow, outer glow, satin, inner glow/shadow with the same source & sigma.
  const blurCache = new Map<GPUTexture, Map<number, GPUTexture>>();
  const gaussian = (source: GPUTexture, sigma: number): GPUTexture => {
    const key = Math.round(sigma * 1000);
    let byS = blurCache.get(source);
    const hit = byS?.get(key);
    if (hit) return hit;
    const g = gaussianAlpha(device, encoder, source, sigma, arena);
    helpers.push(g);
    if (!byS) blurCache.set(source, byS = new Map());
    byS.set(key, g.texture);
    return g.texture;
  };
  // 2.6: Reuse persistent signed distance field per layer when pixels haven't changed.
  let distance: GPUTexture | null = sdfCache?.get() ?? null;
  const sd = (): GPUTexture => {
    if (!distance) {
      const d = signedDistanceAlpha(device, encoder, raw, arena);
      if (sdfCache) {
        // Store persistent SDF in r32float (4 B/px instead of 16 B/px rgba32float — 4x VRAM savings).
        const kept = createTexture(device, { size: [w, h], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING });
        run('copyR', { a: d.texture, out: kept });
        sdfCache.put(kept);
        helpers.push(d);
        distance = kept;
      } else {
        helpers.push(d);
        distance = d.texture;
      }
    }
    return distance;
  };
  // Ping-pong 2 pooled r32float textures across all box blur passes (instead of keeping 4–6 live).
  const boxes = (source: GPUTexture, r: number, pairs: number): GPUTexture => {
    const ping = target('r32float'), pong = target('r32float');
    let t = source;
    for (let n = 0; n < pairs; n++) {
      run('box', { a: t, out: ping, axis: [1, 0], radius: r });
      run('box', { a: ping, out: pong, axis: [0, 1], radius: r });
      t = pong;
    }
    return t;
  };
  /** maps.blur: three box passes each way, a third of the size each. */
  const blur3 = (source: GPUTexture, size: number): GPUTexture => { const r = Math.round(size / 3); if (r < 1) return size >= 1 ? boxes(source, 1, 1) : source; return boxes(source, r, 3); };
  const sigma = (size: number) => size * k / 3, mode = (blend: string) => BLEND_MODES.indexOf(blend as never);
  const below: GpuPlane[] = [], inner: GpuPlane[] = [], above: GpuPlane[] = [], outside: GpuPlane[] = [];
  for (const e of [...effects].reverse()) switch (e.kind) {
    case 'dropShadow': {
      const delta = cast(e.useGlobalLight ? light.angle : e.angle, e.distance * k);
      below.push({ texture: run('plane', { op: 1, a: gaussian(raw, sigma(e.size)), delta, flags: e.knockout ? 1 : 0, color: e.color, table: tables(e.contour, e.spread, null, null) }), blend: mode(e.blend), alpha: e.opacity });
      break;
    }
    case 'outerGlow': {
      const precise = e.technique === 'precise', table = tables(e.contour, e.spread, null, e.fill === 'gradient' ? e.gradient : null);
      below.push({ texture: run('plane', { op: precise ? 3 : 2, a: precise ? sd() : gaussian(raw, sigma(e.size)), f: [Math.max(.5, e.size * k), 0, 0, 0], flags: e.fill === 'gradient' ? 4 : 0, color: e.color, table }), blend: mode(e.blend), alpha: e.opacity });
      break;
    }
    case 'colorOverlay': case 'gradientOverlay': case 'patternOverlay': {
      const t = overlay(e); foreign.add(t); inner.push({ texture: t, blend: mode(e.blend), alpha: 1 }); break;
    }
    case 'satin': {
      const delta = cast(e.angle, e.distance * k * .5);
      inner.push({ texture: run('plane', { op: 4, a: gaussian(raw, sigma(e.size)), delta, flags: e.invert ? 2 : 0, color: e.color, table: tables(e.contour, 0, null, null) }), blend: mode(e.blend), alpha: e.opacity });
      break;
    }
    case 'innerGlow': {
      const precise = e.technique === 'precise', table = tables(e.contour, e.choke, null, e.fill === 'gradient' ? e.gradient : null);
      const flags = (e.fill === 'gradient' ? 4 : 0) | (e.source === 'center' ? 32 : 0);
      inner.push({ texture: run('plane', { op: precise ? 6 : 5, a: precise ? sd() : gaussian(run('hole', {}), sigma(e.size)), b: precise ? undefined : gaussian(raw, sigma(e.size)), f: [Math.max(.5, e.size * k), 0, 0, 0], flags, color: e.color, table }), blend: mode(e.blend), alpha: e.opacity });
      break;
    }
    case 'innerShadow': {
      const delta = cast(e.useGlobalLight ? light.angle : e.angle, e.distance * k);
      inner.push({ texture: run('plane', { op: 7, a: gaussian(run('hole', { delta }), sigma(e.size)), b: gaussian(raw, sigma(e.size)), color: e.color, table: tables(e.contour, e.choke, null, null) }), blend: mode(e.blend), alpha: e.opacity });
      break;
    }
    case 'stroke': {
      if (e.size <= 0 || e.paint.type !== 'color') break;
      const flags = e.position === 'outside' ? 1 : e.position === 'inside' ? 2 : 0;
      const plane = { texture: run('plane', { op: 8, a: sd(), f: [e.size * k, 0, 0, 0], flags, color: e.paint.color }), blend: e.position === 'outside' ? DESTINATION_OVER : mode(e.blend), alpha: e.opacity };
      if (e.position === 'outside') outside.unshift(plane); else inner.push(plane);
      break;
    }
    case 'bevelEmboss': {
      const size = Math.max(1, e.size * k), emboss = e.style === 'emboss' || e.style === 'pillow', width = emboss ? Math.ceil(size / 2) : size, smooth = e.technique === 'smooth';
      const depth = e.depth / 100 * (smooth ? width : size / 2) * (e.direction === 'up' ? 1 : -1);
      const soft = e.technique === 'chiselSoft', profile = tables(e.contour, 0, e.gloss, null);
      let hmap = smooth ? boxes(run('seed', {}), Math.max(1, Math.round(width / 2)), 2)
        : run('height', { a: sd(), f: [size, width, 0, 0], op: e.style === 'outer' ? 1 : emboss ? 2 : 0, flags: soft ? 1 : 0, table: profile });
      if (smooth && e.contour !== 'linear') hmap = run('height', { a: hmap, op: 3, table: profile });
      if (!smooth && soft && emboss) hmap = boxes(hmap, Math.max(1, Math.round(size / 8)), 2);
      if (e.soften >= 1) hmap = blur3(hmap, e.soften * k);
      const angle = (e.useGlobalLight ? light.angle : e.angle) * Math.PI / 180, alt = Math.max(0, Math.min(90, e.useGlobalLight ? light.altitude : e.altitude)) * Math.PI / 180;
      const lit = [Math.cos(angle) * Math.cos(alt), -Math.sin(angle) * Math.cos(alt), Math.sin(alt), 0], table = tables('linear', 0, e.gloss, null);
      const reachPast = emboss || (e.style === 'outer' && !smooth);
      const shade = (dep: number, outer: boolean, list: GpuPlane[]) => {
        const hasHi = e.highlightOpacity > 0, hasSh = e.shadowOpacity > 0;
        if (!hasHi && !hasSh) return;
        const baseFlags = (outer ? 8 : 0) | (reachPast ? 32 : 0);
        if (hasHi && hasSh) {
          const [hiTex, shTex] = runDualBevel({ a: hmap, f: [0, 0, dep, 0], light: lit, flags: baseFlags, color: e.highlightColor, color2: e.shadowColor, table });
          list.push({ texture: hiTex, blend: mode(e.highlightBlend), alpha: e.highlightOpacity });
          list.push({ texture: shTex, blend: mode(e.shadowBlend), alpha: e.shadowOpacity });
          return;
        }
        const shadow = hasSh;
        list.push({
          texture: run('bevel', { a: hmap, f: [0, 0, dep, 0], light: lit, flags: baseFlags | (shadow ? 16 : 0), color: shadow ? e.shadowColor : e.highlightColor, table }),
          blend: mode(shadow ? e.shadowBlend : e.highlightBlend),
          alpha: shadow ? e.shadowOpacity : e.highlightOpacity,
        });
      };
      if (e.style !== 'outer') shade(depth, false, inner);
      if (e.style !== 'inner') shade(e.style === 'pillow' ? -depth : depth, true, above);
      break;
    }
  }
  inner.push(...outside);
  let disposed = false;
  return { below, inner, above, foreign, dispose() { if (disposed) return; disposed = true; for (const x of helpers) x.dispose(); for (const t of owned) releasePooledTexture(device, t); for (const b of buffers) b.destroy(); } };
}

/** Effects this engine draws exactly as the CPU does; anything else stays a CPU tile. */
export function gpuEffect(e: Effect): boolean {
  switch (e.kind) {
    case 'dropShadow': case 'innerShadow': case 'satin': case 'colorOverlay': return true;
    // Chiseled and outer/emboss bevels diverge from the CPU at reduced view
    // scales; use the CPU until the shader matches their profiles there.
    case 'bevelEmboss': return e.style === 'inner' && e.technique === 'smooth' && e.contour === 'linear' && e.gloss === 'linear';
    case 'outerGlow': case 'innerGlow': return e.fill === 'color' || e.gradient.stops.length >= 1;
    case 'stroke': return e.paint.type === 'color';
    // Laid over the content box: a group's is measured by GPUCompositor.groupBoxes.
    case 'gradientOverlay': return e.gradient.stops.length >= 2 && e.gradient.stops.length <= 64 && e.gradient.stops.every((s, i, a) => s.opacity === 1 && s.at >= 0 && s.at <= 1 && (i === 0 || s.at > a[i - 1]!.at));
    case 'patternOverlay': return e.scale >= 5 && e.scale <= 800;
    default: return false;
  }
}
