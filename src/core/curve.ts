/*
 * Curves: a tone curve stored as "x,y" pairs in 0..255 joined by ";", so it
 * fits a ParamValues string and survives the project file untouched. The
 * table through the points is a monotone cubic (Fritsch–Carlson), which never
 * overshoots between points: no halo of clipped highlights or crushed blacks.
 */

export const CURVE_LINE = '0,0;255,255';

export interface CurvePoint {
  x: number;
  y: number;
}

const IDENTITY = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) t[i] = i;
  return t;
})();

function clamp(n: number): number {
  return n < 0 ? 0 : n > 255 ? 255 : n;
}

/** A stored curve as points: in the square, one per x, ordered, ends covered. */
export function curvePoints(spec: string): CurvePoint[] {
  const raw: CurvePoint[] = [];
  for (const part of String(spec ?? '').split(';')) {
    const [sx, sy] = part.split(',');
    if (sx === undefined || sy === undefined) continue;
    const x = Number(sx), y = Number(sy);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    raw.push({ x: clamp(x), y: clamp(y) });
  }
  if (!raw.length) return [{ x: 0, y: 0 }, { x: 255, y: 255 }];
  raw.sort((a, b) => a.x - b.x || a.y - b.y);
  const pts: CurvePoint[] = [];
  for (const p of raw) {
    // Two points on one x would divide by zero; the later one wins.
    if (pts.length && pts[pts.length - 1]!.x === p.x) pts[pts.length - 1] = p;
    else pts.push(p);
  }
  const first = pts[0]!;
  if (first.x > 0) pts.unshift({ x: 0, y: first.y });
  const last = pts[pts.length - 1]!;
  if (last.x < 255) pts.push({ x: 255, y: last.y });
  return pts;
}

/** Points back to the stored form. */
export function curveSpec(points: readonly CurvePoint[]): string {
  return points.map((p) => `${Math.round(p.x)},${Math.round(p.y)}`).join(';');
}

/** The 256 output values of a curve. */
export function curveTable(spec: string): Uint8Array {
  const p = curvePoints(spec);
  if (p.length === 2 && p[0]!.y === p[0]!.x && p[1]!.y === p[1]!.x) return IDENTITY;
  const n = p.length, d: number[] = [], m: number[] = [];
  for (let i = 0; i < n - 1; i++) d.push((p[i + 1]!.y - p[i]!.y) / (p[i + 1]!.x - p[i]!.x));
  m[0] = d[0]!;
  m[n - 1] = d[n - 2]!;
  for (let i = 1; i < n - 1; i++) m[i] = (d[i - 1]! + d[i]!) / 2;
  // Fritsch–Carlson: pull a tangent back inside the monotone region around
  // its segment, which is what keeps the curve from overshooting.
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const a = m[i]! / d[i]!, b = m[i + 1]! / d[i]!, h = a * a + b * b;
    if (h > 9) {
      const t = 3 / Math.sqrt(h);
      m[i] = t * a * d[i]!;
      m[i + 1] = t * b * d[i]!;
    }
  }
  const t = new Uint8Array(256);
  let seg = 0;
  for (let x = 0; x < 256; x++) {
    while (seg < n - 2 && x > p[seg + 1]!.x) seg++;
    const p0 = p[seg]!, p1 = p[seg + 1]!;
    const h = p1.x - p0.x, u = (x - p0.x) / h, u2 = u * u, u3 = u2 * u;
    const y = (2 * u3 - 3 * u2 + 1) * p0.y
      + (u3 - 2 * u2 + u) * h * m[seg]!
      + (-2 * u3 + 3 * u2) * p1.y
      + (u3 - u2) * h * m[seg + 1]!;
    t[x] = Math.round(clamp(y));
  }
  return t;
}
