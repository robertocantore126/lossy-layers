// Above 16384 px the flood runs in the tiles (`floodTiles`); a layer a canvas
// can hold keeps the one-canvas path, which is what compares byte for byte.
import type { StrokeSample } from '../core/brush';
import { ctx2d, newCanvas } from '../core/canvas';
import { flag } from '../core/flags';
import { toLayerSpace } from '../core/compositor';
import { maskTile } from '../core/selectionTiles';
import type { TiledSurface } from '../core/tiles/surface';
import type { Layer } from '../core/types';
import { checkbox, colorField, hint, sign, slider } from '../ui/controls';
import { canvasSelectionClip } from './clip';
import { floodTiles, paintFlood } from './floodTiles';
import { floodMask } from './wand';
import type { Tool, ToolContext } from './types';

class FillTool implements Tool {
  readonly icon = '<path d="m5 10 7-7 8 8-7 7zM3 20h18M5 4l9 9"/>';
  readonly group: string;
  readonly shortcut: string;
  readonly hint: string;
  private tolerance = 32;
  private contiguous = true;
  private opacity = 1;
  constructor(readonly id: string, readonly label: string, private erase: boolean) {
    this.group = erase ? 'eraser' : 'gradient';
    this.shortcut = erase ? 'e' : 'g';
    this.hint = erase ? 'Click to erase connected pixels of similar colour.' : 'Click to fill connected pixels of similar colour.';
  }
  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.append(sign(this.label), slider({ label: 'Tolerance', min: 0, max: 255, value: this.tolerance, onInput: n => { this.tolerance = n; } }),
      checkbox('Contiguous', this.contiguous, v => { this.contiguous = v; }),
      slider({ label: 'Opacity', min: 1, max: 100, value: this.opacity * 100, unit: '%', onInput: n => { this.opacity = n / 100; } }));
    if (!this.erase) host.append(colorField('Colour', ctx.brushSettings.color, v => { ctx.brushSettings.color = v; }));
    host.append(hint('Samples the active layer. Respects the current selection and supports Undo.'));
  }
  /** A click cancels the flood before it: a bucket on a huge layer is not instant. */
  private running: AbortController | null = null;
  /**
   * The last click's fill, settled once it is in the layer (or refused). The
   * tile flood lands after the click returns; whoever needs the result waits.
   */
  lastFill: Promise<void> = Promise.resolve();
  /**
   * The area to fill, already decided (paint mode's group reference and gap
   * fill), on the layer's pixel grid of the size given. Used instead of the
   * flood for the next click; the one-canvas path is then the one taken.
   */
  presetArea: ((layer: Layer, w: number, h: number) => HTMLCanvasElement | null) | null = null;
  /** Tolerance and Contiguous as the bucket's panel has them. */
  get flood(): { tolerance: number; contiguous: boolean } { return { tolerance: this.tolerance, contiguous: this.contiguous }; }
  onPointerDown(p: StrokeSample, ctx: ToolContext): void {
    this.lastFill = Promise.resolve();
    const layer = ctx.store.activeLayer();
    if (!layer) return;
    const uncover = this.erase ? () => {} : ctx.store.coverForPainting(layer, ctx.target);
    const tiles = layer.surface ? (ctx.target === 'mask' ? layer.maskSurface : layer.surface) : undefined;
    // A tiled selection has no single canvas to clip with, so the flood goes
    // to the tiles, where the selection is read as the coverage mask it is.
    if (tiles && !this.presetArea && (Math.max(tiles.width, tiles.height) > 16384 || flag('tileFlood') || ctx.store.selection.tiled)) {
      const local = toLayerSpace(p, layer);
      this.running?.abort();
      const controller = new AbortController();
      this.running = controller;
      this.lastFill = this.floodLayer(tiles, layer, Math.floor(local.x), Math.floor(local.y), ctx, controller.signal, uncover).catch((e: unknown) => {
        if (!controller.signal.aborted) ctx.status?.(e instanceof Error ? e.message : String(e));
      });
      return;
    }
    // Capture before materializing: growing a paint surface is part of the edit.
    // Uncropped first, since the restore puts back the canvas, not the position.
    ctx.store.uncrop(layer);
    const oldCanvas = layer.canvas, oldMask = layer.mask;
    ctx.store.materialize(layer);
    const surface = ctx.store.surface(layer, ctx.target);
    if (!surface) { layer.canvas = oldCanvas; layer.mask = oldMask; uncover(); return; }
    const local = toLayerSpace(p, layer);
    const mask = this.presetArea ? this.presetArea(layer, surface.width, surface.height) : floodMask(surface, Math.floor(local.x), Math.floor(local.y), this.tolerance, this.contiguous);
    if (!mask) { layer.canvas = oldCanvas; layer.mask = oldMask; uncover(); return; }
    const clip = canvasSelectionClip(ctx.store, layer);
    if (clip) { const c = ctx2d(mask); c.globalCompositeOperation = 'destination-in'; c.drawImage(clip, 0, 0); }
    const paint = newCanvas(surface.width, surface.height);
    const c = ctx2d(paint);
    c.fillStyle = ctx.target === 'mask' ? '#ffffff' : ctx.brushSettings.color;
    c.fillRect(0, 0, paint.width, paint.height);
    c.globalCompositeOperation = 'destination-in'; c.drawImage(mask, 0, 0);
    layer.canvas = oldCanvas; layer.mask = oldMask;
    uncover();
    ctx.history.push(this.label);
    if (!this.erase) ctx.store.coverForPainting(layer, ctx.target);
    ctx.store.materialize(layer); ctx.store.detachTarget(layer, ctx.target);
    const dest = ctx.store.surface(layer, ctx.target);
    if (!dest) return;
    const dc = ctx2d(dest);
    dc.save(); dc.globalAlpha = this.opacity; dc.globalCompositeOperation = this.erase ? 'destination-out' : 'source-over';
    dc.drawImage(paint, 0, 0); dc.restore();
    ctx.store.settle(layer);
    ctx.store.emit(); ctx.requestRender(false);
  }
  /**
   * `floodMask` and the paint that follows, tile by tile: the fill crosses tile
   * borders, the selection is read where it lands, and only the tiles the fill
   * reached are written. The bytes are what the canvas path gives.
   */
  private async floodLayer(tiles: TiledSurface, layer: Layer, x: number, y: number, ctx: ToolContext, signal: AbortSignal, uncover: () => void): Promise<void> {
    const target = ctx.target, still = (): boolean => (target === 'mask' ? layer.maskSurface : layer.surface) === tiles;
    const mask = await floodTiles(tiles, x, y, this.tolerance, this.contiguous, signal);
    if (!mask || signal.aborted) { if (still()) uncover(); return; }
    const store = ctx.store, version = ctx.history.version;
    const empty = store.selection.empty;
    const data = empty ? null : store.selection.tiled ? await store.selection.ready() : store.selection.mask;
    // A selection whose mask cannot be read yet must not become "no clip":
    // that would flood the whole layer instead of staying inside it.
    if (!empty && !data) { if (still()) uncover(); return; }
    // `maskTile` reads a DocSelection (the mask, the layer it is in and the
    // document); handing it the object as its first argument made every masked
    // tile reject, so a bucket inside a selection painted nothing.
    const inside = data ? { mask: data, layer, doc: store.doc } : null;
    const selection = inside ? (x: number, y: number, w: number, h: number) => maskTile(inside, x, y, w, h) : null;
    const color = ctx.target === 'mask' ? '#ffffff' : ctx.brushSettings.color;
    const out = await paintFlood(tiles, mask, color, this.opacity, this.erase ? 'destination-out' : 'source-over', selection);
    // The layer may have been edited, undone or removed while the fill ran.
    if (signal.aborted || !store.layers.includes(layer) || ctx.history.version !== version) { if (still()) uncover(); return; }
    if (!still()) return;
    uncover();
    ctx.history.push(this.label);
    if (!this.erase) store.coverForPainting(layer, target);
    if (target === 'mask') layer.maskSurface = out; else layer.surface = out;
    store.emit(); ctx.requestRender(false);
  }
  onPointerMove(): void {}
  onPointerUp(): void {}
}

class EyedropperTool implements Tool {
  readonly id = 'eyedropper'; readonly label = 'Eyedropper'; readonly group = 'eyedropper'; readonly shortcut = 'i';
  readonly hint = 'Click or drag to sample the visible clean image into the brush colour.';
  readonly icon = '<path d="m14 4 6 6M12 7l5 5L7 22H2v-5zM14 5l3-3 5 5-3 3"/>';
  private radius = 0;
  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.append(sign(this.label), slider({ label: 'Sample radius', min: 0, max: 10, value: this.radius, unit: ' px', onInput: n => { this.radius = n; } }),
      colorField('Colour', ctx.brushSettings.color, v => { ctx.brushSettings.color = v; }), hint(this.hint));
  }
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending = false;
  private latest: { p: StrokeSample; ctx: ToolContext; generation: number } | null = null;
  private colour(rgb: number[], ctx: ToolContext): void {
    const colour = '#' + rgb.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
    if (ctx.brushSettings.color === colour) return;
    ctx.brushSettings.color = colour; ctx.refreshOptions();
  }
  private sample(p: StrokeSample, ctx: ToolContext, exact = false): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const generation = ++this.generation;
    this.latest = null;
    const doc = ctx.store.doc, x = Math.floor(p.x), y = Math.floor(p.y);
    if (x < 0 || y < 0 || x >= doc.width || y >= doc.height) return;
    const rgb = ctx.sampleView?.(p.x, p.y);
    if (rgb) this.colour(rgb, ctx);
    const request = (): void => { this.timer = null; this.latest = { p, ctx, generation }; void this.exact(); };
    if (exact) request(); else this.timer = setTimeout(request, 150);
  }
  private async exact(): Promise<void> {
    if (this.pending || !this.latest) return;
    const { p, ctx, generation } = this.latest; this.latest = null; this.pending = true;
    const doc = ctx.store.doc, revision = ctx.store.revision();
    const x = Math.floor(p.x), y = Math.floor(p.y), left = Math.max(0, x - this.radius), top = Math.max(0, y - this.radius);
    const w = Math.min(doc.width, x + this.radius + 1) - left, h = Math.min(doc.height, y + this.radius + 1) - top;
    try {
      const area = { x: left, y: top, w, h };
      const region = ctx.sampleRegionAsync ? await ctx.sampleRegionAsync(area) : ctx.sampleRegion?.(area);
      const src = region ?? (ctx.compositeAsync ? await ctx.compositeAsync() : ctx.composite());
      if (generation !== this.generation || ctx.store.doc !== doc || ctx.store.revision() !== revision) return;
      const data = ctx2d(src).getImageData(region ? 0 : left, region ? 0 : top, w, h).data;
      let r = 0, g = 0, b = 0, weight = 0;
      for (let i = 0; i < data.length; i += 4) { const a = data[i + 3]! / 255; r += data[i]! * a; g += data[i + 1]! * a; b += data[i + 2]! * a; weight += a; }
      if (weight) this.colour([r / weight, g / weight, b / weight], ctx);
    } catch (e) { if (generation === this.generation) ctx.status?.(String(e)); }
    finally { this.pending = false; if (this.latest) void this.exact(); }
  }
  onCancel(): void { this.generation++; if (this.timer) clearTimeout(this.timer); this.timer = null; this.latest = null; }
  onPointerDown(p: StrokeSample, ctx: ToolContext): void { this.sample(p, ctx); }
  onPointerMove(p: StrokeSample, ctx: ToolContext): void { this.sample(p, ctx); }
  onPointerUp(p: StrokeSample, ctx: ToolContext): void { this.sample(p, ctx, true); }

}

export const paintBucketTool = new FillTool('paint-bucket', 'Paint Bucket', false);
export const magicEraserTool = new FillTool('magic-eraser', 'Magic Eraser', true);
export const eyedropperTool = new EyedropperTool();
