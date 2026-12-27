import type { DocState, Layer } from './types';

/**
 * Lookups in the layer list that cost the same in a stack of ten and of four
 * thousand (`layerDrag`).
 *
 * Tools, commands and history write layers in place, swap layer objects and
 * reorder the array without telling anybody, so nothing kept here is believed:
 * a position is checked against the live array before it is used, and what a
 * layer inherits is read from its live parents on every call. Checking the
 * whole list per call instead made every loop over the layers quadratic.
 */
const positions = new WeakMap<readonly Layer[], Map<number, number>>();

/** Where layer `id` is in `layers` now, or -1. */
export function positionOf(layers: readonly Layer[], id: number): number {
  const known = positions.get(layers)?.get(id);
  if (known !== undefined && layers[known]?.id === id) return known;
  const map = new Map<number, number>();
  for (let i = layers.length - 1; i >= 0; i--) map.set(layers[i]!.id, i);
  positions.set(layers, map);
  return map.get(id) ?? -1;
}

export function layerById(layers: readonly Layer[], id: number): Layer | null {
  return layers[positionOf(layers, id)] ?? null;
}

interface Children { layers: Layer[]; parents: (number | null)[]; of: Map<number | null, Layer[]> }
const childLists = new WeakMap<readonly Layer[], Children>();

/** Every parent's children, bottom first. Shared: callers must not change the lists. */
export function childrenOfAll(doc: Pick<DocState, 'layers'>): ReadonlyMap<number | null, readonly Layer[]> {
  const layers = doc.layers, kept = childLists.get(layers);
  if (kept && kept.layers.length === layers.length) {
    let i = 0;
    while (i < layers.length && kept.layers[i] === layers[i] && kept.parents[i] === (layers[i]!.parent ?? null)) i++;
    if (i === layers.length) return kept.of;
  }
  const of = new Map<number | null, Layer[]>(), parents: (number | null)[] = [];
  for (const l of layers) {
    const p = l.parent ?? null, list = of.get(p);
    parents.push(p);
    if (list) list.push(l); else of.set(p, [l]);
  }
  childLists.set(layers, { layers: [...layers], parents, of });
  return of;
}
