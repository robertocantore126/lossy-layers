import type { BlendMode } from '../core/types';

/**
 * Layer styles: the Photoshop set of effects that are computed from a layer's
 * shape (its alpha) rather than stored as pixels, so they follow every edit.
 *
 * A style object is immutable. History snapshots copy layers shallowly, so an
 * edit must replace `layer.styles` (and the effect it touches) with a new
 * object; mutating one in place would rewrite every snapshot that shares it.
 * The compositor relies on the same rule: a style is cached by identity.
 *
 * Distances and sizes are in document pixels, opacities 0..1, and the spread,
 * choke and depth amounts in percent, the units the Photoshop dialog uses.
 */

export interface FxCommon {
  enabled: boolean;
  blend: BlendMode;
  opacity: number;
}

export interface ShadowFx extends FxCommon {
  color: string;
  /** Where the light comes from, in degrees; the shadow falls the other way. */
  angle: number;
  distance: number;
  /** Spread for a drop shadow, choke for an inner one. */
  spread: number;
  size: number;
}

export interface GlowFx extends FxCommon {
  color: string;
  spread: number;
  size: number;
}

export interface InnerGlowFx extends GlowFx {
  source: 'edge' | 'center';
}

export type StrokePosition = 'outside' | 'inside' | 'center';

export interface StrokeFx extends FxCommon {
  color: string;
  size: number;
  position: StrokePosition;
}

export interface ColorOverlayFx extends FxCommon {
  color: string;
}

export interface GradientOverlayFx extends FxCommon {
  from: string;
  to: string;
  angle: number;
  /** Percent of the layer's bounds the ramp spans. */
  scale: number;
  style: 'linear' | 'radial';
  reverse: boolean;
}

export type BevelStyle = 'inner' | 'outer' | 'emboss' | 'pillow';

export interface BevelFx {
  enabled: boolean;
  style: BevelStyle;
  technique: 'smooth' | 'chisel';
  depth: number;
  direction: 'up' | 'down';
  size: number;
  soften: number;
  angle: number;
  altitude: number;
  highlightColor: string;
  highlightBlend: BlendMode;
  highlightOpacity: number;
  shadowColor: string;
  shadowBlend: BlendMode;
  shadowOpacity: number;
}

export interface LayerStyle {
  /** Opacity of the layer's own pixels only; effects keep theirs. */
  fillOpacity: number;
  dropShadow: ShadowFx;
  innerShadow: ShadowFx;
  outerGlow: GlowFx;
  innerGlow: InnerGlowFx;
  bevel: BevelFx;
  colorOverlay: ColorOverlayFx;
  gradientOverlay: GradientOverlayFx;
  stroke: StrokeFx;
}

export type EffectKey = Exclude<keyof LayerStyle, 'fillOpacity'>;

/** Dialog order, top to bottom, which is also the reverse of paint order. */
export const EFFECT_KEYS: readonly EffectKey[] = [
  'bevel', 'stroke', 'innerShadow', 'innerGlow', 'colorOverlay', 'gradientOverlay', 'outerGlow', 'dropShadow',
];

export const EFFECT_LABELS: Record<EffectKey, string> = {
  bevel: 'Bevel & Emboss',
  stroke: 'Stroke',
  innerShadow: 'Inner Shadow',
  innerGlow: 'Inner Glow',
  colorOverlay: 'Color Overlay',
  gradientOverlay: 'Gradient Overlay',
  outerGlow: 'Outer Glow',
  dropShadow: 'Drop Shadow',
};

/** Photoshop's defaults, every effect switched off. */
export function defaultStyle(): LayerStyle {
  return {
    fillOpacity: 1,
    dropShadow: {
      enabled: false, blend: 'multiply', opacity: 0.75, color: '#000000',
      angle: 120, distance: 5, spread: 0, size: 5,
    },
    innerShadow: {
      enabled: false, blend: 'multiply', opacity: 0.75, color: '#000000',
      angle: 120, distance: 5, spread: 0, size: 5,
    },
    outerGlow: {
      enabled: false, blend: 'screen', opacity: 0.75, color: '#ffffbe', spread: 0, size: 5,
    },
    innerGlow: {
      enabled: false, blend: 'screen', opacity: 0.75, color: '#ffffbe', spread: 0, size: 5, source: 'edge',
    },
    bevel: {
      enabled: false, style: 'inner', technique: 'smooth', depth: 100, direction: 'up',
      size: 5, soften: 0, angle: 120, altitude: 30,
      highlightColor: '#ffffff', highlightBlend: 'screen', highlightOpacity: 0.75,
      shadowColor: '#000000', shadowBlend: 'multiply', shadowOpacity: 0.75,
    },
    colorOverlay: { enabled: false, blend: 'source-over', opacity: 1, color: '#ff0000' },
    gradientOverlay: {
      enabled: false, blend: 'source-over', opacity: 1, from: '#000000', to: '#ffffff',
      angle: 90, scale: 100, style: 'linear', reverse: false,
    },
    stroke: { enabled: false, blend: 'source-over', opacity: 1, color: '#000000', size: 3, position: 'outside' },
  };
}

/** True when the style would change how the layer looks. */
export function styleIsActive(s: LayerStyle | null | undefined): s is LayerStyle {
  if (!s) return false;
  if (s.fillOpacity < 1) return true;
  return EFFECT_KEYS.some((k) => s[k].enabled);
}

/** Replace one field of one effect, returning a new style (see the note at the top). */
export function withEffect<K extends EffectKey>(s: LayerStyle, key: K, patch: Partial<LayerStyle[K]>): LayerStyle {
  return { ...s, [key]: { ...s[key], ...patch } };
}

/**
 * Rebuild a style read from a file, filling anything missing with defaults
 * and dropping anything unknown, so a damaged or older project still opens.
 */
export function normalizeStyle(raw: unknown): LayerStyle | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const d = defaultStyle();
  const out: LayerStyle = { ...d };
  if (typeof r['fillOpacity'] === 'number') out.fillOpacity = Math.max(0, Math.min(1, r['fillOpacity']));
  for (const k of EFFECT_KEYS) {
    const src = r[k];
    if (typeof src !== 'object' || src === null) continue;
    const base = d[k] as unknown as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...base };
    for (const field of Object.keys(base)) {
      const v = (src as Record<string, unknown>)[field];
      if (typeof v === typeof base[field]) merged[field] = v;
    }
    (out as unknown as Record<string, unknown>)[k] = merged;
  }
  return out;
}

/** A few ready-made looks, applied over whatever the layer has. */
export const STYLE_PRESETS: readonly { id: string; label: string; make: () => LayerStyle }[] = [
  {
    id: 'emboss',
    label: 'Bevel',
    make: () => {
      const s = defaultStyle();
      return withEffect(withEffect(s, 'bevel', { enabled: true, size: 12, depth: 150 }), 'dropShadow', { enabled: true, opacity: 0.5 });
    },
  },
  {
    id: 'pillow',
    label: 'Pillow',
    make: () => withEffect(defaultStyle(), 'bevel', { enabled: true, style: 'pillow', size: 10, depth: 200 }),
  },
  {
    id: 'chisel',
    label: 'Chisel',
    make: () => withEffect(defaultStyle(), 'bevel', {
      enabled: true, technique: 'chisel', size: 14, depth: 300, altitude: 40,
    }),
  },
  {
    id: 'sticker',
    label: 'Sticker',
    make: () => {
      let s = withEffect(defaultStyle(), 'stroke', { enabled: true, size: 10, color: '#ffffff' });
      s = withEffect(s, 'dropShadow', { enabled: true, distance: 8, size: 12, opacity: 0.6 });
      return s;
    },
  },
  {
    id: 'neon',
    label: 'Neon',
    make: () => {
      let s = withEffect(defaultStyle(), 'outerGlow', { enabled: true, color: '#00e5ff', size: 24, spread: 10, opacity: 0.9 });
      s = withEffect(s, 'innerGlow', { enabled: true, color: '#ffffff', size: 6, opacity: 0.8 });
      s = withEffect(s, 'colorOverlay', { enabled: true, color: '#00b3ff', blend: 'screen', opacity: 0.6 });
      return s;
    },
  },
  {
    id: 'letterpress',
    label: 'Letterpress',
    make: () => {
      let s = withEffect(defaultStyle(), 'innerShadow', { enabled: true, distance: 3, size: 4, opacity: 0.7 });
      s = withEffect(s, 'dropShadow', {
        enabled: true, color: '#ffffff', blend: 'screen', opacity: 0.35, distance: 1, size: 0,
      });
      return s;
    },
  },
];
