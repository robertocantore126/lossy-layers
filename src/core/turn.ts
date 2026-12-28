import { boundsOf, matrixOf, placementOf, type Affine } from './transform';
import { forgetLayerShape, maskRef, rasterRef } from './tiles/layer';
import { styleIsActive } from '../effects/style';
import type { Store } from './store';
import type { Layer } from './types';

/**
 * Turning and placing several layers as one: the affine helpers the Free
 * Transform box and Edit > Transform > Rotate share.
 */

/** `a` after `b`: the affine that applies `b`, then `a`. */
export function compose(a: Affine, b: Affine): Affine {
  return [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
}
export function invert(m: Affine): Affine | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const a = m[3] / det, b = -m[1] / det, c = -m[2] / det, d = m[0] / det;
  return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
}
/**
 * An affine back to a layer's placement (origin, turn, two scales), keeping
 * the sign of `keepSign`'s horizontal scale so a flipped layer stays the same
 * kind of flip. Null when the affine shears, which a placement cannot hold.
 */
export function placementFrom(m: Affine, keepSign: number, allowShearDrop = false): { x: number; y: number; scaleX: number; scaleY: number; rotation: number } | null {
  const sx = (keepSign < 0 ? -1 : 1) * Math.hypot(m[0], m[1]);
  if (!sx) return null;
  let rotation = Math.atan2(m[1] / sx, m[0] / sx);
  if (Math.abs(rotation) < 1e-9) rotation = 0;
  const c = Math.cos(rotation), s = Math.sin(rotation);
  const sy = -m[2] * s + m[3] * c, shear = m[2] * c + m[3] * s;
  if (!allowShearDrop && Math.abs(shear) > 1e-6 * Math.max(1, Math.abs(sy))) return null;
  if (Math.abs(sy) < 1e-6) return null;
  return { x: m[4], y: m[5], scaleX: sx, scaleY: sy, rotation };
}

/** Where a layer placed `at` stands once `m` has moved it. A placement cannot hold a shear, so that part is left out, as when the drag is applied. */
export function placeMoved(at: ReturnType<typeof placementOf>, m: Affine): ReturnType<typeof placementFrom> {
  const to = compose(m, matrixOf(at));
  return placementFrom(to, at.scaleX) ?? placementFrom(to, at.scaleX, true);
}

/**
 * The layers a box over a group or a multi-selection moves: every layer with
 * pixels inside it. Null when the active layer stands alone.
 */
export function transformMembers(store: Store): Layer[] | null {
  const l = store.activeLayer();
  if (!l) return null;
  const targets = store.layerTargets();
  if (l.kind !== 'group' && targets.length <= 1) return null;
  const doc = store.doc, byId = new Map(doc.layers.map((x) => [x.id, x]));
  const roots = new Set((targets.length > 1 ? targets : [l]).map((t) => t.id));
  const inside = (x: Layer): boolean => {
    for (let cur: Layer | undefined = x, guard = 0; cur && guard < 256; guard++) {
      if (roots.has(cur.id)) return true;
      cur = cur.parent != null ? byId.get(cur.parent) : undefined;
    }
    return false;
  };
  return doc.layers.filter((x) => x.kind !== 'group' && x.kind !== 'adjustment' && !(x.solidFill && !(maskRef(x) && x.maskEnabled)) && inside(x));
}

/**
 * Edit › Transform › Rotate 180° and 90°: the layers turned together about
 * the centre of the box around them. Geometry only, as Free Transform: no
 * pixel is resampled. A refusal (a locked or styled layer) changes nothing
 * and is returned; otherwise null, with `before` called first so the caller
 * can record the step.
 */
export function turnLayers(store: Store, degrees: number, before: () => void): string | null {
  const active = store.activeLayer();
  if (!active) return null;
  const layers = transformMembers(store) ?? (active.kind === 'group' || active.kind === 'adjustment' ? [] : [active]);
  if (!layers.length) return 'Nothing to rotate here.';
  const locked = layers.map((m) => store.lockReason(m, 'position')).find(Boolean);
  if (locked) return locked;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const m of layers) {
    store.uncrop(m);
    const b = boundsOf(placementOf(m), 0, 0, rasterRef(m).width, rasterRef(m).height);
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, a = (degrees * Math.PI) / 180;
  // Exact quarter turns: cos 90° in floating point is 6e-17, and that would
  // leave every turned layer a hair off its pixel grid.
  const q = Math.round(degrees / 90) * 90 === degrees ? ((degrees / 90) % 4 + 4) % 4 : -1;
  const cos = q === 0 ? 1 : q === 1 ? 0 : q === 2 ? -1 : q === 3 ? 0 : Math.cos(a);
  const sin = q === 0 ? 0 : q === 1 ? 1 : q === 2 ? 0 : q === 3 ? -1 : Math.sin(a);
  const turn: Affine = [cos, sin, -sin, cos, cx - cos * cx + sin * cy, cy - sin * cx - cos * cy];
  const placed = layers.map((m) => placementFrom(compose(turn, matrixOf(placementOf(m))), placementOf(m).scaleX));
  if (placed.some((p) => !p)) return 'This turn would shear a layer.';
  if (layers.some((m, i) => placed[i]!.rotation !== 0 && styleIsActive(m.styles))) return 'A layer with live effects cannot be turned yet. Clear its effects to rotate it.';
  before();
  layers.forEach((m, i) => {
    const p = placed[i]!;
    // Back onto whole pixels when the turn lands there, as it does for an
    // unturned layer at a whole-pixel position.
    const snap = (v: number): number => (Math.abs(v - Math.round(v)) < 1e-6 ? Math.round(v) : v);
    let r = p.rotation;
    for (const k of [0, Math.PI / 2, Math.PI, -Math.PI / 2, -Math.PI]) if (Math.abs(r - k) < 1e-9) r = k;
    Object.assign(m, { x: snap(p.x), y: snap(p.y), scaleX: p.scaleX, scaleY: p.scaleY, rotation: r });
    forgetLayerShape(m);
  });
  return null;
}

