import { getFilter } from '../filters/registry';
import { ctx2d, newCanvas } from '../core/canvas';
import blend from './blend.wgsl?raw';
import { Pages } from './pages';
import { BLEND_MODES, type DocState, type Layer } from '../core/types';
import { childrenOf, groupMasked } from '../core/layerTree';
import { styleIsActive } from '../effects/style';
import { rect, type Rect } from '../core/rect';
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
 if(p.sourceMode==1u){s=textureLoad(sourceImage,ip,0);}else{let q=(p.origin+pos.xy/p.scale-p.placement)/p.layerScale-vec2f(.5);s=pixels(q,false);if(p.mask==1u){s*=pixels(q,true).a;}}
 if(p.mask==2u){s*=textureLoad(shape,ip,0).a;}
 return over(b,s*p.opacity,p.mode);
}`;
const display = `@group(0) @binding(0) var image:texture_2d<f32>;
@vertex fn vertex(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{let p=vec2f(f32((i<<1u)&2u),f32(i&2u));return vec4f(p*2.-1.,0.,1.);}
@fragment fn fragment(@builtin(position)p:vec4f)->@location(0)vec4f{return textureLoad(image,vec2i(p.xy),0);}`;
const sources = new WeakMap<HTMLCanvasElement, { id: number; surface: TiledSurface }>();
function surfaceOf(layer: Layer, mask = false): TiledSurface | undefined {
  if (mask ? layer.maskSurface : layer.surface) return mask ? layer.maskSurface : layer.surface;
  const canvas = mask ? layer.mask : layer.canvas; if (!canvas) return;
  const id = contentRef(canvas).id, cached = sources.get(canvas); if (cached?.id === id) return cached.surface;
  const surface = TiledSurface.fromCanvas(canvas); sources.set(canvas, { id, surface }); return surface;
}
export class GPUCompositor {
  private device: GPUDevice | null = null;
  private pages: Pages | null = null;
  private pipeline: GPURenderPipeline | null = null;
  private format: GPUTextureFormat = 'rgba16float';
  private initialized: Promise<boolean> | null = null;
  private busy = false;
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
      void device.lost.then(() => { this.pages?.destroy(); this.pages = null; this.device = null; this.initialized = null; globalThis.dispatchEvent(new Event('lossy-gpu-lost')); });
      return true;
    })().catch(() => false);
  }
  // Group masks are CPU-only for now: such a document falls back to the CPU rather than drawing wrong.
  supports(doc: DocState): boolean { return /^#[0-9a-f]{6}$/i.test(doc.matte) && doc.layers.every(l => !styleIsActive(l.styles) && !groupMasked(l) && (l.kind !== 'adjustment' || ['levels','levels-io','invert','posterize','threshold','hue-saturation','gradient-map'].includes(l.adjustment?.filterId ?? ''))); }
  async render(doc: DocState, view: { rect: Rect; scale: number }, readable = true): Promise<boolean> {
    // Claim the compositor before the first await: two renders interleaving their
    // page uploads hand two tiles the same atlas page.
    if (this.busy || !this.supports(doc)) return false;
    this.busy = true;
    if (!await this.initialize() || !this.device || !this.pages || !this.pipeline || !this.context) { this.busy = false; return false; }
    this.lastError = ''; const end = tracer.begin('GPU compose', 'render');
    const device = this.device, pages = this.pages, textures: GPUTexture[] = [], buffers: GPUBuffer[] = [];
    try {
      this.canvas.width = Math.ceil(view.rect.w * view.scale); this.canvas.height = Math.ceil(view.rect.h * view.scale);
      const needed = new Map<number, Tile>();
      for (const layer of doc.layers) if (layer.visible && layer.kind !== 'group') for (const mask of [false, true]) {
        if (mask && !layer.maskEnabled || !mask && layer.kind === 'adjustment') continue;
        const surface = surfaceOf(layer, mask); if (!surface) continue;
        const area = rect((view.rect.x - layer.x) / layer.scale - 1, (view.rect.y - layer.y) / layer.scale - 1, view.rect.w / layer.scale + 2, view.rect.h / layer.scale + 2);
        for (const [, tile] of surface.entries(area)) needed.set(tile.id, tile);
      }
      pages.begin([...needed.values()]); const indices = new Map<number, number>();
      for (const tile of needed.values()) indices.set(tile.id, await pages.page(tile));
      const atlas = pages.texture.createView({ dimension: '2d-array' });
      const output = this.context.getCurrentTexture();
      const displayPipeline = device.createRenderPipeline({ layout: 'auto', vertex: { module: device.createShaderModule({ code: display }), entryPoint: 'vertex' }, fragment: { module: device.createShaderModule({ code: display }), entryPoint: 'fragment', targets: [{ format: navigator.gpu.getPreferredCanvasFormat() }] } });
      const encoder = device.createCommandEncoder(), freeTextures: GPUTexture[] = [], pinnedTextures = new Set<GPUTexture>();
      const releaseTexture = (texture: GPUTexture) => { if (!pinnedTextures.has(texture)) freeTextures.push(texture); };
      for (let cy = 0; cy < this.canvas.height; cy += 1024) for (let cx = 0; cx < this.canvas.width; cx += 1024) {
        const w = Math.min(1024, this.canvas.width - cx), h = Math.min(1024, this.canvas.height - cy);
        const texture = (): GPUTexture => { const reused = freeTextures.pop(); if (reused && reused.width === w && reused.height === h) return reused; if (reused) freeTextures.push(reused); const t = device.createTexture({ size: [w, h], format: this.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST }); textures.push(t); return t; };
        const clear = (color: GPUColor = [0, 0, 0, 0]): GPUTexture => { const t = texture(), pass = encoder.beginRenderPass({ colorAttachments: [{ view: t.createView(), clearValue: color, loadOp: 'clear', storeOp: 'store' }] }); pass.end(); return t; };
        const draw = (back: GPUTexture, layer: Layer | null, source?: GPUTexture, shape?: GPUTexture, opacity?: number, mode?: number): GPUTexture => {
          const out = texture(), s = layer ? surfaceOf(layer) : undefined, m = layer?.maskEnabled ? surfaceOf(layer, true) : undefined;
          let count = 1; while (count < Math.max(1, needed.size) * 4) count *= 2;
          const table = new Uint32Array((count * 2 + 256) * 4);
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
          f.set([view.rect.x + cx / view.scale, view.rect.y + cy / view.scale, view.scale, opacity ?? layer?.opacity ?? 1, layer?.x ?? 0, layer?.y ?? 0, layer?.scale ?? 1]);
          u[7] = mode ?? (layer ? BLEND_MODES.indexOf(layer.blend) : 0); u[8] = s?.width ?? 1; u[9] = s?.height ?? 1; u[10] = s?.cols ?? 1; u[11] = shape ? 2 : m ? 1 : 0; u[12] = count; u[13] = adjustment ? 2 : source ? 1 : 0;u[32]=s?.fill??0;u[33]=m?.fill??0;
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
        const node = (layer: Layer, backdrop: GPUTexture, override = false): GPUTexture => {
          if (layer.kind !== 'group') return draw(backdrop, layer, undefined, undefined, override ? 1 : undefined, override ? 0 : undefined);
          if (!override && layer.passThrough !== false && layer.opacity >= 1) return children(layer.id, backdrop);
          const inside = children(layer.id, clear()); return draw(backdrop, null, inside, undefined, override ? 1 : layer.opacity, override || layer.passThrough !== false ? 0 : BLEND_MODES.indexOf(layer.blend));
        };
        const children = (parent: number | null, initial: GPUTexture): GPUTexture => {
          let acc = initial; const items = childrenOf(doc, parent);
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
        pass.setPipeline(displayPipeline); pass.setViewport(cx, cy, w, h, 0, 1); pass.setScissorRect(cx, cy, w, h);
        // Fragment positions are framebuffer-global, so offset texture lookup in this cell.
        const cellDisplay = device.createShaderModule({ code: display.replace('vec2i(p.xy)', `vec2i(p.xy)-vec2i(${cx},${cy})`) });
        const cellPipeline = device.createRenderPipeline({ layout: 'auto', vertex: { module: cellDisplay, entryPoint: 'vertex' }, fragment: { module: cellDisplay, entryPoint: 'fragment', targets: [{ format: navigator.gpu.getPreferredCanvasFormat() }] } });
        pass.setPipeline(cellPipeline); pass.setBindGroup(0, device.createBindGroup({ layout: cellPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: final.createView() }] })); pass.draw(3); pass.end(); releaseTexture(final);
      }
      if (readable) {
        this.readable?.destroy(); this.readable = device.createTexture({ size: [this.canvas.width, this.canvas.height], format: navigator.gpu.getPreferredCanvasFormat(), usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC });
        encoder.copyTextureToTexture({ texture: output }, { texture: this.readable }, [this.canvas.width, this.canvas.height]);
      }
      device.pushErrorScope('validation'); device.queue.submit([encoder.finish()]); await device.queue.onSubmittedWorkDone();
      const error = await device.popErrorScope(); if (error) throw new Error(error.message); if (this.lastError || this.device !== device) throw new Error(this.lastError || 'Device lost'); return true;
    } catch (error) { this.lastError = String(error); return false; }
    finally { for (const texture of textures) texture.destroy(); for (const buffer of buffers) buffer.destroy(); this.busy = false; end(); }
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
