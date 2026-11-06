/**
 * The guided filter's arithmetic, apart from any canvas: what `refineMask`
 * computes, as a function of pixel arrays, so it can run in a worker (see
 * guided.worker.ts) instead of holding the page for a quarter of a second.
 */

/** Regularisation: lower follows weaker colour edges, and more texture with them. */
const EPS = 2e-3;
/** How much a decided (binarized) mask's soft edge is narrowed after filtering. */
const EDGE_CONTRAST = 2.5;
/** The subsampled grid is kept at or below this many cells. */
const MAX_GRID = 600_000;

/** Mean over a (2r+1)² window, clamped at the borders, in place of `src`. */
export function boxMean(src: Float32Array, w: number, h: number, r: number, tmp: Float32Array): void {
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
 * The filtered alpha over the window `x0, y0, W × H` of `full` (the mask's
 * pixels over its rect, `fullW` wide), guided by `img` (the picture's pixels
 * over the same window), as RGBA: white, the answer in alpha.
 */
export function guidedFilter(
  full: Uint8ClampedArray,
  fullW: number,
  img: Uint8ClampedArray,
  x0: number,
  y0: number,
  W: number,
  H: number,
  r: number,
  binarize: boolean,
): Uint8ClampedArray<ArrayBuffer> {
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
      const j = ((y + y0) * fullW + (x + x0)) * 4 + 3;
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
  const d = new Uint8ClampedArray(W * H * 4);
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
  return d;
}
