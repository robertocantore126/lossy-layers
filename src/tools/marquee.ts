import type { StrokeSample } from '../core/brush';
import { maskFromPolygon, maskFromRect, type SelectionOp } from '../core/selection';
import type { MarqueeShape, PointerMods } from '../core/types';
import { checkbox, el, slider } from '../ui/controls';
import { commitSelection, deselect, dragRect, ellipsePoints, maskFromEllipse, opButtons, opFor } from './selectionKit';
import type { SelectionGuide, Tool, ToolContext } from './types';

/*
 * The plain selection tools, Photoshop's M and L groups: Rectangular and
 * Elliptical Marquee, Lasso and Polygonal Lasso. No model involved; the AI
 * ones are in the W group (Object Selection, Quick Selection, Magic Wand).
 */

const RECT_ICON = '<rect x="4" y="5" width="16" height="14" stroke-dasharray="2.5 2"/>';
const ELLIPSE_ICON = '<ellipse cx="12" cy="12" rx="8.5" ry="6.5" stroke-dasharray="2.5 2"/>';
const LASSO_ICON = '<path d="M7 17c-3-2-4-6-1-9s10-4 13-1 0 8-5 9c-2 .5-4 0-5-1"/><path d="M7 17c-1 1.5-1 3 1 4"/>';
const POLY_ICON = '<path d="M5 18 7 6l7 3 5-4 1 10-8 4z" stroke-dasharray="2.5 2"/>';

/** Shared state and options of one selection tool. */
abstract class SelectTool implements Tool {
  abstract readonly id: string;
  abstract readonly label: string;
  abstract readonly icon: string;
  abstract readonly hint: string;
  abstract readonly shortcut: string;
  abstract readonly group: string;
  protected op: SelectionOp = 'replace';
  protected feather = 0;
  protected antiAlias = true;

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.appendChild(el('p', 'sign', this.label));
    host.appendChild(opButtons(this.op, (op) => {
      this.op = op;
      ctx.refreshOptions();
    }));
    host.appendChild(slider({
      label: 'Feather', min: 0, max: 250, value: this.feather, unit: ' px',
      onInput: (n) => { this.feather = n; },
    }));
    this.extraOptions(host, ctx);
  }

  protected extraOptions(_host: HTMLElement, _ctx: ToolContext): void {}

  abstract onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void;
  abstract onPointerMove(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void;
  abstract onPointerUp(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void;
}

// ------------------------------------------------------------------ marquee

class MarqueeTool extends SelectTool {
  readonly group = 'marquee';
  readonly shortcut = 'm';
  private drag: { start: StrokeSample; cur: StrokeSample; op: SelectionOp; shift: boolean; alt: boolean; mods?: PointerMods } | null = null;

  constructor(
    readonly id: string,
    readonly label: string,
    readonly icon: string,
    private readonly ellipse: boolean,
  ) {
    super();
  }

  get hint(): string {
    return `Drag to select. Shift adds, Alt subtracts, Shift+Alt intersects; once dragging, Shift makes it ${this.ellipse ? 'a circle' : 'a square'} and Alt draws from the centre. A click deselects.`;
  }

  protected override extraOptions(host: HTMLElement): void {
    if (this.ellipse) host.appendChild(checkbox('Anti-alias', this.antiAlias, (v) => { this.antiAlias = v; }));
  }

  onPointerDown(p: StrokeSample, _ctx: ToolContext, mods?: PointerMods): void {
    this.drag = { start: p, cur: p, op: opFor(mods, this.op), shift: !!mods?.shift, alt: !!mods?.alt, mods };
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    if (!this.drag) return;
    this.drag.cur = p;
    this.drag.mods = mods;
    ctx.requestOverlay();
  }

  onPointerUp(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    d.cur = p;
    const r = dragRect(d.start, d.cur, mods ?? d.mods, d.shift, d.alt);
    if (r.width < 2 || r.height < 2) {
      // A click with a marquee drops the selection, as in Photoshop.
      if (d.op === 'replace') deselect(ctx);
      ctx.requestOverlay();
      return;
    }
    const doc = ctx.store.doc;
    const mask = this.ellipse
      ? maskFromEllipse(r.x, r.y, r.width, r.height, doc, this.antiAlias)
      : maskFromRect(r.x, r.y, r.width, r.height, doc);
    commitSelection(ctx, mask, d.op, { feather: this.feather });
  }

  guide(): SelectionGuide | null {
    const d = this.drag;
    if (!d) return null;
    const r = dragRect(d.start, d.cur, d.mods, d.shift, d.alt);
    const shape: MarqueeShape = this.ellipse
      ? { kind: 'polygon', points: ellipsePoints(r.x, r.y, r.width, r.height) }
      : { kind: 'rect', ...r };
    return { shape, preview: null };
  }

  onCancel(ctx: ToolContext): void { this.drag = null; ctx.requestOverlay(); }
}

// -------------------------------------------------------------------- lasso

class LassoTool extends SelectTool {
  readonly id = 'lasso';
  readonly label = 'Lasso';
  readonly icon = LASSO_ICON;
  readonly hint = 'Drag freehand or click to place checkpoints (path stays open). Double-click, click the start dot, or press Enter to close; Backspace undoes a checkpoint, Esc cancels.';
  readonly shortcut = 'l';
  readonly group = 'lasso';
  private points: number[] = [];
  private checkpoints: number[] = [];
  /** Index in `points` where each checkpoint segment begins, for Backspace undo. */
  private segmentStarts: number[] = [];
  private gestureOp: SelectionOp = 'replace';
  private drawing = false;
  private dragged = false;
  private downAt: StrokeSample | null = null;
  private hover: StrokeSample | null = null;
  private lastClick = 0;

  pendingClicks(): boolean { return this.points.length > 0; }

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    const now = performance.now();
    const isDouble = now - this.lastClick < 350;
    this.lastClick = now;
    this.downAt = p;
    this.dragged = false;

    if (!this.points.length) {
      this.gestureOp = opFor(mods, this.op);
      this.points = [p.x, p.y];
      this.checkpoints = [p.x, p.y];
      this.segmentStarts = [0];
      this.drawing = true;
      ctx.requestOverlay();
      return;
    }

    const nearStart = Math.hypot(p.x - this.points[0]!, p.y - this.points[1]!) * ctx.docScale() < 9;
    if (isDouble || nearStart) {
      this.close(ctx);
      return;
    }

    // Single click: add a checkpoint and allow continuing with either click or freehand drag.
    this.segmentStarts.push(this.points.length);
    this.points.push(p.x, p.y);
    this.checkpoints.push(p.x, p.y);
    this.drawing = true;
    ctx.requestOverlay();
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    this.hover = p;
    if (!this.drawing) {
      if (this.points.length) ctx.requestOverlay();
      return;
    }
    if (this.downAt && !this.dragged && Math.hypot(p.x - this.downAt.x, p.y - this.downAt.y) * ctx.docScale() >= 3) {
      this.dragged = true;
    }
    if (this.dragged) {
      this.points.push(p.x, p.y);
      ctx.requestOverlay();
    }
  }

  onPointerHover(p: StrokeSample, ctx: ToolContext): void {
    this.hover = p;
    if (this.points.length) ctx.requestOverlay();
  }

  onPointerUp(p: StrokeSample, ctx: ToolContext): void {
    if (!this.drawing) return;
    this.drawing = false;
    if (this.dragged) {
      this.points.push(p.x, p.y);
      this.checkpoints.push(p.x, p.y);
    }
    this.downAt = null;
    this.dragged = false;
    ctx.requestOverlay();
  }

  onPointerLeave(ctx: ToolContext): void {
    this.hover = null;
    if (this.points.length) ctx.requestOverlay();
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (!this.points.length) return false;
    if (e.key === 'Enter') { this.close(ctx); return true; }
    if (e.key === 'Escape') { this.onCancel(ctx); return true; }
    if (e.key === 'Backspace' || e.key === 'Delete') {
      const start = this.segmentStarts.pop();
      if (start !== undefined) {
        this.points.length = start;
        this.checkpoints.splice(-2, 2);
      } else {
        this.points = [];
        this.checkpoints = [];
      }
      ctx.requestOverlay();
      return true;
    }
    return false;
  }

  private close(ctx: ToolContext): void {
    const pts = this.points;
    this.points = [];
    this.checkpoints = [];
    this.segmentStarts = [];
    this.drawing = false;
    this.dragged = false;
    this.downAt = null;
    this.hover = null;
    if (pts.length < 6) {
      if (this.gestureOp === 'replace') deselect(ctx);
      ctx.requestOverlay();
      return;
    }
    commitSelection(ctx, maskFromPolygon(pts, ctx.store.doc), this.gestureOp, { feather: this.feather });
  }

  guide(): SelectionGuide | null {
    if (!this.points.length) return null;
    const pts = !this.drawing && this.hover ? [...this.points, this.hover.x, this.hover.y] : this.points;
    return { shape: { kind: 'polygon', points: pts, open: true, checkpoints: this.checkpoints }, preview: null };
  }

  onCancel(ctx: ToolContext): void {
    this.points = [];
    this.checkpoints = [];
    this.segmentStarts = [];
    this.drawing = false;
    this.dragged = false;
    this.downAt = null;
    this.hover = null;
    this.lastClick = 0;
    ctx.requestOverlay();
  }
}

/**
 * Polygonal Lasso: a click per corner. Double-click, a click on the first
 * point, or Enter closes it; Backspace removes the last corner; Escape drops
 * it. Shift while placing a corner snaps the edge to 45°.
 */
class PolygonLassoTool extends SelectTool {
  readonly id = 'polygon-lasso';
  readonly label = 'Polygonal Lasso';
  readonly icon = POLY_ICON;
  readonly hint = 'Click each corner. Double-click, Enter or a click on the first point closes it; Backspace undoes a corner, Esc cancels.';
  readonly shortcut = 'l';
  readonly group = 'lasso';
  private points: number[] = [];
  pendingClicks(): boolean { return this.points.length > 0; }
  /** The operation the polygon was started with. */
  private gestureOp: SelectionOp = 'replace';
  private hover: StrokeSample | null = null;
  private lastClick = 0;

  private snap(p: StrokeSample, mods?: PointerMods): { x: number; y: number } {
    const n = this.points.length;
    if (!mods?.shift || n < 2) return p;
    const lx = this.points[n - 2]!;
    const ly = this.points[n - 1]!;
    const a = Math.round(Math.atan2(p.y - ly, p.x - lx) / (Math.PI / 4)) * (Math.PI / 4);
    const len = Math.hypot(p.x - lx, p.y - ly);
    return { x: lx + Math.cos(a) * len, y: ly + Math.sin(a) * len };
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    const now = performance.now();
    const double = now - this.lastClick < 350;
    this.lastClick = now;
    if (!this.points.length) {
      this.gestureOp = opFor(mods, this.op);
      this.points = [p.x, p.y];
      ctx.requestOverlay();
      return;
    }
    const near = Math.hypot(p.x - this.points[0]!, p.y - this.points[1]!) * ctx.docScale() < 8;
    if (double || near) {
      this.close(ctx);
      return;
    }
    const q = this.snap(p, mods);
    this.points.push(q.x, q.y);
    ctx.requestOverlay();
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    this.hover = p;
    if (this.points.length) ctx.requestOverlay();
  }

  onPointerUp(): void {}

  onPointerHover(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    if (!this.points.length) return;
    const q = this.snap(p, mods);
    this.hover = { ...p, x: q.x, y: q.y };
    ctx.requestOverlay();
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (!this.points.length) return false;
    if (e.key === 'Enter') {
      this.close(ctx);
      return true;
    }
    if (e.key === 'Escape') {
      this.points = [];
      ctx.requestOverlay();
      return true;
    }
    if (e.key === 'Backspace' || e.key === 'Delete') {
      this.points.splice(-2, 2);
      ctx.requestOverlay();
      return true;
    }
    return false;
  }

  onPointerLeave(ctx: ToolContext): void {
    this.hover = null;
    ctx.requestOverlay();
  }

  private close(ctx: ToolContext): void {
    const pts = this.points;
    this.points = [];
    this.hover = null;
    if (pts.length < 6) {
      ctx.requestOverlay();
      return;
    }
    commitSelection(ctx, maskFromPolygon(pts, ctx.store.doc), this.gestureOp, { feather: this.feather });
  }

  guide(): SelectionGuide | null {
    if (!this.points.length) return null;
    const pts = this.hover ? [...this.points, this.hover.x, this.hover.y] : this.points;
    return { shape: { kind: 'polygon', points: pts, open: true, checkpoints: this.points }, preview: null };
  }

  onCancel(ctx: ToolContext): void { this.points = []; this.hover = null; this.lastClick = 0; ctx.requestOverlay(); }
}

export const rectMarqueeTool = new MarqueeTool('rect-marquee', 'Rectangular Marquee', RECT_ICON, false);
export const ellipseMarqueeTool = new MarqueeTool('ellipse-marquee', 'Elliptical Marquee', ELLIPSE_ICON, true);
export const lassoTool = new LassoTool();
export const polygonLassoTool = new PolygonLassoTool();
