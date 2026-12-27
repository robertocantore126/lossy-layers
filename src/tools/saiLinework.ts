import type { StrokeSample } from '../core/brush';
import { persistSoon, recall, remember } from '../core/brush-memory';
import { ctx2d, markDirty, newCanvas } from '../core/canvas';
import { toLayerSpace } from '../core/compositor';
import { isLocked } from '../core/layerTree';
import { inkLinework, LineworkStroke, type LineworkCoverage, type LineworkPoint } from '../core/sai/linework';
import type { EditTarget, Layer, PointerMods, StrokeOverlay } from '../core/types';
import { hint, scrubField, sign, slider } from '../ui/controls';
import { clipped, clippedRegion, isLayerClip, selectionClip, type LayerClip } from './clip';
import { noteColour, paintMode, PAINT_MODE_BRUSHES, pencilColour } from './paintMode';
import { airbrushOpts, setAirbrush } from './saiAirbrush';
import type { SelectionGuide, Tool, ToolContext } from './types';

/** A second press this soon, near the last point, finishes the stroke. */
const DOUBLE_MS = 350;
const GRAB_SCREEN_PX = 8;

const CURVE_ICON = '<path d="M4 19C6 9 11 6 20 5"/><circle cx="4" cy="19" r="1.500"/><circle cx="20" cy="5" r="1.500"/><circle cx="9" cy="10" r="1.500"/>';
const LINE_ICON = '<path d="M4 19 10 8l10-3"/><circle cx="4" cy="19" r="1.500"/><circle cx="10" cy="8" r="1.500"/><circle cx="20" cy="5" r="1.500"/>';
const PEN_ICON = '<path d="M4 20c3-1 4-5 7-6s4 2 6 0 2-5 3-8"/><path d="m17 4 3 2"/>';
/** A freehand sample closer than this to the last one kept, on screen, is dropped. */
const PEN_SCREEN_PX = 1.5;

type LineworkKind = 'curve' | 'line' | 'pen';

const AIRBRUSH_HINT = "Drag with the right button to airbrush in the current colour, kept inside the area a right-click would fill: SAI's soft airbrush, painted under the lines. A right-click without dragging still fills.";

/**
 * PaintTool SAI's linework Curve and Line tools: each click adds a control
 * point, the stroke follows the pointer to the next one, and finishing inks it
 * with SAI's own pen (`core/sai/linework.ts`). Curve points are rounded, Line
 * points pointed. The stroke lands on the active layer as pixels, as a SAI
 * linework layer does once merged down; it does not stay editable.
 *
 * The Pen is the same ink drawn freehand: the pointer's path while the button
 * is held is the stroke's points (rounded, so the samples join smoothly), and
 * releasing lands it. In paint mode it draws as cpaint's pencil does.
 */
class SaiLineworkTool implements Tool {
  readonly group = 'brush';
  readonly shortcut = 'b';
  readonly icon: string;
  readonly hint: string;
  private points: { x: number; y: number }[] = [];
  private hover: { x: number; y: number } | null = null;
  private held = -1;
  private lastPress = 0;
  private layerId = -1;
  private target: EditTarget = 'pixels';
  private readonly opts: { size: number };
  /** The preview: the stroke inked so far, with the pointer as its next point. */
  private buffer = newCanvas(1, 1);
  private origin = { x: 0, y: 0 };
  private inked = false;
  private clip: HTMLCanvasElement | LayerClip | null = null;
  private scratch = newCanvas(1, 1);

  private readonly rounded: boolean;
  private readonly freehand: boolean;
  /** The Pen's button is down and the stroke follows the pointer. */
  private drawing = false;
  /** The Pen's stroke, inked as it grows, in the layer's own pixels. */
  private stroke: LineworkStroke | null = null;

  constructor(readonly id: string, readonly label: string, kind: LineworkKind) {
    this.rounded = kind !== 'line';
    this.freehand = kind === 'pen';
    this.icon = kind === 'pen' ? PEN_ICON : kind === 'curve' ? CURVE_ICON : LINE_ICON;
    this.hint = kind === 'pen'
      ? "SAI Pen: freehand, inked with SAI's linework pen. Drag to draw; Esc while drawing drops the stroke."
      : `${this.rounded ? 'SAI Curve: a smooth stroke through every point' : 'SAI Line: straight segments between the points'}, inked with SAI's linework pen. Click to add points; double-click or Enter finishes, Backspace removes the last point, Esc drops the stroke.`;
    this.opts = recall(`${id}.opts`, { size: 3 });
    remember(`${id}.opts`, () => this.opts);
  }

  pendingClicks(): boolean { return !this.freehand && this.points.length > 0; }

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.append(sign(this.label), slider({
      label: 'Size', min: 0.5, max: 100, step: 0.5, value: this.opts.size, unit: ' px',
      onInput: (n) => { this.opts.size = n; persistSoon(); this.redraw(ctx); },
    }), hint(this.hint), sign('Airbrush (right drag)'), slider({
      label: 'Size', min: 1, max: 500, step: 1, value: airbrushOpts.size, unit: ' px',
      onInput: (n) => setAirbrush({ size: n }),
    }), slider({
      label: 'Density', min: 1, max: 100, step: 1, value: Math.round(airbrushOpts.density * 100), unit: '%',
      onInput: (n) => setAirbrush({ density: n / 100 }),
    }), hint(AIRBRUSH_HINT));
  }

  buildBar(host: HTMLElement, ctx: ToolContext): void {
    host.append(scrubField({
      label: 'Size', min: 1, max: 500, value: this.opts.size, unit: 'px', width: 48,
      onInput: (n) => { this.opts.size = n; persistSoon(); this.redraw(ctx); },
    }), scrubField({
      label: 'Airbrush', min: 1, max: 500, value: airbrushOpts.size, unit: 'px', width: 48,
      onInput: (n) => setAirbrush({ size: n }),
    }), scrubField({
      label: 'Density', min: 1, max: 100, value: Math.round(airbrushOpts.density * 100), unit: '%', width: 40,
      onInput: (n) => setAirbrush({ density: n / 100 }),
    }));
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext, _mods?: PointerMods): void {
    if (this.freehand) {
      if (this.points.length) this.onCancel(ctx);
      if (!this.begin(ctx)) return;
      this.drawing = true;
      const layer = ctx.store.layerById(this.layerId)!;
      const { w, h } = this.extent(ctx, layer);
      this.stroke = new LineworkStroke(this.opts.size, w, h);
      this.addPoint(ctx, p);
      return;
    }
    const reach = GRAB_SCREEN_PX / Math.max(1e-3, ctx.docScale());
    const now = performance.now(), last = this.points[this.points.length - 1];
    const double = !!last && Math.hypot(p.x - last.x, p.y - last.y) <= reach && now - this.lastPress < DOUBLE_MS;
    this.lastPress = now;
    if (double) { this.finish(ctx); return; }
    if (!this.points.length && !this.begin(ctx)) return;
    this.points.push({ x: p.x, y: p.y });
    this.held = this.points.length - 1;
    this.hover = null;
    this.redraw(ctx);
  }

  /** A Pen sample: a point of the stroke, in document and in layer space. */
  private addPoint(ctx: ToolContext, p: { x: number; y: number }, show = true): void {
    const layer = ctx.store.layerById(this.layerId);
    if (!layer || !this.stroke) return;
    this.points.push({ x: p.x, y: p.y });
    this.stroke.push({ ...toLayerSpace(p, layer), rounded: true });
    if (show) this.redraw(ctx);
  }

  /** How far the stroke may reach, in the layer's pixels. */
  private extent(ctx: ToolContext, layer: Layer): { w: number; h: number } {
    // The layer's own size, read without materializing a tiled layer's canvas
    // on every pointer move; a cropped layer's canvas covers only its pixels
    // so far, so the preview reaches at least as far as the document.
    const s = (this.target === 'mask' ? layer.maskSurface : layer.surface) ?? (this.target === 'mask' ? layer.mask : layer.canvas);
    return { w: Math.max(s?.width ?? 0, ctx.store.doc.width), h: Math.max(s?.height ?? 0, ctx.store.doc.height) };
  }

  /** A stroke starts on the active layer, or the press is refused. */
  private begin(ctx: ToolContext): boolean {
    const layer = ctx.store.activeLayer();
    if (!layer || !this.canPaint(ctx, layer)) return false;
    // As the brush does on its press: a tiled layer reaches the whole
    // document before the selection is read in its grid, a cropped one gets
    // its canvas back, and the layer is lifted so the preview follows the
    // pointer over a backdrop drawn once.
    if (ctx.target === 'pixels' && !layer.lockTransparency) ctx.store.coverDocument(layer);
    ctx.store.uncrop(layer);
    this.layerId = layer.id;
    this.target = ctx.target;
    this.clip = selectionClip(ctx.store, layer);
    ctx.liftLayers?.([layer]);
    return true;
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    if (this.freehand) {
      if (!this.drawing) return;
      const last = this.points[this.points.length - 1]!;
      if (Math.hypot(p.x - last.x, p.y - last.y) * ctx.docScale() < PEN_SCREEN_PX) return;
      this.addPoint(ctx, p);
      return;
    }
    if (this.held < 0) return;
    this.points[this.held] = { x: p.x, y: p.y };
    this.redraw(ctx);
  }

  onPointerUp(p: StrokeSample, ctx: ToolContext): void {
    this.held = -1;
    if (!this.freehand || !this.drawing) return;
    this.drawing = false;
    const last = this.points[this.points.length - 1];
    if (last && (last.x !== p.x || last.y !== p.y)) this.addPoint(ctx, p, false);
    this.finish(ctx);
  }

  onPointerHover(p: StrokeSample, ctx: ToolContext): void {
    if (this.freehand || !this.points.length) return;
    this.hover = { x: p.x, y: p.y };
    this.redraw(ctx);
  }

  onPointerLeave(ctx: ToolContext): void {
    if (this.freehand || !this.points.length) return;
    this.hover = null;
    this.redraw(ctx);
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (!this.points.length) return false;
    if (this.freehand) {
      if (e.key !== 'Escape') return false;
      this.onCancel(ctx);
      return true;
    }
    if (e.key === 'Enter') { this.finish(ctx); return true; }
    if (e.key === 'Escape') { this.onCancel(ctx); return true; }
    if (e.key === 'Backspace' || e.key === 'Delete') { this.popPoint(ctx); return true; }
    return false;
  }

  /**
   * While a stroke is open the right button takes back its last point, as
   * Backspace does; with none open it is the app's (the fill, see app.ts).
   */
  onContext(_p: StrokeSample, ctx: ToolContext): boolean {
    if (this.freehand) return this.drawing;
    if (!this.points.length) return false;
    this.popPoint(ctx);
    return true;
  }

  /**
   * Undo while a Curve or Line is open: its last point goes, as in SAI, and
   * the history is left alone. False when there is no open stroke to step back.
   */
  undoPoint(ctx: ToolContext): boolean {
    if (this.freehand || !this.points.length) return false;
    this.popPoint(ctx);
    return true;
  }

  private popPoint(ctx: ToolContext): void {
    this.points.pop();
    this.held = -1;
    if (!this.points.length) this.onCancel(ctx);
    else this.redraw(ctx);
  }

  onCancel(ctx: ToolContext): void {
    this.points = [];
    this.hover = null;
    this.held = -1;
    this.drawing = false;
    this.stroke = null;
    this.inked = false;
    this.clip = null;
    this.clippedFrom = this.clippedInk = null;
    ctx.liftLayers?.(null);
    ctx.requestOverlay();
    ctx.requestRender(true);
  }

  overlay(): StrokeOverlay | null {
    const l = this.landing;
    if (!this.points.length && l) return { layerId: l.layerId, target: l.target, buffer: l.buffer, mode: 'source-over', alpha: l.alpha, originX: l.origin.x, originY: l.origin.y };
    if (!this.points.length || !this.inked) return null;
    const clip = this.clip;
    let buffer = this.buffer;
    if (clip) {
      // Cut once per ink, into a canvas of its own, for the same reason the
      // buffer is new each time (see `ink`).
      if (this.clippedFrom !== this.buffer) {
        this.clippedFrom = this.buffer;
        this.clippedInk = isLayerClip(clip) ? clippedRegion(this.buffer, clip, newCanvas(1, 1), this.origin.x, this.origin.y)
          : clipped(this.buffer, clip, newCanvas(1, 1), this.origin.x, this.origin.y);
      }
      buffer = this.clippedInk!;
    }
    return { layerId: this.layerId, target: this.target, buffer, mode: 'source-over', alpha: this.alpha, originX: this.origin.x, originY: this.origin.y };
  }

  private clippedFrom: HTMLCanvasElement | null = null;
  private clippedInk: HTMLCanvasElement | null = null;

  guide(): SelectionGuide | null {
    if (this.freehand || !this.points.length) return null;
    return { shape: null, preview: null, warp: { base: [], quad: [], pins: [], mesh: { lines: [], corners: this.points, handles: [] } } };
  }

  private alpha = 1;

  /** Inks the stroke into the preview buffer, in the layer's own pixels. */
  private ink(ctx: ToolContext, layer: Layer, withHover: boolean): boolean {
    let cov: LineworkCoverage | null;
    if (this.stroke) cov = this.stroke.coverage();
    else {
      const shown = withHover && this.hover && this.held < 0 ? [...this.points, this.hover] : this.points;
      const cp: LineworkPoint[] = shown.map((q) => ({ ...toLayerSpace(q, layer), rounded: this.rounded }));
      const { w, h } = this.extent(ctx, layer);
      cov = inkLinework(cp, this.opts.size, w, h);
    }
    this.inked = !!cov;
    if (!cov) return false;
    // A new canvas every time, never the last one redrawn: the GPU engine
    // takes an overlay with the same canvas, origin, alpha and mode as the
    // last one it was sent for a brush stroke still growing, and uploads only
    // what `takeDirty` reports. Redrawn in place, the preview kept its old
    // picture whenever the stroke's corner stayed put.
    this.buffer = newCanvas(cov.w, cov.h);
    this.origin = { x: cov.x0, y: cov.y0 };
    const c = ctx2d(this.buffer);
    const img = c.createImageData(cov.w, cov.h);
    const [r, g, b] = this.target === 'mask' ? [255, 255, 255] : rgbOf(this.colour(ctx));
    for (let i = 0; i < cov.c.length; i++) {
      const a = cov.c[i]!;
      if (!a) continue;
      const j = i * 4;
      img.data[j] = r; img.data[j + 1] = g; img.data[j + 2] = b;
      img.data[j + 3] = Math.round((a * 255) / 32767);
    }
    c.putImageData(img, 0, 0);
    markDirty(this.buffer);
    this.alpha = ctx.brushSettings.opacity;
    return true;
  }

  /** In paint mode the Pen is cpaint's pencil: black unless the coloured pencil is on. */
  private inPaintMode(): boolean {
    return paintMode.on && PAINT_MODE_BRUSHES.has(this.id);
  }

  private colour(ctx: ToolContext): string {
    return this.inPaintMode() ? pencilColour(ctx.brushSettings.color) : ctx.brushSettings.color;
  }

  private redraw(ctx: ToolContext): void {
    const layer = this.points.length ? ctx.store.layerById(this.layerId) : null;
    if (layer) this.ink(ctx, layer, true);
    ctx.requestOverlay();
    ctx.requestRender(true);
  }

  private canPaint(ctx: ToolContext, layer: Layer): boolean {
    const why = ctx.store.targetLockReason(layer, ctx.target);
    if (why) ctx.status?.(why);
    return !why;
  }

  /** The stroke is inked onto the layer as one undo step, and the points are gone. */
  private finish(ctx: ToolContext): void {
    const layer = ctx.store.layerById(this.layerId);
    const clip = this.clip, target = this.target;
    if (!layer || this.points.length < (this.freehand ? 1 : 2) || !this.canPaint(ctx, layer) || !this.ink(ctx, layer, false)) { this.onCancel(ctx); return; }
    const o = this.origin, alpha = this.alpha;
    const ink = newCanvas(this.buffer.width, this.buffer.height);
    ctx2d(ink).drawImage(this.buffer, 0, 0);
    const area = { x: o.x, y: o.y, w: ink.width, h: ink.height };
    const surfaceOf = (): typeof layer.surface => target === 'mask' ? layer.maskSurface : layer.surface;
    const keep = target === 'pixels' && isLocked(ctx.store.doc, layer, 'transparency');
    if (surfaceOf() && !keep && (!clip || isLayerClip(clip))) {
      // A tiled layer, as the brush's native stroke: the ink goes straight
      // into the tiles, and stays on screen as the overlay until it lands.
      ctx.history.push();
      ctx.store.materialize(layer);
      ctx.store.detachTarget(layer, target, true);
      // Read after both: growing an empty layer and the copy-on-write detach
      // each put a new surface on the layer.
      const tiled = surfaceOf()!;
      const landing = { layerId: layer.id, target, buffer: ink, alpha, origin: o };
      this.landing = landing;
      void (async () => {
        let src = ink;
        if (isLayerClip(clip)) { await clip.ready(area); src = clippedRegion(ink, clip, newCanvas(1, 1), o.x, o.y); }
        await tiled.commit(src, o, area, 'source-over', alpha);
        await tiled.ready(area);
      })().catch(console.error).finally(() => {
        if (this.landing === landing) this.landing = null;
        ctx.requestRender(false);
      });
      ctx.store.touchSurface(layer);
    } else {
      // A canvas layer, or a selection or alpha lock only a canvas can apply.
      ctx.store.uncrop(layer);
      const before = keep ? layer.canvas : null;
      ctx.history.push();
      ctx.store.materialize(layer);
      ctx.store.detachTarget(layer, target, true);
      const surface = ctx.store.surface(layer, target);
      if (surface) {
        const src = isLayerClip(clip) ? clippedRegion(ink, clip, this.scratch, o.x, o.y) : clip ? clipped(ink, clip, this.scratch, o.x, o.y) : ink;
        const c = ctx2d(surface);
        c.save();
        c.globalAlpha = alpha;
        c.drawImage(src, o.x, o.y);
        c.restore();
        markDirty(surface, area);
        ctx.store.touchPixels(surface, area);
        if (before && layer.canvas !== before) ctx.store.preserveAlpha(layer, before);
      }
    }
    if (this.inPaintMode() && paintMode.coloured && target !== 'mask') noteColour(ctx.brushSettings.color);
    ctx.store.settle(layer);
    this.onCancel(ctx);
    ctx.store.emit();
    ctx.requestRender(false);
  }

  /** A finished stroke on its way into a tiled layer, still shown until it lands. */
  private landing: { layerId: number; target: EditTarget; buffer: HTMLCanvasElement; alpha: number; origin: { x: number; y: number } } | null = null;
}


export function rgbOf(color: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(color.trim());
  if (m) { const v = parseInt(m[1]!, 16); return [v >> 16, (v >> 8) & 255, v & 255]; }
  const c = ctx2d(newCanvas(1, 1));
  c.fillStyle = color;
  c.fillRect(0, 0, 1, 1);
  const d = c.getImageData(0, 0, 1, 1).data;
  return [d[0]!, d[1]!, d[2]!];
}

export const saiCurveTool = new SaiLineworkTool('sai-curve', 'SAI Curve', 'curve');
export const saiLineTool = new SaiLineworkTool('sai-line', 'SAI Line', 'line');
export const saiPenTool = new SaiLineworkTool('sai-pen', 'SAI Pen', 'pen');
