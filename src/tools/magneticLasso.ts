import type { StrokeSample } from '../core/brush';
import { clamp, ctx2d, newCanvas } from '../core/canvas';
import { maskFromPolygon, type SelectionOp } from '../core/selection';
import type { PointerMods } from '../core/types';
import { hint, sign, slider } from '../ui/controls';
import { commitSelection, opButtons, opFor } from './selectionKit';
import type { SelectionGuide, Tool, ToolContext } from './types';

const EDGE_CAP = 1600;

/** Magnetic lasso: follows nearby RGB contrast edges on a frozen composite. */
export class MagneticLassoTool implements Tool {
  readonly id = 'magnetic-lasso';
  readonly label = 'Magnetic Lasso';
  readonly group = 'lasso';
  readonly shortcut = 'l';
  readonly icon = '<path d="M5 16 7 6l8 2 4 9-8 2z" stroke-dasharray="2 2"/><path d="M13 3v4a3 3 0 0 0 6 0V3m-6 2h2m2 0h2"/>';
  readonly hint = 'Click to start, then follow the edge. Click places an anchor. Enter, double-click or the first point closes; Escape cancels.';
  private op: SelectionOp = 'replace';
  private gestureOp: SelectionOp = 'replace';
  private width = 12;
  private feather = 0;
  private points: number[] = [];
  private anchors: number[] = [];
  private edges: Float32Array | null = null;
  private mapWidth = 0;
  private mapHeight = 0;
  private sx = 1;
  private sy = 1;
  private previous: StrokeSample | null = null;
  private lastClick: { x: number; y: number; time: number } | null = null;

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.append(sign(this.label), opButtons(this.op, op => { this.op = op; ctx.refreshOptions(); }));
    host.append(slider({ label: 'Width', min: 2, max: 64, value: this.width, unit: ' px', onInput: n => { this.width = n; } }));
    host.append(slider({ label: 'Feather', min: 0, max: 100, value: this.feather, unit: ' px', onInput: n => { this.feather = n; } }));
    host.append(hint(this.hint), hint('Width is the edge search radius in document pixels. Shift adds, Alt subtracts, Shift+Alt intersects. Backspace removes the last anchor segment.'));
  }

  private prepare(ctx: ToolContext): void {
    const source = ctx.composite();
    const ratio = Math.min(1, EDGE_CAP / Math.max(source.width, source.height));
    this.mapWidth = Math.max(1, Math.round(source.width * ratio));
    this.mapHeight = Math.max(1, Math.round(source.height * ratio));
    this.sx = this.mapWidth / ctx.store.doc.width;
    this.sy = this.mapHeight / ctx.store.doc.height;
    const copy = newCanvas(this.mapWidth, this.mapHeight);
    ctx2d(copy).drawImage(source, 0, 0, copy.width, copy.height);
    const data = ctx2d(copy).getImageData(0, 0, copy.width, copy.height).data;
    const w = this.mapWidth, h = this.mapHeight;
    this.edges = new Float32Array(w * h);
    // RGB contrast catches colour boundaries that luminance alone can miss.
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      let strength = 0;
      const i = (y * w + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const p = i + ch;
        const gx = -data[p - w * 4 - 4]! + data[p - w * 4 + 4]! - 2 * data[p - 4]! + 2 * data[p + 4]! - data[p + w * 4 - 4]! + data[p + w * 4 + 4]!;
        const gy = -data[p - w * 4 - 4]! - 2 * data[p - w * 4]! - data[p - w * 4 + 4]! + data[p + w * 4 - 4]! + 2 * data[p + w * 4]! + data[p + w * 4 + 4]!;
        strength = Math.max(strength, Math.hypot(gx, gy) / 1443);
      }
      this.edges[y * w + x] = strength;
    }
  }

  private snap(p: StrokeSample): [number, number] {
    const edges = this.edges;
    if (!edges) return [p.x, p.y];
    const px = p.x * this.sx, py = p.y * this.sy;
    const radiusX = Math.max(1, this.width * this.sx), radiusY = Math.max(1, this.width * this.sy);
    const x0 = Math.max(1, Math.floor(px - radiusX)), x1 = Math.min(this.mapWidth - 2, Math.ceil(px + radiusX));
    const y0 = Math.max(1, Math.floor(py - radiusY)), y1 = Math.min(this.mapHeight - 2, Math.ceil(py + radiusY));
    let best = 0.025, bx = p.x, by = p.y;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const distance = ((x - px) / radiusX) ** 2 + ((y - py) / radiusY) ** 2;
      if (distance > 1) continue;
      const score = edges[y * this.mapWidth + x]! / (1 + distance * 2);
      if (score > best) { best = score; bx = (x + 0.5) / this.sx; by = (y + 0.5) / this.sy; }
    }
    return [bx, by];
  }

  private trace(p: StrokeSample, ctx: ToolContext): void {
    if (!this.points.length || !this.previous) return;
    const from = this.previous;
    const length = Math.hypot(p.x - from.x, p.y - from.y);
    // A coarse pointer event still leaves a continuous edge-following path.
    const count = Math.min(256, Math.max(1, Math.ceil(length / Math.max(2, 2 / this.sx))));
    for (let i = 1; i <= count; i++) {
      const q = { ...p, x: clamp(from.x + (p.x - from.x) * i / count, 0, ctx.store.doc.width), y: clamp(from.y + (p.y - from.y) * i / count, 0, ctx.store.doc.height) };
      const [x, y] = this.snap(q), n = this.points.length;
      if (Math.hypot(x - this.points[n - 2]!, y - this.points[n - 1]!) >= 0.5) this.points.push(x, y);
    }
    this.previous = p;
    ctx.requestOverlay();
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    if (!this.points.length) {
      this.prepare(ctx); this.gestureOp = opFor(mods, this.op);
      this.points = this.snap(p); this.previous = p; this.anchors = [2];
      this.lastClick = { x: p.x, y: p.y, time: performance.now() };
      ctx.requestOverlay(); return;
    }
    const now = performance.now(), last = this.lastClick;
    const double = last && now - last.time < 350 && Math.hypot(p.x - last.x, p.y - last.y) * ctx.docScale() < 8;
    const nearStart = this.points.length >= 6 && Math.hypot(p.x - this.points[0]!, p.y - this.points[1]!) * ctx.docScale() < 8;
    this.trace(p, ctx);
    if ((double && this.points.length >= 6) || nearStart) { this.close(ctx); return; }
    this.anchors.push(this.points.length);
    this.lastClick = { x: p.x, y: p.y, time: now };
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void { this.trace(p, ctx); }
  onPointerHover(p: StrokeSample, ctx: ToolContext): void { this.trace(p, ctx); }
  onPointerUp(): void {}

  private close(ctx: ToolContext): void {
    if (this.points.length < 6) { this.onCancel(ctx); return; }
    const points = this.points;
    this.onCancel(ctx);
    commitSelection(ctx, maskFromPolygon(points, ctx.store.doc), this.gestureOp, { feather: this.feather });
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (!this.points.length) return false;
    if (e.key === 'Enter') { this.close(ctx); return true; }
    if (e.key === 'Escape') { this.onCancel(ctx); return true; }
    if (e.key === 'Backspace' || e.key === 'Delete') {
      const n = this.anchors[this.anchors.length - 1] ?? 2;
      if (this.points.length > n) this.points.length = n;
      else if (this.anchors.length > 1) { this.anchors.pop(); this.points.length = this.anchors[this.anchors.length - 1]!; }
      else { this.onCancel(ctx); return true; }
      this.previous = { x: this.points[this.points.length - 2]!, y: this.points[this.points.length - 1]!, pressure: 1 };
      ctx.requestOverlay(); return true;
    }
    return false;
  }

  onCancel(ctx: ToolContext): void {
    this.points = []; this.anchors = []; this.edges = null; this.previous = null; this.lastClick = null;
    ctx.requestOverlay();
  }

  guide(): SelectionGuide | null { return this.points.length ? { shape: { kind: 'polygon', points: this.points }, preview: null } : null; }
}

export const magneticLassoTool = new MagneticLassoTool();
