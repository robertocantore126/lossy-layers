import { getFilter } from '../filters/registry';
import { ctx2d, newCanvas } from '../core/canvas';
import blend from './blend.wgsl?raw';
import { Pages } from './pages';
import { gaussianAlpha } from './alphaEffects';
import { signedDistanceAlpha } from './distance';
import { patternTile } from '../effects/patterns';
import { BLEND_MODES, type DocState, type Layer } from '../core/types';
import { groupMasked } from '../core/layerTree';
import { DEFAULT_LIGHT, liveEffects, styleIsActive } from '../effects/style';
import { exactBounds } from '../effects/render';
import { rect, intersect, union, roundOut, type Rect } from '../core/rect';
import { contentBounds } from '../core/canvas';
import { styleReach } from '../effects/render';
import { TiledSurface, type Tile } from '../core/tiles/surface';
import { contentRef, hexToRgb } from '../core/canvas';
import { tracer } from '../core/trace';

const shader = `${blend}
struct Params { origin:vec2f, scale:f32, opacity:f32, placement:vec2f, layerScale:f32, mode:u32, dims:vec2u, cols:u32, mask:u32, tableSize:u32, sourceMode:u32, pad:vec2u, adjust:vec4f, gradientFrom:vec4f, gradientTo:vec4f, native:vec4f, fills:vec4u }
@group(0) @binding(0) var backdrop:texture_2d<f32>;
@group(0) @binding(1) var atlas:texture_2d_array<f32>;
@group(0) @binding(2) var<storage,read> table:array<vec4u>;
@group(0) @binding(3) var<uniform> p:Params;
@group(0) @binding(4) var sourceImage:texture_2d<f32>;
@group(0) @binding(5) var shape:texture_2d<f32>;
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {let xy=vec2f(f32((i<<1u)&2u),f32(i&2u));return vec4f(xy*2.-1.,0.,1.);}
fn lookup(index:u32,mask:bool)->u32 {
 let key=index+1u;var slot=(key*2654435761u)&(p.tableSize-1u);let offset=select(0u,p.tableSize,mask);
 for(var i=0u;i<p.tableSize;i++){let entry=table[offset+slot];if(entry.x==key){return entry.y;}if(entry.x==0u){break;}slot=(slot+1u)&(p.tableSize-1u);}return 0u;
}
fn samplePixel(q:vec2i,mask:bool)->vec4f {
 if(any(q<vec2i(0))||any(q>=vec2i(p.dims))){return vec4f(0.);}
 let cell=vec2u(q)/256u;let page=lookup(cell.y*p.cols+cell.x,mask);if(page==0u){let color=unpack4x8unorm(select(p.fills.x,p.fills.y,mask));return vec4f(color.rgb*color.a,color.a);}
 return textureLoad(atlas,q%256,i32(page-1u),0);
}
fn pixels(q:vec2f,mask:bool)->vec4f {
 let a=vec2i(floor(q));let f=fract(q);return mix(mix(samplePixel(a,mask),samplePixel(a+vec2i(1,0),mask),f.x),mix(samplePixel(a+vec2i(0,1),mask),samplePixel(a+vec2i(1,1),mask),f.x),f.y);
}
fn patternPixel(start:u32,q:vec2i)->vec4f {let xy=((q%32)+32)%32;return unpack4x8unorm(table[start+u32(xy.y*32+xy.x)].x);}
fn patternColor(start:u32,q:vec2f)->vec4f {let xy=vec2i(floor(q));let f=fract(q);return mix(mix(patternPixel(start,xy),patternPixel(start,xy+vec2i(1,0)),f.x),mix(patternPixel(start,xy+vec2i(0,1)),patternPixel(start,xy+vec2i(1,1)),f.x),f.y);}
fn gradientColor(start:u32,count:u32,t:f32)->vec4f {
 let x=clamp(t,0.,1.);var i=0u;
 for(var n=0u;n+1u<count;n++){if(bitcast<f32>(table[start+n+1u].y)<x){i=n+1u;}else{break;}}
 let a=table[start+i];let b=table[start+min(i+1u,count-1u)];let lo=bitcast<f32>(a.y);let hi=bitcast<f32>(b.y);
 var k=select(1.,0.,x<lo);if(hi-lo>.000001){k=clamp((x-lo)/(hi-lo),0.,1.);}
 let ca=vec4f(unpack4x8unorm(a.x).rgb,bitcast<f32>(a.z));let cb=vec4f(unpack4x8unorm(b.x).rgb,bitcast<f32>(b.z));return mix(ca,cb,k);
}
fn hueValue(p:f32,q:f32,t0:f32)->f32 {let t=fract(t0);if(t<1./6.){return p+(q-p)*6.*t;}if(t<.5){return q;}if(t<2./3.){return p+(q-p)*(2./3.-t)*6.;}return p;}
fn adjustment(input:vec3f)->vec3f {
 var c=input;
 if(p.pad.x==4u){c=clamp(c*p.native.x,vec3f(0.),vec3f(1.));c=clamp((c-vec3f(.5))*p.native.y+vec3f(.5),vec3f(0.),vec3f(1.));let l=vec3f(dot(c,vec3f(.213,.715,.072)));c=clamp(l+(c-l)*p.native.z,vec3f(0.),vec3f(1.));let co=cos(p.native.w);let si=sin(p.native.w);return vec3f(dot(c,vec3f(.213+.787*co-.213*si,.715-.715*co-.715*si,.072-.072*co+.928*si)),dot(c,vec3f(.213-.213*co+.143*si,.715+.285*co+.140*si,.072-.072*co-.283*si)),dot(c,vec3f(.213-.213*co-.787*si,.715-.715*co+.715*si,.072+.928*co+.072*si)));}

 if(p.pad.x==0u){let r=table[2u*p.tableSize+u32(round(c.r*255.))].r;let g=table[2u*p.tableSize+u32(round(c.g*255.))].g;let b=table[2u*p.tableSize+u32(round(c.b*255.))].b;return vec3f(f32(r),f32(g),f32(b))/255.;}
 if(p.pad.x==1u){return vec3f(select(0.,1.,dot(c,vec3f(.299,.587,.114))*255.>=p.gradientTo.w));}
 if(p.pad.x==3u){return mix(c,mix(p.gradientFrom.rgb,p.gradientTo.rgb,dot(c,vec3f(.299,.587,.114))),p.gradientFrom.w);}
 let mx=max(c.r,max(c.g,c.b));let mn=min(c.r,min(c.g,c.b));let d=mx-mn;var l=(mx+mn)*.5;var s=0.;var h=0.;
 if(d>0.){s=select(d/(mx+mn),d/(2.-mx-mn),l>.5);if(mx==c.r){h=(c.g-c.b)/d+select(0.,6.,c.g<c.b);}else if(mx==c.g){h=(c.b-c.r)/d+2.;}else{h=(c.r-c.g)/d+4.;}h/=6.;}
 if(p.adjust.w>0.){h=fract(p.adjust.x);s=clamp(.25+p.adjust.y*.75,0.,1.);}else{h=fract(h+p.adjust.x);s=select(s*(1.+p.adjust.y),s+(1.-s)*p.adjust.y*s,p.adjust.y>=0.);}
 l=select(l*(1.+p.adjust.z),l+(1.-l)*p.adjust.z,p.adjust.z>=0.);s=clamp(s,0.,1.);l=clamp(l,0.,1.);let q=select(l+s-l*s,l*(1.+s),l<.5);let k=2.*l-q;if(s<=0.){return vec3f(l);}return vec3f(hueValue(k,q,h+1./3.),hueValue(k,q,h),hueValue(k,q,h-1./3.));
}
@fragment fn fragment(@builtin(position) pos:vec4f)->@location(0) vec4f {
 let ip=vec2i(pos.xy);let b=textureLoad(backdrop,ip,0);var s:vec4f;
 if(p.sourceMode==2u){let q=(p.origin+pos.xy/p.scale-p.placement)/p.layerScale-vec2f(.5);let bc=b.rgb/max(b.a,.000001);var a=round(clamp(adjustment(bc),vec3f(0.),vec3f(1.))*255.)/255.;if(p.mode==12u){a=min(vec3f(1.),bc+a);}else{a=blend(bc,a,p.mode);}var k=p.opacity;if(p.mask==1u){k*=pixels(q,true).a;}return vec4f(mix(bc,a,k)*b.a,b.a);}
 if(p.sourceMode==1u){s=textureLoad(sourceImage,ip,0);if(p.mask==1u){let q=(p.origin+pos.xy/p.scale-p.placement)/p.layerScale-vec2f(.5);s*=pixels(q,true).a;}}else{let q=(p.origin+pos.xy/p.scale-p.placement)/p.layerScale-vec2f(.5);s=pixels(q,false);if(p.mask==1u){s*=pixels(q,true).a;}}
 if(p.mask==2u){s*=textureLoad(shape,ip,0).a;}
 let alpha=s.a;s*=bitcast<f32>(p.fills.z);
 for(var i=0u;i<p.pad.y;i++) {
  let offset=2u*p.tableSize+256u+i*3u;let fx=table[offset];var c=unpack4x8unorm(fx.x);var opacity=1.;
  if(fx.z==4u){let box=bitcast<vec4f>(table[offset+1u]);let setting=bitcast<vec4f>(table[offset+2u]);let q=((p.origin+pos.xy/p.scale-p.placement)/p.layerScale-box.xy)/setting.x-vec2f(.5);c=patternColor(fx.w,q);opacity=setting.w;}else if(fx.z>0u){let box=bitcast<vec4f>(table[offset+1u]);let setting=bitcast<vec4f>(table[offset+2u]);let q=(p.origin+pos.xy/p.scale-p.placement)/p.layerScale;let delta=q-(box.xy+box.zw*.5);let axis=vec2f(cos(setting.x),-sin(setting.x));let half=max(.000001,dot(abs(box.zw*axis),vec2f(.5))*setting.y);var t=.5+dot(delta,axis)/(2.*half);if(fx.z==2u){t=length(delta)/(length(box.zw)*.5*setting.y);}if(fx.z==3u){t=abs(2.*t-1.);}if(fx.z==5u){t=fract((atan2(delta.y,delta.x)+setting.x)/6.28318530718);}if(fx.z==6u){let d=delta-vec2f(.5);let r=max(1.,max(box.z,box.w)*.5*setting.y);t=min(1.,(abs(d.x*cos(setting.x)-d.y*sin(setting.x))+abs(d.x*sin(setting.x)+d.y*cos(setting.x)))/r);t=round(t*255.)/255.;}if(setting.z>0.){t=1.-t;}c=gradientColor(fx.w,fx.x,t);opacity=setting.w;}
  s=over(s,vec4f(c.rgb*c.a*alpha,c.a*alpha)*opacity,fx.y);
 }
 return over(b,s*p.opacity,p.mode);
}`;
// Canvas blurredCopy retains its blur filter during knockout: subtract the
// unshifted blurred shape, rather than the unblurred alpha.
const outerShader = `${blend}
struct Settings { color:vec4f, delta:vec2i, spread:f32, knockout:f32, mode:vec4u }
@group(0) @binding(0) var back:texture_2d<f32>;
@group(0) @binding(1) var blurred:texture_2d<f32>;
@group(0) @binding(2) var shape:texture_2d<f32>;
@group(0) @binding(3) var<uniform> p:Settings;
@vertex fn vertex(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{let q=vec2f(f32((i<<1u)&2u),f32(i&2u));return vec4f(q*2.-1.,0.,1.);}
@fragment fn fragment(@builtin(position)pos:vec4f)->@location(0)vec4f{
 let ip=vec2i(pos.xy);let q=ip-p.delta;var a=0.;if(all(q>=vec2i(0))&&all(q<vec2i(textureDimensions(blurred)))){a=textureLoad(blurred,q,0).a;}
 a=round(clamp(a,0.,1.)*255.)/255.;a=round(min(1.,a/(1.-min(.99,p.spread)))*255.)/255.;
 let knockout=select(textureLoad(blurred,ip,0).a,textureLoad(shape,ip,0).a,p.mode.y==1u);a=round(a*(1.-p.knockout*round(knockout*255.)/255.)*255.)/255.;a*=p.color.a;
 return over(textureLoad(back,ip,0),vec4f(p.color.rgb*a,a),p.mode.x);
}`;
const strokeShader = `${blend}
struct Settings { color:vec4f, setting:vec4f }
@group(0) @binding(0) var shape:texture_2d<f32>;
@group(0) @binding(1) var distance:texture_2d<f32>;
@group(0) @binding(2) var<uniform> p:Settings;
@vertex fn vertex(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{let q=vec2f(f32((i<<1u)&2u),f32(i&2u));return vec4f(q*2.-1.,0.,1.);}
@fragment fn fragment(@builtin(position)pos:vec4f)->@location(0)vec4f{
 let ip=vec2i(pos.xy);let sd=textureLoad(distance,ip,0);let s=sd.r;var v=0.;
 if(p.setting.z==0.){v=select(p.setting.x-s,0.,s<-.499);}else if(p.setting.z==1.){v=min(p.setting.x+s,sd.g);}else{v=p.setting.x*.5-abs(s)+.5;}
 var a=clamp(v,0.,1.);if(a>0.&&a<1.){a=round(a*255.+.5)/255.;}a*=p.color.a;
 let body=textureLoad(shape,ip,0)*p.setting.y;let stroke=vec4f(p.color.rgb*a,a);
 if(p.setting.z==0.){return body+stroke*(1.-body.a);}return over(body,stroke,u32(p.setting.w));
}`;
const innerGlowShader = `${blend}
struct Settings { color:vec4f, setting:vec4f }
@group(0) @binding(0) var shape:texture_2d<f32>;
@group(0) @binding(1) var blurred:texture_2d<f32>;
@group(0) @binding(2) var<uniform> p:Settings;
@vertex fn vertex(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{let q=vec2f(f32((i<<1u)&2u),f32(i&2u));return vec4f(q*2.-1.,0.,1.);}
@fragment fn fragment(@builtin(position)pos:vec4f)->@location(0)vec4f{
 let ip=vec2i(pos.xy);let raw=textureLoad(shape,ip,0);let blur=round(textureLoad(blurred,ip,0).a*255.)/255.;
 let alpha=round(select((1.-blur)*blur,blur*raw.a,p.setting.x>0.)*255.)/255.*p.color.a;
 return over(raw*p.setting.y,vec4f(p.color.rgb*alpha,alpha),u32(p.setting.z));
}`;
const display = `@group(0) @binding(0) var image:texture_2d<f32>;
@vertex fn vertex(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{let p=vec2f(f32((i<<1u)&2u),f32(i&2u));return vec4f(p*2.-1.,0.,1.);}
@fragment fn fragment(@builtin(position)p:vec4f)->@location(0)vec4f{return textureLoad(image,vec2i(p.xy),0);}`;
const effectPipelines=new WeakMap<GPUDevice,Map<string,GPURenderPipeline>>();
function effectPipeline(device:GPUDevice,code:string,format:GPUTextureFormat):GPURenderPipeline {
  let cache=effectPipelines.get(device);if(!cache){cache=new Map();effectPipelines.set(device,cache);}
  const key=format+code;let pipeline=cache.get(key);if(!pipeline){const module=device.createShaderModule({code});pipeline=device.createRenderPipeline({layout:'auto',vertex:{module,entryPoint:'vertex'},fragment:{module,entryPoint:'fragment',targets:[{format}]}});cache.set(key,pipeline);}return pipeline;
}
const patternBytes=new WeakMap<HTMLCanvasElement,Uint8ClampedArray>();
// Read once: repeated readbacks can demote the shared Canvas pattern to
// software and change its subpixel sampling in the CPU reference renderer.
function patternData(tile:HTMLCanvasElement):Uint8ClampedArray {let pixels=patternBytes.get(tile);if(!pixels){pixels=ctx2d(tile).getImageData(0,0,32,32).data;patternBytes.set(tile,pixels);}return pixels;}
const boxes = new WeakMap<HTMLCanvasElement, { id:number; box:{x0:number;y0:number;x1:number;y1:number}|null }>();
function pixelBox(canvas: HTMLCanvasElement) { const id=contentRef(canvas).id, cached=boxes.get(canvas); if(cached?.id===id)return cached.box; const box=exactBounds(ctx2d(canvas).getImageData(0,0,canvas.width,canvas.height).data,canvas.width,canvas.height); boxes.set(canvas,{id,box}); return box; }
const sources = new WeakMap<HTMLCanvasElement, { id: number; surface: TiledSurface }>();
function surfaceOf(layer: Layer, mask = false): TiledSurface | undefined {
  if (mask ? layer.maskSurface : layer.surface) return mask ? layer.maskSurface : layer.surface;
  const canvas = mask ? layer.mask : layer.canvas; if (!canvas) return;
  const id = contentRef(canvas).id, cached = sources.get(canvas); if (cached?.id === id) return cached.surface;
  const surface = TiledSurface.fromCanvas(canvas); sources.set(canvas, { id, surface }); return surface;
}
function childMap(doc:DocState):Map<number|null,Layer[]> { const map=new Map<number|null,Layer[]>();for(const l of doc.layers){const parent=l.parent??null,list=map.get(parent);if(list)list.push(l);else map.set(parent,[l]);}return map; }
/** Reject unsupported effects only when they can reach this cell. Bounds stay
 * conservative: a backdrop adjustment makes its ancestor unbounded, and a
 * styled ancestor keeps the complete subtree as its effect input. */
function tileScene(doc: DocState, area: Rect): DocState {
  const index=childMap(doc),items=(id:number|null)=>index.get(id)??[];
  const reaches=new Map<number,Rect|null|undefined>(), clipRelated=new Set<number>();
  for(const parent of [null,...doc.layers.filter(l=>l.kind==='group').map(l=>l.id)]){let base:Layer|undefined;for(const l of items(parent)){if(!l.clip)base=l;else if(base){clipRelated.add(base.id);clipRelated.add(l.id);}}}
  const reach=(l:Layer,depth=0):Rect|null|undefined=>{
    if(reaches.has(l.id))return reaches.get(l.id);
    if(depth>64||l.kind==='adjustment'||clipRelated.has(l.id))return undefined;
    if(!l.visible||l.opacity<=0)return null;
    let box:Rect|null=null;
    if(l.kind==='group'){
      for(const c of items(l.id)){const r=reach(c,depth+1);if(r===undefined){reaches.set(l.id,undefined);return undefined;}if(r)box=box?union(box,r):r;}
    }else{const b=l.surface?l.surface.bounds():contentBounds(l.canvas);if(b)box=rect(l.x+b.x*l.scale,l.y+b.y*l.scale,b.w*l.scale,b.h*l.scale);}
    if(box)box=roundOut(box,styleIsActive(l.styles)?styleReach(l.styles)+3:2);
    reaches.set(l.id,box);return box;
  };
  const keep=new Set<number>();
  const subtree=(id:number,depth=0)=>{if(depth>64)return;for(const c of items(id)){keep.add(c.id);if(c.kind==='group')subtree(c.id,depth+1);}};
  const walk=(parent:number|null,depth=0)=>{if(depth>64)return;for(const l of items(parent)){if(!l.visible||l.opacity<=0)continue;const r=reach(l);if(r===null||r&&!intersect(r,area))continue;keep.add(l.id);if(l.kind==='group'){if(styleIsActive(l.styles))subtree(l.id);else walk(l.id,depth+1);}}};
  walk(null);return {...doc,layers:doc.layers.filter(l=>keep.has(l.id))};
}
export class GPUCompositor {
  private device: GPUDevice | null = null;
  private pages: Pages | null = null;
  private pipeline: GPURenderPipeline | null = null;
  private format: GPUTextureFormat = 'rgba16float';
  private initialized: Promise<boolean> | null = null;
  private busy = false;
  private tileBusy = false;
  lastError = '';
  private readable: GPUTexture | null = null;
  readonly canvas = document.createElement('canvas');
  private context: GPUCanvasContext | null = null;
  get pageCount(): number { return this.pages?.count ?? 0; }
  async initialize(): Promise<boolean> {
    return this.initialized ??= (async () => {
      if (!navigator.gpu) return false;
      const adapter = await navigator.gpu.requestAdapter(); if (!adapter) return false;
      const device = await adapter.requestDevice({ requiredFeatures: adapter.features.has('shader-f16') ? ['shader-f16'] : [] });
      device.addEventListener('uncapturederror', event => { this.lastError = event.error.message; });
      this.device = device; this.format = device.features.has('shader-f16') ? 'rgba16float' : 'rgba32float'; this.pages = new Pages(device);
      this.pipeline = device.createRenderPipeline({ layout: 'auto', vertex: { module: device.createShaderModule({ code: shader }), entryPoint: 'vertex' }, fragment: { module: device.createShaderModule({ code: shader }), entryPoint: 'fragment', targets: [{ format: this.format }] }, primitive: { topology: 'triangle-list' } });
      this.context = this.canvas.getContext('webgpu'); if (!this.context) return false;
      this.context.configure({ device, format: navigator.gpu.getPreferredCanvasFormat(), alphaMode: 'premultiplied', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
      void device.lost.then(() => { if (this.device !== device) return; this.readable?.destroy(); this.readable = null; this.pages?.destroy(); this.pages = null; this.device = null; this.initialized = null; globalThis.dispatchEvent(new Event('lossy-gpu-lost')); });
      return true;
    })().catch(() => false);
  }
  // Unknown effects remain a CPU tile: accepting a shader subset would silently lose pixels.
  supports(doc: DocState): boolean { return /^#[0-9a-f]{6}$/i.test(doc.matte) && doc.layers.every(l => (!styleIsActive(l.styles) || liveEffects(l.styles!).every(e => e.kind === 'colorOverlay' || e.kind==='patternOverlay' && l.kind!=='group' && l.scale===1 && e.scale>=5 && e.scale<=800 && (!l.surface || l.surface.width*l.surface.height<=1048576 && [...l.surface.tiles.values()].every(t=>!!t.hot)) && !(l.maskEnabled && (l.maskSurface || l.mask)) || e.kind==='innerGlow' && e.fill==='color' && e.technique==='softer' && e.contour==='linear' && e.choke===0 && e.size<=64 && l.scale===1 && liveEffects(l.styles!).length===1 || e.kind==='stroke' && e.paint.type==='color' && l.scale===1 && liveEffects(l.styles!).length===1 && e.size<=8 || (e.kind==='dropShadow' || e.kind==='outerGlow' && e.technique==='softer' && e.fill==='color') && l.scale===1 && e.contour==='linear' && e.spread===0 && (e.kind!=='dropShadow'||!e.knockout) && e.size<=64 || e.kind === 'gradientOverlay' && l.kind !== 'group' && (!l.surface || l.surface.width*l.surface.height<=1048576 && [...l.surface.tiles.values()].every(t=>!!t.hot)) && !(l.maskEnabled && (l.maskSurface || l.mask)) && ['linear','radial','reflected','angle','diamond'].includes(e.style) && e.gradient.stops.length>=2 && e.gradient.stops.length<=64 && e.gradient.stops.every((s,i,a)=>s.opacity===1&&s.at>=0&&s.at<=1&&(i===0||s.at>a[i-1]!.at)))) && (l.kind !== 'adjustment' || ['levels','levels-io','invert','posterize','threshold','hue-saturation','gradient-map'].includes(l.adjustment?.filterId ?? ''))); }
  async render(doc: DocState, view: { rect: Rect; scale: number }, readable = true): Promise<boolean> {
    // Claim the compositor before the first await: two renders interleaving their
    // page uploads hand two tiles the same atlas page.
    if (this.busy || !this.supports(doc) || view.scale!==1 && doc.layers.some(l=>styleIsActive(l.styles))) return false;
    this.busy = true;
    if (!await this.initialize() || !this.device || !this.pages || !this.pipeline || !this.context) { this.busy = false; return false; }
    this.lastError = ''; const end = tracer.begin('GPU compose', 'render');
    const device = this.device, pages = this.pages, textures: GPUTexture[] = [], buffers: GPUBuffer[] = [], effectsResources: {dispose():void}[] = [];
    try {
      this.canvas.width = Math.ceil(view.rect.w * view.scale); this.canvas.height = Math.ceil(view.rect.h * view.scale);
      const pad=Math.ceil(Math.max(0,...doc.layers.map(l=>styleIsActive(l.styles)?styleReach(l.styles):0))+3);
      const needed = new Map<number, Tile>();
      for (const layer of doc.layers) if (layer.visible) for (const mask of [false, true]) {
        if (mask && !layer.maskEnabled || !mask && (layer.kind === 'adjustment' || layer.kind === 'group')) continue;
        const surface = surfaceOf(layer, mask); if (!surface) continue;
        const area = rect((view.rect.x - layer.x) / layer.scale - pad - 1, (view.rect.y - layer.y) / layer.scale - pad - 1, view.rect.w / layer.scale + 2*pad + 2, view.rect.h / layer.scale + 2*pad + 2);
        for (const [, tile] of surface.entries(area)) needed.set(tile.id, tile);
      }
      pages.begin([...needed.values()]); const indices = new Map<number, number>();
      let uploads = 0;
      for (const tile of needed.values()) { indices.set(tile.id, await pages.page(tile)); if (++uploads % 32 === 0) await device.queue.onSubmittedWorkDone(); }
      // Bound external-image staging even when the scene contains thousands of tiles.
      if (uploads % 32) await device.queue.onSubmittedWorkDone();
      const atlas = pages.texture.createView({ dimension: '2d-array' });
      const output = this.context.getCurrentTexture();
      const displayPipeline = device.createRenderPipeline({ layout: 'auto', vertex: { module: device.createShaderModule({ code: display }), entryPoint: 'vertex' }, fragment: { module: device.createShaderModule({ code: display }), entryPoint: 'fragment', targets: [{ format: navigator.gpu.getPreferredCanvasFormat() }] } });
      const childIndex=childMap(doc);
      const encoder = device.createCommandEncoder(), freeTextures: GPUTexture[] = [], pinnedTextures = new Set<GPUTexture>();
      const releaseTexture = (texture: GPUTexture) => { if (!pinnedTextures.has(texture)) freeTextures.push(texture); };
      for (let cy = 0; cy < this.canvas.height; cy += 1024) for (let cx = 0; cx < this.canvas.width; cx += 1024) {
        const cellW = Math.min(1024, this.canvas.width - cx), cellH = Math.min(1024, this.canvas.height - cy), w=cellW+2*pad,h=cellH+2*pad;
        const texture = (): GPUTexture => { const reused = freeTextures.pop(); if (reused && reused.width === w && reused.height === h) return reused; if (reused) freeTextures.push(reused); const t = device.createTexture({ size: [w, h], format: this.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST }); textures.push(t); return t; };
        const clear = (color: GPUColor = [0, 0, 0, 0]): GPUTexture => { const t = texture(), pass = encoder.beginRenderPass({ colorAttachments: [{ view: t.createView(), clearValue: color, loadOp: 'clear', storeOp: 'store' }] }); pass.end(); return t; };
        const draw = (back: GPUTexture, layer: Layer | null, source?: GPUTexture, shape?: GPUTexture, opacity?: number, mode?: number, styled=true, resolved=false): GPUTexture => {
          const out = texture(), s = layer ? surfaceOf(layer) : undefined, m = !resolved && layer?.maskEnabled ? surfaceOf(layer, true) : undefined;
          let count = 1; while (count < Math.max(1, needed.size) * 4) count *= 2;
          const effects = styled && layer?.styles ? [...liveEffects(layer.styles)].reverse().filter(e=>e.kind==='colorOverlay'||e.kind==='gradientOverlay'||e.kind==='patternOverlay') : [];
          const table = new Uint32Array((count * 2 + 256 + effects.length * 3 + effects.reduce((n,e)=>n+(e.kind==='patternOverlay'?1024:e.kind==='gradientOverlay'?e.gradient.stops.length:0),0)) * 4), tf=new Float32Array(table.buffer);let tail=count*2+256+effects.length*3;
          const pack=(color:string,alpha:number)=>{const c=hexToRgb(color);return (c[0]|c[1]<<8|c[2]<<16|Math.round(alpha*255)<<24)>>>0;};
          for (let i=0;i<effects.length;i++) { const e=effects[i]!,offset=(count*2+256+i*3)*4; table[offset+1]=BLEND_MODES.indexOf('blend' in e?e.blend:'source-over');
            if(e.kind==='colorOverlay')table[offset]=pack(e.color,e.opacity);
            if(e.kind==='patternOverlay'&&layer){const tile=patternTile(e.pattern),pixels=patternData(tile),b=pixelBox(layer.canvas),start=tail;tail+=1024;table[offset+2]=4;table[offset+3]=start;tf.set([b?.x0??0,b?.y0??0,0,0],offset+4);tf[offset+8]=Math.max(.05,e.scale/100/layer.scale);tf[offset+11]=e.opacity;for(let n=0;n<1024;n++)table[(start+n)*4]=(pixels[n*4]!|pixels[n*4+1]!<<8|pixels[n*4+2]!<<16|pixels[n*4+3]!<<24)>>>0;}

            if(e.kind==='gradientOverlay'&&layer){const stops=e.gradient.stops,b=pixelBox(layer.canvas);table[offset]=stops.length;table[offset+2]=e.style==='radial'?2:e.style==='reflected'?3:e.style==='angle'?5:e.style==='diamond'?6:1;table[offset+3]=tail;for(const stop of stops){table[tail*4]=pack(stop.color,1);tf[tail*4+1]=stop.at;tf[tail*4+2]=stop.opacity;tail++;}tf.set([b?.x0??0,b?.y0??0,b?b.x1-b.x0:1,b?b.y1-b.y0:1],offset+4);tf.set([e.angle*Math.PI/180,Math.max(.01,e.scale/100),e.reverse?1:0,e.opacity],offset+8);}
          }
          for (const [surface, offset] of [[s, 0], [m, count]] as const) if (surface) for (const [key, tile] of surface.tiles) {
            const page = indices.get(tile.id); if (page === undefined) continue;
            let slot = Math.imul(key + 1, 2654435761) >>> 0 & count - 1;
            while (table[(offset + slot) * 4]) slot = slot + 1 & count - 1;
            table[(offset + slot) * 4] = key + 1; table[(offset + slot) * 4 + 1] = page + 1;
          }
          const adjustment = layer?.adjustment;
          if (adjustment && ['levels-io','invert','posterize'].includes(adjustment.filterId)) {
            const ramp = newCanvas(256, 1), c = ctx2d(ramp), image = c.createImageData(256,1);
            for(let i=0;i<256;i++) image.data.set([i,i,i,255],i*4); c.putImageData(image,0,0);
            const lut = ctx2d(getFilter(adjustment.filterId)!.apply(ramp,adjustment.values)).getImageData(0,0,256,1).data;
            for(let i=0;i<256*4;i++) table[count*8+i]=lut[i]!;
          }
          const storage = device.createBuffer({ size: table.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }); device.queue.writeBuffer(storage, 0, table); buffers.push(storage);
          const data = new ArrayBuffer(144), f = new Float32Array(data), u = new Uint32Array(data);
          f.set([view.rect.x + (cx-pad) / view.scale, view.rect.y + (cy-pad) / view.scale, view.scale, opacity ?? layer?.opacity ?? 1, layer?.x ?? 0, layer?.y ?? 0, layer?.scale ?? 1]);
          u[7] = mode ?? (layer ? BLEND_MODES.indexOf(layer.blend) : 0); u[8] = (layer?.kind === 'group' ? m : s)?.width ?? 1; u[9] = (layer?.kind === 'group' ? m : s)?.height ?? 1; u[10] = (layer?.kind === 'group' ? m : s)?.cols ?? 1; u[11] = shape ? 2 : m ? 1 : 0; u[12] = count; u[13] = adjustment ? 2 : source ? 1 : 0;u[32]=s?.fill??0;u[33]=m?.fill??0; f[34]=styled?(layer?.styles?.fillOpacity??1):1; u[15]=effects.length;
          if (adjustment) {
            u[14] = adjustment.filterId === 'levels' ? 4 : adjustment.filterId === 'threshold' ? 1 : adjustment.filterId === 'hue-saturation' ? 2 : adjustment.filterId === 'gradient-map' ? 3 : 0;
            const v=adjustment.values, n=(k:string,d:number)=>typeof v[k]==='number'?v[k] as number:d;
            f.set([n('hue',0)/360,n('sat',0)/100,n('light',0)/100,v['colorize']?1:0],16);
            const a=hexToRgb(String(v['from']??'#000000')),b=hexToRgb(String(v['to']??'#ffffff'));
            f.set([a[0]/255,a[1]/255,a[2]/255,n('mix',100)/100],20); f.set([b[0]/255,b[1]/255,b[2]/255,n('level',128)],24);f.set([n('brightness',100)/100,n('contrast',100)/100,n('saturate',100)/100,n('hue',0)*Math.PI/180],28);
          }
          const uniform = device.createBuffer({ size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }); device.queue.writeBuffer(uniform, 0, data); buffers.push(uniform);
          const group = device.createBindGroup({ layout: this.pipeline!.getBindGroupLayout(0), entries: [{ binding: 0, resource: back.createView() }, { binding: 1, resource: atlas }, { binding: 2, resource: { buffer: storage } }, { binding: 3, resource: { buffer: uniform } }, { binding: 4, resource: (source ?? back).createView() }, { binding: 5, resource: (shape ?? back).createView() }] });
          const pass = encoder.beginRenderPass({ colorAttachments: [{ view: out.createView(), loadOp: 'clear', storeOp: 'store' }] }); pass.setPipeline(this.pipeline!); pass.setBindGroup(0, group); pass.draw(3); pass.end(); releaseTexture(back); if (source && source !== back) releaseTexture(source); return out;
        };
        const outerPipeline=effectPipeline(device,outerShader,this.format);
        const outer=(back:GPUTexture,raw:GPUTexture,blurred:GPUTexture,e:Extract<ReturnType<typeof liveEffects>[number],{kind:'dropShadow'|'outerGlow'}>,opacity:number):GPUTexture=>{
          const output=texture(),data=new ArrayBuffer(48),f=new Float32Array(data),u=new Uint32Array(data),i=new Int32Array(data),color=hexToRgb(e.color);f.set([color[0]/255,color[1]/255,color[2]/255,e.opacity*opacity]);
          const angle=e.kind==='dropShadow'?(e.useGlobalLight?DEFAULT_LIGHT.angle:e.angle)*Math.PI/180:0,distance=e.kind==='dropShadow'?e.distance:0;i[4]=Math.round(-Math.cos(angle)*distance);i[5]=Math.round(Math.sin(angle)*distance);f[6]=e.spread/100;f[7]=e.kind==='dropShadow'&&e.knockout?1:0;u[8]=BLEND_MODES.indexOf(e.blend);
          const uniform=device.createBuffer({size:48,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});buffers.push(uniform);device.queue.writeBuffer(uniform,0,data);
          const group=device.createBindGroup({layout:outerPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:back.createView()},{binding:1,resource:blurred.createView()},{binding:2,resource:raw.createView()},{binding:3,resource:{buffer:uniform}}]});
          const pass=encoder.beginRenderPass({colorAttachments:[{view:output.createView(),loadOp:'clear',storeOp:'store'}]});pass.setPipeline(outerPipeline);pass.setBindGroup(0,group);pass.draw(3);pass.end();releaseTexture(back);return output;
        };
        const strokePipeline=effectPipeline(device,strokeShader,this.format);
        const innerPipeline=effectPipeline(device,innerGlowShader,this.format);
        const node = (layer: Layer, backdrop: GPUTexture, override = false): GPUTexture => {
          if(layer.kind==='adjustment')return draw(backdrop,layer);
          const inner=layer.styles&&liveEffects(layer.styles).find(e=>e.kind==='innerGlow');
          if(inner?.kind==='innerGlow'){
            const inside=layer.kind==='group'?children(layer.id,clear()):undefined,raw=draw(clear(),layer,inside,undefined,1,0,false);pinnedTextures.add(raw);
            const blurred=gaussianAlpha(device,encoder,raw,inner.size/3);effectsResources.push(blurred);const body=texture(),color=hexToRgb(inner.color),data=new Float32Array([color[0]/255,color[1]/255,color[2]/255,inner.opacity,inner.source==='center'?1:0,layer.styles?.fillOpacity??1,BLEND_MODES.indexOf(inner.blend),0]);
            const uniform=device.createBuffer({size:32,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});buffers.push(uniform);device.queue.writeBuffer(uniform,0,data);
            const group=device.createBindGroup({layout:innerPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:raw.createView()},{binding:1,resource:blurred.texture.createView()},{binding:2,resource:{buffer:uniform}}]});const pass=encoder.beginRenderPass({colorAttachments:[{view:body.createView(),loadOp:'clear',storeOp:'store'}]});pass.setPipeline(innerPipeline);pass.setBindGroup(0,group);pass.draw(3);pass.end();pinnedTextures.delete(raw);releaseTexture(raw);
            return draw(backdrop,null,body,undefined,override?1:layer.opacity,override?0:BLEND_MODES.indexOf(layer.blend));
          }
          const stroke=layer.styles&&liveEffects(layer.styles).find(e=>e.kind==='stroke');
          if(stroke?.kind==='stroke'&&stroke.paint.type==='color'){
            const inside=layer.kind==='group'?children(layer.id,clear()):undefined,raw=draw(clear(),layer,inside,undefined,1,0,false);pinnedTextures.add(raw);
            const distance=signedDistanceAlpha(device,encoder,raw);effectsResources.push(distance);
            const body=texture(),color=hexToRgb(stroke.paint.color),data=new Float32Array([color[0]/255,color[1]/255,color[2]/255,stroke.opacity,stroke.size,layer.styles?.fillOpacity??1,stroke.position==='outside'?0:stroke.position==='inside'?1:2,BLEND_MODES.indexOf(stroke.blend)]);
            const uniform=device.createBuffer({size:32,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});buffers.push(uniform);device.queue.writeBuffer(uniform,0,data);
            const group=device.createBindGroup({layout:strokePipeline.getBindGroupLayout(0),entries:[{binding:0,resource:raw.createView()},{binding:1,resource:distance.texture.createView()},{binding:2,resource:{buffer:uniform}}]});const pass=encoder.beginRenderPass({colorAttachments:[{view:body.createView(),loadOp:'clear',storeOp:'store'}]});pass.setPipeline(strokePipeline);pass.setBindGroup(0,group);pass.draw(3);pass.end();pinnedTextures.delete(raw);releaseTexture(raw);
            return draw(backdrop,null,body,undefined,override?1:layer.opacity,override?0:BLEND_MODES.indexOf(layer.blend));
          }
          const below=layer.styles?[...liveEffects(layer.styles)].reverse().filter(e=>e.kind==='dropShadow'||e.kind==='outerGlow'):[];
          if(below.length){
            const inside=layer.kind==='group'?children(layer.id,clear()):undefined;
            const raw=draw(clear(),layer,inside,undefined,1,0,false);pinnedTextures.add(raw);
            let acc=backdrop;for(const e of below){if(e.kind!=='dropShadow'&&e.kind!=='outerGlow')continue;const blurred=gaussianAlpha(device,encoder,raw,e.size/3);effectsResources.push(blurred);acc=outer(acc,raw,blurred.texture,e,override?1:layer.opacity);}
            const result=draw(acc,layer,raw,undefined,override?1:layer.opacity,override?0:BLEND_MODES.indexOf(layer.blend),true,true);pinnedTextures.delete(raw);releaseTexture(raw);return result;
          }
          if (layer.kind !== 'group') return draw(backdrop, layer, undefined, undefined, override ? 1 : undefined, override ? 0 : undefined);
          if (!override && layer.passThrough !== false && layer.opacity >= 1 && !groupMasked(layer) && !styleIsActive(layer.styles)) return children(layer.id, backdrop);
          const inside = children(layer.id, clear()); return draw(backdrop, layer, inside, undefined, override ? 1 : layer.opacity, override || layer.passThrough !== false && !styleIsActive(layer.styles) ? 0 : BLEND_MODES.indexOf(layer.blend));
        };
        const children = (parent: number | null, initial: GPUTexture): GPUTexture => {
          let acc = initial; const items = childIndex.get(parent)??[];
          for (let i = 0; i < items.length; i++) {
            // A clipped layer with nothing unclipped below it in its group draws normally (as on the CPU),
            // and is not a base for the clipped layers after it.
            const base = items[i]!; const clipped: Layer[] = []; if (!base.clip) while (i + 1 < items.length && items[i + 1]!.clip) clipped.push(items[++i]!);
            if (!base.visible || base.opacity <= 0) continue;
            if (!clipped.length) { acc = node(base, acc); continue; }
            let group = node(base, clear(), true); const shape = group; pinnedTextures.add(shape);
            for (const child of clipped) if (child.visible && child.opacity > 0) { if (child.kind === 'adjustment') { group = node(child,group); continue; } const pixels = node(child, clear(), true); group = draw(group, null, pixels, shape, child.opacity, BLEND_MODES.indexOf(child.blend)); }
            pinnedTextures.delete(shape); if (shape !== group) releaseTexture(shape);
            acc = draw(acc, null, group, undefined, base.opacity, BLEND_MODES.indexOf(base.blend));
          }
          return acc;
        };
        const [r, g, b] = hexToRgb(doc.matte); const final = children(null, clear([r / 255, g / 255, b / 255, 1]));
        // Copy the cell through a small intermediate canvas texture to retain viewport coordinates.
        const pass = encoder.beginRenderPass({ colorAttachments: [{ view: output.createView(), loadOp: cx || cy ? 'load' : 'clear', storeOp: 'store' }] });
        pass.setPipeline(displayPipeline); pass.setViewport(cx, cy, cellW, cellH, 0, 1); pass.setScissorRect(cx, cy, cellW, cellH);
        // Fragment positions are framebuffer-global, so offset texture lookup in this cell.
        const cellDisplay = device.createShaderModule({ code: display.replace('vec2i(p.xy)', `vec2i(p.xy)-vec2i(${cx-pad},${cy-pad})`) });
        const cellPipeline = device.createRenderPipeline({ layout: 'auto', vertex: { module: cellDisplay, entryPoint: 'vertex' }, fragment: { module: cellDisplay, entryPoint: 'fragment', targets: [{ format: navigator.gpu.getPreferredCanvasFormat() }] } });
        pass.setPipeline(cellPipeline); pass.setBindGroup(0, device.createBindGroup({ layout: cellPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: final.createView() }] })); pass.draw(3); pass.end(); releaseTexture(final);
      }
      this.readable?.destroy(); this.readable = null;
      if (readable) {
        this.readable = device.createTexture({ size: [this.canvas.width, this.canvas.height], format: navigator.gpu.getPreferredCanvasFormat(), usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC });
        encoder.copyTextureToTexture({ texture: output }, { texture: this.readable }, [this.canvas.width, this.canvas.height]);
      }
      device.pushErrorScope('validation'); device.queue.submit([encoder.finish()]); await device.queue.onSubmittedWorkDone();
      const error = await device.popErrorScope(); if (error) throw new Error(error.message); if (this.lastError || this.device !== device) throw new Error(this.lastError || 'Device lost'); return true;
    } catch (error) { this.lastError = String(error); return false; }
    finally { for(const effect of effectsResources)effect.dispose(); for (const texture of textures) texture.destroy(); for (const buffer of buffers) buffer.destroy(); this.busy = false; end(); }
  }
  /** A GPU-backed bitmap for a pyramid cell; unsupported/busy cells stay on the CPU queue.
   * Keep the claim until the snapshot resolves, otherwise another lane can replace
   * the presentation texture between render() and createImageBitmap(). */
  async renderTile(doc: DocState, view: { rect: Rect; scale: number }): Promise<ImageBitmap | null> {
    if (this.tileBusy || this.busy) return null;
    const scene=tileScene(doc,view.rect);if(!this.supports(scene))return null;
    this.tileBusy = true;
    try {
      if (!await this.render(scene, view, false)) return null;
      return await createImageBitmap(this.canvas);
    } catch (error) { this.lastError = String(error); return null; }
    finally { this.tileBusy = false; }
  }
  /** Release document uploads without destroying the reusable device. */
  clear(): void {
    if (this.busy) return;
    this.readable?.destroy(); this.readable = null;
    if (this.device) { this.pages?.destroy(); this.pages = new Pages(this.device); }
  }
  dispose(): void {
    this.readable?.destroy(); this.readable = null; this.pages?.destroy(); this.pages = null;
    this.context?.unconfigure(); this.context = null; this.device?.destroy(); this.device = null; this.initialized = null;
  }
  async readPixels(area: Rect = rect(0, 0, this.canvas.width, this.canvas.height)): Promise<Uint8Array<ArrayBuffer>> {
    const device = this.device; if (!device || !this.context) throw new Error('GPU unavailable');
    const row = Math.ceil(area.w * 4 / 256) * 256, buffer = device.createBuffer({ size: row * area.h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      const encoder = device.createCommandEncoder(); encoder.copyTextureToBuffer({ texture: this.readable ?? this.context.getCurrentTexture(), origin: [area.x, area.y] }, { buffer, bytesPerRow: row }, [area.w, area.h]); device.queue.submit([encoder.finish()]); await buffer.mapAsync(GPUMapMode.READ);
      const bytes = new Uint8Array(buffer.getMappedRange()), result = new Uint8Array(area.w * area.h * 4);
      const bgra = navigator.gpu.getPreferredCanvasFormat() === 'bgra8unorm';
      for (let y = 0; y < area.h; y++) for (let x = 0; x < area.w; x++) { const src = y * row + x * 4, dst = (y * area.w + x) * 4; result.set([bytes[src + (bgra ? 2 : 0)]!, bytes[src + 1]!, bytes[src + (bgra ? 0 : 2)]!, bytes[src + 3]!], dst); }
      return result;
    } finally { buffer.destroy(); }
  }
}
