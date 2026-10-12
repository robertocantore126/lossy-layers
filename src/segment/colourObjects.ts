/*
 * Objects inside a box, found by colour rather than by a model.
 *
 * SAM reads a box as "the thing that fills it". Round a pair of hair clips
 * fifteen pixels across, drawn with a few pixels of slack, the thing that
 * fills the box is the hair, and SAM answers with the hair; Photoshop does
 * no better (it selected nothing, or a lock of hair). Yet the clips are
 * plain to see: a different colour, with a hard outline. So the picture
 * round the box is split into regions of even colour (Felzenszwalb and
 * Huttenlocher's graph segmentation), and a region is an object in the box
 * when it lies wholly inside the box and its outline stands out from what is
 * round it. Hair runs on out of the box and its strands blend into each
 * other, so it is never one.
 *
 * Tuned on the hair-clip case and checked on a bow, a box held in a hand, a
 * head, a skirt, a hand and whole figures, where it is not used (see
 * `preferColour` in objectSelect for when it is).
 */

/** CIELAB, from sRGB pixels, as three planes. */
export function toLab(px: Uint8ClampedArray, n: number): [Float32Array, Float32Array, Float32Array] {
  const L = new Float32Array(n), A = new Float32Array(n), B = new Float32Array(n);
  const lin = (v: number): number => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const f = (t: number): number => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  for (let i = 0; i < n; i++) {
    const r = lin(px[i * 4]!), g = lin(px[i * 4 + 1]!), b = lin(px[i * 4 + 2]!);
    const fx = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047);
    const fy = f(0.2126 * r + 0.7152 * g + 0.0722 * b);
    const fz = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
    L[i] = 116 * fy - 16; A[i] = 500 * (fx - fy); B[i] = 200 * (fy - fz);
  }
  return [L, A, B];
}

/** A [1 2 1] blur each way, which the segmentation wants against pixel noise. */
function blur(ch: Float32Array, w: number, h: number): Float32Array {
  const tmp = new Float32Array(ch.length), out = new Float32Array(ch.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      tmp[i] = 0.25 * ch[y * w + Math.max(0, x - 1)]! + 0.5 * ch[i]! + 0.25 * ch[y * w + Math.min(w - 1, x + 1)]!;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      out[i] = 0.25 * tmp[Math.max(0, y - 1) * w + x]! + 0.5 * tmp[i]! + 0.25 * tmp[Math.min(h - 1, y + 1) * w + x]!;
    }
  }
  return out;
}

/** Felzenszwalb–Huttenlocher segmentation on 8-connected Lab differences: a label per pixel. */
function segment(lab: [Float32Array, Float32Array, Float32Array], w: number, h: number, k: number, minSize: number): Int32Array {
  const n = w * h;
  const L = blur(lab[0], w, h), A = blur(lab[1], w, h), B = blur(lab[2], w, h);
  const cap = n * 4;
  const ea = new Int32Array(cap), eb = new Int32Array(cap), ew = new Float32Array(cap);
  let m = 0;
  const add = (i: number, j: number): void => {
    const dl = L[i]! - L[j]!, da = A[i]! - A[j]!, db = B[i]! - B[j]!;
    ea[m] = i; eb[m] = j; ew[m] = Math.sqrt(dl * dl + da * da + db * db); m++;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (x + 1 < w) add(i, i + 1);
      if (y + 1 < h) add(i, i + w);
      if (x + 1 < w && y + 1 < h) add(i, i + w + 1);
      if (x > 0 && y + 1 < h) add(i, i + w - 1);
    }
  }
  const order = new Uint32Array(m);
  for (let i = 0; i < m; i++) order[i] = i;
  order.sort((p, q) => ew[p]! - ew[q]!);
  const parent = new Int32Array(n), size = new Int32Array(n).fill(1), th = new Float32Array(n).fill(k);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]!]!; i = parent[i]!; }
    return i;
  };
  for (let t = 0; t < m; t++) {
    const e = order[t]!;
    let a = find(ea[e]!), b = find(eb[e]!);
    if (a === b) continue;
    const wgt = ew[e]!;
    if (wgt <= th[a]! && wgt <= th[b]!) {
      if (size[a]! < size[b]!) [a, b] = [b, a];
      parent[b] = a; size[a] = size[a]! + size[b]!; th[a] = wgt + k / size[a]!;
    }
  }
  for (let t = 0; t < m; t++) {
    const e = order[t]!;
    let a = find(ea[e]!), b = find(eb[e]!);
    if (a !== b && (size[a]! < minSize || size[b]! < minSize)) {
      if (size[a]! < size[b]!) [a, b] = [b, a];
      parent[b] = a; size[a] = size[a]! + size[b]!;
    }
  }
  const label = new Int32Array(n);
  for (let i = 0; i < n; i++) label[i] = find(i);
  return label;
}

interface Region { area: number; inBox: number; l: number; a: number; b: number; edge: number; diff: number }

/** Merge scale: higher makes larger regions. 200 kept each clip whole and apart from the hair. */
const K = 200;
const MIN_SIZE = 12;
/** Mean Lab difference across a region's outline for it to stand out. */
const CONTRAST = 20;
/** A region must lie this much inside the box. */
const INSIDE = 0.97;
/** Area over outline length below which an object is a strip (a highlight, an eyelid line). */
const THICK = 0.8;

/**
 * The objects inside `box` (in `px`'s pixels) as a 0/255 mask the size of `px`.
 * `px` is the area round the box, RGBA, `w`×`h`.
 */
export function colourObjects(
  px: Uint8ClampedArray,
  w: number,
  h: number,
  box: [number, number, number, number],
  lab = toLab(px, w * h),
): Uint8Array {
  const n = w * h;
  const label = segment(lab, w, h, K, MIN_SIZE);
  const [L, A, B] = lab;
  const regions = new Map<number, Region>();
  const reg = (id: number): Region => {
    let r = regions.get(id);
    if (!r) { r = { area: 0, inBox: 0, l: 0, a: 0, b: 0, edge: 0, diff: 0 }; regions.set(id, r); }
    return r;
  };
  const [bx0, by0, bx1, by1] = box;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x, r = reg(label[i]!);
      r.area++; r.l += L[i]!; r.a += A[i]!; r.b += B[i]!;
      if (x >= bx0 && x < bx1 && y >= by0 && y < by1) r.inBox++;
    }
  }
  for (const r of regions.values()) { r.l /= r.area; r.a /= r.area; r.b /= r.area; }
  const neighbours = (visit: (a: number, b: number) => void): void => {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (x + 1 < w && label[i] !== label[i + 1]) visit(label[i]!, label[i + 1]!);
        if (y + 1 < h && label[i] !== label[i + w]) visit(label[i]!, label[i + w]!);
      }
    }
  };
  neighbours((p, q) => {
    const a = regions.get(p)!, b = regions.get(q)!;
    const d = Math.hypot(a.l - b.l, a.a - b.a, a.b - b.b);
    a.edge++; a.diff += d; b.edge++; b.diff += d;
  });

  const boxArea = Math.max(1, (bx1 - bx0) * (by1 - by0));
  const keep = new Set<number>();
  for (const [id, r] of regions) {
    if (r.inBox / r.area < INSIDE) continue;
    if (r.area > boxArea * 0.6 || r.area < Math.max(6, boxArea * 0.002)) continue;
    if (r.edge && r.diff / r.edge >= CONTRAST) keep.add(id);
  }
  // A region bordered mostly by kept ones is part of them: a clip's light
  // middle inside its darker rim.
  for (let pass = 0; pass < 2; pass++) {
    const shared = new Map<number, number>();
    neighbours((p, q) => {
      if (keep.has(q) && !keep.has(p)) shared.set(p, (shared.get(p) ?? 0) + 1);
      if (keep.has(p) && !keep.has(q)) shared.set(q, (shared.get(q) ?? 0) + 1);
    });
    for (const [id, c] of shared) {
      const r = regions.get(id)!;
      if (r.inBox / r.area >= INSIDE && c / Math.max(1, r.edge) >= 0.7) keep.add(id);
    }
  }
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (keep.has(label[i]!)) out[i] = 255;

  // Strips are judged on each connected object as a whole, after its holes are
  // filled, since a clip's rim on its own is a thin ring.
  const comp = new Int32Array(n).fill(-1);
  const stack: number[] = [];
  let next = 0;
  for (let s = 0; s < n; s++) {
    if (!out[s] || comp[s]! >= 0) continue;
    const id = next++;
    const members: number[] = [];
    let edge = 0;
    comp[s] = id; stack.push(s);
    while (stack.length) {
      const i = stack.pop()!;
      members.push(i);
      const x = i % w, y = (i / w) | 0;
      const step = (x2: number, y2: number): void => {
        if (x2 < 0 || y2 < 0 || x2 >= w || y2 >= h) { edge++; return; }
        const j = y2 * w + x2;
        if (!out[j]) { edge++; return; }
        if (comp[j]! < 0) { comp[j] = id; stack.push(j); }
      };
      step(x + 1, y); step(x - 1, y); step(x, y + 1); step(x, y - 1);
    }
    if (members.length / Math.max(1, edge) < THICK) for (const i of members) out[i] = 0;
  }
  return out;
}

/** Mean Lab difference across the outline of `mask` (alpha ≥ 128 is inside), stride `stride`. */
export function outlineContrast(
  lab: [Float32Array, Float32Array, Float32Array],
  w: number,
  h: number,
  mask: ArrayLike<number>,
  stride = 1,
  offset = 0,
): number {
  const [L, A, B] = lab;
  const inside = (i: number): boolean => mask[i * stride + offset]! >= 128;
  let sum = 0, count = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      for (const j of [x + 1 < w ? i + 1 : -1, y + 1 < h ? i + w : -1]) {
        if (j < 0 || inside(i) === inside(j)) continue;
        sum += Math.hypot(L[i]! - L[j]!, A[i]! - A[j]!, B[i]! - B[j]!);
        count++;
      }
    }
  }
  return count ? sum / count : 0;
}
