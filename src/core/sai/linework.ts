/**
 * The ink of PaintTool SAI 1.2.5's linework layers (its Curve and Line tools).
 *
 * A port of VectorCraft's `crates/render/src/pixel/sai.rs`, itself transcribed
 * from sai.exe and checked against strokes SAI rasterized: about 3.5/255 RMS
 * on Rob's linetest.sai, the rest being ~1 px at a very acute Line corner.
 *
 * - Control points are joined by cubics whose handles are
 *   `P ± 0.2·min(|PA|, |PC|)·(û_C − û_A)` on rounded points (Curve) and none on
 *   pointed ones (Line), each segment sampled `round(chord)` times.
 * - A walker puts a dab every `step` along the samples, measured from the last dab.
 * - The dab is a round tip: a flat core and a cos² ramp, splatted with
 *   bilinear 8-bit fractions; under 20 px it is drawn at twice the resolution
 *   and each 2×2 averaged; under 2.5 px it widens by its sub-pixel phase.
 * - Each dab moves the stroke's coverage toward full: `c += (1 − c)·m`, 15-bit.
 *
 * The tip is SAI's hardest (the fourth tip button), density 100 %, no pressure.
 * All integer maths is kept in doubles below 2^53, with floor division where
 * the original shifts, so coordinates past 2^15 px do not overflow.
 */

export interface LineworkPoint {
  x: number;
  y: number;
  /** A Curve point; a Line point is pointed. */
  rounded: boolean;
}

/** A stroke's coverage, 0..0x7FFF, over `w × h` pixels from (x0, y0). */
export interface LineworkCoverage {
  x0: number;
  y0: number;
  w: number;
  h: number;
  c: Int32Array;
}

const fdiv = (a: number, b: number): number => Math.floor(a / b);
const mod = (a: number, m: number): number => ((a % m) + m) % m;

let curveTable: Int32Array | null = null;
function curve(): Int32Array {
  if (curveTable) return curveTable;
  const c = new Int32Array(1025);
  for (let i = 0; i < 1024; i++) {
    let f = (Math.cos((i * Math.PI) / 1023) + 1) * 128 * 256;
    f = Math.min(f, 65535);
    c[i] = (Math.trunc(f * f * 1.52587890625e-5) & 0xffff) >> 1;
  }
  return (curveTable = c);
}

let distTable: Uint16Array | null = null;
function dist(): Uint16Array {
  if (distTable) return distTable;
  const d = new Uint16Array(512 * 512);
  for (let y = 0; y < 512; y++) {
    for (let x = 0; x < 512; x++) {
      const fx = x * 128, fy = y * 128;
      d[y * 512 + x] = Math.min(Math.floor(Math.sqrt(fx * fx + fy * fy)), 65535);
    }
  }
  return (distTable = d);
}

/** The linework rows of tip button 4: (size × 10 below which, spacing, kernel). */
const ROWS: readonly (readonly [number, number, number])[] = [
  [100, 48, 2], [200, 32, 2], [300, 16, 1], [500, 12, 1], [700, 12, 1],
  [1000, 8, 1], [1600, 8, 1], [3000, 6, 1], [9990, 6, 1],
];
/** The ramp width of SAI's four tip buttons, in 1/256 of the radius (0x538c18): 0 soft … 3 hard. */
const RAMPS = [256, 128, 32, 0] as const;
/** The minimum anti-aliasing width, 1/256 px. */
const C8 = 448;

/** Which of SAI's tips, and how dense: the linework pen is button 3 at full density. */
export interface TipOptions {
  /** SAI's tip buttons, 0 the softest (the ramp across the whole radius) to 3 the hardest. */
  button?: 0 | 1 | 2 | 3;
  /** The density the dabs build up to along a stroke, 0..1. */
  density?: number;
}

interface Dab { d: number; rampMin: number; dens: number; step: number; ss: boolean }

/**
 * The per-dab strength that makes overlapping dabs build up to `density` on
 * the line a stroke passes along: the dabs `step` apart that reach a point,
 * each through the tip's falloff (a flat core, then ((1 + cos πt)/2)² across
 * the ramp), combined as the coverage is, `c += (1 − c)·m`. SAI solves the
 * same thing in 0x471ee0, which is not traced; this is solved directly, so a
 * straight stroke's middle lands on the density (scripts/sai-airbrush-check.mjs).
 */
function solveDensity(density: number, d: number, step: number, ramp: number): number {
  if (density >= 1) return 1;
  if (density <= 0) return 0;
  const R = d / 512, gap = step / 65536, core = R * (1 - Math.min(ramp, 256) / 256);
  const ms: number[] = [];
  for (let r = 0, k = 0; r < R && k < 4096; k++, r = k * gap) {
    const t = r <= core ? 0 : (r - core) / Math.max(R - core, 1e-6);
    const m = ((1 + Math.cos(Math.PI * Math.min(t, 1))) / 2) ** 2;
    ms.push(m);
    if (k > 0) ms.push(m);
  }
  const reach = (D: number): number => { let keep = 1; for (const m of ms) keep *= 1 - D * m; return 1 - keep; };
  let lo = 0, hi = 1;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (reach(mid) < density) lo = mid; else hi = mid; }
  return hi;
}

/** The dab of a stroke `sizeFx` wide (16.16 px), at full pressure. */
export function dabParams(sizeFx: number, tip: TipOptions = {}): Dab {
  const s10 = fdiv(sizeFx * 10, 65536);
  const row = ROWS.find((r) => s10 < r[0]);
  const sp = row ? row[1] : 6, kern = row ? row[2] : 1;
  const ss = kern === 2;
  const b8 = fdiv(sizeFx, 256);
  let ecx: number = RAMPS[tip.button ?? 3];
  if (b8 < 0x600) ecx += fdiv((0x400 - Math.max(b8 - 0x200, 0)) * (0xc0 - ecx), 1024);
  let d = fdiv((fdiv(ecx, 2) + 0x100) * b8, 256);
  if (!ss) d -= Math.min(fdiv(Math.max(d - 0x200, 0) * 128, 256), 0x80);
  const dd0 = Math.min(Math.max(d, 0x100), 0x3e700);
  const D = tip.density === undefined ? 1 : solveDensity(tip.density, dd0, sp * dd0, ecx);
  let dens = Math.min(Math.trunc(D * 0x8000), 0x7fff);
  if (!ss && d < 0x200) dens = fdiv(dens * Math.max(d, 0x100), 512);
  const dd = dd0;
  if (d <= 0x160) dens = Math.trunc((Math.max(d, 0) * dens) / 352);
  return { d: dd, rampMin: ecx, dens: Math.min(dens, 0x7fff), step: sp * dd, ss };
}

/** The tip of diameter `d` (1/256 px): a square of side `n`, centred at `half`. */
interface Mask { m: Int32Array; n: number; half: number }

function makeMask(d: number, rampMin: number, dens: number, ss: boolean): Mask {
  const n0 = ((d + 0xff) >> 8 & ~1) + 3;
  const dd = ss ? 2 * d : d, nn = ss ? 2 * n0 : n0;
  const half = nn >> 1;
  const s = dd >= 0x100 ? Math.trunc(0xffffff / ((dd + 0x100) >> 1)) : 0xffff;
  const small = d < 0x400;
  const lutN = small ? 0x3f : 0xff;
  let r = fdiv(C8 * s, 65536);
  if (ss) r += r;
  let ebx = Math.max(rampMin, r);
  if (small) ebx >>= 2;
  ebx = Math.min(Math.max(ebx, 1), lutN);
  const flat = fdiv(dens * 0x7fff, 32768);
  const lut = new Int32Array(lutN + 6);
  const core = lutN - ebx;
  for (let i = 0; i < core; i++) lut[i] = flat;
  const inc = Math.trunc((small ? 0x4000 : 0x10000) / ebx);
  let acc = 0;
  const c = curve();
  for (let i = core; i < lutN; i++) {
    acc += inc;
    const k = Math.min(c[acc >> (small ? 4 : 6)]!, 0x7fff);
    lut[i] = fdiv(k * dens, 32768);
  }
  const sh = small ? 10 : 8;
  const table = dist();
  const side = nn + 1;
  const m = new Int32Array(side * side);
  for (let dy = 0; dy <= half; dy++) {
    const ry = Math.min(dy * s, 0xffff);
    for (let dx = 0; dx <= half; dx++) {
      let v = 0;
      if (dx !== half && dy !== half) {
        const cx = dx * s;
        v = cx >= 0x10000 ? lut[lutN + 1]! : lut[table[(ry >> 7) * 512 + (cx >> 7)]! >> sh]!;
      }
      for (const yy of [half - dy, half + dy]) for (const xx of [half - dx, half + dx]) m[yy * side + xx] = v;
    }
  }
  return { m, n: side, half };
}

const masks = new Map<string, Mask>();
function maskFor(d: number, rampMin: number, dens: number, ss: boolean): Mask {
  const key = `${d}|${rampMin}|${dens}|${ss ? 1 : 0}`;
  let mk = masks.get(key);
  if (!mk) {
    if (masks.size > 256) masks.clear();
    mk = makeMask(d, rampMin, dens, ss);
    masks.set(key, mk);
  }
  return mk;
}

const THIN = [1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0];

/** Dabs under 2.5 px grow by their sub-pixel phase across the stroke. */
function thinBoost(d: number, dens: number, x: number, y: number, k: number): number {
  if (d >= 0x280) return d;
  const ax = 0x80 - Math.abs(mod(fdiv(x, 256), 256) - 0x80);
  const ay = 0x80 - Math.abs(mod(fdiv(y, 256), 256) - 0x80);
  const c = ax * THIN[2 * k]!, a = ay * THIN[2 * k + 1]!;
  const s = c + a !== 0 ? c + a : 0x40;
  const b1 = Math.floor((s * d * 0x6bca1af3) / 2 ** 39);
  const b2 = Math.floor(((0x180 - Math.max(d - 0x100, 0)) * b1 * 0x2aaaaaab) / 2 ** 38);
  return d + fdiv(Math.min(dens, 0x4000) * b2, 16384);
}

/** The mask splatted at (x, y), 16.16 in the mask's grid → values and their origin. */
function splat(x: number, y: number, mk: Mask): { v: Int32Array; x0: number; y0: number } {
  const cx = fdiv(x, 256) + 0x80, cy = fdiv(y, 256) + 0x80;
  const fx = mod(cx, 256), fy = mod(cy, 256);
  const wFF = (fx * fy) >> 2;
  const wNF = ((0x100 - fx) * fy) >> 2;
  const wFN = (fx * (0x100 - fy)) >> 2;
  const wNN = ((0x100 - fx) * (0x100 - fy)) >> 2;
  const n = mk.n, m = mk.m;
  const at = (j: number, i: number): number => (j < n && i < n ? m[j * n + i]! : 0);
  const v = new Int32Array(n * n);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const s = ((at(j, i) * wFF) >> 16) + ((at(j, i + 1) * wNF) >> 16) + ((at(j + 1, i) * wFN) >> 16) + ((at(j + 1, i + 1) * wNN) >> 16);
      v[j * n + i] = Math.min(s << 2, 0x7fff);
    }
  }
  return { v, x0: fdiv(cx, 256) - mk.half, y0: fdiv(cy, 256) - mk.half };
}

/** Where the last `stamp` wrote, in coverage coordinates (x0, y0, x1, y1), clipped. */
const stamped = { x0: 0, y0: 0, x1: 0, y1: 0 };

function stamp(cov: LineworkCoverage, x: number, y: number, mk: Mask, ss: boolean): void {
  const n = mk.n;
  let v: Int32Array, vw: number, vh: number, x0: number, y0: number;
  if (ss) {
    const s = splat(2 * x, 2 * y, mk);
    const ox = mod(s.x0, 2), oy = mod(s.y0, 2);
    const gw = Math.ceil((n + ox) / 2), gh = Math.ceil((n + oy) / 2);
    const out = new Int32Array(gw * gh);
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) out[((j + oy) >> 1) * gw + ((i + ox) >> 1)] += s.v[j * n + i]!;
    }
    for (let i = 0; i < out.length; i++) out[i] = out[i]! >> 2;
    v = out; vw = gw; vh = gh; x0 = fdiv(s.x0, 2); y0 = fdiv(s.y0, 2);
  } else {
    const s = splat(x, y, mk);
    v = s.v; vw = n; vh = n; x0 = s.x0; y0 = s.y0;
  }
  const c = cov.c;
  stamped.x0 = Math.max(x0 - cov.x0, 0); stamped.y0 = Math.max(y0 - cov.y0, 0);
  stamped.x1 = Math.min(x0 + vw - cov.x0, cov.w); stamped.y1 = Math.min(y0 + vh - cov.y0, cov.h);
  for (let j = 0; j < vh; j++) {
    const py = y0 + j - cov.y0;
    if (py < 0 || py >= cov.h) continue;
    for (let i = 0; i < vw; i++) {
      const px = x0 + i - cov.x0;
      const mv = v[j * vw + i]!;
      if (px < 0 || px >= cov.w || mv === 0) continue;
      const k = py * cov.w + px;
      const t = c[k]!;
      c[k] = t + (((0x7fff - t) * mv) >> 15);
    }
  }
}

function handles(cp: readonly LineworkPoint[], i: number): [[number, number], [number, number]] {
  const p = cp[i]!;
  const here: [number, number] = [p.x, p.y];
  if (i === 0 || i + 1 === cp.length || !p.rounded) return [here, here];
  const ax = cp[i - 1]!.x - p.x, ay = cp[i - 1]!.y - p.y;
  const cx = cp[i + 1]!.x - p.x, cy = cp[i + 1]!.y - p.y;
  const d0 = Math.hypot(ax, ay), d1 = Math.hypot(cx, cy);
  if (d0 <= 0 || d1 <= 0) return [here, here];
  const m = Math.min(d0, d1);
  const vx = m * (cx / d1 - ax / d0), vy = m * (cy / d1 - ay / d0);
  return [[p.x - 0.2 * vx, p.y - 0.2 * vy], [p.x + 0.2 * vx, p.y + 0.2 * vy]];
}

/** Round half to even, as SAI counts a segment's samples. */
function roundEven(v: number): number {
  const r = Math.round(v);
  return Math.abs(v % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** The samples SAI walks along: each segment `round(chord)` times. */
export function tessellate(cp: readonly LineworkPoint[]): { x: number; y: number }[] {
  if (!cp.length) return [];
  const pts = [{ x: cp[0]!.x, y: cp[0]!.y }];
  for (let i = 0; i < cp.length - 1; i++) {
    const h0 = handles(cp, i)[1], h1 = handles(cp, i + 1)[0];
    const p0 = cp[i]!, p1 = cp[i + 1]!;
    const ns = Math.max(roundEven(Math.hypot(p1.x - p0.x, p1.y - p0.y)), 1);
    for (let k = 1; k <= ns; k++) {
      const t = k / ns, u = 1 - t;
      const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
      pts.push({ x: a * p0.x + b * h0[0] + c * h1[0] + d * p1.x, y: a * p0.y + b * h0[1] + c * h1[1] + d * p1.y });
    }
  }
  return pts;
}

/** Where the dab walker is: its last dab, in 16.16, and whether it has made one. */
interface Walker { lx: number; ly: number; prev: [number, number] | null; started: boolean }

/** Segment `i` (cp[i] → cp[i + 1]) as SAI samples it, without its first point. */
function segmentSamples(cp: readonly LineworkPoint[], i: number): { x: number; y: number }[] {
  const h0 = handles(cp, i)[1], h1 = handles(cp, i + 1)[0];
  const p0 = cp[i]!, p1 = cp[i + 1]!;
  const ns = Math.max(roundEven(Math.hypot(p1.x - p0.x, p1.y - p0.y)), 1);
  const out: { x: number; y: number }[] = [];
  for (let k = 1; k <= ns; k++) {
    const t = k / ns, u = 1 - t;
    const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    out.push({ x: a * p0.x + b * h0[0] + c * h1[0] + d * p1.x, y: a * p0.y + b * h0[1] + c * h1[1] + d * p1.y });
  }
  return out;
}

/** Walks `pts` from where `w` stands, a dab every `p.step` from the last one. */
function walk(cov: LineworkCoverage, p: Dab, pts: readonly { x: number; y: number }[], w: Walker, touched?: Box): void {
  const dab = (x: number, y: number): void => {
    let k = 0;
    if (w.prev) {
      let ang = Math.atan2(x - w.prev[0], w.prev[1] - y) * 0.5;
      if (ang < 0) ang += Math.PI;
      k = (Math.trunc((ang * 65536) / Math.PI) & 0xffff) >> 12;
    }
    const d = thinBoost(p.d, p.dens, x, y, k);
    stamp(cov, x, y, maskFor(d, p.rampMin, p.dens, p.ss), p.ss);
    if (touched && stamped.x1 > stamped.x0 && stamped.y1 > stamped.y0) grow(touched, cov.x0 + stamped.x0, cov.y0 + stamped.y0, cov.x0 + stamped.x1, cov.y0 + stamped.y1);
    w.prev = [x, y];
  };
  let i = 0;
  if (!w.started && pts.length) {
    w.lx = Math.trunc(pts[0]!.x * 65536); w.ly = Math.trunc(pts[0]!.y * 65536);
    dab(w.lx, w.ly);
    w.started = true;
    i = 1;
  }
  for (; i < pts.length; i++) {
    const fx1 = Math.trunc(pts[i]!.x * 65536), fy1 = Math.trunc(pts[i]!.y * 65536);
    const dx = fx1 - w.lx, dy = fy1 - w.ly;
    const len = Math.hypot(dx, dy);
    let s = p.step;
    let last: [number, number] | null = null;
    while (s <= len) {
      const t = s / len;
      const nx = w.lx + Math.trunc(dx * t), ny = w.ly + Math.trunc(dy * t);
      dab(nx, ny);
      last = [nx, ny];
      s += p.step;
    }
    if (last) [w.lx, w.ly] = last;
  }
}

/** A box in pixels, x1/y1 exclusive; empty while x1 <= x0. */
export interface Box { x0: number; y0: number; x1: number; y1: number }
const emptyBox = (): Box => ({ x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
function grow(b: Box, x0: number, y0: number, x1: number, y1: number): void {
  if (x0 < b.x0) b.x0 = x0; if (y0 < b.y0) b.y0 = y0; if (x1 > b.x1) b.x1 = x1; if (y1 > b.y1) b.y1 = y1;
}

const dabFor = (size: number, tip?: TipOptions): Dab => dabParams(Math.trunc(Math.min(Math.max(size, 0.1), 999) * 65536), tip);

/** The coverage of a stroke through `cp`, `size` pixels wide, clipped to `w × h`. */
export function inkLinework(cp: readonly LineworkPoint[], size: number, w: number, h: number, tip?: TipOptions): LineworkCoverage | null {
  const pts = tessellate(cp);
  if (!pts.length) return null;
  const p = dabFor(size, tip);
  const pad = Math.ceil(p.d / 512) + 4;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const q of pts) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
  const bx0 = Math.max(Math.floor(x0 - pad), 0), by0 = Math.max(Math.floor(y0 - pad), 0);
  const bx1 = Math.min(Math.ceil(x1 + pad), w), by1 = Math.min(Math.ceil(y1 + pad), h);
  if (bx1 <= bx0 || by1 <= by0) return null;
  const cov: LineworkCoverage = { x0: bx0, y0: by0, w: bx1 - bx0, h: by1 - by0, c: new Int32Array((bx1 - bx0) * (by1 - by0)) };
  walk(cov, p, pts, { lx: 0, ly: 0, prev: null, started: false });
  return cov;
}

/**
 * A stroke inked as it grows, for a freehand pen: the same pixels as
 * `inkLinework` over the same points, without re-inking all of it per point.
 * A segment is final once the point after its end exists (that point sets the
 * end's handle), so finished segments are inked once into a kept coverage and
 * only the last one or two are inked again, into a copy, on each read. The
 * dabs land in the same order as `inkLinework`'s, so the 15-bit sums agree.
 */
export class LineworkStroke {
  private readonly cp: LineworkPoint[] = [];
  private readonly p: Dab;
  private readonly pad: number;
  private base: LineworkCoverage | null = null;
  private readonly walker: Walker = { lx: 0, ly: 0, prev: null, started: false };
  /** Segments inked into `base`. */
  private done = 0;
  /** What the last read's tail covered, which the next read may no longer cover. */
  private lastTail: Box = emptyBox();
  /** Pixels the last `coverage()` may have changed since the one before it. */
  changed: Box = emptyBox();

  private readonly w: number;
  private readonly h: number;

  constructor(size: number, w: number, h: number, tip?: TipOptions) {
    this.w = w;
    this.h = h;
    this.p = dabFor(size, tip);
    this.pad = Math.ceil(this.p.d / 512) + 4;
  }

  get length(): number { return this.cp.length; }

  push(pt: LineworkPoint): void { this.cp.push(pt); }

  /** The whole stroke's coverage so far, or null when none of it is on the canvas. */
  coverage(): LineworkCoverage | null {
    const cp = this.cp;
    if (!cp.length) return null;
    const changed = this.changed = this.lastTail;
    // The first dab sits on the first point, before any segment.
    if (!this.walker.started) { this.base = this.grow(this.base, [cp[0]!]); walk(this.base, this.p, [cp[0]!], this.walker, changed); }
    while (this.done + 2 < cp.length) {
      const pts = segmentSamples(cp, this.done++);
      this.base = this.grow(this.base, pts);
      walk(this.base, this.p, pts, this.walker, changed);
    }
    let out = this.base!;
    const tail = this.lastTail = emptyBox();
    if (this.done + 1 < cp.length) {
      const pts = segmentSamples(cp, this.done);
      out = this.grow(out, pts, true);
      walk(out, this.p, pts, { ...this.walker, prev: this.walker.prev && [...this.walker.prev] }, tail);
      grow(changed, tail.x0, tail.y0, tail.x1, tail.y1);
    }
    return out.w > 0 && out.h > 0 ? out : null;
  }

  /** `cov` reaching every dab of `pts`, as a new coverage when it had to grow (or `copy` is asked). */
  private grow(cov: LineworkCoverage | null, pts: readonly { x: number; y: number }[], copy = false): LineworkCoverage {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of pts) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
    let bx0 = Math.max(Math.floor(x0 - this.pad), 0), by0 = Math.max(Math.floor(y0 - this.pad), 0);
    let bx1 = Math.min(Math.ceil(x1 + this.pad), this.w), by1 = Math.min(Math.ceil(y1 + this.pad), this.h);
    if (cov) {
      if (bx0 >= cov.x0 && by0 >= cov.y0 && bx1 <= cov.x0 + cov.w && by1 <= cov.y0 + cov.h) {
        return copy ? { ...cov, c: cov.c.slice() } : cov;
      }
      // Grown with room to spare, so a stroke that keeps going one way
      // reallocates a logarithmic number of times, not once per point.
      const slack = 64 + (cov.w + cov.h >> 2);
      if (bx0 < cov.x0) bx0 = Math.max(bx0 - slack, 0);
      if (by0 < cov.y0) by0 = Math.max(by0 - slack, 0);
      if (bx1 > cov.x0 + cov.w) bx1 = Math.min(bx1 + slack, this.w);
      if (by1 > cov.y0 + cov.h) by1 = Math.min(by1 + slack, this.h);
      bx0 = Math.min(bx0, cov.x0); by0 = Math.min(by0, cov.y0);
      bx1 = Math.max(bx1, cov.x0 + cov.w); by1 = Math.max(by1, cov.y0 + cov.h);
    }
    const w = Math.max(bx1 - bx0, 0), h = Math.max(by1 - by0, 0);
    const out: LineworkCoverage = { x0: bx0, y0: by0, w, h, c: new Int32Array(w * h) };
    if (cov) for (let j = 0; j < cov.h; j++) out.c.set(cov.c.subarray(j * cov.w, (j + 1) * cov.w), (cov.y0 - by0 + j) * w + cov.x0 - bx0);
    return out;
  }
}
