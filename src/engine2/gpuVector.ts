/**
 * Leap 5: GPU-native resolution-independent vector & shape compute renderer.
 *
 * Evaluates analytic SDFs for rounded rects, ellipses/circles, capsules,
 * diamonds, and quadratic Bezier curves directly on the GPU at screen pixel
 * resolution (crisp at 3200% zoom with zero raster tile storage).
 */

export const VEC_RECT = 0;
export const VEC_ELLIPSE = 1;
export const VEC_CAPSULE = 2;
export const VEC_DIAMOND = 3;
export const VEC_QUAD_CURVE = 4;

export interface GpuVectorPrimitive {
  kind: number;
  /** For shapes: center (x,y), halfSize (hw,hh), cornerRadius, rotation. For quad curves: p0(x,y), p1(hw,hh), p2(cornerRadius,rotation). */
  p0x: number;
  p0y: number;
  p1x: number;
  p1y: number;
  p2x: number;
  p2y: number;
  strokeWidth: number;
  fillRgba: [number, number, number, number];
  strokeRgba: [number, number, number, number];
}

const GPU_VECTOR_WGSL = /* wgsl */ `
struct VecPrim {
  p0: vec2f,
  p1: vec2f,
  p2: vec2f,
  kind: u32,
  strokeWidth: f32,
  fill: vec4f,
  stroke: vec4f,
};

struct VecUniform {
  origin: vec2f,
  viewScale: f32,
  count: u32,
  dims: vec2u,
  _p0: u32,
  _p1: u32,
};

@group(0) @binding(0) var<storage, read> prims: array<VecPrim>;
@group(0) @binding(1) var dstTex: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var<uniform> u: VecUniform;

fn sdRoundedBox(p: vec2f, b: vec2f, r: f32) -> f32 {
  let rr = min(r, min(b.x, b.y));
  let q = abs(p) - b + vec2f(rr);
  return min(max(q.x, q.y), 0.0) + length(max(q, vec2f(0.0))) - rr;
}

fn sdEllipseApprox(p: vec2f, ab: vec2f) -> f32 {
  let k0 = length(p / max(ab, vec2f(1e-4)));
  let k1 = length(p / max(ab * ab, vec2f(1e-6)));
  return k0 * (k0 - 1.0) / max(k1, 1e-6);
}

fn sdSegment(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  let pa = p - a;
  let ba = b - a;
  let h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return length(pa - ba * h);
}

fn sdQuadBezierApprox(p: vec2f, a: vec2f, b: vec2f, c: vec2f) -> f32 {
  // 8-segment piecewise linear evaluation for analytic stroke AA in constant time.
  var d = 1e9;
  var prev = a;
  for (var i = 1; i <= 8; i++) {
    let t = f32(i) / 8.0;
    let it = 1.0 - t;
    let cur = it * it * a + 2.0 * it * t * b + t * t * c;
    d = min(d, sdSegment(p, prev, cur));
    prev = cur;
  }
  return d;
}

fn overPremul(dst: vec4f, src: vec4f, cov: f32) -> vec4f {
  let a = clamp(src.a * cov, 0.0, 1.0);
  return vec4f(src.rgb * a + dst.rgb * (1.0 - a), a + dst.a * (1.0 - a));
}

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= u.dims.x || gid.y >= u.dims.y) { return; }
  let doc = u.origin + (vec2f(gid.xy) + vec2f(0.5)) / u.viewScale;
  let aa = 0.75 / max(u.viewScale, 1e-4);
  var acc = vec4f(0.0);

  for (var i = 0u; i < u.count; i++) {
    let pr = prims[i];
    if (pr.kind == 4u) {
      let d = sdQuadBezierApprox(doc, pr.p0, pr.p1, pr.p2) - pr.strokeWidth * 0.5;
      let cov = 1.0 - smoothstep(-aa, aa, d);
      if (cov > 0.0) { acc = overPremul(acc, pr.stroke, cov); }
      continue;
    }

    let rel = doc - pr.p0;
    let co = cos(pr.p2.y);
    let si = sin(pr.p2.y);
    let lp = vec2f(rel.x * co + rel.y * si, -rel.x * si + rel.y * co);
    var d = 1e9;
    if (pr.kind == 0u) {
      d = sdRoundedBox(lp, pr.p1, pr.p2.x);
    } else if (pr.kind == 1u) {
      d = sdEllipseApprox(lp, pr.p1);
    } else if (pr.kind == 2u) {
      d = sdRoundedBox(lp, pr.p1, min(pr.p1.x, pr.p1.y));
    } else {
      // Diamond (L1 norm scaled by half-axes).
      let q = abs(lp) / max(pr.p1, vec2f(1e-4));
      d = (q.x + q.y - 1.0) * min(pr.p1.x, pr.p1.y) * 0.7071;
    }

    if (pr.fill.a > 0.0) {
      let fcov = 1.0 - smoothstep(-aa, aa, d);
      if (fcov > 0.0) { acc = overPremul(acc, pr.fill, fcov); }
    }
    if (pr.strokeWidth > 0.0 && pr.stroke.a > 0.0) {
      let scov = 1.0 - smoothstep(pr.strokeWidth * 0.5 - aa, pr.strokeWidth * 0.5 + aa, abs(d));
      if (scov > 0.0) { acc = overPremul(acc, pr.stroke, scov); }
    }
  }

  textureStore(dstTex, vec2i(gid.xy), clamp(acc, vec4f(0.0), vec4f(1.0)));
}
`;

export class Engine2GpuVectorRenderer {
  private pipeline: GPUComputePipeline | null = null;
  private uniformBuf: GPUBuffer | null = null;

  constructor(private readonly device: GPUDevice) {}

  private getPipeline(): GPUComputePipeline {
    if (!this.pipeline) {
      this.pipeline = this.device.createComputePipeline({
        layout: 'auto',
        compute: { module: this.device.createShaderModule({ code: GPU_VECTOR_WGSL }), entryPoint: 'main' },
      });
      this.uniformBuf = this.device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    }
    return this.pipeline;
  }

  render(
    encoder: GPUCommandEncoder,
    dstTex: GPUTexture,
    view: { x: number; y: number; scale: number },
    prims: readonly GpuVectorPrimitive[],
  ): void {
    if (!prims.length) return;
    const pipe = this.getPipeline();
    const strideFloats = 16; // 64 bytes per VecPrim
    const raw = new ArrayBuffer(prims.length * 64);
    const f32 = new Float32Array(raw);
    const u32 = new Uint32Array(raw);
    for (let i = 0; i < prims.length; i++) {
      const p = prims[i]!;
      const o = i * strideFloats;
      f32[o] = p.p0x; f32[o + 1] = p.p0y;
      f32[o + 2] = p.p1x; f32[o + 3] = p.p1y;
      f32[o + 4] = p.p2x; f32[o + 5] = p.p2y;
      u32[o + 6] = p.kind; f32[o + 7] = p.strokeWidth;
      f32[o + 8] = p.fillRgba[0]; f32[o + 9] = p.fillRgba[1]; f32[o + 10] = p.fillRgba[2]; f32[o + 11] = p.fillRgba[3];
      f32[o + 12] = p.strokeRgba[0]; f32[o + 13] = p.strokeRgba[1]; f32[o + 14] = p.strokeRgba[2]; f32[o + 15] = p.strokeRgba[3];
    }

    const primBuf = this.device.createBuffer({ size: raw.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.device.queue.writeBuffer(primBuf, 0, raw);

    const uRaw = new ArrayBuffer(32);
    new Float32Array(uRaw, 0, 3).set([view.x, view.y, view.scale]);
    new Uint32Array(uRaw, 12, 5).set([prims.length, dstTex.width, dstTex.height, 0, 0]);
    this.device.queue.writeBuffer(this.uniformBuf!, 0, uRaw);

    const pass = encoder.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: primBuf } },
          { binding: 1, resource: dstTex.createView() },
          { binding: 2, resource: { buffer: this.uniformBuf! } },
        ],
      }),
    );
    pass.dispatchWorkgroups(Math.ceil(dstTex.width / 16), Math.ceil(dstTex.height / 16), 1);
    pass.end();

    this.retired.push(() => primBuf.destroy());
  }

  private retired: (() => void)[] = [];

  /** Destroy staging buffers recorded by previous submitted frames. */
  flushRetired(): void {
    for (const fn of this.retired.splice(0)) fn();
  }

  dispose(): void {
    this.flushRetired();
    this.uniformBuf?.destroy();
    this.uniformBuf = null;
    this.pipeline = null;
  }
}
