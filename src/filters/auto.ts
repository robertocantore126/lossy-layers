import { ctx2d } from '../core/canvas';
import { CURVE_LINE } from '../core/curve';
import type { ParamValues } from '../core/types';

/**
 * Image › Auto Tone, Auto Contrast and Auto Color, Adjustments › Equalize and
 * Desaturate: settings worked out from the pixels, run through the ordinary
 * Curves and Hue/Saturation filters.
 */
export type AutoAdjust = 'tone' | 'contrast' | 'color' | 'equalize' | 'desaturate';
export const AUTO_LABELS: Readonly<Record<AutoAdjust, string>> = {
  tone: 'Auto Tone', contrast: 'Auto Contrast', color: 'Auto Color', equalize: 'Equalize', desaturate: 'Desaturate',
};

/** How much of each end may be clipped: Photoshop's 0.1%. */
const CLIP = 0.001;

/** A full table as a curve: a point at every value, so nothing is smoothed in between. */
function curveOf(fn: (v: number) => number): string {
  const out: string[] = [];
  for (let i = 0; i < 256; i++) out.push(`${i},${Math.max(0, Math.min(255, Math.round(fn(i))))}`);
  return out.join(';');
}

/** The darkest and lightest value left once the clipped share is taken off each end. */
function ends(h: Float64Array, total: number): [number, number] {
  const cut = total * CLIP;
  let lo = 0, hi = 255;
  for (let sum = h[0]!; sum <= cut && lo < 255; sum += h[++lo]!);
  for (let sum = h[255]!; sum <= cut && hi > 0; sum += h[--hi]!);
  return [lo, hi];
}

/** The filter and settings for `kind`, or null when the picture has nothing to stretch. */
export function autoSettings(kind: AutoAdjust, picture: HTMLCanvasElement, mask: HTMLCanvasElement | null): { id: string; values: ParamValues } | null {
  if (kind === 'desaturate') return { id: 'hue-saturation', values: { hue: 0, sat: -100, light: 0, colorize: false } };
  const w = picture.width, h = picture.height, d = ctx2d(picture).getImageData(0, 0, w, h).data;
  const m = mask ? ctx2d(mask).getImageData(0, 0, w, h).data : null;
  const channels = [new Float64Array(256), new Float64Array(256), new Float64Array(256)] as const, light = new Float64Array(256);
  let total = 0;
  for (let i = 0; i < d.length; i += 4) {
    const k = d[i + 3]! * (m ? m[i + 3]! / 255 : 1) / 255;
    if (k <= 0) continue;
    total += k;
    for (let ch = 0; ch < 3; ch++) channels[ch]![d[i + ch]!]! += k;
    light[Math.round(0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!)]! += k;
  }
  if (!total) return null;
  const line = { rgb: CURVE_LINE, red: CURVE_LINE, green: CURVE_LINE, blue: CURVE_LINE };
  if (kind === 'equalize') {
    // Each value goes to its rank, measured from the first one in use.
    const rank = new Float64Array(256);
    let sum = 0, first = 0;
    for (let i = 0; i < 256; i++) { if (!sum && light[i]) first = light[i]!; sum += light[i]!; rank[i] = sum; }
    if (total - first <= 1e-9) return null;
    return { id: 'curves', values: { ...line, rgb: curveOf((v) => Math.max(0, rank[v]! - first) / (total - first) * 255) } };
  }
  if (kind === 'contrast') {
    // One stretch for all three channels, so no colour shifts.
    const each = channels.map((c) => ends(c, total)), lo = Math.min(...each.map((e) => e[0])), hi = Math.max(...each.map((e) => e[1]));
    if (hi <= lo || !lo && hi === 255) return null;
    return { id: 'curves', values: { ...line, rgb: curveOf((v) => (v - lo) / (hi - lo) * 255) } };
  }
  const each = channels.map((c) => ends(c, total));
  if (each.every(([lo, hi]) => !lo && hi === 255) && kind === 'tone') return null;
  const means = channels.map((c, k) => { const [lo, hi] = each[k]!; let s = 0; for (let i = 0; i < 256; i++) s += c[i]! * Math.min(1, Math.max(0, (i - lo) / Math.max(1, hi - lo))); return s / total; });
  const grey = (means[0]! + means[1]! + means[2]!) / 3;
  const curve = (k: number): string => {
    const [lo, hi] = each[k]!;
    if (hi <= lo) return CURVE_LINE;
    // Auto Color also bends each channel so that the averages meet at one grey.
    const mean = means[k]!, bend = kind === 'color' && mean > 0.02 && mean < 0.98 && grey > 0.02 && grey < 0.98 ? Math.min(2, Math.max(0.5, Math.log(grey) / Math.log(mean))) : 1;
    return curveOf((v) => Math.pow(Math.min(1, Math.max(0, (v - lo) / (hi - lo))), bend) * 255);
  };
  return { id: 'curves', values: { ...line, red: curve(0), green: curve(1), blue: curve(2) } };
}
