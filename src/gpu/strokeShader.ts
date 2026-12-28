import { Arena, viewOf } from './arena';
import { createTexture, destroyTexture } from './resources';

const STROKE_WGSL = `
struct StrokeParams {
  color: vec4f,       // straight RGBA 0..1
  opacity: f32,
  erase: u32,         // 0 = source-over, 1 = destination-out
  gridScale: f32,
  pad0: f32,
  gridOrigin: vec2f,  // document coords of grid (0, 0)
  layerOrigin: vec2f, // document coords of layer (0, 0)
  invLayerScale: vec2f,
  pad1: vec2f,
}
@group(0) @binding(0) var layerTex: texture_2d<f32>;
@group(0) @binding(1) var covTex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> sp: StrokeParams;

@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let ip = vec2i(pos.xy);
  let dst = textureLoad(layerTex, ip, 0);
  let dims = vec2i(textureDimensions(covTex));
  let docPos = sp.gridOrigin + pos.xy / sp.gridScale;
  let layerPos = (docPos - sp.layerOrigin) * sp.invLayerScale;
  let cp = vec2i(floor(layerPos));
  if (cp.x < 0 || cp.y < 0 || cp.x >= dims.x || cp.y >= dims.y) { return dst; }
  let cov = textureLoad(covTex, cp, 0).r * sp.opacity * sp.color.a;
  if (cov <= 0.0) { return dst; }
  if (sp.erase != 0u) {
    return dst * (1.0 - cov);
  }
  let src = vec4f(sp.color.rgb * cov, cov);
  return src + dst * (1.0 - cov);
}
`;

/**
 * GPU live stroke coverage texture and shader (Part 8.3 `strokeShader`).
 *
 * Receives only the dirty sub-rectangle of 8-bit coverage bytes per frame,
 * uploads it with `writeTexture`, and blends directly on the GPU without
 * building per-tile canvases or ImageBitmaps.
 */
export class StrokeShader {
  private covTex: GPUTexture | null = null;
  private width = 0;
  private height = 0;
  private pipeline: GPURenderPipeline | null = null;
  /** Optional deferred texture retirement so in-flight frames never read a destroyed coverage texture. */
  retire: ((t: GPUTexture) => void) | null = null;

  constructor(private device: GPUDevice) {}

  private retireTex(tex: GPUTexture | null): void {
    if (!tex) return;
    if (this.retire) this.retire(tex);
    else void this.device.queue.onSubmittedWorkDone().then(() => destroyTexture(tex));
  }

  get bytes(): number {
    return this.covTex ? this.width * this.height : 0;
  }

  ensureTexture(width: number, height: number): GPUTexture {
    if (this.covTex && this.width === width && this.height === height) return this.covTex;
    this.retireTex(this.covTex);
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.covTex = createTexture(this.device, {
      size: [this.width, this.height],
      format: 'r8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    return this.covTex;
  }

  /** Upload only the newly dirty rectangle of 1-byte-per-pixel coverage. */
  uploadDirty(x: number, y: number, w: number, h: number, bytes: Uint8Array): void {
    if (!this.covTex || w <= 0 || h <= 0) return;
    // WebGPU writeTexture requires bytesPerRow to be a multiple of 256.
    const rowStride = Math.ceil(w / 256) * 256;
    let data = bytes;
    if (rowStride !== w) {
      data = new Uint8Array(rowStride * h);
      for (let r = 0; r < h; r++) data.set(bytes.subarray(r * w, r * w + w), r * rowStride);
    }
    this.device.queue.writeTexture(
      { texture: this.covTex, origin: [x, y, 0] },
      data as Uint8Array<ArrayBuffer>,
      { bytesPerRow: rowStride, rowsPerImage: h },
      [w, h],
    );
  }

  /** Combine `layerTex` with the live stroke coverage texture into `out`. */
  composite(
    encoder: GPUCommandEncoder,
    arena: Arena,
    layerTex: GPUTexture,
    out: GPUTexture,
    colorRgba: readonly [number, number, number, number],
    opacity: number,
    erase: boolean,
    gridOriginX: number,
    gridOriginY: number,
    gridScale: number,
    layerOriginX: number,
    layerOriginY: number,
    layerScaleX = 1,
    layerScaleY = 1,
    scissor?: (p: GPURenderPassEncoder) => void,
  ): void {
    if (!this.covTex) return;
    if (!this.pipeline) {
      const module = this.device.createShaderModule({ code: STROKE_WGSL });
      this.pipeline = this.device.createRenderPipeline({
        layout: 'auto',
        vertex: { module, entryPoint: 'vertex' },
        fragment: { module, entryPoint: 'fragment', targets: [{ format: out.format }] },
      });
    }
    const ubuf = new ArrayBuffer(64);
    const f32 = new Float32Array(ubuf);
    const u32 = new Uint32Array(ubuf);
    f32.set([colorRgba[0], colorRgba[1], colorRgba[2], colorRgba[3], opacity]);
    u32[5] = erase ? 1 : 0;
    f32[6] = gridScale;
    f32[7] = 0;
    f32[8] = gridOriginX;
    f32[9] = gridOriginY;
    f32[10] = layerOriginX;
    f32[11] = layerOriginY;
    f32[12] = 1 / Math.max(1e-6, layerScaleX);
    f32[13] = 1 / Math.max(1e-6, layerScaleY);
    f32[14] = 0;
    f32[15] = 0;

    const bg = this.device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: viewOf(layerTex) },
        { binding: 1, resource: viewOf(this.covTex) },
        { binding: 2, resource: arena.alloc(new Uint8Array(ubuf)) },
      ],
    });
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(out), loadOp: 'clear', storeOp: 'store' }] });
    scissor?.(pass);
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  clear(): void {
    this.retireTex(this.covTex);
    this.covTex = null;
    this.width = 0;
    this.height = 0;
  }

  destroy(): void {
    this.clear();
    this.pipeline = null;
  }
}
