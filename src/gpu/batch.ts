import blend from './blend.wgsl?raw';
import { Arena, viewOf } from './arena';
import { BLEND_MODES, type Layer } from '../core/types';
import type { Tile, TiledSurface } from '../core/tiles/surface';
import { levelForScale, type MiniLevel, type Pages } from './pages';
import { maxScaleOf, placementOf } from '../core/transform';
import { flag } from '../core/flags';

const pipelines=new WeakMap<GPUDevice,Map<GPUTextureFormat,GPURenderPipeline>>();
const shader=(half:boolean)=>`${blend}
struct Layer { position:vec2f, scale:f32, alpha:f32, dims:vec2u, cols:u32, mode:u32, offset:u32, size:u32, fill:u32, maskEnabled:u32, maskDims:vec2u, maskCols:u32, maskOffset:u32, maskSize:u32, maskFill:u32, plane:vec2f, turn:vec2f }
struct View { origin:vec2f, scale:f32, count:u32, snap:u32 }
@group(0) @binding(0) var back:texture_2d<f32>;
@group(0) @binding(1) var atlas:texture_2d_array<f32>;
@group(0) @binding(2) var<storage,read> layers:array<Layer>;
@group(0) @binding(3) var<storage,read> pages:array<vec2u>;
@group(0) @binding(4) var<uniform> view:View;
@vertex fn vertex(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{let p=vec2f(f32((i<<1u)&2u),f32(i&2u));return vec4f(p*2.-1.,0.,1.);}
fn sample(q:vec2i,l:Layer,mask:bool,lvl:u32)->vec4f{
 let dims=select(l.dims,l.maskDims,mask);let f=select(1u,select(4u,16u,lvl==2u),lvl>0u);let ldims=(dims+vec2u(f-1u))/f;
 if(any(q<vec2i(0))||any(q>=vec2i(ldims))){return vec4f(0.);}
 let cols=select(l.cols,l.maskCols,mask);let offset=select(l.offset,l.maskOffset,mask);let size=select(l.size,l.maskSize,mask);
 let cell=256u/f;let xy=vec2u(q)/cell;let key=xy.y*cols+xy.x+1u;var slot=(key*2654435761u)&(size-1u);
 for(var i=0u;i<size;i++){let e=pages[offset+slot];if(e.x==key){let enc=e.y-1u;let slvl=enc>>30u;let sub=(enc>>22u)&255u;let p=enc&0x3fffffu;let sg=select(1u,select(4u,16u,slvl==2u),slvl>0u);let sc=256u/sg;let so=vec2i(i32(sub%sg),i32(sub/sg))*i32(sc);let local=(q%i32(cell))*i32(f)/i32(sg);return textureLoad(atlas,local+so+vec2i(i32(p%2u),i32((p/2u)%2u))*256,i32(p/4u),0);}if(e.x==0u){break;}slot=(slot+1u)&(size-1u);}
 let c=unpack4x8unorm(select(l.fill,l.maskFill,mask));return vec4f(c.rgb*c.a,c.a);
}
@fragment fn fragment(@builtin(position)p:vec4f)->@location(0)vec4f{
 var result=textureLoad(back,vec2i(p.xy),0);
 for(var i=0u;i<view.count;i++){let l=layers[i];let texel=(l.mode>>31u)==1u;let lvl=(l.mode>>29u)&3u;let mode=l.mode&0x1fffffffu;var at=view.origin+p.xy/view.scale;if(view.snap==1u&&view.scale>1.&&!texel){at=floor(at)+vec2f(.5);}let d=at-l.position;var q=d/l.scale-vec2f(.5);if(l.plane.x!=0.0){let e=vec2f(l.turn.x*d.x+l.turn.y*d.y,-l.turn.y*d.x+l.turn.x*d.y);q=e/l.plane-vec2f(.5);}if(texel){q=floor(q+vec2f(.5));}
  let fl=select(1.,select(4.,16.,lvl==2u),lvl>0u);let ql=(q+vec2f(.5))/fl-vec2f(.5);let a=vec2i(floor(ql));let f=fract(ql);
  let color=mix(mix(sample(a,l,false,lvl),sample(a+vec2i(1,0),l,false,lvl),f.x),mix(sample(a+vec2i(0,1),l,false,lvl),sample(a+vec2i(1,1),l,false,lvl),f.x),f.y);
  let mask=select(1.,mix(mix(sample(a,l,true,lvl).a,sample(a+vec2i(1,0),l,true,lvl).a,f.x),mix(sample(a+vec2i(0,1),l,true,lvl).a,sample(a+vec2i(1,1),l,true,lvl).a,f.x),f.y),l.maskEnabled!=0u);
  result=over(result,color*l.alpha*mask,mode);${half?'result=quantizeToF16(result);':''}
 }return result;
}`;

/** Built before the first document needs it: made on demand, the first picture waited a quarter of a second for it. */
export async function warmBatchPipeline(device:GPUDevice,format:GPUTextureFormat):Promise<void>{
 if(pipelines.get(device)?.has(format))return;
 const module=device.createShaderModule({code:shader(format==='rgba16float')}),made=await device.createRenderPipelineAsync({layout:'auto',vertex:{module,entryPoint:'vertex'},fragment:{module,entryPoint:'fragment',targets:[{format}]}});
 let formats=pipelines.get(device);if(!formats)pipelines.set(device,formats=new Map());if(!formats.has(format))formats.set(format,made);
}
/** Plain consecutive siblings share a pass. Quantize each intermediate to
 * the legacy attachment format so batching doesn't change blend rounding. */
export function drawPlainBatch(device:GPUDevice,encoder:GPUCommandEncoder,arena:Arena,pages:Pages,atlas:GPUTextureView,back:GPUTexture,out:GPUTexture,layers:Layer[],sources:TiledSurface[],masks:(TiledSurface|undefined)[],view:{x:number;y:number;scale:number},scissor:(p:GPURenderPassEncoder)=>void,bodyEntries?:[number,Tile][][],maskEntries?:([number,Tile][]|undefined)[]):number{
 let formats=pipelines.get(device);if(!formats)pipelines.set(device,formats=new Map());let pipeline=formats.get(out.format);
 if(!pipeline){const module=device.createShaderModule({code:shader(out.format==='rgba16float')});pipeline=device.createRenderPipeline({layout:'auto',vertex:{module,entryPoint:'vertex'},fragment:{module,entryPoint:'fragment',targets:[{format:out.format}]}});formats.set(out.format,pipeline);}
 const params=new Uint32Array(layers.length*22),f=new Float32Array(params.buffer),tables:number[]=[];
 const table=(surface:TiledSurface|undefined,listed?:[number,Tile][],lvl:MiniLevel=0)=>{const offset=tables.length/2;const sourceCount=listed?listed.length:surface?.tiles.size??0;let count=1;while(count<Math.max(1,sourceCount)*2)count*=2;const entries=new Uint32Array(count*2);
  const iter=listed??(surface?surface.tiles:undefined);
  if(iter)for(const [key,tile]of iter){const page=pages.slot(tile.id,lvl)??(lvl>0?pages.slot(tile.id,0):undefined);if(page===undefined)continue;let slot=Math.imul(key+1,2654435761)>>>0&count-1;while(entries[slot*2])slot=slot+1&count-1;entries[slot*2]=key+1;entries[slot*2+1]=page+1;}
  for(const n of entries)tables.push(n);return {offset,count};
 };
 layers.forEach((l,i)=>{const s=sources[i]!,m=masks[i],lvl=levelForScale(view.scale*maxScaleOf(l)),body=table(s,bodyEntries?.[i],lvl),mask=table(m,maskEntries?.[i],lvl),at=i*22;const place=placementOf(l);const crispTexel=!!l.text&&place.rotation===0&&Math.abs(place.scaleX*view.scale-1)<1e-3&&Math.abs(place.scaleY*view.scale-1)<1e-3;f.set([l.x,l.y,maxScaleOf(l),l.opacity],at);f.set(place.rotation===0&&place.scaleX===place.scaleY&&place.scaleX>0?[0,0,0,0]:[place.scaleX,place.scaleY,Math.cos(place.rotation),Math.sin(place.rotation)],at+18);params.set([s.width,s.height,s.cols,(BLEND_MODES.indexOf(l.blend)|((lvl&3)<<29)|(crispTexel?0x80000000:0))>>>0,body.offset,body.count,s.fill,m?1:0,m?.width??s.width,m?.height??s.height,m?.cols??s.cols,mask.offset,mask.count,m?.fill??0xffffffff],at+4);
 });
 const uniform=new ArrayBuffer(32);new Float32Array(uniform).set([view.x,view.y,view.scale]);new Uint32Array(uniform)[3]=layers.length;new Uint32Array(uniform)[4]=flag('pixelZoom')?1:0;
 const group=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:viewOf(back)},{binding:1,resource:atlas},{binding:2,resource:arena.alloc(params)},{binding:3,resource:arena.alloc(new Uint32Array(tables))},{binding:4,resource:arena.alloc(new Uint8Array(uniform))}]});
 const pass=encoder.beginRenderPass({colorAttachments:[{view:viewOf(out),loadOp:'clear',storeOp:'store'}]});scissor(pass);pass.setPipeline(pipeline);pass.setBindGroup(0,group);pass.draw(3);pass.end();return params.byteLength+tables.length*4;
}
