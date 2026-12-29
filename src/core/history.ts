import { registerMemoryCounter } from './memory';
import { inIdle } from './idle';
import type { Tile, TiledSurface } from './tiles/surface';
import { wasmTier, wasmTierEnabled } from './tiles/wasmTier';
import { sameRecord, snapshotLayer } from './tiles/layer';
import { flag, flagNumber } from './flags';
import { historyBudget } from './budget';
import { canvasBytes, notebookCanvases, registerMemorySource } from './memory';
import type { DocAnnotation, DocArrow, DocState, Layer, Topic } from './types';
import { cloneArrows } from './arrows';
import { cloneTopic } from './quiz';
import type { GlobalLight } from '../effects/style';
import type { Store } from './store';
import type { SelectionSnapshot } from './selection';

interface PageSnapshot {
  annotations: DocAnnotation[];
  arrows: DocArrow[];
  width: number;
  height: number;
  matte: string;
  activeId: number | null;
  layers: Layer[];
  surfaceVersions: Map<TiledSurface, number>;
  /** True when at least one layer owns a raw HTMLCanvasElement (not tiled). */
  hasRawCanvases?: boolean;
  /** Store pixelsVersion when captured, for O(1) surface-map sharing across non-pixel edits. */
  pixelsVersion?: number;
  globalLight: GlobalLight | undefined;
  crunch?: unknown;
  topicId?: string | null;
  pageId?: string;
  title?: string;
  parentPageId?: string | null;
  collapsed?: boolean;
}

interface Snapshot {
  /** What made this state, for the Edit menu's "Undo Opacity". */
  label: string;
  pageIndex: number;
  page?: PageSnapshot;
  pages?: PageSnapshot[];
  topics?: Topic[];
  /** The selection mask, shared by reference under the same rule as layers. */
  selection: SelectionSnapshot;
  /** Which document state this is, see `History.version`. */
  version: number;
}



interface SurfaceRef { surface: TiledSurface; count: number; tiles: Tile[] | null }
const surfaceIds = new WeakMap<TiledSurface, number>();
let nextSurfaceId = 0;
function surfaceIdOf(s: TiledSurface): number {
  let id = surfaceIds.get(s);
  if (id === undefined) { id = ++nextSurfaceId; surfaceIds.set(s, id); }
  return id;
}

/**
 * What keeping `tile` costs in memory. A tile of one colour is a number, and
 * one the tile store can hand back is dropped to compressed bytes (then to
 * disk) under that store's own budget: counted as raw pixels, a few brush
 * strokes on a large canvas used the whole undo budget up.
 */
function tileCost(tile: Tile): number {
  if (tile.solid !== undefined) return 0;
  // A deferred tile (Part 5) counts only for what it holds, not a full tile.
  if ((tile as { recipe?: unknown }).recipe && !tile.hot && tile.wasmId === undefined && !tile.warm && !tile.cold) return 128;
  const raw = tile.width * tile.height * 4;
  return tile.wasmId !== undefined || tile.warm || tile.cold ? raw / 8 : raw;
}
/** A layer's record in a snapshot, without its pixels. */
const LAYER_RECORD_BYTES = 256;

/**
 * Undo by snapshotting the layer array with pixels shared by reference.
 *
 * A snapshot therefore costs an array, not a stack of canvases. The
 * arrangement only holds because `Store.detach` gives a layer fresh pixels
 * before anything writes to it, so a snapshot taken earlier keeps pointing at
 * the pixels it captured. Call `push` *before* mutating, always.
 *
 * The selection rides along under exactly the same rule — `Selection` writes
 * through a fresh canvas for its part — which is what makes an accidental
 * clobbering of a carefully drawn selection undoable rather than a reason to
 * start over.
 */
export class History {
  private tileRefs = new Map<number, { tile: Tile; count: number }>();
  /** What the steps hold of each surface version; `tiles` is filled by its first walk. */
  private surfaceRefs = new Map<string, SurfaceRef>();
  /** Ref-count of shared `PageSnapshot.surfaceVersions` maps so Move/Opacity pushes are O(1) in `retain()`. */
  private surfaceMapRefs = new WeakMap<Map<TiledSurface, number>, number>();
  private pendingTileWalks: { entry: SurfaceRef; delta: number }[] = [];
  private tileWalkTimer = 0;
  private idleTrimCancel: (() => void) | null = null;
  private refs = new Map<HTMLCanvasElement, number>();
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private listeners = new Set<() => void>();
  private current = 0;
  private nextVersion = 1;
  /** The step the last push made, and the state it captured (B7). */
  private pushedStep: Snapshot | null = null;
  private pushedPreviousVersion: number | null = null;
  private pushedRevision: string | null = null;
  private pushedPixels = 0;
  private pushedSelection: SelectionSnapshot | null = null;
  private pushedRedo: Snapshot[] | null = null;
  /** Layer and document fields the revision does not cover, at the last push. */
  /** Counts pushes, so a caller can ask only about steps made after a mark. */
  private pushSerial = 0;
  private pushedSerial = 0;

  constructor(private store: Store) {
    registerMemorySource(() => ({ current: store.notebookCanvases(),
      history: this.refs.keys() }));
    registerMemoryCounter('historyOnly', () => this.tileHistoryBytes());
    store.subscribe(reason => {
      if (reason === 'selection' || reason === 'page') return;
      // The redo stack is kept after a push only so an empty gesture can hand
      // it back. Once the document really changes it is dead weight in the
      // memory budget: let it go now rather than at the next push.
      if (this.pushedRedo?.length && this.pushedRevision !== null && this.store.revision() !== this.pushedRevision) {
        this.discardPendingRedo();
      }
      if (!this.idleTrimCancel) {
        this.idleTrimCancel = inIdle(() => {
          this.idleTrimCancel = null;
          this.trim(true);
        });
      }
    });
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** What the next undo would revert, in words ("Opacity", "Group Layers"…). */
  get undoLabel(): string | null {
    return this.undoStack[this.undoStack.length - 1]?.label ?? null;
  }

  get redoLabel(): string | null {
    return this.redoStack[this.redoStack.length - 1]?.label ?? null;
  }

  /**
   * Names the document state: every edit makes a new one, and undo or redo
   * returns to the one that was there. So a save records this, and the
   * document is unsaved exactly when it differs, including after undoing back
   * past the save or redoing forward to it.
   */
  get version(): number {
    return this.current;
  }

  /** Latest pre-edit layer state for History Brush. Returned canvases are shared and must never be modified. */
  previousLayer(id: number): Readonly<Layer> | null {
    const snapshot = this.undoStack[this.undoStack.length - 1];
    const layers = snapshot?.page?.layers ?? snapshot?.pages?.[snapshot.pageIndex]?.layers;
    const layer = layers?.find(candidate => candidate.id === id);
    return layer ? { ...layer } : null;
  }

  private capturePage(d: DocState, prev?: PageSnapshot): PageSnapshot {
    const useCheap = flag('cheapHistory') && !!prev;
    const prevLayers = useCheap ? prev!.layers : null;
    const pixelsVersion = this.store.pixelsVersion;
    let canShareSurfaces = useCheap && prev!.pixelsVersion === pixelsVersion && prev!.layers.length === d.layers.length;
    let surfaceVersions = canShareSurfaces ? prev!.surfaceVersions : new Map<TiledSurface, number>();
    let hasRawCanvases = false;
    let prevById: Map<number, Layer> | null = null;
    const layers = new Array<Layer>(d.layers.length);
    for (let i = 0; i < d.layers.length; i++) {
      const l = d.layers[i]!;
      if (!l.surface && !l.solidFill && l.kind !== 'group' && l.kind !== 'adjustment') hasRawCanvases = true;
      else if (l.mask && !l.maskSurface) hasRawCanvases = true;
      if (canShareSurfaces) {
        const pl = prevLayers![i];
        if (
          !pl
          || pl.surface !== l.surface
          || pl.maskSurface !== l.maskSurface
          || (l.surface && surfaceVersions.get(l.surface) !== l.surface.tilesVersion)
          || (l.maskSurface && surfaceVersions.get(l.maskSurface) !== l.maskSurface.tilesVersion)
        ) {
          canShareSurfaces = false;
          surfaceVersions = new Map<TiledSurface, number>();
          for (let j = 0; j < i; j++) {
            const oj = d.layers[j]!;
            if (oj.surface) surfaceVersions.set(oj.surface, oj.surface.tilesVersion);
            if (oj.maskSurface) surfaceVersions.set(oj.maskSurface, oj.maskSurface.tilesVersion);
          }
        }
      }
      if (!canShareSurfaces) {
        if (l.surface) surfaceVersions.set(l.surface, l.surface.tilesVersion);
        if (l.maskSurface) surfaceVersions.set(l.maskSurface, l.maskSurface.tilesVersion);
      }
      if (prevLayers) {
        let kept: Layer | undefined = prevLayers[i];
        if (!kept || kept.id !== l.id) {
          if (!prevById) {
            prevById = new Map<number, Layer>();
            for (let j = 0; j < prevLayers.length; j++) prevById.set(prevLayers[j]!.id, prevLayers[j]!);
          }
          kept = prevById.get(l.id);
        }
        if (kept && sameRecord(kept, l)) { layers[i] = kept; continue; }
      }
      layers[i] = snapshotLayer(l);
    }
    return {
      annotations: (d.annotations ?? []).map(a => ({ ...a })),
      arrows: cloneArrows(d.arrows),
      width: d.width,
      height: d.height,
      matte: d.matte,
      activeId: d.activeId,
      layers,
      surfaceVersions,
      hasRawCanvases,
      pixelsVersion,
      globalLight: d.globalLight,
      ...(d.crunch !== undefined ? { crunch: d.crunch } : {}),
      ...(d.topicId ? { topicId: d.topicId } : {}),
      ...(d.pageId ? { pageId: d.pageId } : {}),
      ...(d.title ? { title: d.title } : {}),
      ...(d.parentPageId ? { parentPageId: d.parentPageId } : {}),
      ...(d.collapsed ? { collapsed: true } : {}),
    };
  }

  /**
   * `live` is the page being replaced: a layer the step did not touch stays the
   * object it is, so whatever is keyed on it (its row in the Layers panel, its
   * place in a scene) stays good. All of it was rebuilt for every undo.
   */
  private restorePage(ps: PageSnapshot, live?: DocState, changedIds?: number[]): DocState {
    const liveLayers = live?.layers ?? null;
    let nowById: Map<number, Layer> | null = null;
    const keptIds = changedIds ? new Set<number>() : null;
    const layers = new Array<Layer>(ps.layers.length);
    for (let i = 0; i < ps.layers.length; i++) {
      const l = ps.layers[i]!;
      let kept = liveLayers?.[i];
      if (liveLayers && (!kept || kept.id !== l.id)) {
        if (!nowById) {
          nowById = new Map<number, Layer>();
          for (let j = 0; j < liveLayers.length; j++) nowById.set(liveLayers[j]!.id, liveLayers[j]!);
        }
        kept = nowById.get(l.id);
      }
      if (kept && sameRecord(kept, l)) { keptIds?.add(l.id); layers[i] = kept; continue; }
      changedIds?.push(l.id);
      layers[i] = snapshotLayer(l);
    }
    if (changedIds && live) {
      for (const l of live.layers) if (!keptIds!.has(l.id)) changedIds.push(l.id);
    }
    return {
      annotations: ps.annotations.map(a => ({ ...a })),
      ...(ps.arrows.length ? { arrows: cloneArrows(ps.arrows) } : {}),
      width: ps.width,
      height: ps.height,
      matte: ps.matte,
      activeId: ps.activeId,
      layers,
      ...(ps.globalLight ? { globalLight: ps.globalLight } : {}),
      ...(ps.crunch !== undefined ? { crunch: ps.crunch } : {}),
      ...(ps.topicId ? { topicId: ps.topicId } : {}),
      ...(ps.pageId ? { pageId: ps.pageId } : {}),
      ...(ps.title ? { title: ps.title } : {}),
      ...(ps.parentPageId ? { parentPageId: ps.parentPageId } : {}),
      ...(ps.collapsed ? { collapsed: true } : {}),
    };
  }

  /**
   * What the app is doing right now (the command running, the tool under the
   * pointer): it names a step pushed without a name of its own.
   */
  doing = '';

  // An unnamed step reads as plain "Undo": "Undo Edit" names nothing.
  private capture(label = '', pageIndex = this.store.activePageIndex, selection: SelectionSnapshot = this.store.selection.snapshot()): Snapshot {
    const d = this.store.pages[pageIndex] ?? this.store.doc;
    const prevTop = this.undoStack[this.undoStack.length - 1];
    const prevPage = prevTop && prevTop.pageIndex === pageIndex ? prevTop.page : undefined;
    return {
      label,
      pageIndex,
      page: this.capturePage(d, prevPage),
      selection,
      version: this.current,
    };
  }

  private captureNotebook(label = ''): Snapshot {
    return {
      label,
      pageIndex: this.store.activePageIndex,
      pages: this.store.pages.map(p => this.capturePage(p)),
      topics: (this.store.notebook.topics ?? []).map(cloneTopic),
      selection: this.store.selection.snapshot(),
      version: this.current,
    };
  }

  /*
   * Running byte totals for everything the histories hold, maintained in
   * `retain` so the budget check below never has to walk the stacks. They
   * over-count pixels that are also in the live document; that only ever makes
   * the cheap gate *more* willing to fall back to the exact `bytes`, never less.
   */
  private refBytes = 0;
  private tileBytes = 0;
  private recordBytes = 0;
  private notebookStepCount = 0;
  private coarseBytes(): number { return this.refBytes + this.tileBytes + this.recordBytes; }

  private applyTileWalk(item: { entry: SurfaceRef; delta: number }, dropped?: { tile(id: number): void }): void {
    // Released with the very tiles that were counted: the surface may hold
    // others by then, and counts that never return to zero would stay for good.
    const tiles = item.entry.tiles ??= [...item.entry.surface.tiles.values()];
    for (const tile of tiles) {
      const count = (this.tileRefs.get(tile.id)?.count ?? 0) + item.delta;
      if (count > 0) {
        if (!this.tileRefs.has(tile.id)) this.tileBytes += tile.width * tile.height * 4;
        this.tileRefs.set(tile.id, { tile, count });
      } else {
        if (this.tileRefs.has(tile.id)) { this.tileBytes -= tile.width * tile.height * 4; dropped?.tile(tile.id); }
        this.tileRefs.delete(tile.id);
      }
    }
  }

  private flushTileWalks(budgetMs = Infinity): void {
    if (this.tileWalkTimer) { clearTimeout(this.tileWalkTimer); this.tileWalkTimer = 0; }
    const start = performance.now();
    while (this.pendingTileWalks.length) {
      const item = this.pendingTileWalks.shift()!;
      this.applyTileWalk(item);
      if (budgetMs < Infinity && performance.now() - start >= budgetMs) break;
    }
    if (this.pendingTileWalks.length) this.scheduleTileWalk();
  }

  private scheduleTileWalk(): void {
    if (this.tileWalkTimer || !this.pendingTileWalks.length) return;
    this.tileWalkTimer = window.setTimeout(() => { this.tileWalkTimer = 0; this.flushTileWalks(4); }, 16);
  }

  private retain(s: Snapshot, delta: number, dropped?: { canvas(c: HTMLCanvasElement): void; tile(id: number): void }): Snapshot {
    for (const p of s.pages ?? (s.page ? [s.page] : [])) this.recordBytes += delta * p.layers.length * LAYER_RECORD_BYTES;
    if (s.pages) {
      this.notebookStepCount = Math.max(0, this.notebookStepCount + delta);
      const selCanvas = s.selection instanceof HTMLCanvasElement ? s.selection : null;
      const canvases = s.pages.length <= 16
        ? notebookCanvases(s.pages, selCanvas)
        : (selCanvas ? [selCanvas] : []);
      for (const c of canvases) {
        const n = (this.refs.get(c) ?? 0) + delta;
        if (n > 0) {
          if (!this.refs.has(c)) this.refBytes += canvasBytes(c);
          this.refs.set(c, n);
        } else {
          if (this.refs.has(c)) { this.refBytes -= canvasBytes(c); dropped?.canvas(c); }
          this.refs.delete(c);
        }
      }
      return s;
    }
    const pages = s.page ? [s.page] : [];
    const selCanvas = s.selection instanceof HTMLCanvasElement ? s.selection : null;
    const rawPages = pages.filter(p => p.hasRawCanvases !== false);
    const canvases = rawPages.length ? notebookCanvases(rawPages, selCanvas) : (selCanvas ? [selCanvas] : []);
    for (const c of canvases) {
      const n = (this.refs.get(c) ?? 0) + delta;
      if (n > 0) {
        if (!this.refs.has(c)) this.refBytes += canvasBytes(c);
        this.refs.set(c, n);
      } else {
        if (this.refs.has(c)) { this.refBytes -= canvasBytes(c); dropped?.canvas(c); }
        this.refs.delete(c);
      }
    }
    if (flag('cheapHistory')) {
      for (const p of pages) {
        const prevMapCount = this.surfaceMapRefs.get(p.surfaceVersions) ?? 0;
        const nextMapCount = prevMapCount + delta;
        this.surfaceMapRefs.set(p.surfaceVersions, Math.max(0, nextMapCount));
        // O(1) fast path when a shared surfaceVersions map is already retained by another snapshot.
        if (delta > 0 && prevMapCount > 0) continue;
        if (delta < 0 && nextMapCount > 0) continue;
        const seen = new Set<string>();
        for (const [surface, version] of p.surfaceVersions) {
          const key = `${surfaceIdOf(surface)}:${version}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const cur = this.surfaceRefs.get(key);
          const next = (cur?.count ?? 0) + delta;
          if (next > 0) {
            if (!cur) {
              const entry: SurfaceRef = { surface, count: next, tiles: null };
              this.surfaceRefs.set(key, entry);
              this.pendingTileWalks.push({ entry, delta: 1 });
              this.scheduleTileWalk();
            } else {
              cur.count = next;
            }
          } else if (cur) {
            this.surfaceRefs.delete(key);
            if (dropped) {
              this.flushTileWalks();
              this.applyTileWalk({ entry: cur, delta: -1 }, dropped);
            } else {
              this.pendingTileWalks.push({ entry: cur, delta: -1 });
              this.scheduleTileWalk();
            }
          }
        }
      }
      return s;
    }
    const unique = new Map<number, Tile>();
    for (const p of pages) for (const layer of p.layers) for (const surface of [layer.surface, layer.maskSurface]) for (const tile of surface?.tiles.values() ?? []) unique.set(tile.id, tile);
    for (const [id, tile] of unique) {
      const count = (this.tileRefs.get(id)?.count ?? 0) + delta;
      if (count > 0) {
        if (!this.tileRefs.has(id)) this.tileBytes += tile.width * tile.height * 4;
        this.tileRefs.set(id, { tile, count });
      } else {
        if (this.tileRefs.has(id)) { this.tileBytes -= tile.width * tile.height * 4; dropped?.tile(id); }
        this.tileRefs.delete(id);
      }
    }
    return s;
  }

  /** Bytes pinned only by detached/modified surfaces inside multi-page `s.pages` snapshots. */
  private notebookDetachedBytes(knownLiveTiles?: Set<number>): number {
    if (this.notebookStepCount <= 0) return 0;
    const liveSurfaces = new Map<TiledSurface, number>();
    for (const p of this.store.pages) {
      for (const layer of p.layers) {
        if (layer.surface) liveSurfaces.set(layer.surface, layer.surface.tilesVersion);
        if (layer.maskSurface) liveSurfaces.set(layer.maskSurface, layer.maskSurface.tilesVersion);
      }
    }
    let liveTiles = knownLiveTiles;
    const seen = new Set<number>();
    let bytes = 0;
    const scanStack = (stack: readonly Snapshot[]): void => {
      for (const s of stack) {
        if (!s.pages) continue;
        for (const p of s.pages) {
          for (const layer of p.layers) {
            for (const surface of [layer.surface, layer.maskSurface]) {
              if (!surface) continue;
              if (liveSurfaces.get(surface) === p.surfaceVersions.get(surface)) continue;
              if (!liveTiles) {
                liveTiles = new Set<number>();
                for (const sp of this.store.pages) {
                  for (const sl of sp.layers) {
                    for (const ss of [sl.surface, sl.maskSurface]) {
                      for (const tile of ss?.tiles.values() ?? []) liveTiles.add(tile.id);
                    }
                  }
                }
              }
              for (const tile of surface.tiles.values()) {
                if (!liveTiles.has(tile.id) && !this.tileRefs.has(tile.id) && !seen.has(tile.id)) {
                  seen.add(tile.id);
                  bytes += tileCost(tile);
                }
              }
            }
          }
        }
      }
    };
    scanStack(this.undoStack);
    scanStack(this.redoStack);
    if (this.pushedRedo) scanStack(this.pushedRedo);
    return bytes;
  }

  private tileHistoryBytes(): number {
    this.flushTileWalks();
    if (!this.tileRefs.size && this.notebookStepCount <= 0) return 0;
    let live: Set<number> | undefined;
    if (this.tileRefs.size) {
      live = new Set<number>();
      for (const p of this.store.pages) for (const layer of p.layers) for (const surface of [layer.surface, layer.maskSurface]) for (const tile of surface?.tiles.values() ?? []) live.add(tile.id);
    }
    let bytes = 0;
    if (live) for (const [id, { tile }] of this.tileRefs) if (!live.has(id)) bytes += tileCost(tile);
    return bytes + this.notebookDetachedBytes(live);
  }

  get bytes(): number {
    const current = this.store.notebookCanvases();
    let bytes = 0;
    for (const c of this.refs.keys()) if (!current.has(c)) bytes += canvasBytes(c);
    return bytes + this.recordBytes + this.tileHistoryBytes();
  }

  /** When the last exact count ended and how long it took, see `trim`. */
  private countedAt = 0;
  private countMs = 0;

  /**
   * Drop the oldest steps past the limits. `soon` marks a check that may wait
   * for the next push: on a document of many tiles the exact count is a walk
   * over all of them, too much to repeat for every change of the document.
   */
  trim(soon = false): void {
    const limit = Math.max(1, Math.floor(flagNumber('historyStates', 100)));
    const budgeted = flag('histBudget') && !(soon && performance.now() - this.countedAt < this.countMs * 50);
    // The exact count (`bytes`) walks every tile of the document. The document
    // does not change while trimming, so walk it once, then subtract what each
    // dropped snapshot took with it.
    let live: { canvases: Set<HTMLCanvasElement>; tiles: Set<number> } | null = null, own = 0;
    const costs = new Map<number, number>();
    let extraNotebook = budgeted && this.notebookStepCount > 0 ? this.notebookDetachedBytes() : 0;
    const exact = (): number => {
      if (!live) {
        this.flushTileWalks();
        const start = performance.now();
        live = { canvases: this.store.notebookCanvases(), tiles: new Set() };
        for (const p of this.store.pages) for (const layer of p.layers) for (const surface of [layer.surface, layer.maskSurface]) for (const tile of surface?.tiles.values() ?? []) live.tiles.add(tile.id);
        for (const c of this.refs.keys()) if (!live.canvases.has(c)) own += canvasBytes(c);
        for (const [id, { tile }] of this.tileRefs) if (!live.tiles.has(id)) { const cost = tileCost(tile); costs.set(id, cost); own += cost; }
        this.countedAt = performance.now();
        this.countMs = this.countedAt - start;
      }
      return own + this.recordBytes + this.notebookDetachedBytes(live.tiles);
    };
    const dropped = {
      canvas: (c: HTMLCanvasElement) => { if (live && !live.canvases.has(c)) own -= canvasBytes(c); },
      tile: (id: number) => { own -= costs.get(id) ?? 0; },
    };
    const liveTiles = (): Set<number> | undefined => live?.tiles;
    while (budgeted && this.redoStack.length && (this.coarseBytes() + extraNotebook) > historyBudget() && exact() > historyBudget()) {
      const removed = this.redoStack.shift()!;
      this.retain(removed, -1, dropped);
      if (removed.pages) extraNotebook = this.notebookStepCount > 0 ? this.notebookDetachedBytes(liveTiles()) : 0;
    }
    while (this.undoStack.length > limit
      || (budgeted && this.undoStack.length > 1 && (this.coarseBytes() + extraNotebook) > historyBudget() && exact() > historyBudget())) {
      const removed = this.undoStack.shift()!;
      this.retain(removed, -1, dropped);
      if (removed.pages) extraNotebook = this.notebookStepCount > 0 ? this.notebookDetachedBytes(liveTiles()) : 0;
    }
  }

  /** Key and time of the last push, so a held arrow key is one undo step. */
  private lastKey: string | null = null;
  private lastAt = 0;

  private discardPendingRedo(): void {
    if (this.pushedRedo) for (const s of this.pushedRedo) this.retain(s, -1);
    this.pushedRedo = null;
  }

  private clearPendingStep(): void {
    this.discardPendingRedo();
    this.pushedStep = null;
    this.pushedPreviousVersion = null;
    this.pushedRevision = null;
    this.pushedSelection = null;
  }

  /** How many pushes there have been; hand it back to `abandonIfUnchanged`. */
  get pushMark(): number {
    return this.pushSerial;
  }

  /**
   * What `revision()` leaves out because it does not change pixels: names,
   * locks and every other plain field of a layer, plus the active layer,
   * annotations and global light. Only own data properties are read, so no
   * getter runs (a tiled layer's `canvas` would materialise it).
   */
  private metaKey(d: Pick<DocState, 'activeId' | 'annotations' | 'arrows' | 'globalLight' | 'layers'>): string {
    const parts: unknown[] = [d.activeId, JSON.stringify(d.annotations ?? []), JSON.stringify(d.arrows ?? []), JSON.stringify(d.globalLight ?? null)];
    for (const l of d.layers) {
      for (const [k, desc] of Object.entries(Object.getOwnPropertyDescriptors(l))) {
        if (!('value' in desc)) continue;
        const v: unknown = desc.value;
        if (v === null || v === undefined || (typeof v !== 'object' && typeof v !== 'function')) parts.push(k, v);
      }
      if (l.text) parts.push('text', JSON.stringify(l.text));
      parts.push('/');
    }
    return parts.join('|');
  }

  /** Record a structural notebook edit (add/duplicate/delete/reorder page) in one undo step. */
  pushNotebook(label = ''): void {
    this.clearPendingStep();
    for (const s of this.redoStack) this.retain(s, -1);
    this.redoStack = [];
    this.lastKey = null;
    this.lastAt = Date.now();
    this.pushedPreviousVersion = this.current;
    const step = this.retain(this.captureNotebook(label || this.doing), 1);
    this.undoStack.push(step);
    this.pushedSerial = ++this.pushSerial;
    this.trim();
    this.current = this.nextVersion++;
    this.emit();
  }

  /**
   * Record the state before an edit. `label` names it for the Edit menu;
   * `coalesce` folds a gesture into the step already on the stack: a second
   * push with the same key inside `window` is dropped, so fifty arrow-key
   * nudges undo in one go. One gesture, one undo step.
   */
  push(label = '', coalesce?: string, window = 700): void {
    const now = Date.now();
    if (coalesce && this.lastKey === coalesce && now - this.lastAt < window && this.undoStack.length && this.undoStack[this.undoStack.length - 1]!.pageIndex === this.store.activePageIndex) {
      this.lastAt = now;
      return;
    }
    this.clearPendingStep();
    this.lastKey = coalesce ?? null;
    this.lastAt = now;
    this.pushedPreviousVersion = this.current;
    const step = this.retain(this.capture(label || this.doing), 1);
    this.undoStack.push(step);
    // Baseline for `abandonIfUnchanged`: a gesture that pushed and then
    // changed nothing must not leave an empty step (B7).
    this.pushedStep = step;
    this.pushedRevision = this.store.revision();
    this.pushedPixels = this.store.pixelsVersion;
    this.pushedSelection = this.store.selection.snapshot();
    this.pushedSerial = ++this.pushSerial;
    this.pushedRedo = this.redoStack;
    this.redoStack = [];
    // Enforce the O(1) state-count limit immediately; defer the expensive tile-walk byte-budget
    // trim to idle on large documents (1,000+ layers) so Move/Brush pointerup never stalls 150 ms.
    const limit = Math.max(1, Math.floor(flagNumber('historyStates', 100)));
    if (this.store.doc.layers.length >= 1000 || this.pendingTileWalks.length > 0) {
      while (this.undoStack.length > limit) {
        this.retain(this.undoStack.shift()!, -1);
      }
      if (!this.idleTrimCancel) {
        this.idleTrimCancel = inIdle(() => {
          this.idleTrimCancel = null;
          this.trim(true);
        });
      }
    } else {
      this.trim();
    }
    this.current = this.nextVersion++;
    this.emit();
  }

  /**
   * Drop the step the last `push` made, when the document has not changed since.
   *
   * Some tools push on pointerdown and then a gesture is cancelled (a stray
   * click, Escape, a transform abandoned) — the step stays and Undo appears to
   * do nothing. The state is compared by the store revision, every plain
   * layer and document field (`metaKey`) and the selection's own identity, so
   * a real edit of any of them keeps its step (B7).
   *
   * `since` is a `pushMark` taken when the gesture began: only a step pushed
   * after it belongs to the gesture. Without one, a pointer leaving the canvas
   * could take back a rename just made in the Layers panel.
   *
   * True when a step was dropped.
   */
  abandonIfUnchanged(since?: number): boolean {
    const top = this.undoStack[this.undoStack.length - 1];
    if (!top || top !== this.pushedStep || this.pushedRevision === null || !top.page) return false;
    if (this.store.activePageIndex !== top.pageIndex) return false;
    if (since !== undefined && this.pushedSerial <= since) return false;
    if (this.store.revision() !== this.pushedRevision && !this.backToPushed(top.page)) return false;
    // Compared against the step itself, here, so a press that did change
    // something (nearly all of them) never pays for reading every layer.
    if (this.metaKey(this.store.doc) !== this.metaKey(top.page)) return false;
    const was = this.pushedSelection, now = this.store.selection.snapshot();
    const sameSelection = was === now || (!!was && !!now
      && !(was instanceof HTMLCanvasElement) && !(now instanceof HTMLCanvasElement)
      && was.tiles === now.tiles);
    if (!sameSelection) return false;
    return this.dropPushedStep(top);
  }

  /** Whether a page that was written since the last push shows exactly what it did then. */
  private backToPushed(page: PageSnapshot): boolean {
    if (!flag('cheapHistory') || this.store.pixelsVersion !== this.pushedPixels) return false;
    for (const [surface, version] of page.surfaceVersions) if (surface.tilesVersion !== version) return false;
    return this.store.contentRevision(this.store.doc) === this.store.contentRevision(page);
  }

  /** Drop a pushed step after a caller has explicitly rolled its preview back. */
  abandonCancelledPush(previousVersion?: number): boolean {
    const top = this.undoStack[this.undoStack.length - 1];
    if (!top || top !== this.pushedStep || this.pushedRevision === null) return false;
    return this.dropPushedStep(top, previousVersion);
  }

  private dropPushedStep(top: Snapshot, previousVersion?: number): boolean {
    this.undoStack.pop();
    this.retain(top, -1);
    this.lastKey = null;
    this.current = previousVersion ?? this.pushedPreviousVersion ?? top.version;
    this.redoStack = this.pushedRedo ?? [];
    this.pushedRedo = null;
    this.pushedStep = null;
    this.pushedPreviousVersion = null;
    this.pushedRevision = null;
    this.pushedSelection = null;
    this.emit();
    return true;
  }

  private apply(s: Snapshot): void {
    const prevActive = this.store.activePageIndex;
    const prevCount = this.store.pageCount();
    const changedIds: number[] = [];
    if (s.pages) {
      this.store.notebook.pages = s.pages.map(p => this.restorePage(p));
      this.store.notebook.topics = (s.topics ?? []).map(cloneTopic);
      this.store.notebook.active = Math.max(0, Math.min(s.pages.length - 1, s.pageIndex));
    } else if (s.page) {
      const idx = Math.max(0, Math.min(this.store.pages.length - 1, s.pageIndex));
      this.store.notebook.pages[idx] = this.restorePage(s.page, this.store.notebook.pages[idx], changedIds);
      this.store.notebook.active = idx;
    }
    this.store.selection.restore(s.selection);
    this.current = s.version;
    const pageChanged = Boolean(s.pages) || this.store.activePageIndex !== prevActive || this.store.pageCount() !== prevCount;
    this.store.emit(pageChanged ? 'page' : undefined, !pageChanged && changedIds.length ? changedIds : undefined);
  }

  private captureCounterpart(s: Snapshot): Snapshot {
    if (s.pages) return this.captureNotebook(s.label);
    const idx = Math.max(0, Math.min(this.store.pages.length - 1, s.pageIndex));
    const sel = idx === this.store.activePageIndex ? this.store.selection.snapshot() : null;
    return this.capture(s.label, idx, sel);
  }

  undo(): void {
    const s = this.undoStack.pop();
    if (!s) return;
    this.clearPendingStep();
    // A nudge after an undo is a new step: folded into the old one, it would
    // push nothing and leave the redo stack pointing at a state it overwrote.
    this.lastKey = null;
    this.redoStack.push(this.retain(this.captureCounterpart(s), 1));
    this.retain(s, -1);
    this.apply(s);
    if (wasmTierEnabled()) void wasmTier().then(t => t.schedulerNote({ wake: true })).catch(() => {});
    this.emit();
  }

  redo(): void {
    const s = this.redoStack.pop();
    if (!s) return;
    this.clearPendingStep();
    this.lastKey = null;
    this.undoStack.push(this.retain(this.captureCounterpart(s), 1));
    this.retain(s, -1);
    this.apply(s);
    if (wasmTierEnabled()) void wasmTier().then(t => t.schedulerNote({ wake: true })).catch(() => {});
    this.emit();
  }

  purgeUndo(): void { this.clearPendingStep(); for (const snapshot of this.undoStack) this.retain(snapshot, -1); this.undoStack = []; this.emit(); }
  purgeHistories(): void { this.purgeUndo(); for (const snapshot of this.redoStack) this.retain(snapshot, -1); this.redoStack = []; this.emit(); }

  /** Forget every step: a new or loaded document starts a new state. */
  clear(): void {
    if (this.tileWalkTimer) { clearTimeout(this.tileWalkTimer); this.tileWalkTimer = 0; }
    if (this.idleTrimCancel) { this.idleTrimCancel(); this.idleTrimCancel = null; }
    this.pendingTileWalks = [];
    this.surfaceRefs.clear();
    this.refs.clear(); this.tileRefs.clear();
    this.refBytes = 0; this.tileBytes = 0; this.recordBytes = 0; this.notebookStepCount = 0;
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.pushedStep = null;
    this.pushedPreviousVersion = null;
    this.pushedRevision = null;
    this.pushedSelection = null;
    this.pushedRedo = null;
    this.lastKey = null;
    this.current = this.nextVersion++;
    this.emit();
  }
}
