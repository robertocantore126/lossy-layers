/*
 * Non-affine warps. Canvas 2D only draws affine maps, so these render by
 * mapping every output pixel *back* into the source and sampling there: a
 * homography through four corners for perspective and distort, and a smooth
 * displacement field built from pins for puppet warp.
 *
 * Everything here works in document space, because the corners and the pins
 * are dragged there; `unit` says how many document pixels one image pixel
 * covers, so a proxy and a full-resolution bake go through the same code.
 */

export interface Pt {
  x: number;
  y: number;
}

export interface WarpRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A layer's pixels, already placed in document space. */
export interface WarpSource {
  img: ImageData;
  /** Document coordinate of the image's top-left corner. */
  x: number;
  y: number;
  /** Document pixels per image pixel. */
  unit: number;
}

/** A puppet pin: where it was planted, and how far it has been pulled. */
export interface Pin {
  x: number;
  y: number;
  dx: number;
  dy: number;
}

/** The four corners of a rectangle, clockwise from the top left. */
export function quadOf(r: WarpRect): Pt[] {
  return [{ x: r.x, y: r.y }, { x: r.x + r.w, y: r.y }, { x: r.x + r.w, y: r.y + r.h }, { x: r.x, y: r.y + r.h }];
}

/** Row-major 3×3. */
export type Mat3 = readonly [number, number, number, number, number, number, number, number, number];

/**
 * The homography taking the unit square to `quad` (corners TL, TR, BR, BL).
 * Solved as the 8 unknowns of `x = (au + bv + c) / (gu + hv + 1)`, which is
 * what keeps straight lines straight: two affine triangles would crease along
 * the diagonal instead.
 */
export function quadMatrix(quad: readonly Pt[]): Mat3 | null {
  if (quad.length !== 4) return null;
  const rows: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = quad[i]!;
    const u = i === 1 || i === 2 ? 1 : 0;
    const v = i >= 2 ? 1 : 0;
    rows.push([u, v, 1, 0, 0, 0, -u * x, -v * x, x]);
    rows.push([0, 0, 0, u, v, 1, -u * y, -v * y, y]);
  }
  for (let col = 0; col < 8; col++) {
    let pivot = col;
    for (let r = col + 1; r < 8; r++) if (Math.abs(rows[r]![col]!) > Math.abs(rows[pivot]![col]!)) pivot = r;
    if (Math.abs(rows[pivot]![col]!) < 1e-9) return null;
    if (pivot !== col) {
      const swap = rows[pivot]!;
      rows[pivot] = rows[col]!;
      rows[col] = swap;
    }
    const row = rows[col]!, inv = 1 / row[col]!;
    for (let c = col; c < 9; c++) row[c] = row[c]! * inv;
    for (let r = 0; r < 8; r++) {
      if (r === col) continue;
      const f = rows[r]![col]!;
      if (!f) continue;
      for (let c = col; c < 9; c++) rows[r]![c] = rows[r]![c]! - f * row[c]!;
    }
  }
  const h = rows.map((r) => r[8]!);
  return [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!, 1];
}

/** The inverse of a 3×3, or null when it is singular. */
export function invertMatrix(m: Mat3): Mat3 | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const k = 1 / det;
  return [
    A * k, (c * h - b * i) * k, (b * f - c * e) * k,
    B * k, (a * i - c * g) * k, (c * d - a * f) * k,
    C * k, (b * g - a * h) * k, (a * e - b * d) * k,
  ];
}

function project(m: Mat3, x: number, y: number): Pt | null {
  const w = m[6] * x + m[7] * y + m[8];
  if (!Number.isFinite(w) || Math.abs(w) < 1e-9) return null;
  return { x: (m[0] * x + m[1] * y + m[2]) / w, y: (m[3] * x + m[4] * y + m[5]) / w };
}

/** Bilinear sample, in premultiplied alpha so edges do not darken. */
const tap = new Float64Array(4);
function sample(src: WarpSource, x: number, y: number): Float64Array {
  tap[0] = tap[1] = tap[2] = tap[3] = 0;
  const fx = (x - src.x) / src.unit - 0.5, fy = (y - src.y) / src.unit - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
  const { img } = src, d = img.data, w = img.width, h = img.height;
  let A = 0, R = 0, G = 0, B = 0;
  for (let j = 0; j < 2; j++) {
    const py = y0 + j;
    if (py < 0 || py >= h) continue;
    const wy = j ? ty : 1 - ty;
    for (let i = 0; i < 2; i++) {
      const px = x0 + i;
      if (px < 0 || px >= w) continue;
      const wt = (i ? tx : 1 - tx) * wy;
      if (wt <= 0) continue;
      const o = (py * w + px) * 4, a = d[o + 3]!;
      if (!a) continue;
      A += wt * a;
      R += wt * a * d[o]!;
      G += wt * a * d[o + 1]!;
      B += wt * a * d[o + 2]!;
    }
  }
  if (A > 0) {
    tap[0] = R / A;
    tap[1] = G / A;
    tap[2] = B / A;
    tap[3] = A;
  }
  return tap;
}

/**
 * The source rectangle drawn through the homography, over the document
 * rectangle `out` at `k` pixels per document pixel.
 */
export function renderQuad(
  src: WarpSource,
  source: WarpRect,
  quad: readonly Pt[],
  out: WarpRect,
  k: number,
): ImageData {
  const image = new ImageData(Math.max(1, Math.round(out.w * k)), Math.max(1, Math.round(out.h * k)));
  const m = quadMatrix(quad), inv = m ? invertMatrix(m) : null;
  if (!inv) return image;
  const d = image.data;
  for (let py = 0; py < image.height; py++) {
    const y = out.y + (py + 0.5) / k;
    for (let px = 0; px < image.width; px++) {
      const uv = project(inv, out.x + (px + 0.5) / k, y);
      // Just outside the frame is let through, so a bilinear tap at the edge
      // still has all four neighbours.
      if (!uv || uv.x < -0.002 || uv.y < -0.002 || uv.x > 1.002 || uv.y > 1.002) continue;
      const t = sample(src, source.x + uv.x * source.w, source.y + uv.y * source.h);
      if (t[3]! <= 0) continue;
      const o = (py * image.width + px) * 4;
      d[o] = t[0]!;
      d[o + 1] = t[1]!;
      d[o + 2] = t[2]!;
      d[o + 3] = t[3]!;
    }
  }
  return image;
}

/**
 * How far the pins pull a point, blended smoothly so a pin has no edge of its
 * own. The window falls to zero at `radius`, so pixels beyond every pin's
 * reach stay exactly where they were.
 */
export function pinShift(pins: readonly Pin[], radius: number, x: number, y: number): [number, number] {
  let sx = 0, sy = 0, sum = 0;
  const r2 = radius * radius;
  // The weight of "stay put". Without it a lone pin pulls its whole reach by
  // the full distance, and the warp ends on a hard edge at the radius.
  const rest = 1 / r2;
  for (const p of pins) {
    const ddx = x - p.x, ddy = y - p.y, d2 = ddx * ddx + ddy * ddy;
    if (d2 >= r2) continue;
    const fall = 1 - Math.sqrt(d2) / radius;
    const w = (fall * fall) / (d2 + 1);
    sx += w * p.dx;
    sy += w * p.dy;
    sum += w;
  }
  const total = sum + rest;
  return sum > 0 ? [sx / total, sy / total] : [0, 0];
}

/** How far any pin reaches, for sizing the result. */
export function pinReach(pins: readonly Pin[]): number {
  let r = 0;
  for (const p of pins) r = Math.max(r, Math.abs(p.dx), Math.abs(p.dy));
  return r;
}

export function renderPuppet(
  src: WarpSource,
  pins: readonly Pin[],
  radius: number,
  out: WarpRect,
  k: number,
): ImageData {
  const image = new ImageData(Math.max(1, Math.round(out.w * k)), Math.max(1, Math.round(out.h * k)));
  const d = image.data;
  for (let py = 0; py < image.height; py++) {
    const y = out.y + (py + 0.5) / k;
    for (let px = 0; px < image.width; px++) {
      const x = out.x + (px + 0.5) / k;
      const [sx, sy] = pinShift(pins, radius, x, y);
      const t = sample(src, x - sx, y - sy);
      if (t[3]! <= 0) continue;
      const o = (py * image.width + px) * 4;
      d[o] = t[0]!;
      d[o + 1] = t[1]!;
      d[o + 2] = t[2]!;
      d[o + 3] = t[3]!;
    }
  }
  return image;
}
