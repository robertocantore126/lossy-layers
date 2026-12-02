import type { StrokeSample } from '../core/brush';
import { edgesAsync } from './pixels';
import { clamp } from '../core/canvas';
import { maskFromPolygon, type SelectionOp } from '../core/selection';
import type { PointerMods } from '../core/types';
import { hint, sign, slider } from '../ui/controls';
import { commitSelection, opButtons, opFor } from './selectionKit';
import type { SelectionGuide, Tool, ToolContext } from './types';

/**
 * The longest side of the edge map.
 *
 * The map is one Float32 per pixel. At 1600 a 6000 px photograph was read at
 * 3.75 document pixels per sample, and the lasso stopped snapping where the
 * eye still saw an edge. 4096 reads a 4K picture at full resolution and a
 * 12000 px one at a third, for a 64 MB map that lives as long as the gesture
 * (B10).
 */
const EDGE_CAP = 4096;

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
  pendingClicks(): boolean { return this.points.length > 0; }
  private anchors: number[] = [];
  private edges: Float32Array | null = null;
  private generation = 0;
  private preparing = false;
  private edgeCache: { doc: ToolContext['store']['doc']; revision: string; edges: Float32Array; width: number; height: number } | null = null;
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

  private async prepare(ctx: ToolContext): Promise<boolean> {
    const generation = this.generation, doc = ctx.store.doc, revision = ctx.store.revision();
    this.preparing = true; ctx.status?.('Computing magnetic edges...');
    try {
      let hit = this.edgeCache;
      if (!hit || hit.doc !== doc || hit.revision !== revision) {
        const source = ctx.compositeAsync ? await ctx.compositeAsync() : ctx.composite();
        if (generation !== this.generation || doc !== ctx.store.doc || revision !== ctx.store.revision()) return false;
        hit = { doc, revision, ...await edgesAsync(source, EDGE_CAP) };
      }
      if (generation !== this.generation || doc !== ctx.store.doc || revision !== ctx.store.revision()) return false;
      this.edgeCache = hit; this.edges = hit.edges; this.mapWidth = hit.width; this.mapHeight = hit.height;
      this.sx = hit.width / doc.width; this.sy = hit.height / doc.height;
      ctx.status?.('Magnetic edges ready.'); return true;
    } catch (e) { if (generation === this.generation) ctx.status?.(String(e)); return false; }
    finally { if (generation === this.generation) this.preparing = false; }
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
    if (this.preparing) return;
    if (!this.points.length) {
      this.gestureOp = opFor(mods, this.op);
      void this.prepare(ctx).then(ready => {
        if (!ready) return;
        this.points = this.snap(p); this.previous = p; this.anchors = [2];
        this.lastClick = { x: p.x, y: p.y, time: performance.now() }; ctx.requestOverlay();
      });
      return;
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
    if (e.key === 'Escape' && this.preparing) { this.onCancel(ctx); return true; }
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
    this.generation++; this.preparing = false;
    this.points = []; this.anchors = []; this.edges = null; this.previous = null; this.lastClick = null;
    ctx.requestOverlay();
  }

  guide(): SelectionGuide | null { return this.points.length ? { shape: { kind: 'polygon', points: this.points }, preview: null } : null; }
}

export const magneticLassoTool = new MagneticLassoTool();
