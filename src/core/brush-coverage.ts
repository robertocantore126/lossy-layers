import { tableAt, type TipTable } from './brush-tip';
import { union, type Rect } from './rect';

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
    // Tip space: along the angle, and across it stretched by 1/roundness.
    const dist = (px: number, py: number): number => {
      const dx = px - d.x, dy = py - d.y;
      const u = (dx * cos + dy * sin) / ro;
      const v = -dx * sin + dy * cos;
      return Math.sqrt(u * u + v * v) * scale;
    };
    // Below a few pixels a single sample per pixel aliases the rim, so the
    // smallest tips average a 4×4 grid instead.
    const small = !tip.aliased && d.radius < 4;
    const cov = small
      ? (px: number, py: number): number => {
          let sum = 0;
          for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) sum += tableAt(tip, dist(px - 0.375 + i * 0.25, py - 0.375 + j * 0.25));
          return (sum / 16) * d.flow;
        }
      : (px: number, py: number): number => tableAt(tip, dist(px, py)) * d.flow;
    const depth = this.wet ? (px: number, py: number): number => Math.max(0, 1 - dist(px, py) / tip.radius) : null;
    this.each(rect, mode, d.ceiling, cov, depth);
    this.mark(...rect);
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
  sweep(a: Dab, b: Dab, tip: TipTable): void {
    const reach = tip.reach;
    const rect = this.clampRect(
      Math.min(a.x, b.x) - reach, Math.min(a.y, b.y) - reach,
      Math.max(a.x, b.x) + reach + 1, Math.max(a.y, b.y) + reach + 1,
    );
    if (!rect) return;
    const dx = b.x - a.x, dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const at = (px: number, py: number): [number, number] => {
      const u = len2 > 0 ? Math.min(1, Math.max(0, ((px - a.x) * dx + (py - a.y) * dy) / len2)) : 0;
      const ex = px - (a.x + u * dx), ey = py - (a.y + u * dy);
      const r = Math.max(0.5, a.radius + (b.radius - a.radius) * u);
      return [Math.sqrt(ex * ex + ey * ey) * (tip.radius / r), u];
    };
    const cov = (px: number, py: number): number => {
      const [d, u] = at(px, py);
      const strength = (a.flow + (b.flow - a.flow) * u) * (a.ceiling + (b.ceiling - a.ceiling) * u);
      return tableAt(tip, d) * strength;
    };
    const depth = this.wet ? (px: number, py: number): number => Math.max(0, 1 - at(px, py)[0] / tip.radius) : null;
    // Strength already carries the ceiling, so `max` compares it directly.
    this.each(rect, 'max', 1, cov, depth);
    this.mark(...rect);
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
    const px = img.data;
    for (let y = 0; y < rect.h; y++) {
      const gy = rect.y + y;
      const ty = (gy / TILE) | 0;
      for (let x = 0; x < rect.w; x++) {
        const gx = rect.x + x;
        const t = this.tiles.get(ty * 65536 + ((gx / TILE) | 0));
        if (!t) continue;
        const i = (gy - ty * TILE) * TILE + (gx % TILE);
        let c = t.cov[i]!;
        if (c <= 0) continue;
        if (t.depth) {
          const s = Math.min(1, Math.max(0, (1 - t.depth[i]! - 0.5) / 0.5));
          c *= 0.5 + 0.5 * s * s * (3 - 2 * s);
        }
        if (breakup) c = breakup.apply(c, gx, gy);
        let a = c * 255;
        if (a < 255) a += hash(gx, gy) - 0.5;
        const o = (y * rect.w + x) * 4;
        px[o] = rgb[0];
        px[o + 1] = rgb[1];
        px[o + 2] = rgb[2];
        px[o + 3] = a <= 0 ? 0 : a >= 255 ? 255 : Math.round(a);
      }
    }
    return img;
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
  constructor(private amount: number, private cell: number) {}

  private noise(x: number, y: number, cell: number, seed: number): number {
    const fx = x / cell, fy = y / cell;
    const ix = Math.floor(fx), iy = Math.floor(fy);
    const ease = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10);
    const sx = ease(fx - ix), sy = ease(fy - iy);
    const a = hash(ix, iy, seed), b = hash(ix + 1, iy, seed);
    const c = hash(ix, iy + 1, seed), d = hash(ix + 1, iy + 1, seed);
    const top = a + (b - a) * sx;
    return top + (c + (d - c) * sx - top) * sy;
  }

  apply(e: number, x: number, y: number): number {
    if (e <= 0 || e >= 1) return e;
    const n = 0.65 * this.noise(x, y, this.cell, 3) + 0.35 * this.noise(x, y, this.cell * 0.37, 4) - 0.5;
    return Math.min(1, Math.max(0, e + this.amount * 8 * n * e * (1 - e)));
  }
}
