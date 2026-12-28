import type { Rect } from './rect';
import type { Layer } from './types';

/**
 * A layer's placement, as both renderers need it.
 *
 * A layer used to have one `scale`, so its plane was always axis-aligned and
 * a document rectangle was `x`, `y`, `w * scale`, `h * scale`. Separate axes
 * and a rotation make that a general affine map, and every place that built
 * such a rectangle by hand now asks here instead. Kept in one module so the
 * CPU compositor, the tile pyramids, the GPU scene and the tools cannot drift
 * apart on which way `rotation` turns or which axis a size follows.
 */
export interface Placement {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  /** Radians, clockwise on screen (y grows down), as `CanvasRenderingContext2D.rotate`. */
  rotation: number;
}

const usable = (v: number | undefined): number | undefined => (Number.isFinite(v) && v !== 0 ? v : undefined);

/**
 * One axis of a layer's placement.
 *
 * `scale` is the single number every layer carried before the axes were split.
 * Older files are migrated on read, but a layer built by hand — a regression
 * fixture, a tool that predates the split — may still carry only that, so it
 * stands in for the axis that is missing. The editor itself writes the axes.
 */
export const scaleXOf = (l: { scaleX?: number; scale?: number }): number => usable(l.scaleX) ?? usable(l.scale) ?? 1;
export const scaleYOf = (l: { scaleY?: number; scale?: number }): number => usable(l.scaleY) ?? usable(l.scale) ?? 1;
export const rotationOf = (l: { rotation?: number }): number => (Number.isFinite(l.rotation) ? (l.rotation as number) : 0);

export function placementOf(l: Layer): Placement {
  return { x: l.x, y: l.y, scaleX: scaleXOf(l), scaleY: scaleYOf(l), rotation: rotationOf(l) };
}

/** The largest of the two axes: what a resolution step or a memory estimate should plan for. */
export const maxScaleOf = (l: { scaleX?: number; scaleY?: number; scale?: number }): number => Math.max(Math.abs(scaleXOf(l)), Math.abs(scaleYOf(l)));

/** Whether the plane is still the axis-aligned one the fast paths assume. */
export const axisAligned = (p: Placement): boolean => p.rotation === 0;

/** `[a, b, c, d, e, f]`, the same order `setTransform` and `DOMMatrix` take. */
export type Affine = readonly [number, number, number, number, number, number];

/**
 * Layer pixels to document pixels: place the origin, turn, then stretch each
 * axis on its own. Stretching first would shear a rotated layer.
 */
export function matrixOf(p: Placement): Affine {
  const c = Math.cos(p.rotation), s = Math.sin(p.rotation);
  return [p.scaleX * c, p.scaleX * s, -p.scaleY * s, p.scaleY * c, p.x, p.y];
}

/** Document pixels back to layer pixels, or null when a scale is zero (nothing is visible). */
export function inverseOf(p: Placement): Affine | null {
  const [a, b, c, d, e, f] = matrixOf(p);
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const ia = d / det, ib = -b / det, ic = -c / det, id = a / det;
  return [ia, ib, ic, id, -(ia * e + ic * f), -(ib * e + id * f)];
}

export function layerToDoc(p: Placement, u: number, v: number): { x: number; y: number } {
  const [a, b, c, d, e, f] = matrixOf(p);
  return { x: a * u + c * v + e, y: b * u + d * v + f };
}

export function docToLayer(p: Placement, x: number, y: number): { x: number; y: number } | null {
  const m = inverseOf(p);
  if (!m) return null;
  return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}

/** The document-space bounding box of a `w × h` layer rectangle starting at `(u, v)` in layer pixels. */
export function boundsOf(p: Placement, u: number, v: number, w: number, h: number): Rect {
  const [a, b, c, d, e, f] = matrixOf(p);
  const x0 = a * u + c * v + e, y0 = b * u + d * v + f;
  const x1 = a * (u + w) + c * v + e, y1 = b * (u + w) + d * v + f;
  const x2 = a * u + c * (v + h) + e, y2 = b * u + d * (v + h) + f;
  const x3 = a * (u + w) + c * (v + h) + e, y3 = b * (u + w) + d * (v + h) + f;
  const minX = Math.min(x0, x1, x2, x3), minY = Math.min(y0, y1, y2, y3);
  return { x: minX, y: minY, w: Math.max(x0, x1, x2, x3) - minX, h: Math.max(y0, y1, y2, y3) - minY };
}

/** The same box for a whole layer, from the pixels it actually holds. */
export function layerBounds(l: Layer, w: number, h: number): Rect {
  return boundsOf(placementOf(l), 0, 0, w, h);
}

/**
 * Draw a layer's pixels through its placement.
 *
 * A rectangle built by hand from `x`, `y` and the two scales loses a turn and
 * turns a flip into a negative width, which some destinations draw and some
 * silently drop. Everything that draws a whole layer as a picture — copies,
 * merges, sampling, rasterizing — comes through here instead, so it places the
 * plane exactly as the compositor does (`drawTurned`).
 */
export function drawPlaced(c: CanvasRenderingContext2D, p: Placement, image: CanvasImageSource): void {
  const [a, b, cc, d, e, f] = matrixOf(p);
  c.save();
  c.transform(a, b, cc, d, e, f);
  c.drawImage(image, 0, 0);
  c.restore();
}

/** The document rectangle a rotated plane covers, padded by `pad` on every side and rounded out. */
export function paddedBounds(p: Placement, w: number, h: number, pad: number): Rect {
  const b = boundsOf(p, 0, 0, w, h);
  const x = Math.floor(b.x - pad), y = Math.floor(b.y - pad);
  return { x, y, w: Math.ceil(b.x + b.w + pad) - x, h: Math.ceil(b.y + b.h + pad) - y };
}

/**
 * The box a layer is drawn in, in layer pixels, for a document region: the
 * inverse map of the region's four corners, made integral and cut to the
 * pixels. Null when the region misses the layer.
 */
export function regionToLayer(p: Placement, w: number, h: number, region: Rect, pad = 1): Rect | null {
  const m = inverseOf(p);
  if (!m) return null;
  let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
  for (const [x, y] of [[region.x, region.y], [region.x + region.w, region.y], [region.x, region.y + region.h], [region.x + region.w, region.y + region.h]] as const) {
    const u = m[0] * x + m[2] * y + m[4], v = m[1] * x + m[3] * y + m[5];
    if (u < minU) minU = u; if (u > maxU) maxU = u;
    if (v < minV) minV = v; if (v > maxV) maxV = v;
  }
  const left = Math.max(0, Math.floor(minU) - pad), top = Math.max(0, Math.floor(minV) - pad);
  const right = Math.min(w, Math.ceil(maxU) + pad), bottom = Math.min(h, Math.ceil(maxV) + pad);
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, w: right - left, h: bottom - top };
}

/** A placement that turns a layer pixels rectangle into a document rectangle, the inverse of `boundsOf` for axis-aligned boxes. */
export function placementOfBox(x: number, y: number, w: number, h: number, layerW: number, layerH: number): Placement {
  return { x, y, scaleX: layerW ? w / layerW : 1, scaleY: layerH ? h / layerH : 1, rotation: 0 };
}

/** Whether two placements put the same plane on the document. */
export function samePlacement(a: Placement, b: Placement): boolean {
  return a.x === b.x && a.y === b.y && a.scaleX === b.scaleX && a.scaleY === b.scaleY && a.rotation === b.rotation;
}

/**
 * The placement a layer needs once its pixels have been mirrored, so that the
 * mirror is the one a person sees.
 *
 * A flip mirrors a layer's pixels inside their own extent and leaves the
 * placement alone. That is right for a layer that is not turned: for one that
 * is, the mirror runs along the plane's own axis, which on screen is a mirror
 * across a tilted line — the image comes out looking smeared sideways and the
 * turn stays where it was.
 *
 * Two things change, and they follow from the pixels moving. The mirror is
 * affine, not centred on the origin: after a horizontal flip the content that
 * lands at layer (0,0) was at (w,0). Reflecting that corner in the mirror's own
 * line — which for a layer is the line through its centre, and for a canvas
 * flip is the document's midline — puts the plane exactly where the picture
 * belongs. And a reflection conjugated by a turn is the same turn the other
 * way round:
 *
 *     M · R(θ) · S = R(−θ) · M · S
 *
 * so the rotation reverses while both scales stay positive, which is what a
 * save file can hold and what the renderers already draw. With `rotation` at
 * zero this reduces to the old arithmetic: a flip of an unturned layer moves
 * nothing, and `x` is `2·at − (x + w·scaleX)` as it always was.
 */
export function flippedPlacement(p: Placement, w: number, h: number, axis: 'x' | 'y', at: number): Placement {
  const horizontal = axis === 'x';
  const corner = horizontal ? layerToDoc(p, w, 0) : layerToDoc(p, 0, h);
  return {
    x: horizontal ? 2 * at - corner.x : corner.x,
    y: horizontal ? corner.y : 2 * at - corner.y,
    scaleX: p.scaleX,
    scaleY: p.scaleY,
    // Reversing a turn that is not there would leave `-0` on a layer.
    rotation: p.rotation === 0 ? 0 : -p.rotation,
  };
}

/**
 * The upright rectangle, relative to the layer's own `x`/`y` and on whole
 * document pixels, around a turned layer's content box (layer pixels).
 *
 * A turned layer's effects are computed on this grid, from its pixels already
 * turned: a shadow then falls where the document's light sends it, at the size
 * the panel says, whatever the angle. Both renderers frame it from here.
 */
export function uprightBox(l: Layer, box: { x0: number; y0: number; x1: number; y1: number }): Rect {
  const b = boundsOf({ ...placementOf(l), x: 0, y: 0 }, box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0);
  const x = Math.floor(b.x), y = Math.floor(b.y);
  return { x, y, w: Math.ceil(b.x + b.w) - x, h: Math.ceil(b.y + b.h) - y };
}
