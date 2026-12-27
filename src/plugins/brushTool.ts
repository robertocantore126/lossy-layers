import { maxScaleOf } from '../core/transform';
import { PathWalker, seeded, type StrokeSample } from '../core/brush';
import { ctx2d, newCanvas } from '../core/canvas';
import { toLayerSpace } from '../core/compositor';
import { intersect, rect, roundOut, union, type Rect } from '../core/rect';
import { defaultsOf, type EditTarget, type ParamSpec, type ParamValues, type StrokeOverlay } from '../core/types';
import { colorField, hint, sign, slider } from '../ui/controls';
import { clipped, clippedRegion, isLayerClip, selectionClip, type LayerClip } from '../tools/clip';
import type { Tool, ToolContext } from '../tools/types';
import { paramControl } from './params';
import type { CursorOutline } from '../ui/brushCursor';

/** Everything a plugin brush is told about one dab. */
export interface DabInfo {
  /** Centre, in the layer's own pixels. */
  x: number;
  y: number;
  /** Diameter in pixels, after pen pressure. */
  size: number;
  /** 0..1; a mouse reports 0.5. */
  pressure: number;
  /** Direction of travel in radians (0 = right, π/2 = down). */
  angle: number;
  /** The brush colour as #rrggbb; white when painting a mask. */
  color: string;
  /** The plugin's own parameters, as the user set them. */
  values: ParamValues;
  /** 0 for the first dab of a stroke, then 1, 2, … */
  index: number;
  /** Random numbers in [0, 1), seeded per stroke so a stroke is reproducible. */
  random: () => number;
}

/** What a plugin hands `registerBrush`. */
export interface BrushSpec {
  id: string;
  label: string;
  /** Inner SVG markup for a 24×24 stroked icon; a default is used if absent. */
  icon?: string;
  hint?: string;
  shortcut?: string;
  /** True for an eraser: whatever a dab draws is removed from the layer instead. */
  erase?: boolean;
  params?: readonly ParamSpec[];
  /** Distance between dabs as a fraction of the size. Default 0.15. */
  spacing?: number;
  /**
   * How far from its centre a dab may draw, in multiples of the size. Drawing
   * is clipped to that square, so it must hold everything. Default 1.
   */
  reach?: number;
  /** Draw one dab into `ctx`, the stroke's own transparent buffer. */
  dab(ctx: CanvasRenderingContext2D, dab: DabInfo): void;
}

const DEFAULT_ICON = '<circle cx="12" cy="12" r="6"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>';

interface Stroke {
  layerId: number;
  target: EditTarget;
  buffer: HTMLCanvasElement;
  /** Where `buffer` sits in the layer; (0, 0) for a layer-sized buffer. */
  originX: number;
  originY: number;
  /** The buffer follows the dabs instead of covering the layer (above 16384 px). */
  bounded: boolean;
  clip: HTMLCanvasElement | LayerClip | null;
  last: StrokeSample;
  alpha: number;
  color: string;
  /** The brush engine's spacing, measured along the path. */
  walker: PathWalker;
  index: number;
  random: () => number;
  bounds: Rect | null;
  dirty: Rect | null;
}

/**
 * A brush or eraser whose dab a plugin draws.
 *
 * The plugin writes one function — what a single dab looks like — and this
 * class does everything else the built-in tools do: spacing along the path,
 * pen pressure, the live preview, the selection, masks, locks, undo, and
 * reporting each dab's area so only that much of the document is redrawn.
 * Each dab is clipped to the square the plugin declared it stays within, so a
 * wrong `reach` can make a dab look cut off, but can never corrupt anything
 * else.
 */
export class ScriptedBrushTool implements Tool {
  readonly group = 'plugin-brushes';
  readonly icon: string;
  readonly hint: string;
  readonly shortcut?: string;
  private values: ParamValues;
  private spacing: number;
  private stroke: Stroke | null = null;
  private scratch = newCanvas(1, 1);

  constructor(
    readonly id: string,
    private spec: BrushSpec,
    /** Runs plugin code; reports and swallows anything it throws. */
    private guard: <T>(what: string, fn: () => T, fallback: T) => T,
  ) {
    this.icon = spec.icon ?? DEFAULT_ICON;
    this.hint = spec.hint ?? (spec.erase ? 'A plugin eraser.' : 'A plugin brush.');
    this.shortcut = spec.shortcut;
    this.values = defaultsOf(spec.params ?? []);
    this.spacing = Math.min(2, Math.max(0.02, spec.spacing ?? 0.15));
  }

  get label(): string {
    return this.spec.label;
  }

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    const s = ctx.brushSettings;
    host.append(sign(this.spec.label));
    host.append(slider({ label: 'Size', min: 1, max: 500, value: s.size, unit: ' px', onInput: (n) => { s.size = n; } }));
    host.append(slider({ label: 'Opacity', min: 1, max: 100, value: Math.round(s.opacity * 100), unit: '%', onInput: (n) => { s.opacity = n / 100; } }));
    host.append(slider({ label: 'Spacing', min: 2, max: 200, value: Math.round(this.spacing * 100), unit: '%', onInput: (n) => { this.spacing = n / 100; } }));
    if (!this.spec.erase && ctx.target !== 'mask') {
      host.append(colorField('Colour', s.color, (v) => { s.color = v; }));
    }
    for (const p of this.spec.params ?? []) {
      host.append(paramControl(p, () => this.values, (k, v) => { this.values[k] = v; }));
    }
    host.append(hint(this.hint));
  }

  /** The dab's size as a circle; what the plugin draws inside it is its own. */
  brushOutline(ctx: ToolContext): CursorOutline {
    const active = ctx.store.activeLayer();
    const d = ctx.brushSettings.size * ctx.docScale() * (active ? maxScaleOf(active) : 1);
    return { width: d, height: d, angle: 0, square: false };
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext): void {
    const layer = ctx.store.activeLayer();
    if (!layer) return;
    const why = ctx.store.targetLockReason(layer, ctx.target);
    if (why) {
      ctx.status?.(why);
      return;
    }
    this.uncover = ctx.store.coverForPainting(layer, ctx.target);
    // A layer no canvas can hold: no layer-sized buffer, no materialization.
    // The buffer follows the dabs and the stroke commits into the tiles.
    const target = layer.surface ? (ctx.target === 'mask' ? layer.maskSurface : layer.surface) : undefined;
    if (target && Math.max(target.width, target.height) > 16384) {
      const local = toLayerSpace(p, layer);
      this.stroke = {
        layerId: layer.id, target: ctx.target, buffer: newCanvas(1, 1), originX: 0, originY: 0, bounded: true,
        clip: selectionClip(ctx.store, layer), last: { x: local.x, y: local.y, pressure: p.pressure },
        alpha: ctx.brushSettings.opacity, color: ctx.target === 'mask' ? '#ffffff' : ctx.brushSettings.color,
        walker: new PathWalker((q) => Math.max(0.5, this.sizeFor(q.pressure, ctx) * this.spacing)),
        index: 0, random: seeded((Math.random() * 2 ** 32) >>> 0), bounds: null, dirty: null,
      };
      this.dab(this.stroke.last, 0, ctx);
      ctx.requestRender(true);
      return;
    }
    // Size the buffer to the surface the stroke will land on; the commit
    // makes the same layer changes again, with history, on pointer-up.
    // Uncropped first: the restore below puts back the canvas, not the position.
    ctx.store.uncrop(layer);
    const originalCanvas = layer.canvas;
    const originalMask = layer.mask;
    ctx.store.materialize(layer);
    const surface = ctx.store.surface(layer, ctx.target);
    if (surface) {
      const local = toLayerSpace(p, layer);
      this.stroke = {
        layerId: layer.id,
        target: ctx.target,
        buffer: newCanvas(surface.width, surface.height),
        originX: 0, originY: 0, bounded: false,
        clip: selectionClip(ctx.store, layer),
        last: { x: local.x, y: local.y, pressure: p.pressure },
        alpha: ctx.brushSettings.opacity,
        color: ctx.target === 'mask' ? '#ffffff' : ctx.brushSettings.color,
        walker: new PathWalker((q) => Math.max(0.5, this.sizeFor(q.pressure, ctx) * this.spacing)),
        index: 0,
        random: seeded((Math.random() * 2 ** 32) >>> 0),
        bounds: null,
        dirty: null,
      };
      this.dab(this.stroke.last, 0, ctx);
    }
    layer.canvas = originalCanvas;
    layer.mask = originalMask;
    ctx.requestRender(true);
  }

  private sizeFor(pressure: number, ctx: ToolContext): number {
    const s = ctx.brushSettings;
    // Photocraft's rule, as the built-in brushes: the size times the pressure.
    if (!s.pressureSize) return s.size;
    return Math.max(1, s.size * Math.min(1, Math.max(0, pressure)));
  }

  /** Grow the bounded buffer around `area`, keeping what the stroke has drawn. */
  private grow(area: Rect): void {
    const s = this.stroke!;
    const have = s.buffer.width > 1 || s.buffer.height > 1
      ? rect(s.originX, s.originY, s.buffer.width, s.buffer.height)
      : null;
    const next = have ? union(have, area)! : area;
    if (have && next.x >= have.x && next.y >= have.y && next.x + next.w <= have.x + have.w && next.y + next.h <= have.y + have.h) return;
    const ox = Math.floor(next.x), oy = Math.floor(next.y);
    const canvas = newCanvas(Math.max(1, Math.ceil(next.x + next.w - ox)), Math.max(1, Math.ceil(next.y + next.h - oy)));
    if (have) ctx2d(canvas).drawImage(s.buffer, have.x - ox, have.y - oy);
    s.buffer = canvas; s.originX = ox; s.originY = oy;
  }

  /** One dab at `at`, clipped to the square it may draw in. */
  private dab(at: StrokeSample, angle: number, ctx: ToolContext): void {
    const s = this.stroke;
    if (!s) return;
    const size = this.sizeFor(at.pressure, ctx);
    const r = size * Math.max(0.1, this.spec.reach ?? 1) + 2;
    const area = roundOut({ x: at.x - r, y: at.y - r, w: r * 2, h: r * 2 });
    if (s.bounded) this.grow(area);
    const clip = s.clip;
    if (isLayerClip(clip)) clip.prefetch(area, () => ctx.requestRender(true));
    const c = ctx2d(s.buffer);
    c.save();
    c.translate(-s.originX, -s.originY);
    c.beginPath();
    c.rect(area.x, area.y, area.w, area.h);
    c.clip();
    const info: DabInfo = {
      x: at.x, y: at.y, size, pressure: at.pressure, angle, color: s.color,
      values: { ...this.values }, index: s.index++, random: s.random,
    };
    this.guard(`${this.spec.label}: dab`, () => this.spec.dab(c, info), undefined);
    c.restore();
    s.bounds = union(s.bounds, area);
    s.dirty = union(s.dirty, area);
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    const s = this.stroke;
    const layer = s && ctx.store.layerById(s.layerId);
    if (!s || !layer) return;
    const local = toLayerSpace(p, layer);
    const next: StrokeSample = { x: local.x, y: local.y, pressure: p.pressure };
    if (next.x === s.last.x && next.y === s.last.y) return;
    s.walker.walk(s.last, next, (q, angle) => this.dab(q, angle, ctx));
    s.last = next;
    ctx.requestRender(true);
  }

  onPointerUp(p: StrokeSample, ctx: ToolContext): void {
    this.onPointerMove(p, ctx);
    const s = this.stroke;
    const layer = s && ctx.store.layerById(s.layerId);
    this.stroke = null;
    if (s && layer && s.bounds) {
      this.uncover();
      ctx.history.push(this.label);
      ctx.store.coverForPainting(layer, s.target);
      this.uncover = () => {};
      if (s.bounded && layer.surface) {
        // Into the tiles, from the stroke's own box: no layer-sized canvas.
        ctx.store.detachTarget(layer, s.target);
        const tiled = (s.target === 'mask' ? layer.maskSurface : layer.surface)!;
        const clip = s.clip, scratch = this.scratch, originX = s.originX, originY = s.originY, source = s.buffer;
        const bounds = intersect(s.bounds, rect(0, 0, tiled.width, tiled.height));
        const mode = this.spec.erase ? 'destination-out' : 'source-over' as GlobalCompositeOperation;
        const alpha = s.alpha;
        if (bounds) void (async () => {
          await (isLayerClip(clip) ? clip.ready({ x: originX, y: originY, w: source.width, h: source.height }) : Promise.resolve());
          const buffer = isLayerClip(clip) ? clippedRegion(source, clip, scratch, originX, originY) : source;
          await tiled.commit(buffer, { x: originX, y: originY }, bounds, mode, alpha);
          ctx.store.emit();
          ctx.requestRender(false);
        })().catch(console.error);
        ctx.store.emit();
        ctx.requestRender(false);
        return;
      }
      ctx.store.materialize(layer);
      ctx.store.detachTarget(layer, s.target);
      const surface = ctx.store.surface(layer, s.target);
      if (surface) {
        const c = ctx2d(surface);
        c.save();
        c.globalAlpha = s.alpha;
        c.globalCompositeOperation = this.spec.erase ? 'destination-out' : 'source-over';
        c.drawImage(isLayerClip(s.clip) ? clippedRegion(s.buffer, s.clip, this.scratch, s.originX, s.originY) : s.clip ? clipped(s.buffer, s.clip, this.scratch) : s.buffer, 0, 0);
        c.restore();
      }
      ctx.store.settle(layer);
      ctx.store.emit();
    }
    ctx.requestRender(false);
  }

  overlay(): StrokeOverlay | null {
    const s = this.stroke;
    if (!s) return null;
    return {
      layerId: s.layerId,
      target: s.target,
      buffer: isLayerClip(s.clip) ? clippedRegion(s.buffer, s.clip, this.scratch, s.originX, s.originY) : s.clip ? clipped(s.buffer, s.clip, this.scratch) : s.buffer,
      ...(s.bounded ? { originX: s.originX, originY: s.originY } : {}),
      mode: this.spec.erase ? 'destination-out' : 'source-over',
      alpha: s.alpha,
      takeDirty: () => {
        const d = this.stroke?.dirty ?? null;
        if (this.stroke) this.stroke.dirty = null;
        return d;
      },
    };
  }

  /** Puts back the size the layer had before this stroke, see `Store.coverForPainting`. */
  private uncover: () => void = () => {};

  onCancel(ctx: ToolContext): void {
    if (this.stroke) this.uncover();
    this.uncover = () => {};
    this.stroke = null;
    ctx.requestRender(true);
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (e.key === 'Escape' && this.stroke) {
      this.onCancel(ctx);
      return true;
    }
    if (e.key === '[' || e.key === ']') {
      const s = ctx.brushSettings;
      s.size = Math.max(1, Math.min(500, s.size + (e.key === '[' ? -4 : 4)));
      ctx.refreshOptions();
      return true;
    }
    return false;
  }
}
