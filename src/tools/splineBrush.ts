import type { StrokeSample } from '../core/brush';
import { persistSoon, recall, remember } from '../core/brush-memory';
import { CanvasWall } from '../core/tiles/surface';
import { isLocked } from '../core/layerTree';
import { splinePath, taperPressure, type SplinePoint } from '../core/spline';
import { scrubField, vline } from '../ui/controls';
import { SelectionClipUnavailable } from './clip';
import { PaintTool } from './paint';
import type { SelectionGuide, ToolContext } from './types';

/** How near the pointer has to be to a point to take hold of it, on screen. */
const GRAB_SCREEN_PX = 8;
/** A second press this soon, on the last point, finishes the curve. */
const DOUBLE_MS = 350;

const SPLINE_ICON = '<path d="M4 18C8 4 14 20 20 6"/><circle cx="4" cy="18" r="1.500"/><circle cx="12" cy="12" r="1.500"/><circle cx="20" cy="6" r="1.500"/>';

/**
 * A guided brush, as Clip Studio's Spline: each click puts a point on a curve
 * that passes through all of them, and finishing it paints one ordinary brush
 * stroke along that curve. Nothing stays editable afterwards: it is raster
 * paint on the layer, one undo step, in the Pixel Brush's hard square pixels.
 */
class SplineBrushTool extends PaintTool {
  private points: SplinePoint[] = [];
  pendingClicks(): boolean { return this.points.length > 0; }
  private hover: SplinePoint | null = null;
  /** The point the press is holding, while it is held. */
  private held = -1;
  private lastPress = 0;
  private readonly taper = recall('spline-brush.taper', { start: 0, end: 0 });

  constructor() {
    super(
      'spline-brush', 'Spline Brush', SPLINE_ICON,
      'Click to place points on a curve; drag a point to move it. Double-click or Enter paints the stroke, Backspace removes the last point, Esc drops the curve.',
      'b', 'spline', 'brush',
    );
    remember('spline-brush.taper', () => this.taper);
  }

  override buildBar(host: HTMLElement, ctx: ToolContext): void {
    super.buildBar(host, ctx);
    const field = (label: string, key: 'start' | 'end'): HTMLElement => scrubField({
      label, min: 0, max: 100, value: Math.round(this.taper[key] * 100), unit: '%', width: 40,
      onInput: (n) => { this.taper[key] = n / 100; persistSoon(); },
    });
    host.append(vline(), field('Taper start', 'start'), field('Taper end', 'end'));
  }

  override onPointerDown(p: StrokeSample, ctx: ToolContext): void {
    const reach = GRAB_SCREEN_PX / Math.max(1e-3, ctx.docScale());
    const near = (q: SplinePoint): boolean => Math.hypot(p.x - q.x, p.y - q.y) <= reach;
    const now = performance.now(), last = this.points[this.points.length - 1];
    const double = !!last && near(last) && now - this.lastPress < DOUBLE_MS;
    this.lastPress = now;
    if (double) { this.finish(ctx); return; }
    let at = -1;
    for (let i = 0; i < this.points.length; i++) if (near(this.points[i]!) && (at < 0 || Math.hypot(p.x - this.points[i]!.x, p.y - this.points[i]!.y) < Math.hypot(p.x - this.points[at]!.x, p.y - this.points[at]!.y))) at = i;
    if (at < 0) {
      if (!this.points.length && !this.canPaint(ctx)) return;
      this.points.push({ x: p.x, y: p.y });
      at = this.points.length - 1;
    }
    this.held = at;
    ctx.requestOverlay();
  }

  override onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    if (this.held < 0) return;
    this.points[this.held] = { x: p.x, y: p.y };
    ctx.requestOverlay();
  }

  override onPointerUp(): void {
    this.held = -1;
  }

  onPointerHover(p: StrokeSample, ctx: ToolContext): void {
    if (!this.points.length) return;
    this.hover = { x: p.x, y: p.y };
    ctx.requestOverlay();
  }

  onPointerLeave(ctx: ToolContext): void {
    this.hover = null;
    if (this.points.length) ctx.requestOverlay();
  }

  override onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (this.points.length) {
      if (e.key === 'Enter') { this.finish(ctx); return true; }
      if (e.key === 'Escape') { this.onCancel(ctx); return true; }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        this.points.pop();
        this.held = -1;
        ctx.requestOverlay();
        return true;
      }
    }
    return super.onKey(e, ctx);
  }

  override onCancel(ctx: ToolContext): void {
    this.points = [];
    this.hover = null;
    this.held = -1;
    super.onCancel(ctx);
    ctx.requestOverlay();
  }

  guide(): SelectionGuide | null {
    if (!this.points.length) return null;
    const shown = this.hover && this.held < 0 ? [...this.points, this.hover] : this.points;
    const curve = splinePath(shown, 2);
    return {
      shape: null,
      preview: null,
      warp: { base: [], quad: [], pins: [], mesh: { lines: curve.length > 1 ? [curve] : [], corners: this.points, handles: [] } },
    };
  }

  /** Says why not, once, when the active layer cannot take the stroke. */
  private canPaint(ctx: ToolContext): boolean {
    const layer = ctx.store.activeLayer();
    if (!layer) return false;
    const why = ctx.store.targetLockReason(layer, ctx.target);
    if (why) ctx.status?.(why);
    return !why;
  }

  /** The curve becomes one brush stroke, and the points are gone. */
  private finish(ctx: ToolContext): void {
    const points = this.points;
    this.points = [];
    this.hover = null;
    this.held = -1;
    ctx.requestOverlay();
    const layer = ctx.store.activeLayer();
    const path = splinePath(points, 1);
    if (!layer || path.length < 2 || !this.canPaint(ctx)) return;

    let length = 0;
    for (let i = 1; i < path.length; i++) length += Math.hypot(path[i]!.x - path[i - 1]!.x, path[i]!.y - path[i - 1]!.y);
    let walked = 0;
    const sample = (i: number): StrokeSample => {
      if (i > 0) walked += Math.hypot(path[i]!.x - path[i - 1]!.x, path[i]!.y - path[i - 1]!.y);
      return { x: path[i]!.x, y: path[i]!.y, pressure: taperPressure(walked, length, this.taper.start, this.taper.end) };
    };
    try {
      // Lock Transparent Pixels, which the app only applies around a press: the
      // stroke may also be finished from the keyboard.
      let keep: HTMLCanvasElement | null = null;
      if (ctx.target === 'pixels' && isLocked(ctx.store.doc, layer, 'transparency')) {
        ctx.store.uncrop(layer);
        keep = layer.canvas;
      }
      super.onPointerDown(sample(0), ctx);
      for (let i = 1; i < path.length - 1; i++) super.onPointerMove(sample(i), ctx);
      super.onPointerUp(sample(path.length - 1), ctx);
      if (keep && layer.canvas !== keep) {
        ctx.store.preserveAlpha(layer, keep);
        ctx.requestRender(false);
      }
    } catch (error) {
      if (!(error instanceof SelectionClipUnavailable) && !(error instanceof CanvasWall)) throw error;
      ctx.status?.(error.message);
      super.onCancel(ctx);
    }
  }
}

export const splineBrushTool = new SplineBrushTool();
