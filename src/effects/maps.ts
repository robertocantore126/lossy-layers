/**
 * Float maps: the per-pixel arithmetic layer styles are built from.
 *
 * Every map is a `Float32Array` of `w * h` values in 0..1, row-major, over a
 * region padded wide enough that nothing an effect reaches falls off its edge,
 * so the operations here can treat everything past the border as empty.
 */

export interface Grid {
  w: number;
  h: number;
}

/**
 * One box pass, as running sums: the cost is the same at any radius, which is
 * what makes a 60 px glow affordable.
 *
 * The vertical pass keeps one running sum per column and walks the rows,
 * adding the row entering the window and dropping the one leaving it. Walking
 * each column top to bottom instead reads memory a whole row apart on every
 * step, and was four times slower on a 2500 square map.
 */
function boxPass(src: Float32Array, dst: Float32Array, g: Grid, r: number, horizontal: boolean): void {
  const { w, h } = g;
  const norm = 1 / (2 * r + 1);
  if (horizontal) {
    for (let y = 0; y < h; y++) {
      const base = y * w;
      let acc = 0;
      const first = Math.min(r, w - 1);
      for (let i = 0; i <= first; i++) acc += src[base + i]!;
      for (let i = 0; i < w; i++) {
        dst[base + i] = acc * norm;
        const add = i + r + 1;
        const sub = i - r;
        if (add < w) acc += src[base + add]!;
        if (sub >= 0) acc -= src[base + sub]!;
      }
    }
    return;
  }
  const acc = new Float32Array(w);
  const first = Math.min(r, h - 1);
  for (let y = 0; y <= first; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) acc[x]! += src[o + x]!;
  }
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) dst[o + x] = acc[x]! * norm;
    const add = y + r + 1;
    const sub = y - r;
    if (add < h) {
      const ao = add * w;
      for (let x = 0; x < w; x++) acc[x]! += src[ao + x]!;
    }
    if (sub >= 0) {
      const so = sub * w;
      for (let x = 0; x < w; x++) acc[x]! -= src[so + x]!;
    }
  }
}

/**
 * Approximately Gaussian blur, in place: three box passes each way.
 *
 * `size` is the reach the way Photoshop quotes it, roughly where the falloff
 * ends, so each of the three boxes takes a third of it.
 */
export function blur(map: Float32Array, g: Grid, size: number): void {
  const r = Math.round(size / 3);
  if (r < 1) {
    if (size >= 1) box(map, g, 1);
    return;
  }
  const tmp = new Float32Array(map.length);
  for (let k = 0; k < 3; k++) {
    boxPass(map, tmp, g, r, true);
    boxPass(tmp, map, g, r, false);
  }
}

/** One box blur of radius `r` each way, in place. */
export function box(map: Float32Array, g: Grid, r: number): void {
  const rr = Math.max(1, Math.round(r));
  const tmp = new Float32Array(map.length);
  boxPass(map, tmp, g, rr, true);
  boxPass(tmp, map, g, rr, false);
}

/** Two box passes: a tent, the smooth bevel's height profile. */
export function tent(map: Float32Array, g: Grid, width: number): void {
  const r = Math.max(1, Math.round(width / 2));
  box(map, g, r);
  box(map, g, r);
}

/** Copy of `src` moved by whole pixels; what slides in is `fill`. */
export function shift(src: Float32Array, g: Grid, dx: number, dy: number, fill: number): Float32Array {
  const { w, h } = g;
  const out = new Float32Array(src.length).fill(fill);
  const ix = Math.round(dx);
  const iy = Math.round(dy);
  for (let y = 0; y < h; y++) {
    const sy = y - iy;
    if (sy < 0 || sy >= h) continue;
    const x0 = Math.max(0, ix);
    const x1 = Math.min(w, w + ix);
    const so = sy * w - ix;
    const o = y * w;
    for (let x = x0; x < x1; x++) out[o + x] = src[so + x]!;
  }
  return out;
}

/**
 * Photoshop's spread and choke: pull the soft edge outward by raising alpha,
 * so a 100 % spread is a hard edge at the blur's full reach.
 */
export function spread(map: Float32Array, percent: number): void {
  const s = Math.min(0.99, Math.max(0, percent / 100));
  if (s <= 0) return;
  const k = 1 / (1 - s);
  for (let i = 0; i < map.length; i++) {
    const v = map[i]! * k;
    map[i] = v > 1 ? 1 : v;
  }
}

const INF = 1e20;

/** Felzenszwalb's 1D squared distance transform over `n` samples of `f`. */
function edt1d(f: Float32Array, n: number, d: Float32Array, v: Int32Array, z: Float32Array): void {
  let k = 0;
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s = 0;
    for (;;) {
      const p = v[k]!;
      s = (f[q]! + q * q - (f[p]! + p * p)) / (2 * q - 2 * p);
      if (s <= z[k]! && k > 0) k--;
      else break;
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const p = v[k]!;
    d[q] = (q - p) * (q - p) + f[p]!;
  }
}

/**
 * Euclidean distance from every pixel to the nearest pixel where `feature` holds.
 *
 * The column pass of a binary image needs no parabolas: the distance to the
 * nearest feature in the same column is a scan down and a scan back up, done
 * here a row at a time so memory is read in order. Only the row pass, on those
 * squared column distances, needs Felzenszwalb's lower envelope.
 */
function edt(g: Grid, feature: (i: number) => boolean): Float32Array {
  const { w, h } = g;
  const grid = new Float32Array(w * h);
  const BIG = w + h;
  for (let x = 0; x < w; x++) grid[x] = feature(x) ? 0 : BIG;
  for (let y = 1; y < h; y++) {
    const o = y * w;
    const p = o - w;
    for (let x = 0; x < w; x++) grid[o + x] = feature(o + x) ? 0 : grid[p + x]! + 1;
  }
  for (let y = h - 2; y >= 0; y--) {
    const o = y * w;
    const n = o + w;
    for (let x = 0; x < w; x++) {
      const below = grid[n + x]! + 1;
      if (below < grid[o + x]!) grid[o + x] = below;
    }
  }
  for (let i = 0; i < grid.length; i++) {
    const c = grid[i]!;
    grid[i] = c >= BIG ? INF : c * c;
  }
  const f = new Float32Array(w);
  const d = new Float32Array(w);
  const v = new Int32Array(w);
  const z = new Float32Array(w + 1);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) f[x] = grid[o + x]!;
    edt1d(f, w, d, v, z);
    for (let x = 0; x < w; x++) grid[o + x] = Math.sqrt(d[x]!);
  }
  return grid;
}

/**
 * Signed distance to the shape's edge: negative inside, positive outside.
 *
 * Measured between pixel centres on the thresholded shape, then corrected on
 * the anti-aliased rim from the coverage itself, which is what keeps a stroke
 * or a chiselled bevel from stair-stepping along a smooth edge.
 */
/**
 * `signedDistance` applied to coverage: the mask after Expand, Contract, Border
 * or Smooth, still in 0..1.
 *
 * Every reshape reads the distance only up to its own radius (`r - sd + 0.5`
 * saturates past it, and so do the others), which is what lets a caller work on
 * a padded block of a mask instead of the whole document.
 */
export function reshapeAlpha(alpha: Float32Array, g: Grid, fn: (sd: number, a: number) => number): Float32Array {
  const sd = signedDistance(alpha, g);
  const out = new Float32Array(alpha.length);
  for (let i = 0; i < out.length; i++) {
    const v = fn(sd[i]!, alpha[i]!);
    out[i] = v <= 0 ? 0 : v >= 1 ? 1 : v;
  }
  return out;
}

export function signedDistance(alpha: Float32Array, g: Grid): Float32Array {
  const outside = edt(g, (i) => alpha[i]! >= 0.5);
  const inside = edt(g, (i) => alpha[i]! < 0.5);
  const sd = new Float32Array(alpha.length);
  for (let i = 0; i < sd.length; i++) {
    const a = alpha[i]!;
    if (a > 0.002 && a < 0.998) sd[i] = 0.5 - a;
    else if (a >= 0.5) sd[i] = -(inside[i]! - 0.5);
    else sd[i] = outside[i]! - 0.5;
  }
  return sd;
}
