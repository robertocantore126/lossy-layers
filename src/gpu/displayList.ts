import { intersect, type Rect } from '../core/rect';
import type { DocState, Layer } from '../core/types';
import { groupMasked } from '../core/layerTree';
import { styleIsActive } from '../effects/style';

/**
 * Compiled flat display list for a layer subtree (1.5).
 *
 * Plain pass-through groups are flattened away at compile time so frame
 * planning and execution iterate a flat array without recursive tree walks.
 * Cached per (layers array, sceneRevision, parentId) so unchanged frames
 * pay zero compilation cost.
 */

export type HwBlendKind = 'normal' | 'screen' | 'multiply' | 'copy';

export type DisplayStep =
  | { kind: 'plain'; layer: Layer; hwBlend: HwBlendKind }
  | { kind: 'styledLeaf'; layer: Layer }
  | { kind: 'cachedGroup'; layer: Layer }
  | { kind: 'passthroughCrossfade'; layer: Layer }
  | { kind: 'adjustment'; layer: Layer }
  | { kind: 'clipped'; base: Layer; clipped: Layer[] }
  | { kind: 'special'; layer: Layer };

export type PlannedBatch =
  | { kind: 'hwRects'; layers: Layer[]; modes: ('normal' | 'screen' | 'multiply')[] }
  | { kind: 'copyRects'; layers: Layer[] }
  | { kind: 'mixedPlain'; layers: Layer[] }
  | { kind: 'tileCompose'; layers: Layer[] }
  | { kind: 'chainedAdjustments'; layers: Layer[] }
  | { kind: 'step'; step: Exclude<DisplayStep, { kind: 'plain' }> };

export function classifyHwBlend(blend: Layer['blend'], opaqueBackdrop: boolean): HwBlendKind {
  if (blend === 'source-over') return 'normal';
  if (blend === 'screen') return 'screen';
  if (blend === 'multiply' && opaqueBackdrop) return 'multiply';
  return 'copy';
}

export interface CompileContext {
  childIndex: Map<number | null, Layer[]>;
  liveStrokeLayerId: number | null;
  liveRecipeLayerId: number | null;
  mixedRoute: boolean;
  manyCarried: boolean;
  wholeCarried: (g: Layer) => boolean;
  standsAlone: (g: Layer) => boolean;
  hasGraph: boolean;
}

function isPlainPass(l: Layer, next: Layer | undefined): boolean {
  return l.kind === 'group' && l.visible && l.opacity >= 1 && l.passThrough !== false
    && !l.clip && !next?.clip && !groupMasked(l) && !styleIsActive(l.styles);
}

/**
 * Compile the children of `parent` into a flat list of DisplaySteps.
 * Plain pass-through groups are recursively flattened in place.
 */
export function compileDisplayList(parent: number | null, ctx: CompileContext, out: DisplayStep[] = [], depth = 0): DisplayStep[] {
  if (depth > 64) return out;
  const items = ctx.childIndex.get(parent) ?? [];
  for (let i = 0; i < items.length; i++) {
    const base = items[i]!;
    const clipped: Layer[] = [];
    if (!base.clip) {
      while (i + 1 < items.length && items[i + 1]!.clip) clipped.push(items[++i]!);
    }
    if (!base.visible || base.opacity <= 0) continue;
    if (clipped.length > 0) {
      out.push({ kind: 'clipped', base, clipped });
      continue;
    }
    if (base.kind === 'adjustment') {
      out.push({ kind: 'adjustment', layer: base });
      continue;
    }
    if (base.kind === 'group') {
      if (isPlainPass(base, items[i + 1])) {
        compileDisplayList(base.id, ctx, out, depth + 1);
        continue;
      }
      if (base.passThrough !== false && !styleIsActive(base.styles) && (base.opacity < 1 && !groupMasked(base) || ctx.mixedRoute && groupMasked(base))) {
        out.push({ kind: 'passthroughCrossfade', layer: base });
        continue;
      }
      if (ctx.hasGraph && (base.passThrough === false || ctx.manyCarried && ctx.wholeCarried(base) && ctx.standsAlone(base) || base.opacity < 1 || groupMasked(base) || styleIsActive(base.styles))) {
        out.push({ kind: 'cachedGroup', layer: base });
        continue;
      }
      out.push({ kind: 'special', layer: base });
      continue;
    }
    if (styleIsActive(base.styles)) {
      out.push({ kind: 'styledLeaf', layer: base });
      continue;
    }
    if (base.id === ctx.liveStrokeLayerId || base.id === ctx.liveRecipeLayerId) {
      out.push({ kind: 'special', layer: base });
      continue;
    }
    out.push({ kind: 'plain', layer: base, hwBlend: classifyHwBlend(base.blend, false) });
  }
  return out;
}

/**
 * Plan a frame from a compiled DisplayStep list: cull against `cull` (or `touchingIds`)
 * and coalesce consecutive plain layers into instanced HW-blend batches and
 * non-overlapping copy-blend batches.
 */
export function planDisplayBatches(
  steps: readonly DisplayStep[],
  opaqueBackdrop: boolean,
  reaches: (l: Layer) => boolean,
  noMixedPlain = false,
  canChainAdjustment?: (l: Layer) => boolean,
  isOpaqueCover?: (l: Layer) => boolean,
  useTileCompose = false,
): PlannedBatch[] {
  // 1.6: Top-down opaque-tile occlusion: if a full-opacity, unmasked, Normal plain layer
  // completely covers the current tile/dirty rect with opaque pixels, skip everything below it.
  let startIdx = 0;
  if (isOpaqueCover) {
    for (let i = steps.length - 1; i > 0; i--) {
      const s = steps[i]!;
      if (
        s.kind === 'plain' &&
        s.layer.opacity >= 1 &&
        s.layer.blend === 'source-over' &&
        !s.layer.maskEnabled &&
        reaches(s.layer) &&
        isOpaqueCover(s.layer)
      ) {
        startIdx = i;
        break;
      }
    }
  }

  const batches: PlannedBatch[] = [];
  let plainRun: Layer[] = [];
  let plainModes: HwBlendKind[] = [];
  let hasHw = false;
  let hasCopy = false;
  let adjRun: Layer[] = [];

  const flushAdj = () => {
    if (!adjRun.length) return;
    if (adjRun.length >= 2) {
      batches.push({ kind: 'chainedAdjustments', layers: adjRun });
    } else {
      batches.push({ kind: 'step', step: { kind: 'adjustment', layer: adjRun[0]! } });
    }
    adjRun = [];
  };

  const flushPlain = () => {
    if (!plainRun.length) return;
    if (!hasCopy) {
      batches.push({ kind: 'hwRects', layers: plainRun, modes: plainModes as ('normal' | 'screen' | 'multiply')[] });
    } else if (useTileCompose && !noMixedPlain && plainRun.length >= 4) {
      // GPU-driven 16x16 block-binned single-pass tile compositor handles arbitrary-length
      // mixed-blend / copy-blend runs in 1 compute bin pass + 1 single render pass.
      batches.push({ kind: 'tileCompose', layers: plainRun });
    } else if (!hasHw) {
      batches.push({ kind: 'copyRects', layers: plainRun });
    } else if (!noMixedPlain && plainRun.length <= 64) {
      // Mixed HW + difficult-blend siblings (<=64): one drawPlainBatch pass avoids
      // repeatedly switching between HW blend and backdrop rect-copy passes.
      batches.push({ kind: 'mixedPlain', layers: plainRun });
    } else {
      // Large mixed run (>64): split into contiguous hwRects and copyRects sub-runs.
      let i = 0;
      while (i < plainRun.length) {
        const isCopy = plainModes[i] === 'copy';
        let j = i + 1;
        while (j < plainRun.length && (plainModes[j] === 'copy') === isCopy) j++;
        if (isCopy) {
          batches.push({ kind: 'copyRects', layers: plainRun.slice(i, j) });
        } else {
          batches.push({ kind: 'hwRects', layers: plainRun.slice(i, j), modes: plainModes.slice(i, j) as ('normal' | 'screen' | 'multiply')[] });
        }
        i = j;
      }
    }
    plainRun = [];
    plainModes = [];
    hasHw = false;
    hasCopy = false;
  };

  for (let i = startIdx; i < steps.length; i++) {
    const step = steps[i]!;
    const layer = step.kind === 'clipped' ? step.base : step.layer;
    if (!reaches(layer)) continue;

    if (step.kind === 'plain') {
      flushAdj();
      const mode = classifyHwBlend(step.layer.blend, opaqueBackdrop);
      plainRun.push(step.layer);
      plainModes.push(mode);
      if (mode === 'copy') hasCopy = true; else hasHw = true;
    } else if (step.kind === 'adjustment' && canChainAdjustment?.(step.layer)) {
      flushPlain();
      adjRun.push(step.layer);
    } else {
      flushPlain();
      flushAdj();
      batches.push({ kind: 'step', step });
    }
  }
  flushPlain();
  flushAdj();
  return batches;
}

/** Cache of compiled root/group display lists, keyed by scene revision. */
export class DisplayListCache {
  private doc: DocState | null = null;
  private revision = -1;
  private liveStrokeId: number | null = null;
  private liveRecipeId: number | null = null;
  private manyCarried = false;
  private lists = new Map<number | null, DisplayStep[]>();

  get(doc: DocState, revision: number, parent: number | null, ctx: CompileContext): DisplayStep[] {
    if (
      this.doc !== doc ||
      this.revision !== revision ||
      this.liveStrokeId !== ctx.liveStrokeLayerId ||
      this.liveRecipeId !== ctx.liveRecipeLayerId ||
      this.manyCarried !== ctx.manyCarried
    ) {
      this.doc = doc;
      this.revision = revision;
      this.liveStrokeId = ctx.liveStrokeLayerId;
      this.liveRecipeId = ctx.liveRecipeLayerId;
      this.manyCarried = ctx.manyCarried;
      this.lists.clear();
    }
    let list = this.lists.get(parent);
    if (!list) {
      list = compileDisplayList(parent, ctx);
      this.lists.set(parent, list);
    }
    return list;
  }

  clear(): void {
    this.doc = null;
    this.revision = -1;
    this.lists.clear();
  }
}

/** Check whether two screen-space rects overlap. */
export function rectsOverlap(a: Rect, b: Rect): boolean {
  return intersect(a, b) !== null;
}
