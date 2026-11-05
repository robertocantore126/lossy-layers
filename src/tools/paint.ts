import { maxScaleOf } from '../core/transform';
import { rasterRef, maskRef } from '../core/tiles/layer';
import { BrushStroke, defaultBrush, featherBrush, previewStroke, tipSpec, type BrushSettings, type StrokeSample } from '../core/brush';
import type { CursorOutline } from '../ui/brushCursor';
import { applyPreset, BRUSH_GROUPS, presetsOf, type BrushPreset } from '../core/brush-presets';
import { ctx2d, newCanvas } from '../core/canvas';
import { flag } from '../core/flags';
import { intersect, rect } from '../core/rect';
import type { TiledSurface } from '../core/tiles/surface';
import { wasmTierEnabled } from '../core/tiles/wasmTier';
import { persistSoon, recall, remember } from '../core/brush-memory';
import { clipped, clippedRegion, isLayerClip, selectionClip, type LayerClip } from './clip';
import { toLayerSpace } from '../core/compositor';
import type { EditTarget, StrokeOverlay } from '../core/types';
import { checkbox, chipRow, colorField, el, hint, scrubField, section, sign, slider, toggle, vline } from '../ui/controls';
import { closePopups, openPopup, popupAnchor } from '../ui/popMenu';
import type { Tool, ToolContext } from './types';

/**
 * Which painting tool this is.
 *
 * Every one of them is the same stroke on the same engine; they differ in
 * whose settings they hold, how the finished stroke merges, and which
 * controls the bar offers.
 */
type PaintKind = 'brush' | 'eraser' | 'pixel' | 'feather-brush' | 'feather-eraser';

/** Photocraft's Eraser modes: a soft brush, a hard pencil, or a fixed square. */
type EraserMode = 'brush' | 'pencil' | 'block';

/** The brush's blend modes, as the canvas spells them. */
const BLEND_MODES: readonly { value: GlobalCompositeOperation; label: string }[] = [
  { value: 'source-over', label: 'Normal' },
  { value: 'destination-over', label: 'Behind' },
  { value: 'destination-out', label: 'Clear' },
  { value: 'darken', label: 'Darken' },
  { value: 'multiply', label: 'Multiply' },
  { value: 'color-burn', label: 'Color Burn' },
  { value: 'lighten', label: 'Lighten' },
  { value: 'screen', label: 'Screen' },
  { value: 'color-dodge', label: 'Color Dodge' },
  { value: 'overlay', label: 'Overlay' },
  { value: 'soft-light', label: 'Soft Light' },
  { value: 'hard-light', label: 'Hard Light' },
  { value: 'difference', label: 'Difference' },
  { value: 'exclusion', label: 'Exclusion' },
  { value: 'hue', label: 'Hue' },
  { value: 'saturation', label: 'Saturation' },
  { value: 'color', label: 'Color' },
  { value: 'luminosity', label: 'Luminosity' },
];

const ERASER_MODES: readonly { value: EraserMode; label: string }[] = [
  { value: 'brush', label: 'Brush' },
  { value: 'pencil', label: 'Pencil' },
  { value: 'block', label: 'Block' },
];

/** The Block eraser's square, in screen pixels at any zoom (Photoshop's 16). */
const BLOCK_SCREEN_PX = 16;

/** Preset strokes, drawn once per colour: the picker would otherwise redraw twenty on every open. */
const presetPreviews = new Map<string, HTMLCanvasElement>();

function presetPreview(p: BrushPreset, color: string): HTMLCanvasElement {
  const key = `${p.name}|${color}`;
  let c = presetPreviews.get(key);
  if (!c) {
    c = previewStroke(192, 48, { ...defaultBrush(), ...p.settings }, color);
    presetPreviews.set(key, c);
  }
  return c;
}

/** `[` and `]` step the size the way Photoshop does: finer when small. */
function sizeStep(size: number): number {
  return size < 10 ? 1 : size < 50 ? 5 : size < 100 ? 10 : size < 500 ? 25 : 100;
}

class PaintTool implements Tool {
  private stroke: BrushStroke | null = null;
  private strokeLayerId = -1;
  private strokeTarget: EditTarget = 'pixels';
  /** Locked in at pointer-down so the live overlay matches what commits. */
  private strokeAlpha = 1;
  private strokeMode: GlobalCompositeOperation = 'source-over';
  /** The selection in layer space, when there is one: the stroke stays inside it. */
  private strokeClip: HTMLCanvasElement | LayerClip | null = null;
  private clipScratch = newCanvas(1, 1);
  private nativeStroke = false;
  /**
   * A released stroke whose commit has not landed in the tiles yet. It stays
   * the overlay until then: the tiles it replaces are drawn in the meantime,
   * and without the stroke on top the erased or painted area would blink back
   * to how it was before the stroke.
   */
  private settling: { stroke: BrushStroke; layerId: number; target: EditTarget; mode: GlobalCompositeOperation; alpha: number; clip: HTMLCanvasElement | LayerClip | null } | null = null;

  /** Airbrush emission, while the pointer is down and the brush builds up. */
  private idle: number | null = null;
  private lastEmit = 0;

  private eraserMode: EraserMode = 'brush';
  /** The eraser paints the document matte instead of cutting a hole. */
  private eraseToMatte = false;
  /** The preset this brush was last taken from, for the picker to mark. */
  private presetName = '';
  /** Settings of the tools that keep their own (pixel brush, feather tools). */
  private readonly own: BrushSettings | null;

  /** Where the bar and the panel were last built, so each can refresh the other. */
  private barHost: HTMLElement | null = null;
  private panelHost: HTMLElement | null = null;
  private pending = { bar: false, panel: false };

  readonly group: string;

  constructor(
    readonly id: string,
    readonly label: string,
    readonly icon: string,
    readonly hint: string,
    readonly shortcut: string,
    private readonly kind: PaintKind,
    group?: string,
  ) {
    this.group = group ?? id;
    const own = kind === 'pixel'
      ? { ...defaultBrush(), size: 1, hardness: 1, aliased: true, square: true, smoothing: 0, pressureSize: false }
      : kind === 'feather-brush' || kind === 'feather-eraser' ? featherBrush() : null;
    // The last settings this tool was left with come back with it. The shared
    // brush that Brush and Eraser use is kept by the app, which owns it.
    this.own = own && recall(id, own);
    if (this.own) remember(id, () => this.own!);
    const kept = recall(`${id}.tool`, { eraserMode: this.eraserMode as string, eraseToMatte: this.eraseToMatte, presetName: this.presetName });
    if (ERASER_MODES.some((m) => m.value === kept.eraserMode)) this.eraserMode = kept.eraserMode as EraserMode;
    this.eraseToMatte = kept.eraseToMatte;
    this.presetName = kept.presetName;
    remember(`${id}.tool`, () => ({ eraserMode: this.eraserMode, eraseToMatte: this.eraseToMatte, presetName: this.presetName }));
  }

  private get erasing(): boolean {
    return this.kind === 'eraser' || this.kind === 'feather-eraser';
  }

  private get feathered(): boolean {
    return this.kind === 'feather-brush' || this.kind === 'feather-eraser';
  }

  /** The settings this tool edits: the shared brush, or its own. */
  private settings(ctx: ToolContext): BrushSettings {
    return this.own ?? ctx.brushSettings;
  }

  private paintingMatte(ctx: ToolContext): boolean {
    return this.erasing && this.eraseToMatte && ctx.target !== 'mask';
  }

  /** The eraser's Pencil and Block modes fix what a soft brush leaves free. */
  private fixed(): { hard: boolean; block: boolean } {
    const block = this.kind === 'eraser' && this.eraserMode === 'block';
    return { hard: block || (this.kind === 'eraser' && this.eraserMode === 'pencil'), block };
  }

  /** The brush as this stroke will use it, with every tool rule applied. */
  private strokeSettings(ctx: ToolContext): BrushSettings {
    const s: BrushSettings = { ...this.settings(ctx) };
    if (this.feathered) s.tip = 'feather';
    const { hard, block } = this.fixed();
    if (hard) Object.assign(s, { aliased: true, hardness: 1, flow: 1, buildUp: false, tip: 'round' });
    if (block) Object.assign(s, { square: true, size: BLOCK_SCREEN_PX / Math.max(1e-3, ctx.docScale()), opacity: 1, pressureSize: false, pressureOpacity: false, smoothing: 0 });
    return s;
  }

  private colorFor(ctx: ToolContext): string {
    if (ctx.target === 'mask') return '#ffffff';
    if (this.paintingMatte(ctx)) return ctx.store.doc.matte;
    if (this.erasing) return '#000000';
    return ctx.brushSettings.color;
  }

  private modeFor(ctx: ToolContext, s: BrushSettings): GlobalCompositeOperation {
    if (this.erasing) return this.paintingMatte(ctx) ? 'source-over' : 'destination-out';
    // A mask has no colour to blend: the brush only reveals.
    return ctx.target === 'mask' ? 'source-over' : s.mode;
  }

  // ------------------------------------------------------------------ the bar

  /**
   * Photocraft's options bar for Brush and Eraser: the preset chip, the Brush
   * Settings switch beside it (the app's popover button), then Size, Mode,
   * Hardness, Opacity, Flow, Smoothing and the two pressure toggles. The
   * feather tools carry Fotox's own row instead: Size, Feather, Opacity, Flow,
   * Breakup, Smoothing.
   */
  buildBar(host: HTMLElement, ctx: ToolContext): void {
    this.barHost = host;
    host.classList.add('brushbar');
    const s = this.settings(ctx);
    const { hard, block } = this.fixed();
    const changed = (): void => this.edited(ctx, 'panel');
    const pct = (label: string, get: () => number, set: (v: number) => void, min = 0): HTMLElement =>
      scrubField({ label, min, max: 100, value: Math.round(get() * 100), unit: '%', width: 40, onInput: (n) => { set(n / 100); changed(); } });
    const disable = (node: HTMLElement, off: boolean): HTMLElement => {
      node.querySelectorAll('input, select, button').forEach((c) => { (c as HTMLInputElement).disabled = off; });
      if (off) node.style.opacity = '0.45';
      return node;
    };

    host.appendChild(this.chip(ctx));
    host.appendChild(vline());
    host.appendChild(disable(scrubField({
      label: 'Size', min: 1, max: 5000, value: s.size, unit: 'px', width: 48,
      onInput: (n) => { s.size = n; changed(); },
    }), block));
    if (this.feathered) {
      host.appendChild(scrubField({
        label: 'Feather', min: 0, max: 2500, value: s.feather, unit: 'px', width: 48,
        onInput: (n) => { s.feather = n; changed(); },
      }));
    }
    host.appendChild(vline());

    if (this.kind === 'eraser') {
      host.appendChild(this.barSelect('Mode', ERASER_MODES, this.eraserMode, (v) => { this.eraserMode = v; persistSoon(); ctx.refreshOptions(); }));
    } else if (this.kind === 'brush' && ctx.target !== 'mask') {
      host.appendChild(this.barSelect('Mode', BLEND_MODES, s.mode, (v) => { s.mode = v; changed(); }));
    }
    if (!this.feathered && this.kind !== 'pixel') {
      host.appendChild(disable(pct('Hardness', () => s.hardness, (v) => { s.hardness = v; }), hard));
    }
    host.appendChild(disable(pct('Opacity', () => s.opacity, (v) => { s.opacity = v; }, 1), block));
    if (this.kind !== 'pixel') {
      host.appendChild(disable(pct('Flow', () => s.flow, (v) => { s.flow = v; }, 1), hard));
    }
    if (this.feathered) host.appendChild(pct('Breakup', () => s.breakup, (v) => { s.breakup = v; }));
    if (this.kind !== 'pixel') {
      host.appendChild(pct('Smoothing', () => s.smoothing, (v) => { s.smoothing = Math.min(0.95, v); }));
      host.appendChild(vline());
      host.appendChild(toggle('Pressure for Size', s.pressureSize, (v) => { s.pressureSize = v; changed(); },
        'Always use pressure for size'));
      host.appendChild(toggle('Pressure for Opacity', s.pressureOpacity, (v) => { s.pressureOpacity = v; changed(); },
        'Always use pressure for opacity'));
    }
    if (!this.erasing && ctx.target !== 'mask') {
      host.appendChild(vline());
      const colour = colorField('Colour', ctx.brushSettings.color, (v) => { ctx.brushSettings.color = v; changed(); });
      colour.querySelector('.sign')?.remove();
      colour.title = 'Brush colour';
      host.appendChild(colour);
    }
  }

  private barSelect<T extends string>(label: string, options: readonly { value: T; label: string }[], value: T, onChange: (v: T) => void): HTMLElement {
    const wrap = el('label', 'scrub');
    wrap.appendChild(el('span', 'scrub-label', label));
    const sel = el('select', 'bar-select');
    sel.setAttribute('aria-label', label);
    for (const o of options) {
      const opt = el('option');
      opt.value = o.value;
      opt.textContent = o.label;
      sel.appendChild(opt);
    }
    sel.value = value;
    sel.addEventListener('change', () => onChange(sel.value as T));
    wrap.appendChild(sel);
    return wrap;
  }

  /** The preset chip: the tip as it paints, its size, and the picker behind it. */
  private chip(ctx: ToolContext): HTMLElement {
    const b = el('button', 'brush-chip');
    b.type = 'button';
    b.title = 'Brush Preset picker';
    b.setAttribute('aria-label', 'Brush Preset picker');
    const cv = el('canvas');
    cv.width = 64;
    cv.height = 36;
    const size = el('span', 'chip-size');
    b.append(cv, size);
    const draw = (): void => {
      const s = this.strokeSettings(ctx);
      const c = ctx2d(cv);
      c.clearRect(0, 0, cv.width, cv.height);
      c.drawImage(previewStroke(cv.width, cv.height, s, '#ffffff'), 0, 0);
      size.textContent = String(Math.round(s.size));
    };
    draw();
    (b as HTMLElement & { redraw?: () => void }).redraw = draw;
    if (this.kind === 'pixel') return b;
    b.addEventListener('click', () => {
      if (popupAnchor() === b) {
        closePopups();
        return;
      }
      const pop = this.buildPicker(ctx);
      openPopup(b, pop, 'below');
      b.setAttribute('aria-expanded', 'true');
      const observer = new MutationObserver(() => {
        if (!pop.isConnected) {
          b.setAttribute('aria-expanded', 'false');
          observer.disconnect();
        }
      });
      observer.observe(document.body, { childList: true });
    });
    return b;
  }

  /**
   * Photocraft's Brush Preset picker: Size and Hardness on top, a search box,
   * then every preset as a stroke and a name, in its folder.
   */
  private buildPicker(ctx: ToolContext): HTMLElement {
    const pop = el('div', 'brush-picker');
    const s = this.settings(ctx);
    const refresh = (): void => this.edited(ctx, 'both');
    pop.appendChild(slider({ label: 'Size', min: 1, max: 1000, value: Math.round(s.size), unit: ' px', onInput: (n) => { s.size = n; refresh(); } }));
    if (!this.feathered) {
      pop.appendChild(slider({ label: 'Hardness', min: 0, max: 100, value: Math.round(s.hardness * 100), unit: '%', onInput: (n) => { s.hardness = n / 100; refresh(); } }));
    } else {
      pop.appendChild(slider({ label: 'Feather', min: 0, max: 1000, value: Math.round(s.feather), unit: ' px', onInput: (n) => { s.feather = n; refresh(); } }));
    }
    const search = el('input');
    search.type = 'search';
    search.placeholder = 'Search Brushes';
    search.setAttribute('aria-label', 'Search Brushes');
    pop.appendChild(search);
    const list = el('div', 'preset-list');
    pop.appendChild(list);
    const fill = (): void => {
      list.textContent = '';
      const q = search.value.trim().toLowerCase();
      for (const group of BRUSH_GROUPS) {
        const items = presetsOf(group).filter((p) => !q || p.name.toLowerCase().includes(q));
        if (!items.length) continue;
        list.appendChild(el('div', 'preset-folder', group));
        for (const p of items) {
          const row = el('button', 'preset-row');
          row.type = 'button';
          row.setAttribute('aria-current', p.name === this.presetName ? 'true' : 'false');
          const cv = el('canvas');
          cv.width = 192;
          cv.height = 48;
          ctx2d(cv).drawImage(presetPreview(p, '#ffffff'), 0, 0);
          row.append(cv, el('span', '', p.name));
          row.addEventListener('click', () => this.pickPreset(ctx, p));
          list.appendChild(row);
        }
      }
    };
    search.addEventListener('input', fill);
    fill();

    // Photoshop manages presets from this picker: new, rename, delete, reset,
    // load, save, the Preset Manager. The app's brushes are the built-in set,
    // so the section is here, greyed, rather than missing.
    pop.appendChild(section('Preset management', false, (b) => {
      b.appendChild(hint('The brushes here are the built-in set: a preset is picked, not written, so saving, loading and managing them is not in Lossy Layers yet.'));
      for (const label of ['New Brush Preset…', 'Rename Brush…', 'Delete Brush…', 'Reset Brushes…', 'Load Brushes…', 'Save Brushes…', 'Preset Manager…']) {
        b.appendChild(el('div', 'menu-row off', label));
      }
    }));
    return pop;
  }

  private pickPreset(ctx: ToolContext, p: BrushPreset): void {
    const s = this.settings(ctx);
    // A preset owns the brush but not the colour, which stays whatever was mixed.
    const next = applyPreset(s, p);
    // The feather tools stay feather tools whatever preset is picked.
    if (this.feathered) next.tip = 'feather';
    Object.assign(s, next);
    this.presetName = p.name;
    persistSoon();
    closePopups();
    ctx.refreshOptions();
  }

  // ---------------------------------------------------------------- the panel

  /** Photocraft's Brush Settings: the brush's sections, each folding away. */
  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    this.panelHost = host;
    const s = this.settings(ctx);
    const onMask = ctx.target === 'mask';
    const { hard, block } = this.fixed();
    host.appendChild(sign(onMask ? `${this.label} — on mask` : this.label));

    const preview = el('canvas', 'brush-preview stroke');
    preview.width = 280;
    preview.height = 54;
    host.appendChild(preview);
    const drawPreview = (): void => {
      const c = ctx2d(preview);
      c.fillStyle = '#1b1b1b';
      c.fillRect(0, 0, preview.width, preview.height);
      c.globalAlpha = s.opacity;
      c.drawImage(previewStroke(preview.width, preview.height, this.strokeSettings(ctx), onMask || this.erasing ? '#ffffff' : ctx.brushSettings.color), 0, 0);
      c.globalAlpha = 1;
    };
    (preview as HTMLElement & { redraw?: () => void }).redraw = drawPreview;
    // Every slider here also changes the bar's numbers and chip.
    const changed = (): void => {
      this.presetName = '';
      persistSoon();
      drawPreview();
      this.schedule(ctx, 'bar');
    };
    const pct = (label: string, value: number, set: (v: number) => void, min = 0, max = 100): HTMLElement =>
      slider({ label, min, max, value: Math.round(value * 100), unit: '%', onInput: (n) => { set(n / 100); changed(); } });

    if (this.kind === 'pixel') {
      host.appendChild(slider({ label: 'Size', min: 1, max: 100, value: s.size, unit: ' px', onInput: (n) => { s.size = n; changed(); } }));
      host.appendChild(pct('Opacity', s.opacity, (v) => { s.opacity = v; }, 1));
      host.appendChild(hint('Hard square pixels, no antialiasing. Uses the active selection; Escape cancels.'));
      drawPreview();
      return;
    }

    host.appendChild(section('Brush Tip Shape', true, (b) => {
      if (!this.feathered && !hard) {
        b.appendChild(chipRow('Fade', [
          { label: 'Round', value: 'round', title: "Photocraft's soft round: a core, then a Gaussian shoulder." },
          { label: 'Feather', value: 'feather', title: "Fotox's feather: a long fade with no visible start, swept instead of stamped." },
        ] as const, (v) => s.tip === v, (v) => {
          s.tip = v;
          if (v === 'feather' && s.feather <= 0) s.feather = Math.round(s.size);
          ctx.refreshOptions();
        }));
      }
      b.appendChild(slider({ label: s.tip === 'feather' || this.feathered ? 'Core size' : 'Size', min: 1, max: 1000, value: Math.round(s.size), unit: ' px', onInput: (n) => { s.size = n; changed(); } }));
      if (s.tip === 'feather' || this.feathered) {
        b.appendChild(slider({ label: 'Feather', min: 0, max: 1000, value: Math.round(s.feather), unit: ' px', onInput: (n) => { s.feather = n; changed(); } }));
        b.appendChild(pct('Breakup', s.breakup, (v) => { s.breakup = v; }));
        b.appendChild(hint('Size is the solid core, Feather how far the fade runs on each side. The stroke keeps the strongest touch, so scrubbing back and forth never blotches; more strokes build up.'));
      } else if (!hard) {
        b.appendChild(pct('Hardness', s.hardness, (v) => { s.hardness = v; }));
      }
      // A feather stroke is swept round, so it has no angle or roundness to turn.
      if (!block && s.tip !== 'feather' && !this.feathered) {
        b.appendChild(slider({ label: 'Angle', min: -180, max: 180, value: s.angle, unit: '°', onInput: (n) => { s.angle = n; changed(); } }));
        b.appendChild(pct('Roundness', s.roundness, (v) => { s.roundness = Math.max(0.01, v); }, 1));
      }
      b.appendChild(pct('Spacing', s.spacing, (v) => { s.spacing = Math.max(0.01, v); }, 1, 300));
      if (!hard && s.tip !== 'feather' && !this.feathered) {
        b.appendChild(checkbox('Aliased — pixel edges', s.aliased, (v) => { s.aliased = v; changed(); }));
      }
    }));

    host.appendChild(section('Shape Dynamics', false, (b) => {
      b.appendChild(checkbox('Pen pressure sets size', s.pressureSize, (v) => { s.pressureSize = v; changed(); }));
      b.appendChild(pct('Size jitter', s.sizeJitter, (v) => { s.sizeJitter = v; }));
      b.appendChild(pct('Angle jitter', s.angleJitter, (v) => { s.angleJitter = v; }));
      b.appendChild(checkbox('Angle follows the stroke', s.angleFollowsStroke, (v) => { s.angleFollowsStroke = v; changed(); }));
    }));

    host.appendChild(section('Scattering', s.scatter > 0, (b) => {
      b.appendChild(pct('Scatter', s.scatter, (v) => { s.scatter = v; }, 0, 400));
      b.appendChild(checkbox('Both axes', s.scatterBothAxes, (v) => { s.scatterBothAxes = v; changed(); }));
    }));

    // Photoshop's sections the app does not have, in Photoshop's order and
    // greyed: the panel reads as the brush settings it is aiming at, with the
    // gaps named rather than quietly missing.
    host.appendChild(section('Texture', false, () => {}, undefined,
      'A brush here is one tip with one fade: there is no texture to stamp the tip through.'));
    host.appendChild(section('Dual Brush', false, () => {}, undefined,
      'One tip per brush: mixing a second tip into every dab is not in Lossy Layers.'));
    host.appendChild(section('Color Dynamics', false, () => {}, undefined,
      'A stroke paints one colour. Foreground-to-background jitter and per-dab hue, saturation and brightness are not here yet.'));

    host.appendChild(section('Transfer', false, (b) => {
      b.appendChild(pct('Opacity', s.opacity, (v) => { s.opacity = v; }, 1));
      b.appendChild(pct('Flow', s.flow, (v) => { s.flow = v; }, 1));
      b.appendChild(checkbox('Pen pressure sets flow', s.pressureFlow, (v) => { s.pressureFlow = v; changed(); }));
      b.appendChild(checkbox('Pen pressure sets opacity', s.pressureOpacity, (v) => { s.pressureOpacity = v; changed(); }));
    }));

    host.appendChild(section('Brush Pose', false, () => {}, undefined,
      'Pressure is the only pen axis read: tilt, rotation and the stylus pose are not.'));
    host.appendChild(section('Noise', false, () => {}, undefined,
      'Dab edges are smooth: the grain Photoshop adds to a tip is not applied here.'));

    host.appendChild(section('Wet Edges', false, (b) => {
      b.appendChild(hint('Lighter inside, darker at the rim, as a watercolour dries.'));
    }, { on: s.wetEdges, onChange: (v) => { s.wetEdges = v; changed(); } }));

    host.appendChild(section('Build-up', s.buildUp, (b) => {
      b.appendChild(slider({ label: 'Rate', min: 4, max: 60, value: s.buildUpRate, unit: ' /s', onInput: (n) => { s.buildUpRate = n; } }));
      b.appendChild(hint('Airbrush: paint keeps arriving while the pointer rests.'));
    }, { on: s.buildUp, onChange: (v) => { s.buildUp = v; changed(); } }));

    host.appendChild(section('Smoothing', false, (b) => {
      b.appendChild(pct('Smoothing', s.smoothing, (v) => { s.smoothing = v; }, 0, 95));
    }));

    host.appendChild(section('Protect Texture', false, () => {}, undefined,
      'There to lock a texture\'s scale across presets, and there is no texture to lock.'));

    if (this.erasing && !onMask) {
      host.appendChild(section('Eraser', true, (b) => {
        b.appendChild(chipRow<boolean>('Erases by', [
          { label: 'Cutting out', value: false, title: 'Takes alpha away and leaves a hole.' },
          { label: 'Matte colour', value: true, title: 'Paints the document matte over the pixels instead.' },
        ], (v) => this.eraseToMatte === v, (v) => {
          this.eraseToMatte = v;
          persistSoon();
          ctx.refreshOptions();
        }));
        b.appendChild(hint(this.eraseToMatte
          ? `Paints ${ctx.store.doc.matte} over the layer rather than punching through it; the result survives a flatten to JPEG unchanged.`
          : 'Takes alpha away, so whatever sits below shows through the hole.'));
      }));
    }

    host.appendChild(hint(onMask
      ? this.erasing
        ? 'Hides this layer where you paint. Switch to the brush to bring it back.'
        : 'Brings this layer back where you paint. Nothing here changes its pixels.'
      : '[ and ] resize the brush.'));
    drawPreview();
  }

  /** After an edit in one place, bring the other up to date on the next frame. */
  private edited(ctx: ToolContext, which: 'panel' | 'both'): void {
    this.presetName = '';
    persistSoon();
    (this.barHost?.querySelector('.brush-chip') as (HTMLElement & { redraw?: () => void }) | null)?.redraw?.();
    if (which === 'both') this.schedule(ctx, 'bar');
    this.schedule(ctx, 'panel');
  }

  private schedule(ctx: ToolContext, which: 'bar' | 'panel'): void {
    if (this.pending[which]) return;
    this.pending[which] = true;
    requestAnimationFrame(() => {
      this.pending[which] = false;
      const host = which === 'bar' ? this.barHost : this.panelHost;
      if (!host) return;
      if (which === 'panel') {
        const open = Array.from(host.querySelectorAll('details')).map((d) => d.open);
        const scroll = host.parentElement?.scrollTop ?? 0;
        host.textContent = '';
        this.buildOptions(host, ctx);
        host.querySelectorAll('details').forEach((d, i) => { if (open[i] !== undefined) d.open = open[i]!; });
        if (host.parentElement) host.parentElement.scrollTop = scroll;
      } else {
        // The bar is rebuilt only from the panel or the picker, never while one
        // of its own fields is being dragged.
        host.textContent = '';
        this.buildBar(host, ctx);
      }
    });
  }

  /**
   * The brush cursor: the tip's full diameter, the number on the bar, so the
   * circle is where the stroke reaches. Flattened and turned as the tip is, at
   * full size whatever the pressure. A feather tip also shows its solid core,
   * dashed, inside the outline of its fade.
   */
  brushOutline(ctx: ToolContext): CursorOutline | null {
    const s = this.strokeSettings(ctx);
    const active = ctx.store.activeLayer();
    const scale = ctx.docScale() * (active ? maxScaleOf(active) : 1);
    if (s.square && s.aliased) {
      const w = Math.max(1, Math.round(s.size)) * scale;
      return { width: w, height: w, angle: 0, square: true };
    }
    const spec = tipSpec(s);
    const d = spec.diameter;
    return {
      width: d * Math.max(0.01, s.roundness) * scale,
      height: d * scale,
      angle: s.angleFollowsStroke ? 0 : (s.angle * Math.PI) / 180,
      square: false,
      ...(s.tip === 'feather' ? { core: s.size * scale } : {}),
    };
  }

  // --------------------------------------------------------------- the stroke

  onPointerDown(p: StrokeSample, ctx: ToolContext): void {
    const layer = ctx.store.activeLayer();
    if (!layer) return;
    // The selection, taken once: mask tiles on a layer no canvas can hold, one
    // layer-space canvas otherwise. Only the tile form can clip a native stroke.
    const clip = selectionClip(ctx.store, layer);
    this.nativeStroke = !!layer.surface && (layer.surface.width * layer.surface.height > 512 * 512 || layer.kind === 'paint' && ctx.store.doc.width * ctx.store.doc.height > 512 * 512) && (ctx.store.selection.empty || isLayerClip(clip)) && !layer.lockTransparency;
    if (!(this.nativeStroke ? ctx.target === 'mask' ? maskRef(layer) : rasterRef(layer) : ctx.store.surface(layer, ctx.target))) return;
    // History first, so it keeps the layer as it was, cropped, rather than
    // the full-size canvas the stroke needs.
    ctx.history.push();
    // An empty paint layer holds nothing until the moment it is drawn on.
    ctx.store.materialize(layer);
    const surface = (this.nativeStroke ? ctx.target === 'mask' ? maskRef(layer) : rasterRef(layer) : ctx.store.surface(layer, ctx.target))!;
    // Every write is declared on pointer-up, so the copy keeps its identity.
    ctx.store.detachTarget(layer, ctx.target, true);

    const local = toLayerSpace(p, layer);
    const start: StrokeSample = { x: local.x, y: local.y, pressure: p.pressure };
    // A copy: dragging a slider mid-stroke must not change the stroke under way.
    const s = this.strokeSettings(ctx);
    this.strokeMode = this.modeFor(ctx, s);
    const deferPreview = this.nativeStroke && flag('wasmPaint') && wasmTierEnabled()
      && ctx.store.selection.empty && (this.strokeMode === 'source-over' || this.strokeMode === 'destination-out');
    this.stroke = new BrushStroke(surface.width, surface.height, s, this.colorFor(ctx), start, this.nativeStroke, undefined, deferPreview);
    this.strokeLayerId = layer.id;
    this.strokeTarget = ctx.target;
    this.strokeAlpha = s.opacity;
    this.strokeClip = clip;
    if (isLayerClip(clip)) {
      // The mask around the pointer first, so the first dabs are not clipped
      // away while the tiles are computed.
      const m = 256;
      clip.prefetch({ x: local.x - m, y: local.y - m, w: m * 2, h: m * 2 }, () => ctx.requestRender(true));
    }
    if (s.buildUp) this.startBuildUp(ctx);
    ctx.liftLayers?.([layer]);
    ctx.requestRender(true);
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    if (!this.stroke) return;
    const layer = ctx.store.layerById(this.strokeLayerId);
    if (!layer) return;
    const local = toLayerSpace(p, layer);
    this.stroke.moveTo({ x: local.x, y: local.y, pressure: p.pressure });
    const clip = this.strokeClip, bounds = this.stroke.bounds;
    if (isLayerClip(clip) && bounds) clip.prefetch({ x: bounds.x - 64, y: bounds.y - 64, w: bounds.w + 128, h: bounds.h + 128 }, () => ctx.requestRender(true));
    ctx.requestRender(true);
  }

  onPointerUp(p: StrokeSample, ctx: ToolContext): void {
    const stroke = this.stroke;
    this.stroke = null;
    this.stopBuildUp();
    if (!stroke) return;

    const layer = ctx.store.layerById(this.strokeLayerId);
    if (layer) {
      // Catch the smoothed pen up to where the pointer actually stopped, or a
      // quick flick would end short of its own endpoint.
      const local = toLayerSpace(p, layer);
      stroke.end({ x: local.x, y: local.y, pressure: p.pressure });

      const tiled = this.nativeStroke ? this.strokeTarget === 'mask' ? layer.maskSurface : layer.surface : undefined;
      if (tiled && stroke.bounds) {
        // `wasmPaint`: one stroke is one colour over its coverage, so the store
        // can composite it per tile. A selection mask is not one of the shapes
        // the store's commit takes, so it goes through the canvas commit above.
        let landed: Promise<unknown>;
        if (isLayerClip(this.strokeClip)) landed = this.commitClipped(tiled, stroke, this.strokeClip);
        else {
          const masked = this.commitAsMask(tiled, stroke);
          if (masked) landed = masked;
          else {
            const canvas = stroke.renderPreview();
            landed = tiled.commit(canvas, { x: stroke.originX, y: stroke.originY }, stroke.bounds, this.strokeMode, this.strokeAlpha).catch(console.error);
          }
        }
        const settling = this.settling = { stroke, layerId: this.strokeLayerId, target: this.strokeTarget, mode: this.strokeMode, alpha: this.strokeAlpha, clip: this.strokeClip };
        const area = stroke.bounds;
        void landed.then(() => tiled.ready(area)).catch(() => {}).finally(() => {
          if (this.settling !== settling) return;
          this.settling = null;
          ctx.requestRender(false);
        });
        ctx.store.touchSurface(layer);
      } else {
        // PERF-TODO: tile-native selection/alpha-lock stroke; compatibility materialization.
        const surface = ctx.store.surface(layer, this.strokeTarget);
        if (surface) {
          const c = ctx2d(surface);
          c.save();
          c.globalAlpha = this.strokeAlpha;
          c.globalCompositeOperation = this.strokeMode;
          const clip = this.strokeClip;
          c.drawImage(clip && !isLayerClip(clip) ? clipped(stroke.canvas, clip, this.clipScratch, stroke.originX, stroke.originY) : stroke.canvas, stroke.originX, stroke.originY);
          c.restore();
        }
        // The write is what has to be declared, or anything holding a picture
        // of the document keeps the pre-stroke one.
        ctx.store.touchPixels(surface, stroke.bounds);
      }
      ctx.store.settle(layer);
    }
    this.strokeClip = null;
    ctx.liftLayers?.(null);
    ctx.store.emit();
    ctx.requestRender(false);
  }

  /**
   * Commit a stroke clipped to the selection into the tiles.
   *
   * The store's mask commit takes only a rectangle of clip, so with a selection
   * the stroke keeps the canvas commit — bounded to its own box, never to the
   * layer, and clipped tile by tile. Every mask tile the stroke reaches is
   * waited for first: a missing one reads as unselected, and committing that
   * would quietly drop paint the stroke put inside the selection.
   */
  private commitClipped(tiled: TiledSurface, stroke: BrushStroke, clip: LayerClip): Promise<void> {
    const bounds = intersect(stroke.bounds!, rect(0, 0, tiled.width, tiled.height));
    if (!bounds || !bounds.w || !bounds.h) return Promise.resolve();
    const canvas = stroke.renderPreview();
    const originX = stroke.originX, originY = stroke.originY;
    const mode = this.strokeMode, alpha = this.strokeAlpha, scratch = this.clipScratch;
    return (async () => {
      await clip.ready({ x: originX, y: originY, w: canvas.width, h: canvas.height });
      const limited = clippedRegion(canvas, clip, scratch, originX, originY);
      await tiled.commit(limited, { x: originX, y: originY }, bounds, mode, alpha);
    })().catch(console.error);
  }

  /**
   * Commit the stroke as a coverage mask into the tiles, in the store.
   *
   * The stroke is one colour over its coverage, and the engine already holds the
   * coverage per tile, so it snapshots those sparse float tiles for the worker
   * to quantize and blend. `TiledSurface.commitMask` blends into every tile it
   * touches inside the worker. That replaces, per tile, a canvas
   * allocation, a `drawImage` of the old tile, a clip, a second `drawImage`, a
   * `createImageBitmap` and the encode that followed — and on the stroke's side
   * it replaces a `getImageData` of the whole stroke box.
   *
   * Returns false — nothing allocated, nothing changed — when this stroke is
   * not the shape the tile path can take, and the caller uses the canvas commit.
   * A selection is one such shape: it is a mask, not a rectangle, and the store
   * is only told rectangles so far. Otherwise, the commit landing.
   */
  private commitAsMask(tiled: TiledSurface, stroke: BrushStroke): Promise<unknown> | false {
    if (!flag('wasmPaint') || !wasmTierEnabled()) return false;
    if (this.strokeClip) return false;
    const mode = this.strokeMode === 'destination-out' ? 1 : this.strokeMode === 'source-over' ? 0 : -1;
    if (mode < 0) return false;
    const bounds = intersect(stroke.bounds!, rect(0, 0, tiled.width, tiled.height));
    if (!bounds || !bounds.w || !bounds.h) return false;
    const mask = stroke.maskSnapshot(bounds);
    const alpha = this.strokeAlpha;
    const compositeMode = this.strokeMode;
    const committed = intersect(bounds, rect(0, 0, tiled.width, tiled.height))!;
    return tiled.commitMask(mask, bounds, stroke.colorWord, alpha, mode as 0 | 1, committed, undefined, () => stroke.maskOf(bounds))
      .then((ok) => {
        if (!ok) {
          const canvas = stroke.renderPreview();
          return tiled.commit(canvas, { x: stroke.originX, y: stroke.originY }, bounds, compositeMode, alpha);
        }
        return undefined;
      })
      .catch(console.error);
  }

  /**
   * Keep dabbing while the pointer rests, in dabs per second off the clock
   * rather than per frame, so how dark a spot gets depends on how long it was
   * held and not on how fast the machine is.
   */
  private startBuildUp(ctx: ToolContext): void {
    if (this.idle !== null) return;
    this.lastEmit = performance.now();
    const tick = (): void => {
      const stroke = this.stroke;
      if (!stroke) {
        this.stopBuildUp();
        return;
      }
      const rate = Math.max(1, stroke.settings.buildUpRate);
      const now = performance.now();
      const due = ((now - this.lastEmit) / 1000) * rate;
      if (due >= 1) {
        const n = Math.floor(due);
        this.lastEmit += (n / rate) * 1000;
        stroke.spray(n);
        ctx.requestRender(true);
      }
      this.idle = requestAnimationFrame(tick);
    };
    this.idle = requestAnimationFrame(tick);
  }

  private stopBuildUp(): void {
    if (this.idle === null) return;
    cancelAnimationFrame(this.idle);
    this.idle = null;
  }

  onCancel(ctx: ToolContext): void {
    const active = this.stroke !== null;
    this.stopBuildUp();
    this.stroke = null;
    this.strokeClip = null;
    if (active) { ctx.liftLayers?.(null); ctx.requestRender(false); }
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (e.key === 'Escape' && this.stroke) {
      this.onCancel(ctx);
      return true;
    }
    if (e.key === '[' || e.key === ']') {
      const s = this.settings(ctx);
      const step = sizeStep(e.key === '[' ? s.size - 1 : s.size);
      s.size = Math.max(1, Math.min(5000, s.size + (e.key === '[' ? -step : step)));
      persistSoon();
      ctx.refreshOptions();
      return true;
    }
    return false;
  }

  overlay(): StrokeOverlay | null {
    const live = this.stroke ? { stroke: this.stroke, layerId: this.strokeLayerId, target: this.strokeTarget, mode: this.strokeMode, alpha: this.strokeAlpha, clip: this.strokeClip } : this.settling;
    if (!live) return null;
    const { stroke, clip } = live;
    const canvas = stroke.renderPreview();
    return {
      layerId: live.layerId,
      originX: stroke.originX, originY: stroke.originY,
      buffer: isLayerClip(clip) ? clippedRegion(canvas, clip, this.clipScratch, stroke.originX, stroke.originY)
        : clip ? clipped(canvas, clip, this.clipScratch, stroke.originX, stroke.originY) : canvas,
      target: live.target,
      mode: live.mode,
      alpha: live.alpha,
      takeDirty: () => stroke.takeDirty(),
      bounds: () => stroke.bounds,
    };
  }
}

const BRUSH_ICON =
  '<path d="M6 20c2.5 0 4-1.6 4-3.8 0-1.5-1-2.4-2.3-2.4C6.2 13.8 5 15 5 17c0 1.4-.6 2.3-2 3 .8.5 2 .6 3 0z"/><path d="M9.6 14.3 19 5"/>';
const ERASER_ICON = '<path d="M8.5 19H20"/><path d="m13 5 6 6-7.5 7.5H8L4.5 15z"/>';
const PIXEL_ICON = '<path d="M4 20v-4h4v-4h4V8h4V4h4v8h-4v4h-4v4z"/>';
const FEATHER_ICON = '<path d="M20 4C11 4 6 9 5 19"/><path d="M20 4c0 7-5 11-12 11"/><path d="M9 11h6M7 15h4"/>';
const FEATHER_ERASER_ICON = '<path d="M8.5 19H20"/><path d="m13 5 6 6-7.5 7.5H8L4.5 15z" stroke-dasharray="2 2"/>';

export const brushTool = new PaintTool(
  'brush', 'Brush', BRUSH_ICON,
  'Paints on the selected layer, or reveals it when a mask is selected.',
  'b', 'brush',
);

export const eraserTool = new PaintTool(
  'eraser', 'Eraser', ERASER_ICON,
  'Rubs through the selected layer. With a mask selected it hides instead of deleting, so you can paint it back.',
  'e', 'eraser',
);

export const pixelBrushTool = new PaintTool(
  'pixel-brush', 'Pixel Brush', PIXEL_ICON,
  'Paint hard square pixels without antialiasing. Uses the active selection; Escape cancels.',
  'b', 'pixel', 'brush',
);

export const featherBrushTool = new PaintTool(
  'feather-brush', 'Feather Brush', FEATHER_ICON,
  "Fotox's feather tip as a brush: a solid core with a long, invisible fade that never blotches.",
  'b', 'feather-brush', 'brush',
);

export const featherEraserTool = new PaintTool(
  'feather-eraser', 'Feather Eraser', FEATHER_ERASER_ICON,
  "Fotox's Feather Eraser: the softest transition between two images. Size is the core, Feather the fade on each side.",
  'e', 'feather-eraser', 'eraser',
);

