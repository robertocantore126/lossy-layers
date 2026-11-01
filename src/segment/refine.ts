import { ctx2d, newReadableCanvas } from '../core/canvas';
import type { Size } from '../core/types';

/*
 * Edge refinement for the models' masks: a colour guided filter (He, Sun and
 * Tang), in its fast form.
 *
 * The models answer coarser than the picture. SAM's mask is 256 cells across
 * the longer side, so on a 1080-pixel picture one cell is four pixels and the
 * edge lands anywhere inside it; BiRefNet reads the picture at 1024. Upscaling
 * either one gives an edge that is soft, or stepped, where the picture's own
 * edge is sharp. The guided filter moves the mask's edge onto the picture's:
 * within a window, the output is a linear function of the picture's colour,
 * fitted to the mask. Where the mask is flat, inside or outside an object, the
 * fit is the mask itself, so only the band along the edge changes, and only
 * towards edges that are really in the picture.
 *
 * The fast form fits on a subsampled grid and applies the fit at full
 * resolution, which keeps it to a few tens of milliseconds on a large crop.
 */

export interface Rect { x: number; y: number; width: number; height: number }

/** Regularisation: lower follows weaker colour edges, and more texture with them. */
const EPS = 2e-3;
/** How much a decided (binarized) mask's soft edge is narrowed after filtering. */
const EDGE_CONTRAST = 2.5;
/** The subsampled grid is kept at or below this many cells. */
const MAX_GRID = 600_000;

/** Mean over a (2r+1)² window, clamped at the borders, in place of `src`. */
function boxMean(src: Float32Array, w: number, h: number, r: number, tmp: Float32Array): void {
  // Horizontal running sums into tmp, then vertical back into src.
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let x = 0; x <= Math.min(r, w - 1); x++) sum += src[row + x]!;
    for (let x = 0; x < w; x++) {
      const lo = x - r - 1;
      const hi = x + r;
      if (x > 0) {
        if (hi < w) sum += src[row + hi]!;
        if (lo >= 0) sum -= src[row + lo]!;
      }
      tmp[row + x] = sum / (Math.min(w - 1, hi) - Math.max(0, x - r) + 1);
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = 0; y <= Math.min(r, h - 1); y++) sum += tmp[y * w + x]!;
    for (let y = 0; y < h; y++) {
      const lo = y - r - 1;
      const hi = y + r;
      if (y > 0) {
        if (hi < h) sum += tmp[hi * w + x]!;
        if (lo >= 0) sum -= tmp[lo * w + x]!;
      }
      src[y * w + x] = sum / (Math.min(h - 1, hi) - Math.max(0, y - r) + 1);
    }
  }
}

/**
 * `mask` (document-sized) with its edges moved onto the edges of `guide`.
 *
 * `guide` covers `rect` of the document at the document's scale. `cell` is the
 * size, in document pixels, of one pixel of the model's answer: the filter
 * reaches about one and a half cells either side of the edge, which is as far
 * as the true edge can be from the one the model drew.
 *
 * `binarize` decides inside or outside at half before filtering. SAM's soft
 * answer has broad half-confident plateaus away from any edge, and filtering
 * those only smooths them into a half-selected haze; decided first, the
 * filter is left with the one thing it is good at, the edge.
 */
export function refineMask(
  mask: HTMLCanvasElement,
  guide: HTMLCanvasElement,
  rect: Rect,
  doc: Size,
  cell: number,
  binarize = false,
): HTMLCanvasElement {
  const r = Math.max(2, Math.ceil(cell * 1.5));

  // Only the band round the mask can change: work on its bounds, plus reach.
  const full = ctx2d(mask).getImageData(rect.x, rect.y, rect.width, rect.height).data;
  let x0 = rect.width, y0 = rect.height, x1 = -1, y1 = -1;
  for (let y = 0; y < rect.height; y++) {
    for (let x = 0; x < rect.width; x++) {
      if (full[(y * rect.width + x) * 4 + 3]! > 0) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return mask;
  x0 = Math.max(0, x0 - 3 * r); y0 = Math.max(0, y0 - 3 * r);
  x1 = Math.min(rect.width - 1, x1 + 3 * r); y1 = Math.min(rect.height - 1, y1 + 3 * r);
  const W = x1 - x0 + 1;
  const H = y1 - y0 + 1;

  const img = ctx2d(guide).getImageData(x0, y0, W, H).data;

  // The subsampled grid: a quarter of the reach, and never too many cells.
  let s = Math.max(1, Math.floor(r / 4));
  s = Math.max(s, Math.ceil(Math.sqrt((W * H) / MAX_GRID)));
  const w = Math.ceil(W / s);
  const h = Math.ceil(H / s);
  const n = w * h;
  const rl = Math.max(1, Math.round(r / s));

  // Block averages of the guide's colour and the mask.
  const R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n), P = new Float32Array(n);
  const cnt = new Float32Array(n);
  for (let y = 0; y < H; y++) {
    const gy = Math.floor(y / s) * w;
    for (let x = 0; x < W; x++) {
      const k = gy + Math.floor(x / s);
      const i = (y * W + x) * 4;
      const j = ((y + y0) * rect.width + (x + x0)) * 4 + 3;
      R[k] += img[i]! / 255; G[k] += img[i + 1]! / 255; B[k] += img[i + 2]! / 255;
      P[k] += binarize ? (full[j]! >= 128 ? 1 : 0) : full[j]! / 255;
      cnt[k]++;
    }
  }
  for (let k = 0; k < n; k++) { const c = cnt[k]!; R[k] /= c; G[k] /= c; B[k] /= c; P[k] /= c; }

  // Window statistics.
  const tmp = new Float32Array(n);
  const prod = (a: Float32Array, b: Float32Array): Float32Array => {
    const o = new Float32Array(n);
    for (let k = 0; k < n; k++) o[k] = a[k]! * b[k]!;
    boxMean(o, w, h, rl, tmp);
    return o;
  };
  const rr = prod(R, R), rg = prod(R, G), rb = prod(R, B), gg = prod(G, G), gb = prod(G, B), bb = prod(B, B);
  const rp = prod(R, P), gp = prod(G, P), bp = prod(B, P);
  const mR = R.slice(), mG = G.slice(), mB = B.slice(), mP = P.slice();
  boxMean(mR, w, h, rl, tmp); boxMean(mG, w, h, rl, tmp); boxMean(mB, w, h, rl, tmp); boxMean(mP, w, h, rl, tmp);

  // Per window: a = (Σ + εI)⁻¹ cov(I, p), b = p̄ − a·Ī.
  const aR = new Float32Array(n), aG = new Float32Array(n), aB = new Float32Array(n), bK = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const mr = mR[k]!, mg = mG[k]!, mb = mB[k]!, mp = mP[k]!;
    const vrr = rr[k]! - mr * mr + EPS, vrg = rg[k]! - mr * mg, vrb = rb[k]! - mr * mb;
    const vgg = gg[k]! - mg * mg + EPS, vgb = gb[k]! - mg * mb, vbb = bb[k]! - mb * mb + EPS;
    const cr = rp[k]! - mr * mp, cg = gp[k]! - mg * mp, cb = bp[k]! - mb * mp;
    // Inverse of the symmetric 3×3 by cofactors.
    const i00 = vgg * vbb - vgb * vgb, i01 = vrb * vgb - vrg * vbb, i02 = vrg * vgb - vrb * vgg;
    const i11 = vrr * vbb - vrb * vrb, i12 = vrb * vrg - vrr * vgb, i22 = vrr * vgg - vrg * vrg;
    const det = vrr * i00 + vrg * i01 + vrb * i02;
    const ar = (i00 * cr + i01 * cg + i02 * cb) / det;
    const ag = (i01 * cr + i11 * cg + i12 * cb) / det;
    const ab = (i02 * cr + i12 * cg + i22 * cb) / det;
    aR[k] = ar; aG[k] = ag; aB[k] = ab;
    bK[k] = mp - ar * mr - ag * mg - ab * mb;
  }
  boxMean(aR, w, h, rl, tmp); boxMean(aG, w, h, rl, tmp); boxMean(aB, w, h, rl, tmp); boxMean(bK, w, h, rl, tmp);

  // Apply at full resolution, the coefficients interpolated between cells.
  const out = newReadableCanvas(doc.width, doc.height);
  const oc = ctx2d(out);
  oc.drawImage(mask, 0, 0);
  const res = oc.createImageData(W, H);
  const d = res.data;
  for (let y = 0; y < H; y++) {
    const fy = Math.min(h - 1, Math.max(0, (y + 0.5) / s - 0.5));
    const ya = Math.floor(fy), yb = Math.min(h - 1, ya + 1), ty = fy - ya;
    for (let x = 0; x < W; x++) {
      const fx = Math.min(w - 1, Math.max(0, (x + 0.5) / s - 0.5));
      const xa = Math.floor(fx), xb = Math.min(w - 1, xa + 1), tx = fx - xa;
      const k00 = ya * w + xa, k01 = ya * w + xb, k10 = yb * w + xa, k11 = yb * w + xb;
      const lerp = (a: Float32Array): number =>
        (a[k00]! * (1 - tx) + a[k01]! * tx) * (1 - ty) + (a[k10]! * (1 - tx) + a[k11]! * tx) * ty;
      const i = (y * W + x) * 4;
      const q = lerp(aR) * img[i]! / 255 + lerp(aG) * img[i + 1]! / 255 + lerp(aB) * img[i + 2]! / 255 + lerp(bK);
      d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
      // A decided mask keeps a narrow edge: Photoshop's answers to the same
      // boxes were a third as soft as the filter's, and a wide soft band
      // reads as the selection taking a halo of whatever is next to it.
      const e = binarize ? (q - 0.5) * EDGE_CONTRAST + 0.5 : q;
      d[i + 3] = Math.round(Math.min(1, Math.max(0, e)) * 255);
    }
  }
  oc.putImageData(res, rect.x + x0, rect.y + y0);
  return out;
}
