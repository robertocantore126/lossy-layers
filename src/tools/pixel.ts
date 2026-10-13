// PERF-TODO: tile-native pixel algorithms; this tool uses the materialize/commit compatibility bridge.
import type { StrokeSample } from '../core/brush';
import { ctx2d, newCanvas } from '../core/canvas';
import { toLayerSpace } from '../core/compositor';
import type { EditTarget, Point, StrokeOverlay } from '../core/types';
import { colorField, hint, sign, slider } from '../ui/controls';
import { clipped, selectionClip } from './clip';
import type { Tool, ToolContext } from './types';

class PixelBrushTool implements Tool {
  readonly id = 'pixel-brush'; readonly label = 'Pixel Brush'; readonly group = 'brush'; readonly shortcut = 'b';
  readonly icon = '<path d="M4 20v-4h4v-4h4V8h4V4h4v8h-4v4h-4v4z"/>';
  readonly hint = 'Paint hard square pixels without antialiasing. Uses the active selection; Escape cancels.';
  private size = 1;
  private stroke: { layerId: number; target: EditTarget; buffer: HTMLCanvasElement; clip: HTMLCanvasElement | null; last: Point; alpha: number; color: string } | null = null;
  private scratch = newCanvas(1, 1);
  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.append(sign(this.label), slider({ label: 'Size', min: 1, max: 100, value: this.size, unit: ' px', onInput: n => { this.size = n; } }),
      colorField('Colour', ctx.brushSettings.color, v => { ctx.brushSettings.color = v; }), hint(this.hint));
  }
  onPointerDown(p: StrokeSample, ctx: ToolContext): void {
    const layer = ctx.store.activeLayer(); if (!layer) return;
    // Uncropped first: the restore below puts back the canvas, not the position.
    ctx.store.uncrop(layer);
    const originalCanvas = layer.canvas, originalMask = layer.mask;
    ctx.store.materialize(layer);
    const surface = ctx.store.surface(layer, ctx.target);
    if (surface) {
      const local = toLayerSpace(p, layer);
      this.stroke = { layerId: layer.id, target: ctx.target, buffer: newCanvas(surface.width, surface.height), clip: selectionClip(ctx.store, layer), last: local,
        alpha: ctx.brushSettings.opacity, color: ctx.target === 'mask' ? '#ffffff' : ctx.brushSettings.color };
      this.dab(local);
    }
    layer.canvas = originalCanvas; layer.mask = originalMask;
    ctx.requestRender(true);
  }
  private dab(p: Point): void {
    const s = this.stroke; if (!s) return;
    const c = ctx2d(s.buffer); c.fillStyle = s.color;
    c.fillRect(Math.floor(p.x) - Math.floor(this.size / 2), Math.floor(p.y) - Math.floor(this.size / 2), this.size, this.size);
  }
  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    const s = this.stroke, layer = s && ctx.store.layerById(s.layerId); if (!s || !layer) return;
    const local = toLayerSpace(p, layer), steps = Math.max(1, Math.ceil(Math.max(Math.abs(local.x - s.last.x), Math.abs(local.y - s.last.y))));
    for (let n = 1; n <= steps; n++) this.dab({ x: s.last.x + (local.x - s.last.x) * n / steps, y: s.last.y + (local.y - s.last.y) * n / steps });
    s.last = local; ctx.requestRender(true);
  }
  onPointerUp(p: StrokeSample, ctx: ToolContext): void {
    this.onPointerMove(p, ctx);
    const s = this.stroke, layer = s && ctx.store.layerById(s.layerId); this.stroke = null;
    if (s && layer) {
      ctx.history.push(); ctx.store.materialize(layer); ctx.store.detachTarget(layer, s.target);
      const surface = ctx.store.surface(layer, s.target);
      if (surface) { const c = ctx2d(surface); c.save(); c.globalAlpha = s.alpha; c.drawImage(s.clip ? clipped(s.buffer, s.clip, this.scratch) : s.buffer, 0, 0); c.restore(); }
      ctx.store.settle(layer);
      ctx.store.emit();
    }
    ctx.requestRender(false);
  }
  overlay(): StrokeOverlay | null { const s = this.stroke; return s ? { layerId: s.layerId, target: s.target, buffer: s.clip ? clipped(s.buffer, s.clip, this.scratch) : s.buffer, mode: 'source-over', alpha: s.alpha } : null; }
  onCancel(ctx: ToolContext): void { this.stroke = null; ctx.requestRender(true); }
  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (e.key === 'Escape' && this.stroke) { this.onCancel(ctx); return true; }
    if (e.key === '[' || e.key === ']') { this.size = Math.max(1, Math.min(100, this.size + (e.key === '[' ? -1 : 1))); ctx.refreshOptions(); return true; }
    return false;
  }
}
export const pixelBrushTool = new PixelBrushTool();
