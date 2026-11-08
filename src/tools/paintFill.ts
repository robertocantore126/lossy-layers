import { ctx2d, newCanvas } from '../core/canvas';
import { snapshotLayer } from '../core/tiles/layer';
import { inverseOf, placementOf } from '../core/transform';
import type { DocState, Layer } from '../core/types';
import { floodMask } from './flood';

/**
 * Paint mode's fill, the part the Paint Bucket does not do: what it looks at
 * and how it closes gaps. The bucket floods the active layer's own pixels; in
 * paint mode the lines usually sit on another layer of the same group, so the
 * flood reads the whole group as one picture and the paint still lands in the
 * active layer. Gap fill is cpaint's: a line that does not quite close still
 * holds the fill.
 */

/**
 * The picture the fill reads, as a document of its own: the active layer's
 * nearest group with everything in it (`useGroup`), or the layer alone.
 * Drawn plain — full opacity, no effects, no mask — since the fill follows
 * the lines as drawn, not as the group's settings fade them.
 */
export function referenceDoc(doc: DocState, layer: Layer, useGroup: boolean): DocState {
  const group = useGroup && layer.parent != null ? doc.layers.find((l) => l.id === layer.parent) ?? null : null;
  if (group) return groupDoc(doc, group);
  return { ...doc, matte: 'transparent', preview: undefined, layers: [Object.assign(snapshotLayer(layer), PLAIN)] };
}

const PLAIN = { parent: undefined, opacity: 1, blend: 'source-over' as const, styles: null, maskEnabled: false, clip: false, visible: true };

/** `group` with everything in it, drawn plain, as a document of its own. */
export function groupDoc(doc: DocState, group: Layer): DocState {
  const byId = new Map(doc.layers.map((l) => [l.id, l]));
  const inside = (l: Layer): boolean => {
    for (let p = l.parent, guard = 0; p != null && guard < 256; guard++) {
      if (p === group.id) return true;
      p = byId.get(p)?.parent;
    }
    return false;
  };
  const members = doc.layers.filter(inside).map(snapshotLayer);
  return { ...doc, matte: 'transparent', preview: undefined, layers: [...members, Object.assign(snapshotLayer(group), PLAIN, { passThrough: false })] };
}

/**
 * The area the fill covers, in document pixels, read from `picture` (the
 * reference drawn at document size): the flood from (x, y), with gap fill
 * when `gap` > 0. Null when the point is off the picture.
 */
export function fillArea(picture: HTMLCanvasElement, x: number, y: number, tolerance: number, contiguous: boolean, gap: number): HTMLCanvasElement | null {
  const plain = (): HTMLCanvasElement | null => floodMask(picture, x, y, tolerance, contiguous);
  if (gap <= 0 || !contiguous) return plain();
  // Every pixel the colour could fill, connected or not: gap fill decides the
  // connection itself.
  const every = floodMask(picture, x, y, tolerance, false);
  if (!every) return null;
  const w = every.width, h = every.height;
  const a = ctx2d(every).getImageData(0, 0, w, h).data;
  const target = new Uint8Array(w * h);
  for (let i = 0; i < target.length; i++) target[i] = a[i * 4 + 3]! > 127 ? 1 : 0;
  const sel = gapFill(target, w, h, y * w + x, gap);
  if (!sel) return plain();
  const out = newCanvas(w, h), c = ctx2d(out), img = c.createImageData(w, h);
  for (let i = 0; i < sel.length; i++) if (sel[i]) { const j = i * 4; img.data[j] = img.data[j + 1] = img.data[j + 2] = img.data[j + 3] = 255; }
  c.putImageData(img, 0, 0);
  return out;
}

/**
 * cpaint's gap fill, on a mask of fillable pixels (1). Distances to the
 * nearest unfillable pixel (3-4 chamfer, the picture's edge counts as a wall);
 * the part further from every wall than the middle of a `gap`-wide opening
 * is flooded from the seed (an opening up to `gap` pixels wide does not let
 * it through); then it grows back that far plus one step through fillable
 * pixels only, into the corners and up to the lines. Null when the seed sits in a spot narrower than the gap: the
 * caller fills plainly there.
 */
export function gapFill(target: Uint8Array, w: number, h: number, seed: number, gap: number): Uint8Array | null {
  const n = w * h;
  if (seed < 0 || seed >= n || !target[seed]) return null;
  const BIG = 0xffff;
  const dist = new Uint16Array(n);
  for (let i = 0; i < n; i++) dist[i] = target[i] ? BIG : 0;
  const at = (x: number, y: number): number => (x < 0 || y < 0 || x >= w || y >= h ? 0 : dist[y * w + x]!);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!dist[i]) continue;
    dist[i] = Math.min(dist[i]!, at(x - 1, y) + 3, at(x, y - 1) + 3, at(x - 1, y - 1) + 4, at(x + 1, y - 1) + 4);
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x;
    if (!dist[i]) continue;
    dist[i] = Math.min(dist[i]!, at(x + 1, y) + 3, at(x, y + 1) + 3, at(x + 1, y + 1) + 4, at(x - 1, y + 1) + 4);
  }
  // An opening w pixels wide has its middle floor((w + 1) / 2) pixels from
  // the nearest wall, so the core keeps only what is further than that for
  // w = gap: every opening up to `gap` pixels wide stays shut.
  const r = Math.floor((gap + 1) / 2), reach = r * 3;
  if (dist[seed]! <= reach) return null;
  const sel = new Uint8Array(n);
  // The core: 4-connected from the seed through pixels far enough from walls.
  let frontier: number[] = [seed];
  sel[seed] = 1;
  const all: number[] = [seed];
  while (frontier.length) {
    const next: number[] = [];
    for (const i of frontier) {
      const x = i % w;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j < 0 || j >= n || sel[j] || dist[j]! <= reach) continue;
        sel[j] = 1;
        next.push(j);
        all.push(j);
      }
    }
    frontier = next;
  }
  // Grow back to the lines, through fillable pixels only.
  frontier = all;
  for (let step = r + 1; step > 0 && frontier.length; step--) {
    const next: number[] = [];
    for (const i of frontier) {
      const x = i % w;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j < 0 || j >= n || sel[j] || !target[j]) continue;
        sel[j] = 1;
        next.push(j);
      }
    }
    frontier = next;
  }
  return sel;
}

/** `area` (document pixels) on the active layer's own pixel grid, `w × h`. */
export function areaOnLayer(area: HTMLCanvasElement, layer: Layer, w: number, h: number): HTMLCanvasElement {
  const out = newCanvas(w, h), c = ctx2d(out);
  const m = inverseOf(placementOf(layer));
  if (!m) return out;
  c.imageSmoothingEnabled = false;
  c.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
  c.drawImage(area, 0, 0);
  return out;
}
