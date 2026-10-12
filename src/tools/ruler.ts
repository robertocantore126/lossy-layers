import type { StrokeSample } from '../core/brush';
import type { Point } from '../core/types';
import { hint, sign } from '../ui/controls';
import type { SelectionGuide, Tool, ToolContext } from './types';

class RulerTool implements Tool {
  readonly id = 'ruler'; readonly label = 'Ruler'; readonly group = 'eyedropper'; readonly shortcut = 'i';
  readonly icon = '<path d="m3 16 13-13 5 5L8 21zM7 12l3 3M11 8l3 3M15 4l3 3"/>';
  readonly hint = 'Drag to measure document pixels and angle.';
  private start: Point | null = null; private end: Point | null = null;
  buildOptions(host: HTMLElement): void {
    host.append(sign(this.label), hint(this.hint));
    if (this.start && this.end) { const dx = this.end.x - this.start.x, dy = this.end.y - this.start.y;
      host.append(hint(`Length: ${Math.hypot(dx, dy).toFixed(2)} px · Angle: ${(Math.atan2(dy, dx) * 180 / Math.PI).toFixed(2)}° · ΔX: ${dx.toFixed(1)} · ΔY: ${dy.toFixed(1)}`)); }
  }
  onPointerDown(p: StrokeSample, ctx: ToolContext): void { this.start = { x: p.x, y: p.y }; this.end = this.start; ctx.requestOverlay(); }
  onPointerMove(p: StrokeSample, ctx: ToolContext): void { if (!this.start) return; this.end = { x: p.x, y: p.y }; ctx.requestOverlay(); }
  onPointerUp(p: StrokeSample, ctx: ToolContext): void { this.onPointerMove(p, ctx); ctx.refreshOptions(); }
  guide(): SelectionGuide | null { return this.start && this.end ? { shape: { kind: 'polygon', points: [this.start.x, this.start.y, this.end.x, this.end.y] }, preview: null } : null; }
  onCancel(ctx: ToolContext): void { this.start = this.end = null; ctx.requestOverlay(); }
  onKey(e: KeyboardEvent, ctx: ToolContext): boolean { if (e.key === 'Escape' && this.start) { this.onCancel(ctx); ctx.refreshOptions(); return true; } return false; }
}
export const rulerTool = new RulerTool();
