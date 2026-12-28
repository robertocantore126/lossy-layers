import { boundsOf, docToLayer, drawPlaced, layerToDoc, placementOf, rotationOf, scaleXOf, scaleYOf } from './transform';
import { attachSurface, rasterRef, maskRef, snapshotLayer } from './tiles/layer';
import { TiledSurface } from './tiles/surface';
import { docToken } from './revisions';
import { flag } from './flags';
import { layerById, positionOf } from './layerIndex';
import { canDefer, deferMap } from './tiles/defer';
import { inIdle } from './idle';
import { notebookCanvases as collectNotebookCanvases } from './memory';
import type { BlendMode, CropFrame, DocArrow, DocState, EditTarget, FlashcardDeck, FlashcardRating, Layer, LayerKind, Notebook, QuizInfo, Topic } from './types';
import { cloneArrow, cloneArrows, NEW_ARROW_DEFAULTS } from './arrows';
import { cloneQuiz } from './quiz';
import { cloneFlashcardDeck } from './flashcards';
import { intersect as intersectRect, rect, roundOut, translate, union, type Rect } from './rect';
import { boundsUnknown, contentBounds, copyCanvas, ctx2d, fitScale, markDirty, markEmpty, measureBounds, newCanvas, reframe } from './canvas';
import { Compositor } from './compositor';
import { DEFAULT_LIGHT, styleIsActive } from '../effects/style';
import { adjustmentFilters, normalizeAdjustment } from './adjustments';
import { BLEND_LABELS, defaultsOf, type ParamValues } from './types';
import { ancestorsOf, childrenOf, clipBaseOf, descendantsOf, isLocked, panelRows, parentOf } from './layerTree';
import {
  clearLayerSelection,
  maskToLayerSpace,
  Selection,
  type MaskSource,
  type SelectionBounds,
  type SelectionOp,
} from './selection';
import { maskTile, selectionArea, shiftSurface } from './selectionTiles';
import { pinTile, ensureHot } from './tiles/residency';
import { breathe, finishSurface, tileOfCanvas } from './tiles/ops';
import { makeTile, rgba, TILE } from './tiles/surface';
import { layerKey, type LayerIds } from './layerKey';

/**
 * The largest document the editor will create. Well past anything a browser
 * will composite comfortably, so the dialog warns rather than forbids.
 */
export const MAX_DOC = 16384;
export function maxDocumentSide(): number { return flag('tiles') ? 32767 : MAX_DOC; }

/**
 * Imports larger than this get sampled down. Separate from MAX_DOC because
 * choosing a big canvas is deliberate, whereas dropping a 100-megapixel photo
 * into a collage usually is not.
 */
export const MAX_IMPORT = 8192;

export type StoreChangeReason = 'selection' | 'page';
type Listener = (reason?: StoreChangeReason, changedIds?: readonly number[]) => void;

/**
 * The document and every operation that mutates it.
 *
 * Layer pixels are shared by reference with history snapshots, so anything
 * that writes pixels must call `detach` first. That copy-on-write is what
 * keeps undo to one canvas copy per edit instead of a copy of the whole stack.
 */
export class Store {
  /**
   * The notebook (at least one page, each a complete DocState) that is open
   * before anything is loaded: the same 1080 square the New document dialog
   * opens on, so the two agree.
   */
  notebook: Notebook = {
    pages: [{ pageId: 'p1', width: 1080, height: 1080, matte: '#000000', layers: [], activeId: null }],
    active: 0,
    topics: [],
  };

  /** Default background fill used when adding new pages to this notebook. */
  private pageFill: string | null = null;
  private nextTopicId = 1;
  private nextPageId = 2;

  get topics(): Topic[] {
    return (this.notebook.topics ??= []);
  }

  get doc(): DocState {
    return this.notebook.pages[this.notebook.active]!;
  }

  set doc(d: DocState) {
    this.notebook.pages[this.notebook.active] = d;
  }

  get pages(): DocState[] {
    return this.notebook.pages;
  }

  get activePageIndex(): number {
    return this.notebook.active;
  }

  pageCount(): number {
    return this.notebook.pages.length;
  }

  /**
   * The active selection.
   *
   * It lives beside the document rather than inside it: a selection is how you
   * are working, not what you are working on, so it is not saved with a
   * project and a reopened file starts with nothing selected.
   */
  readonly selection = new Selection();

  private nextId = 1;
  /** Renders layer styles for merges and rasterizing; keeps its own cache. */
  private styleRenderer = new Compositor(() => this.pixelsEpoch);
  /**
   * The compositor the whole-document operations that are not the view share:
   * Merge Layers, Flatten, Merge Visible, Copy Merged, a model's input, the
   * Select and Mask guide.
   *
   * Each of those used to make a `new Compositor()`, so each paid again for the
   * group results, effects and boxes of layers it had just composed: the caches
   * were not wrong, they were empty every time. Keyed on the same pixel epoch
   * as the view, so a write that kept its canvas still invalidates it.
   */
  readonly serviceCompositor = new Compositor(() => this.pixelsEpoch);
  private listeners = new Set<Listener>();
  /**
   * True only inside {@link deferPanel}: the layer panel puts its render in a
   * task of its own then, so an undo and its engine frame do not wait for 71
   * rows. Every other emit, including one right after, renders at once.
   */
  applyingHistory = false;

  /**
   * Runs `fn` (the Undo/Redo commands) with the panel's renders folded into
   * one later task. Scoped to the call, not to the task: code that emits after
   * `fn` returns must see a panel that matches the document.
   */
  deferPanel(fn: () => void): void {
    const outer = this.applyingHistory;
    this.applyingHistory = true;
    try { fn(); } finally { this.applyingHistory = outer; }
  }

  private uiListeners = new Set<Listener>();
  private pendingUiEmit: { reason?: StoreChangeReason; changedIds: Set<number> | null } | null = null;
  private uiEmitHandle = 0;

  subscribe(fn: Listener, opts?: { ui?: boolean }): () => void {
    const set = opts?.ui ? this.uiListeners : this.listeners;
    set.add(fn);
    return () => set.delete(fn);
  }

  emit(reason?: StoreChangeReason, changedIds?: readonly number[]): void {
    for (const fn of this.listeners) fn(reason, changedIds);
    if (!this.uiListeners.size) return;
    if (!flag('oneRepaint') || reason === 'page') {
      this.pendingUiEmit = null;
      if (this.uiEmitHandle) { cancelAnimationFrame(this.uiEmitHandle); this.uiEmitHandle = 0; }
      for (const fn of this.uiListeners) fn(reason, changedIds);
      return;
    }
    if (!this.pendingUiEmit) {
      this.pendingUiEmit = { reason, changedIds: changedIds ? new Set(changedIds) : null };
    } else {
      if (reason !== 'selection') this.pendingUiEmit.reason = undefined;
      if (!changedIds || !this.pendingUiEmit.changedIds) this.pendingUiEmit.changedIds = null;
      else for (const id of changedIds) this.pendingUiEmit.changedIds.add(id);
    }
    if (!this.uiEmitHandle && typeof requestAnimationFrame === 'function') {
      this.uiEmitHandle = requestAnimationFrame(() => this.flushUi());
    }
  }

  /** Flush coalesced UI listeners now (called right after the canvas frame). */
  flushUi(): void {
    if (this.uiEmitHandle) { cancelAnimationFrame(this.uiEmitHandle); this.uiEmitHandle = 0; }
    const pending = this.pendingUiEmit;
    if (!pending) return;
    this.pendingUiEmit = null;
    const ids = pending.changedIds ? [...pending.changedIds] : undefined;
    for (const fn of this.uiListeners) fn(pending.reason, ids);
  }

  // ---------------------------------------------------------------- queries

  get layers(): Layer[] {
    return this.doc.layers;
  }

  activeLayer(): Layer | null {
    if (this.doc.activeId === null) return null;
    if (flag('layerDrag')) return layerById(this.doc.layers, this.doc.activeId);
    return this.doc.layers.find((l) => l.id === this.doc.activeId) ?? null;
  }

  activeIndex(): number {
    if (this.doc.activeId === null) return -1;
    if (flag('layerDrag')) return positionOf(this.doc.layers, this.doc.activeId);
    return this.doc.layers.findIndex((l) => l.id === this.doc.activeId);
  }

  layerById(id: number): Layer | null {
    if (flag('layerDrag')) return layerById(this.doc.layers, id);
    return this.doc.layers.find((l) => l.id === id) ?? null;
  }

  // ---------------------------------------------------------------- identity

  /*
   * Canvas identity, which is the other half of copy-on-write.
   *
   * `detach` gives a layer a fresh canvas before anything writes to it, so a
   * canvas that has been drawn on is never the same object it was. That makes
   * the *identity* of a layer's canvas an exact record of whether its pixels
   * changed, which is what `revision` turns into a key an expensive consumer of
   * the composite can compare. A downscaled thumbnail cannot do this job: one
   * brush stroke, or a small element nudged, moves no average at all, while
   * always moving the canvas.
   *
   * A WeakMap, because canvases are dropped constantly — every stroke detaches
   * one — and nothing here should be what keeps them alive.
   */
  private canvasIds = new WeakMap<HTMLCanvasElement, number>();
  private nextCanvasId = 1;
  /** Bumped by a write that changed pixels without changing the canvas. */
  private pixelsEpoch = 0;

  private canvasId(c: HTMLCanvasElement | null): number {
    if (!c) return 0;
    let id = this.canvasIds.get(c);
    if (id === undefined) {
      id = this.nextCanvasId++;
      this.canvasIds.set(c, id);
    }
    return id;
  }

  /**
   * Record a write to pixels that kept the canvas they were already in.
   *
   * Only for a canvas the caller already owns privately: a stroke commits into
   * the surface that was detached at pointer-down, and a filter preview writes
   * into the copy it took. Everything else detaches, and a fresh canvas reports
   * itself.
   */
  touchPixels(canvas?: HTMLCanvasElement | null, area?: Rect | null): void {
    if (canvas && flag('tiles')) for (const layer of this.layers) {
      // PERF-TODO: tile-native fallback for tools that write a materialized raster.
      if (layer.surface && layer.surface.ownsRaster(canvas)) void layer.surface.commit(canvas, { x: 0, y: 0 }, area ?? { x: 0, y: 0, w: canvas.width, h: canvas.height }).catch(console.error);
      if (layer.maskSurface && layer.maskSurface.ownsRaster(canvas)) void layer.maskSurface.commit(canvas, { x: 0, y: 0 }, area ?? { x: 0, y: 0, w: canvas.width, h: canvas.height }).catch(console.error);
    }
    this.pixelsEpoch++;
    // The compositor and the crop follow the canvas's content record.
    if (canvas) markDirty(canvas, area);
    // Say which canvas, and caches keyed on that one canvas (thumbnails) can
    // keep everything else. A write with no canvas named invalidates them all.
    // Say where, in the canvas's pixels, and the compositor redraws only that.
    if (canvas) {
      const rev = (this.canvasRevisions.get(canvas) ?? 0) + 1;
      this.canvasRevisions.set(canvas, rev);
    } else {
      this.untargetedEpoch++;
    }
  }

  touchSurface(layer: Layer): void {
    this.pixelsEpoch++;
    const canvas = rasterRef(layer); this.canvasRevisions.set(canvas, (this.canvasRevisions.get(canvas) ?? 0) + 1);
  }

  private canvasRevisions = new WeakMap<HTMLCanvasElement, number>();
  private untargetedEpoch = 0;

  /** Bumped by any in-place write `touchPixels` was not told the canvas of. */
  get untargetedVersion(): number {
    return this.untargetedEpoch;
  }

  /**
   * How many times this canvas has been written in place, as a string that
   * also changes on any write `touchPixels` was not told the canvas of.
   */
  canvasRevision(canvas: HTMLCanvasElement): string {
    return `${this.canvasRevisions.get(canvas) ?? 0}.${this.untargetedEpoch}`;
  }

  /** The count `touchPixels` bumps, for caches keyed on canvas identity. */
  get pixelsVersion(): number {
    return this.pixelsEpoch;
  }

  /** Styles are immutable, so their identity is their revision too. */
  private styleIds = new WeakMap<object, number>();

  private styleId(s: object | null | undefined): number {
    if (!s) return 0;
    let id = this.styleIds.get(s);
    if (id === undefined) {
      id = this.nextCanvasId++;
      this.styleIds.set(s, id);
    }
    return id;
  }

  /**
   * Identity of everything the flattened document is made of, as a string.
   *
   * Exact and cheap: no pixel is read, and two documents that would composite
   * differently cannot share one. Placement and blending are in here as well as
   * pixels, because moving or hiding a layer changes the picture just as surely
   * as drawing on it.
   */
  /** How the revision names a layer's pixels, mask and styles. */
  private readonly revisionIds: LayerIds = {
    pixels: (l) => (l.solidFill && !l.surface ? `${this.canvasId(rasterRef(l))}:${l.solidFill}` : this.canvasId(rasterRef(l))),
    mask: (l) => this.canvasId(maskRef(l)),
    styles: (l) => this.styleId(l.styles),
  };

  pageRevision(d: DocState): string {
    if (flag('cheapHistory')) return `${d.width}|${d.height}|${d.matte}|${this.pixelsEpoch}|${docToken(d)}`;
    return this.contentRevision(d);
  }

  /**
   * The page described by its content, which returns to an earlier value when
   * the page does. `pageRevision` only says that something was written since.
   */
  contentRevision(d: Pick<DocState, 'width' | 'height' | 'matte' | 'layers'>): string {
    const parts: unknown[] = [d.width, d.height, d.matte, this.pixelsEpoch];
    for (const l of d.layers) layerKey(parts, l, this.revisionIds);
    return parts.join('|');
  }

  revision(): string {
    return this.pageRevision(this.doc);
  }

  notebookCanvases(): Set<HTMLCanvasElement> {
    return collectNotebookCanvases(this.notebook.pages, this.selection.mask);
  }

  // ---------------------------------------------------------------- mutation

  /**
   * Give a layer its own pixels so existing history snapshots stay valid.
   *
   * `reported` is a promise that every write to the copy will be declared
   * through `touchPixels` with where it landed: the copy then keeps its
   * content id, so the detach costs no redraw and the crop knows the bounds.
   */
  detach(layer: Layer, reported = false): void {
    if (layer.surface) { layer.surface = layer.surface.clone(); return; }
    if (layer.solidFill) {
      const filled = newCanvas(this.doc.width, this.doc.height);
      const c = ctx2d(filled);
      c.fillStyle = layer.solidFill;
      c.fillRect(0, 0, filled.width, filled.height);
      layer.canvas = filled;
      delete layer.solidFill;
      this.touchPixels(layer.canvas);
      return;
    }
    layer.canvas = copyCanvas(layer.canvas, reported);
  }

  /** The same copy-on-write rule, for the mask. */
  detachMask(layer: Layer): void {
    if (layer.maskSurface) { layer.maskSurface = layer.maskSurface.clone(); return; }
    if (layer.mask) layer.mask = copyCanvas(layer.mask);
  }

  /** Copy-on-write whichever surface a tool is about to draw into. */
  detachTarget(layer: Layer, target: EditTarget, reported = false): void {
    if (target === 'mask') this.detachMask(layer);
    else this.detach(layer, reported);
  }

  // ------------------------------------------------------------ cropping

  /*
   * Paint layers are kept cropped to what is painted on them.
   *
   * A paint layer becomes a full-document canvas the first time it is drawn
   * on, so a thousand layers holding one sticker each cost a thousand
   * documents of memory, and every one of them reached the whole document as
   * far as culling could tell. After an edit, `settle` trims the canvas to its
   * content and moves the layer by as much, remembering the full extent in
   * `Layer.frame`; `uncrop` puts back exactly the canvas the layer had, before
   * anything that depends on its size or corner. Pixels in the document never
   * change either way, and the content id survives both (see `reframe`), so
   * the compositor sees nothing happen.
   */

  /**
   * Whether a layer may be kept cropped. Only plain paint layers: a mask is
   * aligned with its pixels, a scaled or off-grid layer would resample
   * differently, a style reads the layer as a whole, and Lock Transparent
   * Pixels compares a stroke with the canvas before it, pixel for pixel.
   */
  private croppable(l: Layer): boolean {
    return !l.surface && l.kind === 'paint' && !l.mask && scaleXOf(l) === 1 && scaleYOf(l) === 1 && rotationOf(l) === 0 && Number.isInteger(l.x) && Number.isInteger(l.y)
      && !l.lockTransparency && !styleIsActive(l.styles);
  }

  /** Swap a layer's canvas for one covering `area` of it, keeping everything in place. */
  private reframeLayer(l: Layer, area: Rect): void {
    const frame = translate(l.frame ?? rect(0, 0, l.canvas.width, l.canvas.height), -area.x, -area.y);
    l.canvas = reframe(l.canvas, area);
    // The origin moves by `area`'s corner in layer pixels, which on a turned
    // plane is a turned offset in the document.
    const shift = layerToDoc({ ...placementOf(l), x: 0, y: 0 }, area.x, area.y);
    l.x += shift.x;
    l.y += shift.y;
    const whole = frame.x === 0 && frame.y === 0 && frame.w === l.canvas.width && frame.h === l.canvas.height;
    l.frame = whole ? undefined : frame;
  }

  /**
   * Give a cropped layer back the canvas it had before cropping. Call it
   * before anything that reads the layer's size, corner or pixels by
   * position; it is free on a layer that is not cropped.
   */
  uncrop(l: Layer): void {
    this.pendingSettle.get(l)?.(); this.pendingSettle.delete(l);
    if (l.surface || !l.frame) return;
    // Anything painted past the old extent while widened stays.
    this.reframeLayer(l, union(l.frame, contentBounds(l.canvas)) ?? l.frame);
  }

  /**
   * Trim a paint layer to its content once an edit is done. Where the edit
   * did not say where it drew, the canvas is read back once to find out.
   */
  private pendingSettle = new WeakMap<Layer, () => void>();
  /** True when the layer was cropped just now, which is the only thing that changes it. */
  settle(l: Layer, synchronous = false): boolean {
    return this.settleInDoc(this.doc, l, synchronous);
  }

  private settleInDoc(doc: DocState, l: Layer, synchronous = false): boolean {
    this.pendingSettle.get(l)?.(); this.pendingSettle.delete(l);
    if (flag('idleSettle') && !synchronous && this.croppable(l) && boundsUnknown(l.canvas)) {
      const canvas = l.canvas, revision = this.canvasRevision(canvas), x = l.x, y = l.y;
      this.pendingSettle.set(l, inIdle(() => {
        this.pendingSettle.delete(l);
        if (l.canvas === canvas && this.canvasRevision(canvas) === revision && l.x === x && l.y === y && doc.layers.includes(l)) {
          if (this.settleInDoc(doc, l, true) && doc === this.doc) this.emit();
        }
      }));
      return false;
    }
    if (!this.croppable(l) || !doc.layers.includes(l)) return false;
    const c = l.canvas;
    if (c.width * c.height <= 1) return false;
    const b = boundsUnknown(c) ? measureBounds(c) : contentBounds(c);
    // Nothing left keeps one pixel, the size an untouched layer has.
    const area = b ?? rect(0, 0, 1, 1);
    if (area.x === 0 && area.y === 0 && area.w === c.width && area.h === c.height) return false;
    this.reframeLayer(l, area);
    return true;
  }

  /**
   * Make room for painting anywhere on the document. A layer's surface is only
   * as big as what was pasted or imported, so a brush stopped at its edge, where
   * Photoshop paints the whole canvas. Empty tiles cost nothing, the existing
   * pixels keep their place, and growing up or left moves the origin by whole
   * tiles so none of them has to be redrawn.
   */
  coverDocument(l: Layer): void {
    if (l.kind === 'paint' || l.kind === 'image') this.growToDocument(l);
  }

  /**
   * `coverDocument` for a tool about to add pixels to `target`, unless
   * transparency is locked. Returns what puts the layer back as it was: a tool
   * calls it before its undo step and covers again after, so that the step
   * holds the layer the user had, not the grown one.
   */
  coverForPainting(l: Layer, target: EditTarget): () => void {
    if (target !== 'pixels' || isLocked(this.doc, l, 'transparency')) return () => {};
    const { surface, maskSurface, x, y, frame } = l;
    this.coverDocument(l);
    if (l.surface === surface) return () => {};
    return () => { l.surface = surface; l.maskSurface = maskSurface; l.x = x; l.y = y; l.frame = frame; };
  }

  /** `coverDocument` for any layer; `outside` is what the new part of its pixels holds. */
  private growToDocument(l: Layer, outside?: number): void {
    // A group has no pixels: its mask is what covers the document.
    const s = l.kind === 'group' ? l.maskSurface : l.surface;
    if (!s) return;
    const place = placementOf(l), { width, height } = this.doc;
    let x0 = 0, y0 = 0, x1 = s.width, y1 = s.height;
    for (const [dx, dy] of [[0, 0], [width, 0], [width, height], [0, height]] as const) {
      const q = docToLayer(place, dx, dy);
      if (!q) return;
      x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y);
    }
    const left = Math.ceil(-Math.floor(x0) / TILE), top = Math.ceil(-Math.floor(y0) / TILE);
    const w = Math.ceil(x1) + left * TILE, h = Math.ceil(y1) + top * TILE;
    if (w === s.width && h === s.height && !left && !top) return;
    const mask = l.maskSurface;
    if (mask?.width === s.width && mask.height === s.height) l.maskSurface = mask.extended(left, top, w, h, mask.edgeFill());
    if (l.kind !== 'group') l.surface = s.extended(left, top, w, h, outside);
    const shift = layerToDoc({ ...place, x: 0, y: 0 }, -left * TILE, -top * TILE);
    l.x += shift.x;
    l.y += shift.y;
    l.frame = undefined;
  }

  /** The canvas a tool should draw into, or null if the mask is missing. */
  surface(layer: Layer, target: EditTarget): HTMLCanvasElement | null {
    return target === 'mask' ? layer.mask : layer.canvas;
  }

  makeLayer(canvas: HTMLCanvasElement, name: string, kind: LayerKind = 'paint'): Layer {
    return attachSurface({
      id: this.nextId++,
      name,
      canvas,
      mask: null,
      maskEnabled: true,
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1,
      blend: 'source-over',
      kind,
    });
  }

  /** Keeps ids unique after a project load hands us layers made elsewhere. */
  reserveIds(usedMax: number): void {
    this.nextId = Math.max(this.nextId, usedMax + 1);
  }

  /**
   * A new paint layer allocates nothing.
   *
   * At a 3000 square document a full buffer is 36 MB, so a handful of empty
   * layers would cost more than the artwork. The canvas is grown to document
   * size by `materialize` the first time something actually draws on it,
   * which is also how Photoshop behaves from the user's side: an empty layer
   * is free.
   */
  addPaintLayer(): Layer {
    const blank = newCanvas(1, 1);
    markEmpty(blank);
    const l = this.makeLayer(blank, `Layer ${this.nextId}`, 'paint');
    this.placeNew(l);
    this.doc.activeId = l.id;
    this.emit();
    return l;
  }

  /**
   * A new empty shading layer clipped to `base` (a layer or a group), on top of
   * the layers already clipped to it. The active layer stays what it was.
   */
  addShadingLayer(base: Layer): Layer {
    const blank = newCanvas(1, 1);
    markEmpty(blank);
    const l = this.makeLayer(blank, 'Cel shading', 'paint');
    l.parent = base.parent;
    l.clip = true;
    l.shading = true;
    const chain = this.clipChainAbove(base);
    // A group comes after its contents in the array, so right after it is above it.
    this.doc.layers.splice(this.doc.layers.indexOf(chain[chain.length - 1] ?? base) + 1, 0, l);
    return l;
  }

  /**
   * Put a new layer where Photoshop does: just above the active one, in the
   * same group; inside an open group when the group itself is active, at its
   * top. With nothing active, at the top of the stack.
   */
  placeNew(l: Layer): void {
    const a = this.activeLayer();
    if (!a) { this.doc.layers.push(l); return; }
    if (a.kind === 'group' && !a.collapsed) {
      l.parent = a.id;
      // Topmost of the group's contents: after every one of them in the array.
      // One reverse scan finds that position without an indexOf per descendant.
      const kids = descendantsOf(this.doc, a.id);
      let last: number;
      if (kids.length) {
        const ids = new Set(kids.map((k) => k.id));
        last = -1;
        for (let i = this.doc.layers.length - 1; i >= 0; i--) if (ids.has(this.doc.layers[i]!.id)) { last = i; break; }
      } else last = this.doc.layers.indexOf(a);
      this.doc.layers.splice(last + 1, 0, l);
      return;
    }
    l.parent = parentOf(a);
    this.doc.layers.splice(this.activeIndex() + 1, 0, l);
  }

  addAdjustmentLayer(filterId: string): Layer | null {
    const f = adjustmentFilters().find(f => f.id === filterId);
    if (!f) return null;
    const tiled = flag('tiles');
    const l = this.makeLayer(newCanvas(tiled ? 1 : this.doc.width, tiled ? 1 : this.doc.height), f.label, 'adjustment');
    // White everywhere: tiled, that is one fill word, not a document-sized canvas.
    if (l.surface) l.surface = new TiledSurface(this.doc.width, this.doc.height, 0xffffffff);
    else {
      ctx2d(l.canvas).fillStyle = '#ffffff';
      ctx2d(l.canvas).fillRect(0, 0, l.canvas.width, l.canvas.height);
    }
    l.adjustment = { filterId, values: defaultsOf(f.params) };
    this.placeNew(l);
    this.doc.activeId = l.id;
    if (!this.selection.empty) this.selectionToMask(l);
    else this.addMask(l);
    this.emit();
    return l;
  }

  setAdjustment(l: Layer, values: ParamValues, notify = true): boolean {
    if (l.kind !== 'adjustment' || !l.adjustment || isLocked(this.doc, l, 'all') || isLocked(this.doc, l, 'pixels')) return false;
    const a = normalizeAdjustment({ filterId: l.adjustment.filterId, values });
    if (!a) return false;
    l.adjustment = a;
    if (notify) this.emit();
    return true;
  }

  // -------------------------------------------------------------- groups

  /** A new, empty group, placed like a new layer. */
  addGroup(name = `Group ${this.nextId}`): Layer {
    const g = this.makeLayer(newCanvas(1, 1), name, 'group');
    g.passThrough = true;
    this.placeNew(g);
    this.doc.activeId = g.id;
    this.emit();
    return g;
  }

  /**
   * Ctrl+G: put the selected layers (or just the active one) into a new group,
   * as Photoshop does. The group goes inside the deepest group holding them all,
   * at the place of the topmost of them; they keep their order. A selected layer
   * inside a selected group moves with that group.
   */
  /** Layers whose clip the last `groupActive` released, for the status line. */
  groupReleased: Layer[] = [];

  groupActive(): Layer | null {
    const items = this.layerTargets();
    if (!items.length) return null;
    // A clipped layer grouped without its base would keep a clip that now
    // points at whatever sits below the new group: release it and say so.
    this.groupReleased = [];
    for (const l of items) {
      const base = clipBaseOf(this.doc, l);
      if (l.clip && (!base || !items.includes(base))) { l.clip = false; this.groupReleased.push(l); }
    }
    // The deepest group holding every item: walk the first item's ancestors outward.
    const holds = (g: number | null, l: Layer): boolean => g === null || ancestorsOf(this.doc, l).some((a) => a.id === g);
    let parent: number | null = parentOf(items[0]!);
    while (parent !== null && !items.every((l) => holds(parent, l))) parent = parentOf(this.layerById(parent)!);
    // Each item's representative among the parent's children; the group takes the topmost one's place.
    const rep = (l: Layer): Layer => { let r = l; while (parentOf(r) !== parent) r = this.layerById(parentOf(r)!)!; return r; };
    const top = items.map(rep).reduce((a, b) => (this.doc.layers.indexOf(a) > this.doc.layers.indexOf(b) ? a : b));
    const g = this.makeLayer(newCanvas(1, 1), `Group ${this.nextId}`, 'group');
    g.passThrough = true;
    g.parent = parent;
    this.doc.layers.splice(this.doc.layers.indexOf(top) + 1, 0, g);
    for (const l of items) l.parent = g.id;
    this.doc.activeId = g.id;
    this.picked.clear();
    this.emit();
    return g;
  }

  /** Delete every selected layer (a group goes with its contents). */
  deleteSelected(): void {
    const selected = this.layerTargets();
    if (selected.length <= 1) { this.deleteActive(); return; }
    const gone = new Set(selected.flatMap((l) => [l, ...(l.kind === 'group' ? descendantsOf(this.doc, l.id) : [])]));
    this.releaseDeletedClips(gone);
    const bottom = selected[0]!, parent = parentOf(bottom), bottomIndex = this.doc.layers.indexOf(bottom);
    // The nearest surviving sibling below, else the lowest surviving one: one
    // pass, so neither costs an indexOf per sibling.
    let next: Layer | null | undefined;
    let firstKept: Layer | undefined;
    for (let i = 0; i < this.doc.layers.length; i++) {
      const l = this.doc.layers[i]!;
      if (parentOf(l) !== parent || gone.has(l)) continue;
      firstKept ??= l;
      if (i < bottomIndex) next = l;
    }
    next ??= firstKept
      ?? (parent != null && !gone.has(this.layerById(parent)!) ? this.layerById(parent) : null);
    this.doc.layers = this.doc.layers.filter((l) => !gone.has(l));
    this.pruneOrphanArrows(gone);
    this.doc.activeId = next?.id ?? this.doc.layers[this.doc.layers.length - 1]?.id ?? null;
    this.picked.clear();
    this.emit();
  }

  /** Remove any arrows attached to layers in `gone`. */
  private pruneOrphanArrows(gone: ReadonlySet<Layer>): void {
    if (!this.doc.arrows?.length) return;
    const goneIds = new Set<number>();
    for (const l of gone) goneIds.add(l.id);
    const next = this.doc.arrows.filter(
      (a) =>
        (a.from.layerId === undefined || !goneIds.has(a.from.layerId)) &&
        (a.to.layerId === undefined || !goneIds.has(a.to.layerId)),
    );
    this.doc.arrows = next.length ? next : undefined;
  }

  arrowById(id: string | null | undefined): DocArrow | null {
    if (!id || !this.doc.arrows?.length) return null;
    return this.doc.arrows.find((a) => a.id === id) ?? null;
  }

  addArrow(input: Omit<DocArrow, 'id'> & { id?: string }): DocArrow {
    const id = input.id ?? `ar_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const arrow = cloneArrow({ ...NEW_ARROW_DEFAULTS, ...input, id });
    this.doc.arrows = [...(this.doc.arrows ?? []), arrow];
    this.emit();
    return arrow;
  }

  updateArrow(id: string, patch: Partial<DocArrow>, emit = true): DocArrow | null {
    const list = this.doc.arrows;
    if (!list?.length) return null;
    const idx = list.findIndex((a) => a.id === id);
    if (idx < 0) return null;
    const next = cloneArrow({ ...list[idx]!, ...patch, id });
    const updated = [...list];
    updated[idx] = next;
    this.doc.arrows = updated;
    if (emit) this.emit();
    return next;
  }

  replaceArrow(arrow: DocArrow, emit = true): DocArrow | null {
    const list = this.doc.arrows;
    if (!list?.length) return null;
    const idx = list.findIndex((a) => a.id === arrow.id);
    if (idx < 0) return null;
    const next = cloneArrow(arrow);
    const updated = [...list];
    updated[idx] = next;
    this.doc.arrows = updated;
    if (emit) this.emit();
    return next;
  }

  removeArrow(id: string): boolean {
    const list = this.doc.arrows;
    if (!list?.length) return false;
    const next = list.filter((a) => a.id !== id);
    if (next.length === list.length) return false;
    this.doc.arrows = next.length ? next : undefined;
    this.emit();
    return true;
  }

  /** Ctrl+Shift+G: the group's contents move up a level and the group goes. */
  /** What ungrouping `g` drops without asking, in words (empty when nothing). */
  ungroupLosses(g: Layer): string[] {
    const lost: string[] = [];
    if (g.opacity < 1) lost.push(`its opacity (${Math.round(g.opacity * 100)}%)`);
    if (g.maskSurface || g.mask) lost.push('its mask');
    if (styleIsActive(g.styles)) lost.push('its layer style');
    if (g.blend !== 'source-over') lost.push(`its ${BLEND_LABELS[g.blend]} blend`);
    if (g.passThrough === false) lost.push('its isolated blending');
    return lost;
  }

  /** Ungroup every selected group; how many were ungrouped. */
  ungroupSelected(): number {
    const groups = this.layerTargets().filter((l) => l.kind === 'group');
    for (const g of groups) this.ungroup(g.id);
    if (groups.length) this.emit();
    return groups.length;
  }

  ungroup(id: number): boolean {
    const g = this.layerById(id);
    if (!g || g.kind !== 'group') return false;
    const kids = childrenOf(this.doc, g.id);
    // Replace the group at its sibling position, even when its children were
    // stored elsewhere in the flat array after a drag.
    this.doc.layers = this.doc.layers.filter((l) => !kids.includes(l));
    const at = this.doc.layers.indexOf(g);
    for (const k of kids) k.parent = parentOf(g);
    this.doc.layers.splice(at, 1, ...kids);
    this.doc.activeId = kids.length ? kids[kids.length - 1]!.id : (this.doc.layers[0]?.id ?? null);
    this.emit();
    return true;
  }

  /** Whether `id` is `group` or inside it, so a group is never dropped into itself. */
  isWithin(id: number, group: number): boolean {
    const l = this.layerById(id);
    return id === group || Boolean(l && ancestorsOf(this.doc, l).some((g) => g.id === group));
  }

  /**
   * Move layer `id` next to layer `ref`, as a drop in the Layers panel does:
   * just above it or just below it in its group, or into it (a group) at the
   * top of its contents. A group is never moved into itself.
   */
  placeRelative(id: number, ref: number, where: 'above' | 'below' | 'into'): boolean {
    const l = this.layerById(id);
    const r = this.layerById(ref);
    if (!l || !r || id === ref || this.isWithin(ref, id)) return false;
    if (where === 'into' && r.kind !== 'group') return false;
    const layers = this.doc.layers;
    layers.splice(layers.indexOf(l), 1);
    if (where === 'into') {
      l.parent = r.id;
      const kids = descendantsOf(this.doc, r.id);
      let last: number;
      if (kids.length) {
        const ids = new Set(kids.map((k) => k.id));
        last = -1;
        for (let i = layers.length - 1; i >= 0; i--) if (ids.has(layers[i]!.id)) { last = i; break; }
      } else last = layers.indexOf(r) - 1;
      layers.splice(last + 1, 0, l);
    } else {
      l.parent = parentOf(r);
      const at = layers.indexOf(r);
      layers.splice(where === 'above' ? at + 1 : at, 0, l);
    }
    this.emit();
    return true;
  }

  /**
   * Why `l` may not be edited that way, or null when it may: its pixels (a
   * group has none; Lock Image Pixels or Lock All, its own or a group's) or
   * its position (Lock Position or Lock All).
   */
  lockReason(l: Layer, kind: 'pixels' | 'position'): string | null {
    if (l.kind === 'adjustment') return `“${l.name}” is an adjustment: edit its parameters or mask in Properties.`;
    if (kind === 'pixels' && l.kind === 'group') return `“${l.name}” is a group: pick a layer inside it to edit pixels.`;
    if (isLocked(this.doc, l, kind)) return `“${l.name}” is locked.`;
    if (kind === 'position' && l.kind === 'group' && descendantsOf(this.doc, l.id).some((k) => isLocked(this.doc, k, 'position'))) return `“${l.name}” contains a position-locked layer.`;
    return null;
  }

  /** Pixel locks protect image pixels; Lock All also protects mask edits. */
  targetLockReason(l: Layer, target: EditTarget): string | null {
    return target === 'pixels' ? this.lockReason(l, 'pixels')
      : isLocked(this.doc, l, 'all') ? `“${l.name}” is locked.` : null;
  }

  /** Keep the original alpha exactly, including partially transparent edges. */
  preserveAlpha(l: Layer, before: HTMLCanvasElement): void {
    if (!isLocked(this.doc, l, 'transparency') || before === l.canvas) return;
    const c = ctx2d(l.canvas);
    const next = c.getImageData(0, 0, l.canvas.width, l.canvas.height);
    const original = ctx2d(before).getImageData(0, 0, before.width, before.height);
    for (let y = 0; y < l.canvas.height; y++) for (let x = 0; x < l.canvas.width; x++) {
      const i = (y * l.canvas.width + x) * 4;
      const j = (y * before.width + x) * 4;
      const alpha = x < before.width && y < before.height ? original.data[j + 3]! : 0;
      if (!next.data[i + 3] && alpha) for (let k = 0; k < 3; k++) next.data[i + k] = original.data[j + k]!;
      next.data[i + 3] = alpha;
    }
    c.putImageData(next, 0, 0);
    this.touchPixels(l.canvas);
  }

  /** Layers whose group is gone (a merge took it) move to the top level instead of vanishing. */
  fixOrphans(doc: DocState = this.doc): void {
    const ids = new Set(doc.layers.map((l) => l.id));
    for (const l of doc.layers) if (l.parent != null && !ids.has(l.parent)) l.parent = null;
  }

  /**
   * Clip the layer (or group) to the one below it, or release it (Ctrl+Alt+G).
   * As in Photoshop, releasing a layer in the middle of a clipping chain also
   * releases the clipped layers above it: they cannot clip past it.
   */
  toggleClip(l: Layer): void {
    if (!l.clip) l.clip = true;
    else this.releaseClipping(l);
    this.emit();
  }

  /** The clipped layers stacked on `l`, bottom first. */
  clipChainAbove(l: Layer): Layer[] {
    const sibs = childrenOf(this.doc, parentOf(l));
    const out: Layer[] = [];
    for (let i = sibs.indexOf(l) + 1; i < sibs.length && sibs[i]!.clip; i++) out.push(sibs[i]!);
    return out;
  }

  /** Release `l` (when clipped) and the chain above it; how many flags changed. */
  releaseClipping(l: Layer): number {
    const sibs = childrenOf(this.doc, parentOf(l));
    // An unclipped base releases the chain above it; a clipped layer, itself and above.
    let n = 0;
    for (let i = sibs.indexOf(l) + (l.clip ? 0 : 1); i >= 0 && i < sibs.length && sibs[i]!.clip; i++) { sibs[i]!.clip = false; n++; }
    if (n) this.emit();
    return n;
  }

  /**
   * Deleting a clipping base releases its chain: left clipped, those layers
   * would silently re-clip to whatever ends up below them (Photoshop releases
   * them too). Called while every layer is still in the document.
   */
  private releaseDeletedClips(gone: Set<Layer>): void {
    for (const base of gone) for (const l of this.clipChainAbove(base)) if (!gone.has(l)) l.clip = false;
  }

  /**
   * Grow an unallocated paint layer to document size, preserving anything on
   * it. Image layers are left alone: their canvas is deliberately their own
   * natural size, which is what keeps a collage of small elements cheap.
   */
  materialize(layer: Layer): void {
    if (layer.surface) {
      if (layer.kind === 'paint' && layer.surface.width === 1 && layer.surface.height === 1 && !layer.surface.bounds()) layer.surface = new TiledSurface(this.doc.width, this.doc.height);
      return;
    }
    this.uncrop(layer);
    if (layer.kind !== 'paint') return;
    if (layer.solidFill) {
      const filled = newCanvas(this.doc.width, this.doc.height);
      const c = ctx2d(filled);
      c.fillStyle = layer.solidFill;
      c.fillRect(0, 0, filled.width, filled.height);
      layer.canvas = filled;
      delete layer.solidFill;
      this.touchPixels(layer.canvas);
      return;
    }
    if (layer.canvas.width >= this.doc.width && layer.canvas.height >= this.doc.height) return;
    // An empty layer grows to an empty canvas, which costs nothing anywhere.
    // Anything else counts as new content, as a new canvas always did: some
    // callers draw on the grown canvas straight away, without saying where.
    const empty = contentBounds(layer.canvas) === null;
    layer.canvas = reframe(layer.canvas, rect(0, 0, this.doc.width, this.doc.height));
    if (!empty) markDirty(layer.canvas);
    if (layer.mask) {
      const mask = newCanvas(this.doc.width, this.doc.height);
      const mc = ctx2d(mask);
      mc.fillStyle = '#ffffff';
      mc.fillRect(0, 0, mask.width, mask.height);
      mc.globalCompositeOperation = 'copy';
      mc.drawImage(layer.mask, 0, 0);
      layer.mask = mask;
    }
  }

  private allocPageId(): string {
    const used = new Set(this.notebook.pages.map((p) => p.pageId).filter((x): x is string => Boolean(x)));
    while (used.has(`p${this.nextPageId}`)) this.nextPageId++;
    return `p${this.nextPageId++}`;
  }

  private ensurePageIds(): void {
    const used = new Set<string>();
    for (const p of this.notebook.pages) {
      if (p.pageId) {
        const m = /^p(\d+)$/.exec(p.pageId);
        if (m) this.nextPageId = Math.max(this.nextPageId, Number(m[1]) + 1);
      }
    }
    for (const p of this.notebook.pages) {
      if (!p.pageId || used.has(p.pageId)) {
        let cand = `p${this.nextPageId++}`;
        while (used.has(cand)) cand = `p${this.nextPageId++}`;
        p.pageId = cand;
      }
      used.add(p.pageId);
    }
  }

  private makeBlankPage(width: number, height: number, matte: string, fill: string | null): DocState {
    const w = Math.max(1, Math.min(flag('tiles') ? 32767 : MAX_DOC, Math.round(width)));
    const h = Math.max(1, Math.min(flag('tiles') ? 32767 : MAX_DOC, Math.round(height)));
    const page: DocState = { pageId: this.allocPageId(), width: w, height: h, matte, layers: [], activeId: null };
    const background = newCanvas(1, 1); markEmpty(background);
    const bg = this.makeLayer(background, 'Background', 'paint');
    // The sheet itself: locked, so tools pass through it to the layers above
    // (the panel's lock toggles it off when it is meant to be painted).
    bg.lockAll = true;
    page.layers.push(bg);
    page.activeId = bg.id;
    if (fill && bg.surface) {
      const pixel = newCanvas(1, 1), c = ctx2d(pixel); c.fillStyle = fill; c.fillRect(0, 0, 1, 1);
      const a = c.getImageData(0, 0, 1, 1).data;
      bg.surface = new TiledSurface(w, h, (a[0]! | (a[1]! << 8) | (a[2]! << 16) | (a[3]! << 24)) >>> 0);
    } else if (fill) {
      // Store plain solid fill colour without allocating a w × h pixel canvas.
      bg.solidFill = fill;
    }
    // The Background is locked, so a sheet comes with an empty layer to draw
    // and write on, active, as Procreate and Clip Studio start a canvas.
    const blank = newCanvas(1, 1);
    markEmpty(blank);
    const ink = this.makeLayer(blank, 'Layer 1', 'paint');
    page.layers.push(ink);
    page.activeId = ink.id;
    return page;
  }

  private clearPageSelectionState(): void {
    this.selection.clear();
    this.picked.clear();
    this.pickedFor = null;
    this.anchorId = null;
  }

  /** Start a fresh document, discarding everything currently open. */
  newDocument(width: number, height: number, matte: string, fill: string | null): void {
    // A selection is document-space pixels, so it cannot survive the document
    // it was measured against.
    this.clearPageSelectionState();
    this.pageFill = fill;
    this.nextTopicId = 1;
    this.nextPageId = 1;
    this.notebook = {
      pages: [this.makeBlankPage(width, height, matte, fill)],
      active: 0,
      topics: [],
    };
    this.emit('page');
  }

  /** Switch the active page of the notebook without discarding other pages. */
  setActivePage(index: number): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= this.notebook.pages.length) return false;
    if (index === this.notebook.active) return false;
    const prev = this.notebook.pages[this.notebook.active];
    if (prev) prev.activeId = null;
    this.clearPageSelectionState();
    this.notebook.active = index;
    const next = this.notebook.pages[index];
    if (next) next.activeId = null;
    this.emit('page');
    return true;
  }

  /** Append or insert a blank page matching the current sheet dimensions. */
  addPage(
    afterIndex?: number,
    opts?: { width?: number; height?: number; matte?: string; fill?: string | null; topicId?: string | null; parentPageId?: string | null; title?: string },
  ): DocState {
    this.ensurePageIds();
    const anchorIdx = afterIndex ?? this.notebook.active;
    const base = this.notebook.pages[anchorIdx] ?? this.doc;
    const width = opts?.width ?? base.width;
    const height = opts?.height ?? base.height;
    const matte = opts?.matte ?? base.matte;
    const fill = opts?.fill !== undefined ? opts.fill : this.pageFill;
    const page = this.makeBlankPage(width, height, matte, fill);
    if (opts?.title?.trim()) page.title = opts.title.trim();

    const parentId = opts?.parentPageId !== undefined ? opts.parentPageId : (afterIndex !== undefined ? (base.parentPageId ?? null) : null);
    const parent = parentId ? this.pageById(parentId) : null;
    if (parent) {
      page.parentPageId = parent.pageId!;
      delete parent.collapsed;
      if (parent.topicId && this.topicById(parent.topicId)) page.topicId = parent.topicId;
    } else {
      const tid = opts?.topicId !== undefined ? opts.topicId : base.topicId;
      if (tid && this.topicById(tid)) page.topicId = tid;
    }

    const baseAnchor = afterIndex !== undefined ? anchorIdx : this.notebook.pages.length - 1;
    const rangeEnd = baseAnchor >= 0 && baseAnchor < this.notebook.pages.length ? this.pageSubtreeRange(baseAnchor).end : this.notebook.pages.length - 1;
    const insertAt = Math.max(0, Math.min(this.notebook.pages.length, rangeEnd + 1));
    this.notebook.pages.splice(insertAt, 0, page);
    this.notebook.active = insertAt;
    this.syncTopicOrder();
    const settledIdx = this.notebook.pages.indexOf(page);
    if (settledIdx >= 0) this.notebook.active = settledIdx;
    this.clearPageSelectionState();
    this.emit('page');
    return page;
  }

  /** Clone `index` with fresh globally unique layer IDs and insert it after `index`. */
  duplicatePage(index = this.notebook.active): DocState | null {
    this.ensurePageIds();
    const src = this.notebook.pages[index];
    if (!src) return null;
    const idMap = new Map<number, number>();
    for (const l of src.layers) idMap.set(l.id, this.nextId++);
    const layers: Layer[] = src.layers.map((l) => {
      const snap = snapshotLayer(l);
      const id = idMap.get(l.id)!;
      const cloned: Layer = {
        ...snap,
        id,
        ...(snap.parent != null ? { parent: idMap.get(snap.parent) ?? null } : {}),
        ...(snap.text ? { text: { ...snap.text } } : {}),
        ...(snap.adjustment ? { adjustment: { ...snap.adjustment, values: { ...snap.adjustment.values } } } : {}),
      };
      if (snap.surface) {
        const surf = snap.surface.clone();
        const maskSurf = snap.maskSurface ? snap.maskSurface.clone() : undefined;
        return attachSurface(cloned, surf, maskSurf);
      }
      cloned.canvas = copyCanvas(snap.canvas);
      cloned.mask = snap.mask ? copyCanvas(snap.mask) : null;
      return attachSurface(cloned);
    });
    const copyArrows = src.arrows?.length
      ? cloneArrows(src.arrows).map((a, idx) => ({
          ...a,
          id: `ar_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 5)}`,
          from: a.from.layerId !== undefined ? { ...a.from, layerId: idMap.get(a.from.layerId) ?? a.from.layerId } : a.from,
          to: a.to.layerId !== undefined ? { ...a.to, layerId: idMap.get(a.to.layerId) ?? a.to.layerId } : a.to,
        }))
      : undefined;
    const copy: DocState = {
      pageId: this.allocPageId(),
      width: src.width,
      height: src.height,
      matte: src.matte,
      layers,
      activeId: src.activeId != null ? (idMap.get(src.activeId) ?? null) : null,
      annotations: (src.annotations ?? []).map((a) => ({ ...a })),
      ...(copyArrows?.length ? { arrows: copyArrows } : {}),
      ...(src.title ? { title: `${src.title} copy` } : {}),
      ...(src.parentPageId ? { parentPageId: src.parentPageId } : {}),
      ...(src.globalLight ? { globalLight: { ...src.globalLight } } : {}),
      ...(src.crunch !== undefined ? { crunch: src.crunch } : {}),
      ...(src.topicId ? { topicId: src.topicId } : {}),
    };
    const insertAt = this.pageSubtreeRange(index).end + 1;
    this.notebook.pages.splice(insertAt, 0, copy);
    this.notebook.active = insertAt;
    this.syncTopicOrder();
    const settledIdx = this.notebook.pages.indexOf(copy);
    if (settledIdx >= 0) this.notebook.active = settledIdx;
    this.clearPageSelectionState();
    this.emit('page');
    return copy;
  }

  /** Remove page `index` if more than one page exists (promoting any direct subpages). */
  deletePage(index = this.notebook.active): boolean {
    if (this.notebook.pages.length <= 1) return false;
    if (!Number.isInteger(index) || index < 0 || index >= this.notebook.pages.length) return false;
    const removed = this.notebook.pages[index]!;
    const activeRef = this.notebook.pages[this.notebook.active];
    const fallbackParent = removed.parentPageId ?? null;
    if (removed.pageId) {
      for (const p of this.notebook.pages) {
        if (p !== removed && p.parentPageId === removed.pageId) {
          if (fallbackParent) p.parentPageId = fallbackParent;
          else delete p.parentPageId;
        }
      }
    }
    this.notebook.pages.splice(index, 1);
    this.syncTopicOrder();
    if (activeRef && activeRef !== removed) {
      const nextActive = this.notebook.pages.indexOf(activeRef);
      if (nextActive >= 0) this.notebook.active = nextActive;
    } else {
      this.notebook.active = Math.max(0, Math.min(index, this.notebook.pages.length - 1));
    }
    this.clearPageSelectionState();
    this.emit('page');
    return true;
  }

  /** Reorder a page from `from` to `to`, keeping the active page selection accurate. */
  movePage(from: number, to: number, targetTopicId?: string | null): boolean {
    const len = this.notebook.pages.length;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= len || to < 0 || to >= len) {
      return false;
    }
    if (this.pageHasChildren(from)) {
      const { end } = this.pageSubtreeRange(from);
      const insertBefore = to > from ? Math.min(len, end + 1 + (to - from)) : to;
      return this.movePageSubtree(from, insertBefore, null, targetTopicId);
    }
    const cur = this.notebook.pages[from]!;
    if (from === to && (targetTopicId === undefined || (cur.topicId ?? null) === targetTopicId)) {
      return false;
    }
    const activeRef = this.notebook.pages[this.notebook.active];
    const [page] = this.notebook.pages.splice(from, 1);
    if (!page) return false;
    this.notebook.pages.splice(to, 0, page);
    if (targetTopicId !== undefined) {
      if (page.parentPageId) {
        const parent = this.pageById(page.parentPageId);
        if ((parent?.topicId ?? null) !== targetTopicId) delete page.parentPageId;
      }
      if (targetTopicId && this.topicById(targetTopicId)) page.topicId = targetTopicId;
      else delete page.topicId;
    } else if (this.topics.length) {
      const prevT = this.notebook.pages[to - 1]?.topicId ?? null;
      const nextT = this.notebook.pages[to + 1]?.topicId ?? null;
      if (prevT && prevT === nextT) {
        page.topicId = prevT;
      } else if (page.topicId && page.topicId !== prevT && page.topicId !== nextT) {
        // If moved away from a multi-page topic without an explicit topic, leave that topic so it stays contiguous.
        if (this.notebook.pages.some((p) => p !== page && p.topicId === page.topicId)) {
          delete page.topicId;
        }
      }
    }
    this.syncTopicOrder();
    if (activeRef) {
      const nextActive = this.notebook.pages.indexOf(activeRef);
      if (nextActive >= 0) this.notebook.active = nextActive;
    }
    this.emit('page');
    return true;
  }

  /**
   * Where Move Page Up/Down takes page `index` (with its subpages): past its
   * previous or next sibling at the same level, or null when it has none
   * there. A top-level page passing a page of another topic joins that topic,
   * so it can travel through the notebook one page at a time.
   */
  private siblingMove(index: number, dir: -1 | 1): { insertBefore: number; parentId: string | null; topicId: string | null } | null {
    const pages = this.notebook.pages;
    const page = pages[index];
    if (!page) return null;
    const parent = page.parentPageId ?? null;
    let sibling = -1;
    if (dir < 0) {
      // Going back from the page, nodes deeper than it are the previous
      // sibling's subpages; the first node at its level is that sibling.
      for (let j = index - 1; j >= 0; j--) {
        const p = pages[j]!;
        if (parent && p.pageId === parent) return null;
        if ((p.parentPageId ?? null) === parent) { sibling = j; break; }
      }
      if (sibling < 0) return null;
    } else {
      const j = this.pageSubtreeRange(index).end + 1;
      if (j >= pages.length || (pages[j]!.parentPageId ?? null) !== parent) return null;
      sibling = j;
    }
    const insertBefore = dir < 0 ? sibling : this.pageSubtreeRange(sibling).end + 1;
    const topicId = parent ? (this.pageById(parent)?.topicId ?? null) : (pages[sibling]!.topicId ?? null);
    return { insertBefore, parentId: parent, topicId };
  }

  canMovePageStep(index: number, dir: -1 | 1): boolean {
    const t = this.siblingMove(index, dir);
    return !!t && this.canMovePageSubtree(index, t.insertBefore, t.parentId, t.parentId ? undefined : t.topicId);
  }

  /** Move Page Up (-1) / Down (1): swap the page and its subpages with the neighbouring sibling. */
  movePageStep(index: number, dir: -1 | 1): boolean {
    const t = this.siblingMove(index, dir);
    return !!t && this.movePageSubtree(index, t.insertBefore, t.parentId, t.parentId ? undefined : t.topicId);
  }

  // ---------------------------------------------------------------- page tree

  pageById(id: string | null | undefined): DocState | null {
    if (!id) return null;
    return this.notebook.pages.find((p) => p.pageId === id) ?? null;
  }

  pageIndexById(id: string | null | undefined): number {
    if (!id) return -1;
    return this.notebook.pages.findIndex((p) => p.pageId === id);
  }

  pageDepth(index: number): number {
    const pages = this.notebook.pages;
    const target = pages[index];
    if (!target?.parentPageId) return 0;
    const byId = new Map<string, DocState>();
    for (const p of pages) if (p.pageId) byId.set(p.pageId, p);
    const seen = new Set<string>();
    if (target.pageId) seen.add(target.pageId);
    let depth = 0;
    let cur: DocState | undefined = target;
    while (cur?.parentPageId && depth < 6) {
      if (seen.has(cur.parentPageId)) break;
      const parent = byId.get(cur.parentPageId);
      if (!parent) break;
      seen.add(cur.parentPageId);
      depth++;
      cur = parent;
    }
    return depth;
  }

  pageHasChildren(index: number): boolean {
    const page = this.notebook.pages[index];
    if (!page?.pageId) return false;
    return this.notebook.pages.some((p) => p !== page && p.parentPageId === page.pageId);
  }

  /** Contiguous `[start, end]` range covering `index` and all nested subpages. */
  pageSubtreeRange(index: number): { start: number; end: number } {
    const pages = this.notebook.pages;
    if (index < 0 || index >= pages.length) return { start: 0, end: 0 };
    const root = pages[index]!;
    if (!root.pageId) return { start: index, end: index };
    const subtreeIds = new Set<string>([root.pageId]);
    let end = index;
    while (end + 1 < pages.length) {
      const next = pages[end + 1]!;
      if (next.parentPageId && subtreeIds.has(next.parentPageId)) {
        if (next.pageId) subtreeIds.add(next.pageId);
        end++;
      } else {
        break;
      }
    }
    return { start: index, end };
  }

  private subtreeMaxRelDepth(subtree: readonly DocState[]): number {
    if (subtree.length <= 1) return 0;
    const depths = new Map<string, number>();
    if (subtree[0]?.pageId) depths.set(subtree[0].pageId, 0);
    let maxD = 0;
    for (let i = 1; i < subtree.length; i++) {
      const p = subtree[i]!;
      const d = (p.parentPageId ? (depths.get(p.parentPageId) ?? 0) : 0) + 1;
      if (p.pageId) depths.set(p.pageId, d);
      maxD = Math.max(maxD, d);
    }
    return maxD;
  }

  /** Enforce valid `pageId`s, cycle-free parent links, inherited topics, and DFS pre-order. */
  private syncPageTree(): void {
    this.ensurePageIds();
    const pages = this.notebook.pages;
    const activeRef = pages[this.notebook.active];
    const byId = new Map<string, DocState>();
    for (const p of pages) byId.set(p.pageId!, p);

    for (const p of pages) {
      if (!p.parentPageId || !byId.has(p.parentPageId) || p.parentPageId === p.pageId) {
        delete p.parentPageId;
        continue;
      }
      const seen = new Set<string>([p.pageId!]);
      let cur: DocState | undefined = p;
      let broken = false;
      let depth = 0;
      while (cur?.parentPageId) {
        if (depth >= 6 || seen.has(cur.parentPageId)) { broken = true; break; }
        seen.add(cur.parentPageId);
        cur = byId.get(cur.parentPageId);
        if (!cur) { broken = true; break; }
        depth++;
      }
      if (broken) delete p.parentPageId;
    }

    const rootTopicOf = (p: DocState): string | undefined => {
      let cur = p;
      while (cur.parentPageId) {
        const parent = byId.get(cur.parentPageId);
        if (!parent) break;
        cur = parent;
      }
      return cur.topicId || undefined;
    };
    for (const p of pages) {
      if (p.parentPageId) {
        const rt = rootTopicOf(p);
        if (rt) p.topicId = rt;
        else delete p.topicId;
      }
    }

    const childrenMap = new Map<string | null, DocState[]>();
    for (const p of pages) {
      const pid = p.parentPageId ?? null;
      let list = childrenMap.get(pid);
      if (!list) { list = []; childrenMap.set(pid, list); }
      list.push(p);
    }
    const ordered: DocState[] = [];
    const visited = new Set<DocState>();
    const visit = (node: DocState): void => {
      if (visited.has(node)) return;
      visited.add(node);
      ordered.push(node);
      for (const ch of childrenMap.get(node.pageId!) ?? []) visit(ch);
    };
    for (const root of childrenMap.get(null) ?? []) visit(root);
    for (const p of pages) if (!visited.has(p)) visit(p);
    this.notebook.pages = ordered;
    if (activeRef) {
      const nextActive = ordered.indexOf(activeRef);
      if (nextActive >= 0) this.notebook.active = nextActive;
    }
  }

  /** Add a nested blank subpage under `parentIndex` and make it active. */
  addSubpage(parentIndex = this.notebook.active): DocState | null {
    this.ensurePageIds();
    const pages = this.notebook.pages;
    const orig = pages[parentIndex];
    if (!orig) return null;
    let parent = orig;
    if (this.pageDepth(parentIndex) >= 6 && orig.parentPageId) {
      parent = this.pageById(orig.parentPageId) ?? orig;
    }
    delete parent.collapsed;
    const effectiveIdx = pages.indexOf(parent);
    const { end } = this.pageSubtreeRange(effectiveIdx >= 0 ? effectiveIdx : parentIndex);
    const page = this.makeBlankPage(parent.width, parent.height, parent.matte, this.pageFill);
    page.parentPageId = parent.pageId!;
    if (parent.topicId && this.topicById(parent.topicId)) page.topicId = parent.topicId;

    const insertAt = Math.min(pages.length, end + 1);
    pages.splice(insertAt, 0, page);
    this.notebook.active = insertAt;
    this.syncTopicOrder();
    const settled = this.notebook.pages.indexOf(page);
    if (settled >= 0) this.notebook.active = settled;
    this.clearPageSelectionState();
    this.emit('page');
    return page;
  }

  renamePage(index: number, title: string): boolean {
    const page = this.notebook.pages[index];
    if (!page) return false;
    const trimmed = title.trim();
    if ((page.title ?? '') === trimmed) return false;
    if (trimmed) page.title = trimmed;
    else delete page.title;
    this.emit('page');
    return true;
  }

  togglePageCollapsed(index: number): boolean {
    const page = this.notebook.pages[index];
    if (!page || !this.pageHasChildren(index)) return false;
    if (page.collapsed) delete page.collapsed;
    else page.collapsed = true;
    this.emit('page');
    return true;
  }

  /** Nest `index` (and its subpages) under its immediately preceding sibling. */
  indentPage(index = this.notebook.active): boolean {
    this.ensurePageIds();
    const pages = this.notebook.pages;
    const target = pages[index];
    if (!target) return false;
    const curParent = target.parentPageId ?? null;
    const targetTopic = target.topicId ?? null;
    const subtree = pages.slice(index, this.pageSubtreeRange(index).end + 1);
    const relDepth = this.subtreeMaxRelDepth(subtree);
    const curDepth = this.pageDepth(index);
    if (curDepth + 1 + relDepth > 6) return false;

    for (let j = index - 1; j >= 0; j--) {
      const cand = pages[j]!;
      if ((cand.topicId ?? null) !== targetTopic) break;
      if ((cand.parentPageId ?? null) === curParent && cand.pageId) {
        const end = this.pageSubtreeRange(j).end;
        return this.movePageSubtree(index, end + 1, cand.pageId, cand.topicId ?? null);
      }
    }
    return false;
  }

  /** Promote `index` (and its subpages) one level out to become a sibling after its parent. */
  outdentPage(index = this.notebook.active): boolean {
    const pages = this.notebook.pages;
    const target = pages[index];
    if (!target?.parentPageId) return false;
    const parentIdx = this.pageIndexById(target.parentPageId);
    const parent = parentIdx >= 0 ? pages[parentIdx]! : null;
    if (!parent) return false;
    const { end: parentEnd } = this.pageSubtreeRange(parentIdx);
    const newParentId = parent.parentPageId ?? null;
    return this.movePageSubtree(index, parentEnd + 1, newParentId, parent.topicId ?? null);
  }

  private computeMovePageSubtree(
    fromIndex: number,
    insertBeforeIndex: number,
    newParentPageId: string | null,
    targetTopicId?: string | null,
  ): { kind: 'none' } | { kind: 'move'; pages: DocState[]; root: DocState; subtree: DocState[]; nextParentId: string | null; nextTopicId: string | null } {
    this.ensurePageIds();
    const pages = this.notebook.pages;
    if (!Number.isInteger(fromIndex) || fromIndex < 0 || fromIndex >= pages.length) return { kind: 'none' };
    const { start, end } = this.pageSubtreeRange(fromIndex);
    if (insertBeforeIndex > start && insertBeforeIndex <= end) return { kind: 'none' };

    const subtree = pages.slice(start, end + 1);
    const root = subtree[0]!;
    const subtreeIds = new Set(subtree.map((p) => p.pageId).filter((x): x is string => Boolean(x)));
    if (newParentPageId && subtreeIds.has(newParentPageId)) return { kind: 'none' };

    let nextParentId = newParentPageId ?? null;
    let nextTopicId: string | null = null;
    if (nextParentId) {
      const pIdx = this.pageIndexById(nextParentId);
      if (pIdx < 0) return { kind: 'none' };
      const parentDepth = this.pageDepth(pIdx);
      if (parentDepth + 1 + this.subtreeMaxRelDepth(subtree) > 6) return { kind: 'none' };
      nextTopicId = pages[pIdx]!.topicId ?? null;
    } else if (targetTopicId !== undefined) {
      nextTopicId = targetTopicId && this.topicById(targetTopicId) ? targetTopicId : null;
    } else {
      nextTopicId = root.topicId ?? null;
    }

    const remaining = [...pages.slice(0, start), ...pages.slice(end + 1)];
    const adjIdx = insertBeforeIndex > end ? insertBeforeIndex - subtree.length : insertBeforeIndex;
    const targetAt = Math.max(0, Math.min(remaining.length, adjIdx));

    if (!nextParentId && targetTopicId === undefined && this.topics.length) {
      const prevT = remaining[targetAt - 1]?.topicId ?? null;
      const nextT = remaining[targetAt]?.topicId ?? null;
      if (prevT && prevT === nextT) nextTopicId = prevT;
      else if (nextTopicId && nextTopicId !== prevT && nextTopicId !== nextT) {
        if (remaining.some((p) => p.topicId === nextTopicId)) nextTopicId = null;
      }
    }

    const cand = remaining.slice();
    cand.splice(targetAt, 0, ...subtree);
    if (
      cand.length === pages.length
      && cand.every((p, i) => p === pages[i])
      && (root.parentPageId ?? null) === nextParentId
      && (root.topicId ?? null) === nextTopicId
    ) {
      return { kind: 'none' };
    }
    return { kind: 'move', pages: cand, root, subtree, nextParentId, nextTopicId };
  }

  canMovePageSubtree(
    fromIndex: number,
    insertBeforeIndex: number,
    newParentPageId: string | null,
    targetTopicId?: string | null,
  ): boolean {
    return this.computeMovePageSubtree(fromIndex, insertBeforeIndex, newParentPageId, targetTopicId).kind !== 'none';
  }

  /** Move a page together with all of its subpages to `insertBeforeIndex` under `newParentPageId`. */
  movePageSubtree(
    fromIndex: number,
    insertBeforeIndex: number,
    newParentPageId: string | null,
    targetTopicId?: string | null,
  ): boolean {
    const plan = this.computeMovePageSubtree(fromIndex, insertBeforeIndex, newParentPageId, targetTopicId);
    if (plan.kind === 'none') return false;
    const activeRef = this.notebook.pages[this.notebook.active];

    if (plan.nextParentId) {
      plan.root.parentPageId = plan.nextParentId;
      const parent = this.pageById(plan.nextParentId);
      if (parent) delete parent.collapsed;
    } else {
      delete plan.root.parentPageId;
    }
    for (const p of plan.subtree) {
      if (plan.nextTopicId) p.topicId = plan.nextTopicId;
      else delete p.topicId;
    }
    this.notebook.pages = plan.pages;
    this.syncTopicOrder();
    if (activeRef) {
      const nextActive = this.notebook.pages.indexOf(activeRef);
      if (nextActive >= 0) this.notebook.active = nextActive;
    }
    this.emit('page');
    return true;
  }

  // ---------------------------------------------------------------- topics

  topicById(id: string | null | undefined): Topic | null {
    if (!id) return null;
    return this.topics.find((t) => t.id === id) ?? null;
  }

  /** Page indices belonging to `topicId`, in notebook order. */
  topicPages(topicId: string): number[] {
    const out: number[] = [];
    for (let i = 0; i < this.notebook.pages.length; i++) {
      if (this.notebook.pages[i]!.topicId === topicId) out.push(i);
    }
    return out;
  }

  /** Enforce valid hierarchy, topic contiguity, and topic metadata order. */
  private syncTopicOrder(): void {
    this.syncPageTree();
    const topics = this.topics;
    const validIds = new Set(topics.map((t) => t.id));
    const activeRef = this.notebook.pages[this.notebook.active];

    // Clear stale topicIds and group non-contiguous pages of the same topic at first occurrence.
    const grouped: DocState[] = [];
    const seenTopic = new Set<string>();
    for (const p of this.notebook.pages) {
      if (p.topicId && !validIds.has(p.topicId)) delete p.topicId;
    }
    for (let i = 0; i < this.notebook.pages.length; i++) {
      const p = this.notebook.pages[i]!;
      if (!p.topicId) {
        grouped.push(p);
      } else if (!seenTopic.has(p.topicId)) {
        seenTopic.add(p.topicId);
        grouped.push(p);
        for (let j = i + 1; j < this.notebook.pages.length; j++) {
          if (this.notebook.pages[j]!.topicId === p.topicId) grouped.push(this.notebook.pages[j]!);
        }
      }
    }
    this.notebook.pages = grouped;

    // Order non-empty topics to match page block order while keeping empty topics in relative positions.
    const blockOrder: string[] = [];
    for (const p of grouped) {
      if (p.topicId && blockOrder[blockOrder.length - 1] !== p.topicId) blockOrder.push(p.topicId);
    }
    if (blockOrder.length > 1) {
      const nonEmpty = new Set(blockOrder);
      let bi = 0;
      this.notebook.topics = topics.map((t) => (nonEmpty.has(t.id) ? this.topicById(blockOrder[bi++]!)! : t));
    }

    if (activeRef) {
      const nextActive = this.notebook.pages.indexOf(activeRef);
      if (nextActive >= 0) this.notebook.active = nextActive;
    }
  }

  addTopic(name?: string, assignPageIndex?: number): Topic {
    const topics = this.topics;
    let id = `t${this.nextTopicId++}`;
    while (topics.some((t) => t.id === id)) id = `t${this.nextTopicId++}`;
    const label = name?.trim() || `Chapter ${topics.length + 1}`;
    const topic: Topic = { id, name: label, collapsed: false };
    topics.push(topic);
    if (assignPageIndex !== undefined && assignPageIndex >= 0 && assignPageIndex < this.notebook.pages.length) {
      this.movePageToTopic(assignPageIndex, topic.id);
      return topic;
    }
    this.emit('page');
    return topic;
  }

  renameTopic(id: string, name: string): boolean {
    const topic = this.topicById(id);
    const trimmed = name.trim();
    if (!topic || !trimmed || topic.name === trimmed) return false;
    topic.name = trimmed;
    this.emit('page');
    return true;
  }

  toggleTopicCollapsed(id: string): boolean {
    const topic = this.topicById(id);
    if (!topic) return false;
    topic.collapsed = !topic.collapsed;
    this.emit('page');
    return true;
  }

  /** Remove a topic; all of its pages become ungrouped (no pages are deleted). */
  deleteTopic(id: string): boolean {
    const topics = this.topics;
    const idx = topics.findIndex((t) => t.id === id);
    if (idx < 0) return false;
    topics.splice(idx, 1);
    for (const p of this.notebook.pages) {
      if (p.topicId === id) delete p.topicId;
    }
    this.emit('page');
    return true;
  }

  /** Assign page `pageIndex` (and its subpages) to `topicId` (or unassign with null), keeping topic pages adjacent. */
  movePageToTopic(pageIndex: number, topicId: string | null): boolean {
    const pages = this.notebook.pages;
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pages.length) return false;
    if (topicId !== null && !this.topicById(topicId)) return false;
    const page = pages[pageIndex]!;
    const prevTopicId = page.topicId ?? null;
    if (prevTopicId === topicId && !page.parentPageId) return false;
    if (prevTopicId === topicId && page.parentPageId) {
      const parent = this.pageById(page.parentPageId);
      if ((parent?.topicId ?? null) === topicId) return false;
    }

    const activeRef = pages[this.notebook.active];
    const { start, end } = this.pageSubtreeRange(pageIndex);
    const subtree = pages.splice(start, end - start + 1);
    delete page.parentPageId;

    if (topicId === null) {
      for (const p of subtree) delete p.topicId;
      // If removed from strictly inside a topic, place immediately after that topic's remaining pages.
      let insertAt = start;
      if (prevTopicId) {
        const prev = pages[start - 1]?.topicId;
        const next = pages[start]?.topicId;
        if (prev === prevTopicId && next === prevTopicId) {
          let last = start;
          while (last + 1 < pages.length && pages[last + 1]!.topicId === prevTopicId) last++;
          insertAt = last + 1;
        }
      }
      pages.splice(Math.max(0, Math.min(pages.length, insertAt)), 0, ...subtree);
    } else {
      for (const p of subtree) p.topicId = topicId;
      let lastOfTarget = -1;
      for (let i = pages.length - 1; i >= 0; i--) {
        if (pages[i]!.topicId === topicId) { lastOfTarget = i; break; }
      }
      const insertAt = lastOfTarget >= 0 ? lastOfTarget + 1 : Math.min(start, pages.length);
      pages.splice(insertAt, 0, ...subtree);
    }
    this.syncTopicOrder();
    if (activeRef) {
      const nextActive = this.notebook.pages.indexOf(activeRef);
      if (nextActive >= 0) this.notebook.active = nextActive;
    }
    this.emit('page');
    return true;
  }

  private computeMoveTopic(
    topicId: string,
    insertBeforePageIndex: number,
    insertBeforeTopicId?: string,
  ): { kind: 'none' } | { kind: 'empty'; topics: Topic[] } | { kind: 'pages'; pages: DocState[] } {
    const topic = this.topicById(topicId);
    if (!topic) return { kind: 'none' };
    const pages = this.notebook.pages;
    const block = pages.filter((p) => p.topicId === topicId);

    if (block.length === 0) {
      const topics = this.topics;
      const from = topics.indexOf(topic);
      if (from < 0) return { kind: 'none' };
      const next = topics.slice();
      next.splice(from, 1);
      if (insertBeforeTopicId) {
        const toIdx = next.findIndex((t) => t.id === insertBeforeTopicId);
        next.splice(toIdx >= 0 ? toIdx : next.length, 0, topic);
      } else {
        const nextPageTopic = pages[insertBeforePageIndex]?.topicId;
        const toIdx = nextPageTopic ? next.findIndex((t) => t.id === nextPageTopic) : next.length;
        next.splice(toIdx >= 0 ? toIdx : next.length, 0, topic);
      }
      if (next.every((t, i) => t === topics[i])) return { kind: 'none' };
      return { kind: 'empty', topics: next };
    }

    let removedBefore = 0;
    const remaining: DocState[] = [];
    for (let i = 0; i < pages.length; i++) {
      if (pages[i]!.topicId === topicId) {
        if (i < insertBeforePageIndex) removedBefore++;
      } else {
        remaining.push(pages[i]!);
      }
    }
    let target = Math.max(0, Math.min(remaining.length, insertBeforePageIndex - removedBefore));
    // Never split another topic's contiguous range.
    const leftTopic = remaining[target - 1]?.topicId;
    const rightTopic = remaining[target]?.topicId;
    if (leftTopic && leftTopic === rightTopic) {
      while (target < remaining.length && remaining[target]!.topicId === leftTopic) target++;
    }
    remaining.splice(target, 0, ...block);
    if (remaining.length === pages.length && remaining.every((p, i) => p === pages[i])) {
      return { kind: 'none' };
    }
    return { kind: 'pages', pages: remaining };
  }

  /** Whether `moveTopic` would actually change page or topic order. */
  canMoveTopic(topicId: string, insertBeforePageIndex: number, insertBeforeTopicId?: string): boolean {
    return this.computeMoveTopic(topicId, insertBeforePageIndex, insertBeforeTopicId).kind !== 'none';
  }

  /** Move an entire topic block before `insertBeforePageIndex` (or before `insertBeforeTopicId` for empty topics). */
  moveTopic(topicId: string, insertBeforePageIndex: number, insertBeforeTopicId?: string): boolean {
    const plan = this.computeMoveTopic(topicId, insertBeforePageIndex, insertBeforeTopicId);
    if (plan.kind === 'none') return false;
    if (plan.kind === 'empty') {
      this.notebook.topics = plan.topics;
      this.emit('page');
      return true;
    }
    const activeRef = this.notebook.pages[this.notebook.active];
    this.notebook.pages = plan.pages;
    this.syncTopicOrder();
    if (activeRef) {
      const nextActive = this.notebook.pages.indexOf(activeRef);
      if (nextActive >= 0) this.notebook.active = nextActive;
    }
    this.emit('page');
    return true;
  }

  addTopicQuiz(topicId: string, quiz: QuizInfo): QuizInfo | null {
    const topic = this.topicById(topicId);
    if (!topic) return null;
    const copy = cloneQuiz(quiz);
    topic.quizzes = [...(topic.quizzes ?? []), copy];
    this.emit('page');
    return copy;
  }

  removeTopicQuiz(topicId: string, quizId: string): boolean {
    const topic = this.topicById(topicId);
    if (!topic?.quizzes?.length) return false;
    const next = topic.quizzes.filter((q) => q.id !== quizId);
    if (next.length === topic.quizzes.length) return false;
    topic.quizzes = next.length ? next : undefined;
    if (!next.length) delete topic.showQuizMistakes;
    this.emit('page');
    return true;
  }

  submitTopicQuizScore(topicId: string, quizId: string, correct: number, answers: number[]): boolean {
    const topic = this.topicById(topicId);
    const list = topic?.quizzes;
    if (!topic || !list) return false;
    const idx = list.findIndex((q) => q.id === quizId);
    if (idx < 0) return false;
    const prev = list[idx]!;
    const best = Math.max(prev.score?.best ?? 0, correct);
    const attempts = (prev.score?.attempts ?? 0) + 1;
    const updated: QuizInfo = {
      ...cloneQuiz(prev),
      score: { last: correct, best, attempts },
      lastAnswers: [...answers],
    };
    topic.quizzes = list.map((q, i) => (i === idx ? updated : q));
    this.emit('page');
    return true;
  }

  setTopicQuizMistakesVisible(topicId: string, show: boolean): boolean {
    const topic = this.topicById(topicId);
    if (!topic) return false;
    if (Boolean(topic.showQuizMistakes) === show) return false;
    if (show) topic.showQuizMistakes = true;
    else delete topic.showQuizMistakes;
    this.emit('page');
    return true;
  }

  addTopicFlashcards(topicId: string, deck: FlashcardDeck): FlashcardDeck | null {
    const topic = this.topicById(topicId);
    if (!topic) return null;
    const copy = cloneFlashcardDeck(deck);
    topic.flashcards = [...(topic.flashcards ?? []), copy];
    this.emit('page');
    return copy;
  }

  removeTopicFlashcards(topicId: string, deckId: string): boolean {
    const topic = this.topicById(topicId);
    if (!topic?.flashcards?.length) return false;
    const next = topic.flashcards.filter((d) => d.id !== deckId);
    if (next.length === topic.flashcards.length) return false;
    topic.flashcards = next.length ? next : undefined;
    this.emit('page');
    return true;
  }

  rateTopicFlashcard(topicId: string, deckId: string, cardIndex: number, rating: FlashcardRating): boolean {
    const topic = this.topicById(topicId);
    const decks = topic?.flashcards;
    if (!topic || !decks) return false;
    const dIdx = decks.findIndex((d) => d.id === deckId);
    if (dIdx < 0) return false;
    const prev = decks[dIdx]!;
    if (cardIndex < 0 || cardIndex >= prev.cards.length) return false;
    const nextDeck = cloneFlashcardDeck(prev);
    nextDeck.cards[cardIndex]!.rating = rating;
    topic.flashcards = decks.map((d, i) => (i === dIdx ? nextDeck : d));
    this.emit('page');
    return true;
  }

  /**
   * Import an image as its own layer. The first image also sets the document
   * size, and a crop moves them on purpose, which is the one other place.
   */
  /**
   * Redefine the frame the document is seen through, which is what a crop is.
   *
   * Only the frame moves. Every layer keeps its own pixels and its own natural
   * size and is translated with the picture, so cropping to one corner of a
   * collage leaves the rest of the stack exactly where it sat in the picture.
   *
   * Nothing is trimmed, which is the one place this deliberately differs from
   * Photoshop's crop tool: pixels outside the new frame stop being shown rather
   * than being destroyed, so cropping back out brings them back and a crop
   * costs no snapshot of any canvas to undo. A frame that reaches past the old
   * edges is the same operation with a negative origin, which is what makes
   * dragging a handle outward add canvas.
   *
   * Caller pushes history first, as every other mutation does.
   */
  cropDocument(rect: CropFrame): void {
    const frame = this.cropFrame(rect);
    if (!frame) return;
    const { width, height, dx, dy } = frame;

    const old = { width: this.doc.width, height: this.doc.height };
    this.doc.width = width;
    this.doc.height = height;
    for (const l of this.doc.layers) {
      l.x -= dx;
      l.y -= dy;
    }
    if (dx < 0 || dy < 0 || width + dx > old.width || height + dy > old.height) this.coverNewCanvas(dx, dy, old);
    if (this.doc.annotations) this.doc.annotations = this.doc.annotations.map(a => ({ ...a, x: a.x - dx, y: a.y - dy }));
    if (this.doc.arrows?.length) {
      this.doc.arrows = this.doc.arrows.map((a) => ({
        ...a,
        from: { ...a.from, x: a.from.x - dx, y: a.from.y - dy },
        to: { ...a.to, x: a.to.x - dx, y: a.to.y - dy },
        // Bends are measured from the middle of the arrow, which moves with its ends.
      }));
    }

    // A selection is document-space pixels like everything else, so it travels
    // with the frame instead of being thrown away. What falls outside is gone,
    // exactly as it would be had it been drawn after the crop.
    const selection = this.selection.mask;
    if (selection) {
      const next = newCanvas(width, height);
      ctx2d(next).drawImage(selection, -dx, -dy);
      this.selection.restore(next);
    } else if (this.selection.tiled) {
      this.selection.reshape((tiles) => shiftSurface(tiles, dx, dy, width, height));
    }
    this.emit();
  }

  /**
   * After the canvas grew: what stood for "the whole document" has to stand for
   * the new one. An adjustment kept the old canvas size and left the new area
   * untouched, a group's mask hid everything painted there, and the Background
   * ended where the old canvas did.
   */
  private coverNewCanvas(dx: number, dy: number, old: { width: number; height: number }): void {
    const bottom = this.doc.layers[0];
    for (const l of this.doc.layers) {
      if (l.kind === 'adjustment') {
        if (l.surface) this.growToDocument(l, 0xffffffff);
        else this.growCanvasLayer(l);
      } else if (l.kind === 'group') {
        if (l.surface) this.growToDocument(l);
        else if (l.mask) this.growCanvasLayer(l);
      } else if (l === bottom && l.kind === 'paint' && scaleXOf(l) === 1 && scaleYOf(l) === 1 && rotationOf(l) === 0) {
        // A flat sheet that covered the old canvas goes on covering this one.
        if (l.solidFill) { l.x = 0; l.y = 0; continue; }
        const s = l.surface, colour = s?.solidEdge();
        if (s && colour && l.x <= -dx && l.y <= -dy && l.x + s.width >= old.width - dx && l.y + s.height >= old.height - dy) this.growToDocument(l, colour);
      }
    }
  }

  /** `growToDocument` for an adjustment or a group's mask kept as canvases (`tiles` off). */
  private growCanvasLayer(l: Layer): void {
    const { width, height } = this.doc, x = l.x, y = l.y, mask = l.mask;
    if (l.kind === 'adjustment') {
      const body = newCanvas(width, height), c = ctx2d(body);
      c.fillStyle = '#ffffff'; c.fillRect(0, 0, width, height);
      l.canvas = body;
    }
    if (mask) {
      const next = newCanvas(width, height), c = ctx2d(next), read = ctx2d(mask);
      const corners = [[0, 0], [mask.width - 1, 0], [0, mask.height - 1], [mask.width - 1, mask.height - 1]] as const;
      if (corners.filter(([px, py]) => read.getImageData(px, py, 1, 1).data[3]! >= 128).length >= 3) {
        c.fillStyle = '#ffffff'; c.fillRect(0, 0, width, height); c.clearRect(x, y, mask.width, mask.height);
      }
      c.drawImage(mask, x, y);
      l.mask = next;
    }
    l.x = 0; l.y = 0; l.frame = undefined;
  }

  /** The frame a crop would apply, or null when it would not move it. */
  private cropFrame(rect: CropFrame): { width: number; height: number; dx: number; dy: number } | null {
    const width = Math.max(1, Math.min(maxDocumentSide(), Math.round(rect.width)));
    const height = Math.max(1, Math.min(maxDocumentSide(), Math.round(rect.height)));
    const dx = Math.round(rect.x), dy = Math.round(rect.y);
    return width === this.doc.width && height === this.doc.height && dx === 0 && dy === 0 ? null : { width, height, dx, dy };
  }

  /** Whether `cropDocument` would change anything: a crop that is not one takes no undo step. */
  cropChanges(rect: CropFrame): boolean { return this.cropFrame(rect) !== null; }

  addImageLayer(img: CanvasImageSource, natW: number, natH: number, name: string): Layer {
    if (this.doc.layers.length === 0) {
      let dw = natW;
      let dh = natH;
      if (Math.max(dw, dh) > MAX_IMPORT) {
        const r = MAX_IMPORT / Math.max(dw, dh);
        dw = Math.round(dw * r);
        dh = Math.round(dh * r);
      }
      this.doc.width = dw;
      this.doc.height = dh;
    }

    let cw = natW;
    let ch = natH;
    if (Math.max(cw, ch) > MAX_IMPORT) {
      const r = MAX_IMPORT / Math.max(cw, ch);
      cw = Math.round(cw * r);
      ch = Math.round(ch * r);
    }

    const canvas = newCanvas(cw, ch);
    const c = ctx2d(canvas);
    c.imageSmoothingQuality = 'high';
    c.drawImage(img, 0, 0, cw, ch);

    const l = this.makeLayer(canvas, name, 'image');
    const fit = fitScale(cw, ch, this.doc.width, this.doc.height);
    l.scaleX = fit; l.scaleY = fit; l.rotation = 0;
    this.centre(l);

    this.placeNew(l);
    this.doc.activeId = l.id;
    this.emit();
    return l;
  }

  /**
   * Add a large `ImageBitmap` directly into a `TiledSurface` by slicing 256×256
   * sub-bitmaps in parallel — avoiding a giant full-image `HTMLCanvasElement`
   * allocation and main-thread `Canvas2D` readback.
   */
  async addTiledImageLayer(bm: ImageBitmap, natW: number, natH: number, name: string): Promise<Layer> {
    if (!flag('tiles') || Math.max(natW, natH) > MAX_IMPORT || natW * natH < 1024 * 1024) {
      return this.addImageLayer(bm, natW, natH, name);
    }
    if (this.doc.layers.length === 0) {
      this.doc.width = natW;
      this.doc.height = natH;
    }
    const surface = new TiledSurface(natW, natH, 0);
    const cols = surface.cols;
    const rows = Math.ceil(natH / TILE);
    const coords: { index: number; x: number; y: number; w: number; h: number }[] = [];
    for (let ty = 0; ty < rows; ty++) {
      const y = ty * TILE;
      const h = Math.min(TILE, natH - y);
      for (let tx = 0; tx < cols; tx++) {
        const x = tx * TILE;
        const w = Math.min(TILE, natW - x);
        coords.push({ index: ty * cols + tx, x, y, w, h });
      }
    }
    const BATCH = 16;
    for (let i = 0; i < coords.length; i += BATCH) {
      const slice = coords.slice(i, i + BATCH);
      const tiles = await Promise.all(
        slice.map(async (c) => {
          const sub = await createImageBitmap(bm, c.x, c.y, c.w, c.h);
          return { index: c.index, tile: makeTile(c.w, c.h, { hot: sub }) };
        }),
      );
      for (const { index, tile } of tiles) surface.tiles.set(index, tile);
    }
    markDirty(surface.identity, rect(0, 0, natW, natH));
    surface.tilesVersion++;
    const l = attachSurface(this.makeLayer(surface.identity, name, 'image'), surface);
    const fit = fitScale(natW, natH, this.doc.width, this.doc.height);
    l.scaleX = fit; l.scaleY = fit; l.rotation = 0;
    l.x = Math.round((this.doc.width - natW * fit) / 2);
    l.y = Math.round((this.doc.height - natH * fit) / 2);
    this.placeNew(l);
    this.doc.activeId = l.id;
    this.emit();
    return l;
  }

  centre(l: Layer): void {
    this.uncrop(l);
    l.x = Math.round((this.doc.width - l.canvas.width * scaleXOf(l)) / 2);
    l.y = Math.round((this.doc.height - l.canvas.height * scaleYOf(l)) / 2);
  }

  fitToCanvas(l: Layer): void {
    this.uncrop(l);
    l.scaleX = l.scaleY = Math.min(this.doc.width / l.canvas.width, this.doc.height / l.canvas.height);
    this.centre(l);
  }

  /** A private copy of `src` and, for a group, of everything inside it. */
  private copyLayerDeep(src: Layer): Layer[] {
    const copy = (s: Layer, name: string, parent: number | null): Layer => {
      if (s.surface) {
        const d = snapshotLayer(s);
        d.id = this.nextId++; d.name = name; d.parent = parent;
        d.surface = s.surface.clone(); d.maskSurface = s.maskSurface?.clone();
        return d;
      }
      const d = this.makeLayer(copyCanvas(s.canvas), name, s.kind);
      // Placement, look, locks, clip and group settings all carry over.
      Object.assign(d, { ...s, id: d.id, name, canvas: d.canvas, parent });
      d.mask = s.mask ? copyCanvas(s.mask) : null;
      // Shared, not copied: a style is never mutated in place.
      d.styles = s.styles ?? null;
      return d;
    };
    const d = copy(src, `${src.name} copy`, parentOf(src));
    if (src.kind !== 'group') return [d];
    const ids = new Map<number, number>([[src.id, d.id]]);
    const kids: Layer[] = [];
    for (const k of descendantsOf(this.doc, src.id)) {
      const c = copy(k, k.name, ids.get(parentOf(k)!) ?? d.id);
      ids.set(k.id, c.id); kids.push(c);
    }
    // Contents first (bottom in the array), the group last.
    return [...kids, d];
  }

  /** Duplicate the active layer (or group), just above it. One undo step. */
  duplicateActive(): Layer | null {
    const l = this.activeLayer();
    if (!l) return null;
    const added = this.copyLayerDeep(l);
    const d = added[added.length - 1]!;
    this.doc.layers.splice(this.activeIndex() + 1, 0, ...added);
    this.doc.activeId = d.id;
    this.emit();
    return d;
  }

  /**
   * Duplicate every target, each copy just above its original, and leave the
   * copies selected in the same order: Duplicate Layer and Alt-drag on a set.
   */
  duplicateSelected(): Layer[] {
    const targets = this.layerTargets();
    if (!targets.length) return [];
    const copies: Layer[] = [];
    for (const src of targets) {
      const added = this.copyLayerDeep(src);
      copies.push(added[added.length - 1]!);
      this.doc.layers.splice(this.doc.layers.indexOf(src) + 1, 0, ...added);
    }
    const last = copies[copies.length - 1]!;
    this.doc.activeId = last.id;
    this.picked.clear();
    for (const c of copies) if (c.id !== last.id) this.picked.add(c.id);
    this.pickedFor = last.id; this.anchorId = last.id;
    this.emit();
    return copies;
  }

  deleteActive(): void {
    const a = this.activeLayer();
    if (!a) return;
    // A group goes with everything in it.
    const gone = new Set([a, ...(a.kind === 'group' ? descendantsOf(this.doc, a.id) : [])]);
    this.releaseDeletedClips(gone);
    const sibs = childrenOf(this.doc, parentOf(a));
    const k = sibs.indexOf(a);
    const next = sibs[k - 1] ?? sibs[k + 1] ?? (a.parent != null ? this.layerById(a.parent) : null);
    this.doc.layers = this.doc.layers.filter((l) => !gone.has(l));
    this.pruneOrphanArrows(gone);
    this.doc.activeId = next?.id ?? this.doc.layers[this.doc.layers.length - 1]?.id ?? null;
    this.emit();
  }

  /** `dir` is +1 toward the top of the stack: past the next layer of the same group. */
  moveActive(dir: 1 | -1): void {
    const a = this.activeLayer();
    if (!a) return;
    this.shiftOne(a, dir);
    this.emit();
  }

  /** Move one layer past the next sibling, toward the top (1) or bottom (-1). */
  private shiftOne(l: Layer, dir: 1 | -1): void {
    const sibs = childrenOf(this.doc, parentOf(l));
    const other = sibs[sibs.indexOf(l) + dir];
    if (!other) return;
    const layers = this.doc.layers;
    layers.splice(layers.indexOf(l), 1);
    const at = layers.indexOf(other);
    layers.splice(dir > 0 ? at + 1 : at, 0, l);
  }

  /**
   * Bring/send the whole selection as one block, keeping its internal order;
   * ±1 moves each target one sibling step instead.
   */
  arrangeSelected(to: 'front' | 'back' | 1 | -1): void {
    const targets = this.layerTargets();
    if (!targets.length) return;
    if (to === 1 || to === -1) {
      // Top-down going up, bottom-up going down, so the set never overtakes itself.
      for (const l of to > 0 ? [...targets].reverse() : targets) this.shiftOne(l, to);
      this.emit();
      return;
    }
    const moving = new Set(targets.map((l) => l.id));
    const block = this.doc.layers.filter((l) => moving.has(l.id));
    this.doc.layers = this.doc.layers.filter((l) => !moving.has(l.id));
    if (to === 'front') this.doc.layers.push(...block);
    else this.doc.layers.unshift(...block);
    this.emit();
  }

  /** Why the active layer cannot go one sibling step up/down, or null. */
  arrangeBlocker(dir: 1 | -1): string | null {
    const a = this.activeLayer();
    if (!a) return 'Select a layer to move.';
    const sibs = childrenOf(this.doc, parentOf(a));
    if (sibs[sibs.indexOf(a) + dir]) return null;
    return dir > 0 ? `“${a.name}” is already at the top of its group.` : `“${a.name}” is already at the bottom of its group.`;
  }

  /**
   * Drop the whole selection as one block next to `ref`, as a panel drag does:
   * the set keeps its order and moves into `ref`'s group (or into `ref`, a
   * group's top).
   */
  moveSelectionRelative(ref: number, where: 'above' | 'below' | 'into'): boolean {
    const target = this.layerById(ref);
    const targets = this.layerTargets();
    if (!target || !targets.length || targets.includes(target)) return false;
    if (targets.some((t) => this.isWithin(ref, t.id))) return false;
    if (where === 'into' && target.kind !== 'group') return false;
    const moving = new Set(targets.map((l) => l.id));
    const block = this.doc.layers.filter((l) => moving.has(l.id));
    this.doc.layers = this.doc.layers.filter((l) => !moving.has(l.id));
    for (const l of block) l.parent = where === 'into' ? target.id : parentOf(target);
    const at = this.doc.layers.indexOf(target);
    this.doc.layers.splice(where === 'below' ? at : at + 1, 0, ...block);
    this.emit();
    return true;
  }

  /**
   * Drop a layer at an absolute position in the stack, for drag reordering,
   * into group `parent` when given (null: the top level).
   */
  moveLayerTo(id: number, index: number, parent?: number | null): boolean {
    const from = this.doc.layers.findIndex((l) => l.id === id);
    if (from < 0) return false;
    const moved = this.doc.layers[from]!;
    const reparent = parent !== undefined && parent !== parentOf(moved) && !(parent !== null && this.isWithin(parent, id));
    const to = Math.max(0, Math.min(this.doc.layers.length - 1, Math.round(index)));
    if (from === to && !reparent) return false;
    this.doc.layers.splice(from, 1);
    this.doc.layers.splice(to, 0, moved);
    if (reparent) moved.parent = parent;
    this.emit();
    return true;
  }

  /** The layer Merge Down would merge the active one into, in its own group. */
  private mergeTarget(t: Layer): Layer | undefined {
    const sibs = childrenOf(this.doc, parentOf(t));
    return sibs[sibs.indexOf(t) - 1];
  }

  /**
   * Why Merge Down cannot run on the active layer, or null when it can.
   *
   * The button, the menu item and Ctrl+E all ask this first, so a refusal
   * says why instead of doing nothing (and leaving an empty undo step).
   */
  mergeDownBlocker(): string | null {
    const t = this.activeLayer();
    if (!t) return 'Select a layer to merge down.';
    if (t.kind === 'group') return 'A group cannot be merged down. Merge the layers inside it, or flatten.';
    const b = this.mergeTarget(t);
    if (!b) return `Nothing below “${t.name}” to merge into.`;
    if (b.kind === 'group') return `“${b.name}” is a group: drag the layer into it instead.`;
    if (b.kind === 'adjustment') return `“${b.name}” is an adjustment layer and has no pixels to merge into.`;
    if (t.clip) return `“${t.name}” is clipped: release the clipping mask first.`;
    if (t.kind === 'adjustment') {
      if (isLocked(this.doc, t, 'all')) return `“${t.name}” is locked.`;
    } else {
      const own = this.lockReason(t, 'pixels');
      if (own) return own;
    }
    const below = this.lockReason(b, 'pixels') ?? this.lockReason(b, 'position');
    if (below) return below;
    if (isLocked(this.doc, b, 'transparency')) return `“${b.name}” has locked transparency.`;
    // Above 16384 px the merge goes tile by tile, and that path refuses more
    // layers. Asking here as well keeps every refusal ahead of the caller's
    // undo step, which is what this method exists for.
    return this.tilesMergeBlocker(t, b);
  }

  /**
   * Why the tile path cannot merge `top` into `bottom`, or null when it can (or
   * is not needed). Kept apart from `mergeDownBlocker` so the merge itself can
   * repeat it without asking about the active layer again.
   */
  private tilesMergeBlocker(top: Layer, bottom: Layer): string | null {
    const big = (s: { width: number; height: number } | undefined): boolean => !!s && Math.max(s.width, s.height) > 16384;
    if (!big(this.doc) && !big(top.surface) && !big(bottom.surface)) return null;
    if (top.kind === 'adjustment' || styleIsActive(top.styles) || styleIsActive(bottom.styles) || !top.surface || !bottom.surface) {
      return 'Merging layers with effects or adjustments is not available yet above 16384 px.';
    }
    // The tile path draws each layer with one scale, so the two axes have to agree.
    if (rotationOf(top) !== 0 || rotationOf(bottom) !== 0 || scaleXOf(top) !== scaleYOf(top) || scaleXOf(bottom) !== scaleYOf(bottom)
      || scaleXOf(top) < 0 || scaleYOf(top) < 0 || scaleXOf(bottom) < 0 || scaleYOf(bottom) < 0) {
      return 'Merging a stretched or rotated layer is not available yet above 16384 px.';
    }
    return null;
  }

  /** Merge the active layer down. Returns why it could not, when it could not. */
  mergeDown(): string | null {
    // Says why, as the signature promises: a caller that has already taken an
    // undo step needs to be able to give it back.
    const blocker = this.mergeDownBlocker();
    if (blocker) return blocker;
    const top = this.activeLayer()!;
    const bottom = this.mergeTarget(top)!;
    const big = (s: { width: number; height: number } | undefined): boolean => !!s && Math.max(s.width, s.height) > 16384;
    if (big(this.doc) || big(top.surface) || big(bottom.surface)) return this.mergeDownTiles(bottom, top);
    const merged = top.kind === 'adjustment' ? this.applyAdjustmentTo(bottom, top) : this.mergePixels(bottom, top);

    const out = this.makeLayer(merged, bottom.name, 'paint');
    out.parent = parentOf(bottom);
    out.clip = bottom.clip;
    const bi = this.doc.layers.indexOf(bottom);
    this.doc.layers.splice(bi, 1, out);
    this.doc.layers.splice(this.doc.layers.indexOf(top), 1);
    this.doc.activeId = out.id;
    this.emit();
    return null;
  }

  /** Why Merge Layers cannot run, or null. */
  mergeLayersBlocker(): string | null {
    const targets = this.layerTargets();
    if (!targets.length) return 'Select layers to merge.';
    if (targets.length === 1 && targets[0]!.kind !== 'group') return 'Select more than one layer, or a group, to merge.';
    for (const l of targets) {
      // A group has no pixels of its own: only its locks can refuse.
      const why = (l.kind === 'group' ? null : this.lockReason(l, 'pixels')) ?? (isLocked(this.doc, l, 'position') ? this.lockReason(l, 'position') : null);
      if (why) return why;
    }
    if (targets.some((l) => l.clip)) return 'Release the clipping mask before merging those layers.';
    return null;
  }

  /** Flatten the selection (or a group) into one raster, replacing the lowest target. */
  mergeLayers(): string | null {
    const blocker = this.mergeLayersBlocker();
    if (blocker) return blocker;
    const targets = this.layerTargets();
    const bottom = targets[0]!, parent = parentOf(bottom), keep = new Set(targets), unit = new Set<Layer>();
    for (const t of targets) {
      unit.add(t);
      if (t.kind === 'group') for (const k of descendantsOf(this.doc, t.id)) unit.add(k);
    }
    // In document order, so the stack composes as it shows. A target's group
    // link points outside the temporary document: it goes to the top level.
    // (The check is on the original: a snapshot is a new object.)
    const layers = this.doc.layers.filter((l) => unit.has(l)).map((l) => {
      const s = snapshotLayer(l);
      if (keep.has(l)) s.parent = null;
      return s;
    });
    const canvas = this.serviceCompositor.composite({
      width: this.doc.width, height: this.doc.height, matte: 'rgba(0,0,0,0)',
      activeId: null, globalLight: this.doc.globalLight, layers,
    }, null);
    const out = this.makeLayer(copyCanvas(canvas), bottom.name, 'paint');
    out.parent = parent;
    out.visible = true;
    // Where `bottom` was, counted among the layers that stay: a group's
    // contents sit before it in the array and leave with it.
    const at = this.doc.layers.slice(0, this.doc.layers.indexOf(bottom)).filter((l) => !unit.has(l)).length;
    this.doc.layers = this.doc.layers.filter((l) => !unit.has(l));
    this.doc.layers.splice(at, 0, out);
    this.doc.activeId = out.id;
    this.picked.clear(); this.pickedFor = out.id;
    this.emit();
    return null;
  }

  /** Settles when the last tiled merge has been installed (or dropped as stale). */
  merges: Promise<void> = Promise.resolve();

  /**
   * `mergePixels` for a document or layers no canvas can hold: each document
   * tile composed from the two layers' tiles, with opacity, blend and mask, as
   * the one-canvas merge composes them. Effects and adjustments are not ported
   * and refuse. The caller has pushed history; the result replaces the two
   * layers when it is ready, unless they changed meanwhile.
   */
  private mergeDownTiles(bottom: Layer, top: Layer): string | null {
    const refused = this.tilesMergeBlocker(top, bottom);
    if (refused) return refused;
    const doc = this.doc, W = doc.width, H = doc.height;
    const inputs = [bottom, top].map((l) => ({ l, surface: l.surface!, mask: l.maskEnabled ? l.maskSurface : undefined, x: l.x, y: l.y, s: scaleXOf(l), opacity: l.opacity, blend: l.blend, visible: l.visible }));
    this.merges = this.merges.then(async () => {
      const out = new TiledSurface(W, H);
      const reach = (i: typeof inputs[number]) => intersectRect(rect(Math.floor(i.x), Math.floor(i.y), Math.ceil(i.surface.width * i.s) + 2, Math.ceil(i.surface.height * i.s) + 2), rect(0, 0, W, H));
      const extent = inputs.filter((i) => i.visible).map(reach).reduce<Rect | null>((a, b) => union(a, b), null);
      if (extent) for (let ty = Math.floor(extent.y / TILE); ty < Math.ceil((extent.y + extent.h) / TILE); ty++) for (let tx = Math.floor(extent.x / TILE); tx < Math.ceil((extent.x + extent.w) / TILE); tx++) {
        await breathe();
        const r = rect(tx * TILE, ty * TILE, Math.min(TILE, W - tx * TILE), Math.min(TILE, H - ty * TILE));
        const canvas = newCanvas(r.w, r.h), c = ctx2d(canvas);
        for (const i of inputs) {
          if (!i.visible) continue;
          const area = intersectRect(roundOut(rect((r.x - i.x) / i.s, (r.y - i.y) / i.s, r.w / i.s, r.h / i.s), 1), rect(0, 0, i.surface.width, i.surface.height));
          if (!area) continue;
          const layerTile = newCanvas(r.w, r.h), lc = ctx2d(layerTile);
          await i.surface.ready(area);
          i.surface.draw(lc, area, i.x + area.x * i.s - r.x, i.y + area.y * i.s - r.y, i.s);
          if (i.mask) {
            await i.mask.ready(area);
            const m = newCanvas(r.w, r.h);
            i.mask.draw(ctx2d(m), area, i.x + area.x * i.s - r.x, i.y + area.y * i.s - r.y, i.s);
            lc.globalCompositeOperation = 'destination-in'; lc.drawImage(m, 0, 0);
          }
          c.save(); c.globalAlpha = i.opacity; c.globalCompositeOperation = i.blend; c.drawImage(layerTile, 0, 0); c.restore();
        }
        const tile = await tileOfCanvas(canvas);
        if (tile) out.tiles.set(ty * out.cols + tx, tile);
      }
      finishSurface(out);
      if (this.doc !== doc || !this.layers.includes(bottom) || !this.layers.includes(top) || bottom.surface !== inputs[0]!.surface || top.surface !== inputs[1]!.surface) return;
      const blank = newCanvas(1, 1); markEmpty(blank);
      const merged = this.makeLayer(blank, bottom.name, 'paint');
      merged.surface = out;
      merged.parent = parentOf(bottom);
      merged.clip = bottom.clip;
      this.doc.layers.splice(this.doc.layers.indexOf(bottom), 1, merged);
      this.doc.layers.splice(this.doc.layers.indexOf(top), 1);
      this.doc.activeId = merged.id;
      this.emit();
    }).catch((error) => console.error('tiled merge failed', error));
    return null;
  }

  /**
   * An adjustment merged down, as in Photoshop: the adjustment is applied to
   * the layer below and to nothing else, honouring its mask, opacity and
   * blend. Rendered by a compositor of its own over a transparent backdrop,
   * so it is exactly what the adjustment does to that layer on screen.
   */
  private applyAdjustmentTo(bottom: Layer, adjustment: Layer): HTMLCanvasElement {
    const doc: DocState = {
      width: this.doc.width,
      height: this.doc.height,
      matte: 'rgba(0,0,0,0)',
      activeId: null,
      layers: [
        { ...bottom, parent: null, clip: false },
        { ...adjustment, parent: null, clip: false },
      ],
    };
    return copyCanvas(this.serviceCompositor.composite(doc, null));
  }

  /** Two pixel layers merged in document space, into a full-size canvas. */
  private mergePixels(bottom: Layer, top: Layer): HTMLCanvasElement {
    const merged = newCanvas(this.doc.width, this.doc.height);
    const c = ctx2d(merged);
    for (const l of [bottom, top]) {
      if (!l.visible) continue;
      c.save();
      c.globalAlpha = l.opacity;
      c.globalCompositeOperation = l.blend;
      // Masks have to be honoured here, or merging would resurrect pixels the
      // mask was hiding.
      const pixels = this.maskedPixels(l);
      // A turned layer is drawn exactly as `drawTurned` draws it: effects are
      // not applied to a turned layer on screen either, so the merge matches
      // the picture instead of baking something the canvas never showed.
      if (rotationOf(l) === 0 && styleIsActive(l.styles)) {
        // Effects are part of how the layer looks, so merging bakes them in.
        c.restore();
        this.styleRenderer.light = this.doc.globalLight ?? DEFAULT_LIGHT;
        this.styleRenderer.drawStyled(c, l, pixels, false);
        continue;
      }
      // Axis-aligned with positive scales is the common case and the fast path
      // the tile merge is compared byte for byte against.
      if (rotationOf(l) === 0 && scaleXOf(l) > 0 && scaleYOf(l) > 0) {
        c.drawImage(pixels, l.x, l.y, l.canvas.width * scaleXOf(l), l.canvas.height * scaleYOf(l));
      } else {
        c.imageSmoothingQuality = 'high';
        drawPlaced(c, placementOf(l), pixels);
      }
      c.restore();
    }
    return merged;
  }

  // -------------------------------------------------------------- masks

  /** The layer's pixels with its mask applied, as a standalone canvas. */
  maskedPixels(l: Layer): HTMLCanvasElement {
    if (!l.mask || !l.maskEnabled) return l.canvas;
    const out = copyCanvas(l.canvas);
    const c = ctx2d(out);
    c.globalCompositeOperation = 'destination-in';
    c.drawImage(l.mask, 0, 0);
    return out;
  }

  /** A new mask starts fully opaque, so adding one changes nothing on screen. */
  addMask(l: Layer): void {
    if (l.mask || this.targetLockReason(l, 'mask')) return;
    if (l.kind === 'group') {
      // A group has no pixels to size a mask from: its mask covers the document,
      // placed at the group's origin (the Move tool carries it with the contents).
      l.x = 0; l.y = 0; l.scaleX = 1; l.scaleY = 1; l.rotation = 0;
      if (flag('deferredTiles') && flag('tiles')) {
        l.maskSurface = new TiledSurface(this.doc.width, this.doc.height, 0xffffffff);
        l.maskEnabled = true;
        this.emit();
        return;
      }
      const m = newCanvas(this.doc.width, this.doc.height);
      ctx2d(m).fillStyle = '#ffffff'; ctx2d(m).fillRect(0, 0, m.width, m.height);
      l.mask = m; l.maskEnabled = true;
      this.emit();
      return;
    }
    // A mask covers the whole layer, not just what is painted on it so far.
    if (l.surface) {
      // Tiled: an all-white mask is a fill word; reading `l.canvas` for its size would materialize the layer.
      l.maskSurface = new TiledSurface(l.surface.width, l.surface.height, 0xffffffff);
      l.maskEnabled = true;
      this.emit();
      return;
    }
    this.uncrop(l);
    const m = newCanvas(l.canvas.width, l.canvas.height);
    const c = ctx2d(m);
    c.fillStyle = '#ffffff';
    c.fillRect(0, 0, m.width, m.height);
    l.mask = m;
    l.maskEnabled = true;
    this.emit();
  }

  removeMask(l: Layer): void {
    if (this.targetLockReason(l, 'mask')) return;
    l.mask = null;
    this.emit();
  }

  toggleMask(l: Layer): void {
    if (this.targetLockReason(l, 'mask')) return;
    l.maskEnabled = !l.maskEnabled;
    this.emit();
  }

  /** Swap hidden for shown. The fastest way to flip a blend you painted backwards. */
  invertMask(l: Layer): void {
    if (this.targetLockReason(l, 'mask')) return;
    if (flag('deferredTiles') && canDefer() && l.maskSurface) {
      const src = l.maskSurface;
      const left = 255 - (src.fill >>> 24);
      const invFill = left ? ((left << 24) | 0xffffff) >>> 0 : 0;
      l.maskSurface = deferMap(src, 'mask_invert', [], { preservesEmpty: false, outFill: invFill });
      this.emit(undefined, [l.id]);
      return;
    }
    if (!l.mask) return;
    this.detachMask(l);
    const m = l.mask!;
    const c = ctx2d(m);
    const img = c.getImageData(0, 0, m.width, m.height);
    const d = img.data;
    for (let i = 3; i < d.length; i += 4) d[i] = 255 - d[i]!;
    c.putImageData(img, 0, 0);
    this.emit(undefined, [l.id]);
  }

  /** Bake the mask into the pixels and drop it. */
  applyMask(l: Layer): void {
    // A group has no pixels to bake its mask into.
    if (l.kind === 'group' || this.lockReason(l, 'pixels') || isLocked(this.doc, l, 'transparency')) return;
    if (!l.mask) return;
    const flattened = this.maskedPixels(l);
    l.canvas = flattened === l.canvas ? copyCanvas(l.canvas) : flattened;
    l.mask = null;
    this.emit();
  }

  fillMask(l: Layer, white: boolean): void {
    if (this.targetLockReason(l, 'mask')) return;
    if (flag('deferredTiles') && l.maskSurface) {
      l.maskSurface = new TiledSurface(l.maskSurface.width, l.maskSurface.height, white ? 0xffffffff : 0);
      this.emit(undefined, [l.id]);
      return;
    }
    if (!l.mask) return;
    this.detachMask(l);
    const c = ctx2d(l.mask!);
    c.save();
    c.globalCompositeOperation = white ? 'source-over' : 'destination-out';
    c.fillStyle = '#ffffff';
    c.fillRect(0, 0, l.mask!.width, l.mask!.height);
    c.restore();
    this.emit(undefined, [l.id]);
  }

  /**
   * Bake a layer's style into its pixels and drop the style.
   *
   * The result is an image layer over the union of the layer and its effects'
   * reach, so a shadow falling past the document edge is kept, not clipped.
   * Effect blend modes are applied against transparency, as Photoshop's
   * "Rasterize Layer Style" does.
   */
  rasterizeStyle(l: Layer): void {
    if (this.lockReason(l, 'pixels') || this.lockReason(l, 'position')) return;
    this.uncrop(l);
    if (!styleIsActive(l.styles)) {
      l.styles = null;
      this.emit();
      return;
    }
    const pixels = this.maskedPixels(l);
    this.styleRenderer.light = this.doc.globalLight ?? DEFAULT_LIGHT;
    // A turned layer is drawn on screen through its plane and without its
    // effects (`drawTurned`), so rasterizing bakes exactly that: turning a
    // styled layer with the properties fields no longer snaps it back.
    if (rotationOf(l) !== 0) {
      const b = boundsOf(placementOf(l), 0, 0, pixels.width, pixels.height);
      const x0 = Math.floor(b.x), y0 = Math.floor(b.y);
      const out = newCanvas(Math.ceil(b.x + b.w) - x0 + 1, Math.ceil(b.y + b.h) - y0 + 1);
      const c = ctx2d(out);
      c.imageSmoothingQuality = 'high';
      c.translate(-x0, -y0);
      drawPlaced(c, placementOf(l), pixels);
      l.canvas = out;
      l.mask = null;
      l.x = x0;
      l.y = y0;
      l.scaleX = 1; l.scaleY = 1; l.rotation = 0;
      l.kind = 'image';
      l.styles = null;
      this.emit();
      return;
    }
    const styled = this.styleRenderer.peek(l, pixels);
    if (!styled) {
      l.styles = null;
      this.emit();
      return;
    }
    // The same mapping `drawStyleResult` uses, so the crop holds the whole
    // effect — including a flip, where the signed rectangle used to fold.
    const s = scaleXOf(l) * styled.res, sY = scaleYOf(l) * styled.res;
    const b = { x: l.x + styled.ox * s, y: l.y + styled.oy * sY, w: styled.width * s, h: styled.height * sY };
    const x0 = Math.floor(Math.min(b.x, b.x + b.w)), y0 = Math.floor(Math.min(b.y, b.y + b.h));
    const w = Math.ceil(Math.max(b.x, b.x + b.w)) - x0 + 1;
    const h = Math.ceil(Math.max(b.y, b.y + b.h)) - y0 + 1;
    const out = newCanvas(w, h);
    const c = ctx2d(out);
    c.translate(-x0, -y0);
    this.styleRenderer.drawStyled(c, { ...snapshotLayer(l), opacity: 1, blend: 'source-over' }, pixels, false);
    l.canvas = out;
    l.mask = null;
    l.x = x0;
    l.y = y0;
    l.scaleX = 1; l.scaleY = 1; l.rotation = 0;
    l.kind = 'image';
    l.styles = null;
    this.emit();
  }

  setBlend(l: Layer, blend: BlendMode): void {
    l.blend = blend;
    this.emit();
  }

  select(id: number): void {
    this.doc.activeId = id;
    this.picked.clear();
    this.anchorId = id;
    this.emit('selection');
  }

  /*
   * Multi-selection (Ctrl/Shift+click in the Layers panel), as in Photoshop:
   * the active layer is still the one tools work on; `picked` holds the others
   * selected with it. It is UI state, not document state, so it is not in undo,
   * and ids of layers that are gone are simply ignored.
   */
  private picked = new Set<number>();
  /** The active layer `picked` was made for: any other way of changing the active layer (a new layer, a paste) drops it. */
  private pickedFor: number | null = null;
  private pickedNow(): Set<number> { return this.doc.activeId === this.pickedFor ? this.picked : new Set(); }

  /**
   * The layer a Shift+click measures from, kept apart from the active one:
   * Ctrl+click moves the anchor, Shift+click extends from it (Photoshop).
   */
  private anchorId: number | null = null;

  /** The active layer and every other selected one that still exists, bottom first. */
  selectedLayers(): Layer[] {
    const ids = new Set(this.pickedNow());
    if (this.doc.activeId !== null) ids.add(this.doc.activeId);
    return this.doc.layers.filter((l) => ids.has(l.id));
  }

  /**
   * The layers a command acts on: the selection, bottom first, with the
   * contents of a selected group left out (the group carries them). Every
   * command reads this instead of activeLayer(), so what it touches is what
   * the panel shows highlighted.
   */
  layerTargets(): Layer[] {
    const selected = this.selectedLayers();
    if (selected.length <= 1) return selected;
    const ids = new Set(selected.map((l) => l.id));
    return selected.filter((l) => !ancestorsOf(this.doc, l).some((g) => ids.has(g.id)));
  }

  /** The same set, named for the operations that reorder whole top-level units. */
  topLevelTargets(): Layer[] {
    return this.layerTargets();
  }

  isSelected(id: number): boolean {
    return id === this.doc.activeId || this.pickedNow().has(id);
  }

  /** Ctrl+click: add `id` to the selection (it becomes active), or take it out. */
  toggleSelected(id: number): void {
    if (!this.layerById(id)) return;
    if (this.doc.activeId !== this.pickedFor) this.picked.clear();
    if (this.isSelected(id)) {
      if (id !== this.doc.activeId) this.picked.delete(id);
      else {
        // Deselecting the active layer hands "active" to another selected one; the last one stays.
        const other = [...this.picked].find((p) => this.layerById(p));
        if (other === undefined) return;
        this.picked.delete(other);
        this.doc.activeId = other;
      }
    } else {
      if (this.doc.activeId !== null) this.picked.add(this.doc.activeId);
      this.doc.activeId = id;
    }
    this.pickedFor = this.doc.activeId;
    this.anchorId = id;
    this.emit('selection');
  }

  /** Deselect Layers (Photoshop's Select menu): no layer active, none picked. */
  deselectLayers(): void {
    if (this.doc.activeId === null && !this.pickedNow().size) return;
    this.doc.activeId = null;
    this.picked.clear();
    this.pickedFor = null;
    this.anchorId = null;
    this.emit('selection');
  }

  /** Select exactly these layers, the topmost one active (a rubber band on the canvas). */
  selectLayers(ids: Iterable<number>): void {
    const set = new Set(ids);
    const layers = this.doc.layers.filter((l) => set.has(l.id));
    if (!layers.length) { this.deselectLayers(); return; }
    const top = layers[layers.length - 1]!;
    this.picked.clear();
    for (const l of layers) if (l !== top) this.picked.add(l.id);
    this.doc.activeId = top.id;
    this.pickedFor = top.id;
    this.anchorId = top.id;
    this.emit('selection');
  }

  /** Select All Layers: every layer, with the topmost one active. */
  selectAllLayers(): void {
    const layers = this.doc.layers;
    if (!layers.length) return;
    const top = layers[layers.length - 1]!;
    this.picked.clear();
    for (const l of layers) if (l !== top) this.picked.add(l.id);
    this.doc.activeId = top.id;
    this.pickedFor = top.id;
    this.anchorId = top.id;
    this.emit('selection');
  }

  /**
   * Why Reverse Layer Order cannot run, or null. Targets in different groups
   * would trade array slots while keeping their parents, which shuffles each
   * group by accident: Photoshop asks for siblings too.
   */
  reverseBlocker(): string | null {
    const targets = this.layerTargets();
    if (targets.length < 2) return 'Select two or more layers to reverse.';
    const parent = parentOf(targets[0]!);
    if (targets.some((l) => parentOf(l) !== parent)) return 'Reverse Layer Order needs layers in the same group.';
    return null;
  }

  /** Reverse Layer Order: the targets swap ends among the positions they hold. */
  reverseSelected(): void {
    const targets = this.layerTargets();
    if (this.reverseBlocker()) return;
    const positions = targets.map((l) => this.doc.layers.indexOf(l));
    const reversed = [...targets].reverse();
    positions.forEach((at, i) => { this.doc.layers[at] = reversed[i]!; });
    this.emit();
  }

  /**
   * Shift+click: every row from the anchor to `id`. The anchor is where the
   * last Ctrl+click or plain click landed, not the active layer, so clicking
   * A, Ctrl+clicking C and Shift+clicking B selects C..B.
   */
  selectRange(id: number): void {
    const rows = panelRows(this.doc).map((r) => r.layer.id);
    const from = this.anchorId ?? this.doc.activeId;
    const a = from === null ? -1 : rows.indexOf(from);
    const b = rows.indexOf(id);
    if (b < 0) return;
    this.picked.clear();
    if (a >= 0) for (let i = Math.min(a, b); i <= Math.max(a, b); i++) this.picked.add(rows[i]!);
    this.picked.delete(id);
    this.doc.activeId = id;
    this.pickedFor = id;
    this.emit('selection');
  }

  /** Replace the whole document, as a project load does. */
  load(doc: DocState): void {
    this.loadNotebook({ pages: [doc], active: 0 });
  }

  /** Replace the entire notebook, ensuring layer IDs are globally unique across pages. */
  loadNotebook(nb: Notebook): void {
    const pages = nb.pages.length ? [...nb.pages] : [{ width: 1080, height: 1080, matte: '#000000', layers: [], activeId: null }];
    const active = Math.max(0, Math.min(pages.length - 1, nb.active | 0));
    const usedIds = new Set<number>();
    let maxId = 0;
    for (const p of pages) for (const l of p.layers) maxId = Math.max(maxId, l.id);
    this.reserveIds(maxId);
    for (const p of pages) {
      const remap = new Map<number, number>();
      for (const l of p.layers) {
        if (usedIds.has(l.id)) remap.set(l.id, this.nextId++);
        else usedIds.add(l.id);
      }
      if (remap.size) {
        for (const l of p.layers) {
          l.id = remap.get(l.id) ?? l.id;
          if (l.parent != null && remap.has(l.parent)) l.parent = remap.get(l.parent)!;
        }
        if (p.activeId != null && remap.has(p.activeId)) p.activeId = remap.get(p.activeId)!;
      }
      this.fixOrphans(p);
      for (const l of p.layers) { attachSurface(l); this.settleInDoc(p, l); }
    }
    this.clearPageSelectionState();
    this.nextTopicId = 1;
    this.nextPageId = 1;
    const topics = (nb.topics ?? []).map((t) => ({ ...t }));
    for (const t of topics) {
      const m = /^t(\d+)$/.exec(t.id);
      if (m) this.nextTopicId = Math.max(this.nextTopicId, Number(m[1]) + 1);
    }
    this.notebook = { pages, active, topics };
    this.syncTopicOrder();
    this.emit('page');
  }

  // -------------------------------------------------------------- selection

  /*
   * Selection notifications are tagged separately from document edits. The
   * layer panel can then update only the old and new selected rows rather than
   * rebuilding signatures for every layer in a large project.
   */

  /** Fold a mask into the selection, in document space. */
  setSelection(source: MaskSource | TiledSurface, op: SelectionOp, opts: { hardEdge?: boolean; feather?: number } = {}): void {
    this.selection.apply(source, op, this.doc, opts);
  }

  clearSelection(): void {
    this.selection.clear();
  }

  invertSelection(): void {
    this.selection.invert(this.doc);
  }

  featherSelection(radius: number): void {
    this.selection.feather(radius, this.doc);
  }

  selectionBounds(): SelectionBounds | null {
    return this.selection.bounds();
  }

  /**
   * Turn the selection into the layer's mask.
   *
   * A mask is sized to its layer, so this is the one place the two spaces meet:
   * the selection is a document-space rectangle and the layer may be a small
   * image sitting somewhere inside it.
   *
   * An existing mask is replaced rather than merged with. "Mask this selection"
   * has to mean the same thing whether or not the layer has been masked before,
   * and merging would make the result depend on history nobody can see.
   */
  selectionToMask(layer: Layer): boolean {
    if (this.targetLockReason(layer, 'mask')) return false;
    if (this.selection.tiled) {
      // A group's mask is document-sized; a tiled document's cannot be one canvas. Not ported.
      if (layer.kind === 'group') return false;
      this.tiledSelectionEdit(layer, 'mask');
      return true;
    }
    const sel = this.selection.mask;
    if (!sel) return false;
    if (layer.kind === 'group') {
      // Document space is the group's mask space.
      layer.x = 0; layer.y = 0; layer.scaleX = 1; layer.scaleY = 1; layer.rotation = 0;
      layer.mask = copyCanvas(sel);
      layer.maskEnabled = true;
      this.emit();
      return true;
    }
    this.materialize(layer);
    layer.mask = maskToLayerSpace(sel, layer, this.doc);
    layer.maskEnabled = true;
    this.emit();
    return true;
  }

  /** Take the selected pixels out of a layer, into its own history step. */
  cutSelection(layer: Layer): boolean {
    if (this.lockReason(layer, 'pixels') || isLocked(this.doc, layer, 'transparency')) return false;
    // Tiled selection, or a layer no canvas can hold: tile by tile.
    if (layer.surface && (this.selection.tiled || this.selection.mask && Math.max(layer.surface.width, layer.surface.height) > 16384)) { this.tiledSelectionEdit(layer, 'cut'); return true; }
    if (!layer.surface && this.selection.tiled && Math.max(this.doc.width, this.doc.height) <= 16384) {
      const doc = this.doc, tiles = this.selection.ready();
      this.selectionEdits = this.selectionEdits.then(async () => {
        const st = await tiles;
        if (!st || this.doc !== doc || !this.layers.includes(layer)) return;
        await st.ready();
        this.materialize(layer);
        this.detach(layer);
        clearLayerSelection(layer, st.materialize(), doc);
        this.emit();
      }).catch((error) => console.error('tiled selection cut failed', error));
      return true;
    }
    const sel = this.selection.mask;
    if (!sel) return false;
    this.materialize(layer);
    this.detach(layer);
    clearLayerSelection(layer, sel, this.doc);
    this.emit();
    return true;
  }

  /** Settles when the last tiled selection edit has been installed (or dropped as stale). */
  selectionEdits: Promise<void> = Promise.resolve();

  /**
   * A tiled selection applied to a layer without a layer-sized canvas: `cut`
   * takes the selected pixels out (`clearLayerSelection` per tile), `mask`
   * makes the selection the layer's mask (`maskToLayerSpace` per tile). The
   * caller has already pushed history; the result is installed when it is
   * ready, unless the layer changed meanwhile.
   */
  private tiledSelectionEdit(layer: Layer, kind: 'cut' | 'mask'): void {
    const doc = this.doc, place = placementOf(layer);
    const source = kind === 'cut' ? layer.surface! : null;
    const before = kind === 'cut' ? layer.surface : layer.maskSurface;
    const canvasSel = this.selection.mask;
    const tiles = this.selection.tiled ? this.selection.ready() : Promise.resolve(null);
    this.selectionEdits = this.selectionEdits.then(async () => {
      const sel = (await tiles) ?? canvasSel;
      const width = source?.width ?? layer.surface?.width ?? layer.canvas.width, height = source?.height ?? layer.surface?.height ?? layer.canvas.height;
      // A new surface, not `clone()`: a clone shares the source's raster cache,
      // which tiles replaced below would not invalidate.
      const out = new TiledSurface(width, height, source?.fill ?? 0);
      if (source) { source.flushRaster(); out.tiles = new Map(source.tiles); }
      if (sel) {
        const selection = { mask: sel, layer: place, doc };
        const area = selectionArea(selection, width, height) ?? rect(0, 0, 0, 0);
        const cols = out.cols;
        for (let ty = Math.max(0, Math.floor(area.y / TILE)); ty < Math.min(Math.ceil(height / TILE), Math.ceil((area.y + area.h) / TILE)); ty++)
          for (let tx = Math.max(0, Math.floor(area.x / TILE)); tx < Math.min(cols, Math.ceil((area.x + area.w) / TILE)); tx++) {
            const x = tx * TILE, y = ty * TILE, w = Math.min(TILE, width - x), h = Math.min(TILE, height - y), index = ty * cols + tx;
            const mask = await maskTile(selection, x, y, w, h);
            if (kind === 'mask') { out.tiles.set(index, makeTile(w, h, { hot: await createImageBitmap(mask) })); continue; }
            const old = out.tiles.get(index);
            if (!old && !source!.fill) continue;
            const canvas = newCanvas(w, h), c = ctx2d(canvas);
            if (old) {
              const release = pinTile(old);
              try {
                if (old.solid !== undefined) { if (old.solid) { c.fillStyle = rgba(old.solid); c.fillRect(0, 0, w, h); } }
                else { await ensureHot(old, false); if (old.hot) c.drawImage(old.hot, 0, 0); }
              } finally { release(); }
            } else if (source!.fill) {
              c.fillStyle = rgba(source!.fill);
              c.fillRect(0, 0, w, h);
            }
            c.globalCompositeOperation = 'destination-out';
            c.drawImage(mask, 0, 0);
            out.tiles.set(index, makeTile(w, h, { hot: await createImageBitmap(canvas) }));
          }
      }
      out.tilesVersion++;
      markDirty(out.identity, rect(0, 0, width, height));
      const current = kind === 'cut' ? layer.surface : layer.maskSurface;
      if (this.doc !== doc || !this.layers.includes(layer) || current !== before) return;
      if (kind === 'cut') layer.surface = out;
      else if (layer.surface) { layer.maskSurface = out; layer.maskEnabled = true; }
      else { await out.ready(); layer.mask = out.materialize(); layer.maskEnabled = true; }
      this.emit();
    }).catch((error) => console.error('tiled selection edit failed', error));
  }
}
