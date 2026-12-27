import { TIP_STEPS, tableAt, type TipTable } from './brush-tip';
import { union, type Rect } from './rect';
import { takeCoverageBuffer } from './coverage-pool';

/**
 * A stroke's coverage, in floats, before it is turned into pixels.
 *
 * This is photocraft's `CoverageMap`. Building a stroke up in an 8-bit canvas
 * rounds every dab: at 8 % flow a soft edge steps in visible bands and a held
 * airbrush stalls short of its ceiling. Here each pixel keeps an exact
 * fraction, dabs add to it by one of two rules, and the 8-bit picture is made
 * once per frame, dithered, from whatever changed.
 *
 * Sparse: only the 64-pixel tiles a stroke touches exist, so a dab on a huge
 * layer costs what the dab covers.
 */

/** One placed tip. Positions and radius are layer pixels, the angle radians. */
export interface Dab {
  x: number;
  y: number;
  radius: number;
  angle: number;
  /** 0..1, 1 = round. The tip is squashed across its angle. */
  roundness: number;
  /** How much this dab lays down. */
  flow: number;
  /** The most this dab can raise a pixel to (pen pressure on opacity). */
  ceiling: number;
}

/**
 * How dabs combine.
 *
 * `buildup` is Photoshop's flow: `c ← c + v·(ceiling − c)`, so overlap darkens
 * up to the ceiling. `max` is Fotox's Feather: the strongest touch wins, so a
 * stroke's cross-section is the tip's own fade however often it is scrubbed.
 */
export type Accumulate = 'buildup' | 'max';

const TILE = 64;

interface Tile {
  cov: Float32Array;
  /** Wet Edges: the deepest any dab reaches each pixel (1 at a dab's centre). */
  depth: Float32Array | null;
}

/** A completed stroke's sparse coverage; buffers belong to the receiver. */
export interface CoverageSnapshot {
  width: number;
  height: number;
  tiles: { tx: number; ty: number; cov: Float32Array; depth?: Float32Array }[];
  breakup?: { amount: number; cell: number };
}

export class CoverageMap {
  private tiles = new Map<number, Tile>();
  bounds: Rect | null = null;
  private dirty: Rect | null = null;

  constructor(readonly width: number, readonly height: number, private wet: boolean) {}

  private tile(tx: number, ty: number): Tile {
    const key = ty * 65536 + tx;
    let t = this.tiles.get(key);
    if (!t) {
      t = { cov: new Float32Array(TILE * TILE), depth: this.wet ? new Float32Array(TILE * TILE) : null };
      this.tiles.set(key, t);
    }
    return t;
  }

  /** Coverage at a pixel, 0 where the stroke never reached. */
  at(x: number, y: number): number {
    const t = this.tiles.get(((y / TILE) | 0) * 65536 + ((x / TILE) | 0));
    return t ? t.cov[(y % TILE) * TILE + (x % TILE)]! : 0;
  }

  /** A copy of one 64×64 coverage cell, or null where the stroke never reached. */
  copyCell(tx: number, ty: number): Float32Array | null {
    return this.tiles.get(ty * 65536 + tx)?.cov.slice() ?? null;
  }

  /** Take over a 64×64 coverage cell computed in `brushWorker.ts`; the buffer is this map's from now on. */
  adoptCell(tx: number, ty: number, cov: Float32Array): void {
    const key = ty * 65536 + tx;
    const existing = this.tiles.get(key);
    if (existing) existing.cov = cov;
    else this.tiles.set(key, { cov, depth: this.wet ? new Float32Array(TILE * TILE) : null });
    const x0 = Math.max(0, tx * TILE), y0 = Math.max(0, ty * TILE);
    const x1 = Math.min(this.width, (tx + 1) * TILE), y1 = Math.min(this.height, (ty + 1) * TILE);
    if (x1 > x0 && y1 > y0) this.mark(x0, y0, x1, y1);
  }

  private clampRect(x0: number, y0: number, x1: number, y1: number): [number, number, number, number] | null {
    const ax = Math.max(0, Math.floor(x0));
    const ay = Math.max(0, Math.floor(y0));
    const bx = Math.min(this.width, Math.ceil(x1));
    const by = Math.min(this.height, Math.ceil(y1));
    return bx > ax && by > ay ? [ax, ay, bx, by] : null;
  }

  private mark(ax: number, ay: number, bx: number, by: number): void {
    const r = { x: ax, y: ay, w: bx - ax, h: by - ay };
    this.bounds = union(this.bounds, r);
    this.dirty = union(this.dirty, r);
  }

  /**
   * Visit every pixel of a rect, tile by tile, with the slot it lives in.
   * `f` returns the coverage this touch brings and the depth it reaches.
   */
  private each(
    rect: [number, number, number, number],
    mode: Accumulate,
    ceiling: number,
    f: (px: number, py: number) => number,
    depthOf: ((px: number, py: number) => number) | null,
  ): void {
    const [ax, ay, bx, by] = rect;
    for (let ty = (ay / TILE) | 0; ty * TILE < by; ty++) {
      for (let tx = (ax / TILE) | 0; tx * TILE < bx; tx++) {
        const x0 = Math.max(ax, tx * TILE), x1 = Math.min(bx, (tx + 1) * TILE);
        const y0 = Math.max(ay, ty * TILE), y1 = Math.min(by, (ty + 1) * TILE);
        let t: Tile | null = null;
        for (let y = y0; y < y1; y++) {
          const py = y + 0.5;
          for (let x = x0; x < x1; x++) {
            const v = f(x + 0.5, py);
            if (v <= 0) continue;
            t ??= this.tile(tx, ty);
            const i = (y - ty * TILE) * TILE + (x - tx * TILE);
            const c = t.cov[i]!;
            if (mode === 'max') {
              const n = v * ceiling;
              if (n > c) t.cov[i] = n;
            } else if (ceiling > c) {
              t.cov[i] = c + v * (ceiling - c);
            }
            if (t.depth && depthOf) {
              const d = depthOf(x + 0.5, py);
              if (d > t.depth[i]!) t.depth[i] = d;
            }
          }
        }
      }
    }
  }

  /** Lay one dab. */
  stamp(d: Dab, tip: TipTable, mode: Accumulate): void {
    // Squashing only narrows the tip, so the round reach still bounds it.
    const reach = (tip.reach * Math.max(0.5, d.radius)) / tip.radius;
    const rect = this.clampRect(d.x - reach, d.y - reach, d.x + reach + 1, d.y + reach + 1);
    if (!rect || d.flow <= 0 || d.ceiling <= 0) return;
    const scale = tip.radius / Math.max(0.5, d.radius);
    const cos = Math.cos(d.angle), sin = Math.sin(d.angle);
    const ro = Math.min(1, Math.max(0.01, d.roundness));
    // Below a few pixels a single sample per pixel aliases the rim, so the
    // smallest tips average a 4×4 grid instead.
    if (!tip.aliased && d.radius < 4) {
      // Tip space: along the angle, and across it stretched by 1/roundness.
      const dist = (px: number, py: number): number => {
        const dx = px - d.x, dy = py - d.y;
        const u = (dx * cos + dy * sin) / ro;
        const v = -dx * sin + dy * cos;
        return Math.sqrt(u * u + v * v) * scale;
      };
      const cov = (px: number, py: number): number => {
        let sum = 0;
        for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) sum += tableAt(tip, dist(px - 0.375 + i * 0.25, py - 0.375 + j * 0.25));
        return (sum / 16) * d.flow;
      };
      const depth = this.wet ? (px: number, py: number): number => Math.max(0, 1 - dist(px, py) / tip.radius) : null;
      this.each(rect, mode, d.ceiling, cov, depth);
    } else {
      this.disc(d, tip, mode, rect, scale, cos, sin, ro);
    }
    this.mark(...rect);
  }

  /**
   * `stamp` for every tip but the smallest, the per-pixel work written out:
   * a 346-pixel soft dab is a 600-pixel square, and calling `tableAt` and a
   * distance closure for each of its 360 000 pixels was most of a stroke.
   * Each pixel still computes exactly what the closures did, in the same
   * order, so the coverage is the same float for float; only pixels that
   * cannot change are no longer visited.
   */
  private disc(d: Dab, tip: TipTable, mode: Accumulate, rect: [number, number, number, number], scale: number, cos: number, sin: number, ro: number): void {
    const [ax, ay, bx, by] = rect;
    const lut = tip.lut, lastI = lut.length - 1, aliased = tip.aliased, radius = tip.radius;
    const flow = d.flow, ceiling = d.ceiling, wet = this.wet;
    // Past this tip distance `tableAt` is 0. Squashing only stretches the
    // distance, so the round disc of that size, a pixel wider for rounding,
    // holds every pixel the dab can reach: each row is visited across it only.
    const limit = (aliased ? radius : lastI / TIP_STEPS) / scale + 1, limit2 = limit * limit;
    // A pixel at its ceiling cannot rise: `buildup` adds a share of the room
    // left, `max` at most the ceiling itself (coverage never exceeds 1, so a
    // flow up to 1 keeps every touch at or under it). Wet Edges still tracks
    // depth there, so it visits every pixel.
    const skipFull = !wet && (mode === 'buildup' || flow <= 1);
    const max = mode === 'max', cx = d.x, cy = d.y;
    for (let y = ay; y < by; y++) {
      const py = y + 0.5, dy = py - cy, h2 = limit2 - dy * dy;
      if (h2 < 0) continue;
      const w = Math.sqrt(h2);
      const xs = Math.max(ax, Math.floor(cx - w)), xe = Math.min(bx, Math.ceil(cx + w));
      if (xe <= xs) continue;
      // The row's share of both tip axes; each pixel adds its own, as before.
      const ys = dy * sin, yc = dy * cos;
      const ty = (y / TILE) | 0, row = (y - ty * TILE) * TILE;
      for (let tx = (xs / TILE) | 0; tx * TILE < xe; tx++) {
        const x0 = Math.max(xs, tx * TILE), x1 = Math.min(xe, (tx + 1) * TILE), base = row - tx * TILE;
        let t = this.tiles.get(ty * 65536 + tx);
        let cov = t ? t.cov : null, depth = t ? t.depth : null;
        for (let x = x0; x < x1; x++) {
          const i = base + x;
          if (skipFull && cov !== null && cov[i]! >= ceiling) continue;
          const dx = x + 0.5 - cx;
          const u = (dx * cos + ys) / ro;
          const vv = -dx * sin + yc;
          const dist = Math.sqrt(u * u + vv * vv) * scale;
          let v: number;
          if (aliased) v = dist <= radius ? 1 : 0;
          else {
            const f = dist * TIP_STEPS;
            const k = f | 0;
            if (k >= lastI) continue;
            const a = lut[k]!;
            v = a + (lut[k + 1]! - a) * (f - k);
          }
          v *= flow;
          if (v <= 0) continue;
          if (cov === null) { t = this.tile(tx, ty); cov = t.cov; depth = t.depth; }
          const c = cov[i]!;
          if (max) {
            const n = v * ceiling;
            if (n > c) cov[i] = n;
          } else if (ceiling > c) {
            cov[i] = c + v * (ceiling - c);
          }
          if (depth !== null) {
            const dd = Math.max(0, 1 - dist / radius);
            if (dd > depth[i]!) depth[i] = dd;
          }
        }
      }
    }
  }

  /**
   * A whole-pixel square of the dab's diameter, whatever its angle or
   * roundness: photocraft's `grid_square`, the pixel brush and the Block eraser.
   */
  square(d: Dab): void {
    const size = Math.max(1, Math.round(d.radius * 2));
    const x0 = Math.round(d.x - size / 2), y0 = Math.round(d.y - size / 2);
    const rect = this.clampRect(x0, y0, x0 + size, y0 + size);
    if (!rect || d.flow <= 0 || d.ceiling <= 0) return;
    this.each(rect, 'buildup', d.ceiling, () => d.flow, null);
    this.mark(...rect);
  }

  /**
   * The round tip swept from dab `a` to dab `b`: each pixel takes the tip at
   * its distance from the segment, radius and strength interpolated along it.
   * Exactly what infinitely dense dabs would leave, so a `max` stroke has no
   * ripple at any spacing (Fotox's `paint_max`). `tip` is built at the larger
   * radius; a smaller one scales the distance.
   */
  sweep(a: Dab, b: Dab, tip: TipTable, covered = false): void {
    const reach = tip.reach;
    const rect = this.clampRect(
      Math.min(a.x, b.x) - reach, Math.min(a.y, b.y) - reach,
      Math.max(a.x, b.x) + reach + 1, Math.max(a.y, b.y) + reach + 1,
    );
    if (!rect) return;
    const [ax, ay, bx, by] = rect;
    const dx = b.x - a.x, dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const len = Math.sqrt(len2);
    // Behind `a` every pixel takes the tip at its distance from `a`. When the
    // map already holds at least that (`covered`: see BrushStroke.lay) the
    // segment skips that half, the larger part of a soft tip's square.
    const behind = covered && len2 > 0;
    const reach2 = reach * reach;
    const lut = tip.lut;
    const sameR = a.radius === b.radius;
    const scaleA = tip.radius / Math.max(0.5, a.radius);
    const sameF = a.flow === b.flow && a.ceiling === b.ceiling;
    const fa = a.flow * a.ceiling;
    const depth = this.wet;
    const lastI = lut.length - 1;
    let cx0 = Infinity, cy0 = Infinity, cx1 = -Infinity, cy1 = -Infinity;
    for (let y = ay; y < by; y++) {
      const py = y + 0.5;
      const oy = py - a.y;
      // The capsule is convex, so each row crosses it in one span: the hull
      // of the two end discs' spans and the band's.
      let lo = Infinity, hi = -Infinity;
      const disc = (cx: number, cy: number): void => {
        const h = reach2 - (py - cy) * (py - cy);
        if (h < 0) return;
        const w = Math.sqrt(h);
        if (cx - w < lo) lo = cx - w;
        if (cx + w > hi) hi = cx + w;
      };
      if (!behind) disc(a.x, a.y);
      disc(b.x, b.y);
      if (len2 > 0) {
        // 0 ≤ dot ≤ len², |cross| ≤ reach·len, each linear in x.
        let l = -Infinity, h = Infinity;
        const range = (k: number, c: number, min: number, max: number): void => {
          if (k === 0) {
            if (c < min || c > max) { l = Infinity; h = -Infinity; }
            return;
          }
          const p = (min - c) / k, q = (max - c) / k;
          l = Math.max(l, Math.min(p, q));
          h = Math.min(h, Math.max(p, q));
        };
        range(dx, oy * dy - a.x * dx, 0, len2);
        range(dy, -oy * dx - a.x * dy, -reach * len, reach * len);
        if (l <= h) {
          if (l < lo) lo = l;
          if (h > hi) hi = h;
        }
      }
      if (behind) {
        // dot ≥ 0.
        const c = oy * dy - a.x * dx;
        if (dx > 0) lo = Math.max(lo, -c / dx);
        else if (dx < 0) hi = Math.min(hi, -c / dx);
        else if (c < 0) continue;
      }
      const xs = Math.max(ax, Math.floor(lo - 0.5)), xe = Math.min(bx, Math.ceil(hi + 0.5));
      if (xe <= xs) continue;
      const ty = (y / TILE) | 0;
      const row = (y - ty * TILE) * TILE;
      let changed = false;
      for (let tx = (xs / TILE) | 0; tx * TILE < xe; tx++) {
        const x0 = Math.max(xs, tx * TILE), x1 = Math.min(xe, (tx + 1) * TILE);
        let t: Tile | null = null;
        for (let x = x0; x < x1; x++) {
          const ox = x + 0.5 - a.x;
          let u = len2 > 0 ? (ox * dx + oy * dy) / len2 : 0;
          if (u < 0) {
            if (behind) continue;
            u = 0;
          } else if (u > 1) u = 1;
          const ex = ox - u * dx, ey = oy - u * dy;
          const e2 = ex * ex + ey * ey;
          if (e2 >= reach2) continue;
          const scale = sameR ? scaleA : tip.radius / Math.max(0.5, a.radius + (b.radius - a.radius) * u);
          const dist = Math.sqrt(e2) * scale;
          let v: number;
          if (tip.aliased) v = dist <= tip.radius ? 1 : 0;
          else {
            const f = dist * TIP_STEPS;
            const i = f | 0;
            if (i >= lastI) continue;
            const l0 = lut[i]!;
            v = l0 + (lut[i + 1]! - l0) * (f - i);
          }
          v *= sameF ? fa : (a.flow + (b.flow - a.flow) * u) * (a.ceiling + (b.ceiling - a.ceiling) * u);
          if (v <= 0) continue;
          t ??= this.tile(tx, ty);
          const k = row + (x - tx * TILE);
          let rose = false;
          if (v > t.cov[k]!) {
            t.cov[k] = v;
            rose = true;
          }
          if (depth && t.depth) {
            const d = 1 - dist / tip.radius;
            if (d > t.depth[k]!) {
              t.depth[k] = d;
              rose = true;
            }
          }
          if (rose) {
            changed = true;
            if (x < cx0) cx0 = x;
            if (x > cx1) cx1 = x;
          }
        }
      }
      if (changed) {
        if (y < cy0) cy0 = y;
        cy1 = y;
      }
    }
    // Only what rose needs repainting, which on a continued stroke is the
    // front of the tip.
    if (cx1 >= cx0) this.mark(cx0, cy0, cx1 + 1, cy1 + 1);
  }

  takeDirty(): Rect | null {
    const d = this.dirty;
    this.dirty = null;
    return d;
  }

  /**
   * Turn `rect` into 8-bit RGBA, colour `rgb` with the coverage as alpha.
   *
   * Wet Edges is photocraft's `c · (0.5 + 0.5·smoothstep(0.5, 1, 1 − depth))`:
   * half strength in the stroke's interior, full at its rim. Partial values
   * get ±½ of an 8-bit step of position-stable noise, so long soft fades do not
   * band — the dither both photocraft and Fotox put on the way out.
   */
  toImageData(rect: Rect, rgb: readonly [number, number, number], breakup: Breakup | null): ImageData {
    const img = new ImageData(rect.w, rect.h);
    // One store per pixel rather than four: RGBA little-endian, as every
    // platform a browser runs on lays it out.
    const px = new Uint32Array(img.data.buffer);
    const colour = (rgb[0] | (rgb[1] << 8) | (rgb[2] << 16)) >>> 0;
    this.toAlpha(rect, breakup, (o, alpha) => { px[o] = colour | (alpha << 24); });
    return img;
  }

  /**
   * The same coverage as one byte a pixel — what a tile store's mask blend
   * takes. Identical to the alpha `toImageData` writes, so committing a stroke
   * as a mask and painting it onto a canvas cannot disagree about coverage;
   * only the composite's rounding differs.
   */
  toMask(rect: Rect, breakup: Breakup | null): Uint8Array {
    const mask = new Uint8Array(rect.w * rect.h);
    this.toAlpha(rect, breakup, (o, alpha) => { mask[o] = alpha; });
    return mask;
  }

  /**
   * Copy only existing coverage tiles, without quantizing every covered pixel.
   * Every copy is a view into one buffer, taken from `coverage-pool`: a wide
   * stroke has ~160 tiles, and 160 fresh 16 KiB buffers at pointer-up were
   * enough external memory to start a major GC inside the commit.
   */
  snapshot(rect: Rect, breakup: Breakup | null): CoverageSnapshot {
    const ex = rect.x + rect.w, ey = rect.y + rect.h;
    const picked: [number, Tile][] = [];
    for (const [key, tile] of this.tiles) {
      const tx = key % 65536, ty = Math.floor(key / 65536);
      if (tx * TILE >= ex || (tx + 1) * TILE <= rect.x || ty * TILE >= ey || (ty + 1) * TILE <= rect.y) continue;
      picked.push([key, tile]);
    }
    const area = TILE * TILE, stride = this.wet ? 2 * area : area;
    const floats = new Float32Array(takeCoverageBuffer(picked.length * stride * 4), 0, picked.length * stride);
    const tiles: CoverageSnapshot['tiles'] = picked.map(([key, tile], n) => {
      const cov = floats.subarray(n * stride, n * stride + area);
      cov.set(tile.cov);
      const depth = tile.depth ? floats.subarray(n * stride + area, (n + 1) * stride) : undefined;
      if (depth) depth.set(tile.depth!);
      return { tx: key % 65536, ty: Math.floor(key / 65536), cov, ...(depth ? { depth } : {}) };
    });
    return { width: this.width, height: this.height, tiles,
      ...(breakup ? { breakup: { amount: breakup.amount, cell: breakup.cell } } : {}) };
  }

  /** Walk `rect`'s covered pixels and hand each one its 0..255 alpha. */
  private toAlpha(rect: Rect, breakup: Breakup | null, put: (offset: number, alpha: number) => void): void {
    walkAlpha(this.tiles, rect, breakup, put);
  }
}

/** Shared with the store worker: exactly the preview's quantization and dither. */
export function renderCoverageMask(snapshot: CoverageSnapshot, rect: Rect): Uint8Array {
  const tiles = new Map<number, Tile>(snapshot.tiles.map(tile => [tile.ty * 65536 + tile.tx, { cov: tile.cov, depth: tile.depth ?? null }]));
  const breakup = snapshot.breakup ? new Breakup(snapshot.breakup.amount, snapshot.breakup.cell) : null;
  const mask = new Uint8Array(rect.w * rect.h);
  walkAlpha(tiles, rect, breakup, (offset, alpha) => { mask[offset] = alpha; });
  return mask;
}

function walkAlpha(tiles: Map<number, Tile>, rect: Rect, breakup: Breakup | null, put: (offset: number, alpha: number) => void): void {
    const ex = rect.x + rect.w, ey = rect.y + rect.h;
    // Tile by tile, so each tile is looked up once rather than per pixel.
    for (let ty = (rect.y / TILE) | 0; ty * TILE < ey; ty++) {
      const y0 = Math.max(rect.y, ty * TILE), y1 = Math.min(ey, (ty + 1) * TILE);
      for (let tx = (rect.x / TILE) | 0; tx * TILE < ex; tx++) {
        const t = tiles.get(ty * 65536 + tx);
        if (!t) continue;
        const x0 = Math.max(rect.x, tx * TILE), x1 = Math.min(ex, (tx + 1) * TILE);
        const cov = t.cov, depth = t.depth;
        for (let gy = y0; gy < y1; gy++) {
          const row = (gy - ty * TILE) * TILE - tx * TILE;
          let o = (gy - rect.y) * rect.w + (x0 - rect.x);
          for (let gx = x0; gx < x1; gx++, o++) {
            const i = row + gx;
            let c = cov[i]!;
            if (c <= 0) continue;
            if (depth) {
              const s = Math.min(1, Math.max(0, (1 - depth[i]! - 0.5) / 0.5));
              c *= 0.5 + 0.5 * s * s * (3 - 2 * s);
            }
            if (breakup) c = breakup.apply(c, gx, gy);
            let a = c * 255;
            if (a < 255) a += hash(gx, gy) - 0.5;
            const alpha = a <= 0 ? 0 : a >= 255 ? 255 : (a + 0.5) | 0;
            put(o, alpha);
          }
        }
      }
    }
}

/** A stable value in [0, 1) per pixel. */
export function hash(x: number, y: number, seed = 0): number {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(seed + 1, 0x9e3779b9);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * Fotox's Breakup: soft cloud noise that roughens only the fade band of a
 * feathered stroke, never what is fully on or untouched, for an organic edge
 * instead of an airbrushed one.
 */
export class Breakup {
  private coarse: NoiseOctave;
  private fine: NoiseOctave;

  constructor(readonly amount: number, readonly cell: number) {
    this.coarse = new NoiseOctave(cell, 3);
    this.fine = new NoiseOctave(cell * 0.37, 4);
  }

  apply(e: number, x: number, y: number): number {
    if (e <= 0 || e >= 1) return e;
    const n = 0.65 * this.coarse.at(x, y) + 0.35 * this.fine.at(x, y) - 0.5;
    return Math.min(1, Math.max(0, e + this.amount * 8 * n * e * (1 - e)));
  }
}

/**
 * Value noise on a lattice of `cell` pixels. A scan stays in one cell for
 * many pixels, so the four corner hashes are kept until it leaves.
 */
class NoiseOctave {
  private ix = NaN;
  private iy = NaN;
  private a = 0;
  private b = 0;
  private c = 0;
  private d = 0;

  constructor(private cell: number, private seed: number) {}

  at(x: number, y: number): number {
    const fx = x / this.cell, fy = y / this.cell;
    const ix = Math.floor(fx), iy = Math.floor(fy);
    if (ix !== this.ix || iy !== this.iy) {
      this.ix = ix;
      this.iy = iy;
      this.a = hash(ix, iy, this.seed);
      this.b = hash(ix + 1, iy, this.seed);
      this.c = hash(ix, iy + 1, this.seed);
      this.d = hash(ix + 1, iy + 1, this.seed);
    }
    const tx = fx - ix, ty = fy - iy;
    const sx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
    const sy = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
    const top = this.a + (this.b - this.a) * sx;
    return top + (this.c + (this.d - this.c) * sx - top) * sy;
  }
}
