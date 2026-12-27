import { acquirePooledTexture, releasePooledTexture } from './resources';
import { viewOf, type Arena } from './arena';
interface BlurPipeline {pipeline:GPUComputePipeline;layout:GPUBindGroupLayout}
const pipelines=new WeakMap<GPUDevice,BlurPipeline>();
const code=`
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

function blurLayout(device:GPUDevice):GPUBindGroupLayout {
  return device.createBindGroupLayout({entries:[
    {binding:0,visibility:GPUShaderStage.COMPUTE,texture:{sampleType:'unfilterable-float'}},
    {binding:1,visibility:GPUShaderStage.COMPUTE,storageTexture:{access:'write-only',format:'r32float'}},
    {binding:2,visibility:GPUShaderStage.COMPUTE,buffer:{type:'uniform'}},
    {binding:3,visibility:GPUShaderStage.COMPUTE,buffer:{type:'read-only-storage'}},
  ]});
}

export async function warmAlphaEffectsPipeline(device:GPUDevice):Promise<void>{
  if(pipelines.has(device))return;
  const layout=blurLayout(device);
  const pipeline=await device.createComputePipelineAsync({layout:device.createPipelineLayout({bindGroupLayouts:[layout]}),compute:{module:device.createShaderModule({code}),entryPoint:'main'}});
  if(!pipelines.has(device))pipelines.set(device,{pipeline,layout});
}

/** Alpha-only Gaussian in two passes, with transparent pixels outside the
 * source, stored in r32float (4 bytes/px). Call dispose only after submitted commands finish. */
export function gaussianAlpha(device:GPUDevice,encoder:GPUCommandEncoder,source:GPUTexture,sigma:number,arena?:Arena):{texture:GPUTexture;dispose():void}{
  if(!Number.isFinite(sigma)||sigma<0)throw new RangeError('Gaussian sigma must be finite and nonnegative');
  let cached=pipelines.get(device);
  if(!cached){
    const layout=blurLayout(device);
    const pipeline=device.createComputePipeline({layout:device.createPipelineLayout({bindGroupLayouts:[layout]}),compute:{module:device.createShaderModule({code}),entryPoint:'main'}});
    cached={pipeline,layout};pipelines.set(device,cached);
  }
  // Canvas does not apply its blur filter below .3 px either. Four sigma
  // bounds truncation error below a channel's quantization step.
  const radius=sigma<.3?0:Math.ceil(sigma*4),weights=new Float32Array(radius+1);let total=0;
  for(let i=0;i<=radius;i++){const weight=radius?Math.exp(-i*i/(2*sigma*sigma)):1;weights[i]=weight;total+=weight*(i?2:1);}
  for(let i=0;i<weights.length;i++)weights[i]!/=total;
  const buffers:GPUBuffer[]=[],textures:GPUTexture[]=[];
  // With an arena, the small kernel and parameter buffers ride in its chunks.
  const buffer=(data:Float32Array|Int32Array,usage:number):GPUBufferBinding=>{if(arena)return arena.alloc(data);const b=device.createBuffer({size:Math.max(4,data.byteLength),usage:usage|GPUBufferUsage.COPY_DST});buffers.push(b);device.queue.writeBuffer(b,0,data);return {buffer:b};};
  const kernel=buffer(weights,GPUBufferUsage.STORAGE);
  const usage=GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_SRC;
  const texture=()=>{const t=acquirePooledTexture(device,source.width,source.height,'r32float',usage);textures.push(t);return t;};
  const horizontal=texture(),vertical=texture();
  const srcIsAlpha=source.format!=='r32float'&&source.format!=='r16float'?1:0;
  for(const [input,output,axis,readAlpha]of [[source,horizontal,[1,0],srcIsAlpha],[horizontal,vertical,[0,1],0]] as const){
    const params=buffer(new Int32Array([axis[0],axis[1],radius,readAlpha]),GPUBufferUsage.UNIFORM);
    const group=device.createBindGroup({layout:cached.layout,entries:[{binding:0,resource:viewOf(input)},{binding:1,resource:viewOf(output)},{binding:2,resource:params},{binding:3,resource:kernel}]});
    const pass=encoder.beginComputePass();pass.setPipeline(cached.pipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(Math.ceil(source.width/8),Math.ceil(source.height/8));pass.end();
  }
  let disposed=false;return {texture:vertical,dispose(){if(disposed)return;disposed=true;for(const t of textures)releasePooledTexture(device,t);for(const b of buffers)b.destroy();}};
}
