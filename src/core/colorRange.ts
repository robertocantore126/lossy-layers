import { clamp, ctx2d, newCanvas } from './canvas';
import type { Size } from './types';

/**
 * Select › Color Range, modelled on PhotoCraft's implementation.
 *
 * Sampled Colors turns the eyedropper picks into a box in CIE Lab: each pixel
 * is judged by how far outside it falls, lightness and the two chroma axes
 * separately, and the coverage is a quadratic B-spline of that distance. The
 * box grows with every added sample and is reshaped by subtracted ones, the
 * way Photoshop records Minimum/Maximum Lab colours in actions. Reds … Magentas
 * are hue windows weighted by chroma, Highlights / Midtones / Shadows a
 * luminance band with a soft falloff, Skin Tones an ellipse in the CbCr plane.
 *
 * Distances are computed on Photoshop's 8-bit Lab grid (L in 1/2.55 steps, a
 * and b whole units), which is what the measurements PhotoCraft documents were
 * taken against.
 */

export type ColorRangeKind =
  | 'sampled'
  | 'reds'
  | 'yellows'
  | 'greens'
  | 'cyans'
  | 'blues'
  | 'magentas'
  | 'highlights'
  | 'midtones'
  | 'shadows'
  | 'skinTones'
  | 'outOfGamut';

/**
 * The Select menu, in Photoshop's order. Out Of Gamut is here but selects
 * nothing: without a proof setup there is no second gamut to test against,
 * and an sRGB document fits every RGB target wider than itself.
 */
export const COLOR_RANGE_KINDS: readonly { value: ColorRangeKind; label: string }[] = [
  { value: 'sampled', label: 'Sampled Colors' },
  { value: 'reds', label: 'Reds' },
  { value: 'yellows', label: 'Yellows' },
  { value: 'greens', label: 'Greens' },
  { value: 'cyans', label: 'Cyans' },
  { value: 'blues', label: 'Blues' },
  { value: 'magentas', label: 'Magentas' },
  { value: 'highlights', label: 'Highlights' },
  { value: 'midtones', label: 'Midtones' },
  { value: 'shadows', label: 'Shadows' },
  { value: 'skinTones', label: 'Skin Tones' },
  { value: 'outOfGamut', label: 'Out Of Gamut' },
];

export function isTonalKind(kind: ColorRangeKind): boolean {
  return kind === 'highlights' || kind === 'midtones' || kind === 'shadows';
}

/** One eyedropper pick: where it was taken, its colour, and whether it was subtracted. */
export interface ColorRangePick {
  x: number;
  y: number;
  hex: string;
  subtract: boolean;
}

export interface ColorRangeOptions {
  kind: ColorRangeKind;
  /** Picks in click order; additions grow the Lab box, subtractions reshape it. */
  picks: readonly ColorRangePick[];
  /** 0–200 levels (Sampled Colors, Skin Tones) or 0–100 % of the tonal scale. */
  fuzziness: number;
  /** Localized Color Clusters: fade each sample with distance from where it was picked. */
  localized: boolean;
  /** Cluster radius, 0–100 % of the canvas's half diagonal. */
  range: number;
  invert: boolean;
  /** Highlights / Midtones / Shadows: the active band's bounds, 0–255. */
  low: number;
  high: number;
}

export interface ColorRangeResult {
  mask: HTMLCanvasElement;
  /** How much of the picture the selection covers, weighted by alpha (0–1). */
  coverage: number;
}

/** `#rrggbb` or `#rgb` as three 0–255 channels; anything else is mid grey. */
export function rgbOfHex(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [128, 128, 128];
  const raw = m[1]!;
  const s = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw;
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
}

// ---------------------------------------------------------------------------
// CIE Lab (D50), quantised to the 8-bit grid Photoshop compares on.
// ---------------------------------------------------------------------------

const LINEAR = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

const WHITE_X = 0.96422;
const WHITE_Z = 0.82521;
const EPSILON = 216 / 24389;
const KAPPA = 24389 / 27;

/** sRGB (0–255) → quantised Lab D50, written into `out`. */
function lab8(r: number, g: number, b: number, out: [number, number, number]): void {
  const rl = LINEAR[r]!, gl = LINEAR[g]!, bl = LINEAR[b]!;
  const x65 = 0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl;
  const y65 = 0.2126729 * rl + 0.7151522 * gl + 0.072175 * bl;
  const z65 = 0.0193339 * rl + 0.119192 * gl + 0.9503041 * bl;
  // Bradford adaptation, D65 → D50 (the illuminant of the Lab Photoshop reports).
  const x = (1.0478112 * x65 + 0.0228866 * y65 - 0.050127 * z65) / WHITE_X;
  const y = 0.0295424 * x65 + 0.9904844 * y65 - 0.0170491 * z65;
  const z = (-0.0092345 * x65 + 0.0150436 * y65 + 0.7521316 * z65) / WHITE_Z;
  const fx = x > EPSILON ? Math.cbrt(x) : (KAPPA * x + 16) / 116;
  const fy = y > EPSILON ? Math.cbrt(y) : (KAPPA * y + 16) / 116;
  const fz = z > EPSILON ? Math.cbrt(z) : (KAPPA * z + 16) / 116;
  out[0] = Math.round((116 * fy - 16) * 2.55) / 2.55;
  out[1] = Math.round(500 * (fx - fy));
  out[2] = Math.round(200 * (fy - fz));
}

/** The Lab box the sampled colours span. */
interface LabBox {
  lo: [number, number, number];
  hi: [number, number, number];
}

/**
 * How much a Lab colour belongs to `box` at `fuzziness`: each axis falls off on
 * its own, the coverage is the falloff of the largest distance, chroma counts
 * three times as much as lightness, and the ramp is a quadratic B-spline half
 * way at half the width. Fuzziness 0 keeps only the box itself.
 */
function boxCoverage(lab: readonly number[], box: LabBox, fuzziness: number): number {
  const outside = (v: number, lo: number, hi: number): number => Math.max(lo - v, v - hi, 0);
  const dl0 = outside(lab[0]!, box.lo[0], box.hi[0]) * 2.55;
  const da0 = outside(lab[1]!, box.lo[1], box.hi[1]);
  const db0 = outside(lab[2]!, box.lo[2], box.hi[2]);
  if (!(fuzziness > 0)) return Math.max(dl0, da0, db0) < 0.5 ? 1 : 0;
  // On the 8-bit grid an a/b step above the box counts half a unit more, one
  // below it half a unit less; the sampled colour itself stays fully selected.
  const ab = (v: number, lo: number, hi: number): number =>
    v > hi ? v - hi + 0.5 : v < lo ? Math.max(lo - v - 0.5, 0) : 0;
  const dl = dl0;
  const da = 3 * ab(lab[1]!, box.lo[1], box.hi[1]);
  const db = 3 * ab(lab[2]!, box.lo[2], box.hi[2]);
  const t = Math.max(dl, da, db) / ((fuzziness * 256) / 255);
  const v = t <= 0.5 ? 1 - 2 * t * t : t < 1 ? 2 * (1 - t) * (1 - t) : 0;
  return Math.min(255, Math.floor(v * 256)) / 255;
}

/**
 * "Subtract from Sample": PhotoCraft's measured reshaping of the box, one Lab
 * axis at a time. Inside the box the nearer edge moves onto the value; just
 * outside, that edge steps in by the first of q, 2q, … 5q past it; further out
 * nothing moves. An edge never crosses the other one.
 */
function subtractFromBox(box: LabBox, lab: readonly number[], fuzziness: number): void {
  const fz = Number.isFinite(fuzziness) ? Math.max(0, fuzziness) : 0;
  for (let k = 0; k < 3; k++) {
    const m = lab[k]!;
    if (!Number.isFinite(m)) continue;
    // Measured: the lightness step has no 256/255 factor, the a/b steps do.
    const width = k === 0 ? fz / 2.55 : (fz * (256 / 255)) / 3;
    const lo = box.lo[k]!, hi = box.hi[k]!;
    if (m > lo && m < hi) {
      if (m - lo < hi - m) box.lo[k] = m;
      else box.hi[k] = m;
      continue;
    }
    const q = width / 5;
    if (q <= 0) continue;
    const d = m <= lo ? lo - m : m - hi;
    const n = Math.floor(d / q) + 1;
    if (n > 5) continue;
    if (m <= lo) box.lo[k] = Math.min(m + n * q, hi);
    else box.hi[k] = Math.max(m - n * q, lo);
  }
}

/** The box `picks` span, in click order: additions grow it, subtractions reshape it. */
function buildBox(picks: readonly ColorRangePick[], fuzziness: number): LabBox | null {
  const lab: [number, number, number] = [0, 0, 0];
  let box: LabBox | null = null;
  for (const pick of picks) {
    const [r, g, b] = rgbOfHex(pick.hex);
    lab8(r, g, b, lab);
    if (!box) {
      box = { lo: [lab[0], lab[1], lab[2]], hi: [lab[0], lab[1], lab[2]] };
    } else if (pick.subtract) {
      subtractFromBox(box, lab, fuzziness);
    } else {
      for (let k = 0; k < 3; k++) {
        box.lo[k] = Math.min(box.lo[k]!, lab[k]!);
        box.hi[k] = Math.max(box.hi[k]!, lab[k]!);
      }
    }
  }
  return box;
}

type Coverage = (r: number, g: number, b: number, x: number, y: number) => number;

/** Sampled Colors: the Lab box, faded from each added sample's position when localized. */
function sampledCoverage(
  picks: readonly ColorRangePick[],
  box: LabBox,
  fuzziness: number,
  localized: boolean,
  range: number,
  doc: Size,
): Coverage {
  const lab: [number, number, number] = [0, 0, 0];
  const added = picks.filter((p) => !p.subtract);
  const radius = Math.max(1, (clamp(range, 0, 100) / 100) * Math.hypot(doc.width, doc.height) * 0.5);
  return (r, g, b, x, y) => {
    lab8(r, g, b, lab);
    const k = boxCoverage(lab, box, fuzziness);
    if (k <= 0 || !localized || added.length === 0) return k;
    let near = 0;
    for (const p of added) near = Math.max(near, clamp(1 - Math.hypot(x - p.x, y - p.y) / radius, 0, 1));
    return k * near;
  };
}

/**
 * Reds … Magentas: a hue window 60° wide (full at the family's hue), weighted by
 * chroma so neutrals stay out, and by 2 − max so darker colours weigh more —
 * the fit PhotoCraft measured against Photoshop's presets.
 */
function hueFamilyCoverage(center: number): Coverage {
  return (r, g, b) => {
    const rr = r / 255, gg = g / 255, bb = b / 255;
    const mx = Math.max(rr, gg, bb), mn = Math.min(rr, gg, bb);
    const chroma = mx - mn;
    if (chroma <= 0) return 0;
    let raw: number;
    if (mx === rr) raw = (gg - bb) / chroma;
    else if (mx === gg) raw = (bb - rr) / chroma + 2;
    else raw = (rr - gg) / chroma + 4;
    const hue = ((((raw % 6) + 6) % 6) * 60);
    let dh = (((hue - center) % 360) + 360) % 360;
    dh = Math.min(dh, 360 - dh);
    return clamp((1 - dh / 60) * chroma * (2 - mx), 0, 1);
  };
}

/**
 * Skin Tones: the ellipse Chai & Ngan measured in the CbCr plane, from pale to
 * saturated, with a linear falloff over `fuzziness` (100 = one radius) and a
 * fade on near-black and near-white pixels, whose chroma is noise.
 */
function skinToneCoverage(fuzziness: number): Coverage {
  const CB = 104, CR = 158, ALONG = 22, ACROSS = 14;
  const angle = (-40 * Math.PI) / 180;
  const sin = Math.sin(angle), cos = Math.cos(angle);
  const ramp = Math.max(fuzziness / 100, 1e-3);
  return (r, g, b) => {
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b - CB;
    const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b - CR;
    const d = Math.hypot((cos * cb + sin * cr) / ALONG, (cos * cr - sin * cb) / ACROSS);
    const chroma = clamp(1 - (d - 1) / ramp, 0, 1);
    return chroma * clamp((luma - 25) / 30, 0, 1) * clamp((250 - luma) / 20, 0, 1);
  };
}

/** Highlights / Midtones / Shadows: Rec. 601 luminance in `lo..hi`, fading over `fuzziness` %. */
function toneCoverage(lo: number, hi: number, fuzziness: number): Coverage {
  const ramp = Math.max(fuzziness * 2.55, 1e-3);
  return (r, g, b) => {
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    const out = luma < lo ? lo - luma : luma > hi ? luma - hi : 0;
    return clamp(1 - out / ramp, 0, 1);
  };
}

function coverageFor(options: ColorRangeOptions, doc: Size): Coverage {
  switch (options.kind) {
    case 'sampled': {
      const box = buildBox(options.picks, options.fuzziness);
      if (!box) return () => 0;
      return sampledCoverage(options.picks, box, options.fuzziness, options.localized, options.range, doc);
    }
    case 'reds': return hueFamilyCoverage(0);
    case 'yellows': return hueFamilyCoverage(60);
    case 'greens': return hueFamilyCoverage(120);
    case 'cyans': return hueFamilyCoverage(180);
    case 'blues': return hueFamilyCoverage(240);
    case 'magentas': return hueFamilyCoverage(300);
    case 'shadows': return toneCoverage(0, options.high, options.fuzziness);
    case 'highlights': return toneCoverage(options.low, 255, options.fuzziness);
    case 'midtones': return toneCoverage(options.low, options.high, options.fuzziness);
    case 'skinTones': return skinToneCoverage(options.fuzziness);
    // No proof setup in this app: everything the document holds is in its own gamut.
    case 'outOfGamut': return () => 0;
  }
}

/**
 * `src` drawn to document size, then every pixel turned into the coverage of
 * the mask: opaque white where the colour belongs to the range, alpha only
 * where it fades. Transparent pixels are never selected, but Invert flips the
 * final coverage, as Photoshop does.
 */
export function colorRangeMask(src: HTMLCanvasElement, options: ColorRangeOptions, doc: Size): ColorRangeResult {
  const out = newCanvas(doc.width, doc.height);
  const c = ctx2d(out);
  c.imageSmoothingQuality = 'high';
  c.drawImage(src, 0, 0, doc.width, doc.height);
  const img = c.getImageData(0, 0, out.width, out.height);
  const d = img.data;
  const cover = coverageFor(options, doc);
  const invert = options.invert;
  let sum = 0;
  for (let y = 0; y < out.height; y++) {
    for (let x = 0; x < out.width; x++) {
      const i = (y * out.width + x) * 4;
      let v = 0;
      if (d[i + 3]! > 0) v = cover(d[i]!, d[i + 1]!, d[i + 2]!, x, y);
      if (invert) v = 1 - v;
      const a = Math.round(clamp(v, 0, 1) * 255);
      d[i] = 255;
      d[i + 1] = 255;
      d[i + 2] = 255;
      d[i + 3] = a;
      sum += a;
    }
  }
  c.putImageData(img, 0, 0);
  const total = out.width * out.height * 255 || 1;
  return { mask: out, coverage: sum / total };
}
