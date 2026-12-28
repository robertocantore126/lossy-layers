/**
 * Tile-local binary merge tree for very deep layer stacks (>128 layers/tile).
 *
 * Uses the associative `A + B * below` operator (exact for Normal, Multiply,
 * and Screen) over contiguous runs of 64 layers. Editing 1 layer out of 4,096
 * invalidates only the O(log N) ancestor nodes touching that layer (~12 merges
 * instead of re-walking all 4,096 layers).
 */

export const MERGE_LEAF_SIZE = 64;
export const MERGE_TREE_MIN_DEPTH = 128;

export interface MergeRunNode {
  /** Inclusive layer range `[start, end)` in the tile's bottom-to-top list. */
  start: number;
  end: number;
  /** Complete input key for all layers in `[start, end)`. */
  key: string;
  /** Cached A (premultiplied color) and B (transmittance) textures for this 16×16 tile, or null if dirty. */
  dirty: boolean;
}

export class TileMergeTree {
  readonly leafCount: number;
  readonly nodes: MergeRunNode[];

  constructor(private readonly layerCount: number) {
    const leaves = Math.max(1, Math.ceil(layerCount / MERGE_LEAF_SIZE));
    let pow2 = 1;
    while (pow2 < leaves) pow2 *= 2;
    this.leafCount = pow2;
    this.nodes = new Array<MergeRunNode>(pow2 * 2);
    for (let i = 0; i < pow2; i++) {
      const start = Math.min(layerCount, i * MERGE_LEAF_SIZE);
      const end = Math.min(layerCount, (i + 1) * MERGE_LEAF_SIZE);
      this.nodes[pow2 + i] = { start, end, key: '', dirty: true };
    }
    for (let i = pow2 - 1; i >= 1; i--) {
      const left = this.nodes[i * 2]!;
      const right = this.nodes[i * 2 + 1]!;
      this.nodes[i] = { start: left.start, end: right.end, key: '', dirty: true };
    }
  }

  /** Mark only the O(log N) path from the leaf holding `layerPos` up to the root as dirty. */
  markLayerDirty(layerPos: number): number[] {
    if (layerPos < 0 || layerPos >= this.layerCount) return [];
    const dirtyIndices: number[] = [];
    let idx = this.leafCount + Math.floor(layerPos / MERGE_LEAF_SIZE);
    while (idx >= 1) {
      this.nodes[idx]!.dirty = true;
      dirtyIndices.push(idx);
      idx >>= 1;
    }
    return dirtyIndices;
  }

  /** Return all currently dirty nodes in bottom-up order (leaves first, root last). */
  dirtyNodesBottomUp(): { nodeIndex: number; node: MergeRunNode; isLeaf: boolean }[] {
    const out: { nodeIndex: number; node: MergeRunNode; isLeaf: boolean }[] = [];
    for (let i = this.nodes.length - 1; i >= 1; i--) {
      const n = this.nodes[i];
      if (n && n.dirty && n.start < n.end) {
        out.push({ nodeIndex: i, node: n, isLeaf: i >= this.leafCount });
      }
    }
    return out;
  }

  markClean(nodeIndex: number, key: string): void {
    const n = this.nodes[nodeIndex];
    if (n) {
      n.key = key;
      n.dirty = false;
    }
  }
}
