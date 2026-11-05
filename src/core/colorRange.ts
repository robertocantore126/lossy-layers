import { clamp, ctx2d, newCanvas } from './canvas';
import type { Size } from './types';

/**
 * Select › Color Range: every pixel within `fuzziness` of one colour, as a
 * document-sized alpha mask.
 *
 * Photoshop measures in Lab and turns fuzziness into a tolerance with a soft
 * shoulder. This measures a luma-weighted RGB distance instead, the cheap
 * version of the same idea: green differences count for more than blue, as the
 * eye has it, and a pixel just outside the tolerance fades out instead of
 * ending in a staircase, so the marching ants land on a soft edge rather than
 * on a jagged one.
 */

/** Rec. 709 luma weights, so the distance follows what the eye notices. */
const WEIGHTS = [0.2126, 0.7152, 0.0722] as const;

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

/** 0 at the same colour, 100 at the farthest the eye-weighted RGB cube allows. */
export function colorDistance(r: number, g: number, b: number, target: readonly number[]): number {
  const dr = r - target[0]!, dg = g - target[1]!, db = b - target[2]!;
  return Math.sqrt(WEIGHTS[0] * dr * dr + WEIGHTS[1] * dg * dg + WEIGHTS[2] * db * db) * (100 / 255);
}

/**
 * Fuzziness 0–200 as Photoshop has it: 0 takes only the exact colour, 40 is its
 * default, 200 takes everything. The shoulder widens with the tolerance so a
 * wide range does not end with a hard rim.
 */
export function colorRangeTolerance(fuzziness: number): { tolerance: number; shoulder: number } {
  const tolerance = clamp(fuzziness, 0, 200) / 2;
  return { tolerance, shoulder: Math.max(0.75, tolerance * 0.15) };
}

/**
 * `src` drawn to document size, then every pixel turned into the coverage of
 * the mask: opaque white where the colour matches, alpha only where it fades.
 * The sample is normally the composite, which is already document-sized.
 */
export function colorRangeMask(src: HTMLCanvasElement, hex: string, fuzziness: number, doc: Size): ColorRangeResult {
  const target = rgbOfHex(hex);
  const { tolerance, shoulder } = colorRangeTolerance(fuzziness);
  const out = newCanvas(doc.width, doc.height);
  const c = ctx2d(out);
  c.imageSmoothingQuality = 'high';
  c.drawImage(src, 0, 0, doc.width, doc.height);
  const img = c.getImageData(0, 0, out.width, out.height);
  const d = img.data;
  let weight = 0;
  for (let i = 0; i < d.length; i += 4) {
    const dist = colorDistance(d[i]!, d[i + 1]!, d[i + 2]!, target);
    const a = dist <= tolerance ? 255 : Math.round(255 * clamp(1 - (dist - tolerance) / shoulder, 0, 1));
    d[i] = 255;
    d[i + 1] = 255;
    d[i + 2] = 255;
    d[i + 3] = a;
    weight += a;
  }
  c.putImageData(img, 0, 0);
  const total = out.width * out.height * 255 || 1;
  return { mask: out, coverage: weight / total };
}
