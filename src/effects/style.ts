import type { BlendMode } from '../core/types';

/**
 * Layer styles: the Photoshop set of effects computed from a layer's shape
 * (its alpha) rather than stored as pixels, so they follow every edit.
 *
 * The model is PhotoCraft's: a style is a list of effects, so an effect kind
 * that Photoshop lets you stack (Drop Shadow, Inner Shadow, Stroke, Color and
 * Gradient Overlay) can appear several times, each instance with its own
 * settings and its own eye. The list is kept in the Layer Style dialog's
 * order, top to bottom, which is the reverse of paint order: the first item is
 * drawn last. Instances of one kind keep the order they were added in.
 *
 * A style object, and every effect in it, is immutable. History snapshots
 * copy layers shallowly, so an edit replaces `layer.styles` (and the item it
 * touches) with a new object; the compositor also caches by identity.
 *
 * Distances and sizes are in document pixels, opacities 0..1, spread, choke,
 * depth and range in percent, angles in degrees: the dialog's units.
 */

export type EffectKind =
  | 'bevelEmboss' | 'stroke' | 'innerShadow' | 'innerGlow' | 'satin'
  | 'colorOverlay' | 'gradientOverlay' | 'patternOverlay' | 'outerGlow' | 'dropShadow';

/** Dialog order, top to bottom; paint order is the reverse. */
export const EFFECT_KINDS: readonly EffectKind[] = [
  'bevelEmboss', 'stroke', 'innerShadow', 'innerGlow', 'satin',
  'colorOverlay', 'gradientOverlay', 'patternOverlay', 'outerGlow', 'dropShadow',
];

export const EFFECT_LABELS: Record<EffectKind, string> = {
  bevelEmboss: 'Bevel & Emboss',
  stroke: 'Stroke',
  innerShadow: 'Inner Shadow',
  innerGlow: 'Inner Glow',
  satin: 'Satin',
  colorOverlay: 'Color Overlay',
  gradientOverlay: 'Gradient Overlay',
  patternOverlay: 'Pattern Overlay',
  outerGlow: 'Outer Glow',
  dropShadow: 'Drop Shadow',
};

/** The kinds Photoshop lets you add more than once (the "+" in its dialog). */
export const MULTI_KINDS: ReadonlySet<EffectKind> = new Set(['stroke', 'innerShadow', 'colorOverlay', 'gradientOverlay', 'dropShadow']);
export const MAX_INSTANCES = 10;

/** Effects painted under the layer, against the backdrop. */
export const OUTER_KINDS: ReadonlySet<EffectKind> = new Set(['dropShadow', 'outerGlow']);

// ------------------------------------------------------------------ parts

/** Photoshop's contour presets: a curve applied to an effect's falloff. */
export type ContourId =
  | 'linear' | 'gaussian' | 'cone' | 'coneInverted' | 'ring' | 'ringDouble'
  | 'halfRound' | 'cove' | 'rollingSlope' | 'sawtooth';

export const CONTOURS: readonly { id: ContourId; label: string; f: (x: number) => number }[] = [
  { id: 'linear', label: 'Linear', f: (x) => x },
  { id: 'gaussian', label: 'Gaussian', f: (x) => x * x * (3 - 2 * x) },
  { id: 'cone', label: 'Cone', f: (x) => 1 - Math.abs(2 * x - 1) },
  { id: 'coneInverted', label: 'Cone - Inverted', f: (x) => Math.abs(2 * x - 1) },
  { id: 'ring', label: 'Ring', f: (x) => Math.sin(Math.PI * x) },
  { id: 'ringDouble', label: 'Ring - Double', f: (x) => Math.abs(Math.sin(2 * Math.PI * x)) },
  { id: 'halfRound', label: 'Half Round', f: (x) => Math.sqrt(Math.max(0, 1 - (1 - x) * (1 - x))) },
  { id: 'cove', label: 'Cove - Deep', f: (x) => x * x },
  { id: 'rollingSlope', label: 'Rolling Slope', f: (x) => Math.min(1, Math.max(0, x - 0.12 * Math.sin(2 * Math.PI * x))) },
  { id: 'sawtooth', label: 'Sawtooth', f: (x) => (x >= 1 ? 1 : (x * 3) % 1) },
];

export function contourOf(id: ContourId): (x: number) => number {
  return (CONTOURS.find((c) => c.id === id) ?? CONTOURS[0]!).f;
}

export interface GradientStop {
  /** 0..1 along the gradient. */
  at: number;
  color: string;
  /** 0..1 */
  opacity: number;
}

export interface GradientDef {
  stops: GradientStop[];
}

export type GradientStyle = 'linear' | 'radial' | 'angle' | 'reflected' | 'diamond';

export const GRADIENT_STYLES: readonly { value: GradientStyle; label: string }[] = [
  { value: 'linear', label: 'Linear' }, { value: 'radial', label: 'Radial' }, { value: 'angle', label: 'Angle' },
  { value: 'reflected', label: 'Reflected' }, { value: 'diamond', label: 'Diamond' },
];

const two = (a: string, b: string): GradientDef => ({ stops: [{ at: 0, color: a, opacity: 1 }, { at: 1, color: b, opacity: 1 }] });

export const GRADIENT_PRESETS: readonly { id: string; label: string; make: () => GradientDef }[] = [
  { id: 'blackWhite', label: 'Black, White', make: () => two('#000000', '#ffffff') },
  { id: 'whiteClear', label: 'White, Transparent', make: () => ({ stops: [{ at: 0, color: '#ffffff', opacity: 1 }, { at: 1, color: '#ffffff', opacity: 0 }] }) },
  { id: 'chrome', label: 'Chrome', make: () => ({ stops: [
    { at: 0, color: '#2a3b4c', opacity: 1 }, { at: 0.45, color: '#f2f5f8', opacity: 1 }, { at: 0.5, color: '#4f3a26', opacity: 1 },
    { at: 0.62, color: '#c9a77c', opacity: 1 }, { at: 1, color: '#ffffff', opacity: 1 },
  ] }) },
  { id: 'copper', label: 'Copper', make: () => ({ stops: [
    { at: 0, color: '#97461a', opacity: 1 }, { at: 0.4, color: '#fbd8c5', opacity: 1 }, { at: 0.7, color: '#6c2e0e', opacity: 1 }, { at: 1, color: '#f0ae86', opacity: 1 },
  ] }) },
  { id: 'rainbow', label: 'Spectrum', make: () => ({ stops: ['#ff0000', '#ffff00', '#00ff00', '#00ffff', '#0000ff', '#ff00ff', '#ff0000']
    .map((color, i, a) => ({ at: i / (a.length - 1), color, opacity: 1 })) }) },
  { id: 'sunset', label: 'Violet, Orange', make: () => two('#290a59', '#ff7c00') },
  { id: 'bluePink', label: 'Blue, Pink', make: () => two('#1e3cff', '#ff4fd8') },
];

/** A gradient's colour and opacity at `t` (0..1), as straight RGBA 0..255. */
export function sampleGradient(g: GradientDef, t: number): [number, number, number, number] {
  const stops = g.stops.length ? g.stops : two('#000000', '#ffffff').stops;
  const x = Math.max(0, Math.min(1, t));
  let i = 0;
  while (i < stops.length - 1 && stops[i + 1]!.at < x) i++;
  const a = stops[i]!;
  const b = stops[Math.min(stops.length - 1, i + 1)]!;
  const span = b.at - a.at;
  const k = span > 1e-6 ? Math.max(0, Math.min(1, (x - a.at) / span)) : x < a.at ? 0 : 1;
  const ca = hex(a.color), cb = hex(b.color);
  return [
    ca[0] + (cb[0] - ca[0]) * k, ca[1] + (cb[1] - ca[1]) * k, ca[2] + (cb[2] - ca[2]) * k,
    (a.opacity + (b.opacity - a.opacity) * k) * 255,
  ];
}

function hex(c: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(c.trim());
  if (!m) return [0, 0, 0];
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** The patterns Pattern Overlay and pattern strokes can use; drawn in `patterns.ts`. */
export const PATTERNS: readonly { id: string; label: string }[] = [
  { id: 'checker', label: 'Checkerboard' }, { id: 'dots', label: 'Dots' }, { id: 'stripes', label: 'Diagonal stripes' },
  { id: 'grid', label: 'Grid' }, { id: 'bricks', label: 'Bricks' }, { id: 'weave', label: 'Weave' },
  { id: 'noise', label: 'Noise' }, { id: 'halftone', label: 'Halftone' },
];

/** What a stroke is filled with. */
export type FxPaint =
  | { type: 'color'; color: string }
  | { type: 'gradient'; gradient: GradientDef; style: GradientStyle; angle: number; scale: number; reverse: boolean }
  | { type: 'pattern'; pattern: string; scale: number };

// ---------------------------------------------------------------- effects

interface Common {
  enabled: boolean;
  blend: BlendMode;
  opacity: number;
}

export interface DropShadowFx extends Common {
  kind: 'dropShadow';
  color: string;
  useGlobalLight: boolean;
  /** Where the light comes from; the shadow falls the other way. */
  angle: number;
  distance: number;
  spread: number;
  size: number;
  contour: ContourId;
  /** Layer Knocks Out Drop Shadow: none of it shows through the layer itself. */
  knockout: boolean;
}

export interface InnerShadowFx extends Common {
  kind: 'innerShadow';
  color: string;
  useGlobalLight: boolean;
  angle: number;
  distance: number;
  choke: number;
  size: number;
  contour: ContourId;
}

export interface OuterGlowFx extends Common {
  kind: 'outerGlow';
  fill: 'color' | 'gradient';
  color: string;
  gradient: GradientDef;
  technique: 'softer' | 'precise';
  spread: number;
  size: number;
  contour: ContourId;
}

export interface InnerGlowFx extends Common {
  kind: 'innerGlow';
  fill: 'color' | 'gradient';
  color: string;
  gradient: GradientDef;
  technique: 'softer' | 'precise';
  source: 'center' | 'edge';
  choke: number;
  size: number;
  contour: ContourId;
}

export interface SatinFx extends Common {
  kind: 'satin';
  color: string;
  angle: number;
  distance: number;
  size: number;
  contour: ContourId;
  invert: boolean;
}

export type BevelStyle = 'inner' | 'outer' | 'emboss' | 'pillow';

export interface BevelEmbossFx {
  kind: 'bevelEmboss';
  enabled: boolean;
  style: BevelStyle;
  technique: 'smooth' | 'chiselHard' | 'chiselSoft';
  depth: number;
  direction: 'up' | 'down';
  size: number;
  soften: number;
  useGlobalLight: boolean;
  angle: number;
  altitude: number;
  contour: ContourId;
  gloss: ContourId;
  highlightBlend: BlendMode;
  highlightColor: string;
  highlightOpacity: number;
  shadowBlend: BlendMode;
  shadowColor: string;
  shadowOpacity: number;
}

export type StrokePosition = 'outside' | 'inside' | 'center';

export interface StrokeFx extends Common {
  kind: 'stroke';
  size: number;
  position: StrokePosition;
  paint: FxPaint;
}

export interface ColorOverlayFx extends Common {
  kind: 'colorOverlay';
  color: string;
}

export interface GradientOverlayFx extends Common {
  kind: 'gradientOverlay';
  gradient: GradientDef;
  style: GradientStyle;
  angle: number;
  /** Percent of the layer's bounds the ramp spans. */
  scale: number;
  reverse: boolean;
}

export interface PatternOverlayFx extends Common {
  kind: 'patternOverlay';
  pattern: string;
  /** Percent. */
  scale: number;
}

export type Effect =
  | DropShadowFx | InnerShadowFx | OuterGlowFx | InnerGlowFx | SatinFx
  | BevelEmbossFx | StrokeFx | ColorOverlayFx | GradientOverlayFx | PatternOverlayFx;

export type EffectOf<K extends EffectKind> = Extract<Effect, { kind: K }>;

export interface LayerStyle {
  /** Opacity of the layer's own pixels only; effects keep theirs (Blending Options). */
  fillOpacity: number;
  /** The "Effects" eye in the Layers panel: hides every effect at once, keeping them. */
  effectsVisible: boolean;
  /** Dialog order, top first. */
  items: readonly Effect[];
}

/** Document-wide light that shadows, satin and bevels can share. */
export interface GlobalLight {
  angle: number;
  altitude: number;
}

export const DEFAULT_LIGHT: GlobalLight = { angle: 120, altitude: 30 };

// --------------------------------------------------------------- defaults

/** Photoshop's defaults for a newly added effect, switched on. */
export function defaultEffect<K extends EffectKind>(kind: K): EffectOf<K> {
  const make = (): Effect => {
    switch (kind) {
      case 'dropShadow': return {
        kind, enabled: true, blend: 'multiply', opacity: 0.75, color: '#000000', useGlobalLight: true,
        angle: 120, distance: 5, spread: 0, size: 5, contour: 'linear', knockout: true,
      };
      case 'innerShadow': return {
        kind, enabled: true, blend: 'multiply', opacity: 0.75, color: '#000000', useGlobalLight: true,
        angle: 120, distance: 5, choke: 0, size: 5, contour: 'linear',
      };
      case 'outerGlow': return {
        kind, enabled: true, blend: 'screen', opacity: 0.75, fill: 'color', color: '#ffffbe', gradient: GRADIENT_PRESETS[1]!.make(),
        technique: 'softer', spread: 0, size: 5, contour: 'linear',
      };
      case 'innerGlow': return {
        kind, enabled: true, blend: 'screen', opacity: 0.75, fill: 'color', color: '#ffffbe', gradient: GRADIENT_PRESETS[1]!.make(),
        technique: 'softer', source: 'edge', choke: 0, size: 5, contour: 'linear',
      };
      case 'satin': return {
        kind, enabled: true, blend: 'multiply', opacity: 0.5, color: '#000000', angle: 19, distance: 11, size: 14,
        contour: 'gaussian', invert: true,
      };
      case 'bevelEmboss': return {
        kind, enabled: true, style: 'inner', technique: 'smooth', depth: 100, direction: 'up', size: 5, soften: 0,
        useGlobalLight: true, angle: 120, altitude: 30, contour: 'linear', gloss: 'linear',
        highlightBlend: 'screen', highlightColor: '#ffffff', highlightOpacity: 0.75,
        shadowBlend: 'multiply', shadowColor: '#000000', shadowOpacity: 0.75,
      };
      case 'stroke': return {
        kind, enabled: true, blend: 'source-over', opacity: 1, size: 3, position: 'outside', paint: { type: 'color', color: '#000000' },
      };
      case 'colorOverlay': return { kind, enabled: true, blend: 'source-over', opacity: 1, color: '#ff0000' };
      case 'gradientOverlay': return {
        kind, enabled: true, blend: 'source-over', opacity: 1, gradient: GRADIENT_PRESETS[0]!.make(), style: 'linear',
        angle: 90, scale: 100, reverse: false,
      };
      case 'patternOverlay': return { kind, enabled: true, blend: 'source-over', opacity: 1, pattern: 'checker', scale: 100 };
    }
    throw new Error(`Unknown effect ${String(kind)}`);
  };
  return make() as EffectOf<K>;
}

export function emptyStyle(): LayerStyle {
  return { fillOpacity: 1, effectsVisible: true, items: [] };
}

/**
 * The effects a style carries. `items` is part of the type, but a style can
 * still reach the renderer in the pre-list shape (one slot per effect kind,
 * no `items`) when it is assigned by hand rather than read from a project,
 * which `normalizeStyle` handles on load. A frame must never be lost to that:
 * the style is treated as carrying no effects here, and `normalizeStyle` is
 * where the old slots are recovered.
 */
export function styleItems(s: LayerStyle): readonly Effect[] {
  return Array.isArray(s.items) ? s.items : [];
}

const scaledStyles = new WeakMap<LayerStyle, Map<number, LayerStyle>>();
const unscaled = new WeakMap<LayerStyle, { base: LayerStyle; k: number }>();
/** The style `scaleStyle` made `s` from, and the factor, if it made it. */
export function styleScaleOf(s: LayerStyle): { base: LayerStyle; k: number } | undefined {
  return unscaled.get(s);
}
/**
 * The style with every length in it multiplied by `k`: distances, sizes,
 * softening and pattern scale, which are document pixels. Percentages and
 * angles stay. For drawing a document whose coordinates were scaled by `k`
 * (a zoomed-out view): left alone, a 10 px glow drawn into a quarter-size
 * view spans 10 view pixels, four times its size in the document.
 * Cached, so one style keeps one scaled identity and effect caches hold.
 */
export function scaleStyle(s: LayerStyle | null | undefined, k: number): LayerStyle | null | undefined {
  if (!s || k === 1) return s;
  let byScale = scaledStyles.get(s);
  if (!byScale) { byScale = new Map(); scaledStyles.set(s, byScale); }
  const hit = byScale.get(k);
  if (hit) return hit;
  const items = styleItems(s).map((e): Effect => {
    const out = { ...e } as Effect & { distance?: number; size?: number; soften?: number; scale?: number; paint?: FxPaint };
    if (typeof out.distance === 'number') out.distance *= k;
    if (typeof out.size === 'number') out.size *= k;
    if (typeof out.soften === 'number') out.soften *= k;
    if (out.kind === 'patternOverlay') out.scale = (out.scale ?? 100) * k;
    if (out.kind === 'stroke' && out.paint?.type === 'pattern') out.paint = { ...out.paint, scale: out.paint.scale * k };
    return out;
  });
  const scaled: LayerStyle = { ...s, items };
  // Bounded: zoom levels are few, but continuous zoom would grow the map.
  if (byScale.size >= 8) byScale.clear();
  byScale.set(k, scaled);
  unscaled.set(scaled, { base: s, k });
  return scaled;
}

/** True when the style would change how the layer looks. */
export function styleIsActive(s: LayerStyle | null | undefined): s is LayerStyle {
  if (!s) return false;
  if (s.fillOpacity < 1) return true;
  return s.effectsVisible && styleItems(s).some((e) => e.enabled);
}

/** The items that render, top first. */
export function liveEffects(s: LayerStyle): Effect[] {
  return s.effectsVisible ? styleItems(s).filter((e) => e.enabled) : [];
}

// ---------------------------------------------------------------- editing

const rank = (k: EffectKind): number => EFFECT_KINDS.indexOf(k);

/** Items in dialog order; instances of one kind keep their relative order. */
export function sortItems(items: readonly Effect[]): Effect[] {
  return items.map((e, i) => ({ e, i })).sort((a, b) => rank(a.e.kind) - rank(b.e.kind) || a.i - b.i).map((x) => x.e);
}

export function withItems(s: LayerStyle | null | undefined, items: readonly Effect[]): LayerStyle {
  return { ...(s ?? emptyStyle()), items: sortItems(items) };
}

/** Replace fields of the item at `index`. */
export function patchItem(s: LayerStyle, index: number, patch: Partial<Effect>): LayerStyle {
  return { ...s, items: s.items.map((e, i) => (i === index ? ({ ...e, ...patch } as Effect) : e)) };
}

/**
 * Add an instance of `kind`, right above the instance at `after` when given
 * (Photoshop's "+"), or as the kind's first. Returns the new style and the
 * index the item landed at, or null when the kind is full.
 */
export function addItem(s: LayerStyle | null | undefined, kind: EffectKind, after: number | null = null, fx?: Effect): { style: LayerStyle; index: number } | null {
  const base = s ?? emptyStyle();
  const count = base.items.filter((e) => e.kind === kind).length;
  if (count >= (MULTI_KINDS.has(kind) ? MAX_INSTANCES : 1)) return null;
  const item = fx ?? defaultEffect(kind);
  const items = [...base.items];
  const at = after !== null && items[after]?.kind === kind ? after : items.findIndex((e) => e.kind === kind);
  if (at >= 0) items.splice(at, 0, item);
  else items.push(item);
  const sorted = sortItems(items);
  return { style: { ...base, items: sorted }, index: sorted.indexOf(item) };
}

export function removeItem(s: LayerStyle, index: number): LayerStyle {
  return { ...s, items: s.items.filter((_, i) => i !== index) };
}

/** "Effect 2" style names for repeated kinds, as the Layers panel and dialog show them. */
export function itemLabel(s: LayerStyle, index: number): string {
  const e = s.items[index];
  if (!e) return '';
  const same = s.items.filter((x) => x.kind === e.kind);
  return same.length > 1 ? `${EFFECT_LABELS[e.kind]} ${same.indexOf(e) + 1}` : EFFECT_LABELS[e.kind];
}

// ------------------------------------------------------------ normalizing

const BLENDS = new Set<string>([
  'source-over', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn', 'hard-light',
  'soft-light', 'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity',
]);

function cleanGradient(raw: unknown, fallback: GradientDef): GradientDef {
  const r = raw as { stops?: unknown } | null;
  if (!r || !Array.isArray(r.stops)) return fallback;
  const stops = r.stops
    .filter((s): s is GradientStop => !!s && typeof s.at === 'number' && typeof s.color === 'string')
    .map((s) => ({ at: Math.max(0, Math.min(1, s.at)), color: s.color, opacity: typeof s.opacity === 'number' ? Math.max(0, Math.min(1, s.opacity)) : 1 }))
    .sort((a, b) => a.at - b.at);
  return stops.length >= 2 ? { stops } : fallback;
}

function cleanPaint(raw: unknown, fallback: FxPaint): FxPaint {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== 'object') return fallback;
  if (r['type'] === 'color' && typeof r['color'] === 'string') return { type: 'color', color: r['color'] };
  if (r['type'] === 'gradient') {
    return {
      type: 'gradient', gradient: cleanGradient(r['gradient'], GRADIENT_PRESETS[0]!.make()),
      style: GRADIENT_STYLES.some((g) => g.value === r['style']) ? r['style'] as GradientStyle : 'linear',
      angle: typeof r['angle'] === 'number' ? r['angle'] : 90,
      scale: typeof r['scale'] === 'number' ? r['scale'] : 100,
      reverse: r['reverse'] === true,
    };
  }
  if (r['type'] === 'pattern' && typeof r['pattern'] === 'string') {
    return { type: 'pattern', pattern: r['pattern'], scale: typeof r['scale'] === 'number' ? r['scale'] : 100 };
  }
  return fallback;
}

/** One effect read from a file: defaults for anything missing or of the wrong type. */
function cleanEffect(raw: unknown): Effect | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== 'object' || !EFFECT_KINDS.includes(r['kind'] as EffectKind)) return null;
  const base = defaultEffect(r['kind'] as EffectKind) as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { ...base };
  for (const key of Object.keys(base)) {
    const v = r[key];
    if (key === 'gradient') out[key] = cleanGradient(v, base[key] as GradientDef);
    else if (key === 'paint') out[key] = cleanPaint(v, base[key] as FxPaint);
    else if (key.toLowerCase().endsWith('blend') && typeof v === 'string') { if (BLENDS.has(v)) out[key] = v; }
    else if (typeof v === typeof base[key]) out[key] = v;
  }
  return out as unknown as Effect;
}

/**
 * The fixed-slot styles of project formats 3–7 (one object per effect, each
 * with its own `enabled`), as a list: the effects that were on, in order.
 */
function fromSlots(r: Record<string, unknown>): Effect[] {
  const items: Effect[] = [];
  const slot = (key: string): Record<string, unknown> | null => {
    const v = r[key] as Record<string, unknown> | undefined;
    return v && typeof v === 'object' && v['enabled'] === true ? v : null;
  };
  const take = (key: string, kind: EffectKind, map: (v: Record<string, unknown>) => Record<string, unknown> = (v) => v): void => {
    const v = slot(key);
    if (!v) return;
    const e = cleanEffect({ ...map(v), kind, enabled: true });
    if (e) items.push(e);
  };
  take('bevel', 'bevelEmboss', (v) => ({ ...v, useGlobalLight: false, technique: v['technique'] === 'chisel' ? 'chiselHard' : v['technique'] }));
  const st = slot('stroke');
  if (st) {
    const e = cleanEffect({ ...st, kind: 'stroke', enabled: true, paint: { type: 'color', color: st['color'] } });
    if (e) items.push(e);
  }
  take('innerShadow', 'innerShadow', (v) => ({ ...v, choke: v['spread'], useGlobalLight: false }));
  take('innerGlow', 'innerGlow', (v) => ({ ...v, choke: v['spread'] }));
  take('colorOverlay', 'colorOverlay');
  const go = slot('gradientOverlay');
  if (go) {
    const e = cleanEffect({
      ...go, kind: 'gradientOverlay', enabled: true,
      gradient: { stops: [{ at: 0, color: go['from'], opacity: 1 }, { at: 1, color: go['to'], opacity: 1 }] },
    });
    if (e) items.push(e);
  }
  take('outerGlow', 'outerGlow');
  take('dropShadow', 'dropShadow', (v) => ({ ...v, useGlobalLight: false }));
  return sortItems(items);
}

/**
 * Rebuild a style read from a file, filling anything missing with defaults
 * and dropping anything unknown, so a damaged or older project still opens.
 */
export function normalizeStyle(raw: unknown): LayerStyle | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const fillOpacity = typeof r['fillOpacity'] === 'number' ? Math.max(0, Math.min(1, r['fillOpacity'])) : 1;
  const items = Array.isArray(r['items'])
    ? sortItems(r['items'].map(cleanEffect).filter((e): e is Effect => e !== null))
    : fromSlots(r);
  const style: LayerStyle = { fillOpacity, effectsVisible: r['effectsVisible'] !== false, items };
  return style.items.length || fillOpacity < 1 ? style : null;
}

export function normalizeLight(raw: unknown): GlobalLight {
  const r = raw as Partial<GlobalLight> | null;
  return {
    angle: typeof r?.angle === 'number' && Number.isFinite(r.angle) ? r.angle : DEFAULT_LIGHT.angle,
    altitude: typeof r?.altitude === 'number' && Number.isFinite(r.altitude) ? Math.max(0, Math.min(90, r.altitude)) : DEFAULT_LIGHT.altitude,
  };
}

// ---------------------------------------------------------------- presets

const styleOf = (...items: Effect[]): LayerStyle => ({ fillOpacity: 1, effectsVisible: true, items: sortItems(items) });
const fx = <K extends EffectKind>(kind: K, patch: Partial<EffectOf<K>> = {}): EffectOf<K> => ({ ...defaultEffect(kind), ...patch });

/** Ready-made looks for the dialog's Styles list; applying one replaces the style. */
export const STYLE_PRESETS: readonly { id: string; label: string; make: () => LayerStyle }[] = [
  { id: 'emboss', label: 'Bevel', make: () => styleOf(fx('bevelEmboss', { size: 12, depth: 150 }), fx('dropShadow', { opacity: 0.5 })) },
  { id: 'pillow', label: 'Pillow', make: () => styleOf(fx('bevelEmboss', { style: 'pillow', size: 10, depth: 200 })) },
  { id: 'chisel', label: 'Chisel', make: () => styleOf(fx('bevelEmboss', { technique: 'chiselHard', size: 14, depth: 300, altitude: 40, useGlobalLight: false })) },
  {
    id: 'sticker', label: 'Sticker',
    make: () => styleOf(fx('stroke', { size: 10, paint: { type: 'color', color: '#ffffff' } }), fx('dropShadow', { distance: 8, size: 12, opacity: 0.6 })),
  },
  {
    id: 'doubleStroke', label: 'Double stroke',
    make: () => styleOf(
      fx('stroke', { size: 4, paint: { type: 'color', color: '#ffffff' } }),
      fx('stroke', { size: 12, paint: { type: 'color', color: '#111111' } }),
      fx('dropShadow', { distance: 6, size: 8, opacity: 0.5 }),
    ),
  },
  {
    id: 'neon', label: 'Neon',
    make: () => styleOf(
      fx('outerGlow', { color: '#00e5ff', size: 24, spread: 10, opacity: 0.9 }),
      fx('innerGlow', { color: '#ffffff', size: 6, opacity: 0.8 }),
      fx('colorOverlay', { color: '#00b3ff', blend: 'screen', opacity: 0.6 }),
    ),
  },
  {
    id: 'chrome', label: 'Chrome',
    make: () => styleOf(
      fx('bevelEmboss', { size: 8, depth: 250, gloss: 'ringDouble' }),
      fx('satin', { opacity: 0.4 }),
      fx('gradientOverlay', { gradient: GRADIENT_PRESETS[2]!.make() }),
      fx('dropShadow', { distance: 4, size: 6, opacity: 0.6 }),
    ),
  },
  {
    id: 'letterpress', label: 'Letterpress',
    make: () => styleOf(
      fx('innerShadow', { distance: 3, size: 4, opacity: 0.7 }),
      fx('dropShadow', { color: '#ffffff', blend: 'screen', opacity: 0.35, distance: 1, size: 0 }),
    ),
  },
  {
    id: 'deepFried', label: 'Deep fried',
    make: () => styleOf(
      fx('stroke', { size: 6, paint: { type: 'gradient', gradient: GRADIENT_PRESETS[4]!.make(), style: 'angle', angle: 90, scale: 100, reverse: false } }),
      fx('satin', { color: '#ff3d00', blend: 'color-dodge', opacity: 0.6, contour: 'ringDouble' }),
      fx('patternOverlay', { pattern: 'halftone', blend: 'overlay', opacity: 0.5 }),
      fx('outerGlow', { color: '#ff0040', size: 30, spread: 20 }),
    ),
  },
];
