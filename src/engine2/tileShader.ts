import blend from '../gpu/blend.wgsl?raw';
import {
  INLINE_ADJUSTMENT_WGSL,
  MAX_INLINE_GROUP_DEPTH,
  OP_ADJUSTMENT,
  OP_GROUP_BEGIN_ISOLATED,
  OP_GROUP_BEGIN_PASSTHROUGH,
  OP_GROUP_END,
} from './groupAdjustShader';

/** Screen tile side in pixels; matches the compute workgroup size (16 x 16 = 256 threads). */
export const SCREEN_TILE = 16;

/** Per-screen-tile flags for `buildFullTileCompositorWGSL`. */
export const TILE_FLAG_KEEP_PREV = 1;
export const TILE_FLAG_CACHED = 2;

/** Default maximum number of layer entries processed per compute dispatch to avoid GPU TDR resets. */
export const DEFAULT_CHUNK_LAYERS = 64;

/** Sentinel entry used to pad a tile list so a clipping group never straddles a chunk boundary. */
export const ENTRY_NOOP = 0xffffffff;

/** Layer flag bits stored in the per-entry `entryFlags` word of each screen tile's layer list. */
export const ENTRY_CLIP_BASE = 1;
export const ENTRY_CLIP_CHILD = 2;
export const ENTRY_CLIP_END = 4;

/**
 * Single-pass (chunk-splittable) tiled compute compositor shader for Engine 2.
 *
 * Reuses `src/gpu/blend.wgsl` verbatim so every blend mode matches the existing
 * GPU compositor. Each 16x16 workgroup owns one screen tile and walks that
 * tile's compact bottom-to-top layer list in registers, handling:
 * - all 17 BLEND_MODES,
 * - opacity,
 * - per-layer masks,
 * - clipping groups (base + arbitrary clipped children in registers),
 * - scale (uniform & non-uniform) and rotation,
 * - full, 1/4, and 1/16 atlas mip levels.
 *
 * Deep tile lists are split into bounded chunks (`sliceStart..sliceEnd`) so no
 * single GPU dispatch can exceed the browser/OS watchdog (TDR) timeout.
 */
export function buildTileCompositorWGSL(quantizeHalf: boolean): string {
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

struct TileMeta {
  start: u32,
  count: u32,
};

struct DispatchParams {
  origin: vec2f,
  viewScale: f32,
  snap: u32,
  outDims: vec2u,
  tilesX: u32,
  sliceStart: u32,
  sliceLen: u32,
  isFirst: u32,
  isLast: u32,
  _pad: u32,
  matte: vec4f,
};

@group(0) @binding(0) var atlas: texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read> layers: array<LayerDesc>;
@group(0) @binding(2) var<storage, read> pages: array<vec2u>;
@group(0) @binding(3) var<storage, read> tileMeta: array<TileMeta>;
@group(0) @binding(4) var<storage, read> tileEntries: array<u32>;
@group(0) @binding(5) var prevAccum: texture_2d<f32>;
@group(0) @binding(6) var outAccum: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var outFinal: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(8) var<uniform> u: DispatchParams;

fn sampleTile(q: vec2i, l: LayerDesc, mask: bool, lvl: u32) -> vec4f {
  let dims = select(l.dims, l.maskDims, mask);
  let f = select(1u, select(4u, 16u, lvl == 2u), lvl > 0u);
  let ldims = (dims + vec2u(f - 1u)) / f;
  if (any(q < vec2i(0)) || any(q >= vec2i(ldims))) {
    return vec4f(0.0);
  }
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

fn evalLayer(pixelCenter: vec2f, l: LayerDesc) -> vec4f {
  let texel = (l.mode >> 31u) == 1u;
  let lvl = (l.mode >> 29u) & 3u;
  var at = u.origin + pixelCenter / u.viewScale;
  if (u.snap == 1u && u.viewScale > 1.0 && !texel) {
    at = floor(at) + vec2f(0.5);
  }
  let d = at - l.position;
  var q = d / l.scale - vec2f(0.5);
  if (l.plane.x != 0.0) {
    let e = vec2f(l.turn.x * d.x + l.turn.y * d.y, -l.turn.y * d.x + l.turn.x * d.y);
    q = e / l.plane - vec2f(0.5);
  }
  if (texel) {
    q = floor(q + vec2f(0.5));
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
) {
  let px = wg.xy * ${SCREEN_TILE}u + lid.xy;
  if (px.x >= u.outDims.x || px.y >= u.outDims.y) {
    return;
  }

  let tileIdx = wg.y * u.tilesX + wg.x;
  let tmeta = tileMeta[tileIdx];

  var acc: vec4f;
  if (u.isFirst != 0u) {
    acc = u.matte;
  } else {
    acc = textureLoad(prevAccum, vec2i(px), 0);
  }

  let start = u.sliceStart;
  if (start < tmeta.count) {
    let end = min(tmeta.count, start + u.sliceLen);
    let pixelCenter = vec2f(px) + vec2f(0.5);

    var inClip = false;
    var clipGroup = vec4f(0.0);
    var clipShapeA = 0.0;
    var clipBaseAlpha = 1.0;
    var clipBaseMode = 0u;

    for (var idx = start; idx < end; idx++) {
      let packed = tileEntries[tmeta.start + idx];
      if (packed == 0xffffffffu) { continue; }
      let layerIdx = packed & 0x00ffffffu;
      let flags = packed >> 24u;
      let l = layers[layerIdx];
      let mode = l.mode & 0x1fffffffu;
      let col = evalLayer(pixelCenter, l);

      if ((flags & ${ENTRY_CLIP_BASE}u) != 0u) {
        inClip = true;
        clipGroup = col;
        clipShapeA = col.a;
        clipBaseAlpha = l.alpha;
        clipBaseMode = mode;
        ${quantizeHalf ? 'clipGroup = quantizeToF16(clipGroup);' : ''}
      } else if ((flags & ${ENTRY_CLIP_CHILD}u) != 0u) {
        if (inClip) {
          clipGroup = over(clipGroup, col * (l.alpha * clipShapeA), mode);
          ${quantizeHalf ? 'clipGroup = quantizeToF16(clipGroup);' : ''}
        }
        if ((flags & ${ENTRY_CLIP_END}u) != 0u) {
          if (inClip) {
            acc = over(acc, clipGroup * clipBaseAlpha, clipBaseMode);
            ${quantizeHalf ? 'acc = quantizeToF16(acc);' : ''}
            inClip = false;
          }
        }
      } else {
        acc = over(acc, col * l.alpha, mode);
        ${quantizeHalf ? 'acc = quantizeToF16(acc);' : ''}
      }
    }

    if (inClip) {
      acc = over(acc, clipGroup * clipBaseAlpha, clipBaseMode);
      ${quantizeHalf ? 'acc = quantizeToF16(acc);' : ''}
    }
  }

  if (u.isLast != 0u) {
    textureStore(outFinal, vec2i(px), clamp(acc, vec4f(0.0), vec4f(1.0)));
  } else {
    textureStore(outAccum, vec2i(px), acc);
  }
}
`;
}

/** Tiny fullscreen blit shader to present the premultiplied rgba8unorm output texture to a WebGPU canvas. */
export const BLIT_WGSL = /* wgsl */ `
@group(0) @binding(0) var srcTex: texture_2d<f32>;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  return textureLoad(srcTex, vec2i(pos.xy), 0);
}
`;

/**
 * Full Stage 3 tiled compute compositor shader for `engine2.worker.ts`:
 * extends the Stage 0 shader with nested groups (isolated & pass-through up to
 * depth 8 in registers), group masks, inline pixel-local adjustments, and
 * safe `TILE_FLAG_KEEP_PREV` / `TILE_FLAG_CACHED` preservation from `prevFinal`.
 */
export function buildFullTileCompositorWGSL(quantizeHalf: boolean): string {
  return /* wgsl */ `${blend}
${INLINE_ADJUSTMENT_WGSL}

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

struct FullTileMeta {
  start: u32,
  count: u32,
  flags: u32,
  _pad: u32,
};

struct DispatchParams {
  origin: vec2f,
  viewScale: f32,
  snap: u32,
  outDims: vec2u,
  tilesX: u32,
  sliceStart: u32,
  sliceLen: u32,
  isFirst: u32,
  isLast: u32,
  _pad: u32,
  matte: vec4f,
};

@group(0) @binding(0) var atlas: texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read> layers: array<LayerDesc>;
@group(0) @binding(2) var<storage, read> pages: array<vec2u>;
@group(0) @binding(3) var<storage, read> tileMeta: array<FullTileMeta>;
@group(0) @binding(4) var<storage, read> tileEntries: array<u32>;
@group(0) @binding(5) var prevAccum: texture_2d<f32>;
@group(0) @binding(6) var outAccum: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var outFinal: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(8) var<uniform> u: DispatchParams;
@group(0) @binding(9) var<storage, read> adjustments: array<AdjDesc>;
@group(0) @binding(10) var prevFinal: texture_2d<f32>;

fn sampleTile(q: vec2i, l: LayerDesc, mask: bool, lvl: u32) -> vec4f {
  let dims = select(l.dims, l.maskDims, mask);
  let f = select(1u, select(4u, 16u, lvl == 2u), lvl > 0u);
  let ldims = (dims + vec2u(f - 1u)) / f;
  if (any(q < vec2i(0)) || any(q >= vec2i(ldims))) {
    return vec4f(0.0);
  }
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

fn evalMaskOnly(pixelCenter: vec2f, l: LayerDesc) -> f32 {
  if (l.maskEnabled == 0u) { return 1.0; }
  let lvl = (l.mode >> 29u) & 3u;
  let at = u.origin + pixelCenter / u.viewScale;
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
  return mix(
    mix(sampleTile(a, l, true, lvl).a, sampleTile(a + vec2i(1, 0), l, true, lvl).a, fr.x),
    mix(sampleTile(a + vec2i(0, 1), l, true, lvl).a, sampleTile(a + vec2i(1, 1), l, true, lvl).a, fr.x),
    fr.y,
  );
}

fn evalLayer(pixelCenter: vec2f, l: LayerDesc) -> vec4f {
  let texel = (l.mode >> 31u) == 1u;
  let lvl = (l.mode >> 29u) & 3u;
  var at = u.origin + pixelCenter / u.viewScale;
  if (u.snap == 1u && u.viewScale > 1.0 && !texel) {
    at = floor(at) + vec2f(0.5);
  }
  let d = at - l.position;
  var q = d / l.scale - vec2f(0.5);
  if (l.plane.x != 0.0) {
    let e = vec2f(l.turn.x * d.x + l.turn.y * d.y, -l.turn.y * d.x + l.turn.x * d.y);
    q = e / l.plane - vec2f(0.5);
  }
  if (texel) {
    q = floor(q + vec2f(0.5));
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
) {
  let px = wg.xy * ${SCREEN_TILE}u + lid.xy;
  if (px.x >= u.outDims.x || px.y >= u.outDims.y) { return; }

  let tileIdx = wg.y * u.tilesX + wg.x;
  let tmeta = tileMeta[tileIdx];

  // Safe readiness (2.5): keep previous valid screen tile when cached or inputs are missing.
  if ((tmeta.flags & (${TILE_FLAG_KEEP_PREV}u | ${TILE_FLAG_CACHED}u)) != 0u) {
    if (u.isLast != 0u) {
      let prev = textureLoad(prevFinal, vec2i(px), 0);
      textureStore(outFinal, vec2i(px), prev);
    }
    return;
  }

  var acc = select(textureLoad(prevAccum, vec2i(px), 0), u.matte, u.isFirst != 0u);
  let start = u.sliceStart;
  if (start < tmeta.count) {
    let end = min(tmeta.count, start + u.sliceLen);
    let pixelCenter = vec2f(px) + vec2f(0.5);

    var inClip = false;
    var clipGroup = vec4f(0.0);
    var clipShapeA = 0.0;
    var clipBaseAlpha = 1.0;
    var clipBaseMode = 0u;
    var grpStack: array<GroupFrame, ${MAX_INLINE_GROUP_DEPTH}>;
    var grpDepth = 0u;

    for (var idx = start; idx < end; idx++) {
      let packed = tileEntries[tmeta.start + idx];
      if (packed == 0xffffffffu) { continue; }
      let layerIdx = packed & 0x00ffffffu;
      let clipFlags = (packed >> 24u) & 7u;
      let op = (packed >> 27u) & 7u;
      let l = layers[layerIdx];
      let mode = l.mode & 0x1fffffffu;

      if (op == ${OP_GROUP_BEGIN_ISOLATED}u || op == ${OP_GROUP_BEGIN_PASSTHROUGH}u) {
        if (grpDepth < ${MAX_INLINE_GROUP_DEPTH}u) {
          let isPt = select(0u, 1u, op == ${OP_GROUP_BEGIN_PASSTHROUGH}u);
          let gMask = evalMaskOnly(pixelCenter, l);
          grpStack[grpDepth] = GroupFrame(acc, l.alpha, mode, isPt, gMask);
          grpDepth += 1u;
          if (isPt == 0u) { acc = vec4f(0.0); }
        }
        continue;
      }
      if (op == ${OP_GROUP_END}u) {
        if (grpDepth > 0u) {
          grpDepth -= 1u;
          let gf = grpStack[grpDepth];
          if (gf.passThrough != 0u) {
            acc = mix(gf.savedAcc, acc, clamp(gf.opacity * gf.mask, 0.0, 1.0));
          } else {
            acc = over(gf.savedAcc, acc * (gf.opacity * gf.mask), gf.mode);
          }
          ${quantizeHalf ? 'acc = quantizeToF16(acc);' : ''}
        }
        continue;
      }
      if (op == ${OP_ADJUSTMENT}u) {
        let aMask = evalMaskOnly(pixelCenter, l);
        acc = applyInlineAdjustment(acc, adjustments[layerIdx], l.alpha, aMask);
        ${quantizeHalf ? 'acc = quantizeToF16(acc);' : ''}
        continue;
      }

      let col = evalLayer(pixelCenter, l);
      if ((clipFlags & ${ENTRY_CLIP_BASE}u) != 0u) {
        inClip = true;
        clipGroup = col;
        clipShapeA = col.a;
        clipBaseAlpha = l.alpha;
        clipBaseMode = mode;
        ${quantizeHalf ? 'clipGroup = quantizeToF16(clipGroup);' : ''}
      } else if ((clipFlags & ${ENTRY_CLIP_CHILD}u) != 0u) {
        if (inClip) {
          clipGroup = over(clipGroup, col * (l.alpha * clipShapeA), mode);
          ${quantizeHalf ? 'clipGroup = quantizeToF16(clipGroup);' : ''}
        }
        if ((clipFlags & ${ENTRY_CLIP_END}u) != 0u) {
          if (inClip) {
            acc = over(acc, clipGroup * clipBaseAlpha, clipBaseMode);
            ${quantizeHalf ? 'acc = quantizeToF16(acc);' : ''}
            inClip = false;
          }
        }
      } else {
        acc = over(acc, col * l.alpha, mode);
        ${quantizeHalf ? 'acc = quantizeToF16(acc);' : ''}
      }
    }

    if (inClip) {
      acc = over(acc, clipGroup * clipBaseAlpha, clipBaseMode);
      ${quantizeHalf ? 'acc = quantizeToF16(acc);' : ''}
    }
    while (grpDepth > 0u) {
      grpDepth -= 1u;
      let gf = grpStack[grpDepth];
      if (gf.passThrough != 0u) {
        acc = mix(gf.savedAcc, acc, clamp(gf.opacity * gf.mask, 0.0, 1.0));
      } else {
        acc = over(gf.savedAcc, acc * (gf.opacity * gf.mask), gf.mode);
      }
    }
  }

  if (u.isLast != 0u) {
    textureStore(outFinal, vec2i(px), clamp(acc, vec4f(0.0), vec4f(1.0)));
  } else {
    textureStore(outAccum, vec2i(px), acc);
  }
}
`;
}
