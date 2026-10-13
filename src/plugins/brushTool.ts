import type { StrokeSample } from '../core/brush';
import { ctx2d, newCanvas } from '../core/canvas';
import { toLayerSpace } from '../core/compositor';
import { roundOut, union, type Rect } from '../core/rect';
import { defaultsOf, type EditTarget, type ParamSpec, type ParamValues, type StrokeOverlay } from '../core/types';
import { colorField, hint, sign, slider } from '../ui/controls';
import { clipped, selectionClip } from '../tools/clip';
import type { Tool, ToolContext } from '../tools/types';
import { paramControl } from './params';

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

/** A small, fast, seedable PRNG (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Stroke {
  layerId: number;
  target: EditTarget;
  buffer: HTMLCanvasElement;
  clip: HTMLCanvasElement | null;
  last: StrokeSample;
  alpha: number;
  color: string;
  /** Distance since the last dab, so spacing is measured along the path. */
  travelled: number;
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

  onPointerDown(p: StrokeSample, ctx: ToolContext): void {
    const layer = ctx.store.activeLayer();
    if (!layer) return;
    const why = ctx.store.targetLockReason(layer, ctx.target);
    if (why) {
      ctx.status?.(why);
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
        clip: selectionClip(ctx.store, layer),
        last: { x: local.x, y: local.y, pressure: p.pressure },
        alpha: ctx.brushSettings.opacity,
        color: ctx.target === 'mask' ? '#ffffff' : ctx.brushSettings.color,
        travelled: 0,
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
    if (!s.pressureSize) return s.size;
    return Math.max(1, s.size * (0.15 + 0.85 * Math.min(1, Math.max(0, pressure))));
  }

  /** One dab at `at`, clipped to the square it may draw in. */
  private dab(at: StrokeSample, angle: number, ctx: ToolContext): void {
    const s = this.stroke;
    if (!s) return;
    const size = this.sizeFor(at.pressure, ctx);
    const r = size * Math.max(0.1, this.spec.reach ?? 1) + 2;
    const area = roundOut({ x: at.x - r, y: at.y - r, w: r * 2, h: r * 2 });
    const c = ctx2d(s.buffer);
    c.save();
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
    const dx = next.x - s.last.x;
    const dy = next.y - s.last.y;
    const dist = Math.hypot(dx, dy);
    if (dist === 0) return;
    const angle = Math.atan2(dy, dx);
    // Dabs every `spacing × size` along the path, carried across events so a
    // slow stroke is no denser than a quick one.
    let along = -s.travelled;
    for (;;) {
      const step = Math.max(0.5, this.sizeFor(s.last.pressure, ctx) * this.spacing);
      along += step;
      if (along > dist) {
        s.travelled = dist - (along - step);
        break;
      }
      const t = along / dist;
      this.dab({ x: s.last.x + dx * t, y: s.last.y + dy * t, pressure: s.last.pressure + (next.pressure - s.last.pressure) * t }, angle, ctx);
    }
    s.last = next;
    ctx.requestRender(true);
  }

  onPointerUp(p: StrokeSample, ctx: ToolContext): void {
    this.onPointerMove(p, ctx);
    const s = this.stroke;
    const layer = s && ctx.store.layerById(s.layerId);
    this.stroke = null;
    if (s && layer && s.bounds) {
      ctx.history.push();
      ctx.store.materialize(layer);
      ctx.store.detachTarget(layer, s.target);
      const surface = ctx.store.surface(layer, s.target);
      if (surface) {
        const c = ctx2d(surface);
        c.save();
        c.globalAlpha = s.alpha;
        c.globalCompositeOperation = this.spec.erase ? 'destination-out' : 'source-over';
        c.drawImage(s.clip ? clipped(s.buffer, s.clip, this.scratch) : s.buffer, 0, 0);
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
      buffer: s.clip ? clipped(s.buffer, s.clip, this.scratch) : s.buffer,
      mode: this.spec.erase ? 'destination-out' : 'source-over',
      alpha: s.alpha,
      takeDirty: () => {
        const d = this.stroke?.dirty ?? null;
        if (this.stroke) this.stroke.dirty = null;
        return d;
      },
    };
  }

  onCancel(ctx: ToolContext): void {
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
