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
 * Puppet Warp's map, as rigid moving least squares (Schaefer, McPhail and
 * Warren, 2006): around every point the pins are fitted with the turn and the
 * shift that moves them best, weighted by how close each pin is. One pin moves
 * the whole picture; two turn and carry it; a pin left where it was planted
 * holds its part still. Nothing has an edge or a reach: the picture bends as
 * one piece, as Photoshop's mesh does.
 *
 * `from` and `to` are the two ends of each pin. Mapping `to` → `from` gives,
 * for a point of the result, where to read it in the source (the render);
 * `from` → `to` gives where a source point lands (the result's extent).
 */
function rigidMap(from: readonly Pt[], to: readonly Pt[], x: number, y: number, out: Pt): void {
  const n = from.length;
  if (!n) { out.x = x; out.y = y; return; }
  let sw = 0, fx = 0, fy = 0, tx = 0, ty = 0;
  for (let i = 0; i < n; i++) {
    const a = from[i]!, dx = x - a.x, dy = y - a.y, d2 = dx * dx + dy * dy;
    // On a pin: exactly where the pin goes.
    if (d2 < 1e-8) { out.x = to[i]!.x; out.y = to[i]!.y; return; }
    const w = 1 / d2;
    sw += w; fx += w * a.x; fy += w * a.y; tx += w * to[i]!.x; ty += w * to[i]!.y;
  }
  fx /= sw; fy /= sw; tx /= sw; ty /= sw;
  // The best turn from the pins' spread around their centre (2D Procrustes).
  let dot = 0, cross = 0;
  for (let i = 0; i < n; i++) {
    const a = from[i]!, b = to[i]!, dx = x - a.x, dy = y - a.y, w = 1 / (dx * dx + dy * dy);
    const px = a.x - fx, py = a.y - fy, qx = b.x - tx, qy = b.y - ty;
    dot += w * (px * qx + py * qy);
    cross += w * (px * qy - py * qx);
  }
  const len = Math.hypot(dot, cross);
  const c = len > 1e-12 ? dot / len : 1, s = len > 1e-12 ? cross / len : 0;
  const vx = x - fx, vy = y - fy;
  out.x = c * vx - s * vy + tx;
  out.y = s * vx + c * vy + ty;
}

/** Where each pin was planted, and where it has been pulled to. */
function pinEnds(pins: readonly Pin[]): { planted: Pt[]; pulled: Pt[] } {
  return { planted: pins.map((p) => ({ x: p.x, y: p.y })), pulled: pins.map((p) => ({ x: p.x + p.dx, y: p.y + p.dy })) };
}

/**
 * Where the source rectangle `r` lands under the pins: its outline mapped
 * forward, so a turn that swings a corner further than any pin moved is still
 * inside the result.
 */
export function puppetBounds(pins: readonly Pin[], r: WarpRect): WarpRect {
  const { planted, pulled } = pinEnds(pins);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const p: Pt = { x: 0, y: 0 };
  const steps = 64;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    for (const [x, y] of [[r.x + t * r.w, r.y], [r.x + t * r.w, r.y + r.h], [r.x, r.y + t * r.h], [r.x + r.w, r.y + t * r.h]] as const) {
      rigidMap(planted, pulled, x, y, p);
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
    }
  }
  // The outline bends between samples, and pixels have size: a margin.
  const m = 2 + Math.max(r.w, r.h) / steps;
  const x = Math.floor(x0 - m), y = Math.floor(y0 - m);
  return { x, y, w: Math.ceil(x1 + m) - x, h: Math.ceil(y1 + m) - y };
}

export function renderPuppet(
  src: WarpSource,
  pins: readonly Pin[],
  out: WarpRect,
  k: number,
): ImageData {
  const image = new ImageData(Math.max(1, Math.round(out.w * k)), Math.max(1, Math.round(out.h * k)));
  const d = image.data;
  const { planted, pulled } = pinEnds(pins);
  const at: Pt = { x: 0, y: 0 };
  for (let py = 0; py < image.height; py++) {
    const y = out.y + (py + 0.5) / k;
    for (let px = 0; px < image.width; px++) {
      const x = out.x + (px + 0.5) / k;
      // Read back: the result's point pulled to where it came from.
      rigidMap(pulled, planted, x, y, at);
      const t = sample(src, at.x, at.y);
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
 * Edit › Transform › Warp: Photoshop's envelope, one bicubic Bézier patch.
 * Sixteen control points, row by row from the top left (`i` across, `j`
 * down): the corners, two handles on every edge and four inside. The layer's
 * own rectangle is the patch's (u, v) square.
 */
export const GRID = 4;

function bernstein(t: number, out: number[]): number[] {
  const s = 1 - t;
  out[0] = s * s * s; out[1] = 3 * t * s * s; out[2] = 3 * t * t * s; out[3] = t * t * t;
  return out;
}

/** The control points of an unbent patch over the quad (corners TL, TR, BR, BL). */
export function gridOf(quad: readonly Pt[]): Pt[] {
  const [a, b, c, d] = quad as [Pt, Pt, Pt, Pt];
  const out: Pt[] = [];
  for (let j = 0; j < GRID; j++) for (let i = 0; i < GRID; i++) {
    const u = i / 3, v = j / 3;
    const tx = a.x + (b.x - a.x) * u, ty = a.y + (b.y - a.y) * u;
    const bx = d.x + (c.x - d.x) * u, by = d.y + (c.y - d.y) * u;
    out.push({ x: tx + (bx - tx) * v, y: ty + (by - ty) * v });
  }
  return out;
}

const bu: number[] = [0, 0, 0, 0], bv: number[] = [0, 0, 0, 0];
/** The patch at (u, v). */
export function patchAt(grid: readonly Pt[], u: number, v: number): Pt {
  bernstein(u, bu); bernstein(v, bv);
  let x = 0, y = 0;
  for (let j = 0; j < GRID; j++) for (let i = 0; i < GRID; i++) {
    const w = bu[i]! * bv[j]!, p = grid[j * GRID + i]!;
    x += w * p.x; y += w * p.y;
  }
  return { x, y };
}

/** How much each control point carries the patch at (u, v): the Bernstein weights. */
export function patchWeights(u: number, v: number): number[] {
  bernstein(u, bu); bernstein(v, bv);
  const w: number[] = [];
  for (let j = 0; j < GRID; j++) for (let i = 0; i < GRID; i++) w.push(bu[i]! * bv[j]!);
  return w;
}

/** The patch sampled on an (n + 1)² lattice, row by row. */
export function meshOf(grid: readonly Pt[], n: number): Pt[] {
  const out: Pt[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) out.push(patchAt(grid, i / n, j / n));
  return out;
}

/** A curve of the patch, for drawing: `u` fixed (`across` false) or `v` fixed. */
export function patchLine(grid: readonly Pt[], t: number, across: boolean, steps = 32): Pt[] {
  const out: Pt[] = [];
  for (let s = 0; s <= steps; s++) out.push(across ? patchAt(grid, s / steps, t) : patchAt(grid, t, s / steps));
  return out;
}

/** Lattice density of the rendered mesh: smooth at any bend a person drags. */
export const MESH = 48;

/** The (u, v) of the patch under document point `p`, or null off it. */
export function patchUV(grid: readonly Pt[], p: Pt, n = 32): Pt | null {
  const m = meshOf(grid, n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const a = j * (n + 1) + i, b = a + 1, c = a + n + 2, d = a + n + 1;
    for (const [t0, t1, t2, uv] of [[a, b, c, [[i, j], [i + 1, j], [i + 1, j + 1]]], [a, c, d, [[i, j], [i + 1, j + 1], [i, j + 1]]]] as const) {
      const P0 = m[t0]!, P1 = m[t1]!, P2 = m[t2]!;
      const det = (P1.y - P2.y) * (P0.x - P2.x) + (P2.x - P1.x) * (P0.y - P2.y);
      if (Math.abs(det) < 1e-12) continue;
      const l0 = ((P1.y - P2.y) * (p.x - P2.x) + (P2.x - P1.x) * (p.y - P2.y)) / det;
      const l1 = ((P2.y - P0.y) * (p.x - P2.x) + (P0.x - P2.x) * (p.y - P2.y)) / det;
      const l2 = 1 - l0 - l1;
      if (l0 < -1e-6 || l1 < -1e-6 || l2 < -1e-6) continue;
      return {
        x: (l0 * uv[0][0] + l1 * uv[1][0] + l2 * uv[2][0]) / n,
        y: (l0 * uv[0][1] + l1 * uv[1][1] + l2 * uv[2][1]) / n,
      };
    }
  }
  return null;
}

/**
 * The source rectangle drawn through the patch over the document rectangle
 * `out`, at `k` pixels per document pixel. The patch is cut into a fine mesh
 * of triangles and every result pixel inside one reads the source at its
 * (u, v): exact to the mesh, which bends far less than a pixel between nodes.
 * Where the envelope folds over itself, the later triangle wins.
 */
export function renderMesh(src: WarpSource, source: WarpRect, grid: readonly Pt[], out: WarpRect, k: number): ImageData {
  const image = new ImageData(Math.max(1, Math.round(out.w * k)), Math.max(1, Math.round(out.h * k)));
  const d = image.data, W = image.width, H = image.height, n = MESH;
  const m = meshOf(grid, n).map((p) => ({ x: (p.x - out.x) * k, y: (p.y - out.y) * k }));
  const tri = (t0: number, t1: number, t2: number, u0: number, v0: number, u1: number, v1: number, u2: number, v2: number): void => {
    const P0 = m[t0]!, P1 = m[t1]!, P2 = m[t2]!;
    const det = (P1.y - P2.y) * (P0.x - P2.x) + (P2.x - P1.x) * (P0.y - P2.y);
    if (Math.abs(det) < 1e-12) return;
    const x0 = Math.max(0, Math.floor(Math.min(P0.x, P1.x, P2.x))), x1 = Math.min(W - 1, Math.ceil(Math.max(P0.x, P1.x, P2.x)));
    const y0 = Math.max(0, Math.floor(Math.min(P0.y, P1.y, P2.y))), y1 = Math.min(H - 1, Math.ceil(Math.max(P0.y, P1.y, P2.y)));
    for (let py = y0; py <= y1; py++) {
      const cy = py + 0.5;
      for (let px = x0; px <= x1; px++) {
        const cx = px + 0.5;
        const l0 = ((P1.y - P2.y) * (cx - P2.x) + (P2.x - P1.x) * (cy - P2.y)) / det;
        const l1 = ((P2.y - P0.y) * (cx - P2.x) + (P0.x - P2.x) * (cy - P2.y)) / det;
        const l2 = 1 - l0 - l1;
        if (l0 < -1e-7 || l1 < -1e-7 || l2 < -1e-7) continue;
        const u = l0 * u0 + l1 * u1 + l2 * u2, v = l0 * v0 + l1 * v1 + l2 * v2;
        const t = sample(src, source.x + u * source.w, source.y + v * source.h);
        if (t[3]! <= 0) continue;
        const o = (py * W + px) * 4;
        d[o] = t[0]!; d[o + 1] = t[1]!; d[o + 2] = t[2]!; d[o + 3] = t[3]!;
      }
    }
  };
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const a = j * (n + 1) + i, b = a + 1, c = a + n + 2, e = a + n + 1;
    const ua = i / n, ub = (i + 1) / n, va = j / n, vb = (j + 1) / n;
    tri(a, b, c, ua, va, ub, va, ub, vb);
    tri(a, c, e, ua, va, ub, vb, ua, vb);
  }
  return image;
}

/** One warp, as plain data: what a worker needs besides the source pixels. */
export interface WarpParams {
  kind: 'puppet' | 'mesh' | 'quad';
  /** The source's rectangle, for the kinds that map the unit square onto it. */
  source: WarpRect;
  pins: readonly Pin[];
  quad: readonly Pt[];
  grid: readonly Pt[];
  out: WarpRect;
  k: number;
}

export function renderWarp(src: WarpSource, p: WarpParams): ImageData {
  if (p.kind === 'puppet') return renderPuppet(src, p.pins, p.out, p.k);
  return p.kind === 'mesh' ? renderMesh(src, p.source, p.grid, p.out, p.k) : renderQuad(src, p.source, p.quad, p.out, p.k);
}
