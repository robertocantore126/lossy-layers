import { viewOf } from './arena';

/**
 * The first and last pixels whose alpha survives eight bits, as exactBounds
 * finds them on a canvas, computed on the GPU and read back as 16 bytes.
 * A styled group's overlay box comes from the content texture its graph node
 * renders anyway, instead of composing the group a second time to scan it.
 */
const code = `
@group(0) @binding(0) var image:texture_2d<f32>;
@group(0) @binding(1) var<storage,read_write> box:array<atomic<u32>,4>;
@group(0) @binding(2) var<uniform> area:vec4u;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){
 if(any(id.xy>=textureDimensions(image))||any(id.xy<area.xy)||any(id.xy>=area.zw)){return;}
 if(round(clamp(textureLoad(image,vec2i(id.xy),0).a,0.,1.)*255.)<1.){return;}
 atomicMin(&box[0],id.x);atomicMin(&box[1],id.y);atomicMax(&box[2],id.x+1u);atomicMax(&box[3],id.y+1u);
}`;
const pipelines = new WeakMap<GPUDevice, GPUComputePipeline>();

/** Built before the first document needs it. */
export async function warmBoundsPipeline(device: GPUDevice): Promise<void> {
  if (pipelines.has(device)) return;
  const made = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } });
  if (!pipelines.has(device)) pipelines.set(device, made);
}

/** Records the reduction into `encoder`, over `area` (image pixels); call read() once the commands are submitted. */
export function alphaBounds(device: GPUDevice, encoder: GPUCommandEncoder, image: GPUTexture, area = { x0: 0, y0: 0, x1: image.width, y1: image.height }): { read(): Promise<{ x0: number; y0: number; x1: number; y1: number } | null> } {
  let pipeline = pipelines.get(device);
  if (!pipeline) { pipeline = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } }); pipelines.set(device, pipeline); }
  const box = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
  const read = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const limits = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(box, 0, new Uint32Array([0xffffffff, 0xffffffff, 0, 0]));
  device.queue.writeBuffer(limits, 0, new Uint32Array([area.x0, area.y0, Math.max(0, area.x1), Math.max(0, area.y1)]));
  const pass = encoder.beginComputePass(); pass.setPipeline(pipeline);
  pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: viewOf(image) }, { binding: 1, resource: { buffer: box } }, { binding: 2, resource: { buffer: limits } }] }));
  pass.dispatchWorkgroups(Math.ceil(image.width / 8), Math.ceil(image.height / 8)); pass.end();
  encoder.copyBufferToBuffer(box, 0, read, 0, 16);
  return {
    async read() {
      try { await read.mapAsync(GPUMapMode.READ); const [x0, y0, x1, y1] = new Uint32Array(read.getMappedRange().slice(0)); return x1 > x0! ? { x0: x0!, y0: y0!, x1: x1!, y1: y1! } : null; }
      finally { box.destroy(); read.destroy(); limits.destroy(); }
    },
  };
}
