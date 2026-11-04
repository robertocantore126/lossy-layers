import type { DocState, Layer, StrokeOverlay } from './types';
import { styleIsActive } from '../effects/style';

/**
 * The unit plan of one frame: how the stack is cut into units, and which cache
 * key each side of the split answers to.
 *
 * A "unit" is a layer plus the clipped layers stacked on it: they compose
 * together and cannot be cached apart. `split` is the unit the edit focuses on:
 * everything below it lives in the backdrop cache, the plain run at the top
 * (`top`) is drawn from its own cache, and what is between them is composed.
 * `belowKey` and `groupKey` name those two caches.
 *
 * `unit` maps every layer id to its unit index, so a consumer can ask which
 * unit a layer belongs to without walking the tree again.
 */
export interface Plan {
  split: number;
  top: number;
  count: number;
  unit: Map<number, number>;
  bases: number[];
  belowKey: unknown[];
  groupKey: unknown[];
}

/** What `buildPlan` needs from the compositor: its child index and two counters. */
export interface PlanInputs {
  /** The layers directly inside `parent` (null: the top level), bottom first. */
  children(parent: number | null): Layer[];
  /** Every layer by id, as the caller indexed it for this document. */
  layerIndex: Map<number, Layer>;
  /** Writes whose canvas was not named; they force a full redraw. */
  untargeted(): number;
}

/** A layer that draws its own pixels, as opposed to a group or an adjustment. */
export function isPixelLayer(l: Layer): boolean {
  return l.kind !== 'group' && l.kind !== 'adjustment';
}

/**
 * Cut a document into units.
 *
 * Kept out of the compositor because it is the one part of a frame that is pure
 * arithmetic over the stack: it reads the tree, the clip chains and the focus,
 * and answers with indices. Nothing here draws, allocates a canvas or looks at
 * a pixel, so it can be read and changed without holding the whole renderer in
 * mind (see docs/plan-structural-engine-2026-11-05.md).
 */
export function buildPlan(doc: DocState, overlay: StrokeOverlay | null, inputs: PlanInputs): Plan {
  const items = inputs.children(null);
  const byId = inputs.layerIndex;
  // Unit starts: everything but a clipped layer that has a base to clip to.
  const starts: number[] = [];
  const unitOfItem: number[] = [];
  let base = false;
  for (let i = 0; i < items.length; i++) {
    const l = items[i]!;
    if (!(l.clip && base)) starts.push(i);
    if (!l.clip) base = true;
    unitOfItem.push(starts.length - 1);
  }
  const unit = new Map<number, number>();
  const topOf = (l: Layer): Layer => {
    let t = l;
    for (let guard = 0; t.parent != null && guard < 64; guard++) {
      const g = byId.get(t.parent);
      if (!g) break;
      t = g;
    }
    return t;
  };
  const itemIndex = new Map(items.map((l, i) => [l.id, i] as const));
  for (const l of doc.layers) {
    const i = itemIndex.get(topOf(l).id);
    unit.set(l.id, i === undefined ? -1 : unitOfItem[i]!);
  }
  const count = starts.length;

  // Styled group inputs are assembled over their complete reach, independent
  // of the destination clip. They can therefore live in the backdrop cache.
  // Disabling the split for any styled group redraws the whole stack on each
  // stroke, even when all those groups are below the edited layer.
  const styledGroup = doc.layers.some((l) => l.kind === 'group' && styleIsActive(l.styles));
  const focusId = overlay ? overlay.layerId : doc.activeId;
  const focus = focusId === null ? -1 : (unit.get(focusId) ?? -1);
  let split = focus < 0 ? 0 : focus;

  // The plain run at the top: one layer per unit, drawn source-over.
  let top = count;
  if (!styledGroup) {
    let members = 0;
    for (let u = count - 1; u > split; u--) {
      const first = starts[u]!;
      const next = u + 1 < count ? starts[u + 1]! : items.length;
      const l = items[first]!;
      const plain = next === first + 1 && isPixelLayer(l) && !l.clip && l.blend === 'source-over' && !styleIsActive(l.styles);
      if (!plain) break;
      top = u;
      members++;
    }
    if (members < 2) top = count;
  }
  if (split > count) split = count;

  const ids = (from: number, to: number): number[] => {
    const out: number[] = [];
    for (const l of doc.layers) {
      const u = unit.get(l.id)!;
      if (u >= from && u < to) out.push(l.id);
    }
    return out;
  };
  const common = [doc.width, doc.height, doc.matte, inputs.untargeted()];
  return {
    split,
    top,
    count,
    unit,
    bases: starts.map((i) => items[i]!.id),
    belowKey: [...common, split, ...ids(0, split)],
    groupKey: [...common, top, ...ids(top, count)],
  };
}