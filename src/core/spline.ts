/**
 * The curve through a list of points: a centripetal Catmull-Rom spline, the
 * kind that goes through every point and does not loop or overshoot where the
 * points are unevenly spaced. Returned as a dense polyline, so a brush can walk
 * it and an overlay can draw exactly the line the brush will follow.
 */
export interface SplinePoint { x: number; y: number }

/** Knot distance: the square root of the chord is what makes it centripetal. */
const knot = (a: SplinePoint, b: SplinePoint): number => Math.max(1e-6, Math.sqrt(Math.hypot(b.x - a.x, b.y - a.y)));

/** The polyline through `points`, with points at most about `step` apart along each chord. */
export function splinePath(points: readonly SplinePoint[], step = 1): SplinePoint[] {
  // Two control points in one place would give a segment with no direction.
  const p = points.filter((q, i) => i === 0 || Math.hypot(q.x - points[i - 1]!.x, q.y - points[i - 1]!.y) > 1e-3);
  if (p.length < 2) return p.map((q) => ({ x: q.x, y: q.y }));
  const out: SplinePoint[] = [{ x: p[0]!.x, y: p[0]!.y }];
  const reflect = (a: SplinePoint, b: SplinePoint): SplinePoint => ({ x: 2 * a.x - b.x, y: 2 * a.y - b.y });
  for (let i = 0; i + 1 < p.length; i++) {
    const p1 = p[i]!, p2 = p[i + 1]!;
    const p0 = p[i - 1] ?? reflect(p1, p2);
    const p3 = p[i + 2] ?? reflect(p2, p1);
    const t1 = knot(p0, p1), t2 = t1 + knot(p1, p2), t3 = t2 + knot(p2, p3);
    const n = Math.max(4, Math.ceil(Math.hypot(p2.x - p1.x, p2.y - p1.y) / Math.max(1e-3, step)));
    for (let s = 1; s <= n; s++) {
      const t = t1 + ((t2 - t1) * s) / n;
      // Barry and Goldman's pyramid of interpolations, written out per axis.
      const at = (v0: number, v1: number, v2: number, v3: number): number => {
        const a1 = ((t1 - t) * v0 + t * v1) / t1;
        const a2 = ((t2 - t) * v1 + (t - t1) * v2) / (t2 - t1);
        const a3 = ((t3 - t) * v2 + (t - t2) * v3) / (t3 - t2);
        const b1 = ((t2 - t) * a1 + t * a2) / t2;
        const b2 = ((t3 - t) * a2 + (t - t1) * a3) / (t3 - t1);
        return ((t2 - t) * b1 + (t - t1) * b2) / (t2 - t1);
      };
      out.push({ x: at(p0.x, p1.x, p2.x, p3.x), y: at(p0.y, p1.y, p2.y, p3.y) });
    }
  }
  return out;
}

/**
 * The pen pressure along a path of total length `length`, at `distance` from
 * its start, for tapers given as fractions of the length. 1 with no taper.
 */
export function taperPressure(distance: number, length: number, start: number, end: number): number {
  const ramp = (from: number, span: number): number => {
    if (span <= 0) return 1;
    const k = Math.min(1, from / span);
    return k * k * (3 - 2 * k);
  };
  return Math.max(0.05, Math.min(ramp(distance, start * length), ramp(length - distance, end * length)));
}
