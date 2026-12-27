import { Arena, viewOf } from './arena';
import { createTexture, destroyTexture } from './resources';
import { liveEffects, styleIsActive, type Effect } from '../effects/style';
import type { Layer } from '../core/types';

/**
 * Under / Moved / Over (A + B * below) section cache for constant-cost
 * dragging (Part 8.1 & 8.2).
 *
 * For each layer above the moved set with premultiplied colour `s` and alpha `a`:
 *   Normal:   La = s, Lb = 1 - a
 *   Multiply: La = 0, Lb = 1 - a + s  (when matte is opaque)
 *   Screen:   La = s, Lb = 1 - s      (when matte is opaque)
 *
 * Folded top-to-bottom / bottom-to-top:
 *   A = La + Lb * A
 *   B = Lb * B
 * Final composite:
 *   result = A + B * below
 */

const FOLD_OVER_WGSL = `
struct FoldParams { mode: u32, pad0: u32, pad1: u32, pad2: u32 }
@group(0) @binding(0) var layerTex: texture_2d<f32>;
@group(0) @binding(1) var prevA: texture_2d<f32>;
@group(0) @binding(2) var prevB: texture_2d<f32>;
@group(0) @binding(3) var<uniform> fp: FoldParams;

struct Out {
  @location(0) outA: vec4f,
  @location(1) outB: vec4f,
}

@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fragment(@builtin(position) pos: vec4f) -> Out {
  let ip = vec2i(pos.xy);
  let s = textureLoad(layerTex, ip, 0);
  let a = s.a;
  let A = textureLoad(prevA, ip, 0);
  let B = textureLoad(prevB, ip, 0);
  var La: vec4f;
  var Lb: vec4f;
  if (fp.mode == 1u) {
    // Multiply (opaque backdrop)
    La = vec4f(0.0, 0.0, 0.0, a);
    Lb = vec4f(vec3f(1.0 - a) + s.rgb, 1.0 - a);
  } else if (fp.mode == 2u) {
    // Screen (opaque backdrop)
    La = s;
    Lb = vec4f(vec3f(1.0) - s.rgb, 1.0 - a);
  } else {
    // Normal
    La = s;
    Lb = vec4f(1.0 - a);
  }
  return Out(La + Lb * A, Lb * B);
}
`;

const COMBINE_SECTIONS_WGSL = `
struct CombineParams {
  /** Inverse affine matrix mapping screen pixel -> moved texture pixel. */
  m0: vec4f, // (a, b, c, d)
  m1: vec4f, // (tx, ty, unused, hasMoved)
}
@group(0) @binding(0) var underTex: texture_2d<f32>;
@group(0) @binding(1) var movedTex: texture_2d<f32>;
@group(0) @binding(2) var overATex: texture_2d<f32>;
@group(0) @binding(3) var overBTex: texture_2d<f32>;
@group(0) @binding(4) var samp: sampler;
@group(0) @binding(5) var<uniform> cp: CombineParams;

@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let ip = vec2i(pos.xy);
  let under = textureLoad(underTex, ip, 0);
  var below = under;
  if (cp.m1.w > 0.5) {
    let dims = vec2f(textureDimensions(movedTex));
    let src = vec2f(
      cp.m0.x * pos.x + cp.m0.z * pos.y + cp.m1.x,
      cp.m0.y * pos.x + cp.m0.w * pos.y + cp.m1.y,
    );
    if (src.x >= 0.0 && src.y >= 0.0 && src.x < dims.x && src.y < dims.y) {
      let m = textureSampleLevel(movedTex, samp, src / dims, 0.0);
      below = m + under * (1.0 - m.a);
    }
  }
  let A = textureLoad(overATex, ip, 0);
  let B = textureLoad(overBTex, ip, 0);
  return A + B * below;
}
`;

/**
 * How `layer`, whole on its own transparent buffer, goes over what is below:
 * 0 Normal, 1 Multiply, 2 Screen, or -1 when what is below decides more than that.
 */
export function canFoldOver(layer: Layer, opaqueMatte: boolean): 0 | 1 | 2 | -1 {
  // Not drawn at all, so it changes nothing.
  if (!layer.visible || layer.opacity <= 0) return 0;
  if (layer.kind === 'adjustment') return -1;
  if (styleIsActive(layer.styles)) { if (!liveEffects(layer.styles).every(blendsAlone)) return -1; }
  // Its members blend with what is under the group.
  else if (layer.kind === 'group' && layer.passThrough !== false) return -1;
  if (layer.blend === 'source-over') return 0;
  // Effects around the shape blend with the backdrop by their own mode, not the layer's.
  if (!opaqueMatte || styleIsActive(layer.styles)) return -1;
  return layer.blend === 'multiply' ? 1 : layer.blend === 'screen' ? 2 : -1;
}
/** An effect that looks the same drawn on nothing and laid over: inside the shape, Normal, or black on Multiply. */
function blendsAlone(e: Effect): boolean {
  switch (e.kind) {
    case 'colorOverlay': case 'gradientOverlay': case 'patternOverlay': case 'satin': case 'innerGlow': case 'innerShadow': return true;
    case 'dropShadow': return e.blend === 'source-over' || e.blend === 'multiply' && /^#0{6}$/.test(e.color);
    case 'outerGlow': case 'stroke': return e.blend === 'source-over';
    default: return false;
  }
}

export interface SectionTextures {
  fingerprint: string;
  width: number;
  height: number;
  under: GPUTexture;
  moved: GPUTexture | null;
  overA: GPUTexture;
  overB: GPUTexture;
}

export class SectionCache {
  private current: SectionTextures | null = null;
  private foldPipe: GPURenderPipeline | null = null;
  private combinePipe: GPURenderPipeline | null = null;
  private sampler: GPUSampler | null = null;

  constructor(private device: GPUDevice) {}

  get bytes(): number {
    if (!this.current) return 0;
    const px = this.current.width * this.current.height;
    // rgba16float = 8 bytes/px; 3 or 4 textures
    return px * 8 * (this.current.moved ? 4 : 3);
  }

  get(fingerprint: string): SectionTextures | null {
    return this.current && this.current.fingerprint === fingerprint ? this.current : null;
  }

  set(sections: SectionTextures): void {
    if (this.current && this.current !== sections) this.clear();
    this.current = sections;
  }

  /** Fold one Over layer into `(prevA, prevB)` -> `(nextA, nextB)` in `rgba16float`. */
  foldOver(
    encoder: GPUCommandEncoder,
    arena: Arena,
    layerTex: GPUTexture,
    prevA: GPUTexture,
    prevB: GPUTexture,
    outA: GPUTexture,
    outB: GPUTexture,
    mode: 0 | 1 | 2,
  ): void {
    if (!this.foldPipe) {
      const module = this.device.createShaderModule({ code: FOLD_OVER_WGSL });
      this.foldPipe = this.device.createRenderPipeline({
        layout: 'auto',
        vertex: { module, entryPoint: 'vertex' },
        fragment: { module, entryPoint: 'fragment', targets: [{ format: 'rgba16float' }, { format: 'rgba16float' }] },
      });
    }
    const ubuf = new ArrayBuffer(16);
    new Uint32Array(ubuf)[0] = mode;
    const bg = this.device.createBindGroup({
      layout: this.foldPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: viewOf(layerTex) },
        { binding: 1, resource: viewOf(prevA) },
        { binding: 2, resource: viewOf(prevB) },
        { binding: 3, resource: arena.alloc(new Uint8Array(ubuf)) },
      ],
    });
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        { view: viewOf(outA), loadOp: 'clear', storeOp: 'store' },
        { view: viewOf(outB), loadOp: 'clear', storeOp: 'store' },
      ],
    });
    pass.setPipeline(this.foldPipe);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  /** Compose `Under + Moved(invMatrix) + Over(A, B)` in one constant-cost GPU pass. */
  combine(
    encoder: GPUCommandEncoder,
    arena: Arena,
    sections: SectionTextures,
    invMatrix: readonly [number, number, number, number, number, number],
    out: GPUTexture,
  ): void {
    if (!this.combinePipe) {
      const module = this.device.createShaderModule({ code: COMBINE_SECTIONS_WGSL });
      this.combinePipe = this.device.createRenderPipeline({
        layout: 'auto',
        vertex: { module, entryPoint: 'vertex' },
        fragment: { module, entryPoint: 'fragment', targets: [{ format: out.format }] },
      });
      this.sampler = this.device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    }
    const ubuf = new ArrayBuffer(32);
    new Float32Array(ubuf).set([
      invMatrix[0], invMatrix[1], invMatrix[2], invMatrix[3],
      invMatrix[4], invMatrix[5], 1, sections.moved ? 1 : 0,
    ]);
    const bg = this.device.createBindGroup({
      layout: this.combinePipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: viewOf(sections.under) },
        { binding: 1, resource: viewOf(sections.moved ?? sections.under) },
        { binding: 2, resource: viewOf(sections.overA) },
        { binding: 3, resource: viewOf(sections.overB) },
        { binding: 4, resource: this.sampler! },
        { binding: 5, resource: arena.alloc(new Uint8Array(ubuf)) },
      ],
    });
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(out), loadOp: 'clear', storeOp: 'store' }] });
    pass.setPipeline(this.combinePipe);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  allocFloatTexture(width: number, height: number): GPUTexture {
    return createTexture(this.device, {
      size: [width, height],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
    });
  }

  clear(): void {
    if (!this.current) return;
    destroyTexture(this.current.under);
    destroyTexture(this.current.moved);
    destroyTexture(this.current.overA);
    destroyTexture(this.current.overB);
    this.current = null;
  }

  destroy(): void {
    this.clear();
    this.foldPipe = null;
    this.combinePipe = null;
    this.sampler = null;
  }
}
