import { ctx2d, resizeCanvas } from '../core/canvas';
import type { StrokeSample } from '../core/brush';
import type { PointerMods } from '../core/types';
import { el } from './controls';
import { SelectionOverlay, type SelectionChrome } from './selectionOverlay';
import { Ruler } from './rulers';

export type ViewMode = 'clean' | 'compressed';
export type Zoom = 'fit' | number;

export interface ViewportHandlers {
  onDown(p: StrokeSample, mods: PointerMods): void;
  onMove(p: StrokeSample, mods: PointerMods): void;
  onUp(p: StrokeSample, mods: PointerMods): void;
  /** Movement with no button held. Only the selection tool wants it. */
  onHover(p: StrokeSample, mods: PointerMods): void;
  onLeave(): void;
  onOutsideCanvas?(): void;
  /** A right-click on the canvas; true when the tool showed a menu of its own. */
  onContext?(p: StrokeSample, clientX: number, clientY: number): boolean;
}

function modsOf(ev: PointerEvent): PointerMods {
  return { shift: ev.shiftKey, alt: ev.altKey, meta: ev.metaKey, ctrl: ev.ctrlKey };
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
  private spaceDown = false;
  private pan: { x: number; y: number; left: number; top: number; holder: HTMLElement } | null = null;
  private docW = 1;
  private docH = 1;
  private dragging: HTMLCanvasElement | null = null;
  /** What the overlay should draw. Supplied by the app, in document space. */
  private selectionSource: (() => SelectionChrome | null) | null = null;

  constructor(private handlers: ViewportHandlers) {
    this.clean = el('canvas');
    this.clean.id = 'clean-canvas';
    this.compressed = el('canvas');
    this.compressed.id = 'compressed-canvas';

    this.cleanDim = el('span', 'sign mono');
    this.compressedDim = el('span', 'sign mono');

    this.cleanOverlay = new SelectionOverlay();
    this.compressedOverlay = new SelectionOverlay();

    this.figClean = this.buildFigure('Clean — you work here', this.cleanDim, this.clean, this.cleanOverlay);
    this.figCompressed = this.buildFigure('Compressed — live', this.compressedDim, this.compressed, this.compressedOverlay);

    this.canvasesEl = el('div', 'canvases');
    this.canvasesEl.append(this.figClean, this.figCompressed);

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
      if (target.closest('.canvas-wrap, button, input, select, textarea, a')) return;
      this.handlers.onOutsideCanvas?.();
    });
    // Scrolling a holder moves the document under the rulers; scroll does not
    // bubble, so it is caught on the way down.
    this.canvasesEl.addEventListener('scroll', () => this.redrawRulers(), true);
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
    new ResizeObserver(() => {
      if (this.zoom === 'fit') this.applyZoom();
    }).observe(this.canvasesEl);
  }

  get note(): HTMLElement {
    return this.noteEl;
  }

  /** Where the selection chrome comes from. Set once, by the app. */
  setSelectionSource(fn: () => SelectionChrome | null): void {
    this.selectionSource = fn;
  }

  /**
   * Displayed pixels per document pixel on whichever pane is showing.
   *
   * A tool that hit-tests chrome of its own needs this: a grab tolerance is a
   * distance the pointer has to cover on screen, and one document pixel is only
   * a fixed fraction of that at a particular zoom. The clean pane is preferred
   * because that is where the work happens; the compressed pane is measured
   * when the clean one is the hidden one, and it has its own geometry.
   */
  docScale(): number {
    const on = (canvas: HTMLCanvasElement, docSide: number): number => {
      if (docSide <= 0) return 0;
      const r = canvas.getBoundingClientRect();
      return r.width > 0 ? r.width / docSide : 0;
    };
    return on(this.clean, this.docW) || on(this.compressed, this.docW) || 1;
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
    const rect = cv.getBoundingClientRect();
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
    this.cleanOverlay.request();
    this.compressedOverlay.request();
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
  ): HTMLElement {
    const fig = el('figure');
    const cap = el('figcaption');
    cap.append(el('span', 'sign', label), dim);
    const holder = el('div', 'holder');
    // The wrapper is the canvas's own box, which is what the overlay measures
    // itself against and what keeps the two locked together at any zoom.
    const wrap = el('div', 'canvas-wrap');
    wrap.append(canvas, overlay.root);
    holder.appendChild(wrap);
    fig.append(cap, holder);
    return fig;
  }

  setMode(mode: ViewMode): void {
    const oldCanvas = this.activeCanvas();
    const oldRect = oldCanvas.getBoundingClientRect();
    const oldHolder = oldCanvas.closest<HTMLElement>('.holder')!.getBoundingClientRect();
    const u = oldRect.width ? (oldHolder.left + oldHolder.width / 2 - oldRect.left) / oldRect.width : 0.5;
    const v = oldRect.height ? (oldHolder.top + oldHolder.height / 2 - oldRect.top) / oldRect.height : 0.5;
    this.figClean.hidden = mode === 'compressed';
    this.figCompressed.hidden = mode === 'clean';
    this.noteEl.textContent =
      mode === 'compressed'
        ? 'Working straight on the compressed view. Strokes still land in the layer underneath.'
        : 'The clean composite, before any encoding.';
    this.applyZoom();
    if (oldRect.width > 0) {
      const canvas = this.activeCanvas();
      const holder = canvas.closest<HTMLElement>('.holder')!;
      const rect = canvas.getBoundingClientRect(), bounds = holder.getBoundingClientRect();
      holder.scrollLeft += rect.left + u * rect.width - (bounds.left + bounds.width / 2);
      holder.scrollTop += rect.top + v * rect.height - (bounds.top + bounds.height / 2);
      this.redrawRulers();
    }
  }

  setZoom(z: Zoom): void {
    this.zoom = z === 'fit' ? z : Math.max(0.01, Math.min(32, z));
    this.applyZoom();
  }

  get zoomValue(): Zoom { return this.zoom; }

  private activeCanvas(): HTMLCanvasElement {
    return this.figClean.hidden ? this.compressed : this.clean;
  }

  /** Zoom around a screen position; the same image point stays under it. */
  zoomBy(factor: number, clientX?: number, clientY?: number): void {
    const canvas = this.activeCanvas();
    const holder = canvas.closest<HTMLElement>('.holder')!;
    const before = canvas.getBoundingClientRect();
    const bounds = holder.getBoundingClientRect();
    const x = clientX ?? bounds.left + bounds.width / 2;
    const y = clientY ?? bounds.top + bounds.height / 2;
    const u = before.width ? (x - before.left) / before.width : 0.5;
    const v = before.height ? (y - before.top) / before.height : 0.5;
    const scale = before.width / this.docW;
    this.setZoom(scale * factor);
    const after = canvas.getBoundingClientRect();
    holder.scrollLeft += after.left + u * after.width - x;
    holder.scrollTop += after.top + v * after.height - y;
    this.redrawRulers();
  }

  zoomAtDocument(factor: number, x?: number, y?: number): void {
    const rect = this.activeCanvas().getBoundingClientRect();
    this.zoomBy(factor, x === undefined ? undefined : rect.left + x / this.docW * rect.width,
      y === undefined ? undefined : rect.top + y / this.docH * rect.height);
  }

  panBy(dx: number, dy: number): void {
    const holder = this.activeCanvas().closest<HTMLElement>('.holder')!;
    holder.scrollLeft -= dx * this.docScale();
    holder.scrollTop -= dy * this.docScale();
    this.redrawRulers();
  }

  /** Browser zoom gestures are consumed by the app, including over its GUI. */
  handleZoomWheel(ev: WheelEvent): void {
    if (!ev.ctrlKey && !ev.metaKey) return;
    ev.preventDefault();
    const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? this.root.clientHeight : 1;
    const holder = this.activeCanvas().closest<HTMLElement>('.holder')!;
    const r = holder.getBoundingClientRect();
    const inside = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
    this.zoomBy(Math.exp(-Math.max(-1000, Math.min(1000, ev.deltaY * unit)) / 400),
      inside ? ev.clientX : undefined, inside ? ev.clientY : undefined);
  }

  private applyZoom(): void {
    for (const cv of [this.clean, this.compressed]) {
      const holder = cv.closest<HTMLElement>('.holder')!;
      const style = getComputedStyle(holder);
      const w = holder.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const h = holder.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      if (w <= 0 || h <= 0) continue;
      const scale = this.zoom === 'fit' ? Math.min(1, w / this.docW, h / this.docH) : this.zoom;
      cv.style.maxWidth = 'none';
      cv.style.maxHeight = 'none';
      cv.style.width = `${Math.max(1, this.docW * scale)}px`;
      cv.style.height = `${Math.max(1, this.docH * scale)}px`;
    }
    // The overlay bitmaps are resized from their own box, which has just moved.
    this.requestSelectionDraw();
    this.redrawRulers();
  }

  private installPan(): void {
    document.addEventListener('keydown', (ev) => {
      if (ev.code !== 'Space' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (ev.target instanceof Element && ev.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      ev.preventDefault();
      this.spaceDown = true;
      this.root.classList.add('pan-ready');
    });
    const release = (): void => {
      this.spaceDown = false;
      this.root.classList.remove('pan-ready');
    };
    document.addEventListener('keyup', (ev) => { if (ev.code === 'Space') release(); });
    window.addEventListener('blur', () => { release(); this.pan = null; this.root.classList.remove('panning'); });
    this.root.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 1 && !(ev.button === 0 && this.spaceDown)) return;
      if (this.dragging) return;
      ev.preventDefault(); ev.stopPropagation();
      const holder = this.activeCanvas().closest<HTMLElement>('.holder')!;
      this.pan = { x: ev.clientX, y: ev.clientY, left: holder.scrollLeft, top: holder.scrollTop, holder };
      this.root.setPointerCapture(ev.pointerId);
      this.root.classList.add('panning');
    }, true);
    this.root.addEventListener('pointermove', (ev) => {
      if (!this.pan) return;
      ev.preventDefault(); ev.stopPropagation();
      const p = this.pan;
      p.holder.scrollLeft = p.left - (ev.clientX - p.x);
      p.holder.scrollTop = p.top - (ev.clientY - p.y);
      this.redrawRulers();
    }, true);
    const end = (ev: PointerEvent): void => {
      if (!this.pan) return;
      ev.stopPropagation();
      this.pan = null;
      this.root.classList.remove('panning');
      if (this.root.hasPointerCapture(ev.pointerId)) this.root.releasePointerCapture(ev.pointerId);
    };
    this.root.addEventListener('pointerup', end, true);
    this.root.addEventListener('pointercancel', end, true);
  }

  /** Show the clean composite. Also fixes document size for pointer mapping. */
  showClean(source: HTMLCanvasElement): void {
    this.docW = source.width;
    this.docH = source.height;
    resizeCanvas(this.clean, source.width, source.height);
    ctx2d(this.clean).drawImage(source, 0, 0);
    this.cleanDim.textContent = `${source.width} × ${source.height}`;
    this.applyZoom();
  }

  showCompressed(source: HTMLCanvasElement): void {
    resizeCanvas(this.compressed, source.width, source.height);
    ctx2d(this.compressed).drawImage(source, 0, 0);
    this.compressedDim.textContent = `${source.width} × ${source.height}`;
    this.applyZoom();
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
  private toDoc(ev: PointerEvent, canvas: HTMLCanvasElement): StrokeSample {
    const r = canvas.getBoundingClientRect();
    // A mouse reports 0.5 while held and 0 otherwise; a stylus reports its own.
    const pressure = ev.pointerType === 'mouse' || ev.pressure === 0 ? 0.5 : ev.pressure;
    if (r.width === 0 || r.height === 0) return { x: 0, y: 0, pressure };
    // Both canvases represent the same document, so normalising by the
    // displayed rect and scaling to document size covers the crunch geometry
    // and the zoom in one step.
    return {
      x: ((ev.clientX - r.left) / r.width) * this.docW,
      y: ((ev.clientY - r.top) / r.height) * this.docH,
      pressure,
    };
  }

  private attach(canvas: HTMLCanvasElement): void {
    canvas.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      // preventDefault keeps the previously focused options input focused.
      // Return keyboard ownership to the document when drawing on a canvas.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      ev.preventDefault();
      canvas.setPointerCapture(ev.pointerId);
      this.dragging = canvas;
      this.handlers.onDown(this.toDoc(ev, canvas), modsOf(ev));
    });
    canvas.addEventListener('pointermove', (ev) => {
      if (this.dragging !== canvas) {
        // A move with nothing held is a hover, which is what the object finder
        // reads. Everything else ignores it.
        this.handlers.onHover(this.toDoc(ev, canvas), modsOf(ev));
        return;
      }
      this.handlers.onMove(this.toDoc(ev, canvas), modsOf(ev));
    });
    canvas.addEventListener('pointerleave', () => {
      if (this.dragging === canvas) return;
      this.handlers.onLeave();
    });
    const end = (ev: PointerEvent): void => {
      if (this.dragging !== canvas) return;
      this.dragging = null;
      this.handlers.onUp(this.toDoc(ev, canvas), modsOf(ev));
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('contextmenu', (ev) => {
      if (this.handlers.onContext?.(this.toDoc(ev as PointerEvent, canvas), ev.clientX, ev.clientY)) ev.preventDefault();
    });
  }
}
