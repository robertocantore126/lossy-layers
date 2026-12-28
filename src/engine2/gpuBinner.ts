import blend from '../gpu/blend.wgsl?raw';
import { SCREEN_TILE } from './tileShader';

/** Maximum layers stored per 16×16 screen tile in the GPU binner's flat tile-list buffer. */
export const GPU_BIN_MAX_PER_TILE = 256;

/**
 * Pass 1 (GPU Cull & Coarse Bin):
 * 1 thread per layer tests the layer's transformed OBB (applying the shared
 * 64-byte drag matrix when flagged) against the viewport and atomically appends
 * the layer index into every 16×16 screen tile it overlaps.
 *
 * Zero CPU layer loops; dragging 3,500+ layers writes only 64 bytes to the GPU.
 */
export const GPU_CULL_BIN_WGSL = /* wgsl */ `
struct LayerDesc {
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
};

struct BinUniform {
  viewOrigin: vec2f,
  viewScale: f32,
  layerCount: u32,
  tilesX: u32,
  tilesY: u32,
  maxPerTile: u32,
  dragActive: u32,
  // 2x3 affine drag matrix: [a, b, c, d, e, f]
  drag0: vec4f, // a, b, c, d
  drag1: vec4f, // e, f, 0, 0
};

@group(0) @binding(0) var<storage, read> layers: array<LayerDesc>;
@group(0) @binding(1) var<storage, read> layerFlags: array<u32>; // bit 0: visible, bit 1: opaque, bit 2: dragged
@group(0) @binding(2) var<storage, read_write> tileCounts: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> tileLists: array<u32>;
@group(0) @binding(4) var<uniform> u: BinUniform;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= u.layerCount) { return; }
  let flags = layerFlags[idx];
  if ((flags & 1u) == 0u) { return; }

  let l = layers[idx];
  var pos = l.position;
  var sx = select(l.plane.x, l.scale, l.plane.x == 0.0);
  var sy = select(l.plane.y, l.scale, l.plane.x == 0.0);
  var co = select(l.turn.x, 1.0, l.plane.x == 0.0);
  var si = select(l.turn.y, 0.0, l.plane.x == 0.0);

  if (u.dragActive != 0u && (flags & 4u) != 0u) {
    let nx = u.drag0.x * pos.x + u.drag0.z * pos.y + u.drag1.x;
    let ny = u.drag0.y * pos.x + u.drag0.w * pos.y + u.drag1.y;
    pos = vec2f(nx, ny);
    let dRot = atan2(u.drag0.y, u.drag0.x);
    let dCo = cos(dRot);
    let dSi = sin(dRot);
    let nCo = co * dCo - si * dSi;
    let nSi = si * dCo + co * dSi;
    co = nCo;
    si = nSi;
    sx *= length(vec2f(u.drag0.x, u.drag0.y));
    sy *= length(vec2f(u.drag0.z, u.drag0.w));
  }

  let w = f32(l.dims.x);
  let h = f32(l.dims.y);
  let a = sx * co;
  let b = sx * si;
  let c = -sy * si;
  let d = sy * co;

  let x0 = pos.x;
  let y0 = pos.y;
  let x1 = a * w + pos.x;
  let y1 = b * w + pos.y;
  let x2 = c * h + pos.x;
  let y2 = d * h + pos.y;
  let x3 = a * w + c * h + pos.x;
  let y3 = b * w + d * h + pos.y;

  let minX = min(min(x0, x1), min(x2, x3));
  let minY = min(min(y0, y1), min(y2, y3));
  let maxX = max(max(x0, x1), max(x2, x3));
  let maxY = max(max(y0, y1), max(y2, y3));

  let sx0 = i32(floor((minX - u.viewOrigin.x) * u.viewScale - 2.0));
  let sy0 = i32(floor((minY - u.viewOrigin.y) * u.viewScale - 2.0));
  let sx1 = i32(ceil((maxX - u.viewOrigin.x) * u.viewScale + 2.0));
  let sy1 = i32(ceil((maxY - u.viewOrigin.y) * u.viewScale + 2.0));

  let tx0 = max(0, i32(floor(f32(sx0) / f32(${SCREEN_TILE}))));
  let ty0 = max(0, i32(floor(f32(sy0) / f32(${SCREEN_TILE}))));
  let tx1 = min(i32(u.tilesX) - 1, i32(floor(f32(sx1 - 1) / f32(${SCREEN_TILE}))));
  let ty1 = min(i32(u.tilesY) - 1, i32(floor(f32(sy1 - 1) / f32(${SCREEN_TILE}))));
  if (tx0 > tx1 || ty0 > ty1) { return; }

  for (var ty = ty0; ty <= ty1; ty++) {
    let row = u32(ty) * u.tilesX;
    for (var tx = tx0; tx <= tx1; tx++) {
      let ti = row + u32(tx);
      let slot = atomicAdd(&tileCounts[ti], 1u);
      if (slot < u.maxPerTile) {
        tileLists[ti * u.maxPerTile + slot] = idx;
      }
    }
  }
}
`;

/**
 * Pass 2 (GPU Sort, Top-Down Opaque Occlusion & Indirect Compaction):
 * 1 thread per screen tile sorts its binned layer indices in ascending (bottom-to-top)
 * order, scans top-down to truncate below the highest opaque covering layer, and
 * writes an indirect dispatch argument `[activeTileCount, 1, 1]` for Pass 3.
 */
export const GPU_SORT_COMPACT_WGSL = /* wgsl */ `
struct CompactUniform {
  tilesX: u32,
  tilesY: u32,
  maxPerTile: u32,
  _pad: u32,
};

struct TileSpan {
  start: u32,
  count: u32,
};

@group(0) @binding(0) var<storage, read> tileCounts: array<u32>;
@group(0) @binding(1) var<storage, read_write> tileLists: array<u32>;
@group(0) @binding(2) var<storage, read> layerFlags: array<u32>; // bit 1: full-tile opaque occluder
@group(0) @binding(3) var<storage, read_write> tileSpans: array<TileSpan>;
@group(0) @binding(4) var<storage, read_write> activeTiles: array<u32>;
@group(0) @binding(5) var<storage, read_write> indirectArgs: array<atomic<u32>>; // [workgroupsX, 1, 1]
@group(0) @binding(6) var<uniform> u: CompactUniform;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let ti = gid.x;
  let total = u.tilesX * u.tilesY;
  if (ti >= total) { return; }

  let rawCount = min(tileCounts[ti], u.maxPerTile);
  let base = ti * u.maxPerTile;

  // Insertion sort ascending by layer index (fast for typical tile depths <= 64).
  for (var i = 1u; i < rawCount; i++) {
    let key = tileLists[base + i];
    var j = i;
    while (j > 0u && tileLists[base + j - 1u] > key) {
      tileLists[base + j] = tileLists[base + j - 1u];
      j -= 1u;
    }
    tileLists[base + j] = key;
  }

  // Top-down opaque truncation: find highest layer flagged as full-tile opaque (bit 3).
  var startIdx = 0u;
  if (rawCount > 1u) {
    var k = rawCount;
    while (k > 0u) {
      k -= 1u;
      let layerIdx = tileLists[base + k];
      let fl = layerFlags[layerIdx];
      if ((fl & 8u) != 0u && (fl & 4u) == 0u) {
        startIdx = k;
        break;
      }
    }
  }

  tileSpans[ti] = TileSpan(base + startIdx, rawCount - startIdx);
  // Every visible tile is compacted into activeTiles so dispatchWorkgroupsIndirect runs exact count.
  let outSlot = atomicAdd(&indirectArgs[0], 1u);
  activeTiles[outSlot] = ti;
}
`;

/**
 * Pass 3 (GPU Indirect Composite with `var<workgroup>` Shared Memory):
 * Dispatched via `dispatchWorkgroupsIndirect(indirectArgs, 0)`.
 * Each 16×16 workgroup cooperatively loads batches of 16 `LayerDesc`s into
 * on-chip `var<workgroup>` shared memory once per workgroup instead of 256
 * redundant global-memory loads per layer.
 */
export function buildGpuDrivenCompositeWGSL(quantizeHalf: boolean): string {
  return /* wgsl */ `${blend}

struct LayerDesc {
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
};

struct TileSpan {
  start: u32,
  count: u32,
};

struct CompositeUniform {
  origin: vec2f,
  viewScale: f32,
  tilesX: u32,
  outDims: vec2u,
  dragActive: u32,
  _pad: u32,
  matte: vec4f,
  drag0: vec4f,
  drag1: vec4f,
};

@group(0) @binding(0) var atlas: texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read> layers: array<LayerDesc>;
@group(0) @binding(2) var<storage, read> layerFlags: array<u32>;
@group(0) @binding(3) var<storage, read> pages: array<vec2u>;
@group(0) @binding(4) var<storage, read> tileSpans: array<TileSpan>;
@group(0) @binding(5) var<storage, read> tileLists: array<u32>;
@group(0) @binding(6) var<storage, read> activeTiles: array<u32>;
@group(0) @binding(7) var outFinal: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(8) var<uniform> u: CompositeUniform;

var<workgroup> wgLayers: array<LayerDesc, 16>;
var<workgroup> wgFlags: array<u32, 16>;

fn sampleTile(q: vec2i, l: LayerDesc, mask: bool, lvl: u32) -> vec4f {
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

fn evalLayer(pixelCenter: vec2f, l: LayerDesc, flags: u32) -> vec4f {
  let lvl = (l.mode >> 29u) & 3u;
  var at = u.origin + pixelCenter / u.viewScale;
  if (u.dragActive != 0u && (flags & 4u) != 0u) {
    // Inverse drag transform on sample point (preserves sign for reflections/flips).
    let det = u.drag0.x * u.drag0.w - u.drag0.y * u.drag0.z;
    if (abs(det) < 1e-6) { return vec4f(0.0); }
    let rx = at.x - u.drag1.x;
    let ry = at.y - u.drag1.y;
    at = vec2f((u.drag0.w * rx - u.drag0.z * ry) / det, (-u.drag0.y * rx + u.drag0.x * ry) / det);
  }
  let d = at - l.position;
  var q = d / l.scale - vec2f(0.5);
  if (l.plane.x != 0.0) {
    let e = vec2f(l.turn.x * d.x + l.turn.y * d.y, -l.turn.y * d.x + l.turn.x * d.y);
    q = e / l.plane - vec2f(0.5);
  }
  let fl = select(1.0, select(4.0, 16.0, lvl == 2u), lvl > 0u);
  let ql = (q + vec2f(0.5)) / fl - vec2f(0.5);
  let a = vec2i(floor(ql));
  let fr = fract(ql);
  let color = mix(
    mix(sampleTile(a, l, false, lvl), sampleTile(a + vec2i(1, 0), l, false, lvl), fr.x),
    mix(sampleTile(a + vec2i(0, 1), l, false, lvl), sampleTile(a + vec2i(1, 1), l, false, lvl), fr.x),
    fr.y,
  );
  let mask = select(
    1.0,
    mix(
      mix(sampleTile(a, l, true, lvl).a, sampleTile(a + vec2i(1, 0), l, true, lvl).a, fr.x),
      mix(sampleTile(a + vec2i(0, 1), l, true, lvl).a, sampleTile(a + vec2i(1, 1), l, true, lvl).a, fr.x),
      fr.y,
    ),
    l.maskEnabled != 0u,
  );
  return color * mask;
}

@compute @workgroup_size(${SCREEN_TILE}, ${SCREEN_TILE}, 1)
fn main(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) lidx: u32,
) {
  let ti = activeTiles[wg.x];
  let tx = ti % u.tilesX;
  let ty = ti / u.tilesX;
  let px = vec2u(tx * ${SCREEN_TILE}u + lid.x, ty * ${SCREEN_TILE}u + lid.y);
  let inBounds = px.x < u.outDims.x && px.y < u.outDims.y;
  let span = tileSpans[ti];

  var acc = u.matte;
  let pixelCenter = vec2f(px) + vec2f(0.5);

  // Cooperatively stage 16 LayerDescs at a time into on-chip workgroup shared memory.
  var cursor = 0u;
  while (cursor < span.count) {
    let batch = min(16u, span.count - cursor);
    if (lidx < batch) {
      let layerIdx = tileLists[span.start + cursor + lidx];
      wgLayers[lidx] = layers[layerIdx];
      wgFlags[lidx] = layerFlags[layerIdx];
    }
    workgroupBarrier();

    if (inBounds) {
      for (var k = 0u; k < batch; k++) {
        let l = wgLayers[k];
        let fl = wgFlags[k];
        let mode = l.mode & 0x1fffffffu;
        let col = evalLayer(pixelCenter, l, fl);
        acc = over(acc, col * l.alpha, mode);
        ${quantizeHalf ? 'acc = quantizeToF16(acc);' : ''}
      }
    }
    workgroupBarrier();
    cursor += batch;
  }

  if (inBounds) {
    textureStore(outFinal, vec2i(px), clamp(acc, vec4f(0.0), vec4f(1.0)));
  }
}
`;
}

/**
 * Single-pass workgroup-shared-memory H+V Gaussian blur compute shader (Leap 3):
 * Loads a 16×16 tile + 8 px halo (32×32 = 1024 floats = 4 KiB) into `var<workgroup>`,
 * runs horizontal blur in shared memory, barrier, then vertical blur — 1 dispatch,
 * zero intermediate global VRAM texture.
 */
export const WORKGROUP_HV_BLUR_WGSL = /* wgsl */ `
struct BlurParams {
  width: u32,
  height: u32,
  sigma: f32,
  radius: i32,
};

@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var dstTex: texture_storage_2d<r32float, write>;
@group(0) @binding(2) var<uniform> p: BlurParams;

var<workgroup> tileA: array<f32, 1024>; // 32 x 32
var<workgroup> tileB: array<f32, 1024>; // 32 x 32

@compute @workgroup_size(16, 16, 1)
fn main(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let baseX = i32(wg.x * 16u) - 8;
  let baseY = i32(wg.y * 16u) - 8;
  let wMax = i32(p.width) - 1;
  let hMax = i32(p.height) - 1;

  // Each thread loads 4 texels to fill the 32x32 shared-memory patch.
  for (var dy = 0u; dy < 2u; dy++) {
    for (var dx = 0u; dx < 2u; dx++) {
      let sx = lid.x + dx * 16u;
      let sy = lid.y + dy * 16u;
      let gx = clamp(baseX + i32(sx), 0, wMax);
      let gy = clamp(baseY + i32(sy), 0, hMax);
      tileA[sy * 32u + sx] = textureLoad(srcTex, vec2i(gx, gy), 0).r;
    }
  }
  workgroupBarrier();

  let r = min(8i, max(1i, p.radius));
  let inv2s2 = 1.0 / (2.0 * max(0.01, p.sigma * p.sigma));

  // Horizontal pass into tileB (for rows needed by vertical pass).
  for (var dy = 0u; dy < 2u; dy++) {
    let sy = lid.y + dy * 16u;
    let sx = lid.x + 8u;
    var acc = 0.0;
    var wsum = 0.0;
    for (var k = -r; k <= r; k++) {
      let w = exp(-f32(k * k) * inv2s2);
      acc += tileA[sy * 32u + u32(i32(sx) + k)] * w;
      wsum += w;
    }
    tileB[sy * 32u + sx] = acc / max(1e-6, wsum);
  }
  workgroupBarrier();

  // Vertical pass out to dstTex.
  let outX = wg.x * 16u + lid.x;
  let outY = wg.y * 16u + lid.y;
  if (outX >= p.width || outY >= p.height) { return; }
  let cx = lid.x + 8u;
  let cy = lid.y + 8u;
  var acc = 0.0;
  var wsum = 0.0;
  for (var k = -r; k <= r; k++) {
    let w = exp(-f32(k * k) * inv2s2);
    acc += tileB[u32(i32(cy) + k) * 32u + cx] * w;
    wsum += w;
  }
  textureStore(dstTex, vec2i(i32(outX), i32(outY)), vec4f(acc / max(1e-6, wsum), 0.0, 0.0, 1.0));
}
`;
