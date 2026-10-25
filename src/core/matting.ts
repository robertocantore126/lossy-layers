import { clamp, copyCanvas, ctx2d, newCanvas } from './canvas';
import type { Size } from './types';

/**
 * Edge refinement for a selection: Photoshop's Select and Mask, applied in the
 * order Photoshop applies it.
 *
 * The method is photocraft's `matting` module, which is itself written from the
 * published papers:
 *
 * * the soft edge comes from a **guided filter** (He, Sun & Tang, ECCV 2010)
 *   with the picture as the guide. Fitting a local linear model to the image
 *   inside a window lets the mask take on the transitions that are really there
 *   — hair, motion blur, a shadow's penumbra — instead of keeping the hard line
 *   a colour threshold produced.
 * * **Smart radius** measures how wide the transition under the edge actually
 *   is, so a sharp cut is not blurred by a band sized for hair and hair is not
 *   left sheared off by a band sized for a sharp cut. Photocraft adapts the
 *   band per pixel; a transition width is a property of the edge rather than of
 *   the pixel, so this measures it once along the boundary and uses the median.
 * * then Smooth, Feather and Contrast, which are one blur each and a level.
 *
 * Work is bounded by the selection's own box grown by the band, so a corner of
 * a 3000 square document costs what the corner costs. The box is processed in
 * strips: the filter holds six float buffers the size of the region it is
 * looking at, and at four bytes a sample a whole 3000 square box would be a
 * quarter of a gigabyte before the first division.
 */
export interface RefineSettings {
  /** Edge-detection band in document pixels. Zero leaves the boundary alone. */
  radius: number;
  /** Widen the band to the transition the edge really has. */
  smartRadius: boolean;
  /** 0..12 px. Photoshop's Smooth: a small blur before feathering. */
  smooth: number;
  /** Document pixels of Gaussian feather, applied after smoothing. */
  feather: number;
  /** −100..100: pulls a soft boundary tighter, or spreads it out. */
  contrast: number;
}

/** A box in document pixels. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * The guided filter's regulariser.
 *
 * It is the variance below which a window is treated as flat rather than as a
 * transition, so it decides what counts as an edge to hold on to. Lower follows
 * softer transitions and lets film grain through; higher ignores anything that
 * is not a real edge and rounds soft ones off.
 */
const EPS = 0.008;

/** Alpha at or below this is not part of the selection. */
const ALPHA_FLOOR = 8;

/** Longest side of the reduced copy the box and the band are measured from. */
const MEASURE_CAP = 512;

/**
 * Rows of the region processed at a time, plus a band of `radius` rows either
 * side that is read but not written.
 */
const STRIP = 128;

/** Bandwidths above this are not worth the buffer, whatever the slider says. */
const MAX_RADIUS = 40;

/**
 * Refine a selection's boundary against the picture it was taken from.
 *
 * `guide` is the flattened document, which is what the boundary should follow.
 * The returned canvas is a new one; `src` is left alone.
 */
export function refineMask(
  src: HTMLCanvasElement,
  guide: HTMLCanvasElement,
  doc: Size,
  o: RefineSettings,
  region?: { plan: RefinePlan; x: number; y: number },
): HTMLCanvasElement {
  let out = copyCanvas(src);
  if (region && !region.plan.box) return out;
  const radius = clamp(Math.round(o.radius), 0, MAX_RADIUS);
  const originalBox = region?.plan.box;
  const box = originalBox ? {
    x: Math.max(0, originalBox.x - region!.x), y: Math.max(0, originalBox.y - region!.y),
    w: Math.min(src.width, originalBox.x + originalBox.w - region!.x) - Math.max(0, originalBox.x - region!.x),
    h: Math.min(src.height, originalBox.y + originalBox.h - region!.y) - Math.max(0, originalBox.y - region!.y),
  } : contentBox(out, radius + 2, doc);
  if (!box) return out;

  if (radius > 0) {
    const band = region ? region.plan.band : o.smartRadius ? smartRadius(out, guide, box, radius) : radius;
    if (band > 0 && box.w > 0 && box.h > 0) guidedFilter(out, guide, box, band, originalBox ? originalBox.y - region!.y - box.y : 0);
  }
  if (o.smooth > 0) out = blur(out, o.smooth);
  if (o.feather > 0) out = blur(out, o.feather);
  if (o.contrast !== 0 && box.w > 0 && box.h > 0) contrast(out, box, o.contrast);
  return out;
}

export interface RefinePlan { box: Box | null; band: number }
/** Shared global bounds and Smart Radius, measured once, not per tile. */
export function planRefinement(src: HTMLCanvasElement, guide: HTMLCanvasElement, doc: Size, o: RefineSettings, pixelScale = 1): RefinePlan {
  const radius = clamp(Math.round(o.radius), 0, MAX_RADIUS);
  const box = contentBox(src, (radius + 2) * pixelScale, doc);
  return { box: box && {x: Math.floor(box.x / pixelScale), y: Math.floor(box.y / pixelScale),
    w: Math.ceil(box.w / pixelScale), h: Math.ceil(box.h / pixelScale)},
    band: box && radius > 0 ? o.smartRadius ? smartRadius(src, guide, box, radius, pixelScale) : radius : 0 };
}

/** A Gaussian on the mask alone, which is what Smooth and Feather both are. */
function blur(src: HTMLCanvasElement, radius: number): HTMLCanvasElement {
  const out = newCanvas(src.width, src.height);
  const c = ctx2d(out);
  c.filter = `blur(${clamp(radius, 0, 60)}px)`;
  c.drawImage(src, 0, 0);
  return out;
}

/**
 * The rectangle a mask covers, grown by `pad`, clipped to the document.
 *
 * Measured from a capped copy for the same reason the selection's own bounds
 * are: a full-resolution readback of a 3000 square mask is 36 MB of pixels to
 * answer a question about a rectangle. The box only has to be close enough to
 * bound the work, and a band's worth of error is invisible.
 */
function contentBox(mask: HTMLCanvasElement, pad: number, doc: Size): Box | null {
  const scale = Math.min(1, MEASURE_CAP / Math.max(mask.width, mask.height));
  const w = Math.max(1, Math.round(mask.width * scale));
  const h = Math.max(1, Math.round(mask.height * scale));
  const small = newCanvas(w, h);
  const c = ctx2d(small);
  c.drawImage(mask, 0, 0, w, h);
  const d = c.getImageData(0, 0, w, h).data;

  let x1 = w;
  let y1 = h;
  let x2 = -1;
  let y2 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (d[(y * w + x) * 4 + 3]! < ALPHA_FLOOR) continue;
      if (x < x1) x1 = x;
      if (x > x2) x2 = x;
      if (y < y1) y1 = y;
      if (y > y2) y2 = y;
    }
  }
  if (x2 < 0) return null;

  const back = 1 / scale;
  const left = Math.floor(x1 * back) - pad;
  const top = Math.floor(y1 * back) - pad;
  const right = Math.ceil((x2 + 1) * back) + pad;
  const bottom = Math.ceil((y2 + 1) * back) + pad;
  const box = {
    x: Math.max(0, left),
    y: Math.max(0, top),
    w: Math.min(doc.width, right) - Math.max(0, left),
    h: Math.min(doc.height, bottom) - Math.max(0, top),
  };
  return box.w > 0 && box.h > 0 ? box : null;
}

/**
 * How wide the transition under this boundary is, in document pixels.
 *
 * Photocraft's rule per pixel is the local range of the guide's luminance over
 * the local largest gradient: a sharp step has both about equal and scores
 * about 1, and a ramp of width L has the same range over a gradient L times
 * gentler, so it scores L. Measuring that at every boundary pixel and taking
 * the median is the same number for the whole-selection band this uses, and it
 * ignores the lone pixel whose window lands on a specular highlight.
 *
 * Read from a reduced copy, so the result is rounded rather than exact, and
 * clamped to twice the slider: smart radius is there to follow the edge, not to
 * overrule what somebody asked for.
 */
function smartRadius(mask: HTMLCanvasElement, guide: HTMLCanvasElement, box: Box, max: number, pixelScale = 1): number {
  const scale = Math.min(1, MEASURE_CAP / Math.max(box.w, box.h));
  const w = Math.max(3, Math.round(box.w * scale));
  const h = Math.max(3, Math.round(box.h * scale));
  const m = newCanvas(w, h);
  const g = newCanvas(w, h);
  const mc = ctx2d(m);
  const gc = ctx2d(g);
  mc.drawImage(mask, box.x, box.y, box.w, box.h, 0, 0, w, h);
  gc.drawImage(guide, box.x, box.y, box.w, box.h, 0, 0, w, h);
  const md = mc.getImageData(0, 0, w, h).data;
  const gd = gc.getImageData(0, 0, w, h).data;

  const lum = (x: number, y: number): number => {
    const i = (y * w + x) * 4;
    // Rec. 709, the same weighting the tape filter treats as luma.
    return (0.2126 * gd[i]! + 0.7152 * gd[i + 1]! + 0.0722 * gd[i + 2]!) / 255;
  };

  const widths: number[] = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const a = md[(y * w + x) * 4 + 3]!;
      // A partly covered pixel is exactly where the boundary passes, which is
      // the only place the transition width is worth measuring.
      if (a <= ALPHA_FLOOR || a >= 255 - ALPHA_FLOOR) continue;
      let lo = 1;
      let hi = 0;
      let grad = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const v = lum(x + dx, y + dy);
          if (v < lo) lo = v;
          if (v > hi) hi = v;
          grad = Math.max(grad, Math.abs(v - lum(x, y)));
        }
      }
      const range = hi - lo;
      if (range <= 1e-3 || grad <= 1e-4) continue;
      widths.push(range / grad);
      if (widths.length >= 4000) break;
    }
  }
  if (!widths.length) return clamp(max, 1, MAX_RADIUS);

  widths.sort((p, q) => p - q);
  const median = widths[widths.length >> 1]!;
  return clamp(Math.round(median / (scale * pixelScale)), 1, Math.min(MAX_RADIUS, max * 2));
}

/**
 * The guided filter itself, on the coverage channel.
 *
 * For every window: `a = cov(I, p) / (var(I) + eps)` and `b = mean(p) - a·mean(I)`,
 * then the answer is `mean(a)·I + mean(b)` at each pixel. It is a local linear
 * model of the mask against the picture, which is what makes an edge land where
 * the picture's edge is rather than where the mask's threshold put it.
 *
 * Only the mask's alpha channel is read and written. The guide is greyscale on
 * purpose: it is the boundaries in the *picture* that matter here, and a colour
 * guide costs three times the buffers to find the same ones.
 */
function guidedFilter(out: HTMLCanvasElement, guide: HTMLCanvasElement, box: Box, radius: number, anchor = 0): void {
  const oc = ctx2d(out);
  const gc = ctx2d(guide);
  const guideImage = gc.getImageData(box.x, box.y, box.w, box.h).data;
  const maskImage = oc.getImageData(box.x, box.y, box.w, box.h);
  const md = maskImage.data;
  const w = box.w;
  const rc = Math.round(radius);

  for (let strip = anchor + Math.floor(-anchor / STRIP) * STRIP; strip < box.h; strip += STRIP) {
    const start = Math.max(0, strip), rows = Math.min(box.h, strip + STRIP) - start;
    // The band of rows either side of this strip is read and filtered as
    // context but never written, so a strip boundary cannot become a seam.
    const top = start - Math.max(0, strip - rc);
    const bottom = Math.min(box.h, strip + STRIP + rc) - (start + rows);
    const y0 = start - top;
    const sh = rows + top + bottom;
    const n = w * sh;

    const I = new Float32Array(n);
    const p = new Float32Array(n);
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < w; x++) {
        const s = ((y0 + y) * w + x) * 4;
        const i = y * w + x;
        I[i] =
          (0.2126 * guideImage[s]! + 0.7152 * guideImage[s + 1]! + 0.0722 * guideImage[s + 2]!) / 255;
        p[i] = md[s + 3]! / 255;
      }
    }

    const meanI = boxMean(I, w, sh, rc);
    const meanP = boxMean(p, w, sh, rc);
    const corrI = boxMean(square(I), w, sh, rc);
    const cross = boxMean(product(I, p), w, sh, rc);

    const a = new Float32Array(n);
    const b = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const variance = corrI[i]! - meanI[i]! * meanI[i]!;
      const covariance = cross[i]! - meanI[i]! * meanP[i]!;
      const ai = covariance / (variance + EPS);
      a[i] = ai;
      b[i] = meanP[i]! - ai * meanI[i]!;
    }

    const meanA = boxMean(a, w, sh, rc);
    const meanB = boxMean(b, w, sh, rc);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < w; x++) {
        const i = (top + y) * w + x;
        const q = clamp(meanA[i]! * I[i]! + meanB[i]!, 0, 1);
        md[((start + y) * w + x) * 4 + 3] = Math.round(q * 255);
      }
    }
  }

  oc.putImageData(maskImage, box.x, box.y);
}

function square(src: Float32Array): Float32Array {
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = src[i]! * src[i]!;
  return out;
}

function product(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i]! * b[i]!;
  return out;
}

/**
 * Box mean of a window of radius `r`, edges clamped.
 *
 * Separable, and each pass is a running sum: the cost per sample is the same at
 * radius 2 as at radius 40, which is what makes the slider free to move without
 * the filter becoming quadratic in it.
 */
function boxMean(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const width = 2 * r + 1;
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let x = -r; x <= r; x++) sum += src[row + clampInt(x, 0, w - 1)]!;
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / width;
      sum += src[row + clampInt(x + r + 1, 0, w - 1)]! - src[row + clampInt(x - r, 0, w - 1)]!;
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -r; y <= r; y++) sum += tmp[clampInt(y, 0, h - 1) * w + x]!;
    for (let y = 0; y < h; y++) {
      out[y * w + x] = sum / width;
      sum += tmp[clampInt(y + r + 1, 0, h - 1) * w + x]! - tmp[clampInt(y - r, 0, h - 1) * w + x]!;
    }
  }
  return out;
}

/**
 * Photoshop's Contrast, on the coverage channel.
 *
 * Subtracting the halfway point, scaling and adding it back leaves a fully or
 * not-at-all selected pixel where it was and moves only the partial ones, which
 * is what makes this tighten an edge rather than shift or fade it.
 */
function contrast(mask: HTMLCanvasElement, box: Box, amount: number): void {
  const c = ctx2d(mask);
  const img = c.getImageData(box.x, box.y, box.w, box.h);
  const d = img.data;
  // 0 at −100 flattens the boundary to halfway and 2 at +100 doubles its
  // steepness; either way a pixel that was fully in or fully out stays there.
  const k = (100 + clamp(amount, -100, 100)) / 100;
  for (let i = 3; i < d.length; i += 4) {
    const v = d[i]! / 255;
    d[i] = Math.round(clamp((v - 0.5) * k + 0.5, 0, 1) * 255);
  }
  c.putImageData(img, box.x, box.y);
}

function clampInt(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
