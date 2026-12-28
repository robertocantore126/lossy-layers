import type { Engine2LayerSnapshot } from './engine2.worker';
import {
  MAX_INLINE_GROUP_DEPTH,
  OP_ADJUSTMENT,
  OP_GROUP_BEGIN_ISOLATED,
  OP_GROUP_BEGIN_PASSTHROUGH,
  OP_GROUP_END,
} from './groupAdjustShader';
import {
  ENTRY_CLIP_BASE,
  ENTRY_CLIP_CHILD,
  ENTRY_CLIP_END,
  ENTRY_NOOP,
  SCREEN_TILE,
} from './tileShader';

export interface DocBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export function snapshotBounds(l: Engine2LayerSnapshot): DocBox {
  const c = Math.cos(l.rotation);
  const s = Math.sin(l.rotation);
  const a = l.scaleX * c;
  const b = l.scaleX * s;
  const cc = -l.scaleY * s;
  const d = l.scaleY * c;
  const w = l.width;
  const h = l.height;
  const x0 = l.x;
  const y0 = l.y;
  const x1 = a * w + l.x;
  const y1 = b * w + l.y;
  const x2 = cc * h + l.x;
  const y2 = d * h + l.y;
  const x3 = a * w + cc * h + l.x;
  const y3 = b * w + d * h + l.y;
  return {
    x0: Math.min(x0, x1, x2, x3),
    y0: Math.min(y0, y1, y2, y3),
    x1: Math.max(x0, x1, x2, x3),
    y1: Math.max(y0, y1, y2, y3),
  };
}

function boxesOverlap(a: DocBox, b: DocBox): boolean {
  return a.x1 >= b.x0 && a.x0 <= b.x1 && a.y1 >= b.y0 && a.y0 <= b.y1;
}

function unionBoxes(a: DocBox | null, b: DocBox): DocBox {
  if (!a) return { ...b };
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

export interface CompiledTreeScene {
  /** Flat list of visible snapshots indexed `0..vis.length - 1` (includes group headers for masks/opacity). */
  vis: Engine2LayerSnapshot[];
  /** Per-`vis` index document-space bounds. */
  bounds: DocBox[];
  /** Per-tile bottom-to-top opcode lists (already chunk-aligned for clips & groups). */
  tileLists: number[][];
  /** Per-tile flag indicating whether any contributing layer had missing tiles. */
  tileHasMissing: Uint8Array;
  tilesX: number;
  tilesY: number;
  /** True when at least one nested group is emitted (chunk size should not cut mid-group). */
  hasGroups: boolean;
}

interface TreeNode {
  visIdx: number;
  layer: Engine2LayerSnapshot;
  bounds: DocBox;
  children: TreeNode[];
  clipped: TreeNode[];
  isGroup: boolean;
  isAdj: boolean;
  isOpaqueRoot: boolean;
}

/**
 * Compile `sceneLayers` (with `parentId` hierarchy) into per-screen-tile
 * bottom-to-top opcode lists supporting nested groups (isolated & pass-through),
 * group masks, clipping chains, inline adjustments, and root opaque occlusion.
 */
export function buildHierarchicalTileLists(
  sceneLayers: readonly Engine2LayerSnapshot[],
  view: { x: number; y: number; w: number; h: number; scale: number },
  targetW: number,
  targetH: number,
  chunkLayers: number,
  layerMissingById?: ReadonlySet<number>,
): CompiledTreeScene {
  const viewBox: DocBox = { x0: view.x, y0: view.y, x1: view.x + view.w, y1: view.y + view.h };
  const byParent = new Map<number | null, Engine2LayerSnapshot[]>();
  for (const l of sceneLayers) {
    const pid = l.parentId ?? null;
    const arr = byParent.get(pid);
    if (arr) arr.push(l);
    else byParent.set(pid, [l]);
  }

  const vis: Engine2LayerSnapshot[] = [];
  const bounds: DocBox[] = [];
  let hasGroups = false;

  const buildBranch = (parentId: number | null, depth: number): TreeNode[] => {
    if (depth > MAX_INLINE_GROUP_DEPTH) return [];
    const list = byParent.get(parentId);
    if (!list) return [];
    const out: TreeNode[] = [];

    for (let i = 0; i < list.length; i++) {
      const l = list[i]!;
      if (!l.visible || l.opacity <= 0) {
        if (!l.clip) while (i + 1 < list.length && list[i + 1]!.clip) i++;
        continue;
      }

      const isGroup = l.kind === 'group';
      const isAdj = l.kind === 'adjustment' && !!l.adjustment;
      let nodeBox: DocBox;
      let children: TreeNode[] = [];

      if (isGroup) {
        children = buildBranch(l.id, depth + 1);
        if (children.length === 0) continue;
        let u: DocBox | null = null;
        for (const ch of children) u = unionBoxes(u, ch.bounds);
        nodeBox = u ?? viewBox;
        if (!boxesOverlap(nodeBox, viewBox)) continue;
        hasGroups = true;
      } else if (isAdj) {
        nodeBox = viewBox;
      } else {
        nodeBox = snapshotBounds(l);
        if (!boxesOverlap(nodeBox, viewBox)) {
          if (!l.clip) while (i + 1 < list.length && list[i + 1]!.clip) i++;
          continue;
        }
      }

      const visIdx = vis.length;
      vis.push(l);
      bounds.push(nodeBox);

      const isOpaqueRoot =
        depth === 0 &&
        !isGroup &&
        !isAdj &&
        !l.clip &&
        l.opaque &&
        l.opacity >= 1 &&
        l.blendIndex === 0 &&
        !l.maskEnabled;

      const node: TreeNode = {
        visIdx,
        layer: l,
        bounds: nodeBox,
        children,
        clipped: [],
        isGroup,
        isAdj,
        isOpaqueRoot,
      };

      if (l.clip && out.length > 0 && !isGroup && !isAdj) {
        out[out.length - 1]!.clipped.push(node);
      } else {
        out.push(node);
      }
    }
    return out;
  };

  const roots = buildBranch(null, 0);

  const tilesX = Math.ceil(targetW / SCREEN_TILE);
  const tilesY = Math.ceil(targetH / SCREEN_TILE);
  const totalTiles = tilesX * tilesY;
  const tileLists: number[][] = Array.from({ length: totalTiles }, () => []);
  const tileHasMissing = new Uint8Array(totalTiles);
  const rootBuckets: number[][] = Array.from({ length: totalTiles }, () => []);
  const occluded = new Uint8Array(totalTiles);
  const invScale = 1 / view.scale;
  const tileDoc = SCREEN_TILE * invScale;

  // Top-down root binning with opaque occlusion.
  for (let ri = roots.length - 1; ri >= 0; ri--) {
    const r = roots[ri]!;
    const b = r.bounds;
    const tx0 = Math.max(0, Math.floor(((b.x0 - view.x) * view.scale - 2) / SCREEN_TILE));
    const ty0 = Math.max(0, Math.floor(((b.y0 - view.y) * view.scale - 2) / SCREEN_TILE));
    const tx1 = Math.min(tilesX - 1, Math.floor(((b.x1 - view.x) * view.scale + 1) / SCREEN_TILE));
    const ty1 = Math.min(tilesY - 1, Math.floor(((b.y1 - view.y) * view.scale + 1) / SCREEN_TILE));
    if (tx0 > tx1 || ty0 > ty1) continue;

    for (let ty = ty0; ty <= ty1; ty++) {
      const row = ty * tilesX;
      const dy0 = view.y + ty * tileDoc;
      const dy1 = dy0 + tileDoc;
      for (let tx = tx0; tx <= tx1; tx++) {
        const ti = row + tx;
        if (occluded[ti]) continue;
        rootBuckets[ti]!.push(ri);
        if (r.isOpaqueRoot && r.layer.rotation === 0) {
          const dx0 = view.x + tx * tileDoc;
          const dx1 = dx0 + tileDoc;
          if (
            dx0 >= b.x0 + r.layer.scaleX &&
            dx1 <= b.x1 - r.layer.scaleX &&
            dy0 >= b.y0 + r.layer.scaleY &&
            dy1 <= b.y1 - r.layer.scaleY
          ) {
            occluded[ti] = 1;
          }
        }
      }
    }
  }

  const emitNode = (node: TreeNode, tileBox: DocBox, list: number[], ti: number): void => {
    if (!boxesOverlap(node.bounds, tileBox)) return;
    if (layerMissingById?.has(node.layer.id)) tileHasMissing[ti] = 1;

    if (node.isGroup) {
      const isPt = node.layer.passThrough !== false && node.layer.blendIndex === 0;
      const beginOp = isPt ? OP_GROUP_BEGIN_PASSTHROUGH : OP_GROUP_BEGIN_ISOLATED;
      const beforeLen = list.length;
      list.push((node.visIdx | (beginOp << 27)) >>> 0);
      for (let ci = 0; ci < node.children.length; ci++) {
        emitNode(node.children[ci]!, tileBox, list, ti);
      }
      if (list.length === beforeLen + 1) {
        // No child overlapped this tile: remove empty group begin.
        list.pop();
      } else {
        list.push((node.visIdx | (OP_GROUP_END << 27)) >>> 0);
      }
      return;
    }

    if (node.isAdj) {
      list.push((node.visIdx | (OP_ADJUSTMENT << 27)) >>> 0);
      return;
    }

    if (node.clipped.length === 0) {
      list.push(node.visIdx);
      return;
    }

    const activeClipped: TreeNode[] = [];
    for (let ci = 0; ci < node.clipped.length; ci++) {
      const ch = node.clipped[ci]!;
      if (boxesOverlap(ch.bounds, tileBox)) activeClipped.push(ch);
    }
    if (activeClipped.length === 0) {
      list.push(node.visIdx);
      return;
    }

    const chainLen = 1 + activeClipped.length;
    if (chainLen <= chunkLayers) {
      const localPos = list.length % chunkLayers;
      if (localPos + chainLen > chunkLayers) {
        for (let p = 0; p < chunkLayers - localPos; p++) list.push(ENTRY_NOOP);
      }
    }
    list.push((node.visIdx | (ENTRY_CLIP_BASE << 24)) >>> 0);
    for (let ci = 0; ci < activeClipped.length; ci++) {
      const ch = activeClipped[ci]!;
      if (layerMissingById?.has(ch.layer.id)) tileHasMissing[ti] = 1;
      const fl = ENTRY_CLIP_CHILD | (ci === activeClipped.length - 1 ? ENTRY_CLIP_END : 0);
      list.push((ch.visIdx | (fl << 24)) >>> 0);
    }
  };

  for (let ty = 0; ty < tilesY; ty++) {
    const tyBox0 = view.y + ty * tileDoc - 2 * invScale;
    const tyBox1 = view.y + (ty + 1) * tileDoc + 2 * invScale;
    for (let tx = 0; tx < tilesX; tx++) {
      const ti = ty * tilesX + tx;
      const bucket = rootBuckets[ti]!;
      const tileBox: DocBox = {
        x0: view.x + tx * tileDoc - 2 * invScale,
        y0: tyBox0,
        x1: view.x + (tx + 1) * tileDoc + 2 * invScale,
        y1: tyBox1,
      };
      const list = tileLists[ti]!;
      for (let bi = bucket.length - 1; bi >= 0; bi--) {
        emitNode(roots[bucket[bi]!]!, tileBox, list, ti);
      }
    }
  }

  return { vis, bounds, tileLists, tileHasMissing, tilesX, tilesY, hasGroups };
}
