import type { DocState, Layer } from './types';
import { flag } from './flags';
import { styleIsActive } from '../effects/style';
import { childrenOfAll, layerById, positionOf } from './layerIndex';

/*
 * The layer stack as a tree.
 *
 * The document keeps one bottom-first array; groups and their contents are
 * described by `Layer.parent`. A group's children are the layers that name it,
 * in their array order (bottom first), and a group sits among its own siblings
 * where its own index puts it. Nothing requires a group's contents to be next
 * to it in the array, which is what lets every existing operation on the array
 * (history snapshots, reorder, duplicate) keep working unchanged.
 */

export const parentOf = (l: Layer): number | null => l.parent ?? null;

/** The layers directly inside `parent` (null: the top level), bottom first. */
export function childrenOf(doc: DocState, parent: number | null): Layer[] {
  return doc.layers.filter((l) => parentOf(l) === parent);
}

/** Every parent's children at once (null: the top level), bottom first. */
export function childrenIndex(layers: readonly Layer[]): Map<number | null, Layer[]> {
  const index = new Map<number | null, Layer[]>();
  for (const l of layers) {
    const parent = parentOf(l), list = index.get(parent);
    if (list) list.push(l); else index.set(parent, [l]);
  }
  return index;
}

/** The groups holding `l`, innermost first. */
export function ancestorsOf(doc: DocState, l: Layer): Layer[] {
  const indexed = flag('layerDrag');
  // Index once instead of scanning the array for every link of the chain.
  let index: Map<number, Layer> | null = null;
  const out: Layer[] = [];
  let p = parentOf(l);
  // A bounded walk, so a corrupt cycle cannot hang the editor.
  for (let guard = 0; p !== null && guard < 64; guard++) {
    if (!indexed) index ??= new Map(doc.layers.map((x) => [x.id, x] as const));
    const g = index ? index.get(p) : layerById(doc.layers, p);
    if (!g) break;
    out.push(g);
    p = parentOf(g);
  }
  return out;
}

/** Every layer inside group `id`, at any depth. */
export function descendantsOf(doc: DocState, id: number): Layer[] {
  // One pass to group the array by parent, rather than filtering it per group.
  const children = flag('layerDrag') ? childrenOfAll(doc) : childrenIndex(doc.layers);
  const out: Layer[] = [];
  const walk = (pid: number, depth: number): void => {
    if (depth > 64) return;
    const kids = children.get(pid);
    if (!kids) return;
    for (const c of kids) {
      out.push(c);
      if (c.kind === 'group') walk(c.id, depth + 1);
    }
  };
  walk(id, 0);
  return out;
}

export function depthOf(doc: DocState, l: Layer): number {
  return ancestorsOf(doc, l).length;
}

/** Shown on the canvas: itself and every group holding it visible. */
export function isShown(doc: DocState, l: Layer): boolean {
  return l.visible && ancestorsOf(doc, l).every((g) => g.visible);
}

export type LockKind = 'transparency' | 'pixels' | 'position' | 'all';

/**
 * Whether `l` is locked for `kind`, counting the groups holding it: a group
 * locked all the way locks its contents (Photoshop). Lock All implies every
 * other lock.
 */
export function isLocked(doc: DocState, l: Layer, kind: LockKind): boolean {
  const own = (x: Layer): boolean => Boolean(
    x.lockAll ||
    (kind === 'transparency' && x.lockTransparency) ||
    (kind === 'pixels' && x.lockPixels) ||
    (kind === 'position' && x.lockPosition),
  );
  return own(l) || ancestorsOf(doc, l).some((g) => g.lockAll || (kind === 'position' && g.lockPosition));
}

/**
 * The unclipped layer a clipped layer is clipped to: the nearest layer below
 * it among its siblings that is not itself clipped. Null when there is none,
 * in which case the clip has nothing to hold on to and the layer draws normally.
 */
export function clipBaseOf(doc: DocState, l: Layer): Layer | null {
  if (!l.clip) return null;
  if (flag('layerDrag')) {
    const at = positionOf(doc.layers, l.id), parent = parentOf(l);
    if (doc.layers[at] === l) {
      for (let j = at - 1; j >= 0; j--) { const s = doc.layers[j]!; if (!s.clip && parentOf(s) === parent) return s; }
      return null;
    }
  }
  const sibs = childrenOf(doc, parentOf(l));
  const i = sibs.indexOf(l);
  for (let j = i - 1; j >= 0; j--) if (!sibs[j]!.clip) return sibs[j]!;
  return null;
}

/**
 * What shading made from `l` refers to. A plain layer or group is itself; a
 * clipped layer or a shading layer is the nearest real layer under it among its
 * siblings, so a shading layer follows wherever it is moved, clipped or not.
 */
export function shadingBaseOf(doc: DocState, l: Layer): Layer | null {
  if (!l.clip && !l.shading) return l;
  const sibs = childrenOf(doc, parentOf(l));
  for (let j = sibs.indexOf(l) - 1; j >= 0; j--) if (!sibs[j]!.clip && !sibs[j]!.shading) return sibs[j]!;
  return null;
}

/** The rows of the Layers panel, top first, with their depth; collapsed groups hide their contents. */
export function panelRows(doc: DocState): { layer: Layer; depth: number }[] {
  const out: { layer: Layer; depth: number }[] = [];
  const children = new Map<number | null, Layer[]>();
  for (const l of doc.layers) {
    const parent = parentOf(l);
    let siblings = children.get(parent);
    if (!siblings) children.set(parent, siblings = []);
    siblings.push(l);
  }
  const walk = (pid: number | null, depth: number): void => {
    if (depth > 64) return;
    const kids = children.get(pid) ?? [];
    for (let i = kids.length - 1; i >= 0; i--) {
      const l = kids[i]!;
      out.push({ layer: l, depth });
      if (l.kind === 'group' && !l.collapsed) walk(l.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/**
 * Whether `l` is painted straight onto what lies under it: no effects, not part
 * of a clipping group, and only plain pass-through groups around it. Anything
 * else is composed in a buffer first, where a preview drawn over the layer's
 * own pixels does not show.
 */
export function drawsDirectly(doc: DocState, l: Layer): boolean {
  if (l.kind === 'group' || l.kind === 'adjustment' || l.clip || styleIsActive(l.styles)) return false;
  const at = positionOf(doc.layers, l.id), parent = parentOf(l);
  for (let i = at + 1; i > 0 && i < doc.layers.length; i++) {
    const s = doc.layers[i]!;
    if (parentOf(s) === parent) { if (s.clip) return false; break; }
  }
  return ancestorsOf(doc, l).every((g) => g.passThrough !== false && g.opacity >= 1 && !g.clip && !groupMasked(g) && !styleIsActive(g.styles));
}

/** A group whose mask is on (it then draws isolated, through a buffer). */
export function groupMasked(l: Layer): boolean {
  return l.kind === 'group' && l.maskEnabled === true && Boolean(l.maskSurface ?? l.mask);
}
