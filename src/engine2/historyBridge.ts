import type { Engine2SharedMem } from './sharedMem';

export interface HistoryLayerTiles {
  layerId: number;
  /** Interleaved `[tileKey, sharedTileId]` pairs (immutable handles retained by this snapshot). */
  bodyTiles: Uint32Array;
  maskTiles?: Uint32Array;
}

export interface HistorySnapshot {
  id: number;
  label: string;
  layers: HistoryLayerTiles[];
}

/**
 * Zero-copy Undo/Redo tile handle manager for Engine 2 (Design #4 & Stage 4.4).
 *
 * Because every tile in Engine 2's shared wasm64 memory is immutable and
 * reference-counted (`e2_tile_retain` / `e2_tile_release`), pushing a history
 * state only retains the tile IDs in `bodyTiles`/`maskTiles` (zero pixel copies).
 * Undo and Redo simply swap tile IDs back into the scene without recomputing a
 * single pixel; trimming old history states releases their retained handles.
 */
export class Engine2HistoryBridge {
  private stack: HistorySnapshot[] = [];
  private cursor = -1;
  private nextId = 1;

  constructor(
    private readonly mem: Engine2SharedMem,
    private readonly maxStates = 100,
  ) {}

  get canUndo(): boolean {
    return this.cursor > 0;
  }

  get canRedo(): boolean {
    return this.cursor >= 0 && this.cursor < this.stack.length - 1;
  }

  get length(): number {
    return this.stack.length;
  }

  /** Capture a snapshot by retaining all immutable shared tile handles (zero pixel copies). */
  push(label: string, layers: readonly HistoryLayerTiles[]): HistorySnapshot {
    // Drop any redo states past the current cursor and release their handles.
    while (this.stack.length > this.cursor + 1) {
      const dropped = this.stack.pop()!;
      this.releaseSnapshot(dropped);
    }

    const cloned: HistoryLayerTiles[] = layers.map((l) => {
      const bodyTiles = new Uint32Array(l.bodyTiles);
      const maskTiles = l.maskTiles ? new Uint32Array(l.maskTiles) : undefined;
      this.retainPairs(bodyTiles);
      if (maskTiles) this.retainPairs(maskTiles);
      return { layerId: l.layerId, bodyTiles, maskTiles };
    });

    const snap: HistorySnapshot = { id: this.nextId++, label, layers: cloned };
    this.stack.push(snap);
    this.cursor = this.stack.length - 1;

    while (this.stack.length > this.maxStates) {
      const oldest = this.stack.shift()!;
      this.cursor--;
      this.releaseSnapshot(oldest);
    }
    return snap;
  }

  /** Step backward: returns the retained tile handles for the previous state (zero pixel work). */
  undo(): HistorySnapshot | null {
    if (!this.canUndo) return null;
    this.cursor--;
    return this.stack[this.cursor]!;
  }

  /** Step forward: returns the retained tile handles for the next state (zero pixel work). */
  redo(): HistorySnapshot | null {
    if (!this.canRedo) return null;
    this.cursor++;
    return this.stack[this.cursor]!;
  }

  clear(): void {
    for (const snap of this.stack) this.releaseSnapshot(snap);
    this.stack = [];
    this.cursor = -1;
  }

  private retainPairs(pairs: Uint32Array): void {
    for (let i = 1; i < pairs.length; i += 2) {
      const id = pairs[i]!;
      if (id > 0) this.mem.retain(id);
    }
  }

  private releasePairs(pairs: Uint32Array): void {
    for (let i = 1; i < pairs.length; i += 2) {
      const id = pairs[i]!;
      if (id > 0) this.mem.release(id);
    }
  }

  private releaseSnapshot(snap: HistorySnapshot): void {
    for (const l of snap.layers) {
      this.releasePairs(l.bodyTiles);
      if (l.maskTiles) this.releasePairs(l.maskTiles);
    }
  }
}
