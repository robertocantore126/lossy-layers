/**
 * Cel shading's colour rule: the same hue and the same saturation, only the
 * HSL lightness moved, so the colour stays recognisably itself. Black and
 * white are not colours here: line art and paper keep exactly what they had.
 *
 * An antialiased line edge is neither. It is a mix of the line and the flat
 * colour beside it, and shading the mix as if it were a colour of its own
 * draws a pale rim along every line when lightening. So a pixel beside a line
 * is split back into the two, the flat colour is shaded, and the mix is put
 * together again in the same proportion.
 */

/** Below this alpha a pixel counts as empty. */
const EMPTY_ALPHA = 8;
/** No channel above this is black; none below `WHITE` is white. */
const BLACK = 10;
const WHITE = 245;
/** Dark or light enough to be a line (or paper) another pixel may be mixed with. */
const LINE_DARK = 56;
const LINE_LIGHT = 216;
/** How far a line is looked for, and how far the flat colour beside it. */
const LINE_REACH = 2;
const FLAT_REACH = 3;
/** A flat colour must be this much further from the line than the pixel. */
const MIN_STRETCH = 1.04;
/** sin² of the widest angle at which two colours still lie on one line through the anchor. */
const MAX_SKEW = 0.012;
/** The lightness a shade may reach, so a colour never turns into line or paper. */
const FLOOR = 0.05;
const CEILING = 0.95;

/** Pixels `shadeArea` reads beyond the lasso, for the colours beside the edge. */
export const SHADE_MARGIN = FLAT_REACH;

/** `out` = (r, g, b) with its HSL lightness moved by `delta` (-1..1). Channels stay fractional. */
export function shiftLightness(r: number, g: number, b: number, delta: number, out: number[]): void {
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 510;
  const next = delta < 0 ? Math.min(l, Math.max(FLOOR, l + delta)) : Math.max(l, Math.min(CEILING, l + delta));
  const room = 1 - Math.abs(2 * l - 1);
  // Every channel sits (chroma × a function of hue) from the lightness, so
  // scaling chroma by the change in room keeps saturation and hue exactly.
  const k = room > 0 ? (1 - Math.abs(2 * next - 1)) / room : 1;
  const was = l * 255, now = next * 255;
  out[0] = now + (r - was) * k;
  out[1] = now + (g - was) * k;
  out[2] = now + (b - was) * k;
}

/** 1 where a dark line is within reach, 2 where a light one is, 3 for both. */
function lineHints(src: Uint8ClampedArray, w: number, h: number): Uint8Array {
  const near = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < near.length; i++, j += 4) {
    if (src[j + 3]! < EMPTY_ALPHA) continue;
    const r = src[j]!, g = src[j + 1]!, b = src[j + 2]!;
    if (r <= LINE_DARK && g <= LINE_DARK && b <= LINE_DARK) near[i] = 1;
    else if (r >= LINE_LIGHT && g >= LINE_LIGHT && b >= LINE_LIGHT) near[i] = 2;
  }
  const spread = (step: number, lines: number, length: number, across: number): void => {
    const was = near.slice();
    for (let line = 0; line < lines; line++) {
      for (let at = 0; at < length; at++) {
        const i = line * across + at * step;
        let bits = 0;
        for (let d = Math.max(0, at - LINE_REACH); d <= Math.min(length - 1, at + LINE_REACH); d++) bits |= was[line * across + d * step]!;
        near[i] = bits;
      }
    }
  };
  spread(1, h, w, w);
  spread(w, w, h, 1);
  return near;
}

/**
 * The shaded picture over `src`, as straight RGBA of the same size: the shade
 * of every colour under `cover` (RGBA, its alpha is the coverage), with nothing
 * at all on black, white and empty pixels. Null when nothing in reach is a colour.
 *
 * The alpha is the lasso's alone: the result is meant for a layer clipped to
 * what was read, and the clip brings that picture's own alpha.
 */
export function shadeArea(src: Uint8ClampedArray, cover: Uint8ClampedArray, w: number, h: number, delta: number): Uint8ClampedArray | null {
  const out = new Uint8ClampedArray(w * h * 4);
  const hints = lineHints(src, w, h);
  const shade = [0, 0, 0];
  let any = false;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x, j = i * 4, coverage = cover[j + 3]!;
      if (!coverage || src[j + 3]! < EMPTY_ALPHA) continue;
      const r = src[j]!, g = src[j + 1]!, b = src[j + 2]!;
      const max = Math.max(r, g, b), min = Math.min(r, g, b);
      if (max <= BLACK || min >= WHITE) continue;

      let cr = r, cg = g, cb = b, anchor = 0, share = 1;
      const hint = hints[i]!;
      // Inside a flat area there is nothing to split, and that is most pixels.
      if (hint && differs(src, j, x, y, w, h)) {
        let best = MIN_STRETCH;
        for (const k of hint === 3 ? BOTH : hint === 1 ? DARK_ONLY : LIGHT_ONLY) {
          const vr = r - k, vg = g - k, vb = b - k, vv = vr * vr + vg * vg + vb * vb;
          for (let ny = Math.max(0, y - FLAT_REACH); ny <= Math.min(h - 1, y + FLAT_REACH); ny++) {
            for (let nx = Math.max(0, x - FLAT_REACH); nx <= Math.min(w - 1, x + FLAT_REACH); nx++) {
              const q = (ny * w + nx) * 4;
              if (src[q + 3]! < EMPTY_ALPHA) continue;
              const ur = src[q]! - k, ug = src[q + 1]! - k, ub = src[q + 2]! - k;
              const uv = ur * vr + ug * vg + ub * vb;
              const stretch = uv / vv;
              if (stretch <= best) continue;
              const uu = ur * ur + ug * ug + ub * ub;
              if (1 - (uv * uv) / (uu * vv) > MAX_SKEW) continue;
              best = stretch;
              anchor = k;
              share = 1 / stretch;
              cr = src[q]!; cg = src[q + 1]!; cb = src[q + 2]!;
            }
          }
        }
      }

      shiftLightness(cr, cg, cb, delta, shade);
      out[j] = anchor + share * (shade[0]! - anchor);
      out[j + 1] = anchor + share * (shade[1]! - anchor);
      out[j + 2] = anchor + share * (shade[2]! - anchor);
      out[j + 3] = coverage;
      any = true;
    }
  }
  return any ? out : null;
}

const DARK_ONLY = [0], LIGHT_ONLY = [255], BOTH = [0, 255];

/** Whether the pixel at byte `j` differs from any of its four neighbours. */
function differs(src: Uint8ClampedArray, j: number, x: number, y: number, w: number, h: number): boolean {
  const off = (q: number): boolean => Math.abs(src[q]! - src[j]!) > 2 || Math.abs(src[q + 1]! - src[j + 1]!) > 2 || Math.abs(src[q + 2]! - src[j + 2]!) > 2;
  return (x > 0 && off(j - 4)) || (x < w - 1 && off(j + 4)) || (y > 0 && off(j - w * 4)) || (y < h - 1 && off(j + w * 4));
}
