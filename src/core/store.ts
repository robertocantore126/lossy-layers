import { boundsOf, docToLayer, drawPlaced, layerToDoc, placementOf, rotationOf, scaleXOf, scaleYOf } from './transform';
import { attachSurface, rasterRef, maskRef, snapshotLayer } from './tiles/layer';
import { TiledSurface } from './tiles/surface';
import { flag } from './flags';
import { inIdle } from './idle';
import { notebookCanvases as collectNotebookCanvases } from './memory';
import type { BlendMode, CropFrame, DocState, EditTarget, Layer, LayerKind, Notebook } from './types';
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
type Listener = (reason?: StoreChangeReason) => void;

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
    pages: [{ width: 1080, height: 1080, matte: '#000000', layers: [], activeId: null }],
    active: 0,
  };

  /** Default background fill used when adding new pages to this notebook. */
  private pageFill: string | null = null;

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

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(reason?: StoreChangeReason): void {
    for (const fn of this.listeners) fn(reason);
  }

  // ---------------------------------------------------------------- queries

  get layers(): Layer[] {
    return this.doc.layers;
  }

  activeLayer(): Layer | null {
    return this.doc.layers.find((l) => l.id === this.doc.activeId) ?? null;
  }

  activeIndex(): number {
    return this.doc.layers.findIndex((l) => l.id === this.doc.activeId);
  }

  layerById(id: number): Layer | null {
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
    pixels: (l) => this.canvasId(rasterRef(l)),
    mask: (l) => this.canvasId(maskRef(l)),
    styles: (l) => this.styleId(l.styles),
  };

  pageRevision(d: DocState): string {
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
    const s = l.surface;
    if (!s || (l.kind !== 'paint' && l.kind !== 'image')) return;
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
    l.surface = s.extended(left, top, w, h);
    if (l.maskSurface?.width === s.width && l.maskSurface.height === s.height) l.maskSurface = l.maskSurface.extended(left, top, w, h);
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
    this.doc.activeId = next?.id ?? this.doc.layers[this.doc.layers.length - 1]?.id ?? null;
    this.picked.clear();
    this.emit();
  }

  /** Ctrl+Shift+G: the group's contents move up a level and the group goes. */
  /** What ungrouping `g` drops without asking, in words (empty when nothing). */
  ungroupLosses(g: Layer): string[] {
    const lost: string[] = [];
    if (g.opacity < 1) lost.push(`its opacity (${Math.round(g.opacity * 100)}%)`);
    if (g.mask) lost.push('its mask');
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

  private makeBlankPage(width: number, height: number, matte: string, fill: string | null): DocState {
    const w = Math.max(1, Math.min(flag('tiles') ? 32767 : MAX_DOC, Math.round(width)));
    const h = Math.max(1, Math.min(flag('tiles') ? 32767 : MAX_DOC, Math.round(height)));
    const page: DocState = { width: w, height: h, matte, layers: [], activeId: null };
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
      // A filled background has real pixels, so it has to exist for real.
      const filled = newCanvas(w, h);
      const c = ctx2d(filled);
      c.fillStyle = fill;
      c.fillRect(0, 0, w, h);
      bg.canvas = filled;
      this.touchPixels(bg.canvas);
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
    this.notebook = {
      pages: [this.makeBlankPage(width, height, matte, fill)],
      active: 0,
    };
    this.emit('page');
  }

  /** Switch the active page of the notebook without discarding other pages. */
  setActivePage(index: number): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= this.notebook.pages.length) return false;
    if (index === this.notebook.active) return false;
    this.clearPageSelectionState();
    this.notebook.active = index;
    this.emit('page');
    return true;
  }

  /** Append or insert a blank page matching the current sheet dimensions. */
  addPage(afterIndex?: number, opts?: { width?: number; height?: number; matte?: string; fill?: string | null }): DocState {
    const base = this.notebook.pages[afterIndex ?? this.notebook.active] ?? this.doc;
    const width = opts?.width ?? base.width;
    const height = opts?.height ?? base.height;
    const matte = opts?.matte ?? base.matte;
    const fill = opts?.fill !== undefined ? opts.fill : this.pageFill;
    const page = this.makeBlankPage(width, height, matte, fill);
    const insertAt = Math.max(0, Math.min(this.notebook.pages.length, (afterIndex ?? this.notebook.pages.length - 1) + 1));
    this.notebook.pages.splice(insertAt, 0, page);
    this.notebook.active = insertAt;
    this.clearPageSelectionState();
    this.emit('page');
    return page;
  }

  /** Clone `index` with fresh globally unique layer IDs and insert it after `index`. */
  duplicatePage(index = this.notebook.active): DocState | null {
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
    const copy: DocState = {
      width: src.width,
      height: src.height,
      matte: src.matte,
      layers,
      activeId: src.activeId != null ? (idMap.get(src.activeId) ?? null) : null,
      annotations: (src.annotations ?? []).map((a) => ({ ...a })),
      ...(src.globalLight ? { globalLight: { ...src.globalLight } } : {}),
      ...(src.crunch !== undefined ? { crunch: src.crunch } : {}),
    };
    const insertAt = index + 1;
    this.notebook.pages.splice(insertAt, 0, copy);
    this.notebook.active = insertAt;
    this.clearPageSelectionState();
    this.emit('page');
    return copy;
  }

  /** Remove page `index` if more than one page exists. */
  deletePage(index = this.notebook.active): boolean {
    if (this.notebook.pages.length <= 1) return false;
    if (!Number.isInteger(index) || index < 0 || index >= this.notebook.pages.length) return false;
    this.notebook.pages.splice(index, 1);
    if (index < this.notebook.active) this.notebook.active--;
    else this.notebook.active = Math.min(this.notebook.active, this.notebook.pages.length - 1);
    this.clearPageSelectionState();
    this.emit('page');
    return true;
  }

  /** Reorder a page from `from` to `to`, keeping the active page selection accurate. */
  movePage(from: number, to: number): boolean {
    const len = this.notebook.pages.length;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= len || to < 0 || to >= len || from === to) {
      return false;
    }
    const [page] = this.notebook.pages.splice(from, 1);
    this.notebook.pages.splice(to, 0, page!);
    const active = this.notebook.active;
    if (active === from) this.notebook.active = to;
    else if (from < active && to >= active) this.notebook.active = active - 1;
    else if (from > active && to <= active) this.notebook.active = active + 1;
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

    this.doc.width = width;
    this.doc.height = height;
    for (const l of this.doc.layers) {
      l.x -= dx;
      l.y -= dy;
    }
    if (this.doc.annotations) this.doc.annotations = this.doc.annotations.map(a => ({ ...a, x: a.x - dx, y: a.y - dy }));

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
      const m = newCanvas(this.doc.width, this.doc.height);
      ctx2d(m).fillStyle = '#ffffff'; ctx2d(m).fillRect(0, 0, m.width, m.height);
      l.x = 0; l.y = 0; l.scaleX = 1; l.scaleY = 1; l.rotation = 0;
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
    if (!l.mask) return;
    this.detachMask(l);
    const m = l.mask!;
    const c = ctx2d(m);
    const img = c.getImageData(0, 0, m.width, m.height);
    const d = img.data;
    for (let i = 3; i < d.length; i += 4) d[i] = 255 - d[i]!;
    c.putImageData(img, 0, 0);
    this.emit();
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
    if (!l.mask) return;
    this.detachMask(l);
    const c = ctx2d(l.mask!);
    c.save();
    c.globalCompositeOperation = white ? 'source-over' : 'destination-out';
    c.fillStyle = '#ffffff';
    c.fillRect(0, 0, l.mask!.width, l.mask!.height);
    c.restore();
    this.emit();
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
    this.notebook = { pages, active };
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
