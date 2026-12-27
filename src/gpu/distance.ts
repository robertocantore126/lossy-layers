import { acquirePooledTexture, releasePooledTexture } from './resources';
import { viewOf, type Arena } from './arena';
interface DistancePipelines {layout:GPUBindGroupLayout;seed:GPUComputePipeline;jump:GPUComputePipeline;finish:GPUComputePipeline}
const pipelines=new WeakMap<GPUDevice,DistancePipelines>();
const code=`
struct Params { step:i32, pad:vec3i }
@group(0) @binding(0) var shape:texture_2d<f32>;
@group(0) @binding(1) var seeds:texture_2d<f32>;
@group(0) @binding(2) var result:texture_storage_2d<rgba32float,write>;
@group(0) @binding(3) var<uniform> p:Params;
fn valid(q:vec2f)->bool{return q.x>=0.0;}
fn closer(point:vec2f,candidate:vec2f,best:vec2f)->vec2f {
 if(!valid(candidate)){return best;}
 if(!valid(best)||dot(point-candidate,point-candidate)<dot(point-best,point-best)){return candidate;}
 return best;
}
@compute @workgroup_size(8,8)
fn seed(@builtin(global_invocation_id) id:vec3u){
 let size=textureDimensions(shape);if(any(id.xy>=size)){return;}let point=vec2f(id.xy);let a=textureLoad(shape,vec2i(id.xy),0).a;
 textureStore(result,vec2i(id.xy),select(vec4f(-1.0,-1.0,point),vec4f(point,-1.0,-1.0),a>=0.5));
}
@compute @workgroup_size(8,8)
fn jump(@builtin(global_invocation_id) id:vec3u){
 let size=vec2i(textureDimensions(shape));let q=vec2i(id.xy);if(any(q>=size)){return;}let point=vec2f(q);var best=textureLoad(seeds,q,0);
 for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){let other=q+vec2i(x,y)*p.step;if(any(other<vec2i(0))||any(other>=size)){continue;}
 let candidate=textureLoad(seeds,other,0);best=vec4f(closer(point,candidate.xy,best.xy),closer(point,candidate.zw,best.zw));}}
 textureStore(result,q,best);
}
fn refine(point:vec2f,initial:vec2f,solid:bool)->vec2f{
 if(!valid(initial)){return initial;}let size=vec2i(textureDimensions(shape));var best=initial;
 // Refine locally against the original coverage, rather than treating the
 // propagated nearest centre as a continuous boundary on curved silhouettes.
 for(var y=-2;y<=2;y++){for(var x=-2;x<=2;x++){let q=vec2i(initial)+vec2i(x,y);
 if(any(q<vec2i(0))||any(q>=size)){continue;}let feature=textureLoad(shape,q,0).a>=0.5;
 if(feature==solid){best=closer(point,vec2f(q),best);}}}return best;
}
@compute @workgroup_size(8,8)
fn finish(@builtin(global_invocation_id) id:vec3u){
 let size=vec2i(textureDimensions(shape));let q=vec2i(id.xy);if(any(q>=size)){return;}let point=vec2f(q);let a=textureLoad(shape,q,0).a;var nearest=textureLoad(seeds,q,0);
 for(var y=-2;y<=2;y++){for(var x=-2;x<=2;x++){let other=q+vec2i(x,y);if(any(other<vec2i(0))||any(other>=size)){continue;}let candidate=textureLoad(seeds,other,0);nearest=vec4f(closer(point,candidate.xy,nearest.xy),closer(point,candidate.zw,nearest.zw));}}
 var d=0.5-a;
 if(a<=0.002||a>=0.998){let solid=a>=0.5;let feature=refine(point,select(nearest.xy,nearest.zw,solid),!solid);
 let distance=select(f32(size.x+size.y),length(point-feature),valid(feature));d=select(distance-0.5,0.5-distance,solid);}
 textureStore(result,q,vec4f(d,a,0.0,1.0));
}`;

function distLayout(device:GPUDevice):GPUBindGroupLayout{
 return device.createBindGroupLayout({entries:[
  {binding:0,visibility:GPUShaderStage.COMPUTE,texture:{sampleType:'unfilterable-float'}},
  {binding:1,visibility:GPUShaderStage.COMPUTE,texture:{sampleType:'unfilterable-float'}},
  {binding:2,visibility:GPUShaderStage.COMPUTE,storageTexture:{format:'rgba32float',access:'write-only'}},
  {binding:3,visibility:GPUShaderStage.COMPUTE,buffer:{type:'uniform'}},
 ]});
}

export async function warmDistancePipelines(device:GPUDevice):Promise<void>{
 if(pipelines.has(device))return;
 const layout=distLayout(device),module=device.createShaderModule({code}),pipelineLayout=device.createPipelineLayout({bindGroupLayouts:[layout]});
 const [seed,jump,finish]=await Promise.all(['seed','jump','finish'].map(entryPoint=>device.createComputePipelineAsync({layout:pipelineLayout,compute:{module,entryPoint}})));
 if(!pipelines.has(device))pipelines.set(device,{layout,seed:seed!,jump:jump!,finish:finish!});
}

/** Signed distance matching the CPU coverage convention: negative inside,
 * fractional alpha supplies the subpixel rim. No readback or CPU pixel scan.
 * Dispose the returned resources only after submitted commands complete. */
export function signedDistanceAlpha(device:GPUDevice,encoder:GPUCommandEncoder,source:GPUTexture,arena?:Arena):{texture:GPUTexture;dispose():void}{
 let cached=pipelines.get(device);
 if(!cached){
  const layout=distLayout(device),module=device.createShaderModule({code}),pipelineLayout=device.createPipelineLayout({bindGroupLayouts:[layout]});
  const pipeline=(entryPoint:string)=>device.createComputePipeline({layout:pipelineLayout,compute:{module,entryPoint}});
  cached={layout,seed:pipeline('seed'),jump:pipeline('jump'),finish:pipeline('finish')};pipelines.set(device,cached);
 }
 const textures:GPUTexture[]=[],buffers:GPUBuffer[]=[];
 const usage=GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_SRC;
 const texture=()=>{const t=acquirePooledTexture(device,source.width,source.height,'rgba32float',usage);textures.push(t);return t;};
 const a=texture(),b=texture(),output=texture();
 const pass=(pipeline:GPUComputePipeline,input:GPUTexture,target:GPUTexture,step=0)=>{
  const data=new Int32Array([step,0,0,0,0,0,0,0]);let params:GPUBufferBinding;if(arena)params=arena.alloc(data);else{const b=device.createBuffer({size:32,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});buffers.push(b);device.queue.writeBuffer(b,0,data);params={buffer:b};}
  const bind=device.createBindGroup({layout:cached!.layout,entries:[{binding:0,resource:viewOf(source)},{binding:1,resource:viewOf(input)},{binding:2,resource:viewOf(target)},{binding:3,resource:params}]});
  const compute=encoder.beginComputePass();compute.setPipeline(pipeline);compute.setBindGroup(0,bind);compute.dispatchWorkgroups(Math.ceil(source.width/8),Math.ceil(source.height/8));compute.end();
 };
 pass(cached.seed,source,a);let input=a,target=b,step=1;while(step<Math.max(source.width,source.height))step*=2;
 for(step/=2;step>=1;step/=2){pass(cached.jump,input,target,step);[input,target]=[target,input];}
 // An additional unit step resolves residual ties before the local refinement.
 pass(cached.jump,input,target,1);input=target;pass(cached.finish,input,output);
 let disposed=false;return {texture:output,dispose(){if(disposed)return;disposed=true;for(const t of textures)releasePooledTexture(device,t);for(const b of buffers)b.destroy();}};
}
