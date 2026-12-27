import { clamp, hexToRgb } from '../core/canvas';
import type { ParamSpec, ParamValues } from '../core/types';
import { blurred, done, hslToRgb, luma, pixels, rgbToHsl, lut, table } from './extra';
import { registerFilter } from './registry';
import { bool, num, str, type ColourMap, type Filter } from './types';

/*
 * The photo adjustments. The ones in the Adjust group read one pixel at a
 * time, which is what lets them be adjustment layers:
 *
 * - `tone` filters treat each channel by itself, so 256 values describe them;
 * - `colourMap` filters turn a colour into a colour, and the GPU renderers
 *   draw them from a sampled cube (see cube.ts).
 *
 * The rest read a neighbourhood or the whole frame and are ordinary filters.
 */

const range = (key: string, label: string, min: number, max: number, def = 0, unit?: string, step?: number): ParamSpec =>
  ({ kind: 'range', key, label, min, max, default: def, ...(unit ? { unit } : {}), ...(step ? { step } : {}) });

/** A pointwise adjustment from its colour map: the pixel loop is the same for all of them. */
function colour(id: string, label: string, params: readonly ParamSpec[], colourMap: (v: ParamValues) => ColourMap): Filter {
  return {
    id, label, group: 'Adjust', pure: true, halo: () => 0, params, colourMap,
    apply(src, v) {
      const p = pixels(src), d = p.d, map = colourMap(v), out: [number, number, number] = [0, 0, 0];
      // Neighbours are often the same colour: a run of it is computed once.
      let last = -1;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] === 0) continue;
        const key = d[i]! | d[i + 1]! << 8 | d[i + 2]! << 16;
        if (key !== last) { last = key; map(d[i]! / 255, d[i + 1]! / 255, d[i + 2]! / 255, out); }
        d[i] = out[0] * 255; d[i + 1] = out[1] * 255; d[i + 2] = out[2] * 255;
      }
      return done(p);
    },
  };
}

const unit = (n: number): number => (n < 0 ? 0 : n > 1 ? 1 : n);
const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const toGamma = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
const lum = (r: number, g: number, b: number): number => 0.299 * r + 0.587 * g + 0.114 * b;
const rgb01 = (hex: string): [number, number, number] => { const c = hexToRgb(hex); return [c[0] / 255, c[1] / 255, c[2] / 255]; };

/** `r, g, b` at the given luminosity, pulled towards grey where that leaves the range. */
function withLum(r: number, g: number, b: number, l: number, out: [number, number, number]): void {
  const d = l - lum(r, g, b);
  r += d; g += d; b += d;
  const lo = Math.min(r, g, b), hi = Math.max(r, g, b);
  if (lo < 0) { const k = l / (l - lo); r = l + (r - l) * k; g = l + (g - l) * k; b = l + (b - l) * k; }
  if (hi > 1) { const k = (1 - l) / (hi - l); r = l + (r - l) * k; g = l + (g - l) * k; b = l + (b - l) * k; }
  out[0] = unit(r); out[1] = unit(g); out[2] = unit(b);
}

// ------------------------------------------------------------- one channel

const exposure: Filter = {
  id: 'exposure', label: 'Exposure', group: 'Adjust', pure: true, tone: true, halo: () => 0,
  params: [
    range('stops', 'Exposure', -10, 10, 0, ' stops', 0.05),
    range('offset', 'Offset', -0.5, 0.5, 0, undefined, 0.001),
    range('gamma', 'Gamma', 0.1, 9.99, 1, undefined, 0.01),
  ],
  apply(src, v) {
    const k = Math.pow(2, num(v, 'stops')), offset = num(v, 'offset'), g = 1 / Math.max(0.01, num(v, 'gamma', 1));
    return lut(src, table((x) => 255 * toGamma(Math.pow(unit(toLinear(x / 255) * k + offset), g))));
  },
};

const whiteBalance: Filter = {
  id: 'white-balance', label: 'White Balance', group: 'Adjust', pure: true, tone: true, halo: () => 0,
  params: [range('temperature', 'Temperature', -100, 100), range('tint', 'Tint', -100, 100)],
  apply(src, v) {
    // Warmer trades blue for red, tint trades green for magenta; the gains are
    // scaled so that a grey keeps its brightness.
    const t = num(v, 'temperature') / 100, m = num(v, 'tint') / 100;
    const r = Math.pow(2, 0.6 * t + 0.2 * m), g = Math.pow(2, -0.4 * m), b = Math.pow(2, -0.6 * t + 0.2 * m);
    const keep = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const gain = (k: number): Uint8Array => table((x) => 255 * toGamma(unit(toLinear(x / 255) * k / keep)));
    return lut(src, gain(r), gain(g), gain(b));
  },
};

// ----------------------------------------------------------------- colours

const vibrance = colour('vibrance', 'Vibrance', [range('vibrance', 'Vibrance', -100, 100), range('saturation', 'Saturation', -100, 100)], (v) => {
  const vib = num(v, 'vibrance') / 100, sat = 1 + num(v, 'saturation') / 100;
  return (r, g, b, out) => {
    const hi = Math.max(r, g, b), lo = Math.min(r, g, b), s = hi > 0 ? (hi - lo) / hi : 0;
    // Skin (red over green over blue) takes half of a boost, as muted colours take most of it.
    const skin = r > g && g > b && vib > 0 ? 1 - 0.5 * Math.min(1, (g - b) / Math.max(1e-6, r - g + g - b) * 2) : 1;
    const k = sat * (1 + vib * (1 - s) * skin), l = lum(r, g, b);
    out[0] = unit(l + (r - l) * k); out[1] = unit(l + (g - l) * k); out[2] = unit(l + (b - l) * k);
  };
});

const colourBalance = colour('color-balance', 'Color Balance', [
  range('sr', 'Shadows: Cyan – Red', -100, 100), range('sg', 'Shadows: Magenta – Green', -100, 100), range('sb', 'Shadows: Yellow – Blue', -100, 100),
  range('mr', 'Midtones: Cyan – Red', -100, 100), range('mg', 'Midtones: Magenta – Green', -100, 100), range('mb', 'Midtones: Yellow – Blue', -100, 100),
  range('hr', 'Highlights: Cyan – Red', -100, 100), range('hg', 'Highlights: Magenta – Green', -100, 100), range('hb', 'Highlights: Yellow – Blue', -100, 100),
  { kind: 'toggle', key: 'keep', label: 'Preserve Luminosity', default: true },
], (v) => {
  const at = (k: string): number => num(v, k) / 100;
  const s = [at('sr'), at('sg'), at('sb')], m = [at('mr'), at('mg'), at('mb')], h = [at('hr'), at('hg'), at('hb')], keep = bool(v, 'keep', true);
  return (r, g, b, out) => {
    const l = (Math.max(r, g, b) + Math.min(r, g, b)) / 2;
    const low = unit((0.333 - l) / 0.25 + 0.5) * 0.7, high = unit((l - 0.667) / 0.25 + 0.5) * 0.7;
    const mid = unit((l - 0.333) / 0.25 + 0.5) * unit((0.667 - l) / 0.25 + 0.5) * 0.7;
    const shift = (c: number, k: number): number => unit(c + s[k]! * low + m[k]! * mid + h[k]! * high);
    const r1 = shift(r, 0), g1 = shift(g, 1), b1 = shift(b, 2);
    if (keep) withLum(r1, g1, b1, lum(r, g, b), out);
    else { out[0] = r1; out[1] = g1; out[2] = b1; }
  };
});

const blackWhite = colour('black-white', 'Black & White', [
  range('reds', 'Reds', -200, 300, 40, '%'), range('yellows', 'Yellows', -200, 300, 60, '%'), range('greens', 'Greens', -200, 300, 40, '%'),
  range('cyans', 'Cyans', -200, 300, 60, '%'), range('blues', 'Blues', -200, 300, 20, '%'), range('magentas', 'Magentas', -200, 300, 80, '%'),
  { kind: 'toggle', key: 'tint', label: 'Tint', default: false },
  { kind: 'color', key: 'color', label: 'Tint colour', default: '#e1d3b3' },
], (v) => {
  const at = (k: string, d: number): number => num(v, k, d) / 100;
  const R = at('reds', 40), Y = at('yellows', 60), G = at('greens', 40), C = at('cyans', 60), B = at('blues', 20), M = at('magentas', 80);
  const tint = bool(v, 'tint'), [th, ts] = rgbToHsl(...rgb01(str(v, 'color', '#e1d3b3')));
  return (r, g, b, out) => {
    const hi = Math.max(r, g, b), lo = Math.min(r, g, b), mid = r + g + b - hi - lo;
    // A colour is grey, plus some of a primary, plus some of the secondary next to it.
    const primary = hi === r ? R : hi === g ? G : B, secondary = lo === b ? Y : lo === r ? C : M;
    const grey = unit(lo + (mid - lo) * secondary + (hi - mid) * primary);
    if (!tint) { out[0] = out[1] = out[2] = grey; return; }
    const c = hslToRgb(th, ts, grey);
    out[0] = c[0]; out[1] = c[1]; out[2] = c[2];
  };
});

const FILTERS: Record<string, string> = {
  warm85: '#ec8a00', warm81: '#ebb113', cool80: '#006dff', cool82: '#00b5ff', sepia: '#ac7a33', underwater: '#00c2b1',
};
const photoFilter = colour('photo-filter', 'Photo Filter', [
  { kind: 'choice', key: 'filter', label: 'Filter', default: 'warm85', options: [
    { value: 'warm85', label: 'Warming (85)' }, { value: 'warm81', label: 'Warming (81)' },
    { value: 'cool80', label: 'Cooling (80)' }, { value: 'cool82', label: 'Cooling (82)' },
    { value: 'sepia', label: 'Sepia' }, { value: 'underwater', label: 'Underwater' }, { value: 'custom', label: 'Colour below' },
  ] },
  { kind: 'color', key: 'color', label: 'Colour', default: '#ec8a00' },
  range('density', 'Density', 0, 100, 25, '%'),
  { kind: 'toggle', key: 'keep', label: 'Preserve Luminosity', default: true },
], (v) => {
  const [fr, fg, fb] = rgb01(FILTERS[str(v, 'filter', 'warm85')] ?? str(v, 'color', '#ec8a00'));
  const k = num(v, 'density', 25) / 100, keep = bool(v, 'keep', true);
  return (r, g, b, out) => {
    const r1 = r * (1 - k + k * fr), g1 = g * (1 - k + k * fg), b1 = b * (1 - k + k * fb);
    if (keep) withLum(r1, g1, b1, lum(r, g, b), out);
    else { out[0] = r1; out[1] = g1; out[2] = b1; }
  };
});

const mixerRow = (key: string, name: string, own: number): ParamSpec[] => [
  range(`${key}r`, `${name} from red`, -200, 200, own === 0 ? 100 : 0, '%'),
  range(`${key}g`, `${name} from green`, -200, 200, own === 1 ? 100 : 0, '%'),
  range(`${key}b`, `${name} from blue`, -200, 200, own === 2 ? 100 : 0, '%'),
  range(`${key}c`, `${name} constant`, -200, 200, 0, '%'),
];
const channelMixer = colour('channel-mixer', 'Channel Mixer', [
  { kind: 'toggle', key: 'mono', label: 'Monochrome (uses the red row)', default: false },
  ...mixerRow('r', 'Red', 0), ...mixerRow('g', 'Green', 1), ...mixerRow('b', 'Blue', 2),
], (v) => {
  const row = (k: string, own: number): number[] => ['r', 'g', 'b', 'c'].map((c, i) => num(v, k + c, i === own ? 100 : 0) / 100);
  const R = row('r', 0), mono = bool(v, 'mono'), G = mono ? R : row('g', 1), B = mono ? R : row('b', 2);
  const mix = (m: number[], r: number, g: number, b: number): number => unit(m[0]! * r + m[1]! * g + m[2]! * b + m[3]!);
  return (r, g, b, out) => { out[0] = mix(R, r, g, b); out[1] = mix(G, r, g, b); out[2] = mix(B, r, g, b); };
});

const selectiveColour = colour('selective-color', 'Selective Color', [
  { kind: 'choice', key: 'range', label: 'Colours', default: 'reds', options: ['reds', 'yellows', 'greens', 'cyans', 'blues', 'magentas', 'whites', 'neutrals', 'blacks']
    .map((value) => ({ value, label: value[0]!.toUpperCase() + value.slice(1) })) },
  range('cyan', 'Cyan', -100, 100, 0, '%'), range('magenta', 'Magenta', -100, 100, 0, '%'),
  range('yellow', 'Yellow', -100, 100, 0, '%'), range('black', 'Black', -100, 100, 0, '%'),
  { kind: 'choice', key: 'method', label: 'Method', default: 'relative', options: [{ value: 'relative', label: 'Relative' }, { value: 'absolute', label: 'Absolute' }] },
], (v) => {
  const which = str(v, 'range', 'reds'), relative = str(v, 'method', 'relative') !== 'absolute', k = num(v, 'black') / 100;
  const inks = [num(v, 'cyan') / 100, num(v, 'magenta') / 100, num(v, 'yellow') / 100];
  const weight = (r: number, g: number, b: number): number => {
    const hi = Math.max(r, g, b), lo = Math.min(r, g, b), mid = r + g + b - hi - lo;
    switch (which) {
      case 'reds': return hi === r ? hi - mid : 0;
      case 'greens': return hi === g ? hi - mid : 0;
      case 'blues': return hi === b ? hi - mid : 0;
      case 'yellows': return lo === b ? mid - lo : 0;
      case 'cyans': return lo === r ? mid - lo : 0;
      case 'magentas': return lo === g ? mid - lo : 0;
      case 'whites': return Math.max(0, lo - 0.5) * 2;
      case 'blacks': return Math.max(0, 0.5 - hi) * 2;
      default: return unit(1 - Math.abs(hi - 0.5) - Math.abs(lo - 0.5));
    }
  };
  return (r, g, b, out) => {
    const w = weight(r, g, b);
    const ink = (c: number, i: number): number => {
      const by = ((-1 - inks[i]!) * k - inks[i]!) * (relative ? 1 - c : 1);
      return unit(c + Math.max(-c, Math.min(1 - c, by)) * w);
    };
    out[0] = ink(r, 0); out[1] = ink(g, 1); out[2] = ink(b, 2);
  };
});

const replaceColour = colour('replace-color', 'Replace Color', [
  { kind: 'color', key: 'color', label: 'Colour to replace', default: '#c03030' },
  range('fuzziness', 'Fuzziness', 20, 200, 80),
  range('hue', 'Hue', -180, 180, 0, '°'), range('sat', 'Saturation', -100, 100), range('light', 'Lightness', -100, 100),
], (v) => {
  const [cr, cg, cb] = rgb01(str(v, 'color', '#c03030')), reach = Math.max(20, num(v, 'fuzziness', 80)) / 255;
  const dh = num(v, 'hue') / 360, ds = num(v, 'sat') / 100, dl = num(v, 'light') / 100;
  return (r, g, b, out) => {
    const k = unit(2 * (1 - Math.max(Math.abs(r - cr), Math.abs(g - cg), Math.abs(b - cb)) / reach));
    if (k <= 0) { out[0] = r; out[1] = g; out[2] = b; return; }
    const [h, s, l] = rgbToHsl(r, g, b);
    const c = hslToRgb((((h + dh) % 1) + 1) % 1, unit(ds >= 0 ? s + (1 - s) * ds * s : s * (1 + ds)), unit(dl >= 0 ? l + (1 - l) * dl : l * (1 + dl)));
    out[0] = r + (c[0] - r) * k; out[1] = g + (c[1] - g) * k; out[2] = b + (c[2] - b) * k;
  };
});

const colourGrading = colour('color-grading', 'Color Grading', [
  { kind: 'color', key: 'low', label: 'Shadows', default: '#808080' },
  { kind: 'color', key: 'mid', label: 'Midtones', default: '#808080' },
  { kind: 'color', key: 'high', label: 'Highlights', default: '#808080' },
  range('amount', 'Amount', 0, 200, 100, '%'), range('balance', 'Balance', -100, 100),
], (v) => {
  // A colour tints by what it has that a grey of its brightness has not.
  const pull = (key: string): [number, number, number] => { const c = rgb01(str(v, key, '#808080')), l = lum(...c); return [c[0] - l, c[1] - l, c[2] - l]; };
  const lo = pull('low'), md = pull('mid'), hi = pull('high'), amount = num(v, 'amount', 100) / 100, middle = 0.5 - num(v, 'balance') / 250;
  return (r, g, b, out) => {
    const l = lum(r, g, b), t = l < middle ? 0.5 * l / middle : 0.5 + 0.5 * (l - middle) / (1 - middle);
    const wl = (1 - t) * (1 - t), wh = t * t, wm = 2 * t * (1 - t);
    // Black and white have nowhere to go: less there keeps them clean.
    const room = amount * Math.min(1, 4 * Math.min(l, 1 - l) + 0.15);
    const add = (i: number): number => (lo[i]! * wl + md[i]! * wm + hi[i]! * wh) * room;
    withLum(r + add(0), g + add(1), b + add(2), l, out);
  };
});

// ----------------------------------------------------------- neighbourhood

/** Every pixel's channels scaled so that its brightness becomes `to`, colour strength by `sat`. */
function relight(d: Uint8ClampedArray, i: number, from: number, to: number, sat = 1): void {
  const k = to / Math.max(1, from);
  for (let ch = 0; ch < 3; ch++) d[i + ch] = to + (d[i + ch]! * k - to) * sat;
}

const shadowsHighlights: Filter = {
  id: 'shadows-highlights', label: 'Shadows/Highlights', group: 'Light', pure: true,
  halo: (v) => num(v, 'radius', 30) * 3 + 1,
  params: [
    range('shadows', 'Shadows', 0, 100, 35, '%'), range('highlights', 'Highlights', 0, 100, 0, '%'),
    range('tones', 'Tonal width', 5, 100, 50, '%'), range('radius', 'Radius', 1, 100, 30, ' px'),
    range('color', 'Color', -100, 100, 20),
  ],
  apply(src, v) {
    const lift = num(v, 'shadows', 35) / 100, dim = num(v, 'highlights') / 100, width = num(v, 'tones', 50) / 100, colourBy = num(v, 'color', 20) / 100;
    const soft = blurred(src, num(v, 'radius', 30)), p = pixels(src), d = p.d;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] === 0) continue;
      const around = luma(soft[i]!, soft[i + 1]!, soft[i + 2]!) / 255, y = luma(d[i]!, d[i + 1]!, d[i + 2]!) / 255;
      const s = Math.max(0, 1 - around / width), h = Math.max(0, 1 - (1 - around) / width);
      const up = lift * s * (2 - s), down = dim * h * (2 - h);
      if (up <= 0 && down <= 0) continue;
      let to = y;
      if (up > 0) to = Math.pow(to, 1 / (1 + 1.6 * up));
      if (down > 0) to = 1 - Math.pow(1 - to, 1 / (1 + 1.6 * down));
      relight(d, i, y * 255, to * 255, 1 + colourBy * Math.min(1, up + down));
    }
    return done(p);
  },
};

const clarity: Filter = {
  id: 'clarity', label: 'Clarity', group: 'Light', pure: true,
  halo: (v) => num(v, 'radius', 40) * 3 + 1,
  params: [range('amount', 'Amount', -100, 100, 40, '%'), range('radius', 'Radius', 5, 100, 40, ' px')],
  apply(src, v) {
    const k = num(v, 'amount', 40) / 100, soft = blurred(src, num(v, 'radius', 40)), p = pixels(src), d = p.d;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] === 0) continue;
      const y = luma(d[i]!, d[i + 1]!, d[i + 2]!), t = y / 127.5 - 1;
      // Midtones only: contrast at the ends would clip instead of adding depth.
      const by = (y - luma(soft[i]!, soft[i + 1]!, soft[i + 2]!)) * k * (1 - t * t * t * t);
      d[i] = d[i]! + by; d[i + 1] = d[i + 1]! + by; d[i + 2] = d[i + 2]! + by;
    }
    return done(p);
  },
};

const dehaze: Filter = {
  id: 'dehaze', label: 'Dehaze', group: 'Light', pure: true,
  halo: (v) => num(v, 'radius', 25) * 3 + 1,
  params: [range('amount', 'Amount', -100, 100, 40, '%'), range('radius', 'Radius', 5, 100, 25, ' px')],
  apply(src, v) {
    const k = num(v, 'amount', 40) / 100, soft = blurred(src, num(v, 'radius', 25)), p = pixels(src), d = p.d;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] === 0) continue;
      // Haze lifts even the darkest channel: how high it sits around here is how much there is.
      const haze = Math.min(soft[i]!, soft[i + 1]!, soft[i + 2]!) / 255;
      if (k >= 0) { const seen = Math.max(0.15, 1 - 0.9 * k * haze); for (let ch = 0; ch < 3; ch++) d[i + ch] = 255 - (255 - d[i + ch]!) / seen; }
      else for (let ch = 0; ch < 3; ch++) d[i + ch] = d[i + ch]! + (235 - d[i + ch]!) * -k * (0.35 + 0.4 * haze);
    }
    return done(p);
  },
};

const reduceNoise: Filter = {
  id: 'reduce-noise', label: 'Reduce Noise', group: 'Noise', pure: true,
  halo: (v) => Math.round(num(v, 'radius', 2)) + 1,
  params: [
    range('strength', 'Strength', 0, 100, 40, '%'), range('color', 'Reduce color noise', 0, 100, 60, '%'),
    range('radius', 'Radius', 1, 5, 2, ' px'),
  ],
  apply(src, v) {
    const r = Math.max(1, Math.round(num(v, 'radius', 2))), p = pixels(src), d = p.d, w = p.out.width, h = p.out.height;
    const own = new Uint8ClampedArray(d), y = new Float32Array(w * h);
    for (let i = 0, j = 0; j < y.length; i += 4, j++) y[j] = luma(own[i]!, own[i + 1]!, own[i + 2]!);
    const strength = num(v, 'strength', 40), chroma = num(v, 'color', 60);
    if (strength <= 0 && chroma <= 0) return done(p);
    // Light is averaged with what is nearly as light; colour with a wider range, since the eye does not miss its detail.
    const ty = 1 / (1 + strength * 0.45), tc = 1 / (8 + chroma * 0.9), mix = chroma / 100;
    for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) {
      const at = py * w + px, i = at * 4;
      if (own[i + 3] === 0) continue;
      const y0 = y[at]!;
      let sy = 0, wy = 0, sr = 0, sb = 0, wc = 0;
      for (let qy = Math.max(0, py - r); qy <= Math.min(h - 1, py + r); qy++) for (let qx = Math.max(0, px - r); qx <= Math.min(w - 1, px + r); qx++) {
        const q = qy * w + qx, a = own[q * 4 + 3]!;
        if (!a) continue;
        const diff = Math.abs(y[q]! - y0), ky = Math.max(0, 1 - diff * ty) * a, kc = Math.max(0, 1 - diff * tc) * a;
        sy += y[q]! * ky; wy += ky;
        sr += (own[q * 4]! - y[q]!) * kc; sb += (own[q * 4 + 2]! - y[q]!) * kc; wc += kc;
      }
      const to = strength > 0 ? sy / wy : y0, r0 = own[i]! - y0, b0 = own[i + 2]! - y0;
      const cr = r0 + (sr / wc - r0) * mix, cb = b0 + (sb / wc - b0) * mix;
      d[i] = to + cr; d[i + 2] = to + cb; d[i + 1] = to - (0.299 * cr + 0.114 * cb) / 0.587;
    }
    return done(p);
  },
};

// ------------------------------------------------------------- whole frame

/** Reads the whole frame (everything is measured from its centre), so it never runs per tile. */
const lensCorrection: Filter = {
  id: 'lens-correction', label: 'Lens Correction', group: 'Optical', pure: true,
  params: [
    range('distortion', 'Remove distortion', -100, 100), range('scale', 'Scale', 50, 150, 100, '%'),
    range('red', 'Fix red/cyan fringe', -100, 100), range('blue', 'Fix blue/yellow fringe', -100, 100),
    range('vignette', 'Vignette amount', -100, 100), range('midpoint', 'Vignette midpoint', 0, 100, 50),
  ],
  apply(src, v) {
    const p = pixels(src), d = p.d, own = new Uint8ClampedArray(d), w = p.out.width, h = p.out.height;
    const k = num(v, 'distortion') / 100 * 0.35, zoom = 100 / num(v, 'scale', 100), cx = (w - 1) / 2, cy = (h - 1) / 2, R2 = Math.max(1, cx * cx + cy * cy);
    const grow = [1 + num(v, 'red') / 100 * 0.004, 1, 1 + num(v, 'blue') / 100 * 0.004];
    const edge = num(v, 'vignette') / 100, middle = num(v, 'midpoint', 50) / 100 * 0.9, moves = k !== 0 || zoom !== 1 || grow[0] !== 1 || grow[2] !== 1;
    const out = [0, 0, 0, 0];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4, dx = (x - cx) * zoom, dy = (y - cy) * zoom, r2 = (dx * dx + dy * dy) / R2;
      if (moves) {
        const bend = 1 + k * r2;
        for (let ch = 0; ch < 3; ch++) {
          // Green carries the shape; red and blue are read a little nearer or further out.
          const sx = cx + dx * bend * grow[ch]!, sy = cy + dy * bend * grow[ch]!, x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
          let sum = 0, cover = 0;
          for (let n = 0; n < 4; n++) {
            const qx = x0 + (n & 1), qy = y0 + (n >> 1);
            if (qx < 0 || qy < 0 || qx >= w || qy >= h) continue;
            const q = (qy * w + qx) * 4, t = (n & 1 ? fx : 1 - fx) * (n >> 1 ? fy : 1 - fy) * own[q + 3]!;
            sum += own[q + ch]! * t; cover += t;
          }
          out[ch] = cover > 0 ? sum / cover : 0;
          if (ch === 1) out[3] = cover;
        }
        d[i] = out[0]!; d[i + 1] = out[1]!; d[i + 2] = out[2]!; d[i + 3] = out[3]!;
      }
      if (edge) {
        const t = clamp((Math.sqrt(((x - cx) * (x - cx) + (y - cy) * (y - cy)) / R2) - middle) / (1 - middle), 0, 1), gain = 1 + edge * t * t * (edge > 0 ? 1.2 : 0.9);
        d[i] = d[i]! * gain; d[i + 1] = d[i + 1]! * gain; d[i + 2] = d[i + 2]! * gain;
      }
    }
    return done(p);
  },
};

export function registerPhotoFilters(): void {
  for (const f of [
    exposure, whiteBalance, vibrance, colourBalance, blackWhite, photoFilter, channelMixer, selectiveColour, replaceColour, colourGrading,
    shadowsHighlights, clarity, dehaze, reduceNoise, lensCorrection,
  ]) registerFilter(f);
}
