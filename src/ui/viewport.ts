import { flag } from '../core/flags';
import { intersect, rect, type Rect } from '../core/rect';
import { trackCanvas } from '../core/memory';
import { ctx2d, resizeCanvas } from '../core/canvas';
import { strokeOffloaded, type StrokeSample } from '../core/brush';
import type { PointerMods } from '../core/types';
import { el } from './controls';
import { PAGE_TILE, pageTileRect, tileLevelFor, type PageTileWant } from './pagePreviews';
import { SelectionOverlay, type SelectionChrome } from './selectionOverlay';
import { ScreenRecorder } from './screenRecorder';
import { RedrawOverlay } from './redrawOverlay';
import { InkAheadOverlay, type InkStamp } from './inkOverlay';
import { Ruler } from './rulers';
import { ViewCamera, type ViewState } from '../core/view';

export type ViewMode = 'clean' | 'compressed';
export type Zoom = 'fit' | number;
export type WheelMode = 'pan' | 'zoom';

/** Document-space vertical gap between stacked pages in notebook view. */
export const PAGE_GAP = 48;

export interface PageRect {
  index: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ViewportHandlers {
  onDown(p: StrokeSample, mods: PointerMods): void;
  /** `between`: a coalesced sample before the event's own position, for the stroke only. */
  onMove(p: StrokeSample, mods: PointerMods, between?: boolean): void;
  onUp(p: StrokeSample, mods: PointerMods): void;
  /** Lost input must cancel the draft rather than committing at an arbitrary point. */
  onCancel?(): void;
  isHand?(): boolean;
  /** Whether the tool wants every pen sample between frames (strokes), not only the last. */
  wantsAllSamples?(): boolean;
  /** Movement with no button held. Only the selection tool wants it. */
  onHover(p: StrokeSample, mods: PointerMods): void;
  onLeave(): void;
  onOutsideCanvas?(): void;
  /**
   * Whether the tool takes a press that lands beside the document: handles and
   * crop frames reach past its edge. Otherwise such a press is `onOutsideCanvas`.
   */
  acceptsOutside?(): boolean;
  /** True when the active tool explicitly claims an outside-document point (e.g. a handle over an adjacent page). */
  claimsOutsidePoint?(p: StrokeSample): boolean;
  /** A right-click on the canvas; true when the tool showed a menu of its own. */
  onContext?(p: StrokeSample, clientX: number, clientY: number): boolean;
  /**
   * The right button pressed on the document: true claims the drag, whose
   * moves and release then come to `onSecondaryMove` and `onSecondaryUp`.
   * The browser's `contextmenu` still follows the release, to `onContext`.
   */
  onSecondaryDown?(p: StrokeSample, clientX: number, clientY: number): boolean;
  onSecondaryMove?(p: StrokeSample, clientX: number, clientY: number): void;
  onSecondaryUp?(p: StrokeSample, clientX: number, clientY: number): void;
  /** A double-click on the canvas; true when it was used (a text box opened for editing). */
  onDoubleClick?(p: StrokeSample): boolean;
  /** Called when the user clicks on an inactive stacked page. */
  onPageSelect?(index: number): void;
  /** Called when the user clicks the "+ Add Page" button below the stack. */
  onAddPage?(): void;
  /** Provides a preview canvas & revision key for an inactive stacked page. */
  onNeedPagePreview?(index: number, displayScale: number): { canvas: HTMLCanvasElement; key: string; ready: boolean } | null;
  /** A cached tile of an inactive page at `level` (see pagePreviews.ts), or null. */
  onNeedPageTile?(index: number, level: number, col: number, row: number): HTMLCanvasElement | null;
  /** The tiles the view is missing, most wanted first; replaces the previous list. */
  onWantPageTiles?(list: PageTileWant[]): void;
  /** Called when the set of stacked pages visible near the viewport changes. */
  onVisiblePagesChanged?(range: { first: number; last: number; center: number }): void;
  /** Called when the user scrolls, pans, or zooms the viewport camera. */
  onUserScroll?(): void;
}

/** An inactive page in the stacked view: its whole-page picture, and the sharp tiles laid over it. */
interface PreviewEntry { canvas: HTMLCanvasElement; key: string; tiles?: HTMLDivElement }

function dropPreview(entry: PreviewEntry): void {
  entry.canvas.width = 0;
  entry.canvas.height = 0;
  entry.canvas.remove();
  // The tile canvases belong to the page-preview cache: only taken off screen.
  entry.tiles?.remove();
}

function modsOf(ev: PointerEvent): PointerMods {
  return { shift: ev.shiftKey, alt: ev.altKey, meta: ev.metaKey, ctrl: ev.ctrlKey };
}

function snapPx(v: number, dpr: number): number {
  return Math.round(v * dpr) / dpr;
}

/**
 * The two canvases and everything about turning a pointer event into a point
 * in document space.
 *
 * Both canvases accept strokes. The compressed one only differs from the clean
 * one by the crunch geometry, which is pure scaling, so mapping back is
 * a division and drawing on the compressed view is exact rather than an
 * approximation.
 *
 * Each canvas also carries a selection overlay in the same wrapper, so the ants
 * scale with the document and the document's own pixels never have to know the
 * marquee exists.
 */
export class Viewport {
  readonly root: HTMLElement;
  readonly clean: HTMLCanvasElement;
  readonly compressed: HTMLCanvasElement;

  private figClean: HTMLElement;
  private figCompressed: HTMLElement;
  private canvasesEl: HTMLElement;
  private cleanDim: HTMLElement;
  private compressedDim: HTMLElement;
  private noteEl: HTMLElement;
  private cleanOverlay: SelectionOverlay;
  private compressedOverlay: SelectionOverlay;
  private rulerTop: Ruler;
  private rulerLeft: Ruler;
  private geometryListeners: (() => void)[] = [];

  private zoom: Zoom = 'fit';
  private camera = new ViewCamera();
  private wheelMode: WheelMode = 'pan';
  /** Wheel deltas are CSS pixels and are combined once per animation frame. */
  private wheel = { x: 0, y: 0, frame: 0 };
  private spaceDown = false;
  private pan: { id: number; x: number; y: number } | null = null;
  private docW = 1;
  private docH = 1;
  private pageLayout: PageRect[] = [{ index: 0, left: 0, top: 0, width: 1, height: 1 }];
  private activePage = 0;
  private notebookMode = false;
  private cleanPreviews = new Map<number, PreviewEntry>();
  private compressedPreviews = new Map<number, PreviewEntry>();
  private addPageBtn: HTMLButtonElement;
  private textOverlayHost: HTMLElement;
  private findHighlightEl: HTMLElement;
  private findHighlightBox: { x: number; y: number; width: number; height: number } | null = null;
  private mistakeHighlightsHost: HTMLElement;
  private mistakeHighlightBoxes: { x: number; y: number; width: number; height: number }[] = [];
  private lastVisibleRange: { first: number; last: number; center: number } | null = null;
  private dragging: HTMLCanvasElement | null = null;
  private dragPointer: number | null = null;
  /** Where the held pointer last was, for a drag the browser ends without a pointerup. */
  private lastSample: { p: StrokeSample; mods: ReturnType<typeof modsOf> } | null = null;
  /** Last pointer position in document coordinates (hover, drag, or wheel zoom), for pointer-outward sharpening. */
  readonly inkOverlay = new InkAheadOverlay();
  private lastPredicted: { x: number; y: number }[] = [];
  get predictedDocPoints(): readonly { x: number; y: number }[] { return this.lastPredicted; }
  /** Push real + predicted ink-ahead stamps onto the desynchronized overlay. */
  pushInkAhead(real: readonly InkStamp[], predicted: readonly InkStamp[] = []): void {
    this.inkOverlay.push(real, predicted);
  }
  private lastPointerDoc: { x: number; y: number } | null = null;
  get pointerDoc(): { x: number; y: number } | null { return this.lastPointerDoc; }
  private touches = new Map<number, { x: number; y: number }>();
  /** What the overlay should draw. Supplied by the app, in document space. */
  private selectionSource: (() => SelectionChrome | null) | null = null;

  constructor(private handlers: ViewportHandlers) {
    try { if (localStorage.getItem('lossy-layers.view.wheel-mode') === 'zoom') this.wheelMode = 'zoom'; } catch { /* Storage can be unavailable in embedded/private contexts. */ }
    this.clean = trackCanvas(el('canvas'), 'viewport');
    this.clean.id = 'clean-canvas';
    this.compressed = trackCanvas(el('canvas'), 'viewport');
    this.compressed.id = 'compressed-canvas';

    this.cleanDim = el('span', 'sign mono');
    this.compressedDim = el('span', 'sign mono');

    this.cleanOverlay = new SelectionOverlay();
    this.compressedOverlay = new SelectionOverlay();

    this.addPageBtn = el('button', 'btn add-page-btn', '+ Add Page');
    this.addPageBtn.type = 'button';
    this.addPageBtn.hidden = true;
    this.addPageBtn.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    this.addPageBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.handlers.onAddPage?.();
    });

    this.textOverlayHost = el('div', 'text-overlay-host');
    this.findHighlightEl = el('div', 'find-highlight-box');
    this.findHighlightEl.hidden = true;
    this.mistakeHighlightsHost = el('div', 'mistake-highlights-host');

    this.figClean = this.buildFigure('Clean — you work here', this.cleanDim, this.clean, this.cleanOverlay, true);
    this.figCompressed = this.buildFigure('Compressed — live', this.compressedDim, this.compressed, this.compressedOverlay, false);

    this.canvasesEl = el('div', 'canvases');
    this.canvasesEl.append(this.figClean, this.figCompressed);

    // Boxes over every area just redrawn, when View › Show Redraw Regions is on.
    const cleanHolder = (): HTMLElement | null => (this.figClean.hidden ? null : this.clean.closest<HTMLElement>('.holder'));
    const redraws = new RedrawOverlay(cleanHolder, () => {
      const holder = cleanHolder(), wrap = this.clean.parentElement;
      if (!holder || !wrap) return null;
      const hb = holder.getBoundingClientRect(), wb = wrap.getBoundingClientRect();
      return { left: wb.left - hb.left, top: wb.top - hb.top, k: this.docScale(), w: this.docW, h: this.docH };
    });
    // What the clean view shows, stacked as on screen, into the trace.
    new ScreenRecorder(
      cleanHolder,
      () => [{ name: 'clean', canvas: this.clean }, { name: 'engine', canvas: this.engineCanvas }, { name: 'lift', canvas: this.liftCanvas }, { name: 'redraws', canvas: redraws.canvas.isConnected ? redraws.canvas : null }]
        .filter((x): x is { name: string; canvas: HTMLCanvasElement } => !!x.canvas),
      () => ({ engineSerial: this.engineSerial, liftSerial: this.liftSerial }),
    );

    this.noteEl = el('p', 'note');

    // Rulers read the document's live screen rectangle, so they are right at
    // any zoom and scroll position without knowing how the holders are laid out.
    this.rulerTop = new Ruler(false, () => this.displayed());
    this.rulerLeft = new Ruler(true, () => this.displayed());
    const corner = el('div', 'ruler-corner');
    const topWrap = el('div', 'ruler-top');
    topWrap.appendChild(this.rulerTop.canvas);
    const leftWrap = el('div', 'ruler-left');
    leftWrap.appendChild(this.rulerLeft.canvas);

    this.root = el('div', 'viewport');
    this.root.append(corner, topWrap, leftWrap, this.canvasesEl);
    this.root.addEventListener('pointerdown', (ev) => {
      const target = ev.target;
      if (ev.button !== 0 || this.dragging || !(target instanceof Element)) return;
      if (this.spaceDown || this.pan) return;
      // The view itself decides about presses beside the document; see `attach`.
      if (target.closest('.holder, button, input, select, textarea, a')) return;
      this.handlers.onOutsideCanvas?.();
    });
    new ResizeObserver(() => this.redrawRulers()).observe(this.root);

    // Each overlay is told the document size of the canvas it sits on, because
    // a crunch that resizes has its own geometry and the selection still has to
    // land on the same pixels.
    this.cleanOverlay.setSource(() => this.chromeFor());
    this.compressedOverlay.setSource(() => this.chromeFor());

    this.attach(this.clean);
    this.attach(this.compressed);
    this.installPan();
    this.setMode('clean');
    new ResizeObserver(() => this.applyZoom()).observe(this.canvasesEl);
  }

  get note(): HTMLElement {
    return this.noteEl;
  }

  /** Where the selection chrome comes from. Set once, by the app. */
  setSelectionSource(fn: () => SelectionChrome | null): void {
    this.selectionSource = fn;
  }

  /** Set the canvas hover cursor (null reverts to the default CSS cursor). */
  setCursor(cursor: string | null): void {
    if (cursor) this.root.style.setProperty('--canvas-cursor', cursor);
    else this.root.style.removeProperty('--canvas-cursor');
  }

  /** CSS pixels per document pixel, shared by both panes and all tool hit-tests. */
  docScale(): number {
    return this.camera.value.zoom;
  }

  get viewState(): ViewState { return this.camera.value; }

  get wheelBehavior(): WheelMode { return this.wheelMode; }

  setWheelBehavior(mode: WheelMode): void {
    this.flushWheel();
    this.wheelMode = mode;
    try { localStorage.setItem('lossy-layers.view.wheel-mode', mode); } catch { /* Still works for this session. */ }
  }

  /** Space+arrows is view-only; unmodified arrows remain available to Move. */
  handlePanKey(ev: KeyboardEvent): boolean {
    if (!this.spaceDown || ev.ctrlKey || ev.metaKey || ev.altKey) return false;
    const directions: Record<string, [number, number]> = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
    const direction = directions[ev.key];
    if (!direction) return false;
    const n = ev.shiftKey ? 160 : 40;
    this.camera.pan(direction[0] * n, direction[1] * n);
    this.applyZoom();
    return true;
  }

  private holder(): HTMLElement { return this.activeCanvas().closest<HTMLElement>('.holder')!; }

  /** Whether the viewport is displaying a vertical stack of pages (notebook mode or 2+ pages). */
  isStacked(): boolean {
    return this.notebookMode || this.pageLayout.length > 1;
  }

  /** Offset of the active page in notebook coordinates. */
  private activeOffset(): { x: number; y: number } {
    const r = this.pageLayout[this.activePage];
    return r ? { x: r.left, y: r.top } : { x: 0, y: 0 };
  }

  /** Update the page stack geometry without resetting the user's camera. */
  setPages(pages: readonly { width: number; height: number }[], active: number, notebookMode: boolean): void {
    const list = pages.length ? pages : [{ width: this.docW, height: this.docH }];
    const maxW = Math.max(...list.map((p) => p.width), 1);
    let top = 0;
    this.pageLayout = list.map((p, index) => {
      const r: PageRect = { index, left: Math.round((maxW - p.width) / 2), top, width: p.width, height: p.height };
      top += p.height + PAGE_GAP;
      return r;
    });
    this.activePage = Math.max(0, Math.min(this.pageLayout.length - 1, active));
    this.notebookMode = notebookMode;
    const cur = this.pageLayout[this.activePage]!;
    // A sheet of a new size is centred, as showClean does for a new document:
    // this runs before the first frame, so showClean no longer sees the change
    // and the camera stayed on the sheet's top-left corner.
    if (cur.width !== this.docW || cur.height !== this.docH) {
      this.flushWheel();
      this.camera.setCenter(cur.left + cur.width / 2, cur.top + cur.height / 2);
    }
    this.docW = cur.width;
    this.docH = cur.height;
    this.root.classList.toggle('stacked-view', this.isStacked());
    this.applyZoom();
  }

  /** Invalidate cached preview DOM canvases when page contents change. */
  invalidatePagePreviews(): void {
    for (const entry of this.cleanPreviews.values()) entry.key = '';
    for (const entry of this.compressedPreviews.values()) entry.key = '';
    this.applyZoom();
  }

  /** Repaint visible preview canvases (e.g., when an async preview finishes). */
  refreshPagePreviews(): void {
    this.applyZoom();
  }

  /** Repaint visible preview canvases without running a full zoom/layout pass. */
  refreshPreviewCanvasesOnly(): void {
    const scale = this.docScale();
    for (const cv of [this.clean, this.compressed]) {
      const holder = cv.closest<HTMLElement>('.holder');
      if (!holder || holder.closest('figure')?.hidden) continue;
      const map = cv === this.clean ? this.cleanPreviews : this.compressedPreviews;
      this.syncPreviewCanvases(holder, map, holder.clientWidth, holder.clientHeight, scale);
    }
  }

  /** Center camera on document coordinates `(docX, docY)` of page `pageIndex`. */
  centerOnDocumentPoint(pageIndex: number, docX: number, docY: number): void {
    const cur = this.pageLayout[pageIndex];
    if (!cur) return;
    this.flushWheel();
    this.camera.setCenter(cur.left + docX, cur.top + docY);
    this.applyZoom();
  }

  /** Highlight a matched box on the active page, or null to clear. */
  setFindHighlight(box: { x: number; y: number; width: number; height: number } | null): void {
    this.findHighlightBox = box ? { ...box } : null;
    this.syncFindHighlight();
  }

  /** Highlight boxes on the active page linked to quiz mistakes. */
  setMistakeHighlights(boxes: readonly { x: number; y: number; width: number; height: number }[]): void {
    this.mistakeHighlightBoxes = boxes.map((b) => ({ ...b }));
    this.syncMistakeHighlights();
  }

  private syncMistakeHighlights(): void {
    if (!this.mistakeHighlightBoxes.length || this.figClean.hidden) {
      this.mistakeHighlightsHost.hidden = true;
      this.mistakeHighlightsHost.replaceChildren();
      return;
    }
    const scale = this.docScale();
    this.mistakeHighlightsHost.hidden = false;
    const nodes: HTMLElement[] = [];
    for (const b of this.mistakeHighlightBoxes) {
      const pos = this.documentToHolder(b.x, b.y);
      const box = el('div', 'mistake-highlight-box');
      box.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
      box.style.width = `${Math.max(8, b.width * scale)}px`;
      box.style.height = `${Math.max(8, b.height * scale)}px`;
      nodes.push(box);
    }
    this.mistakeHighlightsHost.replaceChildren(...nodes);
  }

  private syncFindHighlight(): void {
    this.syncMistakeHighlights();
    if (!this.findHighlightBox || this.figClean.hidden) {
      this.findHighlightEl.hidden = true;
      return;
    }
    const scale = this.docScale();
    const pos = this.documentToHolder(this.findHighlightBox.x, this.findHighlightBox.y);
    this.findHighlightEl.hidden = false;
    this.findHighlightEl.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
    this.findHighlightEl.style.width = `${Math.max(4, this.findHighlightBox.width * scale)}px`;
    this.findHighlightEl.style.height = `${Math.max(4, this.findHighlightBox.height * scale)}px`;
  }

  /** Pan vertically if the active page is currently outside the viewport. */
  ensureActivePageVisible(alwaysCenter = false): void {
    const cur = this.pageLayout[this.activePage];
    if (!cur) return;
    const holder = this.holder();
    if (!holder.clientWidth || !holder.clientHeight) return;
    const scale = this.docScale();
    const viewTopLeft = this.camera.toDocument(0, 0, holder.clientWidth, holder.clientHeight);
    const viewW = holder.clientWidth / scale;
    const viewH = holder.clientHeight / scale;
    const intersects = cur.left + cur.width > viewTopLeft.x && cur.left < viewTopLeft.x + viewW
      && cur.top + cur.height > viewTopLeft.y && cur.top < viewTopLeft.y + viewH;
    if (!alwaysCenter && intersects) return;
    const targetX = cur.left + cur.width / 2;
    const targetY = cur.height > viewH ? cur.top + Math.min(cur.height / 2, viewH / 2 - 20 / scale) : cur.top + cur.height / 2;
    this.camera.setCenter(targetX, targetY);
    this.applyZoom();
  }

  /** Mount or clear the on-canvas text editor overlay inside the clean holder. */
  setTextOverlay(node: HTMLElement | null): void {
    this.textOverlayHost.textContent = '';
    if (node) this.textOverlayHost.appendChild(node);
  }

  /** Client coordinates -> notebook coordinates (across all stacked pages). */
  screenToNotebook(clientX: number, clientY: number): { x: number; y: number } {
    const holder = this.holder(), r = holder.getBoundingClientRect();
    return this.camera.toDocument(clientX - r.left, clientY - r.top, holder.clientWidth, holder.clientHeight);
  }

  /** Page index containing notebook point `(x, y)`, or null. */
  pageAtNotebookPoint(x: number, y: number): number | null {
    for (const p of this.pageLayout) {
      if (x >= p.left && x < p.left + p.width && y >= p.top && y < p.top + p.height) return p.index;
    }
    return null;
  }

  /** The single mapping used by tools, irrespective of the codec bitmap size. */
  screenToDocument(clientX: number, clientY: number): { x: number; y: number } {
    const nb = this.screenToNotebook(clientX, clientY);
    const off = this.activeOffset();
    return { x: nb.x - off.x, y: nb.y - off.y };
  }

  documentToScreen(x: number, y: number): { x: number; y: number } {
    const holder = this.holder(), r = holder.getBoundingClientRect();
    const off = this.activeOffset();
    const p = this.camera.toViewport(x + off.x, y + off.y, holder.clientWidth, holder.clientHeight);
    return { x: r.left + p.x, y: r.top + p.y };
  }

  /** Active-page document coordinates -> CSS coordinates relative to the clean holder. */
  documentToHolder(x: number, y: number): { x: number; y: number } {
    const holder = this.clean.closest<HTMLElement>('.holder') ?? this.holder();
    const off = this.activeOffset();
    return this.camera.toViewport(x + off.x, y + off.y, holder.clientWidth, holder.clientHeight);
  }

  /**
   * Called after anything that moves or resizes the document on screen, so
   * whatever reads its geometry (the zoom readout) can follow.
   */
  onGeometry(fn: () => void): void {
    this.geometryListeners.push(fn);
  }

  /** The canvas on screen, its rectangle, and its size in document pixels. */
  private displayed(): { rect: DOMRect; docW: number; docH: number } | null {
    const clean = !this.figClean.hidden;
    const cv = clean ? this.clean : this.compressed;
    const box = cv.getBoundingClientRect();
    const holder = cv.closest<HTMLElement>('.holder')!, h = holder.getBoundingClientRect();
    const off = this.activeOffset();
    const p = this.camera.toViewport(off.x, off.y, holder.clientWidth, holder.clientHeight);
    const rect = (this.screenView && clean || this.cellRenderer && !clean) ? new DOMRect(h.left + p.x, h.top + p.y, this.docW * this.docScale(), this.docH * this.docScale()) : box;
    if (rect.width <= 0 || rect.height <= 0) return null;
    return { rect, docW: this.docW, docH: this.docH };
  }

  /** Redraw both rulers and tell the geometry listeners. No compositing. */
  redrawRulers(): void {
    this.rulerTop.draw();
    this.rulerLeft.draw();
    for (const fn of this.geometryListeners) fn();
  }

  /** Redraw the selection chrome. No compositing, no encoding. */
  requestSelectionDraw(): void {
    // Only the view on screen; `setMode` asks again for the one it shows.
    (this.figClean.hidden ? this.compressedOverlay : this.cleanOverlay).request();
  }

  private chromeFor(): SelectionChrome | null {
    const chrome = this.selectionSource?.() ?? null;
    if (!chrome) return null;
    // Every guide is in document coordinates, even when the codec downsizes
    // its bitmap. The display maps that logical document to either image.
    return { ...chrome, docWidth: this.docW, docHeight: this.docH };
  }

  private buildFigure(
    label: string,
    dim: HTMLElement,
    canvas: HTMLCanvasElement,
    overlay: SelectionOverlay,
    isClean: boolean,
  ): HTMLElement {
    const fig = el('figure');
    const cap = el('figcaption');
    cap.append(el('span', 'sign', label), dim);
    const holder = el('div', 'holder');
    const stack = el('div', 'page-stack');
    const wrap = el('div', 'canvas-wrap');
    wrap.append(canvas);
    // The overlay covers the whole view rather than the document's box, so
    // chrome reaching past the picture is not cut off; the camera places it.
    holder.append(stack, wrap, overlay.root);
    if (isClean) holder.append(this.mistakeHighlightsHost, this.findHighlightEl, this.textOverlayHost, this.addPageBtn, this.inkOverlay.canvas);
    overlay.setView(() => {
      const off = this.activeOffset();
      const p = this.camera.toViewport(off.x, off.y, holder.clientWidth, holder.clientHeight);
      return { x: p.x, y: p.y, scale: this.docScale() };
    });
    fig.append(cap, holder);
    return fig;
  }

  setMode(mode: ViewMode): void {
    this.flushWheel();
    this.figClean.hidden = mode === 'compressed';
    this.figCompressed.hidden = mode === 'clean';
    this.noteEl.textContent =
      mode === 'compressed'
        ? 'Working straight on the compressed view. Strokes still land in the layer underneath.'
        : 'The clean composite, before any encoding.';
    this.applyZoom();
    this.onModeChange?.(mode);
  }

  get mode(): ViewMode { return this.figClean.hidden ? 'compressed' : 'clean'; }
  onModeChange: ((mode: ViewMode) => void) | null = null;

  setZoom(z: Zoom): void {
    if (z !== 'fit' && !Number.isFinite(z)) return;
    this.flushWheel();
    this.zoom = z === 'fit' ? z : Math.max(0.01, Math.min(32, z));
    if (z === 'fit') {
      const off = this.activeOffset();
      this.camera.setCenter(off.x + this.docW / 2, off.y + this.docH / 2);
    }
    this.applyZoom();
  }

  get zoomValue(): Zoom { return this.zoom; }

  get isInteracting(): boolean { return this.dragging !== null || this.pan !== null || this.touches.size > 0; }

  private activeCanvas(): HTMLCanvasElement {
    return this.figClean.hidden ? this.compressed : this.clean;
  }

  /** Zoom around a screen position; the same image point stays under it. */
  zoomBy(factor: number, clientX?: number, clientY?: number): void {
    if (!Number.isFinite(factor) || factor <= 0) return;
    this.flushWheel();
    const holder = this.holder();
    const bounds = holder.getBoundingClientRect();
    const x = clientX ?? bounds.left + bounds.width / 2;
    const y = clientY ?? bounds.top + bounds.height / 2;
    if (clientX !== undefined && clientY !== undefined) {
      this.lastPointerDoc = this.screenToDocument(clientX, clientY);
    }
    this.zoom = Math.max(0.01, Math.min(32, this.docScale() * factor));
    this.camera.zoomAbout(this.zoom, x - bounds.left, y - bounds.top, holder.clientWidth, holder.clientHeight);
    this.applyZoom();
    this.handlers.onUserScroll?.();
  }

  zoomAtDocument(factor: number, x?: number, y?: number): void {
    const p = x === undefined || y === undefined ? null : this.documentToScreen(x, y);
    this.zoomBy(factor, p?.x, p?.y);
  }

  panBy(dx: number, dy: number): void {
    this.camera.pan(dx * this.docScale(), dy * this.docScale());
    this.applyZoom();
    this.handlers.onUserScroll?.();
  }

  private flushWheel(): void {
    if (this.wheel.frame > 0) cancelAnimationFrame(this.wheel.frame);
    const { x, y } = this.wheel;
    this.wheel = { x: 0, y: 0, frame: 0 };
    if (x || y) { this.camera.pan(-x, -y); this.applyZoom(); this.handlers.onUserScroll?.(); }
  }

  /** N14.5: True while wheel-zoom events are actively arriving (settles exact 100 ms after last wheel tick). */
  wheelZooming = false;
  private wheelZoomTimer: number | undefined;

  /** Wheel pans the camera; zoom gestures are also consumed over the GUI. */
  handleZoomWheel(ev: WheelEvent): void {
    const holder = this.holder();
    const insideTarget = ev.target instanceof Node && holder.contains(ev.target);
    const zoom = ev.ctrlKey || ev.metaKey || (insideTarget && this.wheelMode === 'zoom' && !ev.shiftKey);
    if (!zoom && !insideTarget) return;
    ev.preventDefault();
    if (!zoom) {
      const unitX = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? holder.clientWidth : 1;
      const unitY = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? holder.clientHeight : 1;
      this.wheel.x += ev.deltaX * unitX + (ev.shiftKey ? ev.deltaY * unitY : 0);
      if (!ev.shiftKey) this.wheel.y += ev.deltaY * unitY;
      if (!this.wheel.frame) {
        if (flag('instantInputDispatch')) {
          this.wheel.frame = -1;
          queueMicrotask(() => { if (this.wheel.frame === -1) this.flushWheel(); });
        } else {
          this.wheel.frame = requestAnimationFrame(() => this.flushWheel());
        }
      }
      return;
    }
    if (flag('wheelZoomDebounce')) {
      this.wheelZooming = true;
      clearTimeout(this.wheelZoomTimer);
      this.wheelZoomTimer = window.setTimeout(() => {
        this.wheelZoomTimer = undefined;
        this.wheelZooming = false;
        this.paintScreen();
      }, 100);
    }
    const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? holder.clientHeight : 1;
    const r = holder.getBoundingClientRect();
    const inside = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
    this.zoomBy(Math.exp(-Math.max(-1000, Math.min(1000, ev.deltaY * unit)) / 400),
      inside ? ev.clientX : undefined, inside ? ev.clientY : undefined);
  }

  private gpuCanvas: HTMLCanvasElement | null = null;
  showGPU(canvas: HTMLCanvasElement | null): void {
    if (this.gpuCanvas && this.gpuCanvas !== canvas) this.gpuCanvas.remove();
    this.gpuCanvas = canvas; this.clean.style.opacity = canvas ? '0' : '';
    if (canvas) {
      canvas.style.cssText = this.clean.style.cssText; canvas.style.opacity = '1'; canvas.style.pointerEvents = 'none'; canvas.style.position = 'absolute';
      this.clean.after(canvas);
    }
  }
  private screenView = false;
  private activePageVisible = true;
  /**
   * The GPU engine's last frame, laid over the clean canvas. It is placed in
   * document coordinates, so a camera move before the next frame arrives is a
   * CSS move of this one; the clean canvas under it shows the backdrop.
   */
  private engineCanvas: HTMLCanvasElement | null = null;
  private engineView: { rect: Rect; scale: number } | null = null;
  /**
   * The canvas the GPU worker presents to by itself, and the size of the frame in it.
   * `directShown`: it is what the user sees. Until then it lies in place, all but
   * transparent (a hidden one gets no frames), while the bitmap canvas shows the same picture.
   */
  private directCanvas: HTMLCanvasElement | null = null;
  private directSize: { w: number; h: number } | null = null;
  private directShown = false;
  private engineSerial = 0;
  /**
   * The engine frame on screen, its document rect and the serial of its pixels.
   * Sampled instead of `clean`, which under the engine route holds only the
   * matte and a low-resolution backdrop.
   */
  engineFrame(): { canvas: HTMLCanvasElement; rect: Rect; scale: number; serial: number; width: number; height: number } | null {
    const c = this.directShown ? this.directCanvas : this.engineCanvas, v = this.engineView;
    if (!c || !v) return null;
    const width = this.directShown && this.directSize ? this.directSize.w : c.width;
    const height = this.directShown && this.directSize ? this.directSize.h : c.height;
    return { canvas: c, rect: v.rect, scale: v.scale, serial: this.engineSerial, width, height };
  }
  /** 8.1: Create a fresh `<canvas>` and transfer its control to the GPU engine worker. */
  acquireDirectEngineCanvas(): OffscreenCanvas | null {
    if (!flag('gpuDirectCanvas') || flag('traceScreen')) return null;
    if (typeof HTMLCanvasElement === 'undefined' || typeof HTMLCanvasElement.prototype.transferControlToOffscreen !== 'function') return null;
    this.releaseDirectEngineCanvas();
    const c = document.createElement('canvas');
    c.id = 'engine-direct-canvas';
    c.style.position = 'absolute';
    c.style.pointerEvents = 'none';
    c.style.visibility = 'hidden';
    this.clean.after(c);
    try {
      const offscreen = c.transferControlToOffscreen();
      this.directCanvas = c;
      this.directSize = null;
      this.directShown = false;
      return offscreen;
    } catch {
      c.remove();
      return null;
    }
  }
  /** 8.1: Remove a transferred `<canvas>` when the GPU worker resets or loses its device. */
  releaseDirectEngineCanvas(): void {
    this.directCanvas?.remove();
    this.directCanvas = null;
    this.directSize = null;
    if (this.directShown) { this.directShown = false; this.engineView = null; }
  }
  showEngineFrame(bitmap: ImageBitmap | null, view: { rect: Rect; scale: number } | null, size?: { w: number; h: number }): void {
    if (!view) {
      bitmap?.close();
      // The transferred canvas stays while the worker owns it, hidden.
      this.directShown = false; this.directSize = null;
      if (this.directCanvas) this.directCanvas.style.visibility = 'hidden';
      this.engineCanvas?.remove();
      this.engineCanvas = null;
      this.engineView = null;
      return;
    }
    if (!bitmap) {
      // Direct OffscreenCanvas frame already presented by the GPU worker.
      if (!this.directCanvas) return;
      this.directShown = true;
      this.directSize = size ?? { w: Math.max(1, Math.ceil(view.rect.w * view.scale)), h: Math.max(1, Math.ceil(view.rect.h * view.scale)) };
      this.engineSerial++;
      this.engineView = view;
      this.placeEngine();
      this.inkOverlay.onEngineFrame();
      return;
    }
    // With a size, the same picture went to the direct canvas too: it takes over at the next frame.
    this.directShown = false; this.directSize = size ?? null;
    let c = this.engineCanvas;
    if (!c) { c = this.engineCanvas = document.createElement('canvas'); c.id = 'engine-canvas'; c.style.position = 'absolute'; c.style.pointerEvents = 'none'; (this.directCanvas ?? this.clean).after(c); }
    // transferFromImageBitmap shows the bitmap but leaves the canvas at its
    // own size (300 x 150 by default), which placeEngine reads: the frame
    // was laid out as a 300 px thumbnail in a corner, over the backdrop.
    if (c.width !== bitmap.width) c.width = bitmap.width;
    if (c.height !== bitmap.height) c.height = bitmap.height;
    // Hands the GPU bitmap to the compositor: no copy, no readback.
    (c.getContext('bitmaprenderer') as ImageBitmapRenderingContext).transferFromImageBitmap(bitmap);
    this.engineSerial++; this.engineView = view; this.placeEngine();
    this.inkOverlay.onEngineFrame();
  }
  private placeEngine(): void {
    const k = this.docScale();
    const dpr = devicePixelRatio || 1;
    for (const [c, v] of [[this.engineCanvas, this.engineView], [this.directCanvas, this.engineView], [this.liftCanvas, this.liftView]] as const) {
      if (!c || !v) continue;
      const own = c === this.directCanvas;
      const pw = own && this.directSize ? this.directSize.w : c.width;
      const ph = own && this.directSize ? this.directSize.h : c.height;
      const covered = own ? !this.directSize : c === this.engineCanvas && this.directShown;
      c.style.visibility = this.activePageVisible && !covered ? '' : 'hidden';
      if (own) c.style.opacity = this.directShown ? '' : '0.004';
      c.style.left = `${snapPx(v.rect.x * k, dpr)}px`;
      c.style.top = `${snapPx(v.rect.y * k, dpr)}px`;
      const exact = Math.abs(v.scale - k * dpr) < 1e-9;
      c.style.width = `${exact ? pw / dpr : pw / v.scale * k}px`;
      c.style.height = `${exact ? ph / dpr : ph / v.scale * k}px`;
      c.style.imageRendering = k * dpr > 1 && flag('pixelZoom') ? 'pixelated' : '';
    }
  }
  /**
   * Layers lifted out of the engine's frame during a drag, drawn here over it:
   * the engine keeps one backdrop and only this canvas changes per move.
   */
  private liftCanvas: HTMLCanvasElement | null = null;
  private liftView: { rect: Rect; scale: number } | null = null;
  private liftSerial = 0;
  showLiftFrame(picture: HTMLCanvasElement | null, view: { rect: Rect; scale: number } | null): void {
    if (!picture || !view) { this.liftCanvas?.remove(); this.liftCanvas = null; this.liftView = null; return; }
    let c = this.liftCanvas;
    if (!c) { c = this.liftCanvas = document.createElement('canvas'); c.id = 'lift-canvas'; c.style.position = 'absolute'; c.style.pointerEvents = 'none'; }
    // Always right above the engine frame, which is created after this one can be.
    const below = this.engineCanvas ?? this.clean;
    if (c.previousElementSibling !== below) below.after(c);
    if (c.width !== picture.width) c.width = picture.width;
    if (c.height !== picture.height) c.height = picture.height;
    const g = ctx2d(c); g.clearRect(0, 0, c.width, c.height); g.drawImage(picture, 0, 0);
    this.liftSerial++; this.liftView = view; this.placeEngine();
  }
  private cellRenderer: ((view: { rect: Rect; scale: number }, target: HTMLCanvasElement) => void) | null = null;
  setCellRenderer(fn: ((view: { rect: Rect; scale: number }, target: HTMLCanvasElement) => void) | null): void { this.cellRenderer = fn; this.paintCells(); }
  private paintCells(): void {
    if (!this.cellRenderer || this.figCompressed.hidden) return;
    const holder = this.compressed.closest<HTMLElement>('.holder')!, k = this.docScale();
    if (!holder.clientWidth || !holder.clientHeight) return;
    const wrap = this.compressed.parentElement!;
    wrap.style.width = `${this.docW * k}px`;
    wrap.style.height = `${this.docH * k}px`;
    const off = this.activeOffset();
    const p = this.camera.toDocument(0, 0, holder.clientWidth, holder.clientHeight);
    const r = intersect(rect(p.x - off.x, p.y - off.y, holder.clientWidth / k, holder.clientHeight / k), rect(0, 0, this.docW, this.docH));
    if (!r) {
      ctx2d(this.compressed).clearRect(0, 0, this.compressed.width, this.compressed.height);
      Object.assign(this.compressed.style, { position: 'absolute', left: '0px', top: '0px', width: '0px', height: '0px', visibility: 'hidden' });
      return;
    }
    this.compressed.style.visibility = '';
    const scale = k * devicePixelRatio;
    resizeCanvas(this.compressed, Math.ceil(r.w * scale), Math.ceil(r.h * scale));
    this.cellRenderer({ rect: r, scale }, this.compressed);
    Object.assign(this.compressed.style, { position: 'absolute', left: `${r.x * k}px`, top: `${r.y * k}px`, width: `${r.w * k}px`, height: `${r.h * k}px` });
  }
  private drawScreen: ((view: { rect: Rect; scale: number }, target: HTMLCanvasElement) => void) | null = null;
  setViewRenderer(fn: (view: { rect: Rect; scale: number }, target: HTMLCanvasElement) => void): void { this.drawScreen = fn; }
  viewRect(): { rect: Rect; scale: number } {
    const holder = this.holder(), k = this.docScale();
    const off = this.activeOffset();
    const p = this.camera.toDocument(0, 0, holder.clientWidth, holder.clientHeight);
    const visible = intersect(rect(p.x - off.x, p.y - off.y, holder.clientWidth / k, holder.clientHeight / k), rect(0, 0, this.docW, this.docH));
    return { rect: visible ?? rect(0, 0, 1, 1), scale: k * devicePixelRatio };
  }
  private paintScreen(): void {
    if (!this.screenView || !this.drawScreen || this.figClean.hidden) return;
    const holder = this.holder();
    if (!holder.clientWidth || !holder.clientHeight) return;
    const wrap = this.clean.parentElement!;
    const k = this.docScale(), p = this.camera.toDocument(0, 0, holder.clientWidth, holder.clientHeight);
    wrap.style.width = `${this.docW * k}px`; wrap.style.height = `${this.docH * k}px`;
    const off = this.activeOffset();
    const visible = intersect(rect(p.x - off.x, p.y - off.y, holder.clientWidth / k, holder.clientHeight / k), rect(0, 0, this.docW, this.docH));
    this.activePageVisible = visible !== null;
    if (!visible) {
      ctx2d(this.clean).clearRect(0, 0, this.clean.width, this.clean.height);
      Object.assign(this.clean.style, { position: 'absolute', left: '0px', top: '0px', width: '0px', height: '0px', visibility: 'hidden' });
      this.placeEngine();
      return;
    }
    this.clean.style.visibility = '';
    const view = { rect: visible, scale: k * devicePixelRatio };
    this.drawScreen(view, this.clean);
    const dpr = devicePixelRatio || 1;
    this.clean.style.position = 'absolute'; this.clean.style.left = `${snapPx(view.rect.x * k, dpr)}px`; this.clean.style.top = `${snapPx(view.rect.y * k, dpr)}px`;
    this.clean.style.width = `${view.rect.w * k}px`; this.clean.style.height = `${view.rect.h * k}px`;
    this.placeEngine();
  }
  /** Called after the camera moves; the GPU frame was drawn for the old view. */
  onViewChange: (() => void) | null = null;
  private lastViewKey = '';
  private syncPreviewCanvases(holder: HTMLElement, map: Map<number, PreviewEntry>, clientW: number, clientH: number, scale: number): void {
    const stack = holder.querySelector<HTMLElement>('.page-stack');
    if (!stack) return;
    // Only the clean view gets sharp tiles; the compressed view shows the
    // clean picture of inactive pages anyway, at the whole-page resolution.
    const tiled = map === this.cleanPreviews && !!this.handlers.onNeedPageTile;
    const wants: (PageTileWant & { d: number })[] = [];
    if (this.pageLayout.length <= 1) {
      for (const entry of map.values()) dropPreview(entry);
      map.clear();
      if (tiled) this.handlers.onWantPageTiles?.([]);
      return;
    }
    for (const [idx, entry] of map) {
      if (idx >= this.pageLayout.length || idx === this.activePage) {
        dropPreview(entry);
        map.delete(idx);
      }
    }
    const dpr = devicePixelRatio || 1;
    const viewTopLeft = this.camera.toDocument(0, 0, clientW, clientH);
    const viewW = clientW / scale, viewH = clientH / scale;
    const margin = 64 / scale;
    const keepMargin = Math.max(viewH * 1.5, 1600 / scale);
    const viewCenterX = viewTopLeft.x + viewW / 2;
    const viewCenterY = viewTopLeft.y + viewH / 2;
    const viewTop = viewTopLeft.y, viewBottom = viewTopLeft.y + viewH;
    let firstVis = -1, lastVis = -1, centerPage = this.activePage, bestOverlap = -1, bestCenterDist = Infinity;

    for (const page of this.pageLayout) {
      const horiz = page.left + page.width > viewTopLeft.x - margin && page.left < viewTopLeft.x + viewW + margin;
      const visible = horiz && page.top + page.height > viewTopLeft.y - margin && page.top < viewTopLeft.y + viewH + margin;
      if (visible) {
        if (firstVis < 0) firstVis = page.index;
        lastVis = page.index;
        const overlap = Math.max(0, Math.min(page.top + page.height, viewBottom) - Math.max(page.top, viewTop));
        const dist = Math.abs(page.top + page.height / 2 - viewCenterY);
        if (overlap > bestOverlap + 1 || (Math.abs(overlap - bestOverlap) <= 1 && dist < bestCenterDist)) {
          bestOverlap = overlap;
          bestCenterDist = dist;
          centerPage = page.index;
        }
      }
      if (page.index === this.activePage) continue;
      const near = horiz && page.top + page.height > viewTopLeft.y - keepMargin && page.top < viewTopLeft.y + viewH + keepMargin;
      let entry = map.get(page.index);
      if (!near) {
        if (entry) {
          dropPreview(entry);
          map.delete(page.index);
        }
        continue;
      }
      if (!visible) {
        if (entry) { entry.canvas.hidden = true; if (entry.tiles) entry.tiles.hidden = true; }
        continue;
      }
      if (!entry) {
        const cv = trackCanvas(el('canvas', 'page-preview'), 'viewport');
        cv.dataset['page'] = String(page.index);
        stack.appendChild(cv);
        entry = { canvas: cv, key: '' };
        map.set(page.index, entry);
      }
      entry.canvas.hidden = false;
      // On whole device pixels, as the active page is: a page 1:1 on screen
      // half a pixel off would be resampled, i.e. blurred.
      const at = this.camera.toViewport(page.left, page.top, clientW, clientH);
      const pos = { x: snapPx(at.x, dpr), y: snapPx(at.y, dpr) };
      entry.canvas.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
      entry.canvas.style.width = `${page.width * scale}px`;
      entry.canvas.style.height = `${page.height * scale}px`;
      const preview = this.handlers.onNeedPagePreview?.(page.index, scale);
      if (preview) {
        const wantKey = preview.ready ? preview.key : `pending:${preview.key}`;
        if (wantKey !== entry.key) {
          resizeCanvas(entry.canvas, preview.canvas.width, preview.canvas.height);
          const c = ctx2d(entry.canvas);
          c.clearRect(0, 0, entry.canvas.width, entry.canvas.height);
          c.drawImage(preview.canvas, 0, 0);
          entry.key = wantKey;
        }
      }
      if (tiled) this.syncPageTiles(stack, entry, page, pos, scale, dpr, viewTopLeft, viewW, viewH, viewCenterX, viewCenterY, wants);
    }

    if (tiled) {
      wants.sort((a, b) => a.d - b.d);
      this.handlers.onWantPageTiles?.(wants.map(({ index, level, col, row }) => ({ index, level, col, row })));
    }
    if (firstVis >= 0) {
      const prev = this.lastVisibleRange;
      if (!prev || prev.first !== firstVis || prev.last !== lastVis || prev.center !== centerPage) {
        this.lastVisibleRange = { first: firstVis, last: lastVis, center: centerPage };
        this.handlers.onVisiblePagesChanged?.(this.lastVisibleRange);
      }
    }
  }

  /**
   * Lay the sharp tiles of the part of an inactive page on screen over its
   * whole-page picture, and list the missing ones (plus a ring around the
   * view, so scrolling finds them made). Where a tile is missing the picture
   * below shows through, a little softer, until it arrives.
   */
  private syncPageTiles(
    stack: HTMLElement, entry: PreviewEntry, page: PageRect, pos: { x: number; y: number }, scale: number, dpr: number,
    viewTopLeft: { x: number; y: number }, viewW: number, viewH: number, cx: number, cy: number,
    wants: (PageTileWant & { d: number })[],
  ): void {
    const level = tileLevelFor(page, scale * dpr);
    if (!level) {
      if (entry.tiles) { entry.tiles.replaceChildren(); entry.tiles.hidden = true; }
      return;
    }
    const layer = entry.tiles ??= el('div', 'page-tiles');
    if (layer.parentElement !== stack || layer.previousElementSibling !== entry.canvas) entry.canvas.after(layer);
    layer.hidden = false;
    layer.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
    const span = PAGE_TILE / level;
    const cols = Math.ceil(page.width / span), rows = Math.ceil(page.height / span);
    // The part of the page on screen, in page pixels.
    const x0 = viewTopLeft.x - page.left, y0 = viewTopLeft.y - page.top;
    const c0 = Math.max(0, Math.floor(x0 / span)), c1 = Math.min(cols - 1, Math.floor((x0 + viewW) / span));
    const r0 = Math.max(0, Math.floor(y0 / span)), r1 = Math.min(rows - 1, Math.floor((y0 + viewH) / span));
    const shown = new Set<Element>();
    const snap = (v: number) => Math.round(v * scale * dpr) / dpr;
    const pixelated = scale * dpr > 1;
    const distance = (r: Rect) => Math.hypot(page.left + r.x + r.w / 2 - cx, page.top + r.y + r.h / 2 - cy);
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const tile = this.handlers.onNeedPageTile!(page.index, level, col, row);
        const r = pageTileRect(page, level, col, row);
        if (!tile) {
          wants.push({ index: page.index, level, col, row, d: distance(r) });
          continue;
        }
        shown.add(tile);
        if (tile.parentElement !== layer) layer.appendChild(tile);
        // Edges on whole device pixels, shared by neighbours: no seams.
        const left = snap(r.x), top = snap(r.y);
        tile.style.left = `${left}px`;
        tile.style.top = `${top}px`;
        tile.style.width = `${snap(r.x + r.w) - left}px`;
        tile.style.height = `${snap(r.y + r.h) - top}px`;
        tile.style.imageRendering = pixelated ? 'pixelated' : '';
      }
    }
    // The ring just outside the view, made after everything on screen.
    const far = Math.hypot(viewW, viewH);
    for (let row = Math.max(0, r0 - 1); row <= Math.min(rows - 1, r1 + 1); row++) {
      for (let col = Math.max(0, c0 - 1); col <= Math.min(cols - 1, c1 + 1); col++) {
        if (row >= r0 && row <= r1 && col >= c0 && col <= c1) continue;
        if (this.handlers.onNeedPageTile!(page.index, level, col, row)) continue;
        wants.push({ index: page.index, level, col, row, d: far + distance(pageTileRect(page, level, col, row)) });
      }
    }
    for (const child of [...layer.children]) if (!shown.has(child)) child.remove();
  }
  private applyZoom(): void {
    // The GPU canvas holds a picture of the previous view rect at the previous scale;
    // only a real camera or document-size change invalidates it (re-showing an
    // unchanged view would make it flicker on every encode).
    const active = this.holder();
    if (this.zoom === 'fit') this.camera.setZoom(Math.min(1, Math.max(1, active.clientWidth - 28) / this.docW, Math.max(1, active.clientHeight - 28) / this.docH));
    else this.camera.setZoom(this.zoom);
    const scale = this.docScale();
    const off = this.activeOffset();
    const dpr = devicePixelRatio || 1;
    // Read the layout first, then write: measuring a holder between style
    // writes would force a synchronous reflow on every zoom step.
    // Only for the view on screen: the hidden one is laid out when it is shown.
    const fields = [this.activeCanvas()].map(cv => {
      const holder = cv.closest<HTMLElement>('.holder')!;
      return { cv, holder, clientW: holder.clientWidth, clientH: holder.clientHeight };
    });
    const width = `${this.docW * scale}px`, height = `${this.docH * scale}px`;
    for (const { cv, holder, clientW, clientH } of fields) {
      cv.style.maxWidth = 'none';
      cv.style.maxHeight = 'none';
      if (cv === this.clean ? !this.screenView : !this.cellRenderer) {
        cv.style.width = width;
        cv.style.height = height;
      }
      // A canvas stretched by CSS above 100% shows each document pixel as a
      // square, as the GPU view does, instead of the browser's bilinear blur.
      cv.style.imageRendering = scale * devicePixelRatio > 1 ? 'pixelated' : '';
      const p = this.camera.toViewport(off.x, off.y, clientW, clientH);
      // Chromium LayoutNG pixel-snaps `.holder` itself at fractional DPR, so
      // snapping the transform offset relative to `.holder` keeps pixels 1:1.
      cv.parentElement!.style.transform = `translate(${snapPx(p.x, dpr)}px, ${snapPx(p.y, dpr)}px)`;
      if (!holder.closest('figure')?.hidden) {
        this.syncPreviewCanvases(holder, cv === this.clean ? this.cleanPreviews : this.compressedPreviews, clientW, clientH, scale);
      }
    }
    const cleanField = fields[0]!;
    if (!this.figClean.hidden) {
      const pClean = this.camera.toViewport(off.x, off.y, cleanField.clientW, cleanField.clientH);
      this.inkOverlay.syncViewport(cleanField.clientW, cleanField.clientH, pClean.x, pClean.y, scale, dpr);
    }
    if (this.isStacked() && !this.figClean.hidden) {
      const last = this.pageLayout[this.pageLayout.length - 1]!;
      const btnPos = this.camera.toViewport(last.left + last.width / 2, last.top + last.height + PAGE_GAP * 0.55, cleanField.clientW, cleanField.clientH);
      this.addPageBtn.hidden = false;
      this.addPageBtn.style.transform = `translate(${btnPos.x}px, ${btnPos.y}px) translateX(-50%)`;
    } else {
      this.addPageBtn.hidden = true;
    }
    this.paintScreen();
    this.paintCells();
    this.syncFindHighlight();
    // The overlay bitmaps are resized from their own box, which has just moved.
    this.requestSelectionDraw();
    this.redrawRulers();
    const v = this.viewRect(), viewKey = `${v.rect.x},${v.rect.y},${v.rect.w},${v.rect.h},${v.scale},${this.docW},${this.docH},${this.activePage},${off.x},${off.y}`;
    if (viewKey !== this.lastViewKey) { this.lastViewKey = viewKey; this.showGPU(null); this.onViewChange?.(); }
  }

  private installPan(): void {
    document.addEventListener('keydown', (ev) => {
      if (ev.code !== 'Space' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (ev.target instanceof Element && ev.target.closest('button, input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
      ev.preventDefault();
      this.spaceDown = true;
      this.root.classList.add('pan-ready');
    });
    const release = (): void => {
      this.spaceDown = false;
      this.root.classList.remove('pan-ready');
    };
    document.addEventListener('keyup', (ev) => { if (ev.code === 'Space') release(); });
    window.addEventListener('blur', () => {
      release();
      this.pan = null;
      this.touches.clear();
      this.root.classList.remove('panning');
      this.interruptDrag();
    });
    this.root.addEventListener('pointerdown', (ev) => {
      if (!(ev.target instanceof Element) || !ev.target.closest('.holder')) return;
      if (ev.pointerType === 'touch') {
        ev.preventDefault(); ev.stopPropagation();
        if (this.dragging || this.pan || this.touches.size >= 2) return;
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        this.touches.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        this.root.setPointerCapture(ev.pointerId);
        return;
      }
      if (ev.button !== 1 && !(ev.button === 0 && (this.spaceDown || this.handlers.isHand?.()))) return;
      if (this.dragging || this.pan || this.touches.size) return;
      ev.preventDefault(); ev.stopPropagation();
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      this.flushWheel();
      this.pan = { id: ev.pointerId, x: ev.clientX, y: ev.clientY };
      this.root.setPointerCapture(ev.pointerId);
      this.root.classList.add('panning');
    }, true);
    this.root.addEventListener('pointermove', (ev) => {
      const touch = this.touches.get(ev.pointerId);
      if (touch) {
        ev.preventDefault(); ev.stopPropagation();
        const old = [...this.touches.values()];
        const mid = (ps: { x: number; y: number }[]) => ({ x: ps.reduce((s, p) => s + p.x, 0) / ps.length, y: ps.reduce((s, p) => s + p.y, 0) / ps.length });
        const before = mid(old);
        this.touches.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        const current = [...this.touches.values()], after = mid(current);
        if (old.length === 2) {
          const distance = (ps: { x: number; y: number }[]) => Math.hypot(ps[0]!.x - ps[1]!.x, ps[0]!.y - ps[1]!.y);
          const d = distance(old);
          if (d >= 2 && distance(current) >= 2) this.zoomBy(distance(current) / d, before.x, before.y);
        }
        this.camera.pan(after.x - before.x, after.y - before.y);
        this.applyZoom();
        this.handlers.onUserScroll?.();
        return;
      }
      if (!this.pan || this.pan.id !== ev.pointerId) return;
      ev.preventDefault(); ev.stopPropagation();
      const p = this.pan;
      let dx = ev.clientX - p.x, dy = ev.clientY - p.y;
      if (flag('lazyCrispText')) {
        dx = Math.round(dx);
        dy = Math.round(dy);
        if (dx === 0 && dy === 0) return;
        p.x += dx; p.y += dy;
      } else {
        p.x = ev.clientX; p.y = ev.clientY;
      }
      this.camera.pan(dx, dy);
      this.applyZoom();
      this.handlers.onUserScroll?.();
    }, true);
    const end = (ev: PointerEvent): void => {
      if (this.touches.delete(ev.pointerId)) {
        ev.stopPropagation();
        if (this.root.hasPointerCapture(ev.pointerId)) this.root.releasePointerCapture(ev.pointerId);
        this.handlers.onUserScroll?.();
        return;
      }
      if (!this.pan || this.pan.id !== ev.pointerId) return;
      ev.stopPropagation();
      this.pan = null;
      this.root.classList.remove('panning');
      if (this.root.hasPointerCapture(ev.pointerId)) this.root.releasePointerCapture(ev.pointerId);
      this.handlers.onUserScroll?.();
    };
    this.root.addEventListener('pointerup', end, true);
    this.root.addEventListener('pointercancel', end, true);
    this.root.addEventListener('lostpointercapture', end, true);
  }

  /** Synchronously update document size and viewport geometry without drawing (Part 1.5). */
  syncDocSize(width: number, height: number): void {
    if (this.docW === width && this.docH === height) return;
    this.flushWheel();
    if (this.pageLayout.length === 1) {
      this.pageLayout[0] = { index: 0, left: this.pageLayout[0]!.left, top: this.pageLayout[0]!.top, width, height };
      const off = this.activeOffset();
      this.camera.setCenter(off.x + width / 2, off.y + height / 2);
    }
    this.docW = width;
    this.docH = height;
    this.cleanDim.textContent = `${width} × ${height}`;
    this.applyZoom();
  }

  /** Show the clean composite. Also fixes document size for pointer mapping. */
  showClean(source: HTMLCanvasElement, changed?: Rect | null): void {
    if (this.docW !== source.width || this.docH !== source.height) {
      this.flushWheel();
      if (this.pageLayout.length === 1) {
        this.pageLayout[0] = { index: 0, left: this.pageLayout[0]!.left, top: this.pageLayout[0]!.top, width: source.width, height: source.height };
        const off = this.activeOffset();
        this.camera.setCenter(off.x + source.width / 2, off.y + source.height / 2);
      }
    }
    this.docW = source.width;
    this.docH = source.height;
    this.screenView = (flag('viewComposite') || flag('tiles')) && this.drawScreen !== null;
    if (!this.screenView) {
      this.activePageVisible = true;
      this.clean.style.position = ''; this.clean.style.left = ''; this.clean.style.top = '';
      this.clean.style.width = ''; this.clean.style.height = ''; this.clean.style.visibility = '';
      this.clean.parentElement!.style.width = ''; this.clean.parentElement!.style.height = '';
      this.copyView(this.clean, source, changed);
    }
    this.cleanDim.textContent = `${source.width} × ${source.height}`;
    this.applyZoom();
  }

  showCompressed(source: HTMLCanvasElement, changed?: Rect | null): void {
    if (this.cellRenderer) return;
    this.compressed.style.position = ''; this.compressed.style.left = ''; this.compressed.style.top = '';
    this.compressed.style.width = ''; this.compressed.style.height = ''; this.compressed.style.visibility = '';
    this.compressed.parentElement!.style.width = ''; this.compressed.parentElement!.style.height = '';
    this.copyView(this.compressed, source, changed);
    this.compressedDim.textContent = `${source.width} × ${source.height}`;
    this.applyZoom();
  }

  private copyView(target: HTMLCanvasElement, source: HTMLCanvasElement, changed?: Rect | null): void {
    const resized = resizeCanvas(target, source.width, source.height);
    const c = ctx2d(target);
    if (!resized && flag('viewCopyRegion') && changed !== undefined) {
      if (changed) { const { x, y, w, h } = changed; c.clearRect(x, y, w, h); c.drawImage(source, x, y, w, h, x, y, w, h); }
    } else { c.clearRect(0, 0, target.width, target.height); c.drawImage(source, 0, 0); }
  }

  /** Compression went off: give the Compressed view's pictures back. */
  releaseCompressed(): void {
    this.clearCompressed();
    for (const entry of this.compressedPreviews.values()) dropPreview(entry);
    this.compressedPreviews.clear();
  }

  clearCompressed(): void {
    resizeCanvas(this.compressed, 1, 1);
    // `resizeCanvas` leaves an already-1x1 canvas alone rather than clearing it,
    // so the one case it would matter — clearing twice in a row — is stated.
    ctx2d(this.compressed).clearRect(0, 0, 1, 1);
    this.compressedDim.textContent = '';
    this.redrawRulers();
  }

  /** Pointer position in document space, whichever canvas it came from. */
  private toDoc(ev: PointerEvent): StrokeSample {
    // A mouse presses fully, as in photocraft; a pen that reports nothing yet is mid-way.
    const pressure = ev.pointerType === 'mouse' ? 1 : ev.pressure === 0 ? 0.5 : ev.pressure;
    // The codec bitmap can have another resolution; tools always use camera
    // coordinates in the original document.
    return { ...this.screenToDocument(ev.clientX, ev.clientY), pressure };
  }

  /**
   * The browser took the pointer away mid-drag: pointercancel (a pen lifted
   * out of range, a tablet driver gesture), lost capture, or the window losing
   * focus. Treated as a release where the pointer last was, so what was
   * dragged or drawn stays. Reverting it here made a move or transform jump
   * back seemingly at random. Escape is the way to cancel on purpose.
   */
  private interruptDrag(): void {
    if (!this.dragging) return;
    const canvas = this.dragging, id = this.dragPointer, last = this.lastSample;
    this.dragging = null; this.dragPointer = null; this.lastSample = null;
    if (last) this.handlers.onUp(last.p, last.mods);
    else this.handlers.onCancel?.();
    const holder = canvas.closest<HTMLElement>('.holder')!;
    if (id !== null && holder.hasPointerCapture(id)) holder.releasePointerCapture(id);
  }

  private insideDoc(p: { x: number; y: number }): boolean {
    return p.x >= 0 && p.y >= 0 && p.x < this.docW && p.y < this.docH;
  }

  /**
   * Input comes from the whole view, not the canvas element, so a handle or a
   * crop frame drawn past the document's edge can be grabbed there. `canvas`
   * still names which view a drag belongs to. A press beside the document goes
   * to the tool only when it asks for it; anything else keeps the old meaning
   * of clicking off the canvas.
   */
  private attach(canvas: HTMLCanvasElement): void {
    const holder = canvas.closest<HTMLElement>('.holder')!;
    let hovering = false;
    let secondary: number | null = null;
    holder.addEventListener('pointerdown', (ev) => {
      if (ev.button === 2 && !this.dragging && !this.pan && !this.touches.size && secondary === null) {
        const p = this.toDoc(ev);
        if (this.insideDoc(p) && this.handlers.onSecondaryDown?.(p, ev.clientX, ev.clientY)) {
          secondary = ev.pointerId;
          holder.setPointerCapture(ev.pointerId);
        }
        return;
      }
      if (ev.button !== 0 || this.dragging || this.pan || this.touches.size) return;
      if (ev.target instanceof Element && ev.target.closest('.add-page-btn, .text-editor-overlay')) return;
      let p = this.toDoc(ev), mods = modsOf(ev);
      if (!this.insideDoc(p) && this.pageLayout.length > 1) {
        const nb = this.screenToNotebook(ev.clientX, ev.clientY);
        const hit = this.pageAtNotebookPoint(nb.x, nb.y);
        if (hit !== null && hit !== this.activePage && (!this.handlers.acceptsOutside?.() || !this.handlers.claimsOutsidePoint?.(p))) {
          this.handlers.onPageSelect?.(hit);
          p = this.toDoc(ev);
        }
      }
      if (!this.insideDoc(p) && !this.handlers.acceptsOutside?.()) {
        this.handlers.onOutsideCanvas?.();
        return;
      }
      // preventDefault keeps the previously focused options input focused.
      // Return keyboard ownership to the document when drawing on a canvas.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      ev.preventDefault();
      holder.setPointerCapture(ev.pointerId);
      this.dragging = canvas;
      this.dragPointer = ev.pointerId;
      this.lastSample = { p, mods };
      this.lastPointerDoc = { x: p.x, y: p.y };
      this.handlers.onDown(p, mods);
    });
    holder.addEventListener('pointermove', (ev) => {
      if (secondary === ev.pointerId) {
        const samples = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents().slice(-16, -1) : [];
        for (const s of samples) this.handlers.onSecondaryMove?.(this.toDoc(s), s.clientX, s.clientY);
        this.handlers.onSecondaryMove?.(this.toDoc(ev), ev.clientX, ev.clientY);
        return;
      }
      if (this.dragPointer !== null && this.dragPointer !== ev.pointerId) return;
      if (this.dragging !== canvas) {
        // A move with nothing held is a hover, which is what the object finder
        // reads. Beside the document it only reaches tools that work there.
        const p = this.toDoc(ev);
        this.lastPointerDoc = { x: p.x, y: p.y };
        if (this.insideDoc(p) || this.handlers.acceptsOutside?.()) {
          hovering = true;
          this.handlers.onHover(p, modsOf(ev));
        } else if (hovering) {
          hovering = false;
          this.handlers.onLeave();
        }
        return;
      }
      const mods = modsOf(ev);
      // The browser hands over one move a frame; at the 20–25 frames a second
      // a heavy document draws, the pen's samples in between were dropped and
      // a curve became a polyline with steps in pressure. A stroke tool gets
      // each sample; the dabs a move lays depend on the distance, not the
      // count. Only strokes: a drag needs the last position, and feeding the
      // Move tool every sample (80 a second) filled its drags with long tasks.
      // Within a budget: some samples cost ~10 ms on a real GPU, and sixteen of
      // them made 100–250 ms long tasks. Past it the stroke goes straight to
      // the last sample, as it did before coalesced input.
      // A stroke laid in the brush worker only costs a list entry a dab: it
      // takes every sample.
      const useAll = strokeOffloaded();
      const samples = typeof ev.getCoalescedEvents === 'function' && this.handlers.wantsAllSamples?.()
        ? (useAll ? ev.getCoalescedEvents() : ev.getCoalescedEvents().slice(-16))
        : [];
      const budgetEnd = useAll ? Infinity : performance.now() + 6;
      for (const sample of samples.slice(0, -1)) {
        if (performance.now() > budgetEnd) break;
        this.handlers.onMove(this.toDoc(sample), mods, true);
      }
      const p = this.toDoc(ev);
      this.lastSample = { p, mods };
      this.lastPointerDoc = { x: p.x, y: p.y };
      this.lastPredicted = flag('inkAheadPredict') && typeof ev.getPredictedEvents === 'function'
        ? ev.getPredictedEvents().slice(0, 4).map(pe => { const q = this.toDoc(pe); return { x: q.x, y: q.y }; })
        : [];
      this.handlers.onMove(p, mods);
    });
    holder.addEventListener('pointerleave', () => {
      if (this.dragging === canvas) return;
      hovering = false;
      this.handlers.onLeave();
    });
    const end = (ev: PointerEvent): void => {
      if (secondary === ev.pointerId) {
        secondary = null;
        if (holder.hasPointerCapture(ev.pointerId)) holder.releasePointerCapture(ev.pointerId);
        this.handlers.onSecondaryUp?.(this.toDoc(ev), ev.clientX, ev.clientY);
        return;
      }
      if (this.dragging !== canvas || this.dragPointer !== ev.pointerId) return;
      this.dragging = null;
      this.dragPointer = null;
      this.lastSample = null;
      this.handlers.onUp(this.toDoc(ev), modsOf(ev));
      if (holder.hasPointerCapture(ev.pointerId)) holder.releasePointerCapture(ev.pointerId);
    };
    holder.addEventListener('pointerup', end);
    const cancel = (ev: PointerEvent): void => {
      // A lost right-drag lands what it painted, as its release would.
      if (secondary === ev.pointerId) { end(ev); return; }
      if (this.dragging === canvas && this.dragPointer === ev.pointerId) this.interruptDrag();
    };
    holder.addEventListener('pointercancel', cancel);
    holder.addEventListener('lostpointercapture', cancel);
    holder.addEventListener('contextmenu', (ev) => {
      if (this.handlers.onContext?.(this.toDoc(ev as PointerEvent), ev.clientX, ev.clientY)) ev.preventDefault();
    });
    holder.addEventListener('dblclick', (ev) => {
      if (ev.button !== 0 || (ev.target instanceof Element && ev.target.closest('.add-page-btn, .text-editor-overlay'))) return;
      if (this.handlers.onDoubleClick?.(this.toDoc(ev as unknown as PointerEvent))) ev.preventDefault();
    });
  }
}
