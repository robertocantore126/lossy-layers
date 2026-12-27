import type { DocState, Layer } from './types';

export interface InheritedLayerState {
  shown: boolean;
  opaque: boolean;
  lockAll: boolean;
  lockPosition: boolean;
  lockPixels: boolean;
  lockTransparency: boolean;
}

/**
 * Single-pass O(n) layer tree index (Part 8.5 `layerDrag`).
 *
 * Cached per `doc.layers` array + structural signature (parent, order,
 * visibility, opacity > 0, clipping, lock). Placement and pixel changes do NOT
 * invalidate this index.
 */
export class LayerIndex {
  readonly byId = new Map<number, Layer>();
  readonly position = new Map<number, number>();
  readonly children = new Map<number | null, Layer[]>();
  readonly clipBase = new Map<number, Layer | null>();
  readonly clipChain = new Map<number, Layer[]>();
  readonly inherited = new Map<number, InheritedLayerState>();
  readonly drawOrder = new Map<number, number>();
  private ancestorCache = new Map<number, Layer[]>();
  private descendantCache = new Map<number, Layer[]>();

  constructor(layers: readonly Layer[]) {
    const lastBase = new Map<number | null, Layer>();
    for (let i = 0; i < layers.length; i++) {
      const l = layers[i]!;
      this.byId.set(l.id, l);
      this.position.set(l.id, i);
      const p = l.parent ?? null;
      let sibs = this.children.get(p);
      if (!sibs) this.children.set(p, sibs = []);
      sibs.push(l);

      if (!l.clip) {
        lastBase.set(p, l);
        this.clipBase.set(l.id, null);
      } else {
        const base = lastBase.get(p) ?? null;
        this.clipBase.set(l.id, base);
        if (base) {
          let chain = this.clipChain.get(base.id);
          if (!chain) this.clipChain.set(base.id, chain = []);
          chain.push(l);
        }
      }
    }

    // Compute inherited visibility, opacity > 0, and lock flags in one pass with memoization.
    const resolveState = (l: Layer, depth = 0): InheritedLayerState => {
      const hit = this.inherited.get(l.id);
      if (hit) return hit;
      const own: InheritedLayerState = {
        shown: l.visible,
        opaque: l.opacity > 0,
        lockAll: Boolean(l.lockAll),
        lockPosition: Boolean(l.lockAll || l.lockPosition),
        lockPixels: Boolean(l.lockAll || l.lockPixels),
        lockTransparency: Boolean(l.lockAll || l.lockTransparency),
      };
      if (l.parent != null && depth < 64) {
        const g = this.byId.get(l.parent);
        if (g) {
          const ps = resolveState(g, depth + 1);
          own.shown = own.shown && ps.shown;
          own.opaque = own.opaque && ps.opaque;
          own.lockAll = own.lockAll || ps.lockAll;
          own.lockPosition = own.lockPosition || ps.lockPosition;
          own.lockPixels = own.lockPixels || ps.lockAll;
          own.lockTransparency = own.lockTransparency || ps.lockAll;
        }
      }
      this.inherited.set(l.id, own);
      return own;
    };
    for (const l of layers) resolveState(l);

    // Draw order (bottom-first, DFS matching canvas composition).
    let order = 0;
    const walkOrder = (pid: number | null, depth: number): void => {
      if (depth > 64) return;
      const kids = this.children.get(pid);
      if (!kids) return;
      for (const l of kids) {
        this.drawOrder.set(l.id, order++);
        if (l.kind === 'group') walkOrder(l.id, depth + 1);
      }
    };
    walkOrder(null, 0);
  }

  ancestorsOf(l: Layer): Layer[] {
    const hit = this.ancestorCache.get(l.id);
    if (hit) return hit;
    const out: Layer[] = [];
    let p = l.parent ?? null;
    for (let guard = 0; p !== null && guard < 64; guard++) {
      const g = this.byId.get(p);
      if (!g) break;
      out.push(g);
      p = g.parent ?? null;
    }
    this.ancestorCache.set(l.id, out);
    return out;
  }

  descendantsOf(id: number): Layer[] {
    const hit = this.descendantCache.get(id);
    if (hit) return hit;
    const out: Layer[] = [];
    const walk = (pid: number, depth: number): void => {
      if (depth > 64) return;
      const kids = this.children.get(pid);
      if (!kids) return;
      for (const c of kids) {
        out.push(c);
        if (c.kind === 'group') walk(c.id, depth + 1);
      }
    };
    walk(id, 0);
    this.descendantCache.set(id, out);
    return out;
  }
}

let structStamp = 0;
export function bumpLayerStructure(): void { structStamp++; }

interface CachedIndex {
  len: number;
  stamp: number;
  sig: number;
  index: LayerIndex;
}

const cache = new WeakMap<readonly Layer[], CachedIndex>();

function quickStructuralSig(layers: readonly Layer[]): number {
  let h = layers.length | 0;
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i]!;
    const flags = (l.visible ? 1 : 0)
      | (l.opacity > 0 ? 2 : 0)
      | (l.clip ? 4 : 0)
      | (l.lockAll ? 8 : 0)
      | (l.lockPosition ? 16 : 0)
      | (l.lockPixels ? 32 : 0)
      | (l.lockTransparency ? 64 : 0);
    h = Math.imul(h ^ l.id, 2654435761);
    h = Math.imul(h ^ ((l.parent ?? -1) * 131 + flags), 2246822519);
  }
  return h >>> 0;
}

/** Get or build the single-pass `LayerIndex` for `doc`. */
export function layerIndexOf(doc: Pick<DocState, 'layers'>): LayerIndex {
  const layers = doc.layers;
  const sig = quickStructuralSig(layers);
  const hit = cache.get(layers);
  if (hit && hit.len === layers.length && hit.stamp === structStamp && hit.sig === sig) {
    return hit.index;
  }
  const index = new LayerIndex(layers);
  cache.set(layers, { len: layers.length, stamp: structStamp, sig, index });
  return index;
}
