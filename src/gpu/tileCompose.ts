import blend from './blend.wgsl?raw';
import { Arena, viewOf } from './arena';
import { BLEND_MODES, type Layer } from '../core/types';
import type { Tile, TiledSurface } from '../core/tiles/surface';
import { levelForScale, type MiniLevel, type Pages } from './pages';
import { boundsOf, maxScaleOf, placementOf } from '../core/transform';
import { flag } from '../core/flags';

/**
 * GPU-driven single-pass tile compositor with 16x16 block binning.
 *
 * Collapses arbitrary-length runs of plain layers (including mixed Normal,
 * Multiply, Screen, Overlay, Difference, Hue, Saturation, Color, Luminosity)
 * into two GPU passes total:
 *   1. Compute pass: each 16x16 pixel block tests all N layers' doc-space AABBs
 *      and writes only touching layer indices into `blockLists`.
 *   2. Single render pass: each pixel reads its block's culled layer list,
 *      samples the `texture_2d_array` atlas + mask, and blends all modes in
 *      registers with zero intermediate copies and zero per-layer draw passes.
 */

const BLOCK_SIZE = 16;
const MAX_BLOCK_LAYERS = 256;
const LAYER_STRIDE_U32 = 28; // 112 bytes (16-byte aligned)

const STRUCTS_WGSL = `
struct TileLayer {
  position: vec2f,
  scale: f32,
  alpha: f32,
  dims: vec2u,
  cols: u32,
  mode: u32,
  offset: u32,
  size: u32,
  fill: u32,
  maskEnabled: u32,
  maskDims: vec2u,
  maskCols: u32,
  maskOffset: u32,
  maskSize: u32,
  maskFill: u32,
  plane: vec2f,
  turn: vec2f,
  pad: vec2u,
  bounds: vec4f,
}
struct ViewUniform {
  origin: vec2f,
  scale: f32,
  count: u32,
  snap: u32,
  blocksX: u32,
  blocksY: u32,
  blockStride: u32,
  targetW: u32,
  targetH: u32,
  pad0: u32,
  pad1: u32,
}
`;

const BIN_WGSL = `${STRUCTS_WGSL}
@group(0) @binding(0) var<storage, read> layers: array<TileLayer>;
@group(0) @binding(1) var<storage, read_write> blockCounts: array<u32>;
@group(0) @binding(2) var<storage, read_write> blockLists: array<u32>;
@group(0) @binding(3) var<uniform> view: ViewUniform;

@compute @workgroup_size(8, 8)
fn binBlocks(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= view.blocksX || id.y >= view.blocksY) { return; }
  let bx = id.x;
  let by = id.y;
  let blockIdx = by * view.blocksX + bx;
  let px0 = f32(bx * ${BLOCK_SIZE}u);
  let py0 = f32(by * ${BLOCK_SIZE}u);
  let px1 = min(f32(view.targetW), px0 + f32(${BLOCK_SIZE}u));
  let py1 = min(f32(view.targetH), py0 + f32(${BLOCK_SIZE}u));
  let margin = 2.0 / max(1e-4, view.scale) + 2.0;
  let docMin = view.origin + vec2f(px0, py0) / view.scale - vec2f(margin);
  let docMax = view.origin + vec2f(px1, py1) / view.scale + vec2f(margin);
  let base = blockIdx * view.blockStride;
  var n = 0u;
  for (var i = 0u; i < view.count; i++) {
    let b = layers[i].bounds;
    if (b.z >= docMin.x && b.x <= docMax.x && b.w >= docMin.y && b.y <= docMax.y) {
      if (n < view.blockStride) {
        blockLists[base + n] = i;
        n += 1u;
      } else {
        n = 0xffffffffu;
        break;
      }
    }
  }
  blockCounts[blockIdx] = n;
}
`;

const composeShader = (half: boolean) => `${blend}
${STRUCTS_WGSL}
@group(0) @binding(0) var back: texture_2d<f32>;
@group(0) @binding(1) var atlas: texture_2d_array<f32>;
@group(0) @binding(2) var<storage, read> layers: array<TileLayer>;
@group(0) @binding(3) var<storage, read> pages: array<vec2u>;
@group(0) @binding(4) var<storage, read> blockCounts: array<u32>;
@group(0) @binding(5) var<storage, read> blockLists: array<u32>;
@group(0) @binding(6) var<uniform> view: ViewUniform;

@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

fn sampleAtlas(q: vec2i, l: TileLayer, mask: bool, lvl: u32) -> vec4f {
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

fn sampleBilinear(q0: vec2f, l: TileLayer, mask: bool, lvl: u32) -> vec4f {
  let fl = select(1.0, select(4.0, 16.0, lvl == 2u), lvl > 0u);
  let ql = (q0 + vec2f(0.5)) / fl - vec2f(0.5);
  let a = vec2i(floor(ql));
  let f = fract(ql);
  return mix(
    mix(sampleAtlas(a, l, mask, lvl), sampleAtlas(a + vec2i(1, 0), l, mask, lvl), f.x),
    mix(sampleAtlas(a + vec2i(0, 1), l, mask, lvl), sampleAtlas(a + vec2i(1, 1), l, mask, lvl), f.x),
    f.y
  );
}

fn sampleTileLayer(q0: vec2f, l: TileLayer, mask: bool, lvl: u32, aa4: bool, texel: bool) -> vec4f {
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

fn blendLayer(result: vec4f, p: vec2f, l: TileLayer) -> vec4f {
  let texel = (l.mode >> 31u) == 1u;
  let lvl = (l.mode >> 29u) & 3u;
  let aa4 = ((l.mode >> 28u) & 1u) == 1u;
  let mode = l.mode & 0x0fffffffu;
  var at = view.origin + p / view.scale;
  if (view.snap == 1u && view.scale > 1.0 && !texel) { at = floor(at) + vec2f(0.5); }
  if (at.x < l.bounds.x || at.x > l.bounds.z || at.y < l.bounds.y || at.y > l.bounds.w) {
    return result;
  }
  let d = at - l.position;
  var q = d / l.scale - vec2f(0.5);
  if (l.plane.x != 0.0) {
    let e = vec2f(l.turn.x * d.x + l.turn.y * d.y, -l.turn.y * d.x + l.turn.x * d.y);
    q = e / l.plane - vec2f(0.5);
  }
  let color = sampleTileLayer(q, l, false, lvl, aa4, texel);
  let mask = select(1.0, sampleTileLayer(q, l, true, lvl, aa4, texel).a, l.maskEnabled != 0u);
  var next = over(result, color * l.alpha * mask, mode);
  ${half ? 'next = quantizeToF16(next);' : ''}
  return next;
}

@fragment fn fragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  var result = textureLoad(back, vec2i(pos.xy), 0);
  let bx = min(view.blocksX - 1u, u32(pos.x) / ${BLOCK_SIZE}u);
  let by = min(view.blocksY - 1u, u32(pos.y) / ${BLOCK_SIZE}u);
  let blockIdx = by * view.blocksX + bx;
  let count = blockCounts[blockIdx];
  if (count == 0u) { return result; }
  if (count != 0xffffffffu) {
    let base = blockIdx * view.blockStride;
    for (var k = 0u; k < count; k++) {
      let l = layers[blockLists[base + k]];
      result = blendLayer(result, pos.xy, l);
    }
  } else {
    for (var i = 0u; i < view.count; i++) {
      result = blendLayer(result, pos.xy, layers[i]);
    }
  }
  return result;
}
`;

interface DeviceTileCompose {
  binPipeline: GPUComputePipeline;
  renderPipelines: Map<GPUTextureFormat, GPURenderPipeline>;
  countsBuf: GPUBuffer | null;
  countsCap: number;
  listsBuf: GPUBuffer | null;
  listsCap: number;
  /** Outgrown buffers. The encoder being filled still reads them: destroyed one frame later, once it was submitted. */
  outgrown: GPUBuffer[];
  dying: GPUBuffer[];
}

const deviceStates = new WeakMap<GPUDevice, DeviceTileCompose>();

// Reusable CPU-side scratch arrays to avoid per-frame GC allocations.
let scratchParams = new Uint32Array(256 * LAYER_STRIDE_U32);
let scratchTables = new Uint32Array(4096);
const uniformScratch = new ArrayBuffer(48);
const uniformF32 = new Float32Array(uniformScratch);
const uniformU32 = new Uint32Array(uniformScratch);

function ensureScratchParams(words: number): Uint32Array {
  if (scratchParams.length < words) {
    let cap = scratchParams.length;
    while (cap < words) cap *= 2;
    scratchParams = new Uint32Array(cap);
  }
  return scratchParams;
}

function ensureScratchTables(words: number): Uint32Array {
  if (scratchTables.length < words) {
    let cap = scratchTables.length;
    while (cap < words) cap *= 2;
    const next = new Uint32Array(cap);
    next.set(scratchTables);
    scratchTables = next;
  }
  return scratchTables;
}

function getDeviceState(device: GPUDevice): DeviceTileCompose {
  let st = deviceStates.get(device);
  if (!st) {
    const binMod = device.createShaderModule({ code: BIN_WGSL });
    const binPipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module: binMod, entryPoint: 'binBlocks' },
    });
    st = { binPipeline, renderPipelines: new Map(), countsBuf: null, countsCap: 0, listsBuf: null, listsCap: 0, outgrown: [], dying: [] };
    deviceStates.set(device, st);
  }
  return st;
}

function getRenderPipeline(device: GPUDevice, st: DeviceTileCompose, format: GPUTextureFormat): GPURenderPipeline {
  let pipe = st.renderPipelines.get(format);
  if (!pipe) {
    const mod = device.createShaderModule({ code: composeShader(format === 'rgba16float') });
    pipe = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: mod, entryPoint: 'vertex' },
      fragment: { module: mod, entryPoint: 'fragment', targets: [{ format }] },
    });
    st.renderPipelines.set(format, pipe);
  }
  return pipe;
}

export async function warmTileComposePipelines(device: GPUDevice, format: GPUTextureFormat): Promise<void> {
  let st = deviceStates.get(device);
  if (!st) {
    const binMod = device.createShaderModule({ code: BIN_WGSL });
    const binPipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: binMod, entryPoint: 'binBlocks' },
    });
    st = deviceStates.get(device);
    if (!st) {
      st = { binPipeline, renderPipelines: new Map(), countsBuf: null, countsCap: 0, listsBuf: null, listsCap: 0, outgrown: [], dying: [] };
      deviceStates.set(device, st);
    }
  }
  if (!st.renderPipelines.has(format)) {
    const mod = device.createShaderModule({ code: composeShader(format === 'rgba16float') });
    const pipe = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: mod, entryPoint: 'vertex' },
      fragment: { module: mod, entryPoint: 'fragment', targets: [{ format }] },
    });
    if (!st.renderPipelines.has(format)) st.renderPipelines.set(format, pipe);
  }
}

/** Start of a frame: the command buffers of the frame before the last were submitted or dropped. */
export function sweepTileComposeBuffers(device: GPUDevice): void {
  const st = deviceStates.get(device); if (!st) return;
  for (const b of st.dying) b.destroy();
  st.dying = st.outgrown; st.outgrown = [];
}

export function destroyTileComposeBuffers(device: GPUDevice | null): void {
  if (!device) return;
  const st = deviceStates.get(device);
  if (!st) return;
  st.countsBuf?.destroy(); st.countsBuf = null; st.countsCap = 0;
  st.listsBuf?.destroy(); st.listsBuf = null; st.listsCap = 0;
  for (const b of [...st.outgrown, ...st.dying]) b.destroy();
  st.outgrown = []; st.dying = [];
}

/**
 * Compose an arbitrary-length run of plain layers (any blend modes, masks, transforms)
 * in 1 compute binning pass + 1 single-pass render pass.
 */
export function drawTileComposeBatch(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  arena: Arena,
  pages: Pages,
  atlas: GPUTextureView,
  back: GPUTexture,
  out: GPUTexture,
  layers: Layer[],
  sources: TiledSurface[],
  masks: (TiledSurface | undefined)[],
  view: { x: number; y: number; scale: number },
  scissor: (p: GPURenderPassEncoder) => void,
  bodyEntries?: [number, Tile][][],
  maskEntries?: ([number, Tile][] | undefined)[],
): number {
  const n = layers.length;
  if (n === 0) return 0;

  const st = getDeviceState(device);
  const renderPipeline = getRenderPipeline(device, st, out.format);

  const paramWords = n * LAYER_STRIDE_U32;
  const params = ensureScratchParams(paramWords);
  const f = new Float32Array(params.buffer, 0, paramWords);
  let tableWords = 0;

  const packTable = (surface: TiledSurface | undefined, listed?: [number, Tile][], lvl: MiniLevel = 0): { offset: number; count: number } => {
    const offset = tableWords >>> 1;
    const sourceCount = listed ? listed.length : (surface?.tiles.size ?? 0);
    let count = 1;
    while (count < Math.max(1, sourceCount) * 2) count *= 2;
    const needWords = tableWords + count * 2;
    const tbl = ensureScratchTables(needWords);
    tbl.fill(0, tableWords, needWords);
    const iter = listed ?? (surface ? surface.tiles : undefined);
    if (iter) {
      for (const [key, tile] of iter) {
        const page = pages.slot(tile.id, lvl) ?? (lvl > 0 ? pages.slot(tile.id, 0) : undefined);
        if (page === undefined) continue;
        let slot = (Math.imul(key + 1, 2654435761) >>> 0) & (count - 1);
        while (tbl[tableWords + slot * 2]) slot = (slot + 1) & (count - 1);
        tbl[tableWords + slot * 2] = key + 1;
        tbl[tableWords + slot * 2 + 1] = page + 1;
      }
    }
    tableWords = needWords;
    return { offset, count };
  };

  for (let i = 0; i < n; i++) {
    const l = layers[i]!;
    const s = sources[i]!;
    const m = masks[i];
    const lvl = levelForScale(view.scale * maxScaleOf(l));
    const body = packTable(s, bodyEntries?.[i], lvl);
    const mask = packTable(m, maskEntries?.[i], lvl);
    const at = i * LAYER_STRIDE_U32;
    const place = placementOf(l);
    const crispTexel = !!l.text && place.rotation === 0 && Math.abs(place.scaleX * view.scale - 1) < 1e-3 && Math.abs(place.scaleY * view.scale - 1) < 1e-3;

    f[at] = l.x;
    f[at + 1] = l.y;
    f[at + 2] = maxScaleOf(l);
    f[at + 3] = l.opacity;
    params[at + 4] = s.width;
    params[at + 5] = s.height;
    params[at + 6] = s.cols;
    const effScale = view.scale * maxScaleOf(l);
    const aa4 = flag('tileMinis') && lvl === 0 && effScale > 0.25 && effScale <= 0.5;
    params[at + 7] = (BLEND_MODES.indexOf(l.blend) | ((lvl & 3) << 29) | (aa4 ? 0x10000000 : 0) | (crispTexel ? 0x80000000 : 0)) >>> 0;
    params[at + 8] = body.offset;
    params[at + 9] = body.count;
    params[at + 10] = s.fill;
    params[at + 11] = m ? 1 : 0;
    params[at + 12] = m?.width ?? s.width;
    params[at + 13] = m?.height ?? s.height;
    params[at + 14] = m?.cols ?? s.cols;
    params[at + 15] = mask.offset;
    params[at + 16] = mask.count;
    params[at + 17] = m?.fill ?? 0xffffffff;
    if (place.rotation === 0 && place.scaleX === place.scaleY && place.scaleX > 0) {
      f[at + 18] = 0; f[at + 19] = 0; f[at + 20] = 0; f[at + 21] = 0;
    } else {
      f[at + 18] = place.scaleX; f[at + 19] = place.scaleY;
      f[at + 20] = Math.cos(place.rotation); f[at + 21] = Math.sin(place.rotation);
    }
    params[at + 22] = 0;
    params[at + 23] = 0;
    const b = boundsOf(place, 0, 0, s.width, s.height);
    // Include mip-level bilinear filter skirt (m4 = 4x, m16 = 16x) plus view-pixel snap margin.
    const mipPad = lvl === 2 ? 20 : lvl === 1 ? 6 : 2;
    const padDoc = Math.max(1, maxScaleOf(l)) * mipPad + 2 / Math.max(1e-4, view.scale);
    f[at + 24] = b.x - padDoc;
    f[at + 25] = b.y - padDoc;
    f[at + 26] = b.x + b.w + padDoc;
    f[at + 27] = b.y + b.h + padDoc;
  }

  const blocksX = Math.max(1, Math.ceil(out.width / BLOCK_SIZE));
  const blocksY = Math.max(1, Math.ceil(out.height / BLOCK_SIZE));
  const totalBlocks = blocksX * blocksY;
  const blockStride = Math.min(n, MAX_BLOCK_LAYERS);

  const countsBytes = totalBlocks * 4;
  if (!st.countsBuf || st.countsCap < countsBytes) {
    if (st.countsBuf) st.outgrown.push(st.countsBuf);
    st.countsCap = Math.max(4096, countsBytes * 2);
    st.countsBuf = device.createBuffer({ size: st.countsCap, usage: GPUBufferUsage.STORAGE });
  }
  const listsBytes = totalBlocks * blockStride * 4;
  if (!st.listsBuf || st.listsCap < listsBytes) {
    if (st.listsBuf) st.outgrown.push(st.listsBuf);
    st.listsCap = Math.max(65536, listsBytes * 2);
    st.listsBuf = device.createBuffer({ size: st.listsCap, usage: GPUBufferUsage.STORAGE });
  }

  uniformF32[0] = view.x;
  uniformF32[1] = view.y;
  uniformF32[2] = view.scale;
  uniformU32[3] = n;
  uniformU32[4] = flag('pixelZoom') ? 1 : 0;
  uniformU32[5] = blocksX;
  uniformU32[6] = blocksY;
  uniformU32[7] = blockStride;
  uniformU32[8] = out.width;
  uniformU32[9] = out.height;
  uniformU32[10] = 0;
  uniformU32[11] = 0;

  const layersBinding = arena.alloc(params.subarray(0, paramWords));
  const tablesBinding = arena.alloc(scratchTables.subarray(0, tableWords));
  const viewBinding = arena.alloc(new Uint8Array(uniformScratch));

  // Pass 1: GPU compute block binning
  const binGroup = device.createBindGroup({
    layout: st.binPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: layersBinding },
      { binding: 1, resource: { buffer: st.countsBuf, offset: 0, size: countsBytes } },
      { binding: 2, resource: { buffer: st.listsBuf, offset: 0, size: listsBytes } },
      { binding: 3, resource: viewBinding },
    ],
  });
  const cpass = encoder.beginComputePass();
  cpass.setPipeline(st.binPipeline);
  cpass.setBindGroup(0, binGroup);
  cpass.dispatchWorkgroups(Math.ceil(blocksX / 8), Math.ceil(blocksY / 8));
  cpass.end();

  // Pass 2: Single-pass all-blend tile composition
  const renderGroup = device.createBindGroup({
    layout: renderPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: viewOf(back) },
      { binding: 1, resource: atlas },
      { binding: 2, resource: layersBinding },
      { binding: 3, resource: tablesBinding },
      { binding: 4, resource: { buffer: st.countsBuf, offset: 0, size: countsBytes } },
      { binding: 5, resource: { buffer: st.listsBuf, offset: 0, size: listsBytes } },
      { binding: 6, resource: viewBinding },
    ],
  });
  const rpass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(out), loadOp: 'clear', storeOp: 'store' }] });
  scissor(rpass);
  rpass.setPipeline(renderPipeline);
  rpass.setBindGroup(0, renderGroup);
  rpass.draw(3);
  rpass.end();

  return paramWords * 4 + tableWords * 4;
}
