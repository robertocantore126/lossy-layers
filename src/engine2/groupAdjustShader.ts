import type { Layer } from '../core/types';

/**
 * Extended opcode / entry flags for Engine 2's Stage 3.1 single-pass shader:
 * supports isolated groups, pass-through groups with opacity/mask crossfade,
 * nested groups up to depth 8 in per-thread registers, and inline pixel-local
 * adjustment layers without extra render passes.
 */
export const OP_LAYER = 0;
export const OP_GROUP_BEGIN_ISOLATED = 1;
export const OP_GROUP_BEGIN_PASSTHROUGH = 2;
export const OP_GROUP_END = 3;
export const OP_ADJUSTMENT = 4;

export const ADJ_NONE = 0;
export const ADJ_INVERT = 1;
export const ADJ_LEVELS = 2; // brightness, contrast, saturate, hueRad
export const ADJ_POSTERIZE = 3; // levels
export const ADJ_THRESHOLD = 4; // threshold (0..1)
export const ADJ_EXPOSURE = 5; // exposure, offset, gamma
export const ADJ_BW = 6; // r, g, b weights

export interface InlineAdjustmentParams {
  kind: number;
  p0: number;
  p1: number;
  p2: number;
  p3: number;
}

/**
 * Extract inline pixel-local adjustment parameters for an adjustment layer,
 * or return `null` if the adjustment requires spatial/3D-LUT evaluation.
 */
export function extractInlineAdjustment(layer: Layer): InlineAdjustmentParams | null {
  if (layer.kind !== 'adjustment' || !layer.adjustment) return null;
  const { filterId, values } = layer.adjustment;
  const num = (k: string, def: number): number => {
    const v = (values as Record<string, unknown>)[k];
    return typeof v === 'number' && Number.isFinite(v) ? v : def;
  };
  switch (filterId) {
    case 'invert':
      return { kind: ADJ_INVERT, p0: 0, p1: 0, p2: 0, p3: 0 };
    case 'levels':
    case 'brightness-contrast':
    case 'hue-saturation': {
      const br = num('brightness', 100) / 100;
      const ct = num('contrast', 100) / 100;
      const sat = num('saturate', 100) / 100;
      const hue = (num('hue', 0) * Math.PI) / 180;
      return { kind: ADJ_LEVELS, p0: br, p1: ct, p2: sat, p3: hue };
    }
    case 'posterize':
      return { kind: ADJ_POSTERIZE, p0: Math.max(2, num('levels', 4)), p1: 0, p2: 0, p3: 0 };
    case 'threshold':
      return { kind: ADJ_THRESHOLD, p0: num('threshold', 128) / 255, p1: 0, p2: 0, p3: 0 };
    case 'exposure':
      return {
        kind: ADJ_EXPOSURE,
        p0: Math.pow(2, num('exposure', 0)),
        p1: num('offset', 0),
        p2: Math.max(0.01, num('gamma', 1)),
        p3: 0,
      };
    case 'black-white':
    case 'desaturate':
      return { kind: ADJ_BW, p0: 0.299, p1: 0.587, p2: 0.114, p3: 0 };
    default:
      return null;
  }
}

/**
 * WGSL helper snippet injected into Engine 2's Stage 3 tile compute shader for
 * inline pixel-local adjustments and nested group stack management (depth <= 8).
 */
export const INLINE_ADJUSTMENT_WGSL = /* wgsl */ `
struct AdjDesc {
  kind: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
  p: vec4f,
};

fn applyInlineAdjustment(premul: vec4f, adj: AdjDesc, alpha: f32, mask: f32) -> vec4f {
  let w = clamp(alpha * mask, 0.0, 1.0);
  if (w <= 0.0 || premul.a <= 1e-6) {
    return premul;
  }
  var rgb = clamp(premul.rgb / premul.a, vec3f(0.0), vec3f(1.0));
  switch (adj.kind) {
    case 1u: { // Invert
      rgb = vec3f(1.0) - rgb;
    }
    case 2u: { // Levels / Brightness / Contrast / Saturate / Hue
      let br = adj.p.x;
      let ct = adj.p.y;
      let sat = adj.p.z;
      let hue = adj.p.w;
      rgb = (rgb * br - vec3f(0.5)) * ct + vec3f(0.5);
      let l = dot(rgb, vec3f(0.2126, 0.7152, 0.0722));
      rgb = mix(vec3f(l), rgb, sat);
      if (abs(hue) > 1e-5) {
        let co = cos(hue);
        let si = sin(hue);
        let r = rgb.r * (0.213 + 0.787 * co - 0.213 * si) + rgb.g * (0.715 - 0.715 * co - 0.715 * si) + rgb.b * (0.072 - 0.072 * co + 0.928 * si);
        let g = rgb.r * (0.213 - 0.213 * co + 0.143 * si) + rgb.g * (0.715 + 0.285 * co + 0.140 * si) + rgb.b * (0.072 - 0.072 * co - 0.283 * si);
        let b = rgb.r * (0.213 - 0.213 * co - 0.787 * si) + rgb.g * (0.715 - 0.715 * co + 0.715 * si) + rgb.b * (0.072 + 0.928 * co + 0.072 * si);
        rgb = vec3f(r, g, b);
      }
      rgb = clamp(rgb, vec3f(0.0), vec3f(1.0));
    }
    case 3u: { // Posterize
      let steps = max(2.0, adj.p.x) - 1.0;
      rgb = floor(rgb * steps + vec3f(0.5)) / steps;
    }
    case 4u: { // Threshold
      let l = dot(rgb, vec3f(0.299, 0.587, 0.114));
      rgb = select(vec3f(0.0), vec3f(1.0), l >= adj.p.x);
    }
    case 5u: { // Exposure
      rgb = clamp(pow(max(vec3f(0.0), rgb * adj.p.x + vec3f(adj.p.y)), vec3f(1.0 / adj.p.z)), vec3f(0.0), vec3f(1.0));
    }
    case 6u: { // Black & White / Desaturate
      let l = dot(rgb, adj.p.xyz);
      rgb = vec3f(clamp(l, 0.0, 1.0));
    }
    default: {}
  }
  let adjusted = vec4f(rgb * premul.a, premul.a);
  return mix(premul, adjusted, w);
}

struct GroupFrame {
  savedAcc: vec4f,
  opacity: f32,
  mode: u32,
  passThrough: u32,
  mask: f32,
};
`;

/** Maximum nested group depth supported directly in per-thread WGSL registers. */
export const MAX_INLINE_GROUP_DEPTH = 8;
