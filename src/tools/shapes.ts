// PERF-TODO: tile-native pixel algorithms; this tool uses the materialize/commit compatibility bridge.
import type { StrokeSample } from '../core/brush';
import { ctx2d, newCanvas, resizeCanvas } from '../core/canvas';
import { toLayerSpace } from '../core/compositor';
import type { EditTarget, Point, PointerMods, StrokeOverlay } from '../core/types';
import { checkbox, colorField, hint, selectField, sign, slider } from '../ui/controls';
import { clipped, clippedRegion, isLayerClip, selectionClip, type LayerClip } from './clip';
import type { Tool, ToolContext } from './types';

type Shape = 'rectangle' | 'ellipse' | 'triangle' | 'polygon' | 'line' | 'custom';
class ShapeTool implements Tool {
  readonly group = 'shapes'; readonly shortcut = 'u';
  readonly hint = 'Drag to draw on the active layer. Shift constrains proportions; Escape cancels. Raster shapes respect selections and support Undo.';
  readonly icon: string;
  private fill = true; private width = 3; private sides = 6;
  private preset = 'star';
  /**
   * `bounded`: a layer no canvas can hold (above 16384 px). The buffer then
   * covers only the shape, placed at `originX`/`originY`, and is committed
   * into the tiles instead of drawn into a layer-sized canvas.
   */
  private drag: { start: Point; end: Point; layerId: number; target: EditTarget; constrain: boolean; opacity: number; buffer: HTMLCanvasElement; clip: HTMLCanvasElement | LayerClip | null; bounded?: boolean; originX: number; originY: number } | null = null;
  private scratch = newCanvas(1, 1);
  constructor(readonly id: string, readonly label: string, private kind: Shape) {
    this.icon = kind === 'ellipse' ? '<ellipse cx="12" cy="12" rx="9" ry="7"/>' : kind === 'line' ? '<path d="m3 21 18-18"/>' : kind === 'triangle' ? '<path d="m12 3 10 18H2z"/>' : '<rect x="3" y="5" width="18" height="14"/>';
  }
  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.append(sign(this.label));
    if (this.kind !== 'line') host.append(checkbox('Filled', this.fill, v => { this.fill = v; }));
    host.append(slider({ label: 'Stroke width', min: 1, max: 100, value: this.width, unit: ' px', onInput: n => { this.width = n; } }),
      colorField('Colour', ctx.brushSettings.color, v => { ctx.brushSettings.color = v; }));
    if (this.kind === 'polygon') host.append(slider({ label: 'Sides', min: 3, max: 12, value: this.sides, onInput: n => { this.sides = n; } }));
    if (this.kind === 'custom') host.append(selectField('Shape preset', [{ value: 'star', label: 'Star' }, { value: 'arrow', label: 'Arrow' }, { value: 'heart', label: 'Heart' }], this.preset, v => { this.preset = v; }));
    host.append(hint(this.hint));
  }
  /** Puts back the size the layer had before this drag, see `coverForPainting`. */
  private uncover: () => void = () => {};
  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    const layer = ctx.store.activeLayer(); if (!layer) return;
    // A new empty layer is one pixel until something lands on it: `materialize` below gives it its size.
    const lazy = layer.surface?.width === 1 && layer.surface.height === 1;
    this.uncover = lazy ? () => {} : ctx.store.coverForPainting(layer, ctx.target);
    const s = layer.surface;
    if (s && ctx.target === 'pixels' && Math.max(s.width, s.height) > 16384) {
      const local = toLayerSpace(p, layer);
      this.drag = { start: local, end: local, layerId: layer.id, target: ctx.target, constrain: mods?.shift ?? false, opacity: ctx.brushSettings.opacity, buffer: newCanvas(1, 1), clip: selectionClip(ctx.store, layer), bounded: true, originX: 0, originY: 0 };
      return;
    }
    // Uncropped first: the restore below puts back the canvas, not the position.
    ctx.store.uncrop(layer);
    const originalCanvas = layer.canvas, originalMask = layer.mask;
    ctx.store.materialize(layer);
    const surface = ctx.store.surface(layer, ctx.target);
    if (!surface) { layer.canvas = originalCanvas; layer.mask = originalMask; return; }
    const local = toLayerSpace(p, layer);
    this.drag = { start: local, end: local, layerId: layer.id, target: ctx.target, constrain: mods?.shift ?? false, opacity: ctx.brushSettings.opacity, buffer: newCanvas(surface.width, surface.height), clip: selectionClip(ctx.store, layer), originX: 0, originY: 0 };
    layer.canvas = originalCanvas; layer.mask = originalMask;
  }
  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    const d = this.drag, layer = d && ctx.store.layerById(d.layerId); if (!d || !layer) return;
    d.end = toLayerSpace(p, layer); this.paint(ctx); ctx.requestRender(true);
  }
  private paint(ctx: ToolContext): void {
    const d = this.drag; if (!d) return;
    let dx = d.end.x - d.start.x, dy = d.end.y - d.start.y;
    if (d.constrain) {
      if (this.kind === 'line') { const length = Math.hypot(dx, dy), angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * Math.PI / 4; dx = Math.cos(angle) * length; dy = Math.sin(angle) * length; }
      else { const size = Math.max(Math.abs(dx), Math.abs(dy)); dx = Math.sign(dx || 1) * size; dy = Math.sign(dy || 1) * size; }
    }
    const x = Math.min(d.start.x, d.start.x + dx), y = Math.min(d.start.y, d.start.y + dy), w = Math.abs(dx), h = Math.abs(dy);
    if (d.bounded) {
      // Just the shape and its stroke: the buffer follows the drag.
      const m = Math.ceil(this.width) + 2 + (this.kind === 'custom' ? Math.ceil(0.4 * Math.max(w, h)) : 0), ox = Math.floor(Math.min(x, d.start.x + Math.min(0, dx)) - m), oy = Math.floor(Math.min(y, d.start.y + Math.min(0, dy)) - m);
      resizeCanvas(d.buffer, Math.max(1, Math.ceil(w + 2 * m) + 2), Math.max(1, Math.ceil(h + 2 * m) + 2));
      d.originX = ox; d.originY = oy;
    }
    const c = ctx2d(d.buffer); c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, d.buffer.width, d.buffer.height);
    c.setTransform(1, 0, 0, 1, -d.originX, -d.originY);
    c.fillStyle = c.strokeStyle = d.target === 'mask' ? '#ffffff' : ctx.brushSettings.color;
    c.lineWidth = this.width; c.lineCap = 'round'; c.lineJoin = 'round'; c.beginPath();
    if (this.kind === 'rectangle') c.rect(x, y, w, h);
    else if (this.kind === 'ellipse') c.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    else if (this.kind === 'line') { c.moveTo(d.start.x, d.start.y); c.lineTo(d.start.x + dx, d.start.y + dy); }
    else if (this.kind === 'custom' && this.preset === 'heart') {
      c.moveTo(x + w / 2, y + h); c.bezierCurveTo(x - w * 0.35, y + h * 0.4, x + w * 0.05, y - h * 0.3, x + w / 2, y + h * 0.22);
      c.bezierCurveTo(x + w * 0.95, y - h * 0.3, x + w * 1.35, y + h * 0.4, x + w / 2, y + h); c.closePath();
    }
    else if (this.kind === 'custom' && this.preset === 'arrow') {
      const points = [[0, .3], [.6, .3], [.6, 0], [1, .5], [.6, 1], [.6, .7], [0, .7]];
      points.forEach(([px, py], i) => { if (i) c.lineTo(x + px! * w, y + py! * h); else c.moveTo(x + px! * w, y + py! * h); }); c.closePath();
    }
    else { const star = this.kind === 'custom', n = star ? 10 : this.kind === 'triangle' ? 3 : this.sides; for (let i = 0; i < n; i++) { const a = -Math.PI / 2 + i / n * Math.PI * 2, r = star && i % 2 ? .45 : 1; const px = x + w / 2 + Math.cos(a) * w / 2 * r, py = y + h / 2 + Math.sin(a) * h / 2 * r; if (i) c.lineTo(px, py); else c.moveTo(px, py); } c.closePath(); }
    if (this.fill && this.kind !== 'line') c.fill(); else c.stroke();
  }
  onPointerUp(p: StrokeSample, ctx: ToolContext): void {
    this.onPointerMove(p, ctx); const d = this.drag; this.drag = null;
    const layer = d && ctx.store.layerById(d.layerId);
    if (d && layer && d.bounded && layer.surface && Math.hypot(d.end.x - d.start.x, d.end.y - d.start.y) >= 1) {
      this.uncover(); ctx.history.push(); ctx.store.coverForPainting(layer, d.target); ctx.store.detachTarget(layer, d.target);
      // A tiled selection clips the shape tile by tile: `clippedRegion` reads the
      // mask only over the shape's own box, never the whole layer.
      const clip = d.clip, scratch = this.scratch;
      void (async () => {
        const b = isLayerClip(clip) ? await (async () => { await clip.ready({ x: d.originX, y: d.originY, w: d.buffer.width, h: d.buffer.height }); return clippedRegion(d.buffer, clip, scratch, d.originX, d.originY); })() : d.buffer;
        await layer.surface!.commit(b, { x: d.originX, y: d.originY }, { x: d.originX, y: d.originY, w: b.width, h: b.height }, 'source-over', d.opacity);
        ctx.store.emit(); ctx.requestRender(false);
      })().catch(console.error);
      ctx.store.emit();
    } else if (d && layer && Math.hypot(d.end.x - d.start.x, d.end.y - d.start.y) >= 1) {
      this.uncover(); ctx.history.push(); ctx.store.coverForPainting(layer, d.target); ctx.store.materialize(layer); ctx.store.detachTarget(layer, d.target);
      const surface = ctx.store.surface(layer, d.target);
      if (surface) { const c = ctx2d(surface); c.save(); c.globalAlpha = d.opacity; c.drawImage(isLayerClip(d.clip) ? clippedRegion(d.buffer, d.clip, this.scratch, d.originX, d.originY) : d.clip ? clipped(d.buffer, d.clip, this.scratch) : d.buffer, 0, 0); c.restore(); }
      ctx.store.settle(layer);
      ctx.store.emit();
    } else if (d) this.uncover();
    this.uncover = () => {};
    ctx.requestRender(false);
  }
  overlay(): StrokeOverlay | null { const d = this.drag; return d ? { layerId: d.layerId, target: d.target, buffer: isLayerClip(d.clip) ? clippedRegion(d.buffer, d.clip, this.scratch, d.originX, d.originY) : d.clip ? clipped(d.buffer, d.clip, this.scratch, d.originX, d.originY) : d.buffer, mode: 'source-over', alpha: d.opacity, ...(d.bounded ? { originX: d.originX, originY: d.originY } : {}) } : null; }
  onCancel(ctx: ToolContext): void { if (this.drag) this.uncover(); this.uncover = () => {}; this.drag = null; ctx.requestRender(true); }
  onKey(e: KeyboardEvent, ctx: ToolContext): boolean { if (e.key === 'Escape' && this.drag) { this.onCancel(ctx); return true; } return false; }
}

export const shapeTools: Tool[] = [new ShapeTool('rectangle-shape', 'Rectangle', 'rectangle'), new ShapeTool('ellipse-shape', 'Ellipse Shape', 'ellipse'),
  new ShapeTool('triangle-shape', 'Triangle', 'triangle'), new ShapeTool('polygon-shape', 'Polygon', 'polygon'), new ShapeTool('line-shape', 'Line', 'line'), new ShapeTool('custom-shape', 'Custom Shape', 'custom')];
