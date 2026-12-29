import blend from './blend.wgsl?raw';
import { Arena, viewOf } from './arena';
import { acquirePooledTexture, releasePooledTexture } from './resources';
import { BLEND_MODES, type Layer } from '../core/types';
import type { Tile, TiledSurface } from '../core/tiles/surface';
import { levelForScale, type MiniLevel, type Pages } from './pages';
import { boundsOf, maxScaleOf, placementOf, type Affine } from '../core/transform';
import { invert } from '../core/turn';
import { intersect, rect, type Rect } from '../core/rect';
import { flag } from '../core/flags';

/** 4.1: Shared GPU drag transform applied per-instance via bit 27 of RectLayer.mode. */
export interface LiveDragTransform {
  ids: ReadonlySet<number>;
  matrix: Affine;
}

export function transformRectByAffine(r: Rect, m: Affine): Rect {
  const [a, b, c, d, tx, ty] = m;
  const x0 = r.x, y0 = r.y, x1 = r.x + r.w, y1 = r.y + r.h;
  const p0x = a * x0 + c * y0 + tx, p0y = b * x0 + d * y0 + ty;
  const p1x = a * x1 + c * y0 + tx, p1y = b * x1 + d * y0 + ty;
  const p2x = a * x0 + c * y1 + tx, p2y = b * x0 + d * y1 + ty;
  const p3x = a * x1 + c * y1 + tx, p3y = b * x1 + d * y1 + ty;
  const minX = Math.min(p0x, p1x, p2x, p3x), minY = Math.min(p0y, p1y, p2y, p3y);
  const maxX = Math.max(p0x, p1x, p2x, p3x), maxY = Math.max(p0y, p1y, p2y, p3y);
  return rect(minX, minY, maxX - minX, maxY - minY);
}

/** The largest enlargement `m` gives: what picks the tile level of a dragged layer. */
export function dragScaleOf(m: Affine): number {
  return Math.max(Math.hypot(m[0], m[1]), Math.hypot(m[2], m[3]));
}

export function invertAffineRect(r: Rect, m: Affine): Rect {
  const [a, b, c, d, tx, ty] = m;
  const det = a * d - b * c;
  if (Math.abs(det) <= 1e-9) return r;
  const ia = d / det, ib = -b / det, ic = -c / det, id = a / det;
  const itx = -(ia * tx + ic * ty), ity = -(ib * tx + id * ty);
  return transformRectByAffine(r, [ia, ib, ic, id, itx, ity]);
}

/**
 * Instanced hardware-blended rectangle compositor (1.1, 1.2, 1.3).
 *
 * - Draws each plain layer as a tight screen-space quad (6 vertices per instance)
 *   directly into the target texture using GPU hardware blending for Normal,
 *   Screen, and (over opaque backdrops) Multiply — zero backdrop reads, zero
 *   ping-pong textures, and hundreds of layers in a single render pass.
 * - Also draws cached NodeImage planes as tight hardware-blended quads (placeRect).
 * - For difficult blend modes (Overlay, Hue, Difference, etc.), copies only the
 *   layer's bounding rectangle from the target and shades only that rectangle;
 *   non-overlapping difficult-blend layers share one copy.
 */

const HW_BLEND_STATES: Record<'normal' | 'screen' | 'multiply', GPUBlendState> = {
  normal: {
    color: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
  },
  screen: {
    color: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src' },
    alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
  },
  multiply: {
    // Fragment outputs vec4f(1 - s.a + s.rgb, 1.0); hardware multiplies with opaque dst.
    color: { operation: 'add', srcFactor: 'dst', dstFactor: 'zero' },
    alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
  },
};

// 28 u32/f32 fields = 112 bytes per RectLayer (16-byte aligned for vec4f)
const RECT_LAYER_STRIDE = 28;

const rectLayerCommon = `
struct RectLayer {
  bounds: vec4f,      // (x0, y0, x1, y1) in target pixels
  position: vec2f,    // layer (x, y) in doc space
  scale: f32,         // maxScaleOf(layer)
  alpha: f32,         // opacity
  dims: vec2u,        // body surface (w, h)
  cols: u32,          // body surface cols
  mode: u32,          // low 8: blend mode, bit 8-9: hwMode (0=normal,1=screen,2=multiply), bit 28: aa4, bit 29-30: lvl, bit 31: crispTexel
  offset: u32,        // body page table offset
  size: u32,          // body page table size (power of 2)
  fill: u32,          // body fill rgba8
  maskEnabled: u32,   // 0 or 1
  maskDims: vec2u,    // mask surface (w, h)
  maskCols: u32,      // mask surface cols
  maskOffset: u32,    // mask page table offset
  maskSize: u32,      // mask page table size
  maskFill: u32,      // mask fill rgba8
  plane: vec2f,       // (scaleX, scaleY) when rotated/stretched, else (0,0)
  turn: vec2f,        // (cos, sin)
  copyOrigin: vec2i,  // for copy-blend pass: origin of copied rect in target pixels
}
struct View {
  origin: vec2f,
  scale: f32,
  snap: u32,
  targetSize: vec2f,
  hasDrag: u32,
  pad0: u32,
  dragInv: vec4f,
  dragT: vec2f,
  pad1: vec2f,
}
struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) inst: u32,
}
fn quadCorner(vid: u32) -> vec2f {
  // 2 triangles covering [0,1]x[0,1]: (0,0),(1,0),(0,1), (1,0),(1,1),(0,1)
  switch vid {
    case 0u: { return vec2f(0.0, 0.0); }
    case 1u: { return vec2f(1.0, 0.0); }
    case 2u: { return vec2f(0.0, 1.0); }
    case 3u: { return vec2f(1.0, 0.0); }
    case 4u: { return vec2f(1.0, 1.0); }
    default: { return vec2f(0.0, 1.0); }
  }
}
`;

const hwRectShader = `${rectLayerCommon}
@group(0) @binding(0) var atlas: texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read> layers: array<RectLayer>;
@group(0) @binding(2) var<storage, read> pages: array<vec2u>;
@group(0) @binding(3) var<uniform> view: View;

@vertex fn vertex(@builtin(vertex_index) vid: u32, @builtin(instance_index) inst: u32) -> VsOut {
  let l = layers[inst];
  let uv = quadCorner(vid);
  let px = mix(l.bounds.xy, l.bounds.zw, uv);
  let ndc = vec2f(px.x / view.targetSize.x * 2.0 - 1.0, 1.0 - px.y / view.targetSize.y * 2.0);
  return VsOut(vec4f(ndc, 0.0, 1.0), inst);
}

fn sampleTile(q: vec2i, l: RectLayer, mask: bool, lvl: u32) -> vec4f {
  let dims = select(l.dims, l.maskDims, mask);
  let f = select(1u, select(4u, 16u, lvl == 2u), lvl > 0u);
  let ldims = (dims + vec2u(f - 1u)) / f;
  if (any(q < vec2i(0)) || any(q >= vec2i(ldims))) { return vec4f(0.0); }
  let cols = select(l.cols, l.maskCols, mask);
  let offset = select(l.offset, l.maskOffset, mask);
  let size = select(l.size, l.maskSize, mask);
  let cell = 256u / f;
  let xy = vec2u(q) / cell;
  let key = xy.y * cols + xy.x + 1u;
  var slot = (key * 2654435761u) & (size - 1u);
  for (var i = 0u; i < size; i++) {
    let e = pages[offset + slot];
    if (e.x == key) {
      let enc = e.y - 1u;
      let slvl = enc >> 30u;
      let sub = (enc >> 22u) & 255u;
      let p = enc & 0x3fffffu;
      let sg = select(1u, select(4u, 16u, slvl == 2u), slvl > 0u);
      let sc = 256u / sg;
      let so = vec2i(i32(sub % sg), i32(sub / sg)) * i32(sc);
      let local = (q % i32(cell)) * i32(f) / i32(sg);
      return textureLoad(atlas, local + so + vec2i(i32(p % 2u), i32((p / 2u) % 2u)) * 256, i32(p / 4u), 0);
    }
    if (e.x == 0u) { break; }
    slot = (slot + 1u) & (size - 1u);
  }
  let c = unpack4x8unorm(select(l.fill, l.maskFill, mask));
  return vec4f(c.rgb * c.a, c.a);
}

fn sampleBilinear(q0: vec2f, l: RectLayer, mask: bool, lvl: u32) -> vec4f {
  let fl = select(1.0, select(4.0, 16.0, lvl == 2u), lvl > 0u);
  let ql = (q0 + vec2f(0.5)) / fl - vec2f(0.5);
  let a = vec2i(floor(ql));
  let f = fract(ql);
  return mix(
    mix(sampleTile(a, l, mask, lvl), sampleTile(a + vec2i(1, 0), l, mask, lvl), f.x),
    mix(sampleTile(a + vec2i(0, 1), l, mask, lvl), sampleTile(a + vec2i(1, 1), l, mask, lvl), f.x),
    f.y
  );
}

fn sampleLayer(q0: vec2f, l: RectLayer, mask: bool, lvl: u32, aa4: bool, texel: bool) -> vec4f {
  var q = q0;
  if (texel && lvl == 0u) { q = floor(q0 + vec2f(0.5)); }
  if (lvl == 0u && aa4) {
    let d = 0.25 / max(0.01, view.scale * l.scale);
    return (
      sampleBilinear(q + vec2f(-d, -d), l, mask, 0u) +
      sampleBilinear(q + vec2f(d, -d), l, mask, 0u) +
      sampleBilinear(q + vec2f(-d, d), l, mask, 0u) +
      sampleBilinear(q + vec2f(d, d), l, mask, 0u)
    ) * 0.25;
  }
  return sampleBilinear(q, l, mask, lvl);
}

@fragment fn fragment(in: VsOut) -> @location(0) vec4f {
  let l = layers[in.inst];
  let texel = (l.mode >> 31u) == 1u;
  let lvl = (l.mode >> 29u) & 3u;
  let aa4 = ((l.mode >> 28u) & 1u) == 1u;
  let hwMode = (l.mode >> 8u) & 3u;
  var at = view.origin + in.pos.xy / view.scale;
  if (view.snap == 1u && view.scale > 1.0 && !texel) { at = floor(at) + vec2f(0.5); }
  if (((l.mode >> 27u) & 1u) == 1u && view.hasDrag != 0u) {
    let dd = at - view.dragT;
    at = vec2f(view.dragInv.x * dd.x + view.dragInv.z * dd.y, view.dragInv.y * dd.x + view.dragInv.w * dd.y);
  }
  let d = at - l.position;
  var q = d / l.scale - vec2f(0.5);
  if (l.plane.x != 0.0) {
    let e = vec2f(l.turn.x * d.x + l.turn.y * d.y, -l.turn.y * d.x + l.turn.x * d.y);
    q = e / l.plane - vec2f(0.5);
  }
  let color = sampleLayer(q, l, false, lvl, aa4, texel);
  let mask = select(1.0, sampleLayer(q, l, true, lvl, aa4, texel).a, l.maskEnabled != 0u);
  let s = color * (l.alpha * mask);
  if (hwMode == 2u) {
    // Multiply over opaque backdrop: dst * (1 - s.a + s.rgb)
    return vec4f(vec3f(1.0 - s.a) + s.rgb, 1.0);
  }
  return s;
}
`;

const copyRectShader = `${blend}
${rectLayerCommon}
@group(0) @binding(0) var backdropCopy: texture_2d<f32>;
@group(0) @binding(1) var atlas: texture_2d_array<f32>;
@group(0) @binding(2) var<storage, read> layers: array<RectLayer>;
@group(0) @binding(3) var<storage, read> pages: array<vec2u>;
@group(0) @binding(4) var<uniform> view: View;

@vertex fn vertex(@builtin(vertex_index) vid: u32, @builtin(instance_index) inst: u32) -> VsOut {
  let l = layers[inst];
  let uv = quadCorner(vid);
  let px = mix(l.bounds.xy, l.bounds.zw, uv);
  let ndc = vec2f(px.x / view.targetSize.x * 2.0 - 1.0, 1.0 - px.y / view.targetSize.y * 2.0);
  return VsOut(vec4f(ndc, 0.0, 1.0), inst);
}

fn sampleTile(q: vec2i, l: RectLayer, mask: bool, lvl: u32) -> vec4f {
  let dims = select(l.dims, l.maskDims, mask);
  let f = select(1u, select(4u, 16u, lvl == 2u), lvl > 0u);
  let ldims = (dims + vec2u(f - 1u)) / f;
  if (any(q < vec2i(0)) || any(q >= vec2i(ldims))) { return vec4f(0.0); }
  let cols = select(l.cols, l.maskCols, mask);
  let offset = select(l.offset, l.maskOffset, mask);
  let size = select(l.size, l.maskSize, mask);
  let cell = 256u / f;
  let xy = vec2u(q) / cell;
  let key = xy.y * cols + xy.x + 1u;
  var slot = (key * 2654435761u) & (size - 1u);
  for (var i = 0u; i < size; i++) {
    let e = pages[offset + slot];
    if (e.x == key) {
      let enc = e.y - 1u;
      let slvl = enc >> 30u;
      let sub = (enc >> 22u) & 255u;
      let p = enc & 0x3fffffu;
      let sg = select(1u, select(4u, 16u, slvl == 2u), slvl > 0u);
      let sc = 256u / sg;
      let so = vec2i(i32(sub % sg), i32(sub / sg)) * i32(sc);
      let local = (q % i32(cell)) * i32(f) / i32(sg);
      return textureLoad(atlas, local + so + vec2i(i32(p % 2u), i32((p / 2u) % 2u)) * 256, i32(p / 4u), 0);
    }
    if (e.x == 0u) { break; }
    slot = (slot + 1u) & (size - 1u);
  }
  let c = unpack4x8unorm(select(l.fill, l.maskFill, mask));
  return vec4f(c.rgb * c.a, c.a);
}

fn sampleBilinear(q0: vec2f, l: RectLayer, mask: bool, lvl: u32) -> vec4f {
  let fl = select(1.0, select(4.0, 16.0, lvl == 2u), lvl > 0u);
  let ql = (q0 + vec2f(0.5)) / fl - vec2f(0.5);
  let a = vec2i(floor(ql));
  let f = fract(ql);
  return mix(
    mix(sampleTile(a, l, mask, lvl), sampleTile(a + vec2i(1, 0), l, mask, lvl), f.x),
    mix(sampleTile(a + vec2i(0, 1), l, mask, lvl), sampleTile(a + vec2i(1, 1), l, mask, lvl), f.x),
    f.y
  );
}

fn sampleLayer(q0: vec2f, l: RectLayer, mask: bool, lvl: u32, aa4: bool, texel: bool) -> vec4f {
  var q = q0;
  if (texel && lvl == 0u) { q = floor(q0 + vec2f(0.5)); }
  if (lvl == 0u && aa4) {
    let d = 0.25 / max(0.01, view.scale * l.scale);
    return (
      sampleBilinear(q + vec2f(-d, -d), l, mask, 0u) +
      sampleBilinear(q + vec2f(d, -d), l, mask, 0u) +
      sampleBilinear(q + vec2f(-d, d), l, mask, 0u) +
      sampleBilinear(q + vec2f(d, d), l, mask, 0u)
    ) * 0.25;
  }
  return sampleBilinear(q, l, mask, lvl);
}

@fragment fn fragment(in: VsOut) -> @location(0) vec4f {
  let l = layers[in.inst];
  let texel = (l.mode >> 31u) == 1u;
  let lvl = (l.mode >> 29u) & 3u;
  let aa4 = ((l.mode >> 28u) & 1u) == 1u;
  let mode = l.mode & 0xffu;
  let b = textureLoad(backdropCopy, vec2i(in.pos.xy) - l.copyOrigin, 0);
  var at = view.origin + in.pos.xy / view.scale;
  if (view.snap == 1u && view.scale > 1.0 && !texel) { at = floor(at) + vec2f(0.5); }
  if (((l.mode >> 27u) & 1u) == 1u && view.hasDrag != 0u) {
    let dd = at - view.dragT;
    at = vec2f(view.dragInv.x * dd.x + view.dragInv.z * dd.y, view.dragInv.y * dd.x + view.dragInv.w * dd.y);
  }
  let d = at - l.position;
  var q = d / l.scale - vec2f(0.5);
  if (l.plane.x != 0.0) {
    let e = vec2f(l.turn.x * d.x + l.turn.y * d.y, -l.turn.y * d.x + l.turn.x * d.y);
    q = e / l.plane - vec2f(0.5);
  }
  let color = sampleLayer(q, l, false, lvl, aa4, texel);
  let mask = select(1.0, sampleLayer(q, l, true, lvl, aa4, texel).a, l.maskEnabled != 0u);
  return over(b, color * (l.alpha * mask), mode);
}
`;

/** What a picture of `w` x `h` at `frame` covers once it is turned. */
function placedBox(frame: [number, number], w: number, h: number, turn: Affine | undefined): Rect {
  if (!turn) return { x: frame[0], y: frame[1], w, h };
  const xs: number[] = [], ys: number[] = [];
  for (const [x, y] of [[frame[0], frame[1]], [frame[0] + w, frame[1]], [frame[0], frame[1] + h], [frame[0] + w, frame[1] + h]] as const) { xs.push(turn[0] * x + turn[2] * y + turn[4]); ys.push(turn[1] * x + turn[3] * y + turn[5]); }
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}
/** `turn` and `shift` of the placing shaders: a turn undone, nothing without one. */
export function setTurn(into: Float32Array, at: number, turn: Affine | undefined): void {
  const back = turn && invert(turn);
  into.set(back ? [back[0], back[1], back[2], back[3], back[4], back[5]] : [1, 0, 0, 1, 0, 0], at);
}

// Hardware-blended NodeImage plane placement (tight quad, no backdrop read)
const hwPlaceShader = `
struct PlaceParams {
  bounds: vec4f,    // (x0, y0, x1, y1) in target pixels
  origin: vec2f,    // grid.x, grid.y
  vs: f32,          // grid.scale
  alpha: f32,
  frame: vec2f,     // image.x, image.y
  sx: f32,          // image.scale
  sy: f32,          // image.scaleY
  targetSize: vec2f,
  hwMode: u32,      // 0=normal, 1=screen, 2=multiply
  snap: u32,
  turn: vec4f,      // from the document to where the picture was drawn (NodeImage.turn, undone)
  shift: vec4f,
}
@group(0) @binding(0) var plane: texture_2d<f32>;
@group(0) @binding(1) var<uniform> p: PlaceParams;

@vertex fn vertex(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
  var uv = vec2f(0.0);
  switch vid {
    case 0u: { uv = vec2f(0.0, 0.0); }
    case 1u: { uv = vec2f(1.0, 0.0); }
    case 2u: { uv = vec2f(0.0, 1.0); }
    case 3u: { uv = vec2f(1.0, 0.0); }
    case 4u: { uv = vec2f(1.0, 1.0); }
    default: { uv = vec2f(0.0, 1.0); }
  }
  let px = mix(p.bounds.xy, p.bounds.zw, uv);
  let ndc = vec2f(px.x / p.targetSize.x * 2.0 - 1.0, 1.0 - px.y / p.targetSize.y * 2.0);
  return vec4f(ndc, 0.0, 1.0);
}

fn texel(q: vec2i) -> vec4f {
  let n = vec2i(textureDimensions(plane));
  if (any(q < vec2i(0)) || any(q >= n)) { return vec4f(0.0); }
  return textureLoad(plane, q, 0);
}

@fragment fn fragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  var d = p.origin + pos.xy / p.vs;
  if (p.snap == 1u && p.vs > 1.0) { d = floor(d) + vec2f(0.5); }
  d = p.turn.xy * d.x + p.turn.zw * d.y + p.shift.xy;
  let f = (d - p.frame) / vec2f(p.sx, p.sy) - vec2f(0.5);
  let a = vec2i(floor(f));
  let t = fract(f);
  let s = mix(
    mix(texel(a), texel(a + vec2i(1, 0)), t.x),
    mix(texel(a + vec2i(0, 1)), texel(a + vec2i(1, 1)), t.x),
    t.y
  ) * p.alpha;
  if (p.hwMode == 2u) {
    return vec4f(vec3f(1.0 - s.a) + s.rgb, 1.0);
  }
  return s;
}
`;

interface RectPipelines {
  hwLayout: GPUBindGroupLayout;
  hwNormal: GPURenderPipeline;
  hwScreen: GPURenderPipeline;
  hwMultiply: GPURenderPipeline;
  copyPipe: GPURenderPipeline;
  placeLayout: GPUBindGroupLayout;
  placeNormal: GPURenderPipeline;
  placeScreen: GPURenderPipeline;
  placeMultiply: GPURenderPipeline;
}

const pipelineCache = new WeakMap<GPUDevice, Map<GPUTextureFormat, RectPipelines>>();

function getPipelines(device: GPUDevice, format: GPUTextureFormat): RectPipelines {
  let byFormat = pipelineCache.get(device);
  if (!byFormat) pipelineCache.set(device, byFormat = new Map());
  let found = byFormat.get(format);
  if (found) return found;

  const hwLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array', sampleType: 'unfilterable-float' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  });
  const hwPL = device.createPipelineLayout({ bindGroupLayouts: [hwLayout] });
  const hwMod = device.createShaderModule({ code: hwRectShader });
  const mkHw = (mode: 'normal' | 'screen' | 'multiply') => device.createRenderPipeline({
    layout: hwPL,
    vertex: { module: hwMod, entryPoint: 'vertex' },
    fragment: { module: hwMod, entryPoint: 'fragment', targets: [{ format, blend: HW_BLEND_STATES[mode] }] },
  });

  const copyMod = device.createShaderModule({ code: copyRectShader });
  const copyPipe = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: copyMod, entryPoint: 'vertex' },
    fragment: { module: copyMod, entryPoint: 'fragment', targets: [{ format }] },
  });

  const placeLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  });
  const placePL = device.createPipelineLayout({ bindGroupLayouts: [placeLayout] });
  const placeMod = device.createShaderModule({ code: hwPlaceShader });
  const mkPlace = (mode: 'normal' | 'screen' | 'multiply') => device.createRenderPipeline({
    layout: placePL,
    vertex: { module: placeMod, entryPoint: 'vertex' },
    fragment: { module: placeMod, entryPoint: 'fragment', targets: [{ format, blend: HW_BLEND_STATES[mode] }] },
  });

  found = {
    hwLayout,
    hwNormal: mkHw('normal'),
    hwScreen: mkHw('screen'),
    hwMultiply: mkHw('multiply'),
    copyPipe,
    placeLayout,
    placeNormal: mkPlace('normal'),
    placeScreen: mkPlace('screen'),
    placeMultiply: mkPlace('multiply'),
  };
  byFormat.set(format, found);
  return found;
}

export async function warmRectPipelines(device: GPUDevice, format: GPUTextureFormat): Promise<void> {
  let byFormat = pipelineCache.get(device);
  if (!byFormat) pipelineCache.set(device, byFormat = new Map());
  if (byFormat.has(format)) return;

  const hwLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array', sampleType: 'unfilterable-float' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  });
  const hwPL = device.createPipelineLayout({ bindGroupLayouts: [hwLayout] });
  const hwMod = device.createShaderModule({ code: hwRectShader });
  const copyMod = device.createShaderModule({ code: copyRectShader });
  const placeLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  });
  const placePL = device.createPipelineLayout({ bindGroupLayouts: [placeLayout] });
  const placeMod = device.createShaderModule({ code: hwPlaceShader });

  const [hwNormal, hwScreen, hwMultiply, copyPipe, placeNormal, placeScreen, placeMultiply] = await Promise.all([
    device.createRenderPipelineAsync({ layout: hwPL, vertex: { module: hwMod, entryPoint: 'vertex' }, fragment: { module: hwMod, entryPoint: 'fragment', targets: [{ format, blend: HW_BLEND_STATES.normal }] } }),
    device.createRenderPipelineAsync({ layout: hwPL, vertex: { module: hwMod, entryPoint: 'vertex' }, fragment: { module: hwMod, entryPoint: 'fragment', targets: [{ format, blend: HW_BLEND_STATES.screen }] } }),
    device.createRenderPipelineAsync({ layout: hwPL, vertex: { module: hwMod, entryPoint: 'vertex' }, fragment: { module: hwMod, entryPoint: 'fragment', targets: [{ format, blend: HW_BLEND_STATES.multiply }] } }),
    device.createRenderPipelineAsync({ layout: 'auto', vertex: { module: copyMod, entryPoint: 'vertex' }, fragment: { module: copyMod, entryPoint: 'fragment', targets: [{ format }] } }),
    device.createRenderPipelineAsync({ layout: placePL, vertex: { module: placeMod, entryPoint: 'vertex' }, fragment: { module: placeMod, entryPoint: 'fragment', targets: [{ format, blend: HW_BLEND_STATES.normal }] } }),
    device.createRenderPipelineAsync({ layout: placePL, vertex: { module: placeMod, entryPoint: 'vertex' }, fragment: { module: placeMod, entryPoint: 'fragment', targets: [{ format, blend: HW_BLEND_STATES.screen }] } }),
    device.createRenderPipelineAsync({ layout: placePL, vertex: { module: placeMod, entryPoint: 'vertex' }, fragment: { module: placeMod, entryPoint: 'fragment', targets: [{ format, blend: HW_BLEND_STATES.multiply }] } }),
  ]);
  if (!byFormat.has(format)) {
    byFormat.set(format, { hwLayout, hwNormal, hwScreen, hwMultiply, copyPipe, placeLayout, placeNormal, placeScreen, placeMultiply });
  }
}

/** Compute tight target-pixel bounding box [x0, y0, x1, y1] for a plain layer, clamped to target & dirty rect. */
export function layerScreenRect(
  layer: Layer,
  surface: TiledSurface,
  mask: TiledSurface | undefined,
  grid: { x: number; y: number; scale: number; w: number; h: number; dirty: Rect | null },
  liveDrag?: LiveDragTransform,
): Rect | null {
  const local = surface.fill === 0 ? surface.bounds() : rect(0, 0, surface.width, surface.height);
  if (!local) return null;
  let docBox = boundsOf(placementOf(layer), local.x, local.y, local.w, local.h);
  if (mask && mask.fill === 0) {
    const mb = mask.bounds();
    if (!mb) return null;
    const mDoc = boundsOf(placementOf(layer), mb.x, mb.y, mb.w, mb.h);
    const cut = intersect(docBox, mDoc);
    if (!cut) return null;
    docBox = cut;
  }
  if (liveDrag?.ids.has(layer.id)) {
    docBox = transformRectByAffine(docBox, liveDrag.matrix);
  }
  const margin = 2;
  const x0 = Math.floor((docBox.x - grid.x) * grid.scale) - margin;
  const y0 = Math.floor((docBox.y - grid.y) * grid.scale) - margin;
  const x1 = Math.ceil((docBox.x + docBox.w - grid.x) * grid.scale) + margin;
  const y1 = Math.ceil((docBox.y + docBox.h - grid.y) * grid.scale) + margin;
  const clip = grid.dirty ?? rect(0, 0, grid.w, grid.h);
  const cx0 = Math.max(clip.x, x0);
  const cy0 = Math.max(clip.y, y0);
  const cx1 = Math.min(clip.x + clip.w, x1);
  const cy1 = Math.min(clip.y + clip.h, y1);
  if (cx1 <= cx0 || cy1 <= cy0) return null;
  return rect(cx0, cy0, cx1 - cx0, cy1 - cy0);
}

function packLayerEntries(
  layers: readonly Layer[],
  sources: readonly TiledSurface[],
  masks: readonly (TiledSurface | undefined)[],
  rects: readonly Rect[],
  hwModes: readonly (0 | 1 | 2)[],
  pages: Pages,
  grid: { x: number; y: number; scale: number; w: number; h: number },
  bodyEntries?: readonly ([number, Tile][])[],
  maskEntries?: readonly ([number, Tile][] | undefined)[],
  copyOrigins?: readonly [number, number][],
  liveDrag?: LiveDragTransform,
): { params: Uint32Array; tables: Uint32Array } {
  const params = new Uint32Array(layers.length * RECT_LAYER_STRIDE);
  const f = new Float32Array(params.buffer);
  const i32 = new Int32Array(params.buffer);
  const tables: number[] = [];

  const packTable = (surface: TiledSurface | undefined, listed?: [number, Tile][], lvl: MiniLevel = 0) => {
    const offset = tables.length / 2;
    const sourceCount = listed ? listed.length : surface?.tiles.size ?? 0;
    let count = 1;
    while (count < Math.max(1, sourceCount) * 2) count *= 2;
    const entries = new Uint32Array(count * 2);
    const iter = listed ?? (surface ? surface.tiles : undefined);
    if (iter) {
      for (const [key, tile] of iter) {
        const page = pages.slot(tile.id, lvl) ?? (lvl > 0 ? pages.slot(tile.id, 0) : undefined);
        if (page === undefined) continue;
        let slot = Math.imul(key + 1, 2654435761) >>> 0 & (count - 1);
        while (entries[slot * 2]) slot = (slot + 1) & (count - 1);
        entries[slot * 2] = key + 1;
        entries[slot * 2 + 1] = page + 1;
      }
    }
    for (let k = 0; k < entries.length; k++) tables.push(entries[k]!);
    return { offset, count };
  };

  const minisOn = flag('tileMinis');
  const dragScale = liveDrag ? dragScaleOf(liveDrag.matrix) : 1;
  for (let idx = 0; idx < layers.length; idx++) {
    const l = layers[idx]!;
    const s = sources[idx]!;
    const m = masks[idx];
    const r = rects[idx]!;
    const isDragged = !!liveDrag?.ids.has(l.id);
    const ls = maxScaleOf(l);
    const effScale = grid.scale * ls * (isDragged ? dragScale : 1);
    const lvl = levelForScale(effScale);
    const aa4 = minisOn && lvl === 0 && effScale > 0.25 && effScale <= 0.5 ? 1 : 0;
    const body = packTable(s, bodyEntries?.[idx], lvl);
    const mask = packTable(m, maskEntries?.[idx], lvl);
    const at = idx * RECT_LAYER_STRIDE;
    const place = placementOf(l);
    const crispTexel = !!l.text && !isDragged && place.rotation === 0
      && Math.abs(place.scaleX * grid.scale - 1) < 1e-3
      && Math.abs(place.scaleY * grid.scale - 1) < 1e-3;
    const modeWord = (
      (BLEND_MODES.indexOf(l.blend) & 0xff) |
      ((hwModes[idx]! & 3) << 8) |
      (isDragged ? (1 << 27) : 0) |
      (aa4 << 28) |
      ((lvl & 3) << 29) |
      (crispTexel ? 0x80000000 : 0)
    ) >>> 0;

    f[at] = r.x;
    f[at + 1] = r.y;
    f[at + 2] = r.x + r.w;
    f[at + 3] = r.y + r.h;
    f[at + 4] = l.x;
    f[at + 5] = l.y;
    f[at + 6] = ls;
    f[at + 7] = l.opacity;
    params[at + 8] = s.width;
    params[at + 9] = s.height;
    params[at + 10] = s.cols;
    params[at + 11] = modeWord;
    params[at + 12] = body.offset;
    params[at + 13] = body.count;
    params[at + 14] = s.fill;
    params[at + 15] = m ? 1 : 0;
    params[at + 16] = m?.width ?? s.width;
    params[at + 17] = m?.height ?? s.height;
    params[at + 18] = m?.cols ?? s.cols;
    params[at + 19] = mask.offset;
    params[at + 20] = mask.count;
    params[at + 21] = m?.fill ?? 0xffffffff;
    if (place.rotation === 0 && place.scaleX === place.scaleY && place.scaleX > 0) {
      f[at + 22] = 0; f[at + 23] = 0; f[at + 24] = 0; f[at + 25] = 0;
    } else {
      f[at + 22] = place.scaleX; f[at + 23] = place.scaleY;
      f[at + 24] = Math.cos(place.rotation); f[at + 25] = Math.sin(place.rotation);
    }
    const co = copyOrigins?.[idx];
    i32[at + 26] = co ? co[0] : 0;
    i32[at + 27] = co ? co[1] : 0;
  }

  return { params, tables: new Uint32Array(tables.length ? tables : [0, 0]) };
}

function packViewUniform(
  grid: { x: number; y: number; scale: number },
  target: GPUTexture,
  liveDrag?: LiveDragTransform,
): Uint8Array {
  const uniform = new ArrayBuffer(64);
  const uf = new Float32Array(uniform), uu = new Uint32Array(uniform);
  uf[0] = grid.x; uf[1] = grid.y; uf[2] = grid.scale;
  uu[3] = flag('pixelZoom') ? 1 : 0;
  uf[4] = target.width; uf[5] = target.height;
  if (liveDrag) {
    const [a, b, c, d, tx, ty] = liveDrag.matrix;
    const det = a * d - b * c;
    if (Math.abs(det) > 1e-9) {
      uu[6] = 1;
      uf[8] = d / det; uf[9] = -b / det; uf[10] = -c / det; uf[11] = a / det;
      uf[12] = tx; uf[13] = ty;
    }
  }
  return new Uint8Array(uniform);
}

/**
 * Draw any number of HW-blendable plain layers directly into `target` in ONE render pass (1.1 + 1.2).
 * Returns total storage buffer bytes uploaded.
 */
export function drawHwRectBatch(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  arena: Arena,
  pages: Pages,
  atlas: GPUTextureView,
  target: GPUTexture,
  layers: readonly Layer[],
  modes: readonly ('normal' | 'screen' | 'multiply')[],
  sources: readonly TiledSurface[],
  masks: readonly (TiledSurface | undefined)[],
  grid: { x: number; y: number; scale: number; w: number; h: number; dirty: Rect | null },
  scissor: (p: GPURenderPassEncoder) => void,
  bodyEntries?: readonly ([number, Tile][])[],
  maskEntries?: readonly ([number, Tile][] | undefined)[],
  liveDrag?: LiveDragTransform,
): number {
  const visLayers: Layer[] = [];
  const visSources: TiledSurface[] = [];
  const visMasks: (TiledSurface | undefined)[] = [];
  const visRects: Rect[] = [];
  const visHwModes: (0 | 1 | 2)[] = [];
  const visBody: ([number, Tile][])[] = [];
  const visMask: ([number, Tile][] | undefined)[] = [];

  for (let i = 0; i < layers.length; i++) {
    const r = layerScreenRect(layers[i]!, sources[i]!, masks[i], grid, liveDrag);
    if (!r) continue;
    visLayers.push(layers[i]!);
    visSources.push(sources[i]!);
    visMasks.push(masks[i]);
    visRects.push(r);
    visHwModes.push(modes[i] === 'screen' ? 1 : modes[i] === 'multiply' ? 2 : 0);
    if (bodyEntries) visBody.push(bodyEntries[i]!);
    if (maskEntries) visMask.push(maskEntries[i]);
  }
  if (!visLayers.length) return 0;

  const pipes = getPipelines(device, target.format);
  const { params, tables } = packLayerEntries(
    visLayers, visSources, visMasks, visRects, visHwModes, pages, grid,
    bodyEntries ? visBody : undefined, maskEntries ? visMask : undefined, undefined, liveDrag,
  );
  const viewBytes = packViewUniform(grid, target, liveDrag);

  const group = device.createBindGroup({
    layout: pipes.hwLayout,
    entries: [
      { binding: 0, resource: atlas },
      { binding: 1, resource: arena.alloc(params) },
      { binding: 2, resource: arena.alloc(tables) },
      { binding: 3, resource: arena.alloc(viewBytes) },
    ],
  });

  const pass = encoder.beginRenderPass({
    colorAttachments: [{ view: viewOf(target), loadOp: 'load', storeOp: 'store' }],
  });
  scissor(pass);
  pass.setBindGroup(0, group);

  // Coalesce consecutive instances sharing the same hardware blend mode into 1 instanced draw call.
  let runStart = 0;
  while (runStart < visHwModes.length) {
    const m = visHwModes[runStart]!;
    let runEnd = runStart + 1;
    while (runEnd < visHwModes.length && visHwModes[runEnd] === m) runEnd++;
    pass.setPipeline(m === 1 ? pipes.hwScreen : m === 2 ? pipes.hwMultiply : pipes.hwNormal);
    pass.draw(6, runEnd - runStart, 0, runStart);
    runStart = runEnd;
  }
  pass.end();

  return params.byteLength + tables.byteLength;
}

/**
 * Draw difficult-blend-mode layers by copying ONLY their bounding rectangle from `target` (1.3).
 * Consecutive non-overlapping layers share one backdrop copy and one render pass.
 * Returns { bytes, dispose } — caller must dispose after submit.
 */
export function drawCopyRectBatch(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  arena: Arena,
  pages: Pages,
  atlas: GPUTextureView,
  target: GPUTexture,
  layers: readonly Layer[],
  sources: readonly TiledSurface[],
  masks: readonly (TiledSurface | undefined)[],
  grid: { x: number; y: number; scale: number; w: number; h: number; dirty: Rect | null },
  scissor: (p: GPURenderPassEncoder) => void,
  bodyEntries?: readonly ([number, Tile][])[],
  maskEntries?: readonly ([number, Tile][] | undefined)[],
  liveDrag?: LiveDragTransform,
): { bytes: number; dispose(): void } {
  const pipes = getPipelines(device, target.format);
  const ownedCopies: GPUTexture[] = [];
  let totalBytes = 0;

  // Partition into maximal groups of mutually non-overlapping screen rects.
  const groups: number[][] = [];
  const rects: (Rect | null)[] = new Array(layers.length);
  for (let i = 0; i < layers.length; i++) {
    const r = layerScreenRect(layers[i]!, sources[i]!, masks[i], grid, liveDrag);
    rects[i] = r;
    if (!r) continue;
    const last = groups[groups.length - 1];
    if (last && last.every(j => !intersect(rects[j]!, r))) {
      last.push(i);
    } else {
      groups.push([i]);
    }
  }

  const viewBinding = arena.alloc(packViewUniform(grid, target, liveDrag));

  for (const grp of groups) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const idx of grp) {
      const r = rects[idx]!;
      if (r.x < x0) x0 = r.x;
      if (r.y < y0) y0 = r.y;
      if (r.x + r.w > x1) x1 = r.x + r.w;
      if (r.y + r.h > y1) y1 = r.y + r.h;
    }
    const cw = x1 - x0, ch = y1 - y0;
    if (cw <= 0 || ch <= 0) continue;

    const copyTex = acquirePooledTexture(
      device, cw, ch, target.format,
      GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    );
    ownedCopies.push(copyTex);
    encoder.copyTextureToTexture(
      { texture: target, origin: [x0, y0, 0] },
      { texture: copyTex, origin: [0, 0, 0] },
      [cw, ch, 1],
    );

    const gLayers = grp.map(i => layers[i]!);
    const gSources = grp.map(i => sources[i]!);
    const gMasks = grp.map(i => masks[i]);
    const gRects = grp.map(i => rects[i]!);
    const gHwModes: (0 | 1 | 2)[] = grp.map(() => 0);
    const gCopyOrigins: [number, number][] = grp.map(() => [x0, y0]);
    const gBody = bodyEntries ? grp.map(i => bodyEntries[i]!) : undefined;
    const gMask = maskEntries ? grp.map(i => maskEntries[i]) : undefined;

    const { params, tables } = packLayerEntries(
      gLayers, gSources, gMasks, gRects, gHwModes, pages, grid, gBody, gMask, gCopyOrigins, liveDrag,
    );
    totalBytes += params.byteLength + tables.byteLength;

    const bg = device.createBindGroup({
      layout: pipes.copyPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: viewOf(copyTex) },
        { binding: 1, resource: atlas },
        { binding: 2, resource: arena.alloc(params) },
        { binding: 3, resource: arena.alloc(tables) },
        { binding: 4, resource: viewBinding },
      ],
    });
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: viewOf(target), loadOp: 'load', storeOp: 'store' }],
    });
    scissor(pass);
    pass.setPipeline(pipes.copyPipe);
    pass.setBindGroup(0, bg);
    pass.draw(6, grp.length, 0, 0);
    pass.end();
  }

  let disposed = false;
  return {
    bytes: totalBytes,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const t of ownedCopies) releasePooledTexture(device, t);
    },
  };
}

/**
 * Draw a cached NodeImage plane directly onto `target` as a tight hardware-blended quad (1.1).
 * Works for Normal (0), Screen (2), and Multiply (1, when `opaqueBackdrop` is true).
 * Returns true if drawn in place, false if caller should fall back to shader `place()`.
 */
export function tryPlaceHwRect(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  arena: Arena,
  target: GPUTexture,
  plane: GPUTexture,
  frame: [number, number],
  sx: number,
  sy: number,
  alpha: number,
  mode: number,
  opaqueBackdrop: boolean,
  grid: { x: number; y: number; scale: number; w: number; h: number; dirty: Rect | null },
  scissor: (p: GPURenderPassEncoder) => void,
  turn?: Affine,
): boolean {
  let hwMode: 0 | 1 | 2;
  if (mode === 0) hwMode = 0;
  else if (mode === 2) hwMode = 1;
  else if (mode === 1 && opaqueBackdrop) hwMode = 2;
  else return false;

  const margin = 2;
  const at = placedBox(frame, plane.width * sx, plane.height * sy, turn);
  const x0 = Math.floor((at.x - grid.x) * grid.scale) - margin;
  const y0 = Math.floor((at.y - grid.y) * grid.scale) - margin;
  const x1 = Math.ceil((at.x + at.w - grid.x) * grid.scale) + margin;
  const y1 = Math.ceil((at.y + at.h - grid.y) * grid.scale) + margin;
  const clip = grid.dirty ?? rect(0, 0, grid.w, grid.h);
  const cx0 = Math.max(clip.x, x0);
  const cy0 = Math.max(clip.y, y0);
  const cx1 = Math.min(clip.x + clip.w, x1);
  const cy1 = Math.min(clip.y + clip.h, y1);
  if (cx1 <= cx0 || cy1 <= cy0) return true; // Completely outside target/dirty rect: no-op!

  const pipes = getPipelines(device, target.format);
  const data = new ArrayBuffer(96);
  const f = new Float32Array(data), u = new Uint32Array(data);
  setTurn(f, 16, turn);
  f[0] = cx0; f[1] = cy0; f[2] = cx1; f[3] = cy1;
  f[4] = grid.x; f[5] = grid.y; f[6] = grid.scale; f[7] = alpha;
  f[8] = frame[0]; f[9] = frame[1]; f[10] = sx; f[11] = sy;
  f[12] = target.width; f[13] = target.height;
  u[14] = hwMode; u[15] = flag('pixelZoom') ? 1 : 0;

  const bg = device.createBindGroup({
    layout: pipes.placeLayout,
    entries: [
      { binding: 0, resource: viewOf(plane) },
      { binding: 1, resource: arena.alloc(new Uint8Array(data)) },
    ],
  });
  const pass = encoder.beginRenderPass({
    colorAttachments: [{ view: viewOf(target), loadOp: 'load', storeOp: 'store' }],
  });
  scissor(pass);
  pass.setPipeline(hwMode === 1 ? pipes.placeScreen : hwMode === 2 ? pipes.placeMultiply : pipes.placeNormal);
  pass.setBindGroup(0, bg);
  pass.draw(6);
  pass.end();
  return true;
}

/**
 * Coalesces consecutive hardware-blended NodeImage plane placements targeting the
 * same texture into ONE WebGPU render pass (eliminating thousands of beginRenderPass
 * calls on zoomed-out frames with many cached styled leaves).
 */
export class HwPlaceBatch {
  private target: GPUTexture | null = null;
  private items: { bg: GPUBindGroup; hwMode: 0 | 1 | 2 }[] = [];
  private referenced = new Set<GPUTexture>();
  private flushing = false;

  constructor(private device: GPUDevice, private arena: Arena) {}

  get pending(): boolean { return this.items.length > 0; }
  references(tex: GPUTexture): boolean { return this.items.length > 0 && (this.target === tex || this.referenced.has(tex)); }

  queue(
    encoder: GPUCommandEncoder,
    target: GPUTexture,
    plane: GPUTexture,
    frame: [number, number],
    sx: number,
    sy: number,
    alpha: number,
    mode: number,
    opaqueBackdrop: boolean,
    grid: { x: number; y: number; scale: number; w: number; h: number; dirty: Rect | null },
    turn?: Affine,
  ): boolean {
    if (target === plane) return false;
    let hwMode: 0 | 1 | 2;
    if (mode === 0) hwMode = 0;
    else if (mode === 2) hwMode = 1;
    else if (mode === 1 && opaqueBackdrop) hwMode = 2;
    else return false;

    const margin = 2;
    const at = placedBox(frame, plane.width * sx, plane.height * sy, turn);
    const x0 = Math.floor((at.x - grid.x) * grid.scale) - margin;
    const y0 = Math.floor((at.y - grid.y) * grid.scale) - margin;
    const x1 = Math.ceil((at.x + at.w - grid.x) * grid.scale) + margin;
    const y1 = Math.ceil((at.y + at.h - grid.y) * grid.scale) + margin;
    const clip = grid.dirty ?? rect(0, 0, grid.w, grid.h);
    const cx0 = Math.max(clip.x, x0);
    const cy0 = Math.max(clip.y, y0);
    const cx1 = Math.min(clip.x + clip.w, x1);
    const cy1 = Math.min(clip.y + clip.h, y1);
    if (cx1 <= cx0 || cy1 <= cy0) return true;

    if (this.target && (this.target !== target || this.items.length >= 256)) {
      this.flush(encoder);
    }

    const pipes = getPipelines(this.device, target.format);
    const data = new ArrayBuffer(96);
    const f = new Float32Array(data), u = new Uint32Array(data);
    setTurn(f, 16, turn);
    f[0] = cx0; f[1] = cy0; f[2] = cx1; f[3] = cy1;
    f[4] = grid.x; f[5] = grid.y; f[6] = grid.scale; f[7] = alpha;
    f[8] = frame[0]; f[9] = frame[1]; f[10] = sx; f[11] = sy;
    f[12] = target.width; f[13] = target.height;
    u[14] = hwMode; u[15] = flag('pixelZoom') ? 1 : 0;

    const bg = this.device.createBindGroup({
      layout: pipes.placeLayout,
      entries: [
        { binding: 0, resource: viewOf(plane) },
        { binding: 1, resource: this.arena.alloc(new Uint8Array(data)) },
      ],
    });
    this.target = target;
    this.referenced.add(plane);
    this.items.push({ bg, hwMode });
    return true;
  }

  flush(rawEncoder: GPUCommandEncoder, onPass?: () => void): void {
    if (this.flushing || !this.items.length || !this.target) return;
    this.flushing = true;
    try {
      const target = this.target;
      const pipes = getPipelines(this.device, target.format);
      onPass?.();
      const pass = rawEncoder.beginRenderPass({
        colorAttachments: [{ view: viewOf(target), loadOp: 'load', storeOp: 'store' }],
      });
      // No scissor: each quad was cut to its own dirty area when it was queued,
      // and by now the frame may be drawing another grid with another one.
      let curMode = -1;
      for (let i = 0; i < this.items.length; i++) {
        const it = this.items[i]!;
        if (it.hwMode !== curMode) {
          curMode = it.hwMode;
          pass.setPipeline(curMode === 1 ? pipes.placeScreen : curMode === 2 ? pipes.placeMultiply : pipes.placeNormal);
        }
        pass.setBindGroup(0, it.bg);
        pass.draw(6);
      }
      pass.end();
    } finally {
      this.items.length = 0;
      this.referenced.clear();
      this.target = null;
      this.flushing = false;
    }
  }
}
