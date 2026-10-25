/**
 * The round tip's coverage as a function of distance from its centre.
 *
 * Two profiles. `round` is photocraft's, which is Photoshop's soft round
 * measured dab by dab: a solid core, then a Gaussian shoulder that runs on
 * past the nominal radius (a hardness-0 tip still paints 8 % at 1.05 R).
 * `feather` is Fotox's Feather Eraser tip: solid inside `hardness × R`, then a
 * long Gaussian over the soft part with a tail that stops at 1/1024, so the eye
 * cannot find where the fade begins.
 *
 * Every per-pixel lookup goes through a table sampled at quarter pixels and
 * built once per radius, so a dab costs a square root and an interpolation per
 * pixel however soft the tip is.
 */

export type TipKind = 'round' | 'feather';

/**
 * Photocraft's measured `(core, shoulder)` per tenth of hardness, both as
 * fractions of the radius (crates/paint/src/lib.rs `TIP_SHAPE`).
 */
const TIP_SHAPE: readonly (readonly [number, number])[] = [
  [0.0, 0.664], [0.14, 0.58], [0.28, 0.5], [0.4, 0.44], [0.52, 0.36], [0.63, 0.29],
  [0.7, 0.24], [0.78, 0.19], [0.84, 0.15], [0.89, 0.11], [1.0, 0.0],
];

/** The shoulder never narrows below this many pixels: a hard tip's antialiased rim. */
const TIP_EDGE_PX = 1.2;

/** Table steps per pixel. */
export const TIP_STEPS = 4;
const STEPS = TIP_STEPS;

/** Core radius and shoulder width, in pixels, of a round tip. */
export function tipShape(radius: number, hardness: number): [number, number] {
  const h = (Number.isNaN(hardness) ? 0 : Math.min(1, Math.max(0, hardness))) * 10;
  const i = Math.min(9, Math.floor(h));
  const t = h - i;
  const a = TIP_SHAPE[i]!;
  const b = TIP_SHAPE[i + 1]!;
  const r0 = a[0] + (b[0] - a[0]) * t;
  const s = a[1] + (b[1] - a[1]) * t;
  const r = Math.max(0, radius);
  // A tip of a few pixels keeps a narrower edge, so a small hard dab stays solid.
  const edge = Math.max(0.25, Math.min(TIP_EDGE_PX, 0.3 * r));
  return [Math.max(0, Math.min(r0 * r, r - edge)), Math.max(1e-3, s * r, edge)];
}

/** `exp(-u)` as `(1 − u/64)⁶⁴`, photocraft's: exactly 0 from `u = 64`. */
function softExp(u: number): number {
  let g = Math.min(1, Math.max(0, 1 - u / 64));
  g *= g; g *= g; g *= g; g *= g; g *= g; g *= g;
  return g;
}

/** Coverage at distance `d` of a round photocraft tip. */
function roundAt(d: number, r0: number, s: number): number {
  if (d <= r0) return 1;
  const x = (d - r0) / s;
  return softExp(x * x);
}

/** Coverage at distance `d` of Fotox's feather tip. */
function featherAt(d: number, core: number, soft: number): number {
  const t = (d - core) / soft;
  if (t <= 0) return 1;
  const v = Math.exp(-((2.5 * t) ** 2) / 2);
  return v < 1 / 1024 ? 0 : v;
}

/** One tip, sampled: `cov(d)` for d in [0, reach]. */
export interface TipTable {
  readonly radius: number;
  /** Past this distance the tip paints nothing. */
  readonly reach: number;
  readonly aliased: boolean;
  readonly lut: Float32Array;
}

/** Coverage at distance `d`, from the table. */
export function tableAt(t: TipTable, d: number): number {
  if (t.aliased) return d <= t.radius ? 1 : 0;
  const f = d * STEPS;
  const i = f | 0;
  const lut = t.lut;
  if (i >= lut.length - 1) return 0;
  const a = lut[i]!;
  return a + (lut[i + 1]! - a) * (f - i);
}

const tables = new Map<string, TipTable>();

/**
 * The table for one tip. Cached because a pressure stroke asks for nearly the
 * same radius dab after dab; radii are keyed at an eighth of a pixel, which
 * is far below what a dab's edge can show.
 */
export function tipTable(radius: number, hardness: number, kind: TipKind, aliased: boolean): TipTable {
  const r = Math.max(0.5, Math.round(radius * 8) / 8);
  const key = `${r}|${hardness}|${kind}|${aliased ? 1 : 0}`;
  const hit = tables.get(key);
  if (hit) return hit;
  let table: TipTable;
  if (aliased) {
    table = { radius: r, reach: r, aliased: true, lut: new Float32Array(0) };
  } else if (kind === 'feather' && hardness < 1) {
    const core = Math.max(0, hardness) * r;
    const soft = Math.max(0.5, r - core);
    const reach = core + 1.49 * soft + 1;
    table = { radius: r, reach, aliased: false, lut: fill(reach, (d) => featherAt(d, core, soft)) };
  } else {
    const [r0, s] = tipShape(r, hardness);
    const reach = r0 + 2.6 * s + 0.5;
    table = { radius: r, reach, aliased: false, lut: fill(reach, (d) => roundAt(d, r0, s)) };
  }
  if (tables.size > 256) tables.clear();
  tables.set(key, table);
  return table;
}

function fill(reach: number, f: (d: number) => number): Float32Array {
  const lut = new Float32Array(Math.ceil(reach * STEPS) + 2);
  for (let i = 0; i < lut.length - 1; i++) lut[i] = f(i / STEPS);
  return lut;
}

/**
 * Distance from the centre where a tip drops to half: the outline the brush
 * cursor draws, which for a soft tip is well inside its reach.
 */
export function halfRadius(radius: number, hardness: number, kind: TipKind): number {
  if (kind === 'feather' && hardness < 1) {
    const core = hardness * radius;
    return core + (radius - core) * (Math.sqrt(2 * Math.LN2) / 2.5);
  }
  const [r0, s] = tipShape(radius, hardness);
  return r0 + s * Math.sqrt(64 * (1 - 0.5 ** (1 / 64)));
}
