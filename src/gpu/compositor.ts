import { getFilter } from '../filters/registry';
import { filterTables } from '../filters/extra';
import { CUBE_NODES, cubeOf, mergedCubeOf, packCube } from '../filters/cube';
import { ctx2d, newCanvas } from '../core/canvas';
import blend from './blend.wgsl?raw';
import { levelForScale, Pages, type MiniLevel } from './pages';
import { ScreenCellGrid } from './cellGrid';
import { CellLayerIndex, pieceArea, ViewTilePool } from './viewTiles';
import { GROUP_TILE, groupTileCapacity, GroupTilePool } from './groupTilePool';
import { canFoldOver, SectionCache, type SectionTextures } from './sections';
import { partitionSections, sectionTileFingerprint, StackSectionPool } from './stackSections';
import { StrokeShader } from './strokeShader';
import { clearGpuMemoryLimit, clearTexturePool, createTexture, destroyTexture, gpuLiveBytes, setGpuMemoryLimit, textureStats, trimTexturePool } from './resources';
import { RenderGraph, resolutionStep, sameRect, type CachedNode, type NodeImage } from './graph';
import { flag, flagNumber } from '../core/flags';
import { gpuBudgetMb, gpuBudgetShare, shrinkGpuBudget } from '../core/budget';
import { applyGpuRecipe, disposeRecipeTextures, isSpatialRecipeNode, type RecipeNode } from './recipes';
import { warmComputeFilterPipelines } from './computeFilters';
import { drawPlainBatch, warmBatchPipeline } from './batch';
import { destroyTileComposeBuffers, sweepTileComposeBuffers, drawTileComposeBatch, warmTileComposePipelines } from './tileCompose';
import { FlatSceneTable, KIND_GROUP, SCENE_CACHED_GROUP, SCENE_PASS_THROUGH, SCENE_STYLED, SCENE_STYLED_LEAF, SCENE_VISIBLE } from './sceneTable';
import { classifyHwBlend, DisplayListCache, planDisplayBatches } from './displayList';
import { drawCopyRectBatch, drawHwRectBatch, HwPlaceBatch, dragScaleOf, invertAffineRect, transformRectByAffine, tryPlaceHwRect, warmRectPipelines, type LiveDragTransform, setTurn } from './rectRenderer';
import { stylePlanes, gpuEffect, warmStylePipelines } from './styleEffects';
import { packEffectSlots, runBatchedEffectAtlas, warmEffectAtlasPipelines, type BatchedEffectSlot } from './effectAtlas';
import { warmAlphaEffectsPipeline } from './alphaEffects';
import { warmDistancePipelines } from './distance';
import { drawTransformOverlay, warmTransformOverlayPipeline, type EngineTransformBox } from './transformOverlay';
import { Arena, viewOf } from './arena';
import { alphaBounds, warmBoundsPipeline } from './bounds';
import { patternTile } from '../effects/patterns';
import { BLEND_MODES, type DocState, type Layer } from '../core/types';
import { childrenIndex, drawsDirectly, groupMasked } from '../core/layerTree';
import { DEFAULT_LIGHT, liveEffects, PATTERNS, styleIsActive, type Effect } from '../effects/style';
import { usesGlobalLight } from '../effects/ops';
import { exactBounds } from '../effects/render';
import { rect, intersect, union, roundOut, type Rect } from '../core/rect';
import { contentBounds } from '../core/canvas';
import { styleReach, styleSpread } from '../effects/render';
import { TiledSurface, TILE, type Tile } from '../core/tiles/surface';
import { alphaBox } from '../core/tiles/alphaBox';
import { ensureHot } from '../core/tiles/residency';
import { attachSurface, snapshotLayer } from '../core/tiles/layer';
import { placeMoved } from '../core/turn';
import { contentRef, hexToRgb } from '../core/canvas';
import { tracer } from '../core/trace';
import type { RawTileSource } from './storeUpload';
import { boundsOf, uprightBox, type Affine, matrixOf, maxScaleOf, placementOf, regionToLayer, scaleXOf, scaleYOf } from '../core/transform';
import { compose, invert } from '../core/turn';
import { layerKey, type LayerIds } from '../core/layerKey';

/**
 * `GPUCommandEncoder.writeTimestamp`, which the DOM types this project builds
 * against do not declare yet. Absent on an implementation that reports no
 * `timestamp-query` feature, and only called when it does.
 */
function writeStamp(encoder: GPUCommandEncoder, set: GPUQuerySet, index: number): void {
  (encoder as GPUCommandEncoder & { writeTimestamp(set: GPUQuerySet, index: number): void }).writeTimestamp(set, index);
}

const shader = `${blend}
struct Params { origin:vec2f, scale:f32, opacity:f32, placement:vec2f, layerScale:f32, mode:u32, dims:vec2u, cols:u32, mask:u32, tableSize:u32, sourceMode:u32, pad:vec2u, adjust:vec4f, gradientFrom:vec4f, gradientTo:vec4f, native:vec4f, fills:vec4u, stretch:vec2f, maskCols:u32, snap:u32, maskDims:vec2u, inv:vec4f }
@group(0) @binding(0) var backdrop:texture_2d<f32>;
@group(0) @binding(1) var atlas:texture_2d_array<f32>;
@group(0) @binding(2) var<storage,read> table:array<vec4u>;
@group(0) @binding(3) var<uniform> p:Params;
@group(0) @binding(4) var sourceImage:texture_2d<f32>;
@group(0) @binding(5) var shape:texture_2d<f32>;
// Above 100% a screen pixel shows its document pixel whole, as Photoshop
// does: the point sampled is that pixel's centre, so hard pixels stay square
// instead of being blended with their neighbours on the way to the screen.
fn docAt(at:vec2f)->vec2f {let d=p.origin+at/p.scale;if(p.snap==1u){return floor(d)+vec2f(.5);}return d;}
fn layerpos(d:vec2f)->vec2f {if(p.inv.x==0.0){return d/p.layerScale-vec2f(.5);}let co=p.inv.z;let si=p.inv.w;return vec2f(co*d.x+si*d.y,-si*d.x+co*d.y)/p.inv.xy-vec2f(.5);}
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {let xy=vec2f(f32((i<<1u)&2u),f32(i&2u));return vec4f(xy*2.-1.,0.,1.);}
fn lookup(index:u32,mask:bool)->u32 {
 let key=index+1u;var slot=(key*2654435761u)&(p.tableSize-1u);let offset=select(0u,p.tableSize,mask);
 for(var i=0u;i<p.tableSize;i++){let entry=table[offset+slot];if(entry.x==key){return entry.y;}if(entry.x==0u){break;}slot=(slot+1u)&(p.tableSize-1u);}return 0u;
}
fn samplePixel(q:vec2i,mask:bool,lvl:u32)->vec4f {
 // A layer mask has its own size and its own tile row: the two surfaces are
 // independent, and using the source's stride read the wrong mask cell.
 let dims=select(p.dims,p.maskDims,mask);let cols=select(p.cols,p.maskCols,mask);
 let f=select(1u,select(4u,16u,lvl==2u),lvl>0u);let ldims=(dims+vec2u(f-1u))/f;
 if(any(q<vec2i(0))||any(q>=vec2i(ldims))){return vec4f(0.);}
 let cell=256u/f;let txy=vec2u(q)/cell;let page=lookup(txy.y*cols+txy.x,mask);if(page==0u){let color=unpack4x8unorm(select(p.fills.x,p.fills.y,mask));return vec4f(color.rgb*color.a,color.a);}
 let enc=page-1u;let slvl=enc>>30u;let sub=(enc>>22u)&255u;let pg=enc&0x3fffffu;
 let sg=select(1u,select(4u,16u,slvl==2u),slvl>0u);let sc=256u/sg;let so=vec2i(i32(sub%sg),i32(sub/sg))*i32(sc);
 let local=(q%i32(cell))*i32(f)/i32(sg);
 return textureLoad(atlas,local+so+vec2i(i32(pg%2u),i32((pg/2u)%2u))*256,i32(pg/4u),0);
}
fn sampleBilinear(q0:vec2f,mask:bool,lvl:u32)->vec4f {
 let fl=select(1.,select(4.,16.,lvl==2u),lvl>0u);
 let q=(q0+vec2f(.5))/fl-vec2f(.5);
 let a=vec2i(floor(q));let f=fract(q);
 // A loop, not four calls: the compiler copies every call out in full, and
 // this shader took over three seconds to build on its first use.
 var t:array<vec4f,4>;for(var i=0u;i<4u;i++){t[i]=samplePixel(a+vec2i(i32(i&1u),i32(i>>1u)),mask,lvl);}
 return mix(mix(t[0],t[1],f.x),mix(t[2],t[3],f.x),f.y);
}
fn pixels(q0:vec2f,mask:bool)->vec4f {
 // snap 2: a text stand-in drawn at screen resolution takes its nearest texel
 // whole; snapping to the document grid (snap 1) would undo its resolution.
 let lvl=(p.fills.w>>select(8u,10u,mask))&3u;
 var q=q0;if(p.snap==2u&&lvl==0u){q=floor(q0+vec2f(.5));}
 let many=lvl==0u&&(p.fills.w&4096u)!=0u;let n=select(1u,4u,many);let d=select(0.,0.25/max(0.01,p.scale*p.layerScale),many);
 var sum=vec4f(0.);for(var i=0u;i<n;i++){sum+=sampleBilinear(q+vec2f(select(-d,d,(i&1u)==1u),select(-d,d,i>1u)),mask,lvl);}
 return sum*select(1.,.25,many);
}
fn patternPixel(start:u32,q:vec2i)->vec4f {let xy=((q%32)+32)%32;return unpack4x8unorm(table[start+u32(xy.y*32+xy.x)].x);}
fn patternAt(start:u32,q:vec2f)->vec4f {let xy=vec2i(floor(q));let f=fract(q);return mix(mix(patternPixel(start,xy),patternPixel(start,xy+vec2i(1,0)),f.x),mix(patternPixel(start,xy+vec2i(0,1)),patternPixel(start,xy+vec2i(1,1)),f.x),f.y);}
// reach is how many document pixels one output pixel covers, size how large the
// pattern is laid down. Zoomed out, the document's own pixels are averaged: a
// single sample makes a fine line appear or vanish with where it happens to
// fall, so the same picture shimmered from frame to frame.
fn patternColor(start:u32,q:vec2f,reach:f32,size:f32)->vec4f {
 let n=i32(clamp(ceil(reach-.001),1.,16.));if(n==1){return patternAt(start,q);}
 var sum=vec4f(0.);let d=reach/(f32(n)*size);
 for(var j=0;j<n;j++){for(var i=0;i<n;i++){let c=patternAt(start,q+(vec2f(f32(i),f32(j))-vec2f(f32(n-1)*.5))*d);sum+=vec4f(c.rgb*c.a,c.a);}}
 if(sum.a<=0.){return vec4f(0.);}return vec4f(sum.rgb/sum.a,sum.a/f32(n*n));
}
fn gradientColor(start:u32,count:u32,t:f32)->vec4f {
 let x=clamp(t,0.,1.);var i=0u;
 for(var n=0u;n+1u<count;n++){if(bitcast<f32>(table[start+n+1u].y)<x){i=n+1u;}else{break;}}
 let a=table[start+i];let b=table[start+min(i+1u,count-1u)];let lo=bitcast<f32>(a.y);let hi=bitcast<f32>(b.y);
 var k=select(1.,0.,x<lo);if(hi-lo>.000001){k=clamp((x-lo)/(hi-lo),0.,1.);}
 let ca=vec4f(unpack4x8unorm(a.x).rgb,bitcast<f32>(a.z));let cb=vec4f(unpack4x8unorm(b.x).rgb,bitcast<f32>(b.z));return mix(ca,cb,k);
}
fn hueValue(p:f32,q:f32,t0:f32)->f32 {let t=fract(t0);if(t<1./6.){return p+(q-p)*6.*t;}if(t<.5){return q;}if(t<2./3.){return p+(q-p)*(2./3.-t)*6.;}return p;}
fn cubeNode(at:vec3u)->vec3f {let i=at.x+33u*(at.y+33u*at.z);let v=table[2u*p.tableSize+(i>>2u)][i&3u];return vec3f(f32(v&1023u),f32((v>>10u)&1023u),f32((v>>20u)&1023u))/1023.;}
// Tetrahedra, not a box: the planes where two channels are equal stay exact.
fn cubeColor(c:vec3f)->vec3f {
 let at=c*32.;let lo=min(floor(at),vec3f(31.));let f=at-lo;let o=vec3u(lo);
 var m1=vec3u(0u);var m2=vec3u(0u);var s=f;
 if(f.r>=f.g){if(f.g>=f.b){m1=vec3u(1u,0u,0u);m2=vec3u(1u,1u,0u);s=f.rgb;}else if(f.r>=f.b){m1=vec3u(1u,0u,0u);m2=vec3u(1u,0u,1u);s=f.rbg;}else{m1=vec3u(0u,0u,1u);m2=vec3u(1u,0u,1u);s=f.brg;}}
 else{if(f.b>=f.g){m1=vec3u(0u,0u,1u);m2=vec3u(0u,1u,1u);s=f.bgr;}else if(f.b>=f.r){m1=vec3u(0u,1u,0u);m2=vec3u(0u,1u,1u);s=f.gbr;}else{m1=vec3u(0u,1u,0u);m2=vec3u(1u,1u,0u);s=f.grb;}}
 return cubeNode(o)*(1.-s.x)+cubeNode(o+m1)*(s.x-s.y)+cubeNode(o+m2)*(s.y-s.z)+cubeNode(o+vec3u(1u))*s.z;
}
fn adjustment(input:vec3f)->vec3f {
 var c=input;
 if(p.pad.x==5u){return cubeColor(clamp(c,vec3f(0.),vec3f(1.)));}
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
 let ip=vec2i(pos.xy);var b=vec4f(0.);if((p.fills.w&1u)==0u){b=textureLoad(backdrop,ip,0);}var s:vec4f;
 var cover=1.;if(p.mask==1u){cover=pixels(layerpos(docAt(select(pos.xy*p.stretch,pos.xy,p.sourceMode==2u))-p.placement),true).a;}
 if(p.sourceMode==2u){let q=layerpos(docAt(pos.xy)-p.placement);let bc=b.rgb/max(b.a,.000001);var adjusted=bc;if(p.pad.x==6u){if((p.fills.w&2u)==0u){let t=textureLoad(sourceImage,ip,0);adjusted=select(bc,t.rgb/max(t.a,.000001),t.a>0.);}}else{adjusted=adjustment(bc);}var a=round(clamp(adjusted,vec3f(0.),vec3f(1.))*255.)/255.;if(p.mode==12u){a=min(vec3f(1.),bc+a);}else{a=blend(bc,a,p.mode);}var k=p.opacity;k*=cover;return vec4f(mix(bc,a,k)*b.a,b.a);}
 if(p.sourceMode==1u){s=vec4f(0.);if((p.fills.w&2u)==0u){s=textureLoad(sourceImage,ip,0);}if(p.mode!=101u){s*=cover;}}else{let q=layerpos(docAt(pos.xy*p.stretch)-p.placement);s=pixels(q,false)*cover;}
 if(p.mask==2u){if((p.fills.w&4u)==0u){s*=textureLoad(shape,ip,0).a;}else{s=vec4f(0.);}}
 let alpha=s.a;s*=bitcast<f32>(p.fills.z);
 for(var i=0u;i<p.pad.y;i++) {
  let offset=2u*p.tableSize+select(0u,256u,p.sourceMode==2u)+i*3u;let fx=table[offset];var c=unpack4x8unorm(fx.x);var opacity=1.;
  if(fx.z==4u){let box=bitcast<vec4f>(table[offset+1u]);let setting=bitcast<vec4f>(table[offset+2u]);let q=(layerpos(docAt(pos.xy*p.stretch)-p.placement)+vec2f(.5)-box.xy)/setting.x-vec2f(.5);c=patternColor(fx.w,q,1./max(.0001,p.scale*p.layerScale),setting.x);opacity=setting.w;}else if(fx.z>0u){let box=bitcast<vec4f>(table[offset+1u]);let setting=bitcast<vec4f>(table[offset+2u]);let q=layerpos(docAt(pos.xy*p.stretch)-p.placement)+vec2f(.5);let delta=q-(box.xy+box.zw*.5);let axis=vec2f(cos(setting.x),-sin(setting.x));let half=max(.000001,dot(abs(box.zw*axis),vec2f(.5))*setting.y);var t=.5+dot(delta,axis)/(2.*half);if(fx.z==2u){t=length(delta)/(length(box.zw)*.5*setting.y);}if(fx.z==3u){t=abs(2.*t-1.);}if(fx.z==5u){t=fract((atan2(delta.y,delta.x)+setting.x)/6.28318530718);}if(fx.z==6u){let d=delta-vec2f(.5);let r=max(1.,max(box.z,box.w)*.5*setting.y);t=min(1.,(abs(d.x*cos(setting.x)-d.y*sin(setting.x))+abs(d.x*sin(setting.x)+d.y*cos(setting.x)))/r);t=round(t*255.)/255.;}if(setting.z>0.){t=1.-t;}c=gradientColor(fx.w,fx.x,t);opacity=setting.w;}
  s=over(s,vec4f(c.rgb*c.a*alpha,c.a*alpha)*opacity,fx.y);
 }
 // 101: a pass-through group's crossfade, the backdrop mixed with the same
 // backdrop with the children drawn on it (the source), by opacity * mask.
 if(p.mode==101u){return mix(b,s,p.opacity*cover);}
 return over(b,s*p.opacity,p.mode);
}`;
const display = `@group(0) @binding(0) var image:texture_2d<f32>;
@vertex fn vertex(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{let p=vec2f(f32((i<<1u)&2u),f32(i&2u));return vec4f(p*2.-1.,0.,1.);}
@fragment fn fragment(@builtin(position)p:vec4f)->@location(0)vec4f{return textureLoad(image,vec2i(p.xy),0);}`;
const cellDisplay = `@group(0) @binding(0) var image:texture_2d<f32>;
@group(0) @binding(1) var<uniform> offset:vec2i;
@vertex fn vertex(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{let p=vec2f(f32((i<<1u)&2u),f32(i&2u));return vec4f(p*2.-1.,0.,1.);}
@fragment fn fragment(@builtin(position)p:vec4f)->@location(0)vec4f{return textureLoad(image,vec2i(p.xy)-offset,0);}`;
const displayPipelines = new WeakMap<GPUDevice, Map<GPUTextureFormat, GPURenderPipeline>>();
const cellDisplayPipelines = new WeakMap<GPUDevice, Map<GPUTextureFormat, GPURenderPipeline>>();
function cachedDisplayPipeline(device:GPUDevice,format:GPUTextureFormat,code:string,cache:WeakMap<GPUDevice,Map<GPUTextureFormat,GPURenderPipeline>>):GPURenderPipeline {
  let formats=cache.get(device);if(!formats)cache.set(device,formats=new Map());
  let pipeline=formats.get(format);if(!pipeline){const module=device.createShaderModule({code});pipeline=device.createRenderPipeline({layout:'auto',vertex:{module,entryPoint:'vertex'},fragment:{module,entryPoint:'fragment',targets:[{format}]}});formats.set(format,pipeline);}
  return pipeline;
}
async function warmDisplayPipeline(device:GPUDevice,format:GPUTextureFormat,code:string,known:()=>Map<GPUTextureFormat,GPURenderPipeline>):Promise<void>{
  if(known().has(format))return;
  const module=device.createShaderModule({code}),made=await device.createRenderPipelineAsync({layout:'auto',vertex:{module,entryPoint:'vertex'},fragment:{module,entryPoint:'fragment',targets:[{format}]}}),formats=known();
  if(!formats.has(format))formats.set(format,made);
}
const formatsOf=(cache:WeakMap<GPUDevice,Map<GPUTextureFormat,GPURenderPipeline>>,device:GPUDevice)=>():Map<GPUTextureFormat,GPURenderPipeline>=>{let m=cache.get(device);if(!m)cache.set(device,m=new Map());return m;};
// A plane computed in a layer's own frame, drawn into the cell the way
// drawStyleResult's drawImage places it: frame pixel f covers document
// [frame + f*s, frame + (f+1)*s), sampled bilinearly, empty outside.
const placedShader = (blendCode: string) => `${blendCode}
struct P { origin:vec2f, vs:f32, alpha:f32, frame:vec2f, s:f32, mode:u32, sy:f32, snap:u32, turn:vec4f, shift:vec4f }
@group(0) @binding(0) var back:texture_2d<f32>;
@group(0) @binding(1) var plane:texture_2d<f32>;
@group(0) @binding(2) var<uniform> p:P;
@vertex fn vertex(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{let q=vec2f(f32((i<<1u)&2u),f32(i&2u));return vec4f(q*2.-1.,0.,1.);}
fn texel(q:vec2i)->vec4f{let n=vec2i(textureDimensions(plane));if(any(q<vec2i(0))||any(q>=n)){return vec4f(0.);}return textureLoad(plane,q,0);}
@fragment fn fragment(@builtin(position)pos:vec4f)->@location(0)vec4f{
 let ip=vec2i(pos.xy);var d=p.origin+pos.xy/p.vs;if(p.snap==1u&&p.vs>1.){d=floor(d)+vec2f(.5);}d=p.turn.xy*d.x+p.turn.zw*d.y+p.shift.xy;let f=(d-p.frame)/vec2f(p.s,p.sy)-vec2f(.5);let a=vec2i(floor(f));let t=fract(f);
 let s=mix(mix(texel(a),texel(a+vec2i(1,0)),t.x),mix(texel(a+vec2i(0,1)),texel(a+vec2i(1,1)),t.x),t.y);
 return over(textureLoad(back,ip,0),s*p.alpha,p.mode);
}`;
const placedPipelines = new WeakMap<GPUDevice, GPURenderPipeline>();
// The ramp through a filter, once per setting: built per draw it was a canvas
// readback for every adjustment layer of every cell.
const luts = new Map<string, Uint8ClampedArray>();
const ownShader = new Set(['levels','levels-io','curves','invert','posterize','threshold','hue-saturation','gradient-map']);
/** Adjustments the shader has a formula for, or can draw from a table of the filter's results. */
function gpuAdjusts(filterId: string): boolean { if (ownShader.has(filterId)) return true; const f = getFilter(filterId); return !!f && (!!f.tone || !!f.colourMap); }
function adjustmentLut(filterId: string, values: Record<string, unknown>): Uint8ClampedArray {
  const key = filterId + JSON.stringify(values); let lut = luts.get(key); if (lut) return lut;
  const known = filterTables(getFilter(filterId)!, values as never);
  if (known) {
    lut = new Uint8ClampedArray(1024);
    for (let i = 0; i < 256; i++) lut.set([known[0][i]!, known[1][i]!, known[2][i]!, 255], i * 4);
    if (luts.size > 512) luts.clear(); luts.set(key, lut); return lut;
  }
  const ramp = newCanvas(256, 1), c = ctx2d(ramp), image = c.createImageData(256, 1);
  for (let i = 0; i < 256; i++) image.data.set([i, i, i, 255], i * 4); c.putImageData(image, 0, 0);
  lut = ctx2d(getFilter(filterId)!.apply(ramp, values as never)).getImageData(0, 0, 256, 1).data;
  if (luts.size > 512) luts.clear(); luts.set(key, lut); return lut;
}
const patternBytes=new WeakMap<HTMLCanvasElement,Uint8ClampedArray>();
// Read once: repeated readbacks can demote the shared Canvas pattern to
// software and change its subpixel sampling in the CPU reference renderer.
function patternData(tile:HTMLCanvasElement):Uint8ClampedArray {let pixels=patternBytes.get(tile);if(!pixels){pixels=ctx2d(tile).getImageData(0,0,32,32).data;patternBytes.set(tile,pixels);}return pixels;}
const boxes = new WeakMap<HTMLCanvasElement, { id:number; box:{x0:number;y0:number;x1:number;y1:number}|null }>();
function pixelBox(canvas: HTMLCanvasElement) { const id=contentRef(canvas).id, cached=boxes.get(canvas); if(cached?.id===id)return cached.box; const box=exactBounds(ctx2d(canvas).getImageData(0,0,canvas.width,canvas.height).data,canvas.width,canvas.height); boxes.set(canvas,{id,box}); return box; }
type Box = { x0: number; y0: number; x1: number; y1: number };
/** Pictures kept for a layer with this style: its body with what lies inside it, and one for each effect below or above. */
function storedPlanes(styles: Layer['styles']): number {
  let n = 1;
  if (styleIsActive(styles)) for (const e of liveEffects(styles)) {
    if (e.kind === 'dropShadow' || e.kind === 'outerGlow') n++;
    else if (e.kind === 'bevelEmboss' && e.style !== 'inner') n += 2;
  }
  return n;
}
/**
 * The grid a styled leaf's effects are computed on, as compositor.styled()
 * frames it: the layer's pixel box plus the effects' reach, at full
 * resolution or, zoomed out, at one effect sample per view pixel (a first
 * draft's size cap included). `vs` is the view's resolution step.
 */
function leafFrame(layer: Layer, known: Box, vs: number) {
  const ls = maxScaleOf(layer), reach = styleReach(layer.styles!);
  const lpad = Math.ceil(reach / Math.max(1e-3, ls)) + 3, lx0 = known.x0 - lpad, ly0 = known.y0 - lpad, lw = known.x1 - known.x0 + 2 * lpad, lh = known.y1 - known.y0 + 2 * lpad;
  const sourceW = layer.surface?.width ?? layer.canvas.width, sourceH = layer.surface?.height ?? layer.canvas.height, vpad = reach * vs + 3;
  const limit = vs < 1 ? Math.min(1_000_000, Math.max(64, (sourceW * ls * vs + 2 * vpad) * (sourceH * ls * vs + 2 * vpad))) : Infinity;
  const res = Math.max(1, Math.sqrt(lw * lh / limit)), gw = Math.ceil(lw / res), gh = Math.ceil(lh / res);
  return { ls, lx0, ly0, res, gw, gh, frame: { x: lx0, y: ly0, res, sx: lw / (gw * res), sy: lh / (gh * res) } };
}
/**
 * The same grid for a turned layer: upright, on document pixels (see
 * `uprightBox`), so `lx0`/`ly0` are document pixels from the layer's `x`/`y`
 * and the plane's scales are already in the pixels drawn on it.
 */
function uprightFrame(layer: Layer, known: Box, vs: number) {
  const b = uprightBox(layer, known), reach = styleReach(layer.styles!), pad = Math.ceil(reach) + 3, vpad = reach * vs + 3;
  const lx0 = b.x - pad, ly0 = b.y - pad, lw = b.w + 2 * pad, lh = b.h + 2 * pad;
  const limit = vs < 1 ? Math.min(1_000_000, Math.max(64, (b.w * vs + 2 * vpad) * (b.h * vs + 2 * vpad))) : Infinity;
  const res = Math.max(1, Math.sqrt(lw * lh / limit)), gw = Math.ceil(lw / res), gh = Math.ceil(lh / res);
  // The frame as the overlays read it: from the corner of the content box.
  return { ls: 1, lx0, ly0, res, gw, gh, frame: { x: -pad, y: -pad, res, sx: 1, sy: 1 }, box: b };
}
/** What stands in for a turned layer once its pixels are on the upright grid: its effects over an upright box. */
const uprightLayers = new WeakMap<Layer, { key: string; layer: Layer }>();
const uprightBoxes = new WeakMap<Layer, Box>();
function uprightLayer(layer: Layer, box: Rect): Layer {
  const key = box.x + ',' + box.y + ',' + box.w + ',' + box.h, kept = uprightLayers.get(layer);
  if (kept?.key === key && kept.layer.styles === layer.styles) return kept.layer;
  const surface = new TiledSurface(Math.max(1, box.w), Math.max(1, box.h), 0);
  // Not a spread: that reads `canvas` and `mask`, which rasterises the whole layer.
  const flat = attachSurface(Object.assign(snapshotLayer(layer), { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, maskEnabled: false }), surface);
  uprightBoxes.set(flat, { x0: 0, y0: 0, x1: box.w, y1: box.h }); uprightLayers.set(layer, { key, layer: flat });
  return flat;
}
/**
 * Exact alpha boxes from tiles, the CPU's exactBounds of the whole raster.
 * Tiles never change (a write makes new ones), so each is scanned once; a
 * layer's box is the union of its tiles'. Reading the materialized raster
 * instead capped this at 1 MP of resident tiles: a transform rasterised past
 * that turned the whole engine off ('overlay-raster').
 */
const tileBoxes = new Map<number, Box | null>();
const surfaceBoxes = new WeakMap<TiledSurface, { version: number; box: Box | null }>();
/** One readable canvas per tile size: each scan draws and reads it in one synchronous step. */
const scanContexts = new Map<string, OffscreenCanvasRenderingContext2D>();
function scanContext(w: number, h: number): OffscreenCanvasRenderingContext2D {
  const key = w + 'x' + h; let x = scanContexts.get(key);
  if (!x) scanContexts.set(key, x = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })!);
  return x;
}
async function scanTile(tile: Tile, rawTile?: RawTileSource): Promise<void> {
  if (tile.missing || tileBoxes.has(tile.id)) return;
  // Written with its box in reach: no store read, no scan.
  if (tile.alphaBox !== undefined) { tileBoxes.set(tile.id, tile.alphaBox); return; }
  if (tile.pending) await tile.pending;
  let box: Box | null;
  if (tile.solid !== undefined) box = tile.solid >>> 24 ? { x0: 0, y0: 0, x1: tile.width, y1: tile.height } : null;
  else {
    const raw = tile.wasmId !== undefined && rawTile ? await rawTile(tile) : undefined;
    if (raw) box = alphaBox(raw, tile.width, tile.height, TILE * 4);
    else {
      if (!tile.hot) await ensureHot(tile, false);
      if (!tile.hot) return;
      const x = scanContext(tile.width, tile.height);
      x.clearRect(0, 0, tile.width, tile.height); x.drawImage(tile.hot, 0, 0);
      box = alphaBox(x.getImageData(0, 0, tile.width, tile.height).data, tile.width, tile.height, tile.width * 4);
    }
  }
  // Bounded, oldest first: clearing the map dropped every box at once, and a
  // surface made of those tiles (a stroke copy) then read 64 MB of tiles back
  // to learn one unchanged box.
  if (tileBoxes.size >= 65536) for (const key of tileBoxes.keys()) { tileBoxes.delete(key); if (tileBoxes.size <= 49152) break; }
  tileBoxes.set(tile.id, box);
}
/** What is known of a tile's alpha box without reading it: undefined when nothing is. */
export function knownTileBox(tile: Tile): Box | null | undefined {
  return tile.alphaBox !== undefined ? tile.alphaBox : tileBoxes.get(tile.id);
}
/** A surface's exact box in its pixels; undefined until its tiles are scanned. */
export function surfaceBox(s: TiledSurface): Box | null | undefined {
  const hit = surfaceBoxes.get(s); if (hit?.version === s.tilesVersion) return hit.box;
  if (s.fill >>> 24) return { x0: 0, y0: 0, x1: s.width, y1: s.height };
  let out: Box | null = null;
  for (const [index, tile] of s.tiles) {
    const b = tileBoxes.has(tile.id) ? tileBoxes.get(tile.id) : tile.alphaBox;
    if (b === undefined) return undefined; if (!b) continue;
    const tx = (index % s.cols) * TILE, ty = Math.floor(index / s.cols) * TILE, r = { x0: tx + b.x0, y0: ty + b.y0, x1: tx + b.x1, y1: ty + b.y1 };
    out = out ? { x0: Math.min(out.x0, r.x0), y0: Math.min(out.y0, r.y0), x1: Math.max(out.x1, r.x1), y1: Math.max(out.y1, r.y1) } : r;
  }
  surfaceBoxes.set(s, { version: s.tilesVersion, box: out }); return out;
}
/** Scan the tiles of every styled leaf whose box is not known yet. Returns true if all styled tiles were scanned (none missing). */
async function prepareBoxes(doc: DocState, rawTile?: RawTileSource): Promise<boolean> {
  const work: Promise<void>[] = [];
  let hasMissing = false;
  for (const l of doc.layers) if (l.kind !== 'group' && l.surface && styleIsActive(l.styles) && surfaceBox(l.surface) === undefined) for (const t of l.surface.tiles.values()) { if (t.missing) { hasMissing = true; continue; } if (!tileBoxes.has(t.id)) work.push(scanTile(t, rawTile)); }
  await Promise.all(work);
  return !hasMissing;
}
/** A layer's exact pixel box: from its tiles when scanned, else its raster. */
function layerBox(layer: Layer): Box | null {
  const s = layer.surface;
  if (s) {
    const b = surfaceBox(s);
    if (b !== undefined) return b;
    for (const t of s.tiles.values()) {
      if (t.missing) {
        const sb = s.bounds();
        return sb ? { x0: sb.x, y0: sb.y, x1: sb.x + sb.w, y1: sb.y + sb.h } : null;
      }
    }
  }
  return pixelBox(layer.canvas);
}
const sources = new WeakMap<HTMLCanvasElement, { id: number; surface: TiledSurface }>();
function surfaceOf(layer: Layer, mask = false): TiledSurface | undefined {
  if (mask ? layer.maskSurface : layer.surface) return mask ? layer.maskSurface : layer.surface;
  const canvas = mask ? layer.mask : layer.canvas; if (!canvas) return;
  const id = contentRef(canvas).id, cached = sources.get(canvas); if (cached?.id === id) return cached.surface;
  const surface = TiledSurface.fromCanvas(canvas); sources.set(canvas, { id, surface }); return surface;
}
/** `stable`: the engine's layer lists are never edited, so one index serves all readers of a list. */
const stableChildren = new WeakMap<readonly Layer[], Map<number | null, Layer[]>>();
/** From this many dragged layers on, a gesture's frames move whole groups by their kept picture. */
const CARRY_MANY = 300;
/** Whether a layer has an effect laid over its content box. */
const overlaid = (l: Layer): boolean => liveEffects(l.styles!).some(e => e.kind === 'gradientOverlay' || e.kind === 'patternOverlay');
function childMap(doc: DocState, stable = false): Map<number | null, Layer[]> {
  if (!stable) return childrenIndex(doc.layers);
  let map = stableChildren.get(doc.layers);
  if (!map) stableChildren.set(doc.layers, map = childrenIndex(doc.layers));
  return map;
}
/** Reject unsupported effects only when they can reach this cell. Bounds stay
 * conservative: a backdrop adjustment makes its ancestor unbounded, and a
 * styled ancestor keeps the complete subtree as its effect input. */
function tileScene(doc: DocState, area: Rect, wholeGroups = false, stable = false): DocState {
  const index=childMap(doc,stable),items=(id:number|null)=>index.get(id)??[];
  const reaches=new Map<number,Rect|null|undefined>(), clipRelated=new Set<number>();
  for(const parent of index.keys()){let base:Layer|undefined;for(const l of items(parent)){if(!l.clip)base=l;else if(base){clipRelated.add(base.id);clipRelated.add(l.id);}}}
  const reach=(l:Layer,depth=0):Rect|null|undefined=>{
    if(reaches.has(l.id))return reaches.get(l.id);
    if(depth>64||l.kind==='adjustment'||clipRelated.has(l.id))return undefined;
    if(!l.visible||l.opacity<=0)return null;
    let box:Rect|null=null;
    if(l.kind==='group'){
      for(const c of items(l.id)){const r=reach(c,depth+1);if(r===undefined){reaches.set(l.id,undefined);return undefined;}if(r)box=box?union(box,r):r;}
    }else{const b=l.surface?l.surface.bounds():contentBounds(l.canvas);if(b)box=boundsOf(placementOf(l),b.x,b.y,b.w,b.h);}
    if(box)box=roundOut(box,styleIsActive(l.styles)?styleReach(l.styles)+3:2);
    reaches.set(l.id,box);return box;
  };
  const keep=new Set<number>();
  const subtree=(id:number,depth=0)=>{if(depth>64)return;for(const c of items(id)){keep.add(c.id);if(c.kind==='group')subtree(c.id,depth+1);}};
  const walk=(parent:number|null,depth=0)=>{if(depth>64)return;for(const l of items(parent)){if(!l.visible||l.opacity<=0)continue;const r=reach(l);if(r===null||r&&!intersect(r,area))continue;keep.add(l.id);if(l.kind==='group'){if(styleIsActive(l.styles)||wholeGroups&&(l.passThrough===false||groupMasked(l)||l.opacity<1))subtree(l.id);else walk(l.id,depth+1);}}};
  walk(null);return {...doc,layers:doc.layers.filter(l=>keep.has(l.id))};
}
/** Why a scene must stay on the CPU, or null. `requireHot` is false on the
 * main thread deciding for the engine worker, which holds every tile hot. */
/** Modes whose result alpha is the union of both inputs' alpha. */
const UNION_MODES = new Set<string>(['source-over','multiply','screen','overlay','darken','lighten','color-dodge','color-burn','hard-light','soft-light','difference','exclusion','hue','saturation','color','luminosity','lighter']);
export function gpuUnsupported(doc: DocState, requireHot = true, stable = false): string | null {
  return gpuRefusals(doc, requireHot, 1, stable)[0]?.reason ?? null;
}
/** A layer the GPU cannot draw, and why. `id` is the subtree a per-subtree
 * refusal would hand to the CPU; -1 is the document itself (its matte). */
export interface Refusal { id: number; name: string; reason: string }
/**
 * Every reason a document would stay on the CPU, with the layer each one
 * belongs to.
 *
 * `gpuUnsupported` stops at the first: enough to decide the route, useless to
 * the person reading "GPU refused: pass-through-opacity" on a 4,000 layer
 * document. This is the same walk, returning what it found instead of only
 * whether it found something: the status line names the layer, and a refusal
 * per subtree (the GPU drawing the rest and asking the CPU for that subtree)
 * needs exactly this list, since each entry is rooted at a layer id.
 *
 * `limit` bounds the walk: callers deciding a route pass 1 and pay what they
 * paid before.
 */
export function gpuRefusals(doc: DocState, requireHot = true, limit = Infinity, stable = false): Refusal[] {
  const out: Refusal[] = [];
  const nameOf = (id: number): string => doc.layers.find((l) => l.id === id)?.name ?? `layer ${id}`;
  if (doc.matte !== 'transparent' && !/^#[0-9a-f]{6}$/i.test(doc.matte)) {
    if (limit <= 0) return out;
    out.push({ id: -1, name: 'document', reason: 'matte' });
    if (out.length >= limit) return out;
  }
  // Built once: the pass-through check below asked the whole layer list for
  // each group's children, which on a deep document is groups times layers.
  const index = childMap(doc, stable);
  for (const l of doc.layers) {
    if (l.kind === 'adjustment' && !gpuAdjusts(l.adjustment?.filterId ?? '')) {
      out.push({ id: l.id, name: l.name, reason: 'adjustment:' + (l.adjustment?.filterId ?? '?') });
      if (out.length >= limit) return out;
    }
    if (!styleIsActive(l.styles)) continue;
    for (const e of liveEffects(l.styles)) {
      if (!gpuEffect(e)) {
        out.push({ id: l.id, name: l.name, reason: 'effect:' + e.kind + (l.kind === 'group' ? ':group' : '') });
        if (out.length >= limit) return out;
      }
      // The overlay spans the layer's exact box: from its scanned tiles, or else a small resident raster.
      // Missing tiles (tileReadiness progressive loading) use temporary tile bounds until swapped in.
      if ((e.kind === 'gradientOverlay' || e.kind === 'patternOverlay') && l.surface && requireHot && surfaceBox(l.surface) === undefined) {
        let anyMissing = false, allHot = true;
        for (const t of l.surface.tiles.values()) { if (t.missing) { anyMissing = true; break; } if (!t.hot) allHot = false; }
        if (!anyMissing && (l.surface.width * l.surface.height > 1048576 || !allHot)) {
          out.push({ id: l.id, name: l.name, reason: 'overlay-raster' });
          if (out.length >= limit) return out;
        }
      }
    }
  }
  // A masked pass-through group is mixed with its backdrop through the mask
  // (flag mixedRoute). Without that path the GPU isolates the group and the
  // frame differs from the CPU one, silently: those documents stay on the CPU.
  // An empty group draws nothing either way.
  for (const l of doc.layers) {
    if (l.kind !== 'group' || l.passThrough === false || styleIsActive(l.styles) || !groupMasked(l)) continue;
    if (flag('mixedRoute')) continue;
    if (!(index.get(l.id) ?? []).some((k) => k.visible && k.opacity > 0)) continue;
    out.push({ id: l.id, name: nameOf(l.id), reason: 'pass-through-mask' });
    if (out.length >= limit) return out;
  }
  return out;
}
/** A frame the GPU refused, classified: see GPUCompositor.frameFailure(). */
class FrameFailure extends Error { constructor(readonly kind: 'lost' | 'validation' | 'out-of-memory') { super(kind); } }
/** A frame stopped early because an interrupt or time limit arrived (0.1). */
class FrameAbandoned extends Error { constructor(readonly reason: 'interrupted' | 'deadline') { super(reason); } }

export class GPUCompositor {
  private device: GPUDevice | null = null;
  private pages: Pages | null = null;
  private pipeline: GPURenderPipeline | null = null;
  private format: GPUTextureFormat = 'rgba16float';
  private initialized: Promise<boolean> | null = null;
  private busy = false;
  /** Frames the GPU has not finished yet: their failure is reported when they finish. */
  private inFlight: Promise<void>[] = [];
  /** At most two frames overlap: the CPU encodes one while the GPU runs the other. */
  private static readonly maxInFlight = 2;
  private tileBusy = false;
  private clearPending = false;
  private disposePending = false;
  private tileStats: Record<string, number> | null = null;
  private graph = (() => {
    const graph = new RenderGraph();
    graph.budgetProvider = () => {
      const total = gpuBudgetMb(this.device) * 1048576;
      if (!flag('gpuUnifiedBudget')) return Math.max(total * 0.25, total - (this.pages?.bytes ?? 0));
      // What the other caches hold, not everything alive: work pictures come and go
      // within a frame, and counted here they pushed out what the frame was showing.
      const kept = (this.pages?.bytes ?? 0) + (this.viewTiles?.bytes ?? 0) + (this.groupTiles?.bytes ?? 0) + this.sdfBytes;
      return Math.max(total * 0.25, total - kept);
    };
    graph.leafInfo = (l, steps) => {
      const box = l.surface ? surfaceBox(l.surface) : undefined; if (!box) return null;
      let unit = 0; for (const step of steps) { if (l.rotation) { unit = Math.max(unit, uprightFrame(l, box, step).res); continue; } const f = leafFrame(l, box, step); unit = Math.max(unit, f.ls * f.res * Math.max(f.frame.sx, f.frame.sy)); }
      return { sig: box.x0 + ',' + box.y0 + ',' + box.x1 + ',' + box.y1, unit };
    };
    return graph;
  })();
  /** Active WebGPU presentation color space ('srgb' by default, or 'display-p3' when flag displayP3 is enabled and supported). */
  outputColorSpace: PredefinedColorSpace = 'srgb';
  private preferredColorSpace(): PredefinedColorSpace {
    if (!flag('displayP3')) return 'srgb';
    try {
      if (typeof matchMedia === 'function' && !matchMedia('(color-gamut: p3)').matches) return 'srgb';
    } catch { /* Worker contexts have no matchMedia; try display-p3 and fall back if configure throws. */ }
    return 'display-p3';
  }
  private configureCanvasContext(ctx: GPUCanvasContext, device: GPUDevice): void {
    const base: GPUCanvasConfiguration = {
      device,
      format: navigator.gpu.getPreferredCanvasFormat(),
      alphaMode: 'premultiplied',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
    };
    const want = this.preferredColorSpace();
    if (want === 'display-p3') {
      try {
        ctx.configure({ ...base, colorSpace: 'display-p3' });
        this.outputColorSpace = 'display-p3';
        return;
      } catch { /* Fall back to sRGB if browser/driver rejects display-p3. */ }
    }
    ctx.configure({ ...base, colorSpace: 'srgb' });
    this.outputColorSpace = 'srgb';
  }
  /** 8.1: Bind an externally transferred OffscreenCanvas as the direct WebGPU output surface. */
  setOutputCanvas(canvas: OffscreenCanvas | null): void {
    this.directCanvas = canvas;
    if (!canvas) {
      this.directContext?.unconfigure();
      this.directContext = null;
      this.useInternalOutput(true);
      return;
    }
    const ctx = canvas.getContext('webgpu');
    this.directContext = ctx;
    if (ctx && this.device) {
      this.configureCanvasContext(ctx, this.device);
    }
    if (ctx) this.useInternalOutput(false);
  }
  /** Temporarily switch between the internal OffscreenCanvas (for bitmap readbacks) and the direct swapchain canvas. */
  useInternalOutput(internal: boolean): void {
    if (internal || !this.directCanvas || !this.directContext) {
      (this as unknown as { canvas: HTMLCanvasElement }).canvas = this.internalCanvas;
      this.context = this.internalContext;
    } else {
      (this as unknown as { canvas: HTMLCanvasElement }).canvas = this.directCanvas as unknown as HTMLCanvasElement;
      this.context = this.directContext;
    }
  }
  /** Layer objects are never written in place (the GPU engine's worker): see `RenderGraph.stable`. */
  set stableLayers(value: boolean) { this.graph.stable = value; }
  private stablePrepared = new WeakSet<readonly Layer[]>();
  private stableUnsupported = new WeakMap<readonly Layer[], string | null>();
  private stableLayerMaps = new WeakMap<readonly Layer[], { parents: Map<number, number | null>; byId: Map<number, Layer>; ids: number[]; hasText: boolean }>();
  private getLayerMaps(doc: DocState): { parents: Map<number, number | null>; byId: Map<number, Layer>; ids: number[]; hasText: boolean } {
    if (this.graph.stable) {
      const hit = this.stableLayerMaps.get(doc.layers);
      if (hit) return hit;
    }
    const parents = new Map<number, number | null>(), byId = new Map<number, Layer>(), ids = new Array<number>(doc.layers.length);
    let hasText = false;
    for (let i = 0; i < doc.layers.length; i++) {
      const layer = doc.layers[i]!;
      ids[i] = layer.id;
      parents.set(layer.id, layer.parent ?? null);
      byId.set(layer.id, layer);
      if (!hasText && layer.visible && layer.opacity > 0 && !!layer.text) hasText = true;
    }
    const res = { parents, byId, ids, hasText };
    if (this.graph.stable) this.stableLayerMaps.set(doc.layers, res);
    return res;
  }
  private tileSceneCache: { doc: DocState; revision: number; area: Rect; wholeGroups: boolean; layers: Layer[] } | null = null;
  private tileSceneCacheHit = false;
  private displayLists = new DisplayListCache();
  private sceneTable = new FlatSceneTable();
  private graphDoc: DocState | null = null;
  private measuringBoxes = false;
  private copyPipelines = new Map<GPUTextureFormat, GPURenderPipeline>();
  lastError = '';
  /**
   * Why the last frame did not reach the screen, when it did not. Only `lost`
   * ends the GPU path: a validation error or an allocation the device refused
   * is this frame's problem, and the next one tries again with less budget.
   */
  lastFailure: '' | 'lost' | 'validation' | 'out-of-memory' | 'budget' | 'abandoned' = '';
  failures = { lost: 0, validation: 0, memory: 0, budget: 0 };
  private injectedFailure: 'validation' | 'out-of-memory' | null = null;
  /** Set by the device's lost handler, before the promise's microtask runs. */
  private deviceGone = false;
  /** The scene version of every item composed in place in the view, when a frame last redrew most of it (prefixStart). */
  private rootMembers: Map<number, number> | null = null;
  /**
   * Frame-sized work textures, kept from one frame to the next. They were
   * created and destroyed every frame (about 18 a frame, 220,000 in a
   * session): the same sizes, asked for again 16 ms later.
   */
  private scratch = new Map<string, { texture: GPUTexture; frame: number; bytes: number }[]>();
  private scratchBytes = 0;
  private scratchFrame = 0;
  private static readonly scratchBudget = 256 * 1048576;
  private static readonly scratchAge = 120;
  private dropScratch(): void { for (const list of this.scratch.values()) for (const e of list) destroyTexture(e.texture); this.scratch.clear(); this.scratchBytes = 0; }
  private trimScratch(needBytes: number): number {
    let freed = 0;
    for (const [key, list] of this.scratch) {
      while (list.length && freed < needBytes) {
        const e = list.shift()!;
        this.scratchBytes -= e.bytes;
        freed += e.bytes;
        destroyTexture(e.texture);
      }
      if (!list.length) this.scratch.delete(key);
      if (freed >= needBytes) break;
    }
    return freed;
  }
  private trimSdf(needBytes: number): number {
    let freed = 0;
    while (freed < needBytes && this.sdfEntries.size > 0) {
      const fk = this.sdfEntries.keys().next().value!;
      const fe = this.sdfEntries.get(fk)!;
      this.sdfEntries.delete(fk);
      this.sdfBytes -= fe.bytes;
      freed += fe.bytes;
      if (this.graph.retire) this.graph.retire(fe.texture); else destroyTexture(fe.texture);
    }
    return freed;
  }
  /** Set when reclaimGpuMemory retired textures or live bytes exceeded the unified limit; flushed at the next safe settle() point. */
  private frameNeedsFlush = false;
  private unifiedBudgetBytes(): number {
    const baseMb = gpuBudgetMb(this.device);
    const manualMem = flagNumber('gpuMemMb', 0);
    const manualNode = flagNumber('gpuNodeMb', 0);
    const effectiveMb = manualMem > 0 && manualNode > 0 ? Math.max(baseMb, manualMem + manualNode) : baseMb;
    return Math.max(32 * 1048576, Math.floor(effectiveMb * 1048576 * this.graph.pressure));
  }
  private syncUnifiedBudget(): void {
    if (!this.device) return;
    setGpuMemoryLimit(this.device, this.unifiedBudgetBytes(), need => this.reclaimGpuMemory(need));
  }
  /** Reclaim GPU memory across all caches and idle pools before a new texture pushes peak over the unified budget.
   * Never calls encoder.finish() directly (callers like stylePlanes hold `encoder` by value); instead marks
   * `frameNeedsFlush` so the next safe `settle()` submits and destroys retired/free textures. */
  private reclaimGpuMemory(needBytes: number): number {
    if (needBytes <= 0 || !this.device) return 0;
    let freed = 0;
    freed += trimTexturePool(this.device, needBytes - freed);
    if (freed < needBytes) freed += this.trimScratch(needBytes - freed);
    if (freed < needBytes) freed += this.trimSdf(needBytes - freed);
    if (freed < needBytes) freed += this.graph.evictArchive(needBytes - freed);
    if (freed < needBytes || gpuLiveBytes(this.device) > this.unifiedBudgetBytes() * 0.85) {
      this.frameNeedsFlush = true;
    }
    return freed;
  }
  private takeScratch(key: string): GPUTexture | undefined { const e = this.scratch.get(key)?.pop(); if (!e) return undefined; this.scratchBytes -= e.bytes; return e.texture; }
  /** After a frame: keep what it borrowed for the next one, within the budget, and let go of sizes no frame asked for lately. */
  private keepScratch(device: GPUDevice, borrowed: GPUTexture[]): void {
    const alive = this.device === device && !this.deviceGone, pooled = flag('gpuScratchPool'), frame = ++this.scratchFrame, bpp = this.format === 'rgba32float' ? 16 : 8;
    const unified = flag('gpuUnifiedBudget');
    const limit = unified ? this.unifiedBudgetBytes() : Infinity;
    const scratchCap = unified ? Math.min(GPUCompositor.scratchBudget, Math.floor(limit * 0.15)) : GPUCompositor.scratchBudget;
    for (const texture of borrowed) {
      const bytes = texture.width * texture.height * bpp;
      if (!alive || !pooled || this.scratchBytes + bytes > (unified && gpuLiveBytes(device) > limit * 0.85 ? scratchCap / 4 : scratchCap)) { destroyTexture(texture); continue; }
      const key = this.format + ':' + texture.width + 'x' + texture.height, list = this.scratch.get(key);
      if (list) list.push({ texture, frame, bytes }); else this.scratch.set(key, [{ texture, frame, bytes }]);
      this.scratchBytes += bytes;
    }
    if (!alive) { this.dropScratch(); return; }
    for (const [key, list] of this.scratch) {
      // Oldest first: a list is pushed in frame order and popped from its end.
      while (list.length && frame - list[0]!.frame > GPUCompositor.scratchAge) { const e = list.shift()!; this.scratchBytes -= e.bytes; destroyTexture(e.texture); }
      if (!list.length) this.scratch.delete(key);
    }
  }
  /**
   * Nothing renders until revive() asks for a device. Without this a render
   * would quietly request a new device and report success for a frame the
   * engine did not draw, so the host never restages the scene on it.
   */
  private awaitingRevive = false;
  /** Work of the last render: passes, table bytes, uploads, submits. */
  lastStats: Record<string, number> = {};
  private readable: GPUTexture | null = null;
  /** The last frame composed, kept so the next one redraws only what changed; `key` is the view it shows. */
  private shown: { device: GPUDevice; texture: GPUTexture; key: unknown[]; approx: boolean } | null = null;
  private nestedShown: GPUCompositor['shown'] = null;
  private cellGrid = new ScreenCellGrid();
  private viewTiles: ViewTilePool | null = null;
  private groupTiles: GroupTilePool | null = null;
  private stackSections: StackSectionPool | null = null;
  /** Persistent per-layer signed distance field cache (2.6), bounded to 64 MB. */
  private sdfEntries = new Map<string, { texture: GPUTexture; bytes: number }>();
  private sdfBytes = 0;
  private static readonly sdfBudget = 64 * 1048576;
  private dropSdfCache(): void {
    for (const e of this.sdfEntries.values()) destroyTexture(e.texture);
    this.sdfEntries.clear();
    this.sdfBytes = 0;
  }
  private sdfCacheFor(key: string): { get(): GPUTexture | null; put(tex: GPUTexture): void } {
    return {
      get: () => {
        const hit = this.sdfEntries.get(key);
        if (!hit) return null;
        // Refresh LRU order (Map insertion order)
        this.sdfEntries.delete(key);
        this.sdfEntries.set(key, hit);
        return hit.texture;
      },
      put: (tex: GPUTexture) => {
        const bytes = tex.width * tex.height * 16;
        const old = this.sdfEntries.get(key);
        const dropTex = (t: GPUTexture) => { if (this.graph.retire) this.graph.retire(t); else destroyTexture(t); };
        if (old) { dropTex(old.texture); this.sdfBytes -= old.bytes; this.sdfEntries.delete(key); }
        if (bytes > GPUCompositor.sdfBudget / 2) { dropTex(tex); return; }
        while (this.sdfBytes + bytes > GPUCompositor.sdfBudget && this.sdfEntries.size > 0) {
          const fk = this.sdfEntries.keys().next().value!;
          const fe = this.sdfEntries.get(fk)!;
          this.sdfEntries.delete(fk);
          this.sdfBytes -= fe.bytes;
          dropTex(fe.texture);
        }
        this.sdfEntries.set(key, { texture: tex, bytes });
        this.sdfBytes += bytes;
      },
    };
  }
  /** Per-frame time budget in ms (0 = unlimited for deterministic unit tests; EngineRuntime sets 8/12 ms). */
  frameBudgetMs = 0;
  /** What the last frame took besides making new pictures of groups and effects. */
  private restMs = 0;
  /**
   * The last settled frame left pictures for later and could not keep all it made:
   * the next one would start where that one did and stop where it stopped, forever.
   * It is drawn whole instead.
   */
  private finishWhole = false;
  /**
   * Frames in a row that left layers for the next one. Each such frame draws
   * the whole view again, and the groups around what it added: a zoom step past
   * 25 % on 10,000 layers took 65 of them, 14 seconds for what eight do in 7.
   * So each may work twice as long as the one before. Input still ends any of
   * them at once (cutShort), so nothing waits for a long one.
   */
  private slices = 0;
  /** Optional pointer position in document space for tile settling priority (3.2). */
  pointerDoc: { x: number; y: number } | null = null;
  /** Item 27: True when settling a pure camera/zoom change so view tiles sharpen progressively from pointerDoc outwards. */
  sharpenFromPointer = false;
  /** When true (N4/N14 idle warming), populate caches/viewTiles without resizing `canvas` or overwriting `shown` / swapchain. */
  backgroundWarm = false;
  /** The canvas the kept view tiles were flattened on: another matte or size voids them all. */
  private viewTileBase = '';
  /** Damage kept back because its cells wait for tiles: the next frame owes it too. */
  private owed: Rect | null = null;
  /** A stroke's frames left effects as they were: the first settled frame redraws the view. */
  private fxOwed = false;
  /** Set by the host: some tile of the scene has no pixels yet. */
  mayMiss = true;
  /** The last frame was asked to show a drag through sections and cannot: draw the moved layers instead. */
  sectionRefused = false;
  private sections: SectionCache | null = null;
  private strokeFx: StrokeShader | null = null;
  private liveStroke: { layerId: number; colorRgba: [number, number, number, number]; opacity: number; erase: boolean; dirtyLayerRect: Rect | null } | null = null;
  private liveStrokeDirty: Rect | 'all' | null = null;
  private liveRecipePreview: { layerId: number; node: RecipeNode } | null = null;
  private liveRecipeDirty = false;
  private liveDrag: { serial: number; ids: Set<number>; matrix: readonly [number, number, number, number, number, number] } | null = null;
  readonly layerIndex = new CellLayerIndex();
  private indexed: { layers: readonly Layer[]; revision: number; width: number; height: number } | null = null;
  /** Missing tile IDs encountered on the last frame (Part 3 `tileReadiness`). */
  lastWaitingTiles: number[] = [];
  private boxesMeasured = false;
  /** The presentation canvas; in a worker an OffscreenCanvas whose frames
   * leave as GPU-backed bitmaps (transferToImageBitmap), never read back. */
  readonly canvas: HTMLCanvasElement;
  private readonly internalCanvas: HTMLCanvasElement;
  private context: GPUCanvasContext | null = null;
  private internalContext: GPUCanvasContext | null = null;
  private directCanvas: OffscreenCanvas | null = null;
  /** The next frame goes to the direct canvas as well as to the bitmap; `directSeeded` says it did. */
  seedDirect = false;
  directSeeded = false;
  private directContext: GPUCanvasContext | null = null;
  constructor(canvas?: HTMLCanvasElement, private rawTile?: RawTileSource, private deviceLost?: () => void) {
    this.internalCanvas = canvas ?? (typeof document === 'undefined' ? new OffscreenCanvas(1, 1) as unknown as HTMLCanvasElement : document.createElement('canvas'));
    this.canvas = this.internalCanvas;
  }
  get pageCount(): number { return this.pages?.count ?? 0; }
  get memoryStats() { const s = this.device ? textureStats(this.device) : { bytes: 0, peakBytes: 0, created: 0, destroyed: 0 }; return { pageBytes: this.pages?.bytes ?? 0, pageCapacity: this.pages?.capacity ?? 0, nodeBytes: this.graph.bytes, textureBytes: s.bytes, peakTextureBytes: s.peakBytes, texturesCreated: s.created, texturesDestroyed: s.destroyed, unifiedBudgetBytes: this.unifiedBudgetBytes() }; }
  /** There is a GPU here. When it still gives no device its memory is full, by this program or another one: worth asking again. */
  adapterFound = false;
  async initialize(): Promise<boolean> {
    // After a lost device a fresh one alone is not enough: render() keeps
    // answering "lost" until the old device's textures and caches are gone,
    // which is what revive() does. Asking to initialize means asking for that.
    if (this.awaitingRevive) return this.revive();
    return this.initialized ??= (async () => {
      if (!navigator.gpu) return false;
      const adapter = await navigator.gpu.requestAdapter(); if (!adapter) return false;
      this.adapterFound = true;
      // The atlas is one texture array: ask for the adapter's real layer limit
      // (2048 on desktop GPUs) instead of the default 256.
      const features: GPUFeatureName[] = [];
      if (adapter.features.has('shader-f16')) features.push('shader-f16');
      if (flag('gpuBc7Pages') && adapter.features.has('texture-compression-bc')) features.push('texture-compression-bc');
      // Profiling only (flag gpuTimestamps): what the frame costs on the GPU,
      // which no CPU span can tell apart from work waiting on the queue.
      if (flag('gpuTimestamps') && adapter.features.has('timestamp-query')) features.push('timestamp-query');
      const device = await adapter.requestDevice({ requiredFeatures: features, requiredLimits: { maxTextureArrayLayers: Math.min(2048, adapter.limits.maxTextureArrayLayers) } });
      device.addEventListener('uncapturederror', event => { this.lastError = event.error.message; });
      this.deviceGone = false;
      this.device = device; this.format = device.features.has('shader-f16') ? 'rgba16float' : 'rgba32float'; this.pages = new Pages(device, this.rawTile);
      this.syncUnifiedBudget();
      const mainModule = device.createShaderModule({ code: shader });
      const mainPipeline = device.createRenderPipelineAsync({ layout: 'auto', vertex: { module: mainModule, entryPoint: 'vertex' }, fragment: { module: mainModule, entryPoint: 'fragment', targets: [{ format: this.format }] }, primitive: { topology: 'triangle-list' } });
      // 5.6: Precompile effect, rect-core, and placed pipelines asynchronously so first use never stalls.
      // All at once with the main one: built after it, they were still missing when the first frame needed them.
      void Promise.all([
        warmStylePipelines(device),
        warmEffectAtlasPipelines(device),
        warmAlphaEffectsPipeline(device),
        warmDistancePipelines(device),
        warmRectPipelines(device, this.format),
        warmTransformOverlayPipeline(device, navigator.gpu.getPreferredCanvasFormat()),
        warmBatchPipeline(device, 'rgba16float'),
        warmTileComposePipelines(device, this.format),
        warmComputeFilterPipelines(device),
        warmBoundsPipeline(device),
        warmDisplayPipeline(device, navigator.gpu.getPreferredCanvasFormat(), display, formatsOf(displayPipelines, device)),
        warmDisplayPipeline(device, navigator.gpu.getPreferredCanvasFormat(), cellDisplay, formatsOf(cellDisplayPipelines, device)),
        warmDisplayPipeline(device, 'rgba16float', display, () => this.device === device ? this.copyPipelines : new Map()),
        (async () => {
          if (placedPipelines.has(device)) return;
          const pm = device.createShaderModule({ code: placedShader(blend) });
          const pp = await device.createRenderPipelineAsync({ layout: 'auto', vertex: { module: pm, entryPoint: 'vertex' }, fragment: { module: pm, entryPoint: 'fragment', targets: [{ format: this.format }] } });
          if (!placedPipelines.has(device)) placedPipelines.set(device, pp);
        })(),
      ]).catch(() => {});
      this.pipeline = await mainPipeline;
      this.internalContext = this.internalCanvas.getContext('webgpu'); if (!this.internalContext) return false;
      this.configureCanvasContext(this.internalContext, device);
      if (this.directCanvas) {
        this.directContext = this.directCanvas.getContext('webgpu');
        if (this.directContext) this.configureCanvasContext(this.directContext, device);
      }
      this.useInternalOutput(!this.directCanvas || !this.directContext);
      if (!this.context) return false;
      void device.lost.then(info => { if (this.device !== device) return; if (info.reason !== 'destroyed') shrinkGpuBudget(); this.deviceGone = true; this.awaitingRevive = true; clearGpuMemoryLimit(device); destroyTileComposeBuffers(device); this.graph.clear();this.dropScratch();clearTexturePool(device);this.copyPipelines.clear();destroyTexture(this.readable); this.readable = null; this.pages?.destroy(); this.pages = null; this.dropDeviceCaches(); this.device = null; this.initialized = null; this.deviceLost?.(); globalThis.dispatchEvent(new Event('lossy-gpu-lost')); });
      return true;
    })().catch(() => false).then(ok => { /* Asked again next time: right after a loss the memory may not be free yet. */ if (!ok) this.initialized = null; return ok; });
  }
  /** The pattern tiles' pixels: reading a canvas back waits for the graphics process, a fifth of a second in a first frame. */
  warmCanvases(): void { for (const p of PATTERNS) patternData(patternTile(p.id)); }
  /** What only makes sense on the device it was made with, or after a frame that may be half drawn. */
  private dropDeviceCaches(): void {
    this.viewTiles?.destroy(); this.viewTiles = null;
    this.groupTiles?.destroy(); this.groupTiles = null;
    this.stackSections?.destroy(); this.stackSections = null;
    this.dropSdfCache();
    this.sections?.destroy(); this.sections = null;
    this.strokeFx?.destroy(); this.strokeFx = null; this.liveStroke = null; this.liveStrokeDirty = 'all';
    this.owed = null;
  }
  setRecipePreview(preview: { layerId: number; node: RecipeNode } | null): void {
    const before = this.liveRecipePreview;
    if (before === preview || before && preview && before.layerId === preview.layerId && before.node === preview.node) return;
    this.liveRecipePreview = preview;
    this.liveRecipeDirty = true;
  }

  /** For a drag drawn layer by layer: `before` is the document without it, whose kept pictures are moved along. */
  setCarried(drag: { serial: number; ids: readonly number[]; matrix: Affine } | null, before?: DocState): void {
    if (!drag || !before) { this.carried = null; return; }
    if (this.carried?.serial === drag.serial) { this.carried.matrix = drag.matrix; return; }
    this.carried = { serial: drag.serial, ids: new Set(drag.ids), matrix: drag.matrix, whole: new Map() };
    this.graph.scene(before, surfaceOf); this.graph.markCarried(drag.serial);
  }
  /** 8.3: Transform bounding box rendered on the swapchain in the same WebGPU submit as the layers. */
  private transformBox: EngineTransformBox | null = null;
  setTransformBox(box: EngineTransformBox | null): void { this.transformBox = box; }
  /** 4.1: Shared GPU drag transform for top-level plain leaves (zero layer cloning per drag frame). */
  private matrixDrag: LiveDragTransform | null = null;
  private matrixDragDirty = false;
  setMatrixDrag(drag: LiveDragTransform | null): void {
    if (this.matrixDrag || drag) this.matrixDragDirty = true;
    this.matrixDrag = drag;
  }
  /** The drag whose layers the document drawn has in their dragged places; `whole`: the groups that move with it entirely. */
  private carried: { serial: number; ids: ReadonlySet<number>; matrix: Affine; whole: Map<number, boolean> } | null = null;
  /**
   * Show the scene with these layers moved, through the section cache, or null
   * for the scene as it is. A frame that cannot (see planSections) is not drawn
   * and sets `sectionRefused`.
   */
  setDrag(drag: { serial: number; ids: readonly number[]; matrix: readonly [number, number, number, number, number, number] } | null): void {
    if (!drag) {
      this.liveDrag = null;
      // N4: Keep pre-warmed SectionCache alive across setDrag(null) so a drag that
      // starts immediately after selection pre-warm hits the cached sections on frame 1.
      if (!flag('warmSelectedSections')) this.sections?.clear();
      return;
    }
    this.liveDrag = { serial: drag.serial, ids: this.liveDrag?.serial === drag.serial ? this.liveDrag.ids : new Set(drag.ids), matrix: drag.matrix };
  }
  /** Whether the coverage of a stroke on this layer is held, so its next piece can be added to it. */
  hasStroke(layerId: number): boolean { return this.liveStroke?.layerId === layerId; }

  /** Update GPU live stroke coverage texture and parameters (Part 8.3 `strokeShader`). */
  setLiveStroke(s: {
    layerId: number;
    width: number;
    height: number;
    colorWord: number;
    opacity: number;
    erase: boolean;
    reset: boolean;
    dx?: number;
    dy?: number;
    dw?: number;
    dh?: number;
    bytes?: Uint8Array;
  }): void {
    if (!this.device || !flag('strokeShader')) return;
    this.strokeFx ??= new StrokeShader(this.device);
    this.strokeFx.retire = this.graph.retire;
    if (s.reset) this.strokeFx.clear();
    this.strokeFx.ensureTexture(s.width, s.height);
    let dirtyLayerRect: Rect | null = this.liveStroke?.layerId === s.layerId && !s.reset ? this.liveStroke.dirtyLayerRect : null;
    if (s.reset) this.liveStrokeDirty = 'all';
    if (s.bytes && s.dw && s.dh) {
      this.strokeFx.uploadDirty(s.dx ?? 0, s.dy ?? 0, s.dw, s.dh, s.bytes);
      dirtyLayerRect = union(dirtyLayerRect, rect(s.dx ?? 0, s.dy ?? 0, s.dw, s.dh));
    }
    this.liveStroke = {
      layerId: s.layerId,
      colorRgba: [
        (s.colorWord & 255) / 255,
        ((s.colorWord >>> 8) & 255) / 255,
        ((s.colorWord >>> 16) & 255) / 255,
        ((s.colorWord >>> 24) & 255) / 255,
      ],
      opacity: s.opacity,
      erase: s.erase,
      dirtyLayerRect,
    };
  }

  clearStrokeCoverage(): void {
    if (this.liveStroke) this.liveStrokeDirty = 'all';
    this.liveStroke = null;
    this.strokeFx?.clear();
  }

  // Unknown effects remain a CPU tile: accepting a shader subset would silently lose pixels.
  supports(doc: DocState): boolean { return this.unsupported(doc) === null; }
  /** Why a scene must stay on the CPU, or null. Gradient and pattern
   * overlays read the layer's exact pixel box from its canvas, so they need a
   * small, resident raster. */
  unsupported(doc: DocState): string | null { return gpuUnsupported(doc, true, this.graph.stable); }
  /**
   * The graph follows the whole document. A box measure renders a group on
   * its own in the middle of this render; without graphDoc set, its scene()
   * read that mini document as a structural change of everything.
   */
  async render(doc: DocState, view: { rect: Rect; scale: number }, readable = true, supportChecked = false): Promise<boolean> {
    const own = !this.graphDoc && !this.measuringNested && !this.measuringBoxes; if (own) this.graphDoc = doc;
    if (own) await prepareBoxes(doc, this.rawTile);
    try { return await this.renderView(doc, view, readable, supportChecked); } finally { if (own) this.graphDoc = null; }
  }
  /** Whether the group tiles and the full-size layer tiles that `area` shows at `step` fit in their caches together. */
  private cachesHold(doc: DocState, area: Rect, step: number, candidateIndices?: readonly number[]): boolean {
    const groupRoom = (this.groupTiles?.capacity ?? groupTileCapacity(this.device!, this.format)) * .9, pageRoom = (this.pages?.capacity ?? Infinity) * .9;
    let groups = 0, pages = 0;
    const check = (l: Layer): boolean => {
      if (!l.visible || l.opacity <= 0) return true;
      const large = l.kind === 'group' && !styleIsActive(l.styles) && (l.passThrough === false || l.opacity < 1 || groupMasked(l));
      const full = !!l.surface && levelForScale(step * maxScaleOf(l)) === 0;
      if (!large && !full) return true;
      const b = this.graph.bounds(l.id), seen = b && intersect(b, area); if (!b || !seen) return true;
      if (large && Math.max(b.w, b.h) * step > 512) groups += (Math.ceil(seen.w * step / GROUP_TILE) + 1) * (Math.ceil(seen.h * step / GROUP_TILE) + 1);
      if (full) pages += Math.ceil(l.surface!.tiles.size * Math.min(1, seen.w * seen.h / Math.max(1, b.w * b.h)));
      return groups <= groupRoom && pages <= pageRoom;
    };
    if (candidateIndices) {
      for (let i = 0; i < candidateIndices.length; i++) {
        const l = doc.layers[candidateIndices[i]!];
        if (l && !check(l)) return false;
      }
      return true;
    }
    for (const l of doc.layers) {
      if (!check(l)) return false;
    }
    return true;
  }
  private async renderView(doc: DocState, view: { rect: Rect; scale: number }, readable: boolean, supportChecked = false): Promise<boolean> {
    // Claim the compositor before the first await: two renders interleaving their
    // page uploads hand two tiles the same atlas page.
    if (this.busy || !supportChecked && !this.supports(doc)) return false;
    if (flag('gpuGraph') && !this.measuringBoxes && !await this.exactGroupBoxes(this.graphDoc ?? doc, view.scale)) return false;
    if (this.busy) return false;
    if (this.awaitingRevive) { this.lastFailure = 'lost'; return false; }
    this.busy = true;
    if (!await this.initialize() || !this.device || !this.pipeline || !this.context) { this.busy = false; return false; }
    this.pages ??= new Pages(this.device, this.rawTile);
    this.lastError = ''; this.lastFailure = ''; const end = tracer.begin('GPU compose', 'render');
    const device = this.device, pages = this.pages, textures: GPUTexture[] = [], borrowed: GPUTexture[] = [], buffers: GPUBuffer[] = [], effectsResources: {dispose():void}[] = [], arenas: Arena[] = [];
    // What the graph drops while this frame is drawn: destroyed once the commands reading it are submitted.
    const retired: GPUTexture[] = [], retireBefore = this.graph.retire; this.graph.retire = t => { retired.push(t); };
    if (this.stackSections) this.stackSections.retire = this.graph.retire;
    const uploadsBefore = pages.uploads, reuploadsBefore = pages.reuploads, bytesBefore = pages.uploadBytes;
    const graph = flag('gpuGraph') && !this.measuringBoxes ? this.graph : null;
    let step = resolutionStep(view.scale);
    let stepDowngraded = 0;
    let graphSceneMs = 0;
    let frameEncoder: GPUCommandEncoder | null = null;
    let frameArena: Arena | null = null;
    let owedBefore: Rect | null = null;
    /** View pieces stored by this frame so far. */
    const keptPieces: { tx: number; ty: number }[] = [];
    let fxOwedBefore = false;
    try {
      const layerMaps = this.getLayerMaps(doc);
      // exactGroupBoxes() just ran scene() for this render; once is enough.
      if(graph){
        if(!this.sceneFresh)graphSceneMs+=graph.scene(this.graphDoc??doc,surfaceOf);
        const useFlat = flag('flatSceneTable');
        const dirtyIds = graph.lastDirtyRevision === graph.sceneRevision ? graph.lastDirtyIds : null;
        if (useFlat) this.sceneTable.sync(doc.layers, graph.sceneRevision, id => graph.bounds(id), dirtyIds);
        // Keep CellLayerIndex synced BEFORE the 0.3 budget estimator so budget estimation,
        // cachesHold, widestReach, and batchedGpuEffects all query O(visible) instead of O(all layers).
        if (flag('viewTiles')) {
          const at = this.indexed;
          if (!at || at.width !== doc.width || at.height !== doc.height || this.layerIndex.layerCount !== doc.layers.length) {
            this.layerIndex.rebuild(doc.layers, doc.width, doc.height, l => graph.bounds(l.id) ?? null);
            this.indexed = { layers: doc.layers, revision: graph.sceneRevision, width: doc.width, height: doc.height };
          } else if (at.layers !== doc.layers || at.revision !== graph.sceneRevision) {
            if (at.revision + 1 === graph.sceneRevision && dirtyIds && dirtyIds.size > 0 && dirtyIds.size <= 256 && useFlat && this.sceneTable.count === doc.layers.length) {
              let ok = true;
              for (const id of dirtyIds) {
                const idx = this.sceneTable.indexOf(id);
                if (idx < 0 || doc.layers[idx]?.id !== id) { ok = false; break; }
              }
              if (ok) {
                for (const id of dirtyIds) {
                  const idx = this.sceneTable.indexOf(id);
                  const l = doc.layers[idx]!;
                  const reach = styleIsActive(l.styles) ? styleReach(l.styles) : 0;
                  const b = graph.bounds(id) ?? null;
                  const isUnbounded = !b || l.kind === 'adjustment' || (l.maskSurface && l.maskSurface.fill >>> 24 !== 0);
                  this.layerIndex.updateLayer(idx, isUnbounded ? null : b, reach);
                }
              } else {
                this.layerIndex.rebuild(doc.layers, doc.width, doc.height, l => graph.bounds(l.id) ?? null);
              }
            } else {
              this.layerIndex.rebuild(doc.layers, doc.width, doc.height, l => graph.bounds(l.id) ?? null);
            }
            this.indexed = { layers: doc.layers, revision: graph.sceneRevision, width: doc.width, height: doc.height };
          }
        }
        // 0.3: Check if visible cached nodes fit in the GPU node budget before starting.
        // If they exceed the budget, step down to half resolution instead of computing
        // and immediately discarding thousands of pictures.
        if (!this.measuringNested && step > 0.0625) {
          const bpp = this.format === 'rgba32float' ? 16 : 8;
          const budget = graph.budgetBytes();
          const vrect = roundOut(view.rect, 64 / Math.max(0.01, view.scale));
          const vx0 = vrect.x, vy0 = vrect.y, vx1 = vrect.x + vrect.w, vy1 = vrect.y + vrect.h;
          const visStyledGroups = flag('visibleStyledGroups'), visHugeFx = flag('visibleHugeEffects');
          const useSpatialCandidates = flag('viewTiles') && this.layerIndex.layerCount === doc.layers.length && doc.layers.length > 32;
          const visCandidates = useSpatialCandidates ? this.layerIndex.queryRect(vrect).indices : undefined;
          let baseEst = 0, visibleNodes = 0;
          if (useFlat) {
            const st = this.sceneTable, n = visCandidates ? visCandidates.length : st.count;
            for (let k = 0; k < n; k++) {
              const i = visCandidates ? visCandidates[k]! : k;
              const fl = st.flags[i]!;
              if ((fl & SCENE_VISIBLE) === 0 || (fl & (SCENE_CACHED_GROUP | SCENE_STYLED_LEAF)) === 0) continue;
              if (!st.overlaps(i, vx0, vy0, vx1, vy1)) continue;
              const bx0 = st.bx0[i]!, by0 = st.by0[i]!, bx1 = st.bx1[i]!, by1 = st.by1[i]!;
              const w = Math.max(1, Math.ceil((bx1 - bx0) * step)), h = Math.max(1, Math.ceil((by1 - by0) * step));
              visibleNodes++;
              const isGroup = st.kind[i] === KIND_GROUP;
              const isStyled = (fl & SCENE_STYLED) !== 0;
              if (isGroup && !isStyled && Math.max(w, h) > 512 && ((fl & SCENE_PASS_THROUGH) !== 0 || st.blend[i]! <= 2)) continue;
              const l = doc.layers[i]!;
              if ((isGroup && visStyledGroups) || (!isGroup && isStyled && visHugeFx)) {
                const halo = (styleIsActive(l.styles) ? Math.ceil(styleSpread(l.styles!)) : 0) + 64;
                const ix0 = Math.max(bx0, vx0 - halo), iy0 = Math.max(by0, vy0 - halo);
                const ix1 = Math.min(bx1, vx1 + halo), iy1 = Math.min(by1, vy1 + halo);
                if (ix1 > ix0 && iy1 > iy0) {
                  const vw = Math.min(w, Math.max(1, Math.ceil((ix1 - ix0) * step)));
                  const vh = Math.min(h, Math.max(1, Math.ceil((iy1 - iy0) * step)));
                  baseEst += vw * vh * bpp * storedPlanes(l.styles);
                  continue;
                }
              }
              baseEst += w * h * bpp * storedPlanes(l.styles);
            }
          } else {
          for (const l of doc.layers) {
            if (!l.visible || l.opacity <= 0) continue;
            const cachedGroup = l.kind === 'group' && (l.passThrough === false || l.opacity < 1 || groupMasked(l) || styleIsActive(l.styles));
            const styledLeafLayer = l.kind !== 'group' && styleIsActive(l.styles);
            if (!cachedGroup && !styledLeafLayer) continue;
            const b = graph.bounds(l.id);
            if (!b || !intersect(b, vrect)) continue;
            const w = Math.max(1, Math.ceil(b.w * step)), h = Math.max(1, Math.ceil(b.h * step));
            visibleNodes++;
            // A large plain group keeps tiles of what is in view, in a pool of
            // its own (cachesHold counts those). Counted whole, a view at 100 %
            // looked too large by gigabytes and stayed at half its pixels.
            if (l.kind === 'group' && !styleIsActive(l.styles) && Math.max(w, h) > 512 && (l.passThrough !== false || BLEND_MODES.indexOf(l.blend) <= 2)) continue;
            // Visible-only styled groups and huge styled layers only allocate
            // the visible portion (+ effect halo), not the full bounds.
            if ((l.kind === 'group' && visStyledGroups) || (l.kind !== 'group' && styleIsActive(l.styles) && visHugeFx)) {
              const halo = (styleIsActive(l.styles) ? Math.ceil(styleSpread(l.styles!)) : 0) + 64;
              const visB = intersect(b, roundOut(vrect, halo));
              if (visB) {
                const vw = Math.min(w, Math.max(1, Math.ceil(visB.w * step)));
                const vh = Math.min(h, Math.max(1, Math.ceil(visB.h * step)));
                baseEst += vw * vh * bpp * storedPlanes(l.styles);
                continue;
              }
            }
            baseEst += w * h * bpp * storedPlanes(l.styles);
          }
          }
          // Step down only when a multi-node scene collectively exceeds the budget
          // (single oversized nodes draw exact uncached as gpu-recovery-regression expects).
          let est = baseEst;
          while (visibleNodes >= 16 && step > 0.0625 && est > budget) {
            step /= 2;
            est /= 4;
            stepDowngraded = 1;
          }
          // The same for the two other caches a frame draws from: the tiles of
          // large groups, and the layers' own tiles at full size. One that is a
          // little too small keeps nothing at all: every frame dropped what the
          // next one read first. Just above 25 % a document of 10,000 layers
          // wanted 1,100 group tiles of 1,024 and 17,000 pages of 8,192, and was
          // drawn again and again until the video memory ran out. Only while the
          // smaller pictures still have about the pixels the screen shows, or half
          // of them once the memory did run out: that is better than no GPU.
          while (step > 0.0625 && step / 2 >= view.scale * (gpuBudgetShare() < 1 ? .5 : .8) && !this.cachesHold(doc, vrect, step, visCandidates)) { step /= 2; stepDowngraded = 1; }
          // A hair over a step (one wheel notch lands on 25.6 %) is not worth
          // making a thousand pictures again at twice the size: the ones there
          // are lack a twentieth of the screen's pixels at most.
          if (visibleNodes >= 1000 && step > 0.0625 && step / 2 >= view.scale * .95) { step /= 2; stepDowngraded = 1; }
        }
        graph.begin(layerMaps.ids,step);
      }
      this.sceneFresh=false;
      const bgWarm = this.backgroundWarm;
      const targetW = Math.ceil(view.rect.w * view.scale), targetH = Math.ceil(view.rect.h * view.scale);
      // Margin in view pixels: an effect's reach plus the tail of the blur
      // feeding it, so a shape outside the cell still shades it.
      // Part 7.12 & 7.14: use CellLayerIndex so widestReach only considers layers touching the view.
      let widestReach=0;
      if (flag('viewTiles') && graph) {
        widestReach = this.layerIndex.queryRect(pieceArea(view)).maxReach;
      } else {
        for(const l of doc.layers)if(styleIsActive(l.styles))widestReach=Math.max(widestReach,styleReach(l.styles));
      }
      const pad=Math.ceil(widestReach*1.34*view.scale)+3,padDoc=pad/view.scale,light=doc.globalLight??DEFAULT_LIGHT;
      const lightKey = (l: Layer): string => usesGlobalLight(l.styles) ? light.angle + ',' + light.altitude : '';
      const narrow = flag('narrowReads');
      const viewArea: Rect = { x: view.rect.x - padDoc, y: view.rect.y - padDoc, w: view.rect.w + 2 * padDoc, h: view.rect.h + 2 * padDoc };
      type LayerInputs = { tiles: Tile[]; body: [number, Tile][]; mask: [number, Tile][]; key: string };
      const areaKey = (docArea?: Rect | null, whole = false): string =>
        whole ? 'W' : docArea ? `${Math.floor(docArea.x)},${Math.floor(docArea.y)},${Math.ceil(docArea.w)},${Math.ceil(docArea.h)}` : 'V';
      // The source tiles one layer reads in this view or area.
      const tilesOf = (layer: Layer, docArea?: Rect | null, wholeOverride = false): LayerInputs => {
        const tiles: Tile[] = [], body: [number, Tile][] = [], maskList: [number, Tile][] = [];
        const whole = narrow
          ? wholeOverride || (layer.kind !== 'group' && styleIsActive(layer.styles) && !docArea)
          : (!!graph || layer.kind !== 'group' && styleIsActive(layer.styles));
        const targetArea = docArea ?? viewArea;
        for (const isMask of [false, true]) {
          if (isMask && !layer.maskEnabled || !isMask && (layer.kind === 'adjustment' || layer.kind === 'group')) continue;
          const surface = surfaceOf(layer, isMask); if (!surface) continue;
          const area = whole ? rect(0, 0, surface.width, surface.height) : regionToLayer(placementOf(layer), surface.width, surface.height, targetArea, 1) ?? rect(0, 0, 0, 0);
          const list = isMask ? maskList : body;
          for (const entry of surface.entries(area)) {
            // 6.2: A solid tile matching the surface's fill takes no atlas page —
            // a page-table miss already returns the exact fill color.
            if (entry[1].solid !== undefined && entry[1].solid === surface.fill) continue;
            list.push(entry);
            tiles.push(entry[1]);
          }
        }
        return { tiles, body, mask: maskList, key: areaKey(docArea, whole) };
      };
      // Keyed by layer AND area so a layer read both for a cached group and
      // directly in the same frame keeps separate tile lists.
      const inputs = new Map<Layer, Map<string, LayerInputs>>();
      /** Copies of dragged layers already standing where the drag has them: the matrix must not move them again. */
      const placedCopies = new Map<Layer, Layer>(), alreadyPlaced = new Set<Layer>();
      const byMatrix = (layer: Layer): boolean => !!this.matrixDrag?.ids.has(layer.id) && !alreadyPlaced.has(layer);
      const placedCopy = (layer: Layer): Layer => {
        const made = placedCopies.get(layer); if (made) return made;
        const copy: Layer = Object.assign(attachSurface(snapshotLayer(layer), layer.surface, layer.maskSurface), placeMoved(placementOf(layer), this.matrixDrag!.matrix) ?? {});
        placedCopies.set(layer, copy); alreadyPlaced.add(copy);
        return copy;
      };
      const inputsOf = (layer: Layer, docArea?: Rect | null, wholeOverride = false): LayerInputs => {
        const effArea = docArea && this.matrixDrag && byMatrix(layer)
          ? invertAffineRect(docArea, this.matrixDrag.matrix)
          : docArea;
        const whole = narrow
          ? wholeOverride || (layer.kind !== 'group' && styleIsActive(layer.styles) && !effArea)
          : (!!graph || layer.kind !== 'group' && styleIsActive(layer.styles));
        const k = narrow ? areaKey(effArea, whole) : 'A';
        let byArea = inputs.get(layer);
        let list = byArea?.get(k);
        if (!list) {
          list = tilesOf(layer, effArea, wholeOverride);
          if (!byArea) inputs.set(layer, byArea = new Map());
          byArea.set(k, list);
        }
        return list;
      };
      const { parents, byId, hasText } = layerMaps;
      // Fast-path: check SectionCache (drag / transform / opacity / liveStroke / liveRecipePreview)
      // and ViewTilePool BEFORE walking all layers to build `needed` / `inputsOf` / `cellGrid`.
      const displayPipeline = cachedDisplayPipeline(device,navigator.gpu.getPreferredCanvasFormat(),display,displayPipelines);
      const childIndex=childMap(doc,this.graph.stable);
      const nodeLog: string[] = [];
      const arena = new Arena(device);arenas.push(arena);frameArena = arena;const placeBatch = new HwPlaceBatch(device, arena);const tableCache = new Map<Layer | null, Map<string, GPUBufferBinding>>();const stats:Record<string,number>=this.lastStats={draws:0,tableBytes:0,flushes:0,uploads:0,layers:doc.layers.length,cacheHits:0,nearHits:0,recomputedNodes:0,recomputedPixels:0,renderPasses:0,computePasses:0,batchLayers:0,partial:0,graphSceneMs,stepDowngraded,...this.measure};
      let flushPlaceNow = () => {};
      const commandEncoder=()=>{const e=device.createCommandEncoder();const flushPlace=()=>{ if (placeBatch.pending) placeBatch.flush(e, () => { stats.renderPasses++; }); };flushPlaceNow=flushPlace;return new Proxy(e,{get(target,key){if(key==='beginRenderPass')return (d:GPURenderPassDescriptor)=>{flushPlace();stats.renderPasses++;return target.beginRenderPass(d);};if(key==='beginComputePass')return (d?:GPUComputePassDescriptor)=>{flushPlace();stats.computePasses++;return target.beginComputePass(d);};if(key==='copyTextureToTexture'||key==='copyBufferToTexture'||key==='copyTextureToBuffer'||key==='finish')return (...a:unknown[])=>{flushPlace();return (Reflect.get(target,key,target) as (...x:unknown[])=>unknown).apply(target,a);};const v=Reflect.get(target,key,target);return typeof v==='function'?v.bind(target):v;}});};
      let encoder = commandEncoder();frameEncoder = encoder;const freeTextures = new Map<string, GPUTexture[]>(), freeSet = new Set<GPUTexture>(), borrowedSet = new Set<GPUTexture>(), pinnedTextures = new Set<GPUTexture>(), clearTextureSet = new WeakSet<GPUTexture>();let freeBytes = 0;let groupTileDepth = 0;let styledGroupDepth = 0;let nodeWorkMs = 0;
      /**
       * Pictures the node cache had no room for. The view is drawn in pieces, and each
       * piece made such a picture again: their textures live as long as the frame anyway.
       */
      const frameHeld = new Map<number, { image: NodeImage; area: Rect; cropped: boolean }>();
      const heldFor = (id: number, needed: Rect | null): NodeImage | null => {
        const h = frameHeld.get(id);
        return h && (!h.cropped || !needed || rectContains(h.area, needed)) ? h.image : null;
      };
      const frameVisDoc = flag('viewTiles') && !this.measuringNested ? pieceArea(view) : rect(view.rect.x, view.rect.y, view.rect.w, view.rect.h);
      const rectContains = (outer: Rect, inner: Rect, eps = 1e-3): boolean =>
        outer.x <= inner.x + eps && outer.y <= inner.y + eps && outer.x + outer.w >= inner.x + inner.w - eps && outer.y + outer.h >= inner.y + inner.h - eps;
      const bytesOf = (t: GPUTexture): number => t.width * t.height * (this.format === 'rgba32float' ? 16 : 8);
      if (!this.measuringNested) sweepTileComposeBuffers(device);
      const unifiedLimit = this.unifiedBudgetBytes();
      this.frameNeedsFlush = false;
      this.syncUnifiedBudget();
      const frameScratchCap = flag('gpuUnifiedBudget') ? Math.min(GPUCompositor.scratchBudget, Math.floor(unifiedLimit * 0.15)) : GPUCompositor.scratchBudget;
      // Scratch pictures nobody uses any more wait for the next one of their
      // size. The layers of a large document have thousands of sizes, so few were
      // ever used again: a first frame of 10,000 layers peaked 2 GB higher.
      const dropFree = (targetFree = frameScratchCap / 2) => {
        const dropped = new Set<GPUTexture>();
        let freed = 0;
        for (const [key, list] of freeTextures) {
          for (const t of list) { const b = bytesOf(t); dropped.add(t); freeSet.delete(t); borrowedSet.delete(t); freeBytes -= b; freed += b; destroyTexture(t); }
          freeTextures.delete(key);
          if (freeBytes <= targetFree) break;
        }
        let kept = 0; for (const t of borrowed) if (!dropped.has(t)) borrowed[kept++] = t;
        borrowed.length = kept;
        return freed;
      };
      const settle = () => {
        const retiredBytes = retired.reduce((n, t) => n + bytesOf(t), 0);
        // Only when a flush gives something back: with the caches alone near the limit, one submit per layer freed nothing.
        const overUnified = flag('gpuUnifiedBudget') && (this.frameNeedsFlush || gpuLiveBytes(device) > unifiedLimit * 0.85) && freeBytes + retiredBytes > frameScratchCap / 4;
        const full = freeBytes > frameScratchCap || retiredBytes > frameScratchCap || overUnified;
        if (effectsResources.length >= 12 || full) { flush(); this.frameNeedsFlush = false; }
        if (freeBytes > frameScratchCap || (overUnified && freeBytes > 0)) dropFree(overUnified ? 0 : frameScratchCap / 2);
      };
      const flush = () => { stats.flushes++; arena.upload(); device.queue.submit([encoder.finish()]); encoder = commandEncoder(); frameEncoder = encoder; for (const r of effectsResources.splice(0)) r.dispose(); for (const t of retired.splice(0)) destroyTexture(t); };
      const checkStop = async (): Promise<void> => { if (await this.cutShort()) throw new FrameAbandoned('interrupted'); };
      const releaseTexture = (texture: GPUTexture) => {
        // Only frame-borrowed scratch textures may enter freeTextures (never shared clear textures,
        // pooled styleEffects, cached NodeImage, or pool textures). Flush HwPlaceBatch first if it still references `texture`.
        if (!borrowedSet.has(texture) || pinnedTextures.has(texture) || clearTextureSet.has(texture) || freeSet.has(texture)) return;
        if (placeBatch.references(texture)) flushPlaceNow();
        freeSet.add(texture); freeBytes += bytesOf(texture);
        const k = texture.width + 'x' + texture.height, list = freeTextures.get(k);
        if (list) list.push(texture); else freeTextures.set(k, [texture]);
      };
      const canvasFormat = navigator.gpu.getPreferredCanvasFormat(), viewKey = [targetW, targetH, view.rect.x, view.rect.y, view.rect.w, view.rect.h, view.scale, doc.matte, pad, step, this.format, this.matrixDrag ? `drag:${this.matrixDrag.matrix.join(',')}` : ''];
      const nested = this.measuringNested;
      const damage = graph && !nested ? graph.takeDamage() : 'all', boxes = !nested && this.boxesMeasured; if (!nested) this.boxesMeasured = false;
      // Every kept view tile hears of every change, whichever way this frame is drawn.
      if (!nested && this.viewTiles) { this.viewTiles.retire = this.graph.retire; if (damage || boxes) this.viewTiles.damage(boxes ? 'all' : damage!); }
      if (!nested && this.groupTiles) { this.groupTiles.unpinAll(); this.groupTiles.prune(id => this.graph.has(id)); }
      let held = nested ? this.nestedShown : this.shown;
      let region: Rect | null | 'all' = bgWarm ? 'all' : (graph && !nested && flag('gpuDamage') && held?.device === device && !held.approx && !boxes && viewKey.every((v, i) => v === held!.key[i]) ? damage : 'all');
      // The camera holds and the scene changed in part at most: what is on
      // screen can stay where the tiles of the new picture are not in yet.
      const keepsPicture = !nested && !bgWarm && !this.matrixDrag && damage !== 'all' && held?.device === device && viewKey.length === held.key.length && viewKey.every((v, i) => v === held!.key[i]);
      // Item 27: The held texture already shows this exact camera and unchanged scene
      // (e.g. from the draft frame right after a zoom, or an earlier progressive slice),
      // so sharp tiles can be painted over it from the pointer outwards without showing
      // empty/pre-edit seams.
      const sameCameraHeld = !nested && !bgWarm && !this.matrixDrag && damage === null && !boxes
        && held?.device === device && held.texture.width === targetW && held.texture.height === targetH
        && held.key.length >= 8
        && viewKey[0] === held.key[0] && viewKey[1] === held.key[1]
        && viewKey[2] === held.key[2] && viewKey[3] === held.key[3]
        && viewKey[4] === held.key[4] && viewKey[5] === held.key[5]
        && viewKey[6] === held.key[6] && viewKey[7] === held.key[7];
      if (this.liveStroke?.dirtyLayerRect) {
        const painted = byId.get(this.liveStroke.layerId);
        const dr = this.liveStroke.dirtyLayerRect;
        this.liveStroke.dirtyLayerRect = null;
        const docDirty = painted ? roundOut(boundsOf(placementOf(painted), dr.x, dr.y, dr.w, dr.h), 2) : null;
        if (docDirty && region !== 'all') region = region ? union(region, docDirty) : docDirty;
        else if (!docDirty) region = 'all';
      }
      if (this.liveStrokeDirty) {
        if (this.liveStrokeDirty === 'all') region = 'all';
        else if (region !== 'all') region = region ? union(region, this.liveStrokeDirty) : this.liveStrokeDirty;
        this.liveStrokeDirty = null;
      }
      if (this.liveRecipeDirty) {
        region = 'all';
        this.liveRecipeDirty = false;
      }
      if (this.matrixDrag || this.matrixDragDirty) {
        region = 'all';
        this.matrixDragDirty = false;
      }
      // Nothing of a warming frame reaches the screen: a change it has taken
      // note of is still to be drawn by the next real frame.
      if (bgWarm && held && !nested && (damage || boxes)) held.approx = true;
      owedBefore = !nested ? this.owed : null;
      fxOwedBefore = !nested ? this.fxOwed : false;
      if (!nested && !bgWarm) {
        if (this.owed && region !== 'all') region = union(region, this.owed);
        this.owed = null;
        if (this.fxOwed && !this.draft) { region = 'all'; this.fxOwed = false; }
      }
      if (!bgWarm && (held?.device !== device || held.texture.width !== targetW || held.texture.height !== targetH)) {
        destroyTexture(held?.texture ?? null); region = 'all';
        held = { device, texture: createTexture(device, { size: [targetW, targetH], format: canvasFormat, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC }), key: [], approx: true };
        if (nested) this.nestedShown = held; else this.shown = held;
      }
      const shown = held; if (!bgWarm && shown) shown.key = []; stats.partial = region === 'all' ? 0 : 1;
      const hasCrispTextAbove100 = view.scale > 1 && hasText;
      /** A group drawn as nothing but its members on what is under it: children() composes them in place. */
      const plainPass = (l: Layer, next: Layer | undefined): boolean => l.kind === 'group' && l.visible && l.opacity >= 1 && l.passThrough !== false && !l.clip && !next?.clip && !groupMasked(l) && !styleIsActive(l.styles);
      const drag = nested ? null : this.liveDrag;
      // The document as three pictures: what is under the moved layers, the
      // moved layers, and what is over them. While the camera and the scene
      // hold, a frame of the drag is one pass over the three.
      let plan: { items: Layer[]; first: number; last: number } | null = null, sectionHit = false;
      // N4: Key sections by the set of layer IDs (not drag.serial) so pre-warmed
      // selection sections match frame 1 of the actual drag with zero rebuild.
      const dragIdsHash = drag ? (() => {
        let x1 = 0, x2 = 0;
        for (const id of drag.ids) { const m = Math.imul(id + 1, 2654435761); x1 = (x1 ^ m) >>> 0; x2 = (x2 + (m >>> 0)) >>> 0; }
        return `${drag.ids.size}:${x1.toString(36)}:${x2.toString(36)}`;
      })() : '';
      const sectionKey = drag ? `${dragIdsHash}|${viewKey.join()}|${doc.width}x${doc.height}|${graph?.sceneRevision}` : '';
      const presentSections = (kept: SectionTextures): void => {
        if (bgWarm || !shown) return;
        const m = drag!.matrix, s = view.scale;
        const isShift = m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1;
        if (isShift) {
          // Whole view pixels, so the moved picture stays as sharp as it was drawn.
          this.sections!.combine(encoder, arena, kept, [1, 0, 0, 1, -Math.round(m[4] * s), -Math.round(m[5] * s)], shown.texture);
          return;
        }
        // 4.2 & 4.5: Full 2D affine inverse mapping screen pixel -> moved texture pixel.
        const det = m[0] * m[3] - m[1] * m[2];
        const ia = m[3] / det, ib = -m[1] / det, ic = -m[2] / det, id = m[0] / det;
        const itx = -(ia * m[4] + ic * m[5]), ity = -(ib * m[4] + id * m[5]);
        const vx = view.rect.x, vy = view.rect.y;
        const stx = ((ia - 1) * vx + ic * vy + itx) * s;
        const sty = (ib * vx + (id - 1) * vy + ity) * s;
        this.sections!.combine(encoder, arena, kept, [ia, ib, ic, id, stx, sty], shown.texture);
      };
      /**
       * Only for what the three pictures show well: a shift, scale, or rotation
       * of layers lying next to each other in the stack and whole inside the view
       * (the kept picture ends at the view's edge), with nothing over them that
       * reads what is below it.
       */
      const planSections = (): typeof plan => {
        if (!graph || !drag || !flag('sectionCache') || this.format !== 'rgba16float' || this.liveStroke || this.liveRecipePreview) return null;
        const m = drag.matrix, W = targetW + 2 * pad, H = targetH + 2 * pad;
        if (Math.abs(m[0] * m[3] - m[1] * m[2]) <= 1e-6) return null;
        if (W * H > 9_000_000 || Math.max(W, H) > device.limits.maxTextureDimension2D) return null;
        const items: Layer[] = [], covered = new Set<number>(); let bad = false;
        const walk = (parent: number | null, depth: number): void => {
          const list = childIndex.get(parent) ?? [];
          // A clipped layer with no base in its group draws normally there; in one list it would clip to the item before.
          if (depth > 64 || parent !== null && list[0]?.clip) { bad = true; return; }
          list.forEach((l, i) => { if (plainPass(l, list[i + 1])) { if (drag.ids.has(l.id)) covered.add(l.id); walk(l.id, depth + 1); } else items.push(l); });
        };
        walk(null, 0);
        if (bad) return null;
        const moves = (l: Layer): boolean | null => {
          if (l.kind !== 'group') { const hit = drag.ids.has(l.id); if (hit) covered.add(l.id); return hit; }
          let inSet = 0, all = 0;
          const count = (g: Layer, depth: number): void => { all++; if (drag.ids.has(g.id)) { inSet++; covered.add(g.id); } if (depth < 64) for (const c of childIndex.get(g.id) ?? []) count(c, depth + 1); };
          count(l, 0);
          return inSet === 0 ? false : inSet === all ? true : null;
        };
        let first = -1, last = -1;
        for (let i = 0; i < items.length; i++) {
          const moved = moves(items[i]!); if (moved === null) return null; if (!moved) continue;
          if (first < 0) first = i; else if (last !== i - 1) return null;
          last = i;
        }
        if (first < 0 || items[first]!.clip || items[last + 1]?.clip) return null;
        // A moved layer that is not in this scene may be dragged into view.
        const whole = this.getLayerMaps(this.graphDoc ?? doc).byId;
        for (const id of drag.ids) if (!covered.has(id)) {
          let hidden = false;
          for (let l = whole.get(id), d = 0; l && d < 64; l = l.parent != null ? whole.get(l.parent) : undefined, d++) if (!l.visible || l.opacity <= 0) { hidden = true; break; }
          if (!hidden && graph.bounds(id)) return null;
        }
        const r = view.rect, opaque = doc.matte !== 'transparent';
        for (let i = first; i < items.length; i++) {
          const l = items[i]!; if (l.clip || !l.visible || l.opacity <= 0) continue;
          const mode = canFoldOver(l, opaque);
          if (mode < 0 || i <= last && mode !== 0) return null;
          if (i > last) continue;
          const b = graph.bounds(l.id);
          if (b && (b.x < r.x || b.y < r.y || b.x + b.w > r.x + r.w || b.y + b.h > r.y + r.h)) return null;
        }
        if (this.mayMiss) for (const l of doc.layers) if (inputsOf(l, null, false).tiles.some(t => t.missing)) return null;
        return { items, first, last };
      };
      const strokeSecLayerId = !nested && !drag && !this.matrixDrag && !this.liveRecipePreview && flag('strokeSections') && flag('sectionCache') && this.format === 'rgba16float' && this.liveStroke ? this.liveStroke.layerId : null;
      const strokeSectionKey = strokeSecLayerId !== null ? `stroke:${strokeSecLayerId}|${viewKey.join()}|${doc.width}x${doc.height}|${graph?.sceneRevision}` : '';
      let strokeSectionHit: SectionTextures | null = null;
      let strokePlan: { items: Layer[]; index: number } | null = null;
      const planStrokeSections = (): typeof strokePlan => {
        if (!graph || strokeSecLayerId === null) return null;
        const W = targetW + 2 * pad, H = targetH + 2 * pad;
        if (W * H > 9_000_000 || Math.max(W, H) > device.limits.maxTextureDimension2D) return null;
        const items: Layer[] = []; let foundIdx = -1; let bad = false;
        const walk = (parent: number | null, depth: number): void => {
          const list = childIndex.get(parent) ?? [];
          for (let i = 0; i < list.length; i++) {
            const l = list[i]!;
            if (plainPass(l, list[i + 1]) && depth < 64) { walk(l.id, depth + 1); continue; }
            if (l.id === strokeSecLayerId) {
              if (l.clip || list[i + 1]?.clip || styleIsActive(l.styles)) { bad = true; return; }
              foundIdx = items.length;
            }
            items.push(l);
          }
        };
        walk(null, 0);
        if (bad || foundIdx < 0) return null;
        // A stroke just committed: its new tiles are still on their way, and the
        // sections would show (and keep) the layer with holes in their place.
        if (this.mayMiss) for (const l of doc.layers) if (inputsOf(l, null, false).tiles.some(t => t.missing)) return null;
        const opaque = doc.matte !== 'transparent';
        if (canFoldOver(items[foundIdx]!, opaque) !== 0) return null;
        for (let i = foundIdx + 1; i < items.length; i++) {
          const l = items[i]!;
          if (l.clip || !l.visible || l.opacity <= 0) continue;
          if (canFoldOver(l, opaque) < 0) return null;
        }
        return { items, index: foundIdx };
      };
      if (drag) {
        this.sections ??= new SectionCache(device);
        const kept = this.sections.get(sectionKey);
        if (kept) { presentSections(kept); sectionHit = true; stats.sectionHit = 1; }
        else { plan = planSections(); if (!plan) { this.sectionRefused = true; return false; } region = 'all'; }
      } else if (strokeSecLayerId !== null) {
        this.sections ??= new SectionCache(device);
        const kept = this.sections.get(strokeSectionKey);
        if (kept && kept.width === targetW && kept.height === targetH) {
          strokeSectionHit = kept;
          region = 'all';
        } else {
          strokePlan = planStrokeSections();
          if (strokePlan) region = 'all';
        }
      }
      // Kept 256 px pieces of the flattened view, drawn at this very scale and
      // on its pixel grid: shown again they are the same pixels.
      const vstep = view.scale, onGrid = (v: number): boolean => Math.abs(v * vstep - Math.round(v * vstep)) < 1e-3;
      const gridAligned = flag('viewTilesAnyOffset') || (onGrid(view.rect.x) && onGrid(view.rect.y));
      let useViewTiles = flag('viewTiles') && !nested && !!graph && !drag && !this.matrixDrag && !this.liveStroke && !this.liveRecipePreview && !hasCrispTextAbove100 && gridAligned;
      let viewTileHit = false;
      if (useViewTiles) {
        const pool = this.viewTiles ??= new ViewTilePool(device, canvasFormat), base = `${doc.width}x${doc.height}:${doc.matte}`;
        if (this.viewTileBase !== base) { pool.damage('all'); this.viewTileBase = base; }
        useViewTiles = pool.pinVisible(vstep, view.rect);
        if (useViewTiles && region !== null && !this.draft && pool.covers(vstep, view.rect)) {
          if (!bgWarm && shown) pool.present(encoder, arena, shown.texture, view);
          viewTileHit = true;
          stats.viewTileHit = 1;
        }
      }
      const fastPathHit = viewTileHit || sectionHit || region === null;
      // The size a layer is drawn at counts the drag too, as the shader's page
      // table does (packLayerEntries): pages sent for one level and looked up
      // at another left a layer being enlarged with holes, or not drawn at all.
      const layerLevel = (layer: Layer | null, scale: number): MiniLevel =>
        layer ? levelForScale(scale * maxScaleOf(layer) * (this.matrixDrag && byMatrix(layer) ? dragScaleOf(this.matrixDrag.matrix) : 1)) : 0;
      let visibleTiles: Tile[] = [], workingPages = 4;
      if (!fastPathHit) {
        const needed = new Map<number, Tile>(), fullSize: Tile[] = [];
        const isCachedGroup = (g: Layer): boolean => g.kind === 'group' && (g.passThrough === false || g.opacity < 1 || groupMasked(g) || styleIsActive(g.styles));
        const reused = (id: number): boolean => { const node = graph?.get(id, step); return !!node && !!graph!.current(id, node); };
        let neededPagesFloat = 0;
        // Trap #4: When strokeSectionHit is active, Under and Over sections are frozen;
        // only the single active stroke layer needs tile uploads!
        // Trap #3: Otherwise, when CellLayerIndex is active, query only layers touching viewArea.
        const strokeOnlyLayer = strokeSectionHit && strokeSecLayerId !== null ? byId.get(strokeSecLayerId) : undefined;
        const uploadLayerList: readonly Layer[] = strokeOnlyLayer
          ? [strokeOnlyLayer]
          : (flag('viewTiles') && graph && !this.matrixDrag && this.layerIndex.layerCount === doc.layers.length && doc.layers.length > 32
            ? this.layerIndex.queryRect(viewArea).indices.map(idx => doc.layers[idx]!)
            : doc.layers);
        for (const layer of uploadLayerList) {
          let groupArea: Rect | null = null;
          if (graph) {
            if (reused(layer.id)) continue;
            let skipped = false;
            for (let p = layer.parent, depth = 0; p != null && depth < 64; p = parents.get(p) ?? null, depth++) {
              if (reused(p)) { skipped = true; break; }
              if (narrow && !groupArea) {
                const g = byId.get(p);
                if (g && isCachedGroup(g)) groupArea = graph.bounds(p) ?? null;
              }
            }
            if (skipped) continue;
            const rawBounds = graph.bounds(layer.id);
            const bounds = rawBounds && this.matrixDrag?.ids.has(layer.id) ? transformRectByAffine(rawBounds, this.matrixDrag.matrix) : rawBounds;
            if (bounds && !intersect(roundOut(bounds, padDoc + 4), view.rect)) continue;
          }
          const lvl = layerLevel(layer, view.scale);
          const perPage = lvl === 0 ? 1 : lvl === 1 ? 16 : 256;
          for (const t of inputsOf(layer, groupArea, false).tiles) {
            if (!t.missing && !needed.has(t.id)) {
              needed.set(t.id, t);
              if (lvl === 0 && pages.slot(t.id, 0) === undefined) fullSize.push(t);
              neededPagesFloat += 1 / perPage;
            }
          }
        }
        visibleTiles = [...needed.values()];
        workingPages = Math.max(4, Math.ceil(neededPagesFloat * 1.5));
        pages.reserve(workingPages);
        pages.next(visibleTiles);
        this.rawTile?.ahead?.(fullSize);
      }
      const ensureTiles = async (list: Tile[], level: MiniLevel = 0): Promise<void> => {
        const present = narrow ? list.filter(t => !t.missing) : list;
        const missing = present.filter(t => pages.slot(t.id, level) === undefined);
        const canMini = (t: Tile) => level > 0 && (t.solid !== undefined || !!t.hot || (t.wasmId !== undefined && !!this.rawTile?.mini));
        let fullNeeded = 0, miniNeeded = 0;
        for (const t of present) { if (canMini(t)) miniNeeded++; else fullNeeded++; }
        const perMini = level === 1 ? 16 : 256;
        const pagesNeeded = fullNeeded + (miniNeeded ? Math.ceil(miniNeeded / perMini) : 0);
        if (pagesNeeded > pages.capacity) throw new Error('One layer needs more GPU pages than the atlas holds');
        let fullMissing = 0, miniMissing = 0;
        for (const t of missing) { if (canMini(t)) miniMissing++; else fullMissing++; }
        const missingPages = fullMissing + (miniMissing ? Math.ceil(miniMissing / perMini) + 1 : 0);
        if (missingPages && missingPages + pages.unprotected(present, level) > pages.room()) { flush(); pages.unpinAll(); if (pages.reserve(pages.count + missingPages)) atlas = pages.texture.createView({ dimension: '2d-array' }); }
        pages.pin(present, level);
        // One with no reduced copy is read from its full page: unprotected, a
        // later upload of the same frame took the page over before the GPU had
        // drawn from it, and the layer showed another tile's pixels.
        if (level > 0) pages.pin(present.filter(t => pages.slot(t.id, level) === undefined && !canMini(t)), 0);
        stats.uploads+=missing.length;
        if (missing.length > 1) this.rawTile?.soon?.(level === 0 ? missing : missing.filter(t => !canMini(t)));
        const batch = flag('gpuPrefetchReads') ? 16 : 1;
        for (let i = 0; i < missing.length; i += batch) {
          await checkStop();
          const slice = missing.slice(i, i + batch);
          if (level === 0 && slice.length > 1) await pages.prefetch(slice);
          for (const tile of slice) { await pages.pageLevel(tile, level); if (level > 0 && pages.slot(tile.id, level) === undefined) pages.pin([tile], 0); }
        }
      };
      const ensure = (layer: Layer, docArea?: Rect | null, wholeOverride = false, level: MiniLevel = 0) => ensureTiles(inputsOf(layer, docArea, wholeOverride).tiles, level);
      pages.unpinAll();
      let atlas = pages.texture.createView({ dimension: '2d-array' });
      // An idle warming frame draws nothing on screen, so it says nothing of the cells there.
      const cells = bgWarm ? new ScreenCellGrid() : this.cellGrid;
      const readiness = flag('tileReadiness') && !nested && this.mayMiss && !fastPathHit && !plan && !strokePlan && !strokeSectionHit;
      // Nothing to redraw: cells drawn with holes still wait for the same tiles.
      const stillWaiting = region === null && !viewTileHit && !sectionHit;
      if (!readiness && !nested && !stillWaiting) cells.settle(targetW, targetH);
      const recipeOf = new Map<Layer, boolean>();
      /** The layer's missing tiles can be shown now, by running its recipe on the GPU over the pixels it was made from. */
      const recipeReady = (layer: Layer): boolean => {
        let ok = recipeOf.get(layer);
        if (ok === undefined) {
          const gp = surfaceOf(layer)?.gpuRecipe;
          const nodes = gp?.nodes as RecipeNode[] | undefined;
          const spatialOk = !nodes?.some(isSpatialRecipeNode) || (flag('gpuBlurRecipes') && view.scale <= 0.25);
          ok = flag('gpuRecipes') && !!gp && !!nodes?.length && spatialOk && drawsDirectly(doc, layer) && ![...gp.source.tiles.values()].some(t => t.missing);
          recipeOf.set(layer, ok);
        }
        return ok;
      };
      const waitingTileIds = new Set<number>();
      let cellPassRects: Rect[] | null = null;
      if (readiness) {
        if (cells.width !== targetW || cells.height !== targetH || (region === 'all' && !keepsPicture)) {
          cells.reset(targetW, targetH, false);
        } else if (region === 'all') {
          cells.markDirty('all');
        } else {
          cells.retryWaiting();
          if (region) {
            const px = roundOut(rect((region.x - view.rect.x) * view.scale, (region.y - view.rect.y) * view.scale, region.w * view.scale, region.h * view.scale), 2);
            cells.markDirty(px);
          }
        }
        const cellMissing = (c: number, r: number): boolean => {
          const cr = cells.cellRect(c, r);
          const docArea = rect(view.rect.x + (cr.x - pad) / view.scale, view.rect.y + (cr.y - pad) / view.scale, (cr.w + 2 * pad) / view.scale, (cr.h + 2 * pad) / view.scale);
          let anyMissing = false;
          for (const layer of doc.layers) {
            if (!layer.visible || layer.opacity <= 0 || recipeReady(layer)) continue;
            if (graph) {
              const own = graph.bounds(layer.id), b = own && this.matrixDrag && byMatrix(layer) ? transformRectByAffine(own, this.matrixDrag.matrix) : own;
              if (b && !intersect(roundOut(b, padDoc + 4), docArea)) continue;
            }
            // Effects are placed from the layer's exact box, which takes all its
            // tiles: from a rougher one, a shadow jumped a pixel for one frame.
            const unboxed = layer.kind !== 'group' && !!layer.surface && styleIsActive(layer.styles) && surfaceBox(layer.surface) === undefined;
            for (const t of inputsOf(layer, unboxed ? null : docArea, false).tiles) {
              if (t.missing) { anyMissing = true; waitingTileIds.add(t.id); }
            }
          }
          if (anyMissing) {
            cells.markWaiting(c, r);
            if (cells.hasPictureAt(c, r)) return false;
          }
          return true;
        };
        const readyRuns = cells.readyRuns((c, r) => {
          const ok = cellMissing(c, r);
          if (ok && cells.stateAt(c, r) === 'dirty') cells.markCurrent(c, r);
          return ok;
        });
        if (waitingTileIds.size > 0) {
          cellPassRects = readyRuns;
          stats.waitingCells = cells.waitingCount();
          stats.waitingTiles = waitingTileIds.size;
        } else {
          for (let r = 0; r < cells.rows; r++) for (let c = 0; c < cells.cols; c++) cells.markCurrent(c, r);
        }
      }
      if (!nested && !stillWaiting) this.lastWaitingTiles = [...waitingTileIds];
      if (!nested && !bgWarm && waitingTileIds.size) this.owed = region === 'all' ? { ...view.rect } : region;
      // The damaged area in document space, for the redraw overlay (none: 0 x 0).
      if (region !== 'all') { stats.damageX = region?.x ?? 0; stats.damageY = region?.y ?? 0; stats.damageW = region?.w ?? 0; stats.damageH = region?.h ?? 0; }
      // Equal cells, at most 2048 px a side. Each cell walks the whole scene:
      // a 1033 px canvas in 1024 px cells paid a second full walk for a 9 px strip.
      const stepX = Math.ceil(targetW / Math.ceil(targetW / 2048)), stepY = Math.ceil(targetH / Math.ceil(targetH / 2048));
      const stamps = this.timestampTargets(device);
      if (stamps) writeStamp(encoder, stamps.set, 0);
      const drawLoopStart=performance.now();
      type ViewTileChunk = { cx0: number; cy0: number; cx1: number; cy1: number; padStep: number; tiles: { tx: number; ty: number }[] };
      let viewTileChunks: ViewTileChunk[] | null = null;
      let pointerSlice = false;
      if (useViewTiles && !viewTileHit && !sectionHit && !this.draft && !waitingTileIds.size && region === 'all' && this.viewTiles) {
        const missing = this.viewTiles.missingVisible(vstep, view.rect);
        if (missing.length > 0) {
          this.viewTiles.reserve(missing.length);
          const padStep = Math.ceil(widestReach * 1.34 * vstep) + 3;
          // Item 27: Sharpen from the pointer outwards on pure camera/zoom settles
          // (where `sameCameraHeld` guarantees the draft or prior-slice picture stays
          // intact under unbuilt tiles), as well as during idle warming (`bgWarm`).
          // Document edits still build the screen whole so edited layers never look half-tiled.
          pointerSlice = flag('pointerSharpen') && this.sharpenFromPointer && !bgWarm && !nested && sameCameraHeld && this.frameBudgetMs > 0 && flag('frameBudget') && missing.length > 4;
          if ((bgWarm && this.frameBudgetMs > 0 && flag('frameBudget') && missing.length > 4) || pointerSlice) {
            const px = this.pointerDoc ? this.pointerDoc.x * vstep : (view.rect.x + view.rect.w * 0.5) * vstep;
            const py = this.pointerDoc ? this.pointerDoc.y * vstep : (view.rect.y + view.rect.h * 0.5) * vstep;
            missing.sort((a, b) => {
              const dax = (a.tx + 0.5) * 256 - px, day = (a.ty + 0.5) * 256 - py;
              const dbx = (b.tx + 0.5) * 256 - px, dby = (b.ty + 0.5) * 256 - py;
              return (dax * dax + day * day) - (dbx * dbx + dby * dby);
            });
            viewTileChunks = missing.map(t => ({ cx0: t.tx, cy0: t.ty, cx1: t.tx + 1, cy1: t.ty + 1, padStep, tiles: [t] }));
          } else {
            let tx0 = Infinity, ty0 = Infinity, tx1 = -Infinity, ty1 = -Infinity;
            for (const t of missing) {
              if (t.tx < tx0) tx0 = t.tx;
              if (t.ty < ty0) ty0 = t.ty;
              if (t.tx + 1 > tx1) tx1 = t.tx + 1;
              if (t.ty + 1 > ty1) ty1 = t.ty + 1;
            }
            const maxTiles = Math.max(1, Math.floor((2048 - 2 * padStep) / 256));
            viewTileChunks = [];
            for (let cy = ty0; cy < ty1; cy += maxTiles) {
              const cy1 = Math.min(ty1, cy + maxTiles);
              for (let cx = tx0; cx < tx1; cx += maxTiles) {
                const cx1 = Math.min(tx1, cx + maxTiles);
                const tiles = missing.filter(t => t.tx >= cx && t.tx < cx1 && t.ty >= cy && t.ty < cy1);
                if (tiles.length) viewTileChunks.push({ cx0: cx, cy0: cy, cx1, cy1, padStep, tiles });
              }
            }
          }
        }
      }
      const drawRects: (Rect & { vt?: ViewTileChunk })[] = fastPathHit ? [] : (
        viewTileChunks
          ? viewTileChunks.map(vt => Object.assign(rect(0, 0, (vt.cx1 - vt.cx0) * 256, (vt.cy1 - vt.cy0) * 256), { vt }))
          : (plan || strokePlan || strokeSectionHit) ? [rect(0, 0, targetW, targetH)]
          : bgWarm ? []
          : (cellPassRects ?? (() => {
            const list: Rect[] = [];
            for (let cy = 0; cy < targetH; cy += stepY) for (let cx = 0; cx < targetW; cx += stepX) {
              list.push(rect(cx, cy, Math.min(stepX, targetW - cx), Math.min(stepY, targetH - cy)));
            }
            return list;
          })())
      );
      let builtViewChunks = 0;
      // 2.1: Pre-batch pending single-effect dropShadow / softer outerGlow leaves
      // into a shared shelf-packed atlas (3 compute passes for up to 64 leaves).
      if (flag('batchedGpuEffects') && graph && !nested && !fastPathHit && !strokeSectionHit && !this.draft && this.format === 'rgba16float' && drawRects.length > 0) {
        const pending: { layer: Layer; known: Box; frame: ReturnType<typeof leafFrame>; effect: Effect; op: 1 | 2; sigma: number; dx: number; dy: number; leafKey: string; at: [number, number]; s: number; sy: number }[] = [];
        const fxCandidates = flag('viewTiles') && this.layerIndex.layerCount === doc.layers.length && doc.layers.length > 32
          ? this.layerIndex.queryRect(viewArea).indices.map(idx => doc.layers[idx]!)
          : doc.layers;
        for (const l of fxCandidates) {
          if (l.kind === 'group' || l.kind === 'adjustment' || !l.visible || l.opacity <= 0 || !styleIsActive(l.styles) || l.rotation) continue;
          const cached = graph.get(l.id, step);
          if (cached && graph.current(l.id, cached)) continue;
          const b = graph.bounds(l.id);
          if (b && !intersect(b, viewArea)) continue;
          const styles = l.styles!;
          if (styles.fillOpacity !== 1) continue;
          const live = liveEffects(styles);
          if (live.length !== 1) continue;
          const e = live[0]!;
          const isShadow = e.kind === 'dropShadow';
          const isGlow = e.kind === 'outerGlow' && e.technique === 'softer' && e.fill === 'color';
          if (!isShadow && !isGlow) continue;
          const scanned = l.surface ? surfaceBox(l.surface) : undefined;
          const known = scanned ?? (!l.surface ? pixelBox(l.canvas) : undefined);
          if (!known) continue;
          const lf = leafFrame(l, known, step);
          if (lf.gw > 512 || lf.gh > 512 || lf.gw < 1 || lf.gh < 1) continue;
          const kFx = 1 / (lf.ls * lf.res);
          const sig = (e.size * kFx) / 3;
          if (sig > 16) continue;
          const sxl = scaleXOf(l), syl = scaleYOf(l);
          const at: [number, number] = [l.x + lf.lx0 * sxl, l.y + lf.ly0 * syl];
          const s = sxl * lf.res, sy = syl * lf.res;
          const leafKey = known.x0 + ',' + known.y0 + ',' + known.x1 + ',' + known.y1 + ':' + lf.gw + 'x' + lf.gh + ':' + lf.res + ':' + sxl + ',' + syl + ',' + (l.rotation ?? 0) + ':' + lightKey(l) + ':' + (l.maskEnabled ? 1 : 0);
          let dx = 0, dy = 0;
          if (isShadow) {
            const ang = (e.useGlobalLight ? light.angle : e.angle) * Math.PI / 180;
            dx = Math.round(-Math.cos(ang) * e.distance * kFx);
            dy = Math.round(Math.sin(ang) * e.distance * kFx);
          }
          pending.push({ layer: l, known, frame: lf, effect: e, op: isShadow ? 1 : 2, sigma: sig, dx, dy, leafKey, at, s, sy });
        }
        if (pending.length >= 4) {
          if (flag('pointerSharpen')) {
            const px = this.pointerDoc ? this.pointerDoc.x : view.rect.x + view.rect.w * 0.5;
            const py = this.pointerDoc ? this.pointerDoc.y : view.rect.y + view.rect.h * 0.5;
            pending.sort((a, b) => {
              const acx = a.at[0] + a.frame.gw * a.s * 0.5, acy = a.at[1] + a.frame.gh * a.sy * 0.5;
              const bcx = b.at[0] + b.frame.gw * b.s * 0.5, bcy = b.at[1] + b.frame.gh * b.sy * 0.5;
              return ((acx - px) ** 2 + (acy - py) ** 2) - ((bcx - px) ** 2 + (bcy - py) ** 2);
            });
          }
          const slots: (BatchedEffectSlot & { meta: (typeof pending)[number] })[] = [];
          let batchedDone = false;
          try {
          for (const item of pending) {
            if (this.frameBudgetMs > 0 && flag('frameBudget') && slots.length >= 16 && performance.now() - drawLoopStart >= this.frameBudgetMs) break;
            await checkStop();
            const level = levelForScale(1 / item.frame.res);
            await ensure(item.layer, null, true, level);
            const raw = createTexture(device, { size: [item.frame.gw, item.frame.gh], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST });
            // Render the leaf shape into `raw` in its own frame lattice.
            const clearRaw = createTexture(device, { size: [item.frame.gw, item.frame.gh], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
            encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(clearRaw), clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }] }).end();
            textures.push(clearRaw);
            const sSurf = surfaceOf(item.layer), mSurf = item.layer.maskEnabled ? surfaceOf(item.layer, true) : undefined;
            const bodyLen = sSurf?.tiles.size ?? 0, maskLen = mSurf?.tiles.size ?? 0;
            let count = 1; while (count < Math.max(1, bodyLen, maskLen) * 2) count *= 2;
            const table = new Uint32Array(count * 2 * 4);
            for (const [iter, offset] of [[sSurf?.tiles, 0], [mSurf?.tiles, count]] as const) if (iter) for (const [key, tile] of iter) {
              const page = pages.slot(tile.id, level) ?? (level > 0 ? pages.slot(tile.id, 0) : undefined); if (page === undefined) continue;
              let slot = Math.imul(key + 1, 2654435761) >>> 0 & (count - 1);
              while (table[(offset + slot) * 4]) slot = (slot + 1) & (count - 1);
              table[(offset + slot) * 4] = key + 1; table[(offset + slot) * 4 + 1] = page + 1;
            }
            const data = new ArrayBuffer(192), f = new Float32Array(data), u = new Uint32Array(data);
            const fr = item.frame.frame;
            u[38] = mSurf?.cols ?? 1; u[39] = 0; u[40] = mSurf?.width ?? 1; u[41] = mSurf?.height ?? 1;
            f.set([fr.sx, fr.sy], 36);
            f.set([fr.x, fr.y, 1 / fr.res, 1, 0, 0, 1], 0);
            f.set([0, 0, 0, 0], 44);
            u[7] = 0; u[8] = sSurf?.width ?? 1; u[9] = sSurf?.height ?? 1; u[10] = sSurf?.cols ?? 1; u[11] = mSurf ? 1 : 0; u[12] = count; u[13] = 0; u[32] = sSurf?.fill ?? 0; u[33] = mSurf?.fill ?? 0; f[34] = 1; u[35] = (level << 8) | (level << 10); u[15] = 0;
            const bg = device.createBindGroup({ layout: this.pipeline!.getBindGroupLayout(0), entries: [{ binding: 0, resource: viewOf(clearRaw) }, { binding: 1, resource: atlas }, { binding: 2, resource: arena.alloc(table) }, { binding: 3, resource: arena.alloc(new Uint8Array(data)) }, { binding: 4, resource: viewOf(clearRaw) }, { binding: 5, resource: viewOf(clearRaw) }] });
            const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(raw), loadOp: 'clear', storeOp: 'store' }] });
            pass.setPipeline(this.pipeline!); pass.setBindGroup(0, bg); pass.draw(3); pass.end();
            const e = item.effect as Extract<Effect, { kind: 'dropShadow' | 'outerGlow' }>;
            slots.push({
              raw, ox: 0, oy: 0, w: item.frame.gw, h: item.frame.gh,
              op: item.op, sigma: item.sigma, dx: item.dx, dy: item.dy,
              knockout: e.kind === 'dropShadow' ? e.knockout : false,
              color: e.color, spread: e.spread, contour: e.contour,
              blend: BLEND_MODES.indexOf(e.blend as never), alpha: e.opacity,
              meta: item,
            });
          }
          if (slots.length >= 4) {
            const packedList = packEffectSlots(slots);
            for (const packed of packedList) {
              const res = runBatchedEffectAtlas(device, encoder, arena, packed);
              effectsResources.push(res);
              for (const s of packed.slots) {
                const meta = (s as BatchedEffectSlot & { meta: (typeof pending)[number] }).meta;
                const planeTex = createTexture(device, { size: [s.w, s.h], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST });
                encoder.copyTextureToTexture({ texture: res.planeAtlas, origin: [s.ox, s.oy] }, { texture: planeTex }, [s.w, s.h]);
                const image: NodeImage = { body: s.raw, below: [{ texture: planeTex, blend: s.blend, alpha: s.alpha }], above: [], x: meta.at[0], y: meta.at[1], scale: meta.s, scaleY: meta.sy };
                const kept = graph.put(meta.layer.id, step, image, rect(meta.at[0], meta.at[1], s.w * meta.s, s.h * meta.sy), this.mayMiss ? '' : undefined);
                if (kept) {
                  kept.leaf = { key: meta.leafKey, styles: meta.layer.styles };
                  kept.from = { ...placementOf(meta.layer) };
                  stats.batchedFxLeaves = (stats.batchedFxLeaves ?? 0) + 1;
                } else {
                  textures.push(s.raw, planeTex);
                }
              }
              settle();
            }
            batchedDone = true;
          }
          } finally {
            if (!batchedDone) for (const s of slots) textures.push(s.raw);
          }
        }
      }
      for (const passBox of drawRects) {
        const vt = passBox.vt;
        // 3.1 / Item 27: Idle warming and pointer-outward sharpening stop once the frame time budget is spent.
        if (vt && (bgWarm || pointerSlice) && this.frameBudgetMs > 0 && flag('frameBudget') && builtViewChunks > 0 && performance.now() - drawLoopStart >= this.frameBudgetMs) {
          this.drafted = true;
          stats.budgetSliced = 1;
          if (pointerSlice) stats.pointerSliced = 1;
          break;
        }
        const cx = passBox.x, cy = passBox.y, cellW = passBox.w, cellH = passBox.h;
        const curPad = vt ? vt.padStep : pad;
        const w = cellW + 2 * curPad, h = cellH + 2 * curPad;
        let grid = vt
          ? { x: (vt.cx0 * 256 - curPad) / vstep, y: (vt.cy0 * 256 - curPad) / vstep, scale: vstep, w, h, dirty: null as Rect | null }
          : { x: view.rect.x+(cx-curPad)/view.scale, y: view.rect.y+(cy-curPad)/view.scale, scale: view.scale, w, h, dirty: null as Rect | null };
        // The changed area in this cell's pixels, and in document space, two
        // pixels wider, the items that can reach it through filtering.
        let cull: Rect | null = vt ? rect(grid.x, grid.y, w / vstep, h / vstep) : null;
        if (!vt && region !== 'all') {
          if (!region) continue;
          const px = intersect(roundOut(rect((region.x - grid.x) * grid.scale, (region.y - grid.y) * grid.scale, region.w * grid.scale, region.h * grid.scale), 2), rect(curPad, curPad, cellW, cellH));
          if (!px) continue;
          grid.dirty = px; cull = rect(grid.x + (px.x - 2) / grid.scale, grid.y + (px.y - 2) / grid.scale, (px.w + 4) / grid.scale, (px.h + 4) / grid.scale);
        }
        const scissor = (pass: GPURenderPassEncoder) => { if(grid.dirty){const d=grid.dirty;pass.setScissorRect(d.x,d.y,d.w,d.h);} };
        const texture = (W = grid.w, H = grid.h): GPUTexture => { const reused = freeTextures.get(W + 'x' + H)?.pop(); if (reused) { freeSet.delete(reused); freeBytes -= bytesOf(reused); return reused; } const t = this.takeScratch(this.format + ':' + W + 'x' + H) ?? createTexture(device, { size: [W, H], format: this.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST }); borrowed.push(t); borrowedSet.add(t); return t; };
        const clearTextures=new Map<string,GPUTexture>();
        const lazyClears=new WeakSet<GPUTexture>();
        const materialize=(t:GPUTexture):void=>{
          if(!lazyClears.has(t))return;
          const pass=encoder.beginRenderPass({colorAttachments:[{view:viewOf(t),clearValue:[0,0,0,0],loadOp:'clear',storeOp:'store'}]});pass.end();lazyClears.delete(t);
        };
        const clear = (color: GPUColor = [0, 0, 0, 0], W = grid.w, H = grid.h): GPUTexture => {
          const colorKey='r' in color?`${color.r},${color.g},${color.b},${color.a}`:color.join(','),key=`${W}x${H}:${colorKey}`;let t=clearTextures.get(key);
          if(!t){t=texture(W,H);pinnedTextures.add(t);clearTextureSet.add(t);clearTextures.set(key,t);if('r' in color?color.r===0&&color.g===0&&color.b===0&&color.a===0:color[0]===0&&color[1]===0&&color[2]===0&&color[3]===0)lazyClears.add(t);else{const pass=encoder.beginRenderPass({colorAttachments:[{view:viewOf(t),clearValue:color,loadOp:'clear',storeOp:'store'}]});pass.end();}}
          return t;
        };
        // `frame`: render in a layer's own grid (layer pixels from x, y, res
        // per frame pixel) instead of the cell, for effects computed as the CPU does.
        const draw = (back: GPUTexture, layer: Layer | null, source?: GPUTexture, shape?: GPUTexture, opacity?: number, mode?: number, styled=true, resolved=false, only?: Effect[], fill?: number, frame?: { x: number; y: number; res: number; sx: number; sy: number }, listed?: LayerInputs, stripTarget?: { out: GPUTexture; scissor: Rect }, level: MiniLevel = 0): GPUTexture => {
          const out = stripTarget ? stripTarget.out : texture(back.width, back.height), s = layer ? surfaceOf(layer) : undefined, m = !resolved && layer?.maskEnabled ? surfaceOf(layer, true) : undefined;
          const bodyIter = narrow && listed ? listed.body : s?.tiles;
          const maskIter = narrow && listed ? (m ? listed.mask : undefined) : m?.tiles;
          const bodyLen = narrow && listed ? listed.body.length : (s?.tiles.size ?? 0);
          const maskLen = narrow && listed ? (m ? listed.mask.length : 0) : (m?.tiles.size ?? 0);
          // Each sub-table holds one surface's tiles at half load.
          let count = 1; while (count < Math.max(1, bodyLen, maskLen) * 2) count *= 2;
          const effects = only ?? (styled && layer?.styles ? [...liveEffects(layer.styles)].reverse().filter(e=>e.kind==='colorOverlay'||e.kind==='gradientOverlay'||e.kind==='patternOverlay') : []);
          // The table depends on the layer, its effects and where its pages sit,
          // not on opacity or blend: built once per render while pages stay put.
          const tableKey = layer ? `${styled?1:0}${m?1:0}:${only?only.map(e=>layer.styles?liveEffects(layer.styles).indexOf(e):-1).join(','):'-'}:${pages.generation}:${narrow && listed ? listed.key : ''}:L${level}` : only ? null : 'none';
          let storage = tableKey === null ? undefined : layer ? tableCache.get(layer)?.get(tableKey) : tableCache.get(null)?.get(tableKey);
          stats.draws++;const adjustment = layer?.adjustment;
          if (!storage) {
            // The 256-entry colour table only for adjustments, which have no effects.
            const cube = adjustment && !ownShader.has(adjustment.filterId) ? cubeOf(getFilter(adjustment.filterId)!, adjustment.values) : null;
            const lutSize = cube ? Math.ceil(CUBE_NODES / 4) : adjustment ? 256 : 0;
            const table = new Uint32Array((count * 2 + lutSize + effects.length * 3 + effects.reduce((n,e)=>n+(e.kind==='patternOverlay'?1024:e.kind==='gradientOverlay'?e.gradient.stops.length:0),0)) * 4), tf=new Float32Array(table.buffer);let tail=count*2+lutSize+effects.length*3;
            const pack=(color:string,alpha:number)=>{const c=hexToRgb(color);return (c[0]|c[1]<<8|c[2]<<16|Math.round(alpha*255)<<24)>>>0;};
            for (let i=0;i<effects.length;i++) { const e=effects[i]!,offset=(count*2+lutSize+i*3)*4; table[offset+1]=BLEND_MODES.indexOf('blend' in e?e.blend:'source-over');
              if(e.kind==='colorOverlay')table[offset]=pack(e.color,e.opacity);
              if(e.kind==='patternOverlay'&&layer){const tile=patternTile(e.pattern),pixels=patternData(tile),b=this.overlayBox(layer),start=tail;tail+=1024;table[offset+2]=4;table[offset+3]=start;tf.set([b?.x0??0,b?.y0??0,0,0],offset+4);tf[offset+8]=Math.max(.05,e.scale/100/maxScaleOf(layer));tf[offset+11]=e.opacity;for(let n=0;n<1024;n++)table[(start+n)*4]=(pixels[n*4]!|pixels[n*4+1]!<<8|pixels[n*4+2]!<<16|pixels[n*4+3]!<<24)>>>0;}

              if(e.kind==='gradientOverlay'&&layer){const stops=e.gradient.stops,b=this.overlayBox(layer);table[offset]=stops.length;table[offset+2]=e.style==='radial'?2:e.style==='reflected'?3:e.style==='angle'?5:e.style==='diamond'?6:1;table[offset+3]=tail;for(const stop of stops){table[tail*4]=pack(stop.color,1);tf[tail*4+1]=stop.at;tf[tail*4+2]=stop.opacity;tail++;}tf.set([b?.x0??0,b?.y0??0,b?b.x1-b.x0:1,b?b.y1-b.y0:1],offset+4);tf.set([e.angle*Math.PI/180,Math.max(.01,e.scale/100),e.reverse?1:0,e.opacity],offset+8);}
            }
            for (const [iter, offset] of [[bodyIter, 0], [maskIter, count]] as const) if (iter) for (const [key, tile] of iter) {
              const page = pages.slot(tile.id, level) ?? (level > 0 ? pages.slot(tile.id, 0) : undefined); if (page === undefined) continue;
              let slot = Math.imul(key + 1, 2654435761) >>> 0 & count - 1;
              while (table[(offset + slot) * 4]) slot = slot + 1 & count - 1;
              table[(offset + slot) * 4] = key + 1; table[(offset + slot) * 4 + 1] = page + 1;
            }
            if (cube) packCube(cube, table, count * 8);
            else if (adjustment && (['levels-io','curves','invert','posterize'].includes(adjustment.filterId) || !ownShader.has(adjustment.filterId))) {
              const lut = adjustmentLut(adjustment.filterId, adjustment.values);
              for(let i=0;i<256*4;i++) table[count*8+i]=lut[i]!;
            }
            storage = arena.alloc(table);stats.tableBytes+=table.byteLength;
            if (tableKey !== null) { let byKey = tableCache.get(layer); if (!byKey) tableCache.set(layer, byKey = new Map()); byKey.set(tableKey, storage); }
          }

          const data = new ArrayBuffer(192), f = new Float32Array(data), u = new Uint32Array(data);
          const pl = layer ? placementOf(layer) : null;
          const crispTexel = !frame && !!layer?.text && !!pl && pl.rotation === 0
            && Math.abs(pl.scaleX * grid.scale - 1) < 1e-3
            && Math.abs(pl.scaleY * grid.scale - 1) < 1e-3;
          u[38] = m?.cols ?? 1; u[39] = crispTexel ? 2 : (!frame && grid.scale > 1 && flag('pixelZoom') ? 1 : 0); u[40] = m?.width ?? 1; u[41] = m?.height ?? 1;
          f.set(frame ? [frame.sx, frame.sy] : [1, 1], 36);
          f.set(frame ? [frame.x, frame.y, 1 / frame.res, opacity ?? layer?.opacity ?? 1, 0, 0, 1] : [grid.x, grid.y, grid.scale, opacity ?? layer?.opacity ?? 1, layer?.x ?? 0, layer?.y ?? 0, layer ? maxScaleOf(layer) : 1]);
          // The plane's inverse: document pixels back to the layer's own grid.
          // In a layer's own grid (`frame`) there is no plane to undo.
          if (pl) f.set(frame || pl.rotation === 0 && pl.scaleX === pl.scaleY && pl.scaleX > 0 ? [0, 0, 0, 0] : [pl.scaleX, pl.scaleY, Math.cos(pl.rotation), Math.sin(pl.rotation)], 44);
          else f.set([0, 0, 0, 0], 44);
          const effScale = (frame ? 1 / frame.res : grid.scale) * (layer ? maxScaleOf(layer) : 1);
          const aaFlag = !frame && flag('tileMinis') && level === 0 && effScale > 0.25 && effScale <= 0.5 ? 4096 : 0;
          u[7] = mode ?? (layer ? BLEND_MODES.indexOf(layer.blend) : 0); u[8] = (layer?.kind === 'group' ? m : s)?.width ?? 1; u[9] = (layer?.kind === 'group' ? m : s)?.height ?? 1; u[10] = (layer?.kind === 'group' ? m : s)?.cols ?? 1; u[11] = shape ? 2 : m ? 1 : 0; u[12] = count; u[13] = adjustment ? 2 : source ? 1 : 0;u[32]=s?.fill??0;u[33]=m?.fill??0; f[34]=fill??(styled?(layer?.styles?.fillOpacity??1):1);u[35]=(lazyClears.has(back)?1:0)|(source&&lazyClears.has(source)?2:0)|(shape&&lazyClears.has(shape)?4:0)|((level&3)<<8)|((level&3)<<10)|aaFlag;u[15]=effects.length;
          if (adjustment) {
            u[14] = source ? 6 : adjustment.filterId === 'levels' ? 4 : adjustment.filterId === 'threshold' ? 1 : adjustment.filterId === 'hue-saturation' ? 2 : adjustment.filterId === 'gradient-map' ? 3 : !ownShader.has(adjustment.filterId) && getFilter(adjustment.filterId)?.colourMap ? 5 : 0;
            const v=adjustment.values, n=(k:string,d:number)=>typeof v[k]==='number'?v[k] as number:d;
            f.set([n('hue',0)/360,n('sat',0)/100,n('light',0)/100,v['colorize']?1:0],16);
            const a=hexToRgb(String(v['from']??'#000000')),b=hexToRgb(String(v['to']??'#ffffff'));
            f.set([a[0]/255,a[1]/255,a[2]/255,n('mix',100)/100],20); f.set([b[0]/255,b[1]/255,b[2]/255,n('level',128)],24);f.set([n('brightness',100)/100,n('contrast',100)/100,n('saturate',100)/100,n('hue',0)*Math.PI/180],28);
          }
          const uniform = arena.alloc(new Uint8Array(data));
          const group = device.createBindGroup({ layout: this.pipeline!.getBindGroupLayout(0), entries: [{ binding: 0, resource: viewOf(back) }, { binding: 1, resource: atlas }, { binding: 2, resource: storage }, { binding: 3, resource: uniform }, { binding: 4, resource: viewOf(source ?? back) }, { binding: 5, resource: viewOf(shape ?? back) }] });
          const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(out), loadOp: stripTarget ? 'load' : 'clear', storeOp: 'store' }] });
          if (stripTarget) pass.setScissorRect(stripTarget.scissor.x, stripTarget.scissor.y, stripTarget.scissor.w, stripTarget.scissor.h);
          else if (!frame) scissor(pass);
          pass.setPipeline(this.pipeline!); pass.setBindGroup(0, group); pass.draw(3); pass.end();
          if (!stripTarget) { releaseTexture(back); if (source && source !== back) releaseTexture(source); }
          return out;
        };
        /**
         * 1.6: True when a plain unmasked Normal layer completely covers `area` with opaque (alpha=255) pixels.
         */
        const isOpaqueCover = (l: Layer, area: Rect): boolean => {
          const pl = placementOf(l);
          if (pl.rotation !== 0) return false;
          const s = surfaceOf(l);
          if (!s || l.maskEnabled) return false;
          const docBox = boundsOf(pl, 0, 0, s.width, s.height);
          if (docBox.x > area.x - 1 || docBox.y > area.y - 1 || docBox.x + docBox.w < area.x + area.w + 1 || docBox.y + docBox.h < area.y + area.h + 1) return false;
          const local = regionToLayer(pl, s.width, s.height, area, 1);
          if (!local) return false;
          const tx0 = Math.max(0, Math.floor(local.x / 256));
          const ty0 = Math.max(0, Math.floor(local.y / 256));
          const tx1 = Math.min(s.cols, Math.ceil((local.x + local.w) / 256));
          const ty1 = Math.min(Math.ceil(s.height / 256), Math.ceil((local.y + local.h) / 256));
          if (tx1 <= tx0 || ty1 <= ty0) return false;
          const fillOpaque = (s.fill >>> 24) === 255;
          for (let ty = ty0; ty < ty1; ty++) {
            for (let tx = tx0; tx < tx1; tx++) {
              const t = s.tiles.get(ty * s.cols + tx);
              if (!t) { if (!fillOpaque) return false; }
              else if (!t.opaque && !(t.solid !== undefined && (t.solid >>> 24) === 255)) return false;
            }
          }
          return true;
        };
        /**
         * 7.4: Apply 2+ consecutive full-opacity Normal unmasked colour-map adjustments
         * in a single render pass using one composed 33x33x33 3D LUT.
         */
        const canChainAdj = flag('chainAdjustments')
          ? (l: Layer): boolean => l.opacity >= 1 && l.blend === 'source-over' && !l.maskEnabled
              && !!l.adjustment && !ownShader.has(l.adjustment.filterId)
              && !!getFilter(l.adjustment.filterId)?.colourMap
          : undefined;
        const drawChainedAdjustments = (back: GPUTexture, layers: readonly Layer[]): GPUTexture | null => {
          const steps: { filter: NonNullable<ReturnType<typeof getFilter>>; values: NonNullable<Layer['adjustment']>['values'] }[] = [];
          for (const l of layers) {
            const f = l.adjustment ? getFilter(l.adjustment.filterId) : undefined;
            if (!f?.colourMap || !l.adjustment) return null;
            steps.push({ filter: f, values: l.adjustment.values });
          }
          const cube = mergedCubeOf(steps);
          if (!cube) return null;
          stats.draws++;
          stats.chainedAdj = (stats.chainedAdj ?? 0) + layers.length;
          const out = texture();
          const count = 1;
          const lutSize = Math.ceil(CUBE_NODES / 4);
          const table = new Uint32Array((count * 2 + lutSize) * 4);
          packCube(cube, table, count * 8);
          const storage = arena.alloc(table);
          stats.tableBytes += table.byteLength;
          const data = new ArrayBuffer(192), f = new Float32Array(data), u = new Uint32Array(data);
          u[38] = 1; u[39] = grid.scale > 1 && flag('pixelZoom') ? 1 : 0; u[40] = 1; u[41] = 1;
          f.set([1, 1], 36);
          f.set([grid.x, grid.y, grid.scale, 1, 0, 0, 1], 0);
          f.set([0, 0, 0, 0], 44);
          u[7] = 0; u[8] = 1; u[9] = 1; u[10] = 1; u[11] = 0; u[12] = count; u[13] = 2; u[14] = 5; u[15] = 0;
          u[32] = 0; u[33] = 0; f[34] = 1; u[35] = lazyClears.has(back) ? 1 : 0;
          const uniform = arena.alloc(new Uint8Array(data));
          const group = device.createBindGroup({ layout: this.pipeline!.getBindGroupLayout(0), entries: [{ binding: 0, resource: viewOf(back) }, { binding: 1, resource: atlas }, { binding: 2, resource: storage }, { binding: 3, resource: uniform }, { binding: 4, resource: viewOf(back) }, { binding: 5, resource: viewOf(back) }] });
          const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(out), loadOp: 'clear', storeOp: 'store' }] });
          scissor(pass);
          pass.setPipeline(this.pipeline!); pass.setBindGroup(0, group); pass.draw(3); pass.end();
          releaseTexture(back);
          return out;
        };
        /**
         * The layer's tiles over what `grid` covers now. A group's kept node
         * has a grid of its own, reaching past the view: with the view's
         * tiles alone, its mask (and those of the adjustments in it) counted
         * as empty outside the view, and the node was kept that way.
         */
        const ensureHere = (layer: Layer, cull: Rect | null = null) => ensure(layer, cull ?? rect(grid.x, grid.y, grid.w / grid.scale, grid.h / grid.scale));
        /** Draw one layer directly into `grid`, splitting into scissored strips if its visible tiles exceed atlas capacity. */
        const drawLayerDirect = async (backdrop: GPUTexture, source: Layer, override: boolean, docArea?: Rect | null): Promise<GPUTexture> => {
          // This shader knows no drag matrix: the layer is drawn from a copy in its dragged place.
          const layer = !nested && byMatrix(source) ? placedCopy(source) : source;
          const gridArea = docArea ?? rect(grid.x, grid.y, grid.w / grid.scale, grid.h / grid.scale);
          const list = inputsOf(layer, gridArea, false);
          // Part 6.1 live Filter Dialog GPU recipe preview (0 ms slider updates).
          if (flag('gpuRecipes') && this.liveRecipePreview && this.liveRecipePreview.layerId === layer.id) {
            const lvl = layerLevel(layer, grid.scale);
            const cap = lvl === 0 ? pages.capacity : pages.capacity * (lvl === 1 ? 16 : 256);
            if (!narrow || list.tiles.length <= cap) {
              await ensureTiles(list.tiles, lvl);
              const raw = draw(clear(), layer, undefined, undefined, 1, 0, false, false, undefined, undefined, undefined, list, undefined, lvl);
              const temp: GPUTexture[] = [];
              const processed = applyGpuRecipe(device, encoder, arena, raw, [this.liveRecipePreview.node], temp, grid.scale);
              const out = draw(backdrop, null, processed, undefined, override ? 1 : layer.opacity, override ? 0 : BLEND_MODES.indexOf(layer.blend));
              releaseTexture(raw);
              if (temp.length) effectsResources.push({ dispose: () => disposeRecipeTextures(temp, device) });
              stats.gpuRecipePreviews = (stats.gpuRecipePreviews ?? 0) + 1;
              return out;
            }
          }
          // Part 6.1 gpuRecipes: if a deferred layer has a GPU recipe and any visible
          // tile is not ready yet, preview the recipe in 0 ms from its pre-command source surface!
          if (list.tiles.some(t => t.missing) && recipeReady(layer)) {
            const surf = surfaceOf(layer);
            const gp = surf?.gpuRecipe;
            const recipeNodes = gp?.nodes as RecipeNode[] | undefined;
            if (recipeNodes && recipeNodes.length) {
              const lvl = layerLevel(layer, grid.scale);
              const srcLayer = gp?.source ? ({ ...layer, surface: gp.source } as Layer) : layer;
              if (alreadyPlaced.has(layer)) alreadyPlaced.add(srcLayer);
              const srcList = gp?.source ? inputsOf(srcLayer, gridArea, false) : list;
              const cap = lvl === 0 ? pages.capacity : pages.capacity * (lvl === 1 ? 16 : 256);
              if (!narrow || srcList.tiles.length <= cap) {
                await ensureTiles(srcList.tiles, lvl);
                const raw = draw(clear(), srcLayer, undefined, undefined, 1, 0, false, false, undefined, undefined, undefined, srcList, undefined, lvl);
                const temp: GPUTexture[] = [];
                const processed = applyGpuRecipe(device, encoder, arena, raw, recipeNodes, temp, grid.scale);
                const out = draw(backdrop, null, processed, undefined, override ? 1 : layer.opacity, override ? 0 : BLEND_MODES.indexOf(layer.blend));
                releaseTexture(raw);
                if (temp.length) effectsResources.push({ dispose: () => disposeRecipeTextures(temp, device) });
                stats.gpuRecipePreviews = (stats.gpuRecipePreviews ?? 0) + 1;
                return out;
              }
            }
          }
          const lvl = layerLevel(layer, grid.scale);
          const cap = lvl === 0 ? pages.capacity : pages.capacity * (lvl === 1 ? 16 : 256);
          if (this.liveStroke && this.liveStroke.layerId === layer.id && this.strokeFx) {
            if (!narrow || list.tiles.length <= cap) {
              await ensureTiles(list.tiles, lvl);
              const raw = draw(clear(), layer, undefined, undefined, 1, 0, false, false, undefined, undefined, undefined, list, undefined, lvl);
              const strokedTex = texture(raw.width, raw.height);
              const pl = placementOf(layer);
              this.strokeFx.composite(encoder, arena, raw, strokedTex, this.liveStroke.colorRgba, this.liveStroke.opacity, this.liveStroke.erase, grid.x, grid.y, grid.scale, pl.x, pl.y, pl.scaleX, pl.scaleY, scissor);
              const out = draw(backdrop, null, strokedTex, undefined, override ? 1 : layer.opacity, override ? 0 : BLEND_MODES.indexOf(layer.blend));
              releaseTexture(raw);
              releaseTexture(strokedTex);
              stats.gpuLiveStroke = 1;
              return out;
            }
          }
          if (!narrow || list.tiles.length <= cap) {
            await ensureTiles(list.tiles, lvl);
            return draw(backdrop, layer, undefined, undefined, override ? 1 : undefined, override ? 0 : undefined, true, false, undefined, undefined, undefined, list, undefined, lvl);
          }
          materialize(backdrop);
          const out = texture(backdrop.width, backdrop.height);
          encoder.copyTextureToTexture({ texture: backdrop }, { texture: out }, [backdrop.width, backdrop.height]);
          const full = grid.dirty ?? rect(0, 0, grid.w, grid.h);
          const stack: Rect[] = [full];
          while (stack.length) {
            const r = stack.pop()!;
            if (r.w <= 0 || r.h <= 0) continue;
            const sArea = rect(grid.x + (r.x - 2) / grid.scale, grid.y + (r.y - 2) / grid.scale, (r.w + 4) / grid.scale, (r.h + 4) / grid.scale);
            const sub = inputsOf(layer, sArea, false);
            if (sub.tiles.length > cap && (r.h > 1 || r.w > 1)) {
              if (r.h >= r.w) {
                const h1 = Math.floor(r.h / 2);
                stack.push(rect(r.x, r.y + h1, r.w, r.h - h1), rect(r.x, r.y, r.w, h1));
              } else {
                const w1 = Math.floor(r.w / 2);
                stack.push(rect(r.x + w1, r.y, r.w - w1, r.h), rect(r.x, r.y, w1, r.h));
              }
              continue;
            }
            await ensureTiles(sub.tiles, lvl);
            draw(backdrop, layer, undefined, undefined, override ? 1 : undefined, override ? 0 : undefined, true, false, undefined, undefined, undefined, sub, { out, scissor: r }, lvl);
          }
          releaseTexture(backdrop);
          return out;
        };
        const placedPipeline = placedPipelines.get(device) ?? (() => { const module = device.createShaderModule({ code: placedShader(blend) }), p = device.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vertex' }, fragment: { module, entryPoint: 'fragment', targets: [{ format: this.format }] } }); placedPipelines.set(device, p); return p; })();
        /** Ensure `t` is safe to render into in-place (never mutate a shared/pinned clear or crossfade backdrop). */
        const mutableTarget = (t: GPUTexture): GPUTexture => {
          if (!pinnedTextures.has(t) && !clearTextureSet.has(t)) { materialize(t); return t; }
          const out = texture(t.width, t.height);
          if (lazyClears.has(t)) {
            encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(out), clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }] }).end();
          } else {
            encoder.copyTextureToTexture({ texture: t }, { texture: out }, [t.width, t.height]);
          }
          return out;
        };
        let gridOpaque = doc.matte !== 'transparent';
        const useRectCore = flag('gpuRectCore') && !!graph;
        const place = (back: GPUTexture, plane: GPUTexture, frame: [number, number], s: number, alpha: number, mode: number, sy = s, turn?: Affine): GPUTexture => {
          materialize(plane);
          if (useRectCore && (mode === 0 || mode === 2 || (mode === 1 && gridOpaque))) {
            const target = mutableTarget(back);
            if (flag('batchNodePlace')
              ? placeBatch.queue(encoder, target, plane, frame, s, sy, alpha, mode, gridOpaque, grid, turn)
              : tryPlaceHwRect(device, encoder, arena, target, plane, frame, s, sy, alpha, mode, gridOpaque, grid, scissor, turn)) {
              stats.draws++;
              return target;
            }
          }
          materialize(back);
          const out = texture(back.width, back.height), data = new ArrayBuffer(80), f = new Float32Array(data), u = new Uint32Array(data);
          setTurn(f, 12, turn);
          f.set([grid.x, grid.y, grid.scale, alpha, frame[0], frame[1], s]); u[7] = mode; f[8] = sy; u[9] = flag('pixelZoom') ? 1 : 0;
          const uniform = arena.alloc(new Uint8Array(data));
          const group = device.createBindGroup({ layout: placedPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: viewOf(back) }, { binding: 1, resource: viewOf(plane) }, { binding: 2, resource: uniform }] });
          const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(out), loadOp: 'clear', storeOp: 'store' }] }); scissor(pass);pass.setPipeline(placedPipeline); pass.setBindGroup(0, group); pass.draw(3); pass.end(); releaseTexture(back); return out;
        };
        const freeze = (source: GPUTexture, format: GPUTextureFormat = 'rgba16float', crop?: { x: number; y: number; w: number; h: number }): GPUTexture => {
          materialize(source);
          const w = crop ? crop.w : source.width, h = crop ? crop.h : source.height;
          const out = createTexture(device, { size: [w, h], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST });
          if (crop && source.format === format) {
            encoder.copyTextureToTexture({ texture: source, origin: [crop.x, crop.y] }, { texture: out, origin: [0, 0] }, [w, h]);
            return out;
          }
          if (crop) {
            const pipeline = cachedDisplayPipeline(device, format, cellDisplay, cellDisplayPipelines);
            const offset = arena.alloc(new Int32Array([-crop.x, -crop.y]));
            const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(out), loadOp: 'clear', storeOp: 'store' }] });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: viewOf(source) }, { binding: 1, resource: offset }] }));
            pass.draw(3); pass.end();
            return out;
          }
          let pipeline=this.copyPipelines.get(format);if(!pipeline){const module=device.createShaderModule({code:display});pipeline=device.createRenderPipeline({layout:'auto',vertex:{module,entryPoint:'vertex'},fragment:{module,entryPoint:'fragment',targets:[{format}]}});this.copyPipelines.set(format,pipeline);}
          const pass=encoder.beginRenderPass({colorAttachments:[{view:viewOf(out),loadOp:'clear',storeOp:'store'}]});pass.setPipeline(pipeline);pass.setBindGroup(0,device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:viewOf(source)}]}));pass.draw(3);pass.end();return out;
        };
        const showNode = (image: NodeImage, layer: Layer, back: GPUTexture, override: boolean): GPUTexture => {
          const opacity=override?1:layer.opacity,mode=override||layer.kind==='group'&&layer.passThrough!==false&&!styleIsActive(layer.styles)?0:BLEND_MODES.indexOf(layer.blend),at:[number,number]=[image.x,image.y];
          const sy=image.scaleY??image.scale;
          for(const p of image.below)back=place(back,p.texture,at,image.scale,p.alpha*opacity,p.blend,sy,image.turn);
          back=place(back,image.body,at,image.scale,opacity,mode,sy,image.turn);
          for(const p of image.above)back=place(back,p.texture,at,image.scale,p.alpha*opacity,p.blend,sy,image.turn);return back;
        };
        /**
         * A styled leaf, as renderStyle frames it: effects in the layer's own
         * grid (its pixel box plus their reach, at the resolution the CPU picks
         * for this view), then placed into the cell. Computing them on the
         * cell's grid instead put every scaled layer's edges on other pixels.
         */
        const EFFECTS_PIXEL_BUDGET = !this.draft && this.finishWhole ? Infinity : 16_000_000;
        /** Group tiles are not effects: a frame that had to make many of them left every effect to the next, which had to make them again. */
        const groupTilePixels = (): number => (stats.groupTilesBuilt ?? 0) * GROUP_TILE * GROUP_TILE;
        /**
         * Time for new pictures in this frame. Standing still, as long as the rest
         * of the frame takes: with thousands of layers that is 60 ms, and 12 ms of
         * new pictures a frame meant a hundred frames to finish. A new input still stops it.
         */
        const nodeBudgetMs = this.draft || bgWarm || !(this.frameBudgetMs > 0) ? this.frameBudgetMs : Math.max(this.frameBudgetMs, Math.min(120, this.restMs), this.slices ? Math.min(2000, 120 * 2 ** this.slices) : 0);
        /** Dragging thousands of layers, a group left behind among the moving ones shows more than a slower frame. */
        const MANY_EFFECTS_MS = 400, manyCarried = this.draft && (this.carried?.ids.size ?? 0) >= CARRY_MANY;
        /**
         * Effects are redrawn during a gesture too, until the frame has taken
         * this long: showing every changed one as it was left dragged layers
         * standing still in their styled groups until the release.
         */
        const DRAFT_EFFECTS_MS = 40, framePainting = performance.now();
        const postpone = async () => this.draft ? performance.now() - framePainting > (manyCarried ? MANY_EFFECTS_MS : DRAFT_EFFECTS_MS) : !nested && await this.cutShort();
        /** Pictures of another state or zoom level drawn in this frame: whatever is composed with one is not to be kept. */
        let standIns = 0;
        const standIn = () => { standIns++; if (this.liveStroke) this.fxOwed = true; else stats.nearHits++; this.drafted = true; };
        /** A layer's node placed where the layer is now, moved or resized with it. */
        const follow = (n: CachedNode, layer: Layer): NodeImage => {
          const a = n.from, b = placementOf(layer); if (!a) return n.image;
          const kx = b.scaleX / a.scaleX, ky = b.scaleY / a.scaleY;
          if (a.x === b.x && a.y === b.y && kx === 1 && ky === 1 && a.rotation === b.rotation) return n.image;
          // Turned, mirrored, or resized while turned: more than a place and a size.
          if (a.rotation !== b.rotation || !(kx > 0 && ky > 0) || b.rotation && (kx !== 1 || ky !== 1)) { const back = invert(matrixOf(a)); return back ? { ...n.image, turn: compose(matrixOf(b), back) } : n.image; }
          return { ...n.image, x: b.x + (n.image.x - a.x) * kx, y: b.y + (n.image.y - a.y) * ky, scale: n.image.scale * kx, scaleY: (n.image.scaleY ?? n.image.scale) * ky };
        };
        /**
         * Whether a kept picture, placed as `at`, shows all of `needed`. A cropped one
         * holds only what was in view when it was made: moved along with a drag it left
         * whole layers out of the part that came into view.
         */
        const covers = (n: CachedNode, at: NodeImage, needed: Rect | null): boolean => {
          if (!n.cropped || !needed) return true;
          const from = n.image, kx = at.scale / from.scale, ky = (at.scaleY ?? at.scale) / (from.scaleY ?? from.scale);
          const held = rect(at.x + (n.area.x - from.x) * kx, at.y + (n.area.y - from.y) * ky, n.area.w * kx, n.area.h * ky);
          if (!at.turn) return rectContains(held, needed, 1 / step);
          const back = invert(at.turn); if (!back) return false;
          return [[needed.x, needed.y], [needed.x + needed.w, needed.y], [needed.x, needed.y + needed.h], [needed.x + needed.w, needed.y + needed.h]].every(([px, py]) =>
            rectContains(held, rect(back[0] * px! + back[2] * py! + back[4], back[1] * px! + back[3] * py! + back[5], 0, 0), 1 / step));
        };
        /** What a cropped picture holds past the view, for the next pan: a good part of its size, so little of it once the cache fills up. */
        const panMargin = (scale: number): number => {
          const px = graph && graph.bytes < graph.budgetBytes() * .5 ? 256 : 32;
          return Math.min(px / Math.max(0.01, scale), 512);
        };
        const styledLeaf = async (layer: Layer, backdrop: GPUTexture, override: boolean): Promise<GPUTexture> => {
          const curGridDoc = rect(grid.x, grid.y, grid.w / grid.scale, grid.h / grid.scale);
          const targetVisDoc = nested ? curGridDoc : (styledGroupDepth === 0 ? union(curGridDoc, frameVisDoc)! : curGridDoc);
          const leafBounds = graph?.bounds(layer.id) ?? null;
          const neededVisBounds = leafBounds ? intersect(targetVisDoc, leafBounds) : targetVisDoc;
          const spare=heldFor(layer.id,neededVisBounds);if(spare)return showNode(spare,layer,backdrop,override);
          const cached=graph?.get(layer.id,step);
          if(cached&&graph!.current(layer.id,cached)&&(!cached.cropped||!neededVisBounds||rectContains(cached.area,neededVisBounds))){stats.cacheHits++;return showNode(cached.image,layer,backdrop,override);}
          // Dragging thousands of layers: their effects as they were, moved and resized along, not each looked at again in every frame.
          if (manyCarried && cached?.from && cached.carry?.serial === this.carried!.serial) {
            const along = follow(cached, layer); if (along !== cached.image && covers(cached, along, neededVisBounds)) { standIn(); return showNode(along, layer, backdrop, override); }
          }
          const deferFx = flag('effectsLater') && !nested;
          // Cap tiny styled-leaf rebuilds per frame as well as total pixels so 1,000+ small
          // styled leaves on a zoom change refine progressively instead of issuing 10,000+ passes in one 4 s frame.
          const overNodeCount = this.draft && deferFx && (stats.recomputedNodes ?? 0) >= 64 && nodeWorkMs >= 24;
          const overBudget = (deferFx && (stats.recomputedPixels ?? 0) - groupTilePixels() >= EFFECTS_PIXEL_BUDGET) || overNodeCount;
          const timeSliced = this.frameBudgetMs > 0 && flag('frameBudget') && !nested && (stats.recomputedNodes ?? 0) >= 1 && (stats.nodesRefused ?? 0) === 0 && nodeWorkMs >= nodeBudgetMs;
          await checkStop();
          const late = (deferFx && await postpone()) || timeSliced;
          if ((deferFx || timeSliced) && cached && (late || overBudget)) { const along = follow(cached, layer); if (covers(cached, along, neededVisBounds)) { standIn(); return showNode(along, layer, backdrop, override); } }
          const near=!cached&&(this.draft||late||overBudget)?graph?.nearest(layer.id,step):undefined;if(near&&(!near.cropped||!neededVisBounds||rectContains(near.area,neededVisBounds))){standIn();return showNode(near.image,layer,backdrop,override);}
          // Never stall for seconds building hundreds of brand-new styled leaves in a single frame
          // once the frame/node budget is spent (or on a draft frame while source tiles are missing):
          // draw the unstyled body as a stand-in and let the progressive follow-up slice finish them.
          const leafMissing = !!layer.surface && inputsOf(layer, flag('visibleHugeEffects') ? neededVisBounds : null, false).tiles.some(t => t.missing);
          if (this.draft && !nested && (leafMissing || !cached && (late || overBudget))) {
            standIn();
            return await drawLayerDirect(backdrop, layer, override, null);
          }
          const styles = layer.styles!, vs = graph?step:grid.scale, leafStart = performance.now();
          const small = !layer.surface || layer.surface.width * layer.surface.height <= 1048576 && [...layer.surface.tiles.values()].every(t => !!t.hot);
          const scanned = layer.surface ? surfaceBox(layer.surface) : undefined;
          const known = scanned !== undefined ? scanned : small ? pixelBox(layer.canvas) : (() => { const b = layer.surface!.bounds(); return b && { x0: Math.floor(b.x), y0: Math.floor(b.y), x1: Math.ceil(b.x + b.w), y1: Math.ceil(b.y + b.h) }; })();
          if (!known) return backdrop;
          // compositor.styled(): zoomed out, one effect sample per view pixel
          // (a first draft's size cap included); otherwise full resolution.
          const turned = layer.rotation ? uprightFrame(layer, known, vs) : null;
          const { ls, lx0, ly0, res, gw, gh, frame } = turned ?? leafFrame(layer, known, vs);
          // The tiles at the size the grid reads them. Whole ones for a grid
          // several times coarser were most of what a zoomed-out document
          // sent to the GPU, and one pixel in five of them was looked at.
          const level: MiniLevel = graph ? levelForScale((turned ? maxScaleOf(layer) : 1) / res) : 0;
          // Its pixels are drawn through the plane onto the upright grid, and the rest is an upright layer's.
          const flat = turned ? uprightLayer(layer, turned.box) : layer;
          // The effects grid is the layer's own pixels: placed back with the
          // layer's scale on each axis. One scale (the larger) for both put a
          // layer stretched by a free transform at the wrong height, and the
          // clip cut what lay past it: the side opposite the dragged corner.
          const sxl = scaleXOf(flat), syl = scaleYOf(flat);
          const opacity = override ? 1 : layer.opacity, blend = override ? 0 : BLEND_MODES.indexOf(layer.blend), at: [number, number] = [layer.x + lx0 * sxl, layer.y + ly0 * syl], s = sxl * res, sy = syl * res;
          // Item 2: Draw only the visible part (+ effect reach halo) of effects on huge layers.
          let isCroppedLeaf = false;
          let compW = gw, compH = gh, compFrame = frame;
          let compCx0 = 0, compCy0 = 0;
          let freezeCrop: { x: number; y: number; w: number; h: number } | undefined;
          let outAt: [number, number] = at;
          let outArea: Rect = rect(at[0], at[1], gw * s, gh * sy);
          let compDoc: Rect | null = null;
          if (flag('visibleHugeEffects') && graph && !nested) {
            const neededVis = intersect(targetVisDoc, outArea);
            if (!neededVis) return backdrop;
            const panMarginDoc = styledGroupDepth === 0 ? panMargin(vs) : 0;
            const validDoc = intersect(roundOut(neededVis, panMarginDoc), outArea)!;
            const vx0 = Math.max(0, Math.floor((validDoc.x - at[0]) / s));
            const vy0 = Math.max(0, Math.floor((validDoc.y - at[1]) / sy));
            const vx1 = Math.min(gw, Math.ceil((validDoc.x + validDoc.w - at[0]) / s));
            const vy1 = Math.min(gh, Math.ceil((validDoc.y + validDoc.h - at[1]) / sy));
            const vw = Math.max(1, vx1 - vx0), vh = Math.max(1, vy1 - vy0);
            const haloGrid = Math.ceil(styleSpread(styles) / (ls * res)) + 8;
            const cx0 = Math.max(0, vx0 - haloGrid), cy0 = Math.max(0, vy0 - haloGrid);
            const cx1 = Math.min(gw, vx1 + haloGrid), cy1 = Math.min(gh, vy1 + haloGrid);
            const cw = Math.max(1, cx1 - cx0), ch = Math.max(1, cy1 - cy0);
            const exceedsDim = gw > device.limits.maxTextureDimension2D || gh > device.limits.maxTextureDimension2D;
            const savesWork = gw * gh > 512 * 512 && cw * ch < gw * gh * 0.75;
            if ((exceedsDim || savesWork) && cw <= device.limits.maxTextureDimension2D && ch <= device.limits.maxTextureDimension2D) {
              isCroppedLeaf = true;
              compCx0 = cx0; compCy0 = cy0;
              compW = cw; compH = ch;
              const ux = res * frame.sx, uy = res * frame.sy;
              compFrame = turned
                ? { x: frame.x + cx0 * res, y: frame.y + cy0 * res, res, sx: 1, sy: 1 }
                : { x: lx0 + cx0 * ux, y: ly0 + cy0 * uy, res, sx: frame.sx, sy: frame.sy };
              freezeCrop = { x: vx0 - cx0, y: vy0 - cy0, w: vw, h: vh };
              outAt = [at[0] + vx0 * s, at[1] + vy0 * sy];
              outArea = rect(outAt[0], outAt[1], vw * s, vh * sy);
              compDoc = rect(at[0] + cx0 * s, at[1] + cy0 * sy, cw * s, ch * sy);
            }
          }
          await ensure(layer, compDoc, !isCroppedLeaf, level);
          // What a node is made from besides the layer's pixels and mask, which
          // the graph follows tile by tile. With these the same, a layer that
          // only moved (or changed opacity, blend, visibility) shows the node
          // it has, and a brush dab redoes the effects around the dab: both
          // used to compute every effect of the whole layer again, each frame.
          const leafKey = known.x0 + ',' + known.y0 + ',' + known.x1 + ',' + known.y1 + ':' + gw + 'x' + gh + ':' + res + ':' + scaleXOf(layer) + ',' + scaleYOf(layer) + ',' + (layer.rotation ?? 0) + ':' + lightKey(layer) + ':' + (layer.maskEnabled ? 1 : 0);
          const kept = !isCroppedLeaf && graph && flag('leafPatch') && cached?.leaf && cached.leaf.key === leafKey && cached.leaf.styles === styles && !cached.whole ? cached : null;
          if (kept) {
            const settleKept = () => { kept.image.x = at[0]; kept.image.y = at[1]; kept.area = rect(at[0], at[1], gw * s, gh * sy); graph!.finish(layer.id, kept, this.mayMiss ? '' : undefined); kept.from = { ...placementOf(layer) }; };
            const L = kept.local ?? null;
            if (!L) { settleKept(); stats.leafMoves = (stats.leafMoves ?? 0) + 1; return showNode(kept.image, layer, backdrop, override); }
            // Grid pixels: I is what changed, O what the effects can change
            // around it, C what O is computed from. C is rendered as a frame
            // of its own on the same lattice, and O copied into the node.
            const D = Math.ceil(styleSpread(styles) / (ls * res)) + 8, ux = res * frame.sx, uy = res * frame.sy;
            // (A turned layer has no such lattice: its effects are redone whole.)
            const ix0 = Math.floor((L.x - lx0) / ux), iy0 = Math.floor((L.y - ly0) / uy), ix1 = Math.ceil((L.x + L.w - lx0) / ux), iy1 = Math.ceil((L.y + L.h - ly0) / uy);
            const ox0 = Math.max(0, ix0 - D), oy0 = Math.max(0, iy0 - D), ox1 = Math.min(gw, ix1 + D), oy1 = Math.min(gh, iy1 + D);
            const cx0 = Math.max(0, ix0 - 2 * D), cy0 = Math.max(0, iy0 - 2 * D), cx1 = Math.min(gw, ix1 + 2 * D), cy1 = Math.min(gh, iy1 + 2 * D), cw = cx1 - cx0, ch = cy1 - cy0;
            if (!turned && (ox1 <= ox0 || oy1 <= oy0)) { settleKept(); return showNode(kept.image, layer, backdrop, override); }
            if (!turned && cw * ch * 2 <= gw * gh) {
              const crop = { x: lx0 + cx0 * ux, y: ly0 + cy0 * uy, res, sx: frame.sx, sy: frame.sy }, live = liveEffects(styles);
              const outer = grid; grid = { ...grid, dirty: null };
              const part = draw(clear([0, 0, 0, 0], cw, ch), layer, undefined, undefined, 1, 0, false, false, undefined, undefined, crop, undefined, undefined, level); pinnedTextures.add(part);
              const pfx = stylePlanes(device, encoder, arena, part, live, 1 / (ls * res), light, e => draw(clear([0, 0, 0, 0], cw, ch), layer, part, undefined, 1, 0, true, true, [e], 0, crop)); effectsResources.push(pfx);
              const mine = [...pfx.below, ...pfx.inner, ...pfx.above].map(p => p.texture).filter(t => !pfx.foreign.has(t)); for (const t of mine) pinnedTextures.add(t);
              const fits = pfx.below.length === kept.image.below.length && pfx.above.length === kept.image.above.length;
              if (fits) {
                let body = draw(clear([0, 0, 0, 0], cw, ch), null, part, undefined, styles.fillOpacity, 0); for (const p of pfx.inner) body = draw(body, null, p.texture, undefined, p.alpha, p.blend);
                const offset = arena.alloc(new Int32Array([cx0, cy0]));
                const patch = (from: GPUTexture, to: GPUTexture) => {
                  materialize(from);
                  const pipeline = cachedDisplayPipeline(device, to.format, cellDisplay, cellDisplayPipelines);
                  const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(to), loadOp: 'load', storeOp: 'store' }] });
                  pass.setScissorRect(ox0, oy0, ox1 - ox0, oy1 - oy0); pass.setPipeline(pipeline);
                  pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: viewOf(from) }, { binding: 1, resource: offset }] })); pass.draw(3); pass.end();
                };
                patch(body, kept.image.body);
                pfx.below.forEach((p, i) => patch(p.texture, kept.image.below[i]!.texture)); pfx.above.forEach((p, i) => patch(p.texture, kept.image.above[i]!.texture));
                releaseTexture(body);
              }
              for (const t of mine) pinnedTextures.delete(t); pinnedTextures.delete(part); releaseTexture(part); grid = outer;
              if (fits) {
                settleKept(); stats.recomputedNodes++; stats.recomputedPixels += cw * ch; stats.leafPatches = (stats.leafPatches ?? 0) + 1; nodeWorkMs += performance.now() - leafStart;
                nodeLog.push('l' + layer.id + ':' + cw + 'x' + ch + '/' + gw + 'x' + gh + ':' + Math.round(performance.now() - leafStart));
                const result = showNode(kept.image, layer, backdrop, override); settle(); return result;
              }
            }
          }
          const savedGrid=grid;if(graph)grid={...grid,dirty:null};
          let raw: GPUTexture;
          const compListed = isCroppedLeaf ? inputsOf(layer, compDoc, false) : undefined;
          if (turned) {
            const outer = grid; grid = { ...grid, x: layer.x + lx0 + compCx0 * res, y: layer.y + ly0 + compCy0 * res, scale: 1 / res, w: compW, h: compH, dirty: null };
            raw = draw(clear([0, 0, 0, 0], compW, compH), layer, undefined, undefined, 1, 0, false, false, undefined, undefined, undefined, compListed, undefined, level); grid = outer;
          } else raw = draw(clear([0, 0, 0, 0], compW, compH), layer, undefined, undefined, 1, 0, false, false, undefined, undefined, compFrame, compListed, undefined, level);
          pinnedTextures.add(raw);
          const sSurf = surfaceOf(layer), mSurf = layer.maskEnabled ? surfaceOf(layer, true) : undefined;
          const sdfKey = `${layer.id}:${sSurf?.tilesVersion ?? 0}:${mSurf?.tilesVersion ?? 0}:${compW}x${compH}:${res}:${lx0},${ly0}${isCroppedLeaf ? `:${compCx0},${compCy0}` : ''}${turned ? `:${layer.scaleX},${layer.scaleY},${layer.rotation}` : ''}`;
          const fx = stylePlanes(device, encoder, arena, raw, liveEffects(styles), 1 / (ls * res), light, e => draw(clear([0, 0, 0, 0], compW, compH), flat, raw, undefined, 1, 0, true, true, [e], 0, compFrame), graph ? this.sdfCacheFor(sdfKey) : undefined); effectsResources.push(fx);
          const own = [...fx.below, ...fx.inner, ...fx.above].map(p => p.texture).filter(t => !fx.foreign.has(t)); for (const t of own) pinnedTextures.add(t);
          if(graph){
            let body=draw(clear([0,0,0,0],compW,compH),null,raw,undefined,styles.fillOpacity,0);for(const p of fx.inner)body=draw(body,null,p.texture,undefined,p.alpha,p.blend);
            const copy=(p:{texture:GPUTexture;alpha:number;blend:number})=>({...p,texture:freeze(p.texture,'rgba16float',freezeCrop)}),image={body:freeze(body,'rgba16float',freezeCrop),below:fx.below.map(copy),above:fx.above.map(copy),x:outAt[0],y:outAt[1],scale:s,scaleY:sy};
            const fp = this.mayMiss ? '' : undefined;
            const kept=graph.put(layer.id,step,image,outArea,fp);
            if(kept){
              if(isCroppedLeaf){kept.cropped=true;stats.croppedStyledLeaves=(stats.croppedStyledLeaves??0)+1;}
              else kept.leaf={key:leafKey,styles};
              kept.from={...placementOf(layer)};
            }
            // The node did not fit: draw these textures straight into the cell
            // and let them go. Losing a cache entry is not a lost frame.
            if(!kept){frameHeld.set(layer.id,{image,area:outArea,cropped:isCroppedLeaf});stats.nodesRefused=(stats.nodesRefused??0)+1;this.failures.budget++;this.lastFailure='budget';textures.push(image.body);for(const p of [...image.below,...image.above])textures.push(p.texture);}
            const leafElapsed = performance.now() - leafStart; nodeWorkMs += leafElapsed;
            stats.recomputedNodes++;stats.recomputedPixels+=compW*compH;nodeLog.push(`l${layer.id}:${compW}x${compH}${isCroppedLeaf?`/${gw}x${gh}`:''}:${Math.round(leafElapsed)}`);
            for(const t of own)pinnedTextures.delete(t);pinnedTextures.delete(raw);releaseTexture(raw);releaseTexture(body);grid=savedGrid;const result=showNode(image,layer,backdrop,override);settle();return result;
          }
          let acc = backdrop; for (const plane of fx.below) acc = place(acc, plane.texture, at, s, plane.alpha * opacity, plane.blend, sy);
          if (!fx.inner.length) acc = draw(acc, layer, undefined, undefined, opacity * styles.fillOpacity, blend, false);
          else { let body = draw(clear([0, 0, 0, 0], gw, gh), null, raw, undefined, styles.fillOpacity, 0); for (const plane of fx.inner) body = draw(body, null, plane.texture, undefined, plane.alpha, plane.blend); acc = place(acc, body, at, s, opacity, blend, sy); releaseTexture(body); }
          for (const plane of fx.above) acc = place(acc, plane.texture, at, s, plane.alpha * opacity, plane.blend, sy);
          for (const t of own) pinnedTextures.delete(t); pinnedTextures.delete(raw); releaseTexture(raw); settle(); return acc;
        };
        const versionOf = (l: Layer): number => graph!.info(l.id)?.version ?? -1;
        /** The scene version of everything composed in place under `owner` (a group node, or null for the document): its members, and those of the plain pass-through groups among them. */
        const memberVersions = (owner: number | null): Map<number, number> => {
          const out = new Map<number, number>();
          const walk = (parent: number | null) => { const items = childIndex.get(parent) ?? []; for (let i = 0; i < items.length; i++) { const l = items[i]!; out.set(l.id, versionOf(l)); if (plainPass(l, items[i + 1])) walk(l.id); } };
          walk(owner); return out;
        };
        const weightOf = (l: Layer, next: Layer | undefined): number => { if (!plainPass(l, next)) return 1; const items = childIndex.get(l.id) ?? []; let n = 0; for (let i = 0; i < items.length; i++) n += weightOf(items[i]!, items[i + 1]); return n; };
        /**
         * Where the members of a group node, or of the document, start being
         * composed, and on what.
         *
         * A member as large as its group, dragged or painted, damages the
         * whole node, and through it most of the view: every member of the
         * group and every item of the document was composed again each frame
         * (some 500 render passes at 4,096 layers) although only one had
         * changed. The members below the first changed one are composed once,
         * alone, and kept; while they stay as they are a frame copies that
         * picture and composes from the changed member up. The changed member
         * is looked for through plain pass-through groups too (`path`: an
         * index at each level), since those compose their members in place.
         * The picture is made only for a frame that redraws at least half the
         * area: a small damage is cheaper to compose under its scissor.
         *
         * `owner` null is the document in this cell: the picture is the cell
         * itself, on the matte, and holds for this view only (`key`).
         */
        const prefixStart = async (owner: Layer | null, before: Map<number, number> | undefined, x: number, y: number, W: number, H: number, redrawArea: Rect | null, scale: number, key: string, blank: () => GPUTexture): Promise<{ acc: GPUTexture; from: number | number[] }> => {
          const none = { acc: blank(), from: 0 };
          if (!flag('groupPrefix')) return none;
          const area = rect(x, y, W / scale, H / scale), slot = owner ? 'group' : 'root', ownerId = owner?.id ?? null;
          let p = graph!.prefixes.get(slot) ?? null;
          if (p && p.id === ownerId && p.key === key) {
            let parent = ownerId, n = 0, same = !p.within || p.within.x <= area.x && p.within.y <= area.y && p.within.x + p.within.w >= area.x + area.w && p.within.y + p.within.h >= area.y + area.h;
            for (let d = 0; same && d < p.path.length; d++) {
              const items = childIndex.get(parent) ?? [], k = p.path[d]!;
              if (k > items.length) { same = false; break; }
              for (let i = 0; same && i < k; i++, n += 2) same = items[i]!.id === p.members[n] && versionOf(items[i]!) === p.members[n + 1];
              const c = items[k];
              // The member the picture stops at must still start a unit of its own.
              if (d + 1 < p.path.length) { if (same && c && c.id === p.groups[d] && plainPass(c, items[k + 1])) parent = c.id; else same = false; }
              else if (c?.clip) same = false;
            }
            if (!same || n !== p.members.length) { graph!.setPrefix(slot, null); p = null; }
          } else p = null;
          if (!p) {
            if (!before || this.draft && stats.nearHits > 0) return none;
            if ((redrawArea ? redrawArea.w * redrawArea.h : W * H) * 2 < W * H) return none;
            const path: number[] = [], groups: number[] = [], done: Layer[] = []; let weight = 0;
            for (let parent = ownerId; ;) {
              const items = childIndex.get(parent) ?? []; let k = 0, stepped = false;
              while (k < items.length && before.get(items[k]!.id) === versionOf(items[k]!)) k++;
              // A clipped member belongs to the base below it: stop at the base.
              while (k > 0 && k < items.length && items[k]!.clip) { k--; stepped = true; }
              for (let i = 0; i < k; i++) { done.push(items[i]!); weight += weightOf(items[i]!, items[i + 1]); }
              path.push(k);
              const c = items[k]; if (!c || stepped || path.length >= 8 || !plainPass(c, items[k + 1])) break;
              groups.push(c.id); parent = c.id;
            }
            if (weight < 8) return none;
            let px = x, py = y, PW = W, PH = H, within: Rect | null = null;
            if (owner) {
              // Adjustments change what is under them and add no pixels of their own.
              let b: Rect | null = null; for (const l of done) if (l.visible && l.opacity > 0 && l.kind !== 'adjustment') b = union(b, graph!.bounds(l.id));
              // A pass-through group holding an adjustment claims the whole
              // document: the picture is cut to the node, and holds only while
              // the node stays inside what it was cut to.
              const cut = b && intersect(b, area); if (!b || !cut) return none;
              within = cut.x === b.x && cut.y === b.y && cut.w === b.w && cut.h === b.h ? null : area;
              px = Math.floor(cut.x * scale) / scale; py = Math.floor(cut.y * scale) / scale; PW = Math.max(1, Math.ceil((cut.x + cut.w - px) * scale)); PH = Math.max(1, Math.ceil((cut.y + cut.h - py) * scale));
            }
            if (PW > device.limits.maxTextureDimension2D || PH > device.limits.maxTextureDimension2D || PW * PH * (this.format === 'rgba32float' ? 16 : 8) > 64 * 1048576) return none;
            const outer = grid, nearBefore = standIns; grid = { x: px, y: py, scale, w: PW, h: PH, dirty: null };
            let made: GPUTexture;
            try {
              let t = blank();
              for (let d = 0, parent = ownerId; d < path.length; d++) { t = await children(parent, t, null, 0, path[d]!); if (d + 1 < path.length) parent = groups[d]!; }
              made = freeze(t, this.format); releaseTexture(t);
            } finally { grid = outer; }
            // A stand-in from another zoom level went into it: not a picture to keep.
            if (standIns !== nearBefore) { textures.push(made); return none; }
            const members: number[] = []; for (const l of done) members.push(l.id, versionOf(l));
            p = { id: ownerId, key, path, groups, members, texture: made, x: px, y: py, within }; graph!.setPrefix(slot, p); stats.prefixBuilt = (stats.prefixBuilt ?? 0) + 1;
          } else stats.prefixHits = (stats.prefixHits ?? 0) + 1;
          // The picture's place in the node, cut to the node and to what is redrawn.
          const ox = Math.round((p.x - x) * scale), oy = Math.round((p.y - y) * scale), r = redrawArea ?? rect(0, 0, W, H);
          const x0 = Math.max(0, ox, r.x), y0 = Math.max(0, oy, r.y), x1 = Math.min(W, ox + p.texture.width, r.x + r.w), y1 = Math.min(H, oy + p.texture.height, r.y + r.h);
          const acc = texture(W, H); encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(acc), clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }] }).end();
          if (x1 > x0 && y1 > y0) encoder.copyTextureToTexture({ texture: p.texture, origin: [x0 - ox, y0 - oy] }, { texture: acc, origin: [x0, y0] }, [x1 - x0, y1 - y0]);
          // In the node log: the member each level starts at.
          nodeLog.push('p' + (ownerId ?? 'doc') + ':' + p.path.join('.'));
          return { acc, from: p.path };
        };
        /** Whether everything a group shows is being dragged: its picture then moves as one piece. A mask stays where it is. */
        /** Groups with a dragged layer in them. Only these change from one drag frame to the next: the others keep their tiles. */
        let carriedGroups: Set<number> | null = null;
        const touchesCarried = (group: Layer): boolean => {
          if (!this.carried) return false;
          if (!carriedGroups) {
            carriedGroups = new Set();
            const parents = this.getLayerMaps(doc).parents;
            for (const id of this.carried.ids) for (let at: number | null | undefined = id; at != null && !carriedGroups.has(at); at = parents.get(at)) carriedGroups.add(at);
          }
          return carriedGroups.has(group.id);
        };
        const wholeCarried = (group: Layer): boolean => {
          const c = this.carried!; let whole = c.whole.get(group.id);
          if (whole === undefined) {
            whole = !groupMasked(group) && (childIndex.get(group.id) ?? []).every(l => !l.visible || l.opacity <= 0 || (l.kind === 'group' ? wholeCarried(l) : l.kind === 'adjustment' ? !groupMasked(l) : c.ids.has(l.id)));
            c.whole.set(group.id, whole);
          }
          return whole;
        };
        /**
         * The picture of a group dragged entirely, where the drag has it now.
         * With thousands of layers a gesture's frame has no time to compose
         * every group: those it did not reach stood still among the ones that
         * moved, and the picture came apart until the release.
         */
        const carriedImage = (n: CachedNode | undefined, group: Layer): NodeImage | null => {
          const c = this.carried, at = n?.carry; if (!this.draft || !c || !at || at.serial !== c.serial) return null;
          const m = c.matrix, b = at.matrix; if (!wholeCarried(group)) return null;
          if (m[1] || m[2] || b[1] || b[2] || !(m[0] > 0 && m[3] > 0 && b[0] > 0 && b[3] > 0)) { const back = invert(b); return back && { ...n!.image, turn: compose(m, back) }; }
          const kx = m[0] / b[0], ky = m[3] / b[3], i = n!.image;
          return { ...i, x: i.x * kx + m[4] - b[4] * kx, y: i.y * ky + m[5] - b[5] * ky, scale: i.scale * kx, scaleY: (i.scaleY ?? i.scale) * ky };
        };
        /** Everything in a group that has a place of its own. Groups and adjustments have none, but a mask on them does. */
        const placedIn = (group: Layer): Layer[] => {
          const out: Layer[] = groupMasked(group) ? [group] : [];
          const walk = (id: number, depth: number): void => {
            if (depth > 64) return;
            for (const l of childIndex.get(id) ?? []) { if (l.kind !== 'group' && l.kind !== 'adjustment' || groupMasked(l)) out.push(l); if (l.kind === 'group') walk(l.id, depth + 1); }
          };
          walk(group.id, 0); return out;
        };
        const placesOf = (group: Layer): NonNullable<CachedNode['places']> => {
          const list = placedIn(group), ids = new Int32Array(list.length), at = new Float64Array(list.length * 6);
          list.forEach((l, i) => { ids[i] = l.id; at.set(matrixOf(placementOf(l)), i * 6); });
          return { ids, at };
        };
        /** Whether everything in the group is where it was when `n` was drawn. */
        const inPlace = (n: CachedNode, group: Layer): boolean => {
          const was = n.places, list = placedIn(group); if (!was || list.length !== was.ids.length) return false;
          return list.every((l, i) => l.id === was.ids[i] && matrixOf(placementOf(l)).every((v, k) => Math.abs(v - was.at[i * 6 + k]!) < 1e-6));
        };
        /**
         * The picture of a group whose layers all moved or were resized together
         * since it was drawn, where they are now. A frame has time to redraw a
         * few groups: the others stood at their old place after a drag, and
         * arrived a few at a time. Null: they did not move as one.
         */
        const movedImage = (n: CachedNode | undefined, group: Layer): NodeImage | null => {
          const was = n?.places; if (!was || !was.ids.length) return null;
          const list = placedIn(group); if (list.length !== was.ids.length) return null;
          for (let i = 0; i < list.length; i++) if (list[i]!.id !== was.ids[i]) return null;
          // A layer cannot be slanted: a turned one stretched with the others keeps its corners
          // square, so the move is read from one that stands straight.
          const lead = Math.max(0, list.findIndex(l => !placementOf(l).rotation)), wasAt = (i: number) => was.at.subarray(i * 6, i * 6 + 6);
          const f = wasAt(lead), back = invert([f[0]!, f[1]!, f[2]!, f[3]!, f[4]!, f[5]!]); if (!back) return null;
          let m: Affine = compose(matrixOf(placementOf(list[lead]!)), back);
          if (Math.abs(m[0] - 1) + Math.abs(m[1]) + Math.abs(m[2]) + Math.abs(m[3] - 1) < 1e-9 && Math.abs(m[4]) + Math.abs(m[5]) < 1e-6) m = [1, 0, 0, 1, 0, 0];
          const stretched = Math.abs(m[0] * m[0] + m[1] * m[1] - m[2] * m[2] - m[3] * m[3]) > 1e-6 || Math.abs(m[0] * m[2] + m[1] * m[3]) > 1e-6;
          for (let i = 0; i < list.length; i++) {
            const at = placementOf(list[i]!), b = matrixOf(at), a = wasAt(i);
            // A drag rounds each layer to a pixel of its own.
            const off = Math.abs(m[0] * a[4]! + m[2] * a[5]! + m[4] - b[4]) + Math.abs(m[1] * a[4]! + m[3] * a[5]! + m[5] - b[5]);
            const bent = Math.abs(m[0] * a[0]! + m[2] * a[1]! - b[0]) + Math.abs(m[1] * a[0]! + m[3] * a[1]! - b[1]) + Math.abs(m[0] * a[2]! + m[2] * a[3]! - b[2]) + Math.abs(m[1] * a[2]! + m[3] * a[3]! - b[3]);
            if (off > 3 || bent > (stretched && at.rotation ? .5 * (Math.abs(at.scaleX) + Math.abs(at.scaleY)) : .02)) return null;
          }
          const i = n!.image, sy = i.scaleY ?? i.scale;
          if (Math.abs(m[1]) < 1e-9 && Math.abs(m[2]) < 1e-9 && m[0] > 0 && m[3] > 0) return { ...i, x: i.x * m[0] + m[4], y: i.y * m[3] + m[5], scale: i.scale * m[0], scaleY: sy * m[3] };
          return { ...i, turn: m };
        };
        /** A pass-through group that looks the same composed on its own: nothing in it blends with, or adjusts, what is below. */
        const standsAlone = (group: Layer): boolean => (childIndex.get(group.id) ?? []).every(l => !l.visible || l.opacity <= 0
          || l.kind !== 'adjustment' && (l.clip || l.blend === 'source-over') && (l.kind !== 'group' || l.passThrough === false || standsAlone(l)));
        const cachedGroup = async (layer: Layer, back: GPUTexture, override: boolean): Promise<GPUTexture> => {
          const styled = styleIsActive(layer.styles);
          const bounds = graph!.bounds(layer.id);
          const curGridDoc = rect(grid.x, grid.y, grid.w / grid.scale, grid.h / grid.scale);
          const targetVisDoc = nested ? curGridDoc : (styledGroupDepth === 0 ? union(curGridDoc, frameVisDoc)! : curGridDoc);
          const neededVis = bounds ? intersect(targetVisDoc, bounds) : null;
          const spare=heldFor(layer.id,neededVis);if(spare)return showNode(spare,layer,back,override);
          const old=graph!.get(layer.id,step);
          if(old&&graph!.current(layer.id,old)&&(!old.cropped||!neededVis||rectContains(old.area,neededVis))){stats.cacheHits++;return showNode(old.image,layer,back,override);}
          // N5: Pure rigid whole-pixel move of a group (unstyled or styled, without a group mask):
          // the shifted picture IS the exact one — reuse it immediately with zero recomputation.
          if (flag('effectsFollowRelease') && old?.rigid && !groupMasked(layer) && old.rigid.styles === layer.styles && Math.abs(old.image.scale - 1 / step) < 1e-9) {
            const prevMap = old.rigid.members;
            const curList: Layer[] = [];
            const collectRigid = (pid: number, d = 0): void => {
              if (d > 64) return;
              for (const c of childIndex.get(pid) ?? []) { curList.push(c); if (c.kind === 'group') collectRigid(c.id, d + 1); }
            };
            collectRigid(layer.id);
            if (curList.length === prevMap.size && curList.length > 0) {
              let ok = true, dx: number | null = null, dy: number | null = null;
              for (const c of curList) {
                const prev = prevMap.get(c.id);
                if (!prev || prev.visible !== c.visible || prev.opacity !== c.opacity || prev.blend !== c.blend || prev.fp !== graph!.fingerprint(c.id)) { ok = false; break; }
                if (!c.visible || c.opacity <= 0) continue;
                const ddx = c.x - prev.x, ddy = c.y - prev.y;
                if (dx === null) { dx = ddx; dy = ddy; }
                else if (dx !== ddx || dy !== ddy) { ok = false; break; }
              }
              const shiftedArea = dx !== null && dy !== null ? rect(old.area.x + dx, old.area.y + dy, old.area.w, old.area.h) : old.area;
              if (ok && dx !== null && dy !== null && Number.isInteger(dx) && Number.isInteger(dy) && Math.abs(dx * step - Math.round(dx * step)) < 1e-6 && Math.abs(dy * step - Math.round(dy * step)) < 1e-6 && (!old.cropped || !neededVis || rectContains(shiftedArea, neededVis))) {
                old.image.x += dx;
                old.image.y += dy;
                old.area = shiftedArea;
                for (const c of curList) { const p = prevMap.get(c.id)!; p.x = c.x; p.y = c.y; }
                old.members = memberVersions(layer.id); old.places = placesOf(layer);
                graph!.finish(layer.id, old, this.mayMiss ? '' : undefined);
                stats.groupMoves = (stats.groupMoves ?? 0) + 1;
                return showNode(old.image, layer, back, override);
              }
            }
          }
          const deferFx = flag('effectsLater') && !nested && styled;
          const overBudget = deferFx && (stats.recomputedPixels ?? 0) - groupTilePixels() >= EFFECTS_PIXEL_BUDGET;
          // A large drag moves every such group this way, not only the ones it has no time for.
          const many = manyCarried ? carriedImage(old, layer) : null;
          if (many && covers(old!, many, neededVis)) { standIn(); return showNode(many, layer, back, override); }
          const timeSliced = this.frameBudgetMs > 0 && flag('frameBudget') && !nested && (stats.recomputedNodes ?? 0) >= 1 && (stats.nodesRefused ?? 0) === 0 && nodeWorkMs >= nodeBudgetMs;
          await checkStop();
          const late = (deferFx && await postpone()) || timeSliced;
          const along = old && (late || overBudget) ? carriedImage(old, layer) ?? movedImage(old, layer) : null;
          if (along && covers(old!, along, neededVis)) { standIn(); return showNode(along, layer, back, override); }
          // Never where its layers no longer are: a group only part of which moved is drawn again, late or not.
          if ((deferFx || timeSliced) && old && (late || overBudget) && inPlace(old, layer) && covers(old, old.image, neededVis)) { standIn(); return showNode(old.image, layer, back, override); }
          // A draft or over-budget frame at a zoom level not built yet resamples another level's node.
          const near=!old&&(this.draft||late||overBudget)?graph!.nearest(layer.id,step):undefined;if(near&&(!near.cropped||!neededVis||rectContains(near.area,neededVis))){standIn();return showNode(near.image,layer,back,override);}
          if(!bounds)return back;const nodeStart=performance.now();
          let x=Math.floor(bounds.x*step)/step,y=Math.floor(bounds.y*step)/step,W=Math.max(1,Math.ceil((bounds.x+bounds.w-x)*step)),H=Math.max(1,Math.ceil((bounds.y+bounds.h-y)*step)),area=rect(x,y,W/step,H/step);
          // Item 1: Draw only the visible part (+ effect reach halo) of large styled groups.
          let isCropped = false;
          let freezeCrop: { x: number; y: number; w: number; h: number } | undefined;
          let outX = x, outY = y, outArea = area;
          const cropToView = (): void => {
            if (!flag('visibleStyledGroups') || nested || !neededVis) return;
            // An overlay spans the whole content: until its box is known the group is drawn whole, and measured.
            if (styled && overlaid(layer) && this.staleBoxes.has(layer.id)) return;
            const haloDoc = styled ? Math.ceil(styleSpread(layer.styles!)) + Math.ceil(4 / step) + 4 : 0;
            // A group being dragged brings in a quarter of a view of itself before it has to be made again.
            const dragged = this.draft && !!this.carried && wholeCarried(layer);
            const panMarginDoc = styledGroupDepth !== 0 ? 0 : dragged ? Math.max(targetVisDoc.w, targetVisDoc.h) / 4 : panMargin(step);
            const validDoc = intersect(roundOut(neededVis, panMarginDoc), bounds)!;
            const vx = Math.floor(validDoc.x * step) / step;
            const vy = Math.floor(validDoc.y * step) / step;
            const vw = Math.max(1, Math.ceil((validDoc.x + validDoc.w - vx) * step));
            const vh = Math.max(1, Math.ceil((validDoc.y + validDoc.h - vy) * step));
            const compDoc = intersect(roundOut(rect(vx, vy, vw / step, vh / step), haloDoc), bounds)!;
            const cx = Math.floor(compDoc.x * step) / step;
            const cy = Math.floor(compDoc.y * step) / step;
            const cw = Math.max(1, Math.ceil((compDoc.x + compDoc.w - cx) * step));
            const ch = Math.max(1, Math.ceil((compDoc.y + compDoc.h - cy) * step));
            const exceedsDim = W > device.limits.maxTextureDimension2D || H > device.limits.maxTextureDimension2D;
            const savesWork = W * H > 512 * 512 && cw * ch < W * H * 0.75;
            if ((exceedsDim || savesWork) && cw <= device.limits.maxTextureDimension2D && ch <= device.limits.maxTextureDimension2D) {
              const trimX = Math.max(0, Math.round((vx - cx) * step));
              const trimY = Math.max(0, Math.round((vy - cy) * step));
              const trimW = Math.max(1, Math.min(cw - trimX, vw));
              const trimH = Math.max(1, Math.min(ch - trimY, vh));
              isCropped = true;
              x = cx; y = cy; W = cw; H = ch; area = rect(cx, cy, cw / step, ch / step);
              freezeCrop = { x: trimX, y: trimY, w: trimW, h: trimH };
              outX = cx + trimX / step;
              outY = cy + trimY / step;
              outArea = rect(outX, outY, trimW / step, trimH / step);
            }
          };
          if (!neededVis && !nested && flag('visibleStyledGroups')) return back;
          if (styled) cropToView();
          // 1.4: Large unstyled cached groups use the shared 256px GroupTilePool so only
          // visible tiles are rendered and cached (avoids 72 MB per-sector monolithic textures).
          const blendIdx = override || layer.passThrough !== false && !styled ? 0 : BLEND_MODES.indexOf(layer.blend);
          const hwGroupMode: 0 | 1 | 2 | -1 = blendIdx === 0 ? 0 : blendIdx === 2 ? 1 : blendIdx === 1 && gridOpaque ? 2 : -1;
          if (flag('gpuGroupTiles') && useRectCore && !styled && !override && !touchesCarried(layer) && hwGroupMode >= 0 && (W > 512 || H > 512)) {
            const gpool = this.groupTiles ??= new GroupTilePool(device, this.format);
            gpool.retire = this.graph.retire;
            const visDoc = rect(grid.x, grid.y, grid.w / grid.scale, grid.h / grid.scale);
            const vis = gpool.visibleTiles(bounds, visDoc, step);
            if (!vis) return back;
            const version = graph!.fingerprint(layer.id);
            let missing = gpool.missingTiles(layer.id, step, version, vis.tiles);
            if (missing.length > 0 && vis.tiles.length <= gpool.capacity) {
              if (groupTileDepth === 0 && gpool.availableSlots() < missing.length) {
                flush();
                gpool.unpinAll();
                missing = gpool.missingTiles(layer.id, step, version, vis.tiles);
              }
            }
            let allStored = true;
            const nearBefore = standIns;
            if (missing.length > 0 && vis.tiles.length <= gpool.capacity && gpool.availableSlots() >= missing.length) {
              gpool.reserve(encoder, missing.length);
              const savedGrid2 = grid, savedOpaque2 = gridOpaque;
              const builtTiles: { tx: number; ty: number }[] = [];
              let completedBuild = false;
              groupTileDepth++;
              try {
                for (const t of missing) {
                  await checkStop();
                  const txDoc = (t.tx * GROUP_TILE) / step, tyDoc = (t.ty * GROUP_TILE) / step;
                  const tileDoc = rect(txDoc, tyDoc, GROUP_TILE / step, GROUP_TILE / step);
                  grid = { x: txDoc, y: tyDoc, scale: step, w: GROUP_TILE, h: GROUP_TILE, dirty: null };
                  gridOpaque = false;
                  // N0.4: Include styled children whose effects reach across the 256px tile seam.
                  const tileCull = roundOut(tileDoc, padDoc + 2 / step);
                  const inside = await children(layer.id, clear([0, 0, 0, 0], GROUP_TILE, GROUP_TILE), tileCull);
                  await ensureHere(layer, tileCull);
                  const raw = draw(clear([0, 0, 0, 0], GROUP_TILE, GROUP_TILE), layer, inside, undefined, 1, 0, false);
                  materialize(raw);
                  const ok = gpool.storeTile(encoder, layer.id, step, version, t.tx, t.ty, raw, 0, 0);
                  releaseTexture(raw);
                  if (!ok) { allStored = false; break; }
                  builtTiles.push(t);
                  stats.groupTilesBuilt = (stats.groupTilesBuilt ?? 0) + 1;
                }
                completedBuild = true;
              } finally {
                groupTileDepth--;
                grid = savedGrid2;
                gridOpaque = savedOpaque2;
                if (!completedBuild && builtTiles.length) gpool.markDirty(layer.id, step, builtTiles);
              }
              if (allStored) {
                stats.recomputedNodes++;
                stats.recomputedPixels += missing.length * GROUP_TILE * GROUP_TILE;
              }
            } else if (missing.length === 0) {
              stats.cacheHits++;
            } else {
              allStored = false;
            }
            if (allStored && vis.tiles.length <= gpool.capacity) {
              const target = mutableTarget(back);
              if (gpool.presentGroup(encoder, arena, target, layer.id, step, bounds, vis.tx0, vis.ty0, vis.tx1, vis.ty1, layer.opacity, hwGroupMode as 0 | 1 | 2, flag('pixelZoom'), grid, scissor)) {
                if (missing.length > 0 && (standIns > nearBefore || this.mayMiss)) {
                  gpool.markDirty(layer.id, step, missing);
                }
                stats.draws++;
                return target;
              }
            }
          }
          if (!styled) cropToView();
          if(W>device.limits.maxTextureDimension2D||H>device.limits.maxTextureDimension2D){
            // Too large for one node. Not a GPU error: draw the group into the
            // cell without a node, as the path below does.
            stats.nodesRefused=(stats.nodesRefused??0)+1;this.failures.budget++;this.lastFailure='budget';
            const inside=await children(layer.id,clear());await ensureHere(layer);
            return draw(back,layer,inside,undefined,override?1:layer.opacity,override||layer.passThrough!==false&&!styleIsActive(layer.styles)?0:BLEND_MODES.indexOf(layer.blend));
          }
          const standInsBefore=standIns;
          const partial=old&&!styled&&sameRect(old.area,area)&&old.dirty?intersect(old.dirty,area):null;
          const savedGrid=grid, savedOpaque=gridOpaque;let damage:Rect|null=null;if(partial){const dx=Math.max(0,Math.floor((partial.x-x)*step)),dy=Math.max(0,Math.floor((partial.y-y)*step));damage=rect(dx,dy,Math.min(W-dx,Math.ceil((partial.x+partial.w-x)*step)-dx),Math.min(H-dy,Math.ceil((partial.y+partial.h-y)*step)-dy));}
          /** A document rectangle in this node's pixels. */
          const node=(r:Rect):Rect=>{const x0=Math.max(0,Math.floor((r.x-x)*step)),y0=Math.max(0,Math.floor((r.y-y)*step)),x1=Math.min(W,Math.ceil((r.x+r.w-x)*step)),y1=Math.min(H,Math.ceil((r.y+r.h-y)*step));return rect(x0,y0,Math.max(0,x1-x0),Math.max(0,y1-y0));};
          // A node whose area grew or shifted — a child dragged past its group's
          // edge — used to be rebuilt whole: every child of the group encoded to
          // produce a rectangle (743 passes, 579 ms). What still overlaps the
          // old node is still valid, so it is copied and only the bands that are
          // new, plus the damage, are drawn.
          const reuse=old&&!styled&&!partial&&!sameRect(old.area,area)&&Math.abs(old.image.scale-1/step)<1e-9?old!:null;
          const overlap=reuse?intersect(reuse.area,area):null;
          const redraw:Rect[]=[];
          if(damage)redraw.push(damage);
          if(reuse){
            if(!overlap)redraw.push(rect(0,0,W,H));
            else{
              if(area.y<overlap.y)redraw.push(node(rect(area.x,area.y,area.w,overlap.y-area.y)));
              if(overlap.y+overlap.h<area.y+area.h)redraw.push(node(rect(area.x,overlap.y+overlap.h,area.w,area.y+area.h-overlap.y-overlap.h)));
              if(area.x<overlap.x)redraw.push(node(rect(area.x,overlap.y,overlap.x-area.x,overlap.h)));
              if(overlap.x+overlap.w<area.x+area.w)redraw.push(node(rect(overlap.x+overlap.w,overlap.y,area.x+area.w-overlap.x-overlap.w,overlap.h)));
              // "plus the damage": the children's own change inside the part
              // that is kept. Only the partial path above took it, so a child
              // moved far enough to change the group's box kept its old
              // pixels there (a stale strip where it left or did not arrive)
              // until the node was rebuilt for another reason.
              const kept=reuse.dirty&&intersect(reuse.dirty,overlap);if(kept)redraw.push(node(kept));
            }
          }
          const redrawBands=redraw.filter(r=>r.w>0&&r.h>0);
          const redrawArea=redrawBands.reduce<Rect|null>((a,r)=>union(a,r),null);
          grid={x,y,scale:step,w:W,h:H,dirty:redrawArea};gridOpaque=false;
          // Only the area being redrawn is composed, so only the items reaching
          // it are drawn.
          const cull=redrawArea?rect(x+redrawArea.x/step-1,y+redrawArea.y/step-1,redrawArea.w/step+2,redrawArea.h/step+2):(isCropped?rect(x-2/step,y-2/step,W/step+4/step,H/step+4/step):null);
          let inside: GPUTexture;
          if (styled) styledGroupDepth++;
          try {
            const start = isCropped ? { acc: clear(), from: 0 as number | number[] } : await prefixStart(layer, old?.members, x, y, W, H, redrawArea, step, 's' + step, () => clear());
            inside = await children(layer.id, start.acc, cull, start.from);
          } finally {
            if (styled) styledGroupDepth--;
          }
          const maskLevel=layerLevel(layer,step);await ensure(layer,cull??rect(x,y,W/step,H/step),false,maskLevel);const raw=draw(clear(),layer,inside,undefined,1,0,false,false,undefined,undefined,undefined,undefined,undefined,maskLevel);pinnedTextures.add(raw);
          // Overlays span the group's content box: `raw` is that content (alone,
          // unstyled, opaque, masked), so scan it here rather than compose the
          // group again. Exact at step 1, to a pixel of this step below it.
          if(styled&&overlaid(layer)&&!isCropped){
            if(this.draft&&step<1){
              // Drawn over the old box: listed again by the settled frame.
              if(this.staleBoxes.delete(layer.id)){this.drafted=true;this.lastExactBoxesDraft=true;}
            }else if(step===1||this.staleBoxes.has(layer.id)&&standIns===standInsBefore){
              // Not from a content with stand-ins in it: that node is made again, and scanned then.
              // Cut to the document, as the CPU measures it: members reaching past
              // the canvas moved the pattern of the whole group.
              const whole=this.graphDoc??doc,left=Math.max(0,Math.floor(-x*step)),top=Math.max(0,Math.floor(-y*step));
              const scan=alphaBounds(device,encoder,raw,{x0:left,y0:top,x1:Math.min(raw.width,Math.ceil((whole.width-x)*step)),y1:Math.min(raw.height,Math.ceil((whole.height-y)*step))});flush();
              const b=await scan.read(),box=b&&{x0:Math.max(0,x+b.x0/step),y0:Math.max(0,y+b.y0/step),x1:Math.min(whole.width,x+b.x1/step),y1:Math.min(whole.height,y+b.y1/step)};
              this.graphBoxes.set(layer.id,box);this.staleBoxes.delete(layer.id);
              this.exactBoxes.set(layer.id,{box,members:this.memberState(whole,layer,childMap(whole,this.graph.stable)),version:graph!.info(layer.id)?.version,step});
            }
          }
          // Left out for a moment on a small group. On a large one its satin, overlay or inner shade is the colour of a good part of the view.
          const tinted = styled && W * H > 40_000 && liveEffects(layer.styles!).some(e => e.kind !== 'dropShadow' && e.kind !== 'outerGlow' && e.kind !== 'stroke');
          const skipGroupFx = styled && this.draft && !nested && (!old && !tinted && (late || overBudget) || this.mayMiss);
          if (skipGroupFx) {
            standIn();
            grid = savedGrid; gridOpaque = savedOpaque;
            const opacity = override ? 1 : layer.opacity;
            const mode = override || layer.passThrough !== false ? 0 : BLEND_MODES.indexOf(layer.blend);
            const result = place(back, raw, [x, y], 1 / step, opacity, mode, 1 / step);
            pinnedTextures.delete(raw); releaseTexture(raw);
            settle();
            return result;
          }
          const fx=styled?stylePlanes(device,encoder,arena,raw,liveEffects(layer.styles!),step,light,e=>draw(clear(),layer,raw,undefined,1,0,true,true,[e],0)):null;if(fx)effectsResources.push(fx);
          const own=fx?[...fx.below,...fx.inner,...fx.above].map(p=>p.texture).filter(t=>!fx.foreign.has(t)):[];for(const t of own)pinnedTextures.add(t);
          let body=draw(clear(),null,raw,undefined,styled?layer.styles!.fillOpacity:1,0);for(const p of fx?.inner??[])body=draw(body,null,p.texture,undefined,p.alpha,p.blend);
          const copy=(p:{texture:GPUTexture;alpha:number;blend:number})=>({...p,texture:freeze(p.texture,'rgba16float',freezeCrop)});let image:NodeImage;
          const fp = (standIns !== standInsBefore || this.mayMiss) ? '' : undefined;
          if(damage&&old){encoder.copyTextureToTexture({texture:body,origin:[damage.x,damage.y]},{texture:old.image.body,origin:[damage.x,damage.y]},[damage.w,damage.h]);graph!.finish(layer.id,old,fp);image=old.image;}
          else if(reuse){
            // Keep the old pixels where the node still covers the same document
            // space, then lay the freshly drawn bands over it.
            const out=createTexture(device,{size:[W,H],format:this.format,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_SRC|GPUTextureUsage.COPY_DST});
            if(overlap){const ox=Math.round((overlap.x-reuse.area.x)*step),oy=Math.round((overlap.y-reuse.area.y)*step),nx=Math.round((overlap.x-x)*step),ny=Math.round((overlap.y-y)*step),cw=Math.min(W-nx,Math.round(overlap.w*step)),ch=Math.min(H-ny,Math.round(overlap.h*step));if(ox>=0&&oy>=0&&nx>=0&&ny>=0&&cw>0&&ch>0)encoder.copyTextureToTexture({texture:reuse.image.body,origin:[ox,oy]},{texture:out,origin:[nx,ny]},[cw,ch]);}
            for(const r of redrawBands)encoder.copyTextureToTexture({texture:body,origin:[r.x,r.y]},{texture:out,origin:[r.x,r.y]},[r.w,r.h]);
            stats.nodeCheckpoints=(stats.nodeCheckpoints??0)+1;
            // The old node is still a source in this command buffer: its
            // textures are freed with the frame, not under the submit.
            const prior=graph!.detach(layer.id,step);
            image={body:out,below:[],above:[],x,y,scale:1/step};const kept=graph!.put(layer.id,step,image,area,fp);if(kept&&isCropped)kept.cropped=true;if(!kept){frameHeld.set(layer.id,{image,area,cropped:isCropped});stats.nodesRefused=(stats.nodesRefused??0)+1;this.failures.budget++;this.lastFailure='budget';textures.push(out);}
            if(prior)for(const t of new Set([prior.image.body,...prior.image.below.map(p=>p.texture),...prior.image.above.map(p=>p.texture)]))textures.push(t);
          }
          else{image={body:freeze(body,this.format,freezeCrop),below:(fx?.below??[]).map(copy),above:(fx?.above??[]).map(copy),x:outX,y:outY,scale:1/step};const kept=graph!.put(layer.id,step,image,outArea,fp);if(kept&&isCropped){kept.cropped=true;stats.croppedStyledGroups=(stats.croppedStyledGroups??0)+1;}if(!kept){frameHeld.set(layer.id,{image,area:outArea,cropped:isCropped});stats.nodesRefused=(stats.nodesRefused??0)+1;this.failures.budget++;this.lastFailure='budget';textures.push(image.body);for(const p of [...image.below,...image.above])textures.push(p.texture);}}
          {const built=graph!.get(layer.id,step);if(built){built.members=memberVersions(layer.id);/* Composed with an old picture: shown now, made again next time. */if(standIns!==standInsBefore)built.dirty=area;built.carry=this.carried&&standIns===standInsBefore?{serial:this.carried.serial,matrix:[...this.carried.matrix]}:undefined;
            built.places=placesOf(layer);
            if (flag('effectsFollowRelease') && standIns === standInsBefore && !this.mayMiss && !groupMasked(layer)) {
              const rigidMap = new Map<number, { fp: string; x: number; y: number; opacity: number; blend: string; visible: boolean }>();
              const snapRigid = (pid: number, d = 0): void => {
                if (d > 64) return;
                for (const c of childIndex.get(pid) ?? []) {
                  rigidMap.set(c.id, { fp: graph!.fingerprint(c.id), x: c.x, y: c.y, opacity: c.opacity, blend: c.blend, visible: c.visible });
                  if (c.kind === 'group') snapRigid(c.id, d + 1);
                }
              };
              snapRigid(layer.id);
              built.rigid = { styles: layer.styles, members: rigidMap };
            }
          }}
          const nodeElapsed = performance.now() - nodeStart; nodeWorkMs += nodeElapsed;
          stats.recomputedNodes++;stats.recomputedPixels+=reuse?redrawBands.reduce((n,r)=>n+r.w*r.h,0):damage?damage.w*damage.h:W*H;nodeLog.push(`g${layer.id}:${reuse?`${overlap?`+${Math.round(overlap.w)}x${Math.round(overlap.h)}`:''}/${redrawBands.length}b`:damage?`${damage.w}x${damage.h}/`:''}${W}x${H}${styled?'s':''}:${Math.round(nodeElapsed)}`);
          for(const t of own)pinnedTextures.delete(t);pinnedTextures.delete(raw);releaseTexture(raw);releaseTexture(body);grid=savedGrid;gridOpaque=savedOpaque;const result=showNode(image,layer,back,override);settle();return result;
        };
        const node = async (layer: Layer, backdrop: GPUTexture, override = false, cull: Rect | null = null): Promise<GPUTexture> => {
          if(layer.kind==='adjustment'){await ensureHere(layer,cull);return draw(backdrop,layer);}
          // A pass-through group below full opacity, as Photoshop and the CPU
          // (drawGroupItem's crossfade) draw it: the children compose over the
          // backdrop, which is kept, and the two are mixed by the opacity.
          if(!override&&layer.kind==='group'&&layer.passThrough!==false&&!styleIsActive(layer.styles)&&(layer.opacity<1&&!groupMasked(layer)||flag('mixedRoute')&&groupMasked(layer))){
            const held=pinnedTextures.has(backdrop);pinnedTextures.add(backdrop);
            let composed:GPUTexture;try{composed=await children(layer.id,backdrop,cull);}finally{if(!held)pinnedTextures.delete(backdrop);}
            if(composed===backdrop)return backdrop;
            if(groupMasked(layer))await ensureHere(layer,cull);
            return draw(backdrop,groupMasked(layer)?layer:null,composed,undefined,layer.opacity,101);
          }
          if(graph&&layer.kind==='group'&&(override||layer.passThrough===false||manyCarried&&wholeCarried(layer)&&standsAlone(layer)||layer.opacity<1||groupMasked(layer)||styleIsActive(layer.styles)))return cachedGroup(layer,backdrop,override);
          if(graph&&layer.kind!=='group'&&styleIsActive(layer.styles))return styledLeaf(layer,backdrop,override);
          if(layer.kind!=='group'&&styleIsActive(layer.styles)&&(layer.rotation||liveEffects(layer.styles).some(e=>e.kind!=='colorOverlay'&&e.kind!=='gradientOverlay'&&e.kind!=='patternOverlay')))return styledLeaf(layer,backdrop,override);
          // Effects other than overlays: the planes renderStyle builds, from
          // the shape with its mask (and a group's contents), composed as
          // drawStyleResult composes them.
          if(styleIsActive(layer.styles)&&liveEffects(layer.styles).some(e=>e.kind!=='colorOverlay'&&e.kind!=='gradientOverlay'&&e.kind!=='patternOverlay')){
            const styles=layer.styles;
            let inside: GPUTexture | undefined;
            if (layer.kind === 'group') {
              const prevOp = gridOpaque; gridOpaque = false;
              try { inside = await children(layer.id, clear()); } finally { gridOpaque = prevOp; }
            }
            await ensureHere(layer);const raw=draw(clear(),layer,inside,undefined,1,0,false);pinnedTextures.add(raw);
            const fx=stylePlanes(device,encoder,arena,raw,liveEffects(styles),view.scale,light,e=>draw(clear(),layer,raw,undefined,1,0,true,true,[e],0));effectsResources.push(fx);
            const own=[...fx.below,...fx.inner,...fx.above].map(p=>p.texture).filter(t=>!fx.foreign.has(t));for(const t of own)pinnedTextures.add(t);
            const opacity=override?1:layer.opacity,blend=override?0:BLEND_MODES.indexOf(layer.blend);
            let acc=backdrop;for(const plane of fx.below)acc=draw(acc,null,plane.texture,undefined,plane.alpha*opacity,plane.blend);
            let body=draw(clear(),null,raw,undefined,styles.fillOpacity,0);for(const plane of fx.inner)body=draw(body,null,plane.texture,undefined,plane.alpha,plane.blend);
            acc=draw(acc,null,body,undefined,opacity,blend);for(const plane of fx.above)acc=draw(acc,null,plane.texture,undefined,plane.alpha*opacity,plane.blend);
            for(const t of own)pinnedTextures.delete(t);pinnedTextures.delete(raw);releaseTexture(raw);settle();return acc;
          }
          if (layer.kind !== 'group') { return drawLayerDirect(backdrop, layer, override, cull); }
          if (!override && layer.passThrough !== false && layer.opacity >= 1 && !groupMasked(layer) && !styleIsActive(layer.styles)) return children(layer.id, backdrop, cull);
          const prevOp = gridOpaque; gridOpaque = false;
          let inside: GPUTexture;
          try { inside = await children(layer.id, clear()); } finally { gridOpaque = prevOp; }
          await ensureHere(layer); return draw(backdrop, layer, inside, undefined, override ? 1 : layer.opacity, override || layer.passThrough !== false && !styleIsActive(layer.styles) ? 0 : BLEND_MODES.indexOf(layer.blend));
        };
        // `cull`: only items reaching it are drawn. Passed down only where a
        // pixel depends on nothing but the items at that pixel: the root and
        // the pass-through groups in it. Effects and cached nodes use their own grids.
        // `from`: the member to start at; as a list, the member at each level
        // of plain pass-through groups (see prefixStart).
        const children = async (parent: number | null, initial: GPUTexture, cull: Rect | null = null, from: number | number[] = 0, to = Infinity): Promise<GPUTexture> => {
          let acc = initial; const items = childIndex.get(parent)??[], end = Math.min(to, items.length), first = typeof from === 'number' ? from : from[0] ?? 0, deeper = typeof from === 'number' || from.length < 2 ? null : from.slice(1);
          // Part 7.12: bitset-accelerated culling via CellLayerIndex for large root stacks.
          let touchingIds: Set<number> | null = null;
          if (parent === null && cull && flag('viewTiles') && this.layerIndex.layerCount === doc.layers.length && doc.layers.length > 32) {
            touchingIds = new Set<number>();
            const { indices } = this.layerIndex.queryRect(cull);
            for (const idx of indices) {
              const l = doc.layers[idx];
              if (!l) continue;
              touchingIds.add(l.id);
              for (let p = l.parent, d = 0; p != null && d < 64; p = parents.get(p) ?? null, d++) touchingIds.add(p);
            }
          }
          const activeMatrixDrag = nested ? undefined : (this.matrixDrag ?? undefined);
          const layerDocBounds = (l: Layer): Rect | null => {
            const b = graph!.bounds(l.id);
            return b && activeMatrixDrag?.ids.has(l.id) ? transformRectByAffine(b, activeMatrixDrag.matrix) : b;
          };
          const useFlatReaches = flag('flatSceneTable') && !!graph && this.sceneTable.count === doc.layers.length;
          const cullX0 = cull ? cull.x : 0, cullY0 = cull ? cull.y : 0, cullX1 = cull ? cull.x + cull.w : 0, cullY1 = cull ? cull.y + cull.h : 0;
          const reaches = (l: Layer) => {
            if (!cull) return true;
            if (touchingIds && !activeMatrixDrag?.ids.has(l.id)) return touchingIds.has(l.id);
            if (useFlatReaches && !activeMatrixDrag?.ids.has(l.id)) return this.sceneTable.reachesById(l.id, cullX0, cullY0, cullX1, cullY1);
            const b = layerDocBounds(l);
            return !b || !!intersect(b, cull);
          };

          // Stage B (1.5, 1.1, 1.2, 1.3): Flat DisplayList + instanced HW-blended rectangles + rect-copy.
          // Used whenever composing a full child list (no prefix offset / slice).
          if (useRectCore && first === 0 && !deeper && end === items.length) {
            const steps = this.displayLists.get(doc, graph!.sceneRevision, parent, {
              childIndex,
              liveStrokeLayerId: this.liveStroke?.layerId ?? null,
              liveRecipeLayerId: this.liveRecipePreview?.layerId ?? null,
              mixedRoute: flag('mixedRoute'),
              manyCarried,
              wholeCarried,
              standsAlone,
              hasGraph: !!graph,
            });
            const opaqueCheck = flag('opaqueOcclusion') && cull && !activeMatrixDrag ? (l: Layer) => isOpaqueCover(l, cull) : undefined;
            const batches = planDisplayBatches(steps, gridOpaque, reaches, !!activeMatrixDrag, canChainAdj, opaqueCheck, flag('gpuTileCompose') && !activeMatrixDrag);
            const batchArea = narrow ? (cull ?? rect(grid.x, grid.y, grid.w / grid.scale, grid.h / grid.scale)) : null;

            for (let bi = 0; bi < batches.length; bi++) {
              if ((bi & 15) === 0) await checkStop();
              const b = batches[bi]!;
              if (b.kind === 'hwRects') {
                // Chunk by mip level & atlas capacity; draw each chunk in ONE instanced HW-blended render pass.
                let k = 0;
                while (k < b.layers.length) {
                  const firstLayer = b.layers[k]!;
                  const lvl = layerLevel(firstLayer, grid.scale);
                  const cap = lvl === 0 ? pages.capacity : pages.capacity * (lvl === 1 ? 16 : 256);
                  const firstIn = inputsOf(firstLayer, batchArea, false);
                  if (narrow && firstIn.tiles.length > cap) {
                    acc = await drawLayerDirect(acc, firstLayer, false, cull);
                    k++;
                    continue;
                  }
                  const chunkLayers: Layer[] = [firstLayer];
                  const chunkModes: ('normal' | 'screen' | 'multiply')[] = [b.modes[k]!];
                  const chunkInputs = [firstIn];
                  const tiles = new Map<number, Tile>(firstIn.tiles.map(t => [t.id, t]));
                  k++;
                  while (k < b.layers.length) {
                    const nextL = b.layers[k]!;
                    if (layerLevel(nextL, grid.scale) !== lvl) break;
                    const ni = inputsOf(nextL, batchArea, false);
                    let added = 0;
                    for (const t of ni.tiles) if (!tiles.has(t.id)) added++;
                    if (tiles.size + added > cap) break;
                    for (const t of ni.tiles) tiles.set(t.id, t);
                    chunkLayers.push(nextL);
                    chunkModes.push(b.modes[k]!);
                    chunkInputs.push(ni);
                    k++;
                  }
                  // If a single layer has a live recipe/missing tile fallback, drawLayerDirect handles it.
                  if (chunkLayers.some(l => inputsOf(l, batchArea, false).tiles.some(t => t.missing) && recipeReady(l))) {
                    for (const l of chunkLayers) acc = await drawLayerDirect(acc, l, false, cull);
                    continue;
                  }
                  await ensureTiles([...tiles.values()], lvl);
                  acc = mutableTarget(acc);
                  stats.tableBytes += drawHwRectBatch(
                    device, encoder, arena, pages, atlas, acc,
                    chunkLayers, chunkModes,
                    chunkLayers.map(l => surfaceOf(l)!),
                    chunkLayers.map(l => l.maskEnabled ? surfaceOf(l, true) : undefined),
                    grid, scissor,
                    narrow ? chunkInputs.map(ci => ci.body) : undefined,
                    narrow ? chunkInputs.map((ci, idx) => chunkLayers[idx]!.maskEnabled ? ci.mask : undefined) : undefined,
                    activeMatrixDrag,
                  );
                  stats.draws++;
                  stats.batchLayers = (stats.batchLayers ?? 0) + chunkLayers.length;
                }
                continue;
              }
              if (b.kind === 'copyRects') {
                // Consecutive difficult-blend layers: if 2+ and they overlap or are small,
                // check if we can batch with drawPlainBatch (1 pass for up to 64 mixed-blend siblings)
                // or use tight rect-copy (1.3) for sparse/non-overlapping difficult-blend layers.
                let k = 0;
                while (k < b.layers.length) {
                  const firstLayer = b.layers[k]!;
                  const lvl = layerLevel(firstLayer, grid.scale);
                  const cap = lvl === 0 ? pages.capacity : pages.capacity * (lvl === 1 ? 16 : 256);
                  const firstIn = inputsOf(firstLayer, batchArea, false);
                  if (narrow && firstIn.tiles.length > cap) {
                    acc = await drawLayerDirect(acc, firstLayer, false, cull);
                    k++;
                    continue;
                  }
                  const chunkLayers: Layer[] = [firstLayer];
                  const chunkInputs = [firstIn];
                  const tiles = new Map<number, Tile>(firstIn.tiles.map(t => [t.id, t]));
                  k++;
                  while (k < b.layers.length && chunkLayers.length < 64) {
                    const nextL = b.layers[k]!;
                    if (layerLevel(nextL, grid.scale) !== lvl) break;
                    const ni = inputsOf(nextL, batchArea, false);
                    let added = 0;
                    for (const t of ni.tiles) if (!tiles.has(t.id)) added++;
                    if (tiles.size + added > cap) break;
                    for (const t of ni.tiles) tiles.set(t.id, t);
                    chunkLayers.push(nextL);
                    chunkInputs.push(ni);
                    k++;
                  }
                  if (chunkLayers.some(l => inputsOf(l, batchArea, false).tiles.some(t => t.missing) && recipeReady(l))) {
                    for (const l of chunkLayers) acc = await drawLayerDirect(acc, l, false, cull);
                    continue;
                  }
                  await ensureTiles([...tiles.values()], lvl);
                  acc = mutableTarget(acc);
                  const res = drawCopyRectBatch(
                    device, encoder, arena, pages, atlas, acc,
                    chunkLayers,
                    chunkLayers.map(l => surfaceOf(l)!),
                    chunkLayers.map(l => l.maskEnabled ? surfaceOf(l, true) : undefined),
                    grid, scissor,
                    narrow ? chunkInputs.map(ci => ci.body) : undefined,
                    narrow ? chunkInputs.map((ci, idx) => chunkLayers[idx]!.maskEnabled ? ci.mask : undefined) : undefined,
                    activeMatrixDrag,
                  );
                  effectsResources.push(res);
                  stats.tableBytes += res.bytes;
                  stats.draws++;
                  stats.batchLayers = (stats.batchLayers ?? 0) + chunkLayers.length;
                }
                continue;
              }
              if (b.kind === 'chainedAdjustments') {
                const merged = drawChainedAdjustments(acc, b.layers);
                if (merged) { acc = merged; continue; }
                for (const l of b.layers) acc = await node(l, acc, false, cull);
                continue;
              }
              if (b.kind === 'tileCompose') {
                let k = 0;
                while (k < b.layers.length) {
                  const firstLayer = b.layers[k]!;
                  const lvl = layerLevel(firstLayer, grid.scale);
                  const cap = lvl === 0 ? pages.capacity : pages.capacity * (lvl === 1 ? 16 : 256);
                  const firstIn = inputsOf(firstLayer, batchArea, false);
                  if (narrow && firstIn.tiles.length > cap) {
                    acc = await drawLayerDirect(acc, firstLayer, false, cull);
                    k++;
                    continue;
                  }
                  const chunkLayers: Layer[] = [firstLayer];
                  const chunkInputs = [firstIn];
                  const tiles = new Map<number, Tile>(firstIn.tiles.map(t => [t.id, t]));
                  k++;
                  while (k < b.layers.length) {
                    const nextL = b.layers[k]!;
                    if (layerLevel(nextL, grid.scale) !== lvl) break;
                    const ni = inputsOf(nextL, batchArea, false);
                    let added = 0;
                    for (const t of ni.tiles) if (!tiles.has(t.id)) added++;
                    if (tiles.size + added > cap) break;
                    for (const t of ni.tiles) tiles.set(t.id, t);
                    chunkLayers.push(nextL);
                    chunkInputs.push(ni);
                    k++;
                  }
                  if (chunkLayers.some(l => inputsOf(l, batchArea, false).tiles.some(t => t.missing) && recipeReady(l))) {
                    for (const l of chunkLayers) acc = await drawLayerDirect(acc, l, false, cull);
                    continue;
                  }
                  materialize(acc);
                  await ensureTiles([...tiles.values()], lvl);
                  const result = texture();
                  stats.tableBytes += drawTileComposeBatch(
                    device, encoder, arena, pages, atlas, acc, result,
                    chunkLayers,
                    chunkLayers.map(l => surfaceOf(l)!),
                    chunkLayers.map(l => l.maskEnabled ? surfaceOf(l, true) : undefined),
                    grid, scissor,
                    narrow ? chunkInputs.map(ci => ci.body) : undefined,
                    narrow ? chunkInputs.map((ci, idx) => chunkLayers[idx]!.maskEnabled ? ci.mask : undefined) : undefined,
                  );
                  stats.draws++;
                  stats.batchLayers = (stats.batchLayers ?? 0) + chunkLayers.length;
                  stats.tileComposePasses = (stats.tileComposePasses ?? 0) + 1;
                  stats.tileComposeLayers = (stats.tileComposeLayers ?? 0) + chunkLayers.length;
                  releaseTexture(acc);
                  acc = result;
                }
                continue;
              }
              if (b.kind === 'mixedPlain') {
                let k = 0;
                while (k < b.layers.length) {
                  const firstLayer = b.layers[k]!;
                  const lvl = layerLevel(firstLayer, grid.scale);
                  const cap = lvl === 0 ? pages.capacity : pages.capacity * (lvl === 1 ? 16 : 256);
                  const firstIn = inputsOf(firstLayer, batchArea, false);
                  if (narrow && firstIn.tiles.length > cap) {
                    acc = await drawLayerDirect(acc, firstLayer, false, cull);
                    k++;
                    continue;
                  }
                  const chunkLayers: Layer[] = [firstLayer];
                  const chunkInputs = [firstIn];
                  const tiles = new Map<number, Tile>(firstIn.tiles.map(t => [t.id, t]));
                  k++;
                  while (k < b.layers.length && chunkLayers.length < 64) {
                    const nextL = b.layers[k]!;
                    if (layerLevel(nextL, grid.scale) !== lvl) break;
                    const ni = inputsOf(nextL, batchArea, false);
                    let added = 0;
                    for (const t of ni.tiles) if (!tiles.has(t.id)) added++;
                    if (tiles.size + added > cap) break;
                    for (const t of ni.tiles) tiles.set(t.id, t);
                    chunkLayers.push(nextL);
                    chunkInputs.push(ni);
                    k++;
                  }
                  if (chunkLayers.some(l => inputsOf(l, batchArea, false).tiles.some(t => t.missing) && recipeReady(l))) {
                    for (const l of chunkLayers) acc = await drawLayerDirect(acc, l, false, cull);
                    continue;
                  }
                  materialize(acc);
                  await ensureTiles([...tiles.values()], lvl);
                  const result = texture();
                  stats.tableBytes += drawPlainBatch(
                    device, encoder, arena, pages, atlas, acc, result,
                    chunkLayers,
                    chunkLayers.map(l => surfaceOf(l)!),
                    chunkLayers.map(l => l.maskEnabled ? surfaceOf(l, true) : undefined),
                    grid, scissor,
                    narrow ? chunkInputs.map(ci => ci.body) : undefined,
                    narrow ? chunkInputs.map((ci, idx) => chunkLayers[idx]!.maskEnabled ? ci.mask : undefined) : undefined,
                  );
                  stats.draws++;
                  stats.batchLayers = (stats.batchLayers ?? 0) + chunkLayers.length;
                  releaseTexture(acc);
                  acc = result;
                }
                continue;
              }
              const stepItem = b.step;
              if (stepItem.kind === 'clipped') {
                const { base, clipped } = stepItem;
                if (base.kind === 'adjustment') {
                  const shown = clipped.filter(c => c.visible && c.opacity > 0);
                  if (!shown.length) { acc = await node(base, acc, false, cull); continue; }
                  const held = pinnedTextures.has(acc); pinnedTextures.add(acc);
                  let unit: GPUTexture;
                  try { unit = draw(acc, base, undefined, undefined, 1, 0, false, true); for (const child of shown) unit = await node(child, unit, false, cull); }
                  finally { if (!held) pinnedTextures.delete(acc); }
                  await ensureHere(base, cull); acc = draw(acc, base, unit); continue;
                }
                const prevOpaque = gridOpaque; gridOpaque = false;
                let group = await node(base, clear(), true); const shape = group; const heldShape = pinnedTextures.has(shape); pinnedTextures.add(shape);
                for (const child of clipped) if (child.visible && child.opacity > 0) { if (child.kind === 'adjustment') { group = await node(child, group); continue; } const pixels = await node(child, clear(), true); group = draw(group, null, pixels, shape, child.opacity, BLEND_MODES.indexOf(child.blend)); }
                gridOpaque = prevOpaque;
                if (!heldShape) pinnedTextures.delete(shape); if (shape !== group) releaseTexture(shape);
                acc = draw(acc, null, group, undefined, base.opacity, BLEND_MODES.indexOf(base.blend));
                continue;
              }
              // Batch consecutive over-budget uncached styled leaves into tileCompose/plainBatch
              // instead of falling back to 1-by-1 drawLayerDirect render passes (collapses 19,000+
              // stand-in render passes on 10k-layer zooms down to ~30 batched passes).
              const fxBudgetSpent = this.draft && !nested && flag('effectsLater') && (
                (stats.recomputedPixels ?? 0) - groupTilePixels() >= EFFECTS_PIXEL_BUDGET
                || ((stats.recomputedNodes ?? 0) >= 64 && nodeWorkMs >= 24)
                || (this.frameBudgetMs > 0 && flag('frameBudget') && (stats.recomputedNodes ?? 0) >= 1 && (stats.nodesRefused ?? 0) === 0 && nodeWorkMs >= nodeBudgetMs)
              );
              const canStandInBatch = (l: Layer): boolean => {
                if (l.kind === 'group' || l.kind === 'adjustment' || !styleIsActive(l.styles) || !surfaceOf(l)) return false;
                if (this.liveStroke?.layerId === l.id || this.liveRecipePreview?.layerId === l.id) return false;
                if (activeMatrixDrag && byMatrix(l)) return false;
                const c = graph?.get(l.id, step);
                if (c && graph!.current(l.id, c)) return false;
                if (graph?.nearest(l.id, step)) return false;
                // The batch knows no overlays. On a small layer that passes for a moment; a larger one changed colour.
                const at = graph?.bounds(l.id);
                if (at && at.w * at.h * step * step > 1600 && liveEffects(l.styles!).some(e => e.kind === 'colorOverlay' || e.kind === 'gradientOverlay' || e.kind === 'patternOverlay')) return false;
                return true;
              };
              if (fxBudgetSpent && canStandInBatch(stepItem.layer)) {
                const run: Layer[] = [stepItem.layer];
                let standInCount = 1;
                while (bi + 1 < batches.length) {
                  const nb = batches[bi + 1]!;
                  if (nb.kind === 'step') {
                    if (nb.step.kind === 'clipped' || !canStandInBatch(nb.step.layer)) break;
                    run.push(nb.step.layer);
                    standInCount++;
                    bi++;
                  } else if (!activeMatrixDrag && (nb.kind === 'hwRects' || nb.kind === 'copyRects' || nb.kind === 'tileCompose' || nb.kind === 'mixedPlain')) {
                    // Absorb interleaved plain layers into the same tileCompose/plainBatch run
                    // so alternating plain + styled leaves don't shatter into 1-layer render passes.
                    if (nb.layers.some(l => inputsOf(l, batchArea, false).tiles.some(t => t.missing) && recipeReady(l))) break;
                    for (const l of nb.layers) run.push(l);
                    bi++;
                  } else {
                    break;
                  }
                }
                if (run.length >= 2) {
                  stats.nearHits += standInCount;
                  this.drafted = true;
                  const useTile = flag('gpuTileCompose') && !activeMatrixDrag;
                  let k = 0;
                  while (k < run.length) {
                    const firstLayer = run[k]!;
                    const lvl = layerLevel(firstLayer, grid.scale);
                    const cap = lvl === 0 ? pages.capacity : pages.capacity * (lvl === 1 ? 16 : 256);
                    const firstIn = inputsOf(firstLayer, batchArea, false);
                    if (narrow && firstIn.tiles.length > cap) {
                      acc = await drawLayerDirect(acc, firstLayer, false, cull);
                      k++;
                      continue;
                    }
                    const chunkLayers: Layer[] = [firstLayer];
                    const chunkInputs = [firstIn];
                    const tiles = new Map<number, Tile>(firstIn.tiles.map(t => [t.id, t]));
                    k++;
                    while (k < run.length) {
                      const nextL = run[k]!;
                      if (layerLevel(nextL, grid.scale) !== lvl) break;
                      const ni = inputsOf(nextL, batchArea, false);
                      let added = 0;
                      for (const t of ni.tiles) if (!tiles.has(t.id)) added++;
                      if (tiles.size + added > cap) break;
                      for (const t of ni.tiles) tiles.set(t.id, t);
                      chunkLayers.push(nextL);
                      chunkInputs.push(ni);
                      k++;
                    }
                    materialize(acc);
                    await ensureTiles([...tiles.values()], lvl);
                    const result = texture();
                    if (useTile) {
                      stats.tableBytes += drawTileComposeBatch(
                        device, encoder, arena, pages, atlas, acc, result,
                        chunkLayers,
                        chunkLayers.map(l => surfaceOf(l)!),
                        chunkLayers.map(l => l.maskEnabled ? surfaceOf(l, true) : undefined),
                        grid, scissor,
                        narrow ? chunkInputs.map(ci => ci.body) : undefined,
                        narrow ? chunkInputs.map((ci, idx) => chunkLayers[idx]!.maskEnabled ? ci.mask : undefined) : undefined,
                      );
                      stats.tileComposePasses = (stats.tileComposePasses ?? 0) + 1;
                      stats.tileComposeLayers = (stats.tileComposeLayers ?? 0) + chunkLayers.length;
                    } else {
                      stats.tableBytes += drawPlainBatch(
                        device, encoder, arena, pages, atlas, acc, result,
                        chunkLayers,
                        chunkLayers.map(l => surfaceOf(l)!),
                        chunkLayers.map(l => l.maskEnabled ? surfaceOf(l, true) : undefined),
                        grid, scissor,
                        narrow ? chunkInputs.map(ci => ci.body) : undefined,
                        narrow ? chunkInputs.map((ci, idx) => chunkLayers[idx]!.maskEnabled ? ci.mask : undefined) : undefined,
                      );
                    }
                    stats.draws++;
                    stats.batchLayers = (stats.batchLayers ?? 0) + chunkLayers.length;
                    releaseTexture(acc);
                    acc = result;
                  }
                  continue;
                }
              }
              acc = await node(stepItem.layer, acc, false, cull);
            }
            return acc;
          }
          for (let i = first; i < end; i++) {
            if ((i & 31) === 0) await checkStop();
            // A clipped layer with nothing unclipped below it in its group draws normally (as on the CPU),
            // and is not a base for the clipped layers after it.
            const base = items[i]!; const clipped: Layer[] = []; if (!base.clip) while (i + 1 < items.length && items[i + 1]!.clip) clipped.push(items[++i]!);
            if (deeper && i === first && !clipped.length) { acc = await children(base.id, acc, cull, deeper); continue; }
            if (!base.visible || base.opacity <= 0 || !reaches(base)) continue;
            const simple=(l:Layer)=>l.visible&&l.opacity>0&&l.kind!=='group'&&l.kind!=='adjustment'&&!l.clip&&!styleIsActive(l.styles)&&l.id!==this.liveStroke?.layerId&&l.id!==this.liveRecipePreview?.layerId;
            if(graph&&!clipped.length&&simple(base)){
              const batchArea = narrow ? (cull ?? rect(grid.x, grid.y, grid.w / grid.scale, grid.h / grid.scale)) : null;
              const baseInputs = inputsOf(base, batchArea, false);
              const baseLvl = layerLevel(base, grid.scale);
              const cap = baseLvl === 0 ? pages.capacity : pages.capacity * (baseLvl === 1 ? 16 : 256);
              if (!narrow || baseInputs.tiles.length <= cap) {
                const batch=[base],batchInputs=[baseInputs],tiles=new Map(baseInputs.tiles.map(t=>[t.id,t]));
                while(batch.length<64&&i+1<end&&simple(items[i+1]!)&&!items[i+2]?.clip){const l=items[i+1]!;if(!reaches(l)){i++;continue;}if(layerLevel(l,grid.scale)!==baseLvl)break;const li=inputsOf(l, batchArea, false);const next=new Map(tiles);for(const t of li.tiles)next.set(t.id,t);if(next.size>cap)break;for(const [id,t]of next)tiles.set(id,t);batch.push(l);batchInputs.push(li);i++;}
                if(batch.length>1){
                  const allHw = useRectCore && batch.every(l => classifyHwBlend(l.blend, gridOpaque) !== 'copy');
                  if (allHw) {
                    await ensureTiles([...tiles.values()], baseLvl);
                    acc = mutableTarget(acc);
                    stats.tableBytes += drawHwRectBatch(device, encoder, arena, pages, atlas, acc, batch, batch.map(l => classifyHwBlend(l.blend, gridOpaque) as 'normal' | 'screen' | 'multiply'), batch.map(l => surfaceOf(l)!), batch.map(l => l.maskEnabled ? surfaceOf(l, true) : undefined), grid, scissor, narrow ? batchInputs.map(bi => bi.body) : undefined, narrow ? batchInputs.map((bi, k) => batch[k]!.maskEnabled ? bi.mask : undefined) : undefined, activeMatrixDrag);
                    stats.draws++; stats.batchLayers = (stats.batchLayers ?? 0) + batch.length; continue;
                  }
                  if (!activeMatrixDrag) {
                    materialize(acc);await ensureTiles([...tiles.values()], baseLvl);const result=texture();stats.tableBytes+=drawPlainBatch(device,encoder,arena,pages,atlas,acc,result,batch,batch.map(l=>surfaceOf(l)!),batch.map(l=>l.maskEnabled?surfaceOf(l,true):undefined),grid,scissor,narrow?batchInputs.map(bi=>bi.body):undefined,narrow?batchInputs.map((bi,k)=>batch[k]!.maskEnabled?bi.mask:undefined):undefined);stats.draws++;stats.batchLayers=(stats.batchLayers??0)+batch.length;releaseTexture(acc);acc=result;continue;
                  }
                  for (const bl of batch) acc = await drawLayerDirect(acc, bl, false, cull);
                  continue;
                }
                if (useRectCore && batch.length === 1 && classifyHwBlend(base.blend, gridOpaque) !== 'copy' && !(baseInputs.tiles.some(t => t.missing) && recipeReady(base))) {
                  await ensureTiles([...tiles.values()], baseLvl);
                  acc = mutableTarget(acc);
                  stats.tableBytes += drawHwRectBatch(device, encoder, arena, pages, atlas, acc, batch, [classifyHwBlend(base.blend, gridOpaque) as 'normal' | 'screen' | 'multiply'], [surfaceOf(base)!], [base.maskEnabled ? surfaceOf(base, true) : undefined], grid, scissor, narrow ? [baseInputs.body] : undefined, narrow ? [base.maskEnabled ? baseInputs.mask : undefined] : undefined, activeMatrixDrag);
                  stats.draws++; stats.batchLayers = (stats.batchLayers ?? 0) + 1; continue;
                }
              }
            }
            if (!clipped.length) { acc = await node(base, acc, false, cull); continue; }
            if (base.kind === 'adjustment') {
              // As the CPU's drawAdjustment: the adjusted picture at full
              // strength, the clipped layers on it, then the whole mixed into
              // the backdrop by the adjustment's own mask, opacity and blend.
              const shown = clipped.filter(c => c.visible && c.opacity > 0);
              if (!shown.length) { acc = await node(base, acc, false, cull); continue; }
              const held = pinnedTextures.has(acc); pinnedTextures.add(acc);
              let unit: GPUTexture;
              try { unit = draw(acc, base, undefined, undefined, 1, 0, false, true); for (const child of shown) unit = await node(child, unit, false, cull); }
              finally { if (!held) pinnedTextures.delete(acc); }
              await ensureHere(base, cull); acc = draw(acc, base, unit); continue;
            }
            const pOp = gridOpaque; gridOpaque = false;
            let group: GPUTexture;
            try {
              group = await node(base, clear(), true); const shape = group; const heldShape = pinnedTextures.has(shape); pinnedTextures.add(shape);
              try {
                for (const child of clipped) if (child.visible && child.opacity > 0) { if (child.kind === 'adjustment') { group = await node(child,group); continue; } const pixels = await node(child, clear(), true); group = draw(group, null, pixels, shape, child.opacity, BLEND_MODES.indexOf(child.blend)); }
              } finally {
                if (!heldShape) pinnedTextures.delete(shape); if (shape !== group) releaseTexture(shape);
              }
            } finally { gridOpaque = pOp; }
            acc = draw(acc, null, group, undefined, base.opacity, BLEND_MODES.indexOf(base.blend));
          }
          return acc;
        };
        const [r, g, b] = doc.matte === 'transparent' ? [0, 0, 0] : hexToRgb(doc.matte); const matte = () => clear([r / 255, g / 255, b / 255, doc.matte === 'transparent' ? 0 : 1]);
        const oneCell = !vt && !!graph && !nested && cellW === targetW && cellH === targetH;
        if (strokeSectionHit && strokeSecLayerId !== null) {
          // Fast-path brush dab: only redraw the single painted layer into kept.moved, then combine Under/Moved/Over in 1 pass.
          const paintedLayer = byId.get(strokeSecLayerId);
          if (paintedLayer && !bgWarm && shown && strokeSectionHit.moved) {
            const prevOp = gridOpaque; gridOpaque = false;
            let tex: GPUTexture;
            try { tex = await node(paintedLayer, clear(), false, null); } finally { gridOpaque = prevOp; }
            materialize(tex);
            encoder.copyTextureToTexture({ texture: tex, origin: [curPad, curPad] }, { texture: strokeSectionHit.moved }, [cellW, cellH]);
            releaseTexture(tex);
            this.sections!.combine(encoder, arena, strokeSectionHit, [1, 0, 0, 1, 0, 0], shown.texture);
            stats.strokeSectionHit = 1;
            continue;
          }
        }
        if (strokePlan) {
          // Frame 1 of a live brush stroke: build Under, StrokeLayer, OverA/OverB once and cache for all subsequent dabs.
          const { items, index } = strokePlan, cache = this.sections!, W = cellW, H = cellH;
          const area = rect(grid.x, grid.y, grid.w / grid.scale, grid.h / grid.scale);
          const listId = -Number.MAX_SAFE_INTEGER + 1;
          childIndex.set(listId, items);
          try {
            const compose = async (initial: GPUTexture, from: number, to: number, into: GPUTexture, opaque: boolean): Promise<void> => {
              const prevOp = gridOpaque; gridOpaque = opaque;
              let tex: GPUTexture;
              try { tex = await children(listId, initial, area, from, to); } finally { gridOpaque = prevOp; }
              materialize(tex);
              encoder.copyTextureToTexture({ texture: tex, origin: [curPad, curPad] }, { texture: into }, [W, H]);
              releaseTexture(tex);
            };
            const made: GPUTexture[] = [], make = (): GPUTexture => { const t = cache.allocFloatTexture(W, H); made.push(t); return t; };
            let kept: SectionTextures | null = null;
            try {
              const under = make(), moved = make();
              await compose(matte(), 0, index, under, doc.matte !== 'transparent');
              await compose(clear(), index, index + 1, moved, false);
              let now = [make(), make()] as const, next = [make(), make()] as const;
              const layer = make();
              now.forEach((t, k) => encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(t), clearValue: k ? [1, 1, 1, 1] : [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }] }).end());
              const opaque = doc.matte !== 'transparent';
              for (let i = index + 1; i < items.length;) {
                const mode = canFoldOver(items[i]!, opaque); let j = i, seen = false;
                do { const l = items[j]!; seen ||= l.visible && l.opacity > 0; j++; while (items[j]?.clip) j++; }
                while (mode <= 0 && j < items.length && (canFoldOver(items[j]!, opaque) <= 0));
                if (seen) {
                  await compose(clear(), i, j, layer, false);
                  cache.foldOver(encoder, arena, layer, now[0], now[1], next[0], next[1], mode === 1 ? 1 : mode === 2 ? 2 : 0);
                  [now, next] = [next, now];
                }
                i = j;
              }
              kept = { fingerprint: stats.nearHits > 0 || this.drafted ? '' : strokeSectionKey, width: W, height: H, under, moved, overA: now[0], overB: now[1] };
              cache.set(kept);
              if (!bgWarm && shown) cache.combine(encoder, arena, kept, [1, 0, 0, 1, 0, 0], shown.texture);
              stats.strokeSectionBuilt = 1;
            } finally { const own = kept && new Set([kept.under, kept.moved, kept.overA, kept.overB]); for (const t of made) if (!own?.has(t)) textures.push(t); }
          } finally { childIndex.delete(listId); }
          continue;
        }
        if (plan) {
          const { items, first, last } = plan, cache = this.sections!, W = cellW, H = cellH;
          const area = rect(grid.x, grid.y, grid.w / grid.scale, grid.h / grid.scale);
          // children() composes a list by its parent's id: this one belongs to no layer.
          const listId = -Number.MAX_SAFE_INTEGER;
          childIndex.set(listId, items);
          try {
            const compose = async (initial: GPUTexture, from: number, to: number, into: GPUTexture, opaque: boolean): Promise<void> => {
              const prevOp = gridOpaque; gridOpaque = opaque;
              let tex: GPUTexture;
              try { tex = await children(listId, initial, area, from, to); } finally { gridOpaque = prevOp; }
              materialize(tex);
              encoder.copyTextureToTexture({ texture: tex, origin: [curPad, curPad] }, { texture: into }, [W, H]);
              releaseTexture(tex);
            };
            const made: GPUTexture[] = [], make = (): GPUTexture => { const t = cache.allocFloatTexture(W, H); made.push(t); return t; };
            let kept: SectionTextures | null = null;
            try {
              const under = make(), moved = make();
              await compose(matte(), 0, first, under, doc.matte !== 'transparent');
              await compose(clear(), first, last + 1, moved, false);
              let now = [make(), make()] as const, next = [make(), make()] as const;
              const layer = make();
              now.forEach((t, k) => encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(t), clearValue: k ? [1, 1, 1, 1] : [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }] }).end());
              const opaque = doc.matte !== 'transparent';
              for (let i = last + 1; i < items.length;) {
                // Normal layers next to each other make one picture; Multiply and Screen fold one by one.
                const mode = canFoldOver(items[i]!, opaque); let j = i, seen = false;
                do { const l = items[j]!; seen ||= l.visible && l.opacity > 0; j++; while (items[j]?.clip) j++; }
                while (mode <= 0 && j < items.length && (canFoldOver(items[j]!, opaque) <= 0));
                if (seen) {
                  await compose(clear(), i, j, layer, false);
                  cache.foldOver(encoder, arena, layer, now[0], now[1], next[0], next[1], mode === 1 ? 1 : mode === 2 ? 2 : 0);
                  [now, next] = [next, now];
                }
                i = j;
              }
              // Built with a stand-in for some effect: good for this frame only.
              kept = { fingerprint: stats.nearHits > 0 || this.drafted ? '' : sectionKey, width: W, height: H, under, moved, overA: now[0], overB: now[1] };
              cache.set(kept);
              presentSections(kept);
              stats.sectionBuilt = 1;
            } finally { const own = kept && new Set([kept.under, kept.moved, kept.overA, kept.overB]); for (const t of made) if (!own?.has(t)) textures.push(t); }
          } finally { childIndex.delete(listId); }
          continue;
        }
        const live = !!this.liveStroke || !!this.liveRecipePreview || !!this.matrixDrag;
        let final: GPUTexture;
        // N3: For large top-level stacks (>=128 display steps) rendered into view tiles,
        // compose in ~64-layer sections cached per tile by reaching-layer fingerprint.
        const useStackSections = !!vt && flag('stackSections') && useRectCore && !nested && !live && this.format === 'rgba16float';
        const rootStepsForSections = useStackSections ? this.displayLists.get(doc, graph!.sceneRevision, null, {
          childIndex,
          liveStrokeLayerId: null,
          liveRecipeLayerId: null,
          mixedRoute: flag('mixedRoute'),
          manyCarried,
          wholeCarried,
          standsAlone,
          hasGraph: true,
        }) : null;
        if (rootStepsForSections && rootStepsForSections.length >= 128) {
          const pool = this.stackSections ??= new StackSectionPool(device, this.format);
          pool.retire = this.graph.retire;
          const foldCache = this.sections ??= new SectionCache(device);
          const opaqueDoc = doc.matte !== 'transparent';
          const secs = partitionSections(rootStepsForSections, opaqueDoc);
          const tileDoc = cull ?? rect(grid.x, grid.y, grid.w / grid.scale, grid.h / grid.scale);
          let acc = matte(), cumFp = doc.matte;
          const stackNearStart = standIns;
          const runSteps = async (steps: readonly import('./displayList').DisplayStep[], initial: GPUTexture, opaque: boolean): Promise<GPUTexture> => {
            const prevOp = gridOpaque; gridOpaque = opaque;
            let cur = initial;
            try {
              const useFlatTile = flag('flatSceneTable') && this.sceneTable.count === doc.layers.length;
              const tx0 = tileDoc.x, ty0 = tileDoc.y, tx1 = tileDoc.x + tileDoc.w, ty1 = tileDoc.y + tileDoc.h;
              const reaches = (l: Layer) => {
                if (useFlatTile) return this.sceneTable.reachesById(l.id, tx0, ty0, tx1, ty1);
                const b = graph!.bounds(l.id);
                return !b || !!intersect(b, tileDoc);
              };
              const opaqueCheck = flag('opaqueOcclusion') && opaque ? (l: Layer) => isOpaqueCover(l, tileDoc) : undefined;
              const batches = planDisplayBatches(steps, opaque, reaches, false, canChainAdj, opaqueCheck, flag('gpuTileCompose'));
              const batchArea = narrow ? tileDoc : null;
              for (const b of batches) {
                if (b.kind === 'hwRects') {
                  let k = 0;
                  while (k < b.layers.length) {
                    const firstLayer = b.layers[k]!;
                    const lvl = layerLevel(firstLayer, grid.scale);
                    const cap = lvl === 0 ? pages.capacity : pages.capacity * (lvl === 1 ? 16 : 256);
                    const firstIn = inputsOf(firstLayer, batchArea, false);
                    if (narrow && firstIn.tiles.length > cap) { cur = await drawLayerDirect(cur, firstLayer, false, tileDoc); k++; continue; }
                    const cl: Layer[] = [firstLayer], cm: ('normal' | 'screen' | 'multiply')[] = [b.modes[k]!], ci = [firstIn];
                    const tiles = new Map<number, Tile>(firstIn.tiles.map(t => [t.id, t]));
                    k++;
                    while (k < b.layers.length) {
                      const nl = b.layers[k]!; if (layerLevel(nl, grid.scale) !== lvl) break;
                      const ni = inputsOf(nl, batchArea, false);
                      let add = 0; for (const t of ni.tiles) if (!tiles.has(t.id)) add++;
                      if (tiles.size + add > cap) break;
                      for (const t of ni.tiles) tiles.set(t.id, t);
                      cl.push(nl); cm.push(b.modes[k]!); ci.push(ni); k++;
                    }
                    await ensureTiles([...tiles.values()], lvl);
                    cur = mutableTarget(cur);
                    stats.tableBytes += drawHwRectBatch(device, encoder, arena, pages, atlas, cur, cl, cm, cl.map(l => surfaceOf(l)!), cl.map(l => l.maskEnabled ? surfaceOf(l, true) : undefined), grid, scissor, narrow ? ci.map(x => x.body) : undefined, narrow ? ci.map((x, idx) => cl[idx]!.maskEnabled ? x.mask : undefined) : undefined);
                    stats.draws++; stats.batchLayers = (stats.batchLayers ?? 0) + cl.length;
                  }
                } else if (b.kind === 'tileCompose') {
                  let k = 0;
                  while (k < b.layers.length) {
                    const firstLayer = b.layers[k]!;
                    const lvl = layerLevel(firstLayer, grid.scale);
                    const cap = lvl === 0 ? pages.capacity : pages.capacity * (lvl === 1 ? 16 : 256);
                    const firstIn = inputsOf(firstLayer, batchArea, false);
                    if (narrow && firstIn.tiles.length > cap) { cur = await drawLayerDirect(cur, firstLayer, false, tileDoc); k++; continue; }
                    const cl: Layer[] = [firstLayer], ci = [firstIn];
                    const tiles = new Map<number, Tile>(firstIn.tiles.map(t => [t.id, t]));
                    k++;
                    while (k < b.layers.length) {
                      const nl = b.layers[k]!; if (layerLevel(nl, grid.scale) !== lvl) break;
                      const ni = inputsOf(nl, batchArea, false);
                      let add = 0; for (const t of ni.tiles) if (!tiles.has(t.id)) add++;
                      if (tiles.size + add > cap) break;
                      for (const t of ni.tiles) tiles.set(t.id, t);
                      cl.push(nl); ci.push(ni); k++;
                    }
                    materialize(cur);
                    await ensureTiles([...tiles.values()], lvl);
                    const result = texture();
                    stats.tableBytes += drawTileComposeBatch(device, encoder, arena, pages, atlas, cur, result, cl, cl.map(l => surfaceOf(l)!), cl.map(l => l.maskEnabled ? surfaceOf(l, true) : undefined), grid, scissor, narrow ? ci.map(x => x.body) : undefined, narrow ? ci.map((x, idx) => cl[idx]!.maskEnabled ? x.mask : undefined) : undefined);
                    stats.draws++; stats.batchLayers = (stats.batchLayers ?? 0) + cl.length;
                    stats.tileComposePasses = (stats.tileComposePasses ?? 0) + 1;
                    stats.tileComposeLayers = (stats.tileComposeLayers ?? 0) + cl.length;
                    releaseTexture(cur);
                    cur = result;
                  }
                } else if (b.kind === 'copyRects') {
                  for (const l of b.layers) cur = await drawLayerDirect(cur, l, false, tileDoc);
                } else if (b.kind === 'chainedAdjustments') {
                  const merged = drawChainedAdjustments(cur, b.layers);
                  if (merged) cur = merged;
                  else for (const l of b.layers) cur = await node(l, cur, false, tileDoc);
                } else if (b.kind === 'mixedPlain') {
                  for (const l of b.layers) cur = await drawLayerDirect(cur, l, false, tileDoc);
                } else if (b.step.kind === 'clipped') {
                  const { base, clipped } = b.step;
                  if (base.kind === 'adjustment') {
                    const shownC = clipped.filter(c => c.visible && c.opacity > 0);
                    if (!shownC.length) { cur = await node(base, cur, false, tileDoc); continue; }
                    const heldC = pinnedTextures.has(cur); pinnedTextures.add(cur);
                    let unit: GPUTexture;
                    try { unit = draw(cur, base, undefined, undefined, 1, 0, false, true); for (const child of shownC) unit = await node(child, unit, false, tileDoc); }
                    finally { if (!heldC) pinnedTextures.delete(cur); }
                    await ensureHere(base, tileDoc); cur = draw(cur, base, unit);
                  } else {
                    const pOp = gridOpaque; gridOpaque = false;
                    let grp = await node(base, clear(), true); const shp = grp; const heldShp = pinnedTextures.has(shp); pinnedTextures.add(shp);
                    for (const child of clipped) if (child.visible && child.opacity > 0) { if (child.kind === 'adjustment') { grp = await node(child, grp); continue; } const px = await node(child, clear(), true); grp = draw(grp, null, px, shp, child.opacity, BLEND_MODES.indexOf(child.blend)); }
                    gridOpaque = pOp; if (!heldShp) pinnedTextures.delete(shp); if (shp !== grp) releaseTexture(shp);
                    cur = draw(cur, null, grp, undefined, base.opacity, BLEND_MODES.indexOf(base.blend));
                  }
                } else {
                  cur = await node(b.step.layer, cur, false, tileDoc);
                }
              }
              return cur;
            } finally { gridOpaque = prevOp; }
          };
          for (const sec of secs) {
            await checkStop();
            const fp = sectionTileFingerprint(sec, tileDoc, id => graph!.bounds(id), id => graph!.fingerprint(id), cumFp);
            const key = `${vstep}:${vt!.cx0},${vt!.cy0}:${grid.w}x${grid.h}:${curPad}:${sec.index}:${fp}`;
            cumFp = sec.kind === 'snapshot' ? fp : `${cumFp}|${fp}`;
            const hit = pool.get(key);
            if (hit) {
              stats.stackSectionHits = (stats.stackSectionHits ?? 0) + 1;
              if (hit.kind === 'affine' && hit.texB) {
                materialize(acc);
                const out = texture(grid.w, grid.h);
                pool.applyAffine(encoder, hit.texA, hit.texB, acc, out);
                releaseTexture(acc);
                acc = out;
              } else {
                const out = texture(grid.w, grid.h);
                encoder.copyTextureToTexture({ texture: hit.texA }, { texture: out }, [grid.w, grid.h]);
                releaseTexture(acc);
                acc = out;
              }
              continue;
            }
            const nearBefore = standIns;
            if (sec.kind === 'affine') {
              let nowA = pool.allocTexture(grid.w, grid.h), nowB = pool.allocTexture(grid.w, grid.h);
              let keptAffine = false;
              try {
                let nxtA = texture(grid.w, grid.h), nxtB = texture(grid.w, grid.h);
                encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(nowA), clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }] }).end();
                encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(nowB), clearValue: [1, 1, 1, 1], loadOp: 'clear', storeOp: 'store' }] }).end();
                for (let si = 0; si < sec.steps.length;) {
                  const s0 = sec.steps[si]!;
                  const l0 = s0.kind === 'clipped' ? s0.base : s0.layer;
                  const mode = canFoldOver(l0, opaqueDoc);
                  let sj = si + 1;
                  if (mode === 0) {
                    while (sj < sec.steps.length) {
                      const sn = sec.steps[sj]!;
                      const ln = sn.kind === 'clipped' ? sn.base : sn.layer;
                      if (canFoldOver(ln, opaqueDoc) !== 0) break;
                      sj++;
                    }
                  }
                  const runTex = await runSteps(sec.steps.slice(si, sj), clear(), false);
                  materialize(runTex);
                  foldCache.foldOver(encoder, arena, runTex, nowA, nowB, nxtA, nxtB, mode === 1 ? 1 : mode === 2 ? 2 : 0);
                  releaseTexture(runTex);
                  // Swap scratch into persistent nowA/nowB
                  encoder.copyTextureToTexture({ texture: nxtA }, { texture: nowA }, [grid.w, grid.h]);
                  encoder.copyTextureToTexture({ texture: nxtB }, { texture: nowB }, [grid.w, grid.h]);
                  si = sj;
                }
                releaseTexture(nxtA); releaseTexture(nxtB);
                materialize(acc);
                const out = texture(grid.w, grid.h);
                pool.applyAffine(encoder, nowA, nowB, acc, out);
                releaseTexture(acc);
                acc = out;
                if (standIns === nearBefore && !this.mayMiss) {
                  keptAffine = !!pool.put(key, 'affine', nowA, nowB);
                }
                stats.stackSectionBuilt = (stats.stackSectionBuilt ?? 0) + 1;
              } finally {
                if (!keptAffine) textures.push(nowA, nowB);
              }
            } else {
              acc = await runSteps(sec.steps, acc, opaqueDoc);
              materialize(acc);
              if (standIns === stackNearStart && !this.mayMiss) {
                const snap = pool.allocTexture(grid.w, grid.h);
                encoder.copyTextureToTexture({ texture: acc }, { texture: snap }, [grid.w, grid.h]);
                const kept = pool.put(key, 'snapshot', snap, null);
                if (!kept) textures.push(snap);
              }
              stats.stackSectionBuilt = (stats.stackSectionBuilt ?? 0) + 1;
            }
          }
          final = acc;
        } else {
          const start = oneCell && !live ? await prefixStart(null, this.rootMembers ?? undefined, grid.x, grid.y, grid.w, grid.h, grid.dirty, grid.scale, viewKey.join(), matte) : { acc: matte(), from: 0 };
          // Consulted only by a frame that redraws most of the view: kept by such frames.
          if (oneCell && !live && flag('groupPrefix') && (!grid.dirty || grid.dirty.w * grid.dirty.h * 2 >= grid.w * grid.h)) this.rootMembers = memberVersions(null);
          final = await children(null, start.acc, cull, start.from);
        }
        materialize(final);
        if (vt && this.viewTiles) {
          const vtOut = createTexture(device, { size: [cellW, cellH], format: canvasFormat, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
          textures.push(vtOut);
          const vtPass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(vtOut), loadOp: 'clear', storeOp: 'store' }] });
          const cellPipeline = cachedDisplayPipeline(device, canvasFormat, cellDisplay, cellDisplayPipelines);
          const offset = arena.alloc(new Int32Array([-curPad, -curPad]));
          vtPass.setPipeline(cellPipeline);
          vtPass.setBindGroup(0, device.createBindGroup({ layout: cellPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: viewOf(final) }, { binding: 1, resource: offset }] }));
          vtPass.draw(3);
          vtPass.end();
          releaseTexture(final);
          for (const t of vt.tiles) {
            this.viewTiles.storeTile(encoder, vstep, t.tx, t.ty, vtOut, (t.tx - vt.cx0) * 256, (t.ty - vt.cy0) * 256);
          }
          stats.viewTilesBuilt = (stats.viewTilesBuilt ?? 0) + vt.tiles.length;
          builtViewChunks++; keptPieces.push(...vt.tiles);
          continue;
        }
        if (bgWarm || !shown) { releaseTexture(final); continue; }
        // Copy the cell through a small intermediate canvas texture to retain viewport coordinates.
        const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(shown.texture), loadOp: 'load', storeOp: 'store' }] });
        const d = grid.dirty;
        pass.setPipeline(displayPipeline); pass.setViewport(cx, cy, cellW, cellH, 0, 1); pass.setScissorRect(d ? cx + d.x - curPad : cx, d ? cy + d.y - curPad : cy, d ? d.w : cellW, d ? d.h : cellH);
        // Fragment positions are framebuffer-global, so offset texture lookup in this cell.
        const cellPipeline=cachedDisplayPipeline(device,navigator.gpu.getPreferredCanvasFormat(),cellDisplay,cellDisplayPipelines),offset=arena.alloc(new Int32Array([cx-curPad,cy-curPad]));
        pass.setPipeline(cellPipeline); pass.setBindGroup(0, device.createBindGroup({ layout: cellPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: viewOf(final) },{binding:1,resource:offset}] })); pass.draw(3); pass.end(); releaseTexture(final);
      }
      stats.drawLoopMs=performance.now()-drawLoopStart;
      if (!bgWarm) this.restMs = Math.max(0, stats.drawLoopMs - nodeWorkMs);
      if (!bgWarm && !nested) {
        this.slices = this.draft || !stats.nearHits ? 0 : this.slices + 1;
        if (!this.draft) this.finishWhole = stats.nearHits > 0 && (stats.nodesRefused ?? 0) > 0;
      }
      if (viewTileChunks && this.viewTiles) {
        if (!bgWarm && shown) this.viewTiles.present(encoder, arena, shown.texture, view, !!stats.budgetSliced);
        // Pieces drawn with stand-ins are shown once and made again (but cleanly built
        // pieces from a budget-sliced frame stay cached for the next progressive slice).
        if (stats.nearHits > 0 || (this.drafted && !stats.budgetSliced)) {
          for (let ci = 0; ci < builtViewChunks; ci++) this.viewTiles.touch(vstep, viewTileChunks[ci]!.tiles);
        }
      }
      // Wait only for the oldest frame when two are already in flight — BEFORE acquiring
      // the swapchain texture so there are zero awaits between getCurrentTexture() and submit().
      const submitStart=performance.now();
      while (this.inFlight.length >= GPUCompositor.maxInFlight) await this.inFlight.shift();
      if (stamps) writeStamp(encoder, stamps.set, 1);
      if (!bgWarm && shown) {
        if (this.canvas.width !== targetW) this.canvas.width = targetW;
        if (this.canvas.height !== targetH) this.canvas.height = targetH;
        const output = this.context.getCurrentTexture();
        encoder.copyTextureToTexture({ texture: shown.texture }, { texture: output }, [targetW, targetH]);
        destroyTexture(this.readable); this.readable = null;
        if (readable) {
          this.readable = createTexture(device, { size: [targetW, targetH], format: navigator.gpu.getPreferredCanvasFormat(), usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING });
          encoder.copyTextureToTexture({ texture: output }, { texture: this.readable }, [targetW, targetH]);
        } else if (!nested && flag('gpuTransformBox') && this.transformBox) {
          drawTransformOverlay(device, encoder, arena, output, navigator.gpu.getPreferredCanvasFormat(), view, this.transformBox);
        }
        const direct = this.directCanvas, seeded = this.directContext;
        if (this.seedDirect && !nested && direct && seeded && seeded !== this.context) {
          if (direct.width !== targetW) direct.width = targetW;
          if (direct.height !== targetH) direct.height = targetH;
          encoder.copyTextureToTexture({ texture: output }, { texture: seeded.getCurrentTexture() }, [targetW, targetH]);
          this.directSeeded = true;
        }
      }
      if (stamps) { writeStamp(encoder, stamps.set, 2); encoder.resolveQuerySet(stamps.set, 0, 3, stamps.resolve, 0); encoder.copyBufferToBuffer(stamps.resolve, 0, stamps.read, 0, 24); }
      // Two scopes around the submit: an allocation the device cannot satisfy
      // is only reported asynchronously, and it is a different thing from a
      // command the spec rejects. They scatter the same frame, differently.
      arena.upload(); device.pushErrorScope('validation'); device.pushErrorScope('out-of-memory'); device.queue.submit([encoder.finish()]);
      // Popped last-in first-out: out-of-memory, then validation. The GPU reports
      // them when this frame's work is done, so the frame is shown now and
      // judged later. Both pops happen here, before the next frame pushes its
      // own scopes; popping the second after an await would take that frame's.
      const built = this.graph.takeBuilt();
      const outOfMemoryScope = device.popErrorScope(), invalidScope = device.popErrorScope();
      const judged = (async () => {
        const [outOfMemory, invalid] = await Promise.all([outOfMemoryScope, invalidScope]);
        const failure = this.frameFailure(outOfMemory, invalid, device);
        if (failure) { this.graph.forget(built); this.frameFailed(failure); }
      })();
      this.inFlight.push(judged.catch(() => {}));
      stats.submitWaitMs=performance.now()-submitStart;
      if (stamps) { const gpu = await this.readTimestamps(stamps); if (gpu) Object.assign(stats, gpu); }
      // A frame with stand-in nodes from another resolution is redrawn whole
      // next time. A kept group box is not a stand-in: every draft frame uses
      // the same box, and measuring it again sets boxesMeasured.
      if (!bgWarm && shown) { shown.key = graph && !nested ? viewKey : []; shown.approx = stats.nearHits > 0 || !!stats.budgetSliced || sectionHit || !!plan || !!strokePlan || !!strokeSectionHit; }
      // Which nodes were rebuilt: g/l id : [damage/]size [s = styled] : ms to encode (inclusive).
      if (nodeLog.length) (stats as Record<string, unknown>).nodes = nodeLog.slice(0, 24).join(' ');
      // The frame is submitted. An atlas left over from a zoomed-in view is
      // larger than the next frame reads: give the difference back.
      if (!nested && !this.measuringBoxes && !fastPathHit) pages.trim(workingPages, visibleTiles);
      return true;
    } catch (error) {
      if (error instanceof FrameAbandoned) {
        // 0.1: Real stop — submit already-recorded work so finished cached nodes stay valid,
        // keep them in the graph, and return false so the previous frame stays on screen.
        if (frameEncoder && frameArena && !this.deviceGone && this.device === device) {
          try {
            frameArena.upload();
            device.pushErrorScope('validation');
            device.pushErrorScope('out-of-memory');
            device.queue.submit([frameEncoder.finish()]);
            const built = this.graph.takeBuilt();
            const oom = device.popErrorScope(), inv = device.popErrorScope();
            const judged = (async () => {
              const [m, v] = await Promise.all([oom, inv]);
              const failure = this.frameFailure(m, v, device);
              if (failure) { this.graph.forget(built); this.frameFailed(failure); }
            })();
            this.inFlight.push(judged.catch(() => {}));
          } catch { this.graph.forget(this.graph.takeBuilt()); }
        } else {
          this.graph.forget(this.graph.takeBuilt());
        }
        if (!this.measuringNested) {
          if (owedBefore) this.owed = this.owed ? union(this.owed, owedBefore) : owedBefore;
          if (fxOwedBefore) this.fxOwed = true;
        }
        // Pieces made with stand-ins are made again, as in a frame that ends well.
        if (keptPieces.length && ((this.lastStats.nearHits ?? 0) > 0 || this.drafted)) this.viewTiles?.touch(view.scale, keptPieces);
        this.lastFailure = 'abandoned';
        this.lastStats.abandoned = 1;
        return false;
      }
      this.lastError ||= String((error as Error)?.message ?? error); this.graph.forget(this.graph.takeBuilt()); this.frameFailed(error instanceof FrameFailure ? error.kind : this.deviceGone || this.device !== device ? 'lost' : 'validation'); return false;
    }
    finally { this.frameNeedsFlush = false; this.graph.retire = retireBefore; if (this.stackSections) this.stackSections.retire = retireBefore; for (const t of retired.splice(0)) destroyTexture(t); this.lastStats.uploads = pages.uploads - uploadsBefore; this.lastStats.reuploads = pages.reuploads - reuploadsBefore; this.lastStats.uploadBytes = pages.uploadBytes - bytesBefore; if(this.tileStats)for(const [k,v]of Object.entries(this.lastStats))this.tileStats[k]=(this.tileStats[k]??0)+v; for(const effect of effectsResources)effect.dispose(); for (const texture of textures) destroyTexture(texture); this.keepScratch(device, borrowed); for (const buffer of buffers) buffer.destroy(); for (const a of arenas) a.destroy(); this.busy = false; if(this.disposePending)this.dispose();else if(this.clearPending)this.clear(); end(); }
  }
  /** A GPU-backed bitmap for a pyramid cell; unsupported/busy cells stay on the CPU queue.
   * Keep the claim until the snapshot resolves, otherwise another lane can replace
   * the presentation texture between render() and createImageBitmap(). */
  /** The box overlays are laid over: a layer's exact pixel box, or a group's
   * content box, which groupBoxes() measured as the CPU's groupContentBox does. */
  private boxOf(layer: Layer): { x0: number; y0: number; x1: number; y1: number } | null {
    if (layer.kind !== 'group') return uprightBoxes.get(layer) ?? layerBox(layer);
    const exact = this.exactBoxes.get(layer.id); if (exact) return exact.box;
    if (this.graphBoxes.has(layer.id)) return this.graphBoxes.get(layer.id)!;
    const measured = this.contentBoxes.get(layer.id); if (measured) return measured.box;
    // A draft frame before the first measure: the graph's conservative bounds.
    const known = this.graph.bounds(layer.id), whole = this.graphDoc, b = known && (whole ? intersect(known, rect(0, 0, whole.width, whole.height)) : known);
    return b && { x0: Math.floor(b.x), y0: Math.floor(b.y), x1: Math.ceil(b.x + b.w), y1: Math.ceil(b.y + b.h) };
  }
  /**
   * That box from the layer's own origin, as the shader measures it. A group's is
   * kept in document pixels, and its origin is where its mask sits: 0, 0 until the
   * group is moved. From then on its gradients and patterns lay off by the move.
   */
  private overlayBox(layer: Layer): { x0: number; y0: number; x1: number; y1: number } | null {
    const b = this.boxOf(layer); if (!b || layer.kind !== 'group') return b;
    const sx = scaleXOf(layer), sy = scaleYOf(layer);
    return { x0: (b.x0 - layer.x) / sx, y0: (b.y0 - layer.y) / sy, x1: (b.x1 - layer.x) / sx, y1: (b.y1 - layer.y) / sy };
  }
  private contentBoxes = new Map<number, { key: unknown[]; box: { x0: number; y0: number; x1: number; y1: number } | null }>();
  /**
   * Drop what a deleted layer left behind.
   *
   * Every cache below is keyed by layer id, and nothing deleted its entry: a
   * document edited for a while held the boxes of every layer it ever had, and
   * a layer placed later could read a box belonging to an id that no longer
   * exists. The scene just built is the exact set of live ids, so this costs
   * one pass over the entries actually cached.
   */
  private pruneIdCaches(): void {
    for (const cache of [this.contentBoxes, this.graphBoxes, this.exactBoxes, this.staleBoxes] as Map<number, unknown>[]) {
      for (const id of cache.keys()) if (!this.graph.has(id)) cache.delete(id);
    }
  }
  /** Group boxes the render graph measured on a node's own content texture. */
  private graphBoxes = new Map<number, { x0: number; y0: number; x1: number; y1: number } | null>();
  /**
   * Exact group content boxes for the graph, as the CPU's groupContentBox
   * gives them. A node built below step 1 only knows its box to a step pixel,
   * which shifts a pattern overlay by up to that much. The box holds while
   * every member that changed stays clear of its edges; otherwise it is
   * measured again at document scale, as the CPU does.
   */
  private sceneFresh = false;
  private measuringNested = false;
  /** What the last exact group-box measurement cost, merged into lastStats. */
  private measure: Record<string, number> = {};
  /** Group boxes this render derived from its members instead of measuring. */
  private measureDerived: number | undefined;
  /** `version`: the group's graph version when its members were last compared.
   * `step`: the resolution the box was read at, rounded outwards to its pixels (absent: exact). */
  private exactBoxes = new Map<number, { box: { x0: number; y0: number; x1: number; y1: number } | null; members: Map<number, { version: number; bounds: Rect | null } | null>; version?: number; step?: number }>();
  /**
   * Groups whose box is out of date, with the graph version and step they were
   * listed at: read from the group's own content when the frame draws its node
   * (cachedGroup). A box used to be measured beforehand, by composing the group
   * at document scale: after moving thousands of layers that was two thirds to
   * four fifths of the settling frame, for an edge finer than the view shows.
   */
  private staleBoxes = new Map<number, { version: number | undefined; step: number }>();
  private memberState(doc: DocState, group: Layer, index = childMap(doc)): Map<number, { version: number; bounds: Rect | null } | null> {
    const out = new Map<number, { version: number; bounds: Rect | null } | null>();
    const walk = (id: number, d = 0) => { if (d > 64) return; for (const c of index.get(id) ?? []) { out.set(c.id, this.graph.info(c.id)); if (c.kind === 'group') walk(c.id, d + 1); } };
    walk(group.id); const mask = group.maskEnabled ? surfaceOf(group, true) : undefined;
    out.set(-1, { version: mask ? contentRef(mask.identity).id : 0, bounds: null }); return out;
  }
  /** Why groups were re-measured this render, for diagnostics. */
  private measureWhy: string[] | null = null;
  /** Set by the engine: whether the host has asked for this frame to be ended with what there is. */
  interrupted: (() => boolean) | null = null;
  private lastYield = 0;
  /** Whether to end an exact frame early. Lets the worker read its messages now and then, or it would never hear. */
  private async cutShort(): Promise<boolean> {
    if (this.draft || !this.interrupted) return false;
    if (!this.interrupted() && performance.now() - this.lastYield > 8) {
      await new Promise<void>(resolve => { const ch = new MessageChannel(); ch.port1.onmessage = () => { ch.port1.close(); resolve(); }; ch.port2.postMessage(0); });
      this.lastYield = performance.now();
    }
    return this.interrupted();
  }
  /** Mid-gesture frames (set by the caller): group boxes are not re-measured. */
  draft = false;
  /** The last render kept a box that a settled frame would measure again. */
  drafted = false;
  private lastExactBoxesRev = -1;
  private lastExactBoxesStep = -1;
  private lastExactBoxesDraft = false;
  private async exactGroupBoxes(doc: DocState, scale: number): Promise<boolean> {
    const boxesStart = performance.now();
    const step = resolutionStep(scale);
    if (!this.measuringNested) { this.drafted = false; this.measure = {}; this.measureWhy = null; this.measureDerived = undefined; this.derivedReason = null; }
    const graphSceneMs = this.graph.scene(doc, surfaceOf);
    if (!this.measuringNested && this.graph.stable && this.lastExactBoxesRev === this.graph.sceneRevision && this.lastExactBoxesStep === step && (!this.lastExactBoxesDraft || this.draft)) {
      this.measure = { graphSceneMs, measureMs: performance.now() - boxesStart, measureGroups: 0, measureGrown: 0, measureDerived: 0, measureDerivedWhy: '' as unknown as number, measureLegacy: 0, measureNodes: 0, measurePasses: 0, measureRenders: '' as unknown as number };
      this.sceneFresh = true;
      return true;
    }
    // A layer composed alone, inside another frame: the walk below is over the
    // whole document, whose boxes are that frame's to judge.
    if (this.measuringNested) { this.sceneFresh = true; return true; }
    const before = new Map<number, string>();
    /** Changed groups a gesture's frame draws over their old box. */
    const passed = new Set<number>();
    /** Groups to read again as they are drawn; true when only the resolution was too low. */
    const stale = new Map<number, boolean>();
    const grow: { group: Layer; box: { x0: number; y0: number; x1: number; y1: number }; children: Layer[]; members: ReturnType<GPUCompositor['memberState']> }[] = [];
    this.measure.graphSceneMs = graphSceneMs;
    this.pruneIdCaches();
    const index = childMap(doc, this.graph.stable), byId = this.getLayerMaps(doc).byId;
    // Clear of the edges by a pixel of the box's own resolution: within that, a member may be what defines them.
    const inside = (b: { x0: number; y0: number; x1: number; y1: number } | null, r: Rect | null, m = 1) => !r || !!b && r.x >= b.x0 + m && r.y >= b.y0 + m && r.x + r.w <= b.x1 - m && r.y + r.h <= b.y1 - m;
    for (const g of doc.layers) {
      if (g.kind !== 'group' || !styleIsActive(g.styles) || !overlaid(g)) continue;
      // The group's graph version moves with any member or its mask: unchanged,
      // its members are as last compared. Walking every overlay group's
      // subtree each frame (with a fresh child index each) was most of a
      // stroke frame's CPU time at 4096 layers.
      const prev = this.exactBoxes.get(g.id), version = this.graph.info(g.id)?.version;
      const read = prev?.step ?? 1, coarse = !!prev && read < step, margin = read < 1 ? 1 + 1 / read : 1;
      if (prev && !coarse && version !== undefined && prev.version === version) continue;
      // Listed before and not drawn since (outside the view, or the frame was cut short).
      const listed = this.staleBoxes.get(g.id);
      if (listed && version !== undefined && listed.version === version && listed.step === step) continue;
      const now = this.memberState(doc, g, index);
      const same = !!prev && prev.members.size === now.size && [...now.keys()].every(id => prev.members.has(id));
      const holds = same && [...now].every(([id, n]) => { const o = prev!.members.get(id); if (o?.version === n?.version) return true; return id !== -1 && inside(prev!.box, o?.bounds ?? null, margin) && inside(prev!.box, n?.bounds ?? null, margin); });
      if (holds && !coarse) { prev!.members = now; prev!.version = version; this.staleBoxes.delete(g.id); continue; }
      // Members that are plain layers with known exact boxes: the box is their
      // union, with no render. This is the whole gesture's measure avoided.
      const derived = this.derivedBox(doc, g, index);
      if (derived !== undefined) {
        before.set(g.id, prev ? JSON.stringify(prev.box) : 'unknown');
        this.exactBoxes.set(g.id, { box: derived, members: now, version }); this.staleBoxes.delete(g.id);
        this.measureDerived = (this.measureDerived ?? 0) + 1;
        continue;
      }
      // A gesture's frames keep the last exact box (or, before the first
      // measure, an approximate one); the settled frame measures.
      if (step < 1 && this.draft) { this.drafted = true; passed.add(g.id); continue; }
      // A changed child that stayed clear of the box's edges did not define
      // them: the new box is the old one plus where that child now reaches,
      // measured on the child alone (under the group's mask, which cuts it).
      const mask = g.maskEnabled ? surfaceOf(g, true) : undefined, cut = mask ? (() => { const b = mask.bounds(); return b ? boundsOf(placementOf(g), b.x, b.y, b.w, b.h) : null; })() : undefined;
      const children = step < 1 && same && !coarse && prev!.box && now.get(-1)?.version === prev!.members.get(-1)?.version ? this.changedChildren(index.get(g.id) ?? [], prev!, now, (b, r) => inside(b, r && cut !== undefined ? (cut && intersect(r, cut)) : r, margin)) : null;
      // Each is drawn at document scale: for a stroke or a nudge, not for a whole selection moved.
      if (children && children.length <= 4) { before.set(g.id, JSON.stringify(prev!.box)); grow.push({ group: g, box: prev!.box!, children, members: now }); continue; }
      if (step < 1) { const failed = prev && same ? [...now].find(([id, n]) => { const o = prev.members.get(id); return o?.version !== n?.version && !(id !== -1 && inside(prev.box, o?.bounds ?? null, margin) && inside(prev.box, n?.bounds ?? null, margin)); }) : undefined;
        const why = !prev ? 'new' : coarse ? 'coarse' : !same ? 'members' : !prev.box ? 'nobox' : failed ? `edge:${failed[0]}:${JSON.stringify(prev.box)}:${JSON.stringify(failed[1]?.bounds)}` : 'grow-refused';
        (this.measureWhy ??= []).push(`g${g.id}:${why}`); }
      // The old box stays until the new one is read: a gesture that comes first draws over it.
      stale.set(g.id, coarse && prev!.version === version);
    }
    if (!stale.size && !grow.length) {
      this.settleBoxes(doc, this.boxesMoved(before), index, byId, passed);
      // Refreshed even when nothing was measured: a stale `measure` reported the
      // previous render's reasons (and its cost) as this one's.
      if (!this.measuringNested && this.graph.stable) { this.lastExactBoxesRev = this.graph.sceneRevision; this.lastExactBoxesStep = step; this.lastExactBoxesDraft = this.drafted; }
      this.measure = { ...(this.measureWhy ? { measureWhy: this.measureWhy.join(' ') as unknown as number } : {}), graphSceneMs, measureMs: performance.now() - boxesStart, measureGroups: 0, measureGrown: 0, measureDerived: this.measureDerived ?? 0, measureDerivedWhy: (this.derivedReason ?? '') as unknown as number, measureLegacy: 0, measureNodes: 0, measurePasses: 0, measureRenders: '' as unknown as number };
      this.sceneFresh = true; return true;
    }
    // Overlays laid over a re-measured box move without a scene change, so
    // the view redraws whole, but only if a box did move: the settled frame
    // after every stroke measured an unchanged sector box and redrew 1000+ passes.
    const measureStart = performance.now(); let grown = 0;
    const depth = (l: Layer) => { let d = 0; for (let p = l.parent; p != null && d < 64; p = byId.get(p)?.parent) d++; return d; };
    // Innermost first: an outer group's child carries the inner group's overlay.
    for (const { group, box, children, members } of grow.sort((a, b) => depth(b.group) - depth(a.group))) {
      let out: typeof box | null = box;
      for (const c of children) { const reach = await this.extent(doc, c, index, group.maskEnabled && surfaceOf(group, true) ? group : null); if (reach === undefined) { out = null; break; } if (reach) out = { x0: Math.min(out.x0, reach.x0), y0: Math.min(out.y0, reach.y0), x1: Math.max(out.x1, reach.x1), y1: Math.max(out.y1, reach.y1) }; }
      if (out) { this.exactBoxes.set(group.id, { box: out, members, step: this.exactBoxes.get(group.id)?.step }); this.staleBoxes.delete(group.id); grown++; }
      else { before.delete(group.id); stale.set(group.id, false); }
    }
    const moved = this.boxesMoved(before);
    // The nodes of these groups are drawn again, over the box read on the way.
    // A gesture's frames may have built them over the old one, and its release
    // changes no layer, so nothing else says that they are out of date.
    for (const [id, coarser] of stale) {
      const node = this.graph.get(id, step), area = this.graph.bounds(id);
      if (coarser) this.boxesMeasured = true;
      if (area && (!coarser || node && this.graph.current(id, node))) { this.graph.arrived(id, area); moved.push(id); }
    }
    for (const id of stale.keys()) this.staleBoxes.set(id, { version: this.graph.info(id)?.version, step });
    this.settleBoxes(doc, moved, index, byId, passed);
    if (!this.measuringNested && this.graph.stable) { this.lastExactBoxesRev = this.graph.sceneRevision; this.lastExactBoxesStep = step; this.lastExactBoxesDraft = this.drafted; }
    this.measure = { ...(this.measureWhy ? { measureWhy: this.measureWhy.join(' ') as unknown as number } : {}), graphSceneMs: graphSceneMs + this.graph.scene(doc, surfaceOf), measureMs: performance.now() - measureStart, measureGroups: stale.size, measureGrown: grown, measureDerived: this.measureDerived ?? 0, measureDerivedWhy: (this.derivedReason ?? '') as unknown as number, measureLegacy: 0, measureNodes: 0, measurePasses: 0, measureRenders: '' as unknown as number };
    this.sceneFresh = true; return true;
  }
  /**
   * Groups whose overlay box is another than their nodes were drawn with: a
   * frame of a gesture builds them over the last exact box, and the release
   * changes no layer, so nothing else says that these nodes are out of date.
   */
  private boxesMoved(before: ReadonlyMap<number, string>): number[] {
    const moved: number[] = [];
    for (const [id, old] of before) {
      const now = this.exactBoxes.get(id)?.box;
      if ((now === undefined ? 'unknown' : JSON.stringify(now)) === old) continue;
      this.boxesMeasured = true;
      const area = this.graph.bounds(id); if (area) { this.graph.arrived(id, area); moved.push(id); }
    }
    return moved;
  }
  /**
   * Marking a group's node gave the groups around it new versions, though an
   * overlay moves no edge: those whose box was just found right stay right.
   */
  private settleBoxes(doc: DocState, moved: readonly number[], index: Map<number | null, Layer[]>, byId: Map<number, Layer>, passed: ReadonlySet<number>): void {
    const outer = new Set<number>();
    for (const id of moved) for (let p = byId.get(id)?.parent, d = 0; p != null && d < 64; p = byId.get(p)?.parent, d++) outer.add(p);
    for (const id of [...outer, ...moved]) {
      const kept = this.exactBoxes.get(id), group = byId.get(id); if (!kept || !group || this.staleBoxes.has(id) || passed.has(id)) continue;
      kept.members = this.memberState(doc, group, index); kept.version = this.graph.info(id)?.version;
    }
  }
  /** Why a group box could not be derived from its members, for diagnostics. */
  private derivedReason: string | null = null;
  /**
   * A styled group's content box from its members' own exact boxes, when that is
   * exactly what composing it would show.
   *
   * Composing never makes opaque what no member had: the box of the result is
   * the union of the placed member boxes, so a group whose members are plain
   * layers with known exact boxes needs no render at all. What makes the
   * composition differ is anything that cuts the content (a group mask, a
   * clipping pair), a backdrop adjustment (it covers the document) or a styled
   * member (its effects reach past its pixels). `undefined` means: measure it.
   */
  private derivedBox(doc: DocState, group: Layer, index: Map<number|null, Layer[]>, seen = new Set<number>()): { x0: number; y0: number; x1: number; y1: number } | null | undefined {
    if (group.maskEnabled && surfaceOf(group, true)) { this.derivedReason = 'mask'; return undefined; }
    if (seen.has(group.id) || seen.size > 4096) { this.derivedReason = 'cycle'; return undefined; }
    seen.add(group.id);
    const items = index.get(group.id) ?? [];
    let out: { x0: number; y0: number; x1: number; y1: number } | null = null;
    for (let i = 0; i < items.length; i++) {
      const l = items[i]!;
      if (l.clip || items[i + 1]?.clip) { this.derivedReason = 'clip'; return undefined; }
      if (l.kind === 'adjustment') { this.derivedReason = 'adjustment'; return undefined; }
      if (styleIsActive(l.styles)) { this.derivedReason = 'styled'; return undefined; }
      if (l.maskEnabled && surfaceOf(l, true)) { this.derivedReason = 'masked'; return undefined; }
      if (!l.visible || l.opacity <= 0) continue;
      if (l.kind !== 'group' && l.rotation) { this.derivedReason = 'turned'; return undefined; }
      let box: { x0: number; y0: number; x1: number; y1: number } | null | undefined;
      if (l.kind === 'group') box = this.derivedBox(doc, l, index, seen);
      else {
        const b = layerBox(l);
        const at = b && boundsOf(placementOf(l), b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
        box = b === undefined ? undefined : at && { x0: at.x, y0: at.y, x1: at.x + at.w, y1: at.y + at.h };
      }
      if (box === undefined) { this.derivedReason = 'nodata'; return undefined; }
      if (!box) continue;
      out = out ? { x0: Math.min(out.x0, box.x0), y0: Math.min(out.y0, box.y0), x1: Math.max(out.x1, box.x1), y1: Math.max(out.y1, box.y1) } : box;
    }
    if (!out) return null;
    // The measure composes inside the document: what falls outside is clipped.
    const x0 = Math.max(0, Math.floor(out.x0)), y0 = Math.max(0, Math.floor(out.y0)), x1 = Math.min(doc.width, Math.ceil(out.x1)), y1 = Math.min(doc.height, Math.ceil(out.y1));
    return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
  }
  /** The direct children whose subtree changed, when each can only have grown
   * the box: it sat strictly inside it before, is not clipped or a clipping
   * base, and composes by a mode whose alpha is the union of both. */
  private changedChildren(children: Layer[], prev: { box: { x0: number; y0: number; x1: number; y1: number } | null; members: ReturnType<GPUCompositor['memberState']> }, now: ReturnType<GPUCompositor['memberState']>, inside: (b: { x0: number; y0: number; x1: number; y1: number } | null, r: Rect | null) => boolean): Layer[] | null {
    const out: Layer[] = [];
    for (let i = 0; i < children.length; i++) {
      const c = children[i]!, o = prev.members.get(c.id), n = now.get(c.id);
      if (o?.version === n?.version) continue;
      if (!o?.bounds || !inside(prev.box, o.bounds) || c.clip || children[i + 1]?.clip || c.kind === 'adjustment' || !UNION_MODES.has(c.blend)) return null;
      out.push(c);
    }
    return out;
  }
  /** Where a layer's pixels reach, effects included, at document scale: the
   * layer alone composed on the graph at scale 1 (its step-1 nodes cached)
   * and scanned on the GPU. undefined when it cannot be measured. */
  private async extent(doc: DocState, layer: Layer, index: Map<number | null, Layer[]>, masked: Layer | null): Promise<{ x0: number; y0: number; x1: number; y1: number } | null | undefined> {
    if (!layer.visible || layer.opacity <= 0) return null;
    const bounds = this.graph.bounds(layer.id), area = bounds && intersect(roundOut(bounds), rect(0, 0, doc.width, doc.height));
    if (!area || area.w * area.h <= 0) return null;
    if (area.w > 8192 || area.h > 8192) return undefined;
    const members: Layer[] = [], collect = (id: number, d = 0) => { if (d > 64) return; for (const c of index.get(id) ?? []) { members.push(c); if (c.kind === 'group') collect(c.id, d + 1); } };
    if (layer.kind === 'group') collect(layer.id);
    const ids = new Set(members.map(l => l.id)), own = Object.assign(snapshotLayer(layer), { parent: masked ? masked.id : undefined, clip: false, blend: 'source-over' as const });
    // Under a mask: inside a bare copy of the group, as groupBoxes measures.
    // That copy shares the group's id, so it stays off the graph.
    const wrap = masked && Object.assign(snapshotLayer(masked), { parent: undefined, styles: null, opacity: 1, blend: 'source-over' as const, passThrough: false, visible: true });
    const mini: DocState = { ...doc, matte: 'transparent', preview: undefined, layers: [...doc.layers.filter(l => ids.has(l.id)), own, ...(wrap ? [wrap] : [])] };
    this.measuringNested = true; if (wrap) this.measuringBoxes = true;
    try { if (!await this.render(mini, { rect: area, scale: 1 }, true)) return undefined; } finally { this.measuringNested = false; if (wrap) this.measuringBoxes = false; }
    const device = this.device; if (!device || !this.readable) return undefined;
    const encoder = device.createCommandEncoder(), scan = alphaBounds(device, encoder, this.readable); device.queue.submit([encoder.finish()]);
    const b = await scan.read(); return b && { x0: area.x + b.x0, y0: area.y + b.y0, x1: area.x + b.x1, y1: area.y + b.y1 };
  }
  /**
   * Content boxes of the styled groups whose overlays need one: the group
   * alone, unstyled and opaque, composed here at document scale over the area
   * it can reach, then scanned for its first and last pixels. Cached by the
   * same inputs the CPU keys its own box on; inner groups first, since an
   * outer group's contents include their overlays.
   */
  /** How this cache names a layer's surfaces: GPU scene identities. */
  private readonly contentBoxIds: LayerIds = {
    pixels: (l) => (l.kind === 'group' ? 0 : surfaceOf(l)?.sceneIdentity()),
    mask: (l) => (l.maskEnabled ? surfaceOf(l, true)?.sceneIdentity() : 0),
    styles: (l) => l.styles,
  };
  private async groupBoxes(doc: DocState, only?: Set<number>): Promise<boolean> {
    const index = childMap(doc), byId = new Map(doc.layers.map(l => [l.id, l]));
    const depth = (l: Layer) => { let d = 0; for (let p = l.parent; p != null && d < 64; p = byId.get(p)?.parent) d++; return d; };
    const wanted = doc.layers.filter(l => l.kind === 'group' && (!only || only.has(l.id)) && styleIsActive(l.styles) && liveEffects(l.styles).some(e => e.kind === 'gradientOverlay' || e.kind === 'patternOverlay')).sort((a, b) => depth(b) - depth(a));
    for (const group of wanted) {
      const members: Layer[] = [], collect = (id: number, d = 0) => { if (d > 64) return; for (const c of index.get(id) ?? []) { members.push(c); if (c.kind === 'group') collect(c.id, d + 1); } }; collect(group.id);
      const mask = group.maskEnabled ? surfaceOf(group, true) : undefined;
      const key: unknown[] = [doc.width, doc.height, group.maskEnabled, mask?.sceneIdentity()];
      for (const l of members) { layerKey(key, l, this.contentBoxIds); key.push(l.kind === 'group' ? this.contentBoxes.get(l.id)?.box : null); }
      const hit = this.contentBoxes.get(group.id); if (hit && hit.key.length === key.length && hit.key.every((v, i) => v === key[i])) continue;
      let area: Rect | null = null;
      for (const l of members) { if (l.kind === 'group' || l.kind === 'adjustment') continue; const b = surfaceOf(l)?.bounds(); if (b) area = union(area, roundOut(boundsOf(placementOf(l), b.x, b.y, b.w, b.h), styleIsActive(l.styles) ? styleReach(l.styles) + 3 : 2)); }
      area = area && intersect(area, rect(0, 0, doc.width, doc.height));
      let box: { x0: number; y0: number; x1: number; y1: number } | null = null;
      if (area && area.w * area.h > 0) {
        if (area.w > 8192 || area.h > 8192) return false;
        const copy = Object.assign(snapshotLayer(group), { parent: undefined, styles: null, opacity: 1, blend: 'source-over' as const, passThrough: false, visible: true });
        const mini: DocState = { ...doc, matte: 'transparent', preview: undefined, layers: [...members, copy] };
        if (!await this.render(mini, { rect: area, scale: 1 }, true)) return false;
        const pixels = await this.readPixels(), found = exactBounds(new Uint8ClampedArray(pixels.buffer), this.canvas.width, this.canvas.height);
        if (found) box = { x0: found.x0 + area.x, y0: found.y0 + area.y, x1: found.x1 + area.x, y1: found.y1 + area.y };
      }
      this.contentBoxes.set(group.id, { key, box });
    }
    return true;
  }
  /** `area` and the places of the layers a matrix drag brings into it: they are listed where they were before the drag. */
  private withDragged(area: Rect): Rect {
    const drag = this.matrixDrag; if (!drag) return area;
    let out = area;
    for (const id of drag.ids) {
      const b = this.graph.bounds(id);
      if (b && !intersect(b, area) && intersect(transformRectByAffine(b, drag.matrix), area)) out = union(out, b)!;
    }
    return out;
  }
  /** Why a pyramid cell would stay on the CPU, or null: for diagnostics. */
  private sceneForView(doc: DocState, area: Rect, wholeGroups: boolean): DocState {
    if (this.graph.stable && area.x <= 0 && area.y <= 0 && area.x + area.w >= doc.width && area.y + area.h >= doc.height) {
      let reason = this.stableUnsupported.get(doc.layers);
      if (reason === undefined) {
        reason = this.unsupported(doc);
        this.stableUnsupported.set(doc.layers, reason);
      }
      if (reason === null) {
        this.tileSceneCacheHit = true;
        return doc;
      }
    }
    const cached=this.tileSceneCache;
    this.tileSceneCacheHit=!!cached&&cached.doc===doc&&cached.revision===this.graph.sceneRevision&&sameRect(cached.area,area)&&cached.wholeGroups===wholeGroups;
    if(this.tileSceneCacheHit)return {...doc,layers:cached!.layers};
    const scene=tileScene(doc,area,wholeGroups,this.graph.stable);
    this.tileSceneCache={doc,revision:this.graph.sceneRevision,area:{...area},wholeGroups,layers:scene.layers};
    return scene;
  }
  tileUnsupported(doc: DocState, view: { rect: Rect; scale: number }): string | null {
    this.graph.scene(doc,surfaceOf);
    return this.unsupported(this.sceneForView(doc,view.rect,flag('gpuGraph')));
  }
  async renderTile(doc: DocState, view: { rect: Rect; scale: number }): Promise<ImageBitmap | null> {
    return await this.present(doc, view, () => createImageBitmap(this.canvas));
  }
  /** Simulate a lost device (tests): the lost handler runs as for a real loss. */
  destroyDevice(): void { this.device?.destroy(); }
  /** True once the device is gone, until revive() gets another one. */
  get dead(): boolean { return !this.device; }
  /**
   * Classify a frame's GPU errors. A lost device ends the GPU path; anything
   * else is this frame refusing to draw, and the session keeps its device.
   */
  private frameFailure(outOfMemory: GPUError | null, invalid: GPUError | null, device: GPUDevice): '' | 'lost' | 'validation' | 'out-of-memory' {
    if (this.injectedFailure) { const kind = this.injectedFailure; this.injectedFailure = null; return kind; }
    if (this.deviceGone || this.device !== device || !this.device) return 'lost';
    if (outOfMemory) { this.lastError = outOfMemory.message; return 'out-of-memory'; }
    if (invalid) { this.lastError = invalid.message; return 'validation'; }
    // An uncaptured error belongs to no scope: the frame may be half drawn.
    if (this.lastError) return 'validation';
    return '';
  }
  /** Test hook: make the next submitted frame report `kind`, as a driver would. */
  failNextFrame(kind: 'validation' | 'out-of-memory'): void { this.injectedFailure = kind; }
  /**
   * A frame failed but the device is alive: forget what it may have left
   * behind, halve what the next frames may hold, and let the CPU show this
   * one. This is per frame, not per session.
   */
  private frameFailed(kind: '' | 'lost' | 'validation' | 'out-of-memory' | 'budget'): void {
    this.lastFailure = kind || 'validation';
    if (kind === 'lost') { this.lastError ||= 'Device lost'; this.failures.lost++; return; }
    if (kind === 'out-of-memory') this.failures.memory++; else this.failures.validation++;
    this.graph.pressure = Math.max(.25, this.graph.pressure / 2);
    this.syncUnifiedBudget();
    this.graph.squeeze(1);
    // A kept frame from a failed submit may be half drawn: never reuse it.
    destroyTexture(this.shown?.texture ?? null); this.shown = null;
    destroyTexture(this.nestedShown?.texture ?? null); this.nestedShown = null;
    this.viewTiles?.clear(); this.sections?.clear(); this.groupTiles?.clear(); this.stackSections?.clear(); this.owed = null;
    globalThis.dispatchEvent(new CustomEvent('lossy-gpu-deferred', { detail: { kind: this.lastFailure, nodePressure: this.graph.pressure } }));
  }
  /**
   * Ask for a device again after a loss. WebGPU allows it while an adapter is
   * still there, so a lost device is a frame without a GPU, not the end of
   * the session.
   */
  async revive(): Promise<boolean> {
    if (this.device) return true;
    this.graph.clear(); this.tileSceneCache = null; this.lastExactBoxesRev = -1; this.copyPipelines.clear();
    destroyTexture(this.readable); this.readable = null;
    destroyTexture(this.shown?.texture ?? null); this.shown = null;
    destroyTexture(this.nestedShown?.texture ?? null); this.nestedShown = null;
    this.dropDeviceCaches();
    this.pages = null; this.initialized = null; this.lastError = ''; this.lastFailure = '';
    this.graph.pressure = 1; this.awaitingRevive = false;
    return this.initialize();
  }
  /** A resident tile's page, uploaded again from `tile` (same id, same pixels). */
  /** Tiles of this layer that had no pixels have them now: redraw what was drawn without them. */
  tilesArrived(layer: Layer, areas: readonly Rect[]): void {
    let area: Rect | null = null;
    for (const a of areas) area = union(area, a);
    // A pixel more: a bilinear sample reaches past the tile.
    if (area) this.graph.arrived(layer.id, roundOut(boundsOf(placementOf(layer), area.x, area.y, area.w, area.h), Math.ceil(maxScaleOf(layer)) + 1));
  }
  async refreshPage(tile: Tile): Promise<void> { await this.pages?.refresh(tile); }
  async replacePage(old: Tile, next: Tile): Promise<void> { await this.pages?.replace(old, next); }
  /** Timestamp queries of the frame being encoded (flag `gpuTimestamps`). */
  private stamps: { device: GPUDevice; set: GPUQuerySet; resolve: GPUBuffer; read: GPUBuffer } | null = null;
  /**
   * Where a frame's timestamps go, or null.
   *
   * `drawLoopMs` says how long the CPU spent recording a frame; nothing on the
   * CPU says how long the GPU then took over those commands. A group effect
   * that is recomputed at document resolution costs the GPU, not the worker, so
   * the latency after releasing an edit has no CPU span to point at. Three
   * timestamps measure it: start of the encoded work, end of the draw loop,
   * end of the final copy.
   */
  private timestampTargets(device: GPUDevice): NonNullable<GPUCompositor['stamps']> | null {
    if (!flag('gpuTimestamps') || !device.features.has('timestamp-query')) return null;
    if (this.stamps?.device === device) return this.stamps;
    this.stamps?.set.destroy(); this.stamps?.resolve.destroy(); this.stamps?.read.destroy();
    this.stamps = {
      device,
      set: device.createQuerySet({ type: 'timestamp', count: 3 }),
      resolve: device.createBuffer({ size: 24, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
      read: device.createBuffer({ size: 24, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }),
    };
    return this.stamps;
  }
  /** What the GPU spent on the frame just submitted, in milliseconds. */
  private async readTimestamps(stamps: NonNullable<GPUCompositor['stamps']>): Promise<Record<string, number> | null> {
    try {
      await stamps.read.mapAsync(GPUMapMode.READ, 0, 24);
      const ns = new BigInt64Array(stamps.read.getMappedRange(0, 24).slice(0));
      stamps.read.unmap();
      // Absolute timestamps have no agreed epoch; differences do.
      const ms = (i: number): number => Math.round(Number(ns[i]! - ns[0]!) / 1e6 * 100) / 100;
      return { gpuDrawMs: ms(1), gpuFrameMs: ms(2), gpuCopyMs: Math.round(Number(ns[2]! - ns[1]!) / 1e6 * 100) / 100 };
    } catch { return null; }
  }
  /** Compose the view into the canvas, culled to the layers reaching it, and
   * hand the frame to `take` while the compositor is still claimed. */
  async present<T>(doc: DocState, view: { rect: Rect; scale: number }, take: () => T | Promise<T>): Promise<T | null> {
    if (this.tileBusy || this.busy) return null;
    if (this.awaitingRevive) { this.lastFailure = 'lost'; return null; }
    this.tileBusy = true; this.tileStats = {}; this.sectionRefused = false;
    try {
      let phaseStart=performance.now();
      if (!this.graph.stable || !this.stablePrepared.has(doc.layers)) {
        const allPrepared = await prepareBoxes(doc, this.rawTile);
        if (this.graph.stable && allPrepared) this.stablePrepared.add(doc.layers);
      }
      this.tileStats.prepareBoxesMs=performance.now()-phaseStart;
      this.graph.scene(doc,surfaceOf);
      phaseStart=performance.now();const scene=this.sceneForView(doc,this.withDragged(flag('viewTiles')?union(view.rect,pieceArea(view))!:view.rect),flag('gpuGraph'));this.tileStats.tileSceneMs=performance.now()-phaseStart;this.tileStats.tileSceneCacheHit=this.tileSceneCacheHit?1:0;
      phaseStart=performance.now();
      let reason: string | null;
      if (this.graph.stable && this.stableUnsupported.has(scene.layers)) {
        reason = this.stableUnsupported.get(scene.layers)!;
      } else {
        reason = this.unsupported(scene);
        if (this.graph.stable) this.stableUnsupported.set(scene.layers, reason);
      }
      this.tileStats.supportsMs=performance.now()-phaseStart;if(reason)return null;
      this.graphDoc=doc;this.measuringBoxes=true;
      const boxesStart=performance.now();
      // The graph measures group boxes on the nodes it builds.
      try{if(!flag('gpuGraph')&&!await this.groupBoxes(scene))return null;}finally{this.measuringBoxes=false;this.tileStats.groupBoxMs=performance.now()-boxesStart;this.tileStats.groupBoxPasses=(this.tileStats.renderPasses??0)+(this.tileStats.computePasses??0);}
      const nodeStart=performance.now();
      if (!await this.render(scene, view, false, true)) return null;
      this.tileStats.nodeRenderMs=performance.now()-nodeStart;Object.assign(this.tileStats,this.measure);
      this.tileStats.layers = scene.layers.length;
      phaseStart=performance.now();const result=await take();this.tileStats.bitmapMs=performance.now()-phaseStart;return result;
    } catch (error) { this.lastError = String(error); return null; }
    finally { this.lastStats = this.tileStats; this.tileStats = null; this.tileBusy = false; this.graphDoc=null; }
  }
  /** Release document uploads without destroying the reusable device. */
  clear(): void {
    if (this.busy) { this.clearPending = true; return; }
    this.clearPending = false;
    this.graph.clear();this.tileSceneCache=null;this.displayLists.clear();this.sceneTable.clear();this.lastExactBoxesRev=-1;this.dropScratch();clearTexturePool(this.device);
    destroyTexture(this.readable); this.readable = null; destroyTexture(this.shown?.texture ?? null); this.shown = null; destroyTexture(this.nestedShown?.texture ?? null); this.nestedShown = null; this.dropDeviceCaches(); this.liveDrag = null; this.layerIndex.clear(); this.indexed = null;
    this.pages?.destroy(); this.pages = null; this.contentBoxes.clear(); this.graphBoxes.clear(); this.exactBoxes.clear(); this.staleBoxes.clear();
  }
  dispose(): void {
    if (this.busy) { this.disposePending = true; return; }
    this.disposePending = false; this.clearPending = false; this.contentBoxes.clear(); this.graphBoxes.clear(); this.exactBoxes.clear(); this.staleBoxes.clear();
    this.graph.clear(); this.tileSceneCache=null; this.displayLists.clear(); this.sceneTable.clear(); this.lastExactBoxesRev=-1; this.copyPipelines.clear(); this.dropScratch(); clearTexturePool(this.device);
    destroyTexture(this.readable); this.readable = null; destroyTexture(this.shown?.texture ?? null); this.shown = null; destroyTexture(this.nestedShown?.texture ?? null); this.nestedShown = null; this.dropDeviceCaches(); this.liveDrag = null; this.layerIndex.clear(); this.indexed = null; this.pages?.destroy(); this.pages = null;
    this.internalContext?.unconfigure(); this.internalContext = null; this.directContext?.unconfigure(); this.directContext = null; this.context = null; clearGpuMemoryLimit(this.device); destroyTileComposeBuffers(this.device); this.device?.destroy(); this.device = null; this.initialized = null;
  }
  /**
   * The band as RGBA. `straight` un-premultiplies it: the canvas is configured
   * premultiplied, so a semi-transparent export band would otherwise differ
   * from the CPU's bands, which are straight alpha (B4).
   */
  async readPixels(area: Rect = rect(0, 0, this.canvas.width, this.canvas.height), straight = false): Promise<Uint8Array<ArrayBuffer>> {
    const device = this.device; if (!device || !this.context) throw new Error('GPU unavailable');
    const row = Math.ceil(area.w * 4 / 256) * 256, buffer = device.createBuffer({ size: row * area.h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      const encoder = device.createCommandEncoder(); encoder.copyTextureToBuffer({ texture: this.readable ?? this.context.getCurrentTexture(), origin: [area.x, area.y] }, { buffer, bytesPerRow: row }, [area.w, area.h]); device.queue.submit([encoder.finish()]); await buffer.mapAsync(GPUMapMode.READ);
      const bytes = new Uint8Array(buffer.getMappedRange()), result = new Uint8Array(area.w * area.h * 4);
      const bgra = navigator.gpu.getPreferredCanvasFormat() === 'bgra8unorm';
      for (let y = 0; y < area.h; y++) for (let x = 0; x < area.w; x++) { const src = y * row + x * 4, dst = (y * area.w + x) * 4; result.set([bytes[src + (bgra ? 2 : 0)]!, bytes[src + 1]!, bytes[src + (bgra ? 0 : 2)]!, bytes[src + 3]!], dst); }
      if (straight) {
        for (let i = 0; i < result.length; i += 4) {
          const a = result[i + 3]!;
          if (a === 0) { result[i] = 0; result[i + 1] = 0; result[i + 2] = 0; }
          else if (a < 255) {
            const k = 255 / a;
            result[i] = Math.min(255, Math.round(result[i]! * k));
            result[i + 1] = Math.min(255, Math.round(result[i + 1]! * k));
            result[i + 2] = Math.min(255, Math.round(result[i + 2]! * k));
          }
        }
      }
      return result;
    } finally { buffer.destroy(); }
  }
}
