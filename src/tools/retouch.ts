// PERF-TODO: tile-native pixel algorithms; this tool commits through the canvas bridge.
import { maxScaleOf, placementOf } from '../core/transform';
import { PathWalker, type StrokeSample } from '../core/brush';
import { tableAt, tipTable } from '../core/brush-tip';
import type { CursorOutline } from '../ui/brushCursor';
import { copyCanvas, ctx2d, clamp, newCanvas } from '../core/canvas';
import { flag } from '../core/flags';
import { toLayerSpace } from '../core/compositor';
import { intersect, rect, union, type Rect } from '../core/rect';
import type { TiledSurface } from '../core/tiles/surface';
import type { EditTarget, Layer, Point, PointerMods, StrokeOverlay } from '../core/types';
import { button, hint, sign, slider } from '../ui/controls';
import { isLayerClip, selectionClip, type LayerClip } from './clip';
import type { Tool, ToolContext } from './types';

type Mode = 'clone' | 'heal' | 'spot' | 'blur' | 'sharpen' | 'smudge' | 'dodge' | 'burn' | 'sponge' | 'background' | 'history';
/**
 * One stroke, on a region of the layer rather than the whole of it.
 *
 * `output` is the picture being retouched and `source` the pixels as they were
 * when the stroke began (what clone, healing, spot, background, history and
 * smudge sample); both cover the same rectangle, at `originX`/`originY` in the
 * layer. On a layer a canvas can hold the region is the layer itself, which is
 * exactly the path that existed before; above 16384 px it starts at the first
 * dab and grows around the stroke, so nothing layer-sized is ever allocated.
 */
interface RetouchStroke {
  layerId: number; target: EditTarget;
  /** The pre-stroke pixels of a tile layer, read by region as the area grows. */
  base: TiledSurface | null;
  /** The same pixels already as a canvas (a layer-sized path, or the history brush). */
  baseCanvas: HTMLCanvasElement | null;
  /** Where the stroke commits: the layer's pixel or mask tiles. Null on the layer-sized path. */
  surface: TiledSurface | null;
  output: HTMLCanvasElement;
  source: HTMLCanvasElement;
  originX: number; originY: number;
  /** The layer's size, which the pixels are clamped to. */
  w: number; h: number;
  /** `history`: how the snapshot maps into this layer. */
  shift: { x: number; y: number; scaleX: number; scaleY: number } | null;
  clip: HTMLCanvasElement | LayerClip | null;
  last: Point; start: Point;
  /** Where the pointer was, which spacing walks from; `last` is the last dab. */
  pen: Point; offset: Point; changed: boolean;
  /** Nothing has been drawn yet: the first area becomes the region itself. */
  empty: boolean;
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
  /** Region growth is asynchronous (the mask and the tiles have to be read); dabs wait their turn. */
  private growing: Promise<void> = Promise.resolve();
  /** Dabs queued on `growing`; while there are any, new dabs queue behind them. */
  private waiting = 0;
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
    const active = ctx.store.activeLayer();
    const d = this.size * ctx.docScale() * (active ? maxScaleOf(active) : 1);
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
    // Saturation has no meaning on an alpha mask.
    if (ctx.target === 'mask' && this.mode === 'sponge') return;

    // The history brush reads an older state of the layer, mapped into this one.
    let shift: RetouchStroke['shift'] = null;
    if (this.mode === 'history') {
      if (!this.historySource || this.historySource.id !== layer.id) this.captureHistory(ctx);
      const previous = this.historySource;
      if (!previous) return;
      const from = placementOf(previous), to = placementOf(layer);
      shift = { x: (from.x - to.x) / to.scaleX, y: (from.y - to.y) / to.scaleY, scaleX: from.scaleX / to.scaleX, scaleY: from.scaleY / to.scaleY };
    }
    const previous = this.mode === 'history' ? this.historySource : null;
    const previousSurface = previous ? (ctx.target === 'mask' ? previous.maskSurface : previous.surface) ?? null : null;
    const previousCanvas = previous && !previousSurface ? (ctx.target === 'mask' ? previous.mask : previous.canvas) : null;
    if (this.mode === 'history' && !previousSurface && !previousCanvas) return;

    const tiles = layer.surface ? (ctx.target === 'mask' ? layer.maskSurface : layer.surface) : undefined;
    const big = !!tiles && Math.max(tiles.width, tiles.height) > 16384;
    const offset = this.sourcePoint ? { x: this.sourcePoint.x - local.x, y: this.sourcePoint.y - local.y } : { x: 0, y: 0 };
    const clip = selectionClip(ctx.store, layer);

    if (tiles && (big || flag('regionRetouch'))) {
      // A layer no canvas can hold: only the region the stroke reaches exists.
      this.stroke = {
        layerId: layer.id, target: ctx.target, base: previousSurface ?? (previous ? null : tiles), baseCanvas: previousCanvas,
        surface: tiles, output: newCanvas(1, 1), source: newCanvas(1, 1), originX: 0, originY: 0, w: tiles.width, h: tiles.height,
        shift, clip, last: local, start: local, pen: local, offset, changed: false, empty: true,
      };
      const s = this.stroke, area = this.dabArea(local);
      this.walker.reset();
      // Pressed outside the layer's pixels there is nothing to load yet; the
      // stroke may still walk onto them.
      const inside = intersect(area, rect(0, 0, s.w, s.h));
      if (!inside || this.growNow(inside, false)) this.dab(local, ctx);
      else {
        this.waiting++;
        this.growing = this.growing.then(async () => {
          try { await this.grow(area, false); } finally { this.waiting--; }
          if (this.stroke === s) this.dab(local, ctx, true);
        }).catch(console.error);
      }
      ctx.requestRender(true);
      return;
    }

    const surface = ctx.store.surface(layer, ctx.target);
    if (!surface) return;
    const base = previousSurface ?? (previousCanvas ? null : null);
    const source = previousCanvas ?? copyCanvas(surface);
    this.stroke = {
      layerId: layer.id, target: ctx.target, base, baseCanvas: source, surface: null,
      output: copyCanvas(surface), source: copyCanvas(source), originX: 0, originY: 0, w: surface.width, h: surface.height,
      shift, clip, last: local, start: local, pen: local, offset, changed: false, empty: false,
    };
    this.fillSource(this.stroke);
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
  /** The rect a dab at `p` reads and writes, source sampling included. */
  private dabArea(p: Point): Rect {
    const s = this.stroke!;
    const radius = this.size / 2;
    const tip = tipTable(radius, this.hardness, 'round', false), reach = tip.reach;
    const border = this.mode === 'spot' ? Math.ceil(radius) + 2 : 2;
    const shift = this.mode === 'smudge' ? { x: s.last.x - p.x, y: s.last.y - p.y } : s.offset;
    const offset = this.mode === 'clone' || this.mode === 'heal' || this.mode === 'smudge' ? shift : { x: 0, y: 0 };
    const box = rect(Math.max(0, Math.floor(p.x - reach)) - border, Math.max(0, Math.floor(p.y - reach)) - border,
      Math.min(s.w, Math.ceil(p.x + reach)) - Math.max(0, Math.floor(p.x - reach)) + 2 * border,
      Math.min(s.h, Math.ceil(p.y + reach)) - Math.max(0, Math.floor(p.y - reach)) + 2 * border);
    const sampled = rect(Math.floor(box.x + offset.x), Math.floor(box.y + offset.y), box.w + 1, box.h + 1);
    return union(box, sampled)!;
  }
  /**
   * The region has to hold every pixel the dab reads; if it does not, grow it
   * first. Only inside the layer: a dab near the edge reads past it, which has
   * always read as transparent, and that is not a reason to keep the layer.
   */
  private covers(s: RetouchStroke, area: Rect): boolean {
    const want = intersect(area, rect(0, 0, s.w, s.h));
    if (!want) return true;
    return !s.empty && want.x >= s.originX && want.y >= s.originY
      && want.x + want.w <= s.originX + s.output.width && want.y + want.h <= s.originY + s.output.height;
  }
  /** `source` over the region, from the pixels the stroke began with. */
  private fillSource(s: RetouchStroke): void {
    const area = rect(s.originX, s.originY, s.output.width, s.output.height);
    const c = ctx2d(s.source);
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, s.source.width, s.source.height);
    c.translate(-s.originX, -s.originY);
    c.save();
    if (s.shift) { c.translate(s.shift.x, s.shift.y); c.scale(s.shift.scaleX, s.shift.scaleY); }
    if (s.base) c.drawImage(s.base.materialize(intersect(area, rect(0, 0, s.w, s.h))!), area.x, area.y);
    else if (s.baseCanvas) c.drawImage(s.baseCanvas, 0, 0);
    c.restore();
    // The output starts as the same pixels; the dabs move on from there.
    const o = ctx2d(s.output);
    o.setTransform(1, 0, 0, 1, 0, 0);
    if (s.empty) {
      o.clearRect(0, 0, s.output.width, s.output.height);
      // The output starts as the layer's current pixels. Only the history brush
      // has an older state as its base: its source is that state, its output is
      // still what the layer holds now.
      const part = s.surface && s.surface !== s.base ? intersect(area, rect(0, 0, s.w, s.h)) : null;
      const now = part ? s.surface!.materialize(part) : null;
      if (now) o.drawImage(now, 0, 0); else o.drawImage(s.source, 0, 0);
    }
  }
  /**
   * Make the region hold `area`, loading the pixels it needs.
   *
   * `later` runs once the bigger region exists. On a layer no canvas can hold
   * the tiles under the new area have to be read first, so growth is
   * asynchronous; `growing` keeps the dabs in order behind it.
   */
  private grow(area: Rect, keepPixels = true): Promise<void> {
    const s = this.stroke!;
    const want = intersect(rect(Math.floor(area.x), Math.floor(area.y), Math.ceil(area.w), Math.ceil(area.h)), rect(0, 0, s.w, s.h));
    if (!want) return Promise.resolve();
    if (this.covers(s, want)) return Promise.resolve();
    // Grown with room to spare: every growth copies the whole region and reads
    // the layer under it back, and grown to the dab alone a stroke that
    // wanders grew on nearly every dab — seconds of copying on a large layer.
    // The extra pixels are the layer's own, so the commit writes them back as
    // they were.
    const tight = s.empty ? want : union(rect(s.originX, s.originY, s.output.width, s.output.height), want)!;
    const pad = Math.max(256, Math.ceil(Math.max(tight.w, tight.h) / 2));
    const next = intersect(rect(tight.x - pad, tight.y - pad, tight.w + 2 * pad, tight.h + 2 * pad), rect(0, 0, s.w, s.h))!;
    if (this.growNow(next, keepPixels)) return Promise.resolve();
    return (async () => {
      if (s.base) await s.base.ready(next);
      if (this.stroke !== s) return;
      this.extend(s, next, keepPixels);
    })();
  }
  /** `grow` when the pixels it needs are already in memory, which on a small document they always are. */
  private growNow(next: Rect, keepPixels: boolean): boolean {
    const s = this.stroke!;
    // A cold tile would be read as transparent: those have to be loaded first.
    if (s.base && s.base.entries(next).some(([, tile]) => !tile.hot && tile.solid === undefined)) return false;
    this.extend(s, next, keepPixels);
    return true;
  }
  /** Replace the region with one covering `next`, keeping the pixels already drawn. */
  private extend(s: RetouchStroke, next: Rect, keepPixels: boolean): void {
    const fresh = s.empty;
    const old = s.output, oldX = s.originX, oldY = s.originY;
    const out = newCanvas(Math.max(1, next.w), Math.max(1, next.h)), src = newCanvas(Math.max(1, next.w), Math.max(1, next.h));
    s.output = out; s.source = src; s.originX = next.x; s.originY = next.y;
    // The whole region starts from the layer's own pixels, then the part the
    // stroke has already retouched goes back on top of them.
    s.empty = true;
    this.fillSource(s);
    s.empty = false;
    if (!fresh && keepPixels) {
      // The retouched pixels replace the layer's own under them, transparency
      // included: a stroke may have erased there, and drawing it over the base
      // would bring those pixels back.
      const o = ctx2d(out), x = oldX - next.x, y = oldY - next.y;
      o.globalCompositeOperation = 'destination-out';
      o.fillRect(x, y, old.width, old.height);
      o.globalCompositeOperation = 'source-over';
      o.drawImage(old, x, y);
    }
  }
  private dab(p: Point, ctx: ToolContext, inTurn = false): void {
    const s = this.stroke;
    if (!s) return;
    const area = this.dabArea(p);
    if ((!inTurn && this.waiting > 0) || !this.covers(s, area)) {
      // Outside the region being edited: grow first, then draw this dab where it
      // belongs, in the order the pointer produced it. A dab the region already
      // covers still waits behind one that is growing it: drawn first, it would
      // change the pixels the earlier dab reads.
      this.waiting++;
      this.growing = this.growing.then(() => this.grow(area))
        .then(() => { this.waiting--; if (this.stroke === s) this.dab(p, ctx, true); }, (e: unknown) => { this.waiting--; console.error(e); });
      return;
    }
    const radius = this.size / 2, w = s.w, h = s.h;
    const tip = tipTable(radius, this.hardness, 'round', false), reach = tip.reach;
    const x0 = Math.max(0, Math.floor(p.x - reach)), y0 = Math.max(0, Math.floor(p.y - reach));
    const x1 = Math.min(w, Math.ceil(p.x + reach)), y1 = Math.min(h, Math.ceil(p.y + reach));
    if (x1 <= x0 || y1 <= y0) return;
    const c = ctx2d(s.output), patch = c.getImageData(x0 - s.originX, y0 - s.originY, x1 - x0, y1 - y0);
    const data = patch.data;
    const clip = this.clipData(s, x0, y0, x1 - x0, y1 - y0);
    // Only read the dab's neighbourhood; no full image scan during pointer moves.
    const source = this.mode === 'clone' || this.mode === 'heal' || this.mode === 'background' || this.mode === 'spot' || this.mode === 'history' ? s.source : s.output;
    const shift = this.mode === 'smudge' ? { x: s.last.x - p.x, y: s.last.y - p.y } : s.offset;
    const offset = this.mode === 'clone' || this.mode === 'heal' || this.mode === 'smudge' ? shift : { x: 0, y: 0 };
    // Only the dab's neighbourhood is read back: the region grows with the
    // stroke up to the whole layer, and reading all of it for every dab was
    // tens of megabytes per dab on a large layer.
    const src = new Readback(source, intersect(rect(area.x - s.originX, area.y - s.originY, area.w, area.h), rect(0, 0, source.width, source.height)));
    const srcW = source.width, srcH = source.height;
    const pixel = (x: number, y: number, ch: number): number => {
      const lx = x - s.originX, ly = y - s.originY;
      if (lx < 0 || ly < 0 || lx >= srcW || ly >= srcH) return 0;
      return src.at(lx, ly, ch) ?? 0;
    };
    const dest = this.mode === 'heal' ? new Readback(s.output, intersect(rect(x0 - s.originX - 1, y0 - s.originY - 1, x1 - x0 + 2, y1 - y0 + 2), rect(0, 0, s.output.width, s.output.height))) : null;
    const seedX = clamp(Math.floor(s.start.x), 0, w - 1), seedY = clamp(Math.floor(s.start.y), 0, h - 1);
    const seed = this.mode === 'background' ? ctx2d(s.source).getImageData(seedX - s.originX, seedY - s.originY, 1, 1).data : null;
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
            const dx = x - s.originX + xx, dy = y - s.originY + yy;
            const alpha = dest.at(dx, dy, 3)!; mean += dest.at(dx, dy, ch)! * alpha; meanWeight += alpha;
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
    c.putImageData(patch, x0 - s.originX, y0 - s.originY); s.last = p;
  }
  /** The selection over the dab's box, from one canvas or from mask tiles. */
  private clipData(s: RetouchStroke, x: number, y: number, w: number, h: number): Uint8ClampedArray | null {
    const clip = s.clip;
    if (!clip) return null;
    const canvas = isLayerClip(clip) ? clip.region(x, y, w, h) : clip;
    return ctx2d(canvas).getImageData(isLayerClip(clip) ? 0 : x, isLayerClip(clip) ? 0 : y, w, h).data;
  }
  onPointerUp(_p: StrokeSample, ctx: ToolContext): void {
    const s = this.stroke;
    if (!s) return;
    // The layer-sized path draws every dab as it comes, so it commits now, as
    // it always has; a region may still be growing under the last dabs.
    if (!s.surface) {
      this.stroke = null;
      this.release(s, ctx);
      ctx.requestRender(false);
      return;
    }
    // A dab that left the region is waiting for it to grow, and the release
    // may come first: commit after the stroke's own work, not before it.
    this.growing = this.growing.then(() => {
      if (this.stroke !== s) return;
      this.stroke = null;
      this.release(s, ctx);
    }).catch(console.error);
    ctx.requestRender(false);
  }
  private release(s: RetouchStroke, ctx: ToolContext): void {
    const layer = ctx.store.layerById(s.layerId);
    if (s.changed && layer) {
      ctx.history.push(this.label);
      if (s.surface) {
        // Into the tiles, from the region alone: the same commit the shapes in
        // `bounded` mode use, over the rectangle the stroke actually touched.
        // `commit` writes tiles in place, so the surface is detached first:
        // the snapshot pushed above must keep the pixels before the stroke, or
        // undo restores a surface the commit has already overwritten.
        ctx.store.detachTarget(layer, s.target);
        const surface = (s.target === 'mask' ? layer.maskSurface : layer.surface)!;
        const buffer = s.output, origin = { x: s.originX, y: s.originY };
        const area = rect(s.originX, s.originY, buffer.width, buffer.height);
        void surface.commit(buffer, origin, area, 'copy').then(() => { ctx.store.emit(); ctx.requestRender(false); }).catch(console.error);
      } else if (s.target === 'mask') layer.mask = s.output; else layer.canvas = s.output;
      ctx.store.emit();
    }
  }
  overlay(): StrokeOverlay | null {
    const s = this.stroke;
    if (!s) return null;
    if (!s.surface) return { layerId: s.layerId, target: s.target, buffer: s.output, mode: 'copy', alpha: 1 };
    // A region has to say where it sits; a layer-sized buffer does not.
    return { layerId: s.layerId, target: s.target, buffer: s.output, mode: 'copy', alpha: 1, originX: s.originX, originY: s.originY };
  }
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

/**
 * A canvas's RGBA as a whole-canvas `getImageData` would hold it, read back
 * only over `window`. A pixel outside the window — which the dab's area should
 * never let happen — is answered from a full read at the same flat index
 * (`y * width + x`, so an `x` past either edge runs into the next or previous
 * row, as it always did), so the values are always the full read's.
 */
class Readback {
  private readonly part: Uint8ClampedArray | null;
  private full: Uint8ClampedArray | null = null;
  readonly width: number;
  private readonly x0: number;
  private readonly y0: number;
  private readonly x1: number;
  private readonly y1: number;
  private readonly stride: number;
  constructor(private canvas: HTMLCanvasElement, window: Rect | null) {
    this.width = canvas.width;
    this.part = window ? ctx2d(canvas).getImageData(window.x, window.y, window.w, window.h).data : null;
    this.x0 = window?.x ?? 0; this.y0 = window?.y ?? 0;
    this.x1 = window ? window.x + window.w : 0; this.y1 = window ? window.y + window.h : 0;
    this.stride = window?.w ?? 0;
  }
  /** Channel `ch` of the pixel at canvas `(x, y)`. */
  at(x: number, y: number, ch: number): number | undefined {
    if (x >= this.x0 && y >= this.y0 && x < this.x1 && y < this.y1) return this.part![((y - this.y0) * this.stride + x - this.x0) * 4 + ch];
    this.full ??= ctx2d(this.canvas).getImageData(0, 0, this.canvas.width, this.canvas.height).data;
    return this.full[(y * this.width + x) * 4 + ch];
  }
}
