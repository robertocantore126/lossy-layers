// PERF-TODO: tile-native pixel algorithms; this tool uses the materialize/commit compatibility bridge.
import { PathWalker, type StrokeSample } from '../core/brush';
import { tableAt, tipTable } from '../core/brush-tip';
import type { CursorOutline } from '../ui/brushCursor';
import { copyCanvas, ctx2d, clamp, newCanvas } from '../core/canvas';
import { toLayerSpace } from '../core/compositor';
import type { EditTarget, Layer, Point, PointerMods, StrokeOverlay } from '../core/types';
import { button, hint, sign, slider } from '../ui/controls';
import { canvasSelectionClip } from './clip';
import type { Tool, ToolContext } from './types';

type Mode = 'clone' | 'heal' | 'spot' | 'blur' | 'sharpen' | 'smudge' | 'dodge' | 'burn' | 'sponge' | 'background' | 'history';
interface RetouchStroke {
  layerId: number; target: EditTarget; source: HTMLCanvasElement; output: HTMLCanvasElement;
  clip: HTMLCanvasElement | null; last: Point; start: Point;
  /** Where the pointer was, which spacing walks from; `last` is the last dab. */
  pen: Point; offset: Point; changed: boolean;
}

/** Local raster retouching. Each stroke is private until released, so Escape cancels without history damage. */
export class RetouchTool implements Tool {
  readonly icon: string;
  readonly hint: string;
  private size = 40;
  /** The round tip's hardness: the same photocraft profile the brush paints with. */
  private hardness = 0;
  private strength = 0.4;
  /** Dabs a fifth of the diameter apart, measured along the path as the brush does. */
  private walker = new PathWalker(() => Math.max(0.5, this.size * 0.15));
  private sourcePoint: Point | null = null;
  private sourceLayerId = -1;
  private sourceTarget: EditTarget = 'pixels';
  private stroke: RetouchStroke | null = null;
  private historySource: Readonly<Layer> | null = null;
  constructor(readonly id: string, readonly label: string, private mode: Mode, readonly group: string, readonly shortcut?: string) {
    this.icon = mode === 'clone' ? '<path d="M5 17h14v4H5zM8 17v-3h8v3M10 14V9a4 4 0 1 1 4 0v5"/>'
      : mode === 'heal' || mode === 'spot' ? '<path d="m4 14 10-10a4 4 0 0 1 6 6L10 20a4 4 0 0 1-6-6zM8 10l6 6M10 8l6 6"/><path d="m6 16 1 1m10-10 1 1"/>'
      : mode === 'blur' ? '<path d="M12 3C9 8 5 12 5 16a7 7 0 0 0 14 0c0-4-4-8-7-13z"/>'
      : mode === 'sharpen' ? '<path d="m12 3 9 18H3zM8 15h8"/>'
      : mode === 'smudge' ? '<path d="M8 21 4 14c-1-3 2-4 3-1l1 1V5a2 2 0 0 1 4 0v7-3a2 2 0 0 1 4 0v4-2a2 2 0 0 1 4 0v6l-3 4"/>'
      : mode === 'dodge' ? '<circle cx="15" cy="8" r="5"/><path d="m11 12-7 9"/>'
      : mode === 'burn' ? '<path d="M13 3c1 5-4 5-2 9 2-1 3-2 3-4 5 5 6 9 3 12-3 3-10 1-10-4 0-4 3-7 6-13z"/>'
      : mode === 'sponge' ? '<path d="M4 7c4-4 7 0 10-1s7 1 6 5-1 7-5 8-7-2-10-1-3-7-1-11z"/><circle cx="8" cy="10" r="1"/><circle cx="15" cy="13" r="1"/><path d="M8 15h2"/>'
      : mode === 'background' ? '<path d="m3 15 9-11 9 7-9 11H9zM7 10l10 8M15 3v5m-2-2h4"/>'
      : '<path d="M4 9a8 8 0 1 1 0 6M4 3v6h6M12 7v5l3 2"/>';
    this.hint = mode === 'clone' || mode === 'heal' ? 'Alt-click to set a source, then paint. Escape cancels the stroke.' : 'Paint on the active layer; respects selections. Escape cancels the stroke.';
  }
  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.append(sign(this.label), slider({ label: 'Size', min: 1, max: 300, value: this.size, unit: ' px', onInput: n => { this.size = n; } }),
      slider({ label: 'Hardness', min: 0, max: 100, value: Math.round(this.hardness * 100), unit: '%', onInput: n => { this.hardness = n / 100; } }),
      slider({ label: 'Strength', min: 1, max: 100, value: this.strength * 100, unit: '%', onInput: n => { this.strength = n / 100; } }), hint(this.hint));
    if (this.mode === 'heal' || this.mode === 'spot') host.append(hint('Local colour blending for small defects. Does not reconstruct objects or large missing areas.'));
    if (this.mode === 'background') host.append(hint('Erases colours similar to the pixel sampled at the start of this stroke. Strength controls colour tolerance.'));
    if (this.mode === 'history') host.append(hint('Restores from a pinned pre-edit Undo snapshot, aligned in document space. A previous pixel or mask state must exist.'), button('Use latest Undo state', () => { this.captureHistory(ctx); }));
    if (this.mode === 'sponge' && ctx.target === 'mask') host.append(hint('Sponge changes colour saturation. Select the layer pixels to use it; masks have no saturation.'));
  }
  /** The tip's diameter, as the brushes show theirs. */
  brushOutline(ctx: ToolContext): CursorOutline {
    const d = this.size * ctx.docScale() * (ctx.store.activeLayer()?.scale ?? 1);
    return { width: d, height: d, angle: 0, square: false };
  }
  private captureHistory(ctx: ToolContext): void { const layer = ctx.store.activeLayer(); this.historySource = layer ? ctx.history.previousLayer(layer.id) : null; }
  onActivate(ctx: ToolContext): void { if (this.mode === 'history') this.captureHistory(ctx); }
  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    this.onCancel(ctx);
    const layer = ctx.store.activeLayer();
    if (!layer) return;
    // These tools work within the layer's canvas, so it has to be the real one.
    ctx.store.uncrop(layer);
    const local = toLayerSpace(p, layer);
    if ((this.mode === 'clone' || this.mode === 'heal') && mods?.alt) {
      this.sourcePoint = local; this.sourceLayerId = layer.id; this.sourceTarget = ctx.target; return;
    }
    if ((this.mode === 'clone' || this.mode === 'heal') && (!this.sourcePoint || this.sourceLayerId !== layer.id || this.sourceTarget !== ctx.target)) return;
    const surface = ctx.store.surface(layer, ctx.target);
    if (!surface) return;
    // Saturation has no meaning on an alpha mask.
    if (ctx.target === 'mask' && this.mode === 'sponge') return;
    let source = copyCanvas(surface);
    if (this.mode === 'history') {
      if (!this.historySource || this.historySource.id !== layer.id) this.captureHistory(ctx);
      const previous = this.historySource, old = previous && (ctx.target === 'mask' ? previous.mask : previous.canvas);
      if (!previous || !old) return;
      source = newCanvas(surface.width, surface.height);
      const c = ctx2d(source);
      c.translate((previous.x - layer.x) / layer.scale, (previous.y - layer.y) / layer.scale);
      c.scale(previous.scale / layer.scale, previous.scale / layer.scale); c.drawImage(old, 0, 0);
    }
    this.stroke = { layerId: layer.id, target: ctx.target, source, output: copyCanvas(surface), clip: canvasSelectionClip(ctx.store, layer), last: local, start: local, pen: local,
      offset: this.sourcePoint ? { x: this.sourcePoint.x - local.x, y: this.sourcePoint.y - local.y } : { x: 0, y: 0 }, changed: false };
    this.walker.reset(); this.dab(local, ctx); ctx.requestRender(true);
  }
  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    const s = this.stroke, layer = s && ctx.store.layerById(s.layerId);
    if (!s || !layer) return;
    const local = toLayerSpace(p, layer);
    this.walker.walk({ ...s.pen, pressure: 1 }, { ...local, pressure: 1 }, (q) => this.dab(q, ctx));
    s.pen = local;
    ctx.requestRender(true);
  }
  private dab(p: Point, _ctx: ToolContext): void {
    const s = this.stroke;
    if (!s) return;
    const radius = this.size / 2, w = s.output.width, h = s.output.height;
    const tip = tipTable(radius, this.hardness, 'round', false), reach = tip.reach;
    const x0 = Math.max(0, Math.floor(p.x - reach)), y0 = Math.max(0, Math.floor(p.y - reach));
    const x1 = Math.min(w, Math.ceil(p.x + reach)), y1 = Math.min(h, Math.ceil(p.y + reach));
    if (x1 <= x0 || y1 <= y0) return;
    const c = ctx2d(s.output), patch = c.getImageData(x0, y0, x1 - x0, y1 - y0);
    const data = patch.data, clip = s.clip ? ctx2d(s.clip).getImageData(x0, y0, patch.width, patch.height).data : null;
    // Only read the dab's neighbourhood; no full image scan during pointer moves.
    const source = this.mode === 'clone' || this.mode === 'heal' || this.mode === 'background' || this.mode === 'spot' || this.mode === 'history' ? s.source : s.output;
    const shift = this.mode === 'smudge' ? { x: s.last.x - p.x, y: s.last.y - p.y } : s.offset;
    const offset = this.mode === 'clone' || this.mode === 'heal' || this.mode === 'smudge' ? shift : { x: 0, y: 0 };
    const border = this.mode === 'spot' ? Math.ceil(radius) + 2 : 2;
    const sx = Math.floor(x0 + offset.x) - border, sy = Math.floor(y0 + offset.y) - border;
    const src = ctx2d(source).getImageData(sx, sy, patch.width + border * 2 + 1, patch.height + border * 2 + 1);
    const pixel = (x: number, y: number, ch: number): number => src.data[((y - sy) * src.width + x - sx) * 4 + ch] ?? 0;
    const dest = this.mode === 'heal' ? c.getImageData(x0 - 1, y0 - 1, patch.width + 2, patch.height + 2) : null;
    const seedX = clamp(Math.floor(s.start.x), 0, w - 1), seedY = clamp(Math.floor(s.start.y), 0, h - 1);
    const seed = this.mode === 'background' ? ctx2d(s.source).getImageData(seedX, seedY, 1, 1).data : null;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = ((y - y0) * patch.width + x - x0) * 4, cover = tableAt(tip, Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y));
      if (cover <= 0) continue;
      const amount = this.strength * cover * (clip ? clip[i + 3]! / 255 : 1);
      if (!amount) continue;
      const tx = Math.floor(x + offset.x), ty = Math.floor(y + offset.y);
      if ((this.mode === 'clone' || this.mode === 'heal' || this.mode === 'smudge') && (tx < 0 || ty < 0 || tx >= w || ty >= h)) continue;
      if (seed) {
        const delta = Math.max(...[0, 1, 2].map(ch => Math.abs(data[i + ch]! - seed[ch]!)));
        if (delta <= this.strength * 255) { data[i + 3] = Math.round(data[i + 3]! * (1 - cover * (clip ? clip[i + 3]! / 255 : 1))); s.changed = true; }
        continue;
      }
      const grey = data[i]! * 0.2126 + data[i + 1]! * 0.7152 + data[i + 2]! * 0.0722;
      for (let ch = 0; ch < 3; ch++) {
        const current = data[i + ch]!;
        let sum = 0, weight = 0;
        for (let yy = -1; yy <= 1; yy++) for (let xx = -1; xx <= 1; xx++) {
          const a = pixel(tx + xx, ty + yy, 3); sum += pixel(tx + xx, ty + yy, ch) * a; weight += a;
        }
        const avg = weight ? sum / weight : current;
        let target = avg;
        if (this.mode === 'spot') {
          // Sample the surrounding ring rather than smearing the defect back into itself.
          let ring = 0, ringWeight = 0;
          for (let k = 0; k < 12; k++) {
            const a = k / 12 * Math.PI * 2, rx = Math.round(x + Math.cos(a) * radius * 0.7), ry = Math.round(y + Math.sin(a) * radius * 0.7);
            const alpha = pixel(rx, ry, 3); ring += pixel(rx, ry, ch) * alpha; ringWeight += alpha;
          }
          target = ringWeight ? ring / ringWeight : current;
        }
        if (this.mode === 'clone' || this.mode === 'smudge' || this.mode === 'history') target = pixel(tx, ty, ch);
        else if (this.mode === 'heal' && dest) {
          let mean = 0, meanWeight = 0;
          for (let yy = -1; yy <= 1; yy++) for (let xx = -1; xx <= 1; xx++) {
            const di = ((y - y0 + 1 + yy) * dest.width + x - x0 + 1 + xx) * 4;
            const alpha = dest.data[di + 3]!; mean += dest.data[di + ch]! * alpha; meanWeight += alpha;
          }
          target = (meanWeight ? mean / meanWeight : current) + pixel(tx, ty, ch) - avg;
        }
        else if (this.mode === 'sharpen') target = current + (current - avg) * 2;
        else if (this.mode === 'dodge') target = current + (255 - current) * 0.5;
        else if (this.mode === 'burn') target = current * 0.5;
        else if (this.mode === 'sponge') target = grey;
        const next = Math.round(clamp(current + (target - current) * amount, 0, 255));
        if (next !== current) s.changed = true;
        data[i + ch] = next;
      }
      if (this.mode === 'clone' || this.mode === 'smudge' || this.mode === 'history') {
        const a = data[i + 3]!, next = Math.round(a + (pixel(tx, ty, 3) - a) * amount);
        if (next !== a) s.changed = true;
        data[i + 3] = next;
      } else if (s.target === 'mask') {
        const current = data[i + 3]!;
        let average = 0;
        for (let yy = -1; yy <= 1; yy++) for (let xx = -1; xx <= 1; xx++) average += pixel(tx + xx, ty + yy, 3) / 9;
        let target = average;
        if (this.mode === 'sharpen') target = current + (current - average) * 2;
        else if (this.mode === 'dodge') target = current + (255 - current) * .5;
        else if (this.mode === 'burn') target = current * .5;
        else if (this.mode === 'heal') target = current + pixel(tx, ty, 3) - average;
        else if (this.mode === 'spot') {
          target = 0;
          for (let k = 0; k < 12; k++) { const a = k / 12 * Math.PI * 2; target += pixel(Math.round(x + Math.cos(a) * radius * .7), Math.round(y + Math.sin(a) * radius * .7), 3) / 12; }
        }
        const next = Math.round(clamp(current + (target - current) * amount, 0, 255));
        if (next !== current) s.changed = true;
        data[i + 3] = next;
      }
    }
    c.putImageData(patch, x0, y0); s.last = p;
  }
  onPointerUp(_p: StrokeSample, ctx: ToolContext): void {
    const s = this.stroke; this.stroke = null;
    const layer = s && ctx.store.layerById(s.layerId);
    if (s?.changed && layer) {
      ctx.history.push();
      if (s.target === 'mask') layer.mask = s.output; else layer.canvas = s.output;
      ctx.store.emit();
    }
    ctx.requestRender(false);
  }
  overlay(): StrokeOverlay | null { const s = this.stroke; return s ? { layerId: s.layerId, target: s.target, buffer: s.output, mode: 'copy', alpha: 1 } : null; }
  onCancel(ctx: ToolContext): void { this.stroke = null; ctx.requestRender(true); }
  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (e.key === 'Escape' && this.stroke) { this.onCancel(ctx); return true; }
    if (e.key === '[' || e.key === ']') { this.size = clamp(this.size + (e.key === '[' ? -5 : 5), 1, 300); ctx.refreshOptions(); return true; }
    return false;
  }
}

export const retouchTools: Tool[] = [
  new RetouchTool('clone-stamp', 'Clone Stamp', 'clone', 'clone', 's'),
  new RetouchTool('healing-brush', 'Healing Brush', 'heal', 'healing', 'j'),
  new RetouchTool('spot-healing', 'Spot Healing', 'spot', 'healing', 'j'),
  new RetouchTool('blur', 'Blur', 'blur', 'retouch'),
  new RetouchTool('sharpen', 'Sharpen', 'sharpen', 'retouch'),
  new RetouchTool('smudge', 'Smudge', 'smudge', 'retouch'),
  new RetouchTool('dodge', 'Dodge', 'dodge', 'tone', 'o'),
  new RetouchTool('burn', 'Burn', 'burn', 'tone', 'o'),
  new RetouchTool('sponge', 'Sponge', 'sponge', 'tone', 'o'),
  new RetouchTool('background-eraser', 'Background Eraser', 'background', 'eraser', 'e'),
];
