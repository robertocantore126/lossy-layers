import { maxScaleOf } from '../core/transform';
import { rasterRef, maskRef } from '../core/tiles/layer';
import { BrushStroke, defaultBrush, featherBrush, previewStroke, previewTip, tipSpec, type BrushSettings, type StrokeSample } from '../core/brush';
import type { CursorOutline } from '../ui/brushCursor';
import { applyPreset, BRUSH_GROUPS, presetsOf, type BrushPreset } from '../core/brush-presets';
import { ctx2d, newCanvas } from '../core/canvas';
import { flag } from '../core/flags';
import { intersect, rect, type Rect } from '../core/rect';
import type { TiledSurface } from '../core/tiles/surface';
import { wasmTierEnabled } from '../core/tiles/wasmTier';
import { persistSoon, recall, remember } from '../core/brush-memory';
import { clipped, clippedRegion, isLayerClip, selectionClip, type LayerClip } from './clip';
import { toLayerSpace } from '../core/compositor';
import type { EditTarget, StrokeOverlay } from '../core/types';
import { checkbox, chipRow, el, hint, rangeField, scrubField, sign, svgIcon, vline } from '../ui/controls';
import { swatchField } from '../ui/colorPicker';
import { presetGrid, type GridCell } from '../ui/presetGrid';
import { closePopups, openPopup, popupAnchor } from '../ui/popMenu';
import type { Tool, ToolContext } from './types';
import { noteColour, paintMode, PAINT_MODE_BRUSHES, pencilColour } from './paintMode';

/**
 * Which painting tool this is.
 *
 * Every one of them is the same stroke on the same engine; they differ in
 * whose settings they hold, how the finished stroke merges, and which
 * controls the bar offers.
 */
type PaintKind = 'brush' | 'eraser' | 'pixel' | 'ink' | 'spline' | 'feather-brush' | 'feather-eraser';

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

/**
 * Tip thumbnails, drawn once each: a panel holding forty of them would
 * otherwise stamp every dab again on every redraw.
 */
const tipPictures = new Map<string, HTMLCanvasElement>();
const TIP_PICTURE_LIMIT = 64;

/** The tip's own shape, at `px` square, drawn by the engine the stroke uses. */
function tipPicture(s: BrushSettings, px: number, color = '#ffffff'): HTMLCanvasElement {
  const key = `${px}|${color}|${s.tip}|${s.size}|${s.hardness}|${s.roundness}|${s.angle}|${s.feather}|${s.breakup}|${s.aliased ? 1 : 0}${s.square ? 1 : 0}`;
  let c = tipPictures.get(key);
  if (c) {
    tipPictures.delete(key);
    tipPictures.set(key, c);
    return c;
  }
  c = previewTip(px, s, color);
  tipPictures.set(key, c);
  if (tipPictures.size > TIP_PICTURE_LIMIT) tipPictures.delete(tipPictures.keys().next().value!);
  return c;
}

/** The brushes here are the built-in set: a preset is picked, not written down. */
const PRESET_LOCK = 'The brushes here are the built-in set: a preset is picked, not renamed, saved or deleted.';

/** A toggle that is a picture with a title on it, as Photoshop's pressure buttons are. */
function iconToggle(title: string, inner: string, on: boolean, onChange: (v: boolean) => void): HTMLButtonElement {
  const b = el('button', 'toggle icon-toggle');
  b.type = 'button';
  b.title = title;
  b.setAttribute('aria-label', title);
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.innerHTML = svgIcon(inner, 16);
  b.addEventListener('click', () => {
    const v = b.getAttribute('aria-pressed') !== 'true';
    b.setAttribute('aria-pressed', v ? 'true' : 'false');
    onChange(v);
  });
  return b;
}

/** The pen's pressure, as the two buttons that carry it in a brush bar. */
const PRESSURE_ICON = {
  size: '<path d="M4 12h6"/><path d="m8 9 3 3-3 3"/><circle cx="17" cy="12" r="3.5"/>',
  opacity: '<circle cx="12" cy="12" r="7"/><path d="M12 5a7 7 0 0 1 0 14z" fill="currentColor" stroke="none"/>',
};

/** One row of the Brush panel's list, and the controls it shows when chosen. */
interface PanelSection {
  id: string;
  label: string;
  /** The section's own switch: Photoshop's checkbox beside its name. */
  toggle?: { value(): boolean; set(on: boolean): void };
  /** Photoshop's section, which the app does not have: the reason, no controls. */
  missing?: string;
  body?(b: HTMLElement): void;
}

/**
 * The tip in its box: the dab, the two axes through it, and a handle at each
 * end of them, as Photoshop's Brush Tip Shape draws it. The box is a fixed
 * size, so the tip is scaled to it and the number beside it carries the size.
 */
function drawTipGauge(cv: HTMLCanvasElement, s: BrushSettings): void {
  const c = ctx2d(cv);
  const n = cv.width;
  const mid = n / 2;
  const rx = (n / 2 - 8) * Math.max(0.05, s.roundness);
  const ry = n / 2 - 8;
  const a = (s.angle * Math.PI) / 180;
  const at = (x: number, y: number): [number, number] => [
    mid + x * Math.cos(a) - y * Math.sin(a),
    mid + x * Math.sin(a) + y * Math.cos(a),
  ];
  c.clearRect(0, 0, n, n);
  c.drawImage(tipPicture(s, n), 0, 0);
  // A soft tip has no edge of its own, so the rim is drawn: it is where the
  // stroke stops, and the four handles sit on it.
  c.strokeStyle = 'rgba(255,255,255,.45)';
  c.lineWidth = 1;
  c.beginPath();
  c.ellipse(mid, mid, rx, ry, a, 0, Math.PI * 2);
  c.stroke();
  const handles: [number, number][] = [at(rx, 0), at(-rx, 0), at(0, ry), at(0, -ry)];
  c.strokeStyle = 'rgba(255,255,255,.25)';
  c.beginPath();
  c.moveTo(handles[1]![0], handles[1]![1]);
  c.lineTo(handles[0]![0], handles[0]![1]);
  c.moveTo(handles[3]![0], handles[3]![1]);
  c.lineTo(handles[2]![0], handles[2]![1]);
  c.stroke();
  c.fillStyle = '#d4d4d4';
  for (const [x, y] of handles) {
    c.beginPath();
    c.arc(x, y, 3.5, 0, Math.PI * 2);
    c.fill();
  }
}

/** `[` and `]` step the size the way Photoshop does: finer when small. */
function sizeStep(size: number): number {
  return size < 10 ? 1 : size < 50 ? 5 : size < 100 ? 10 : size < 500 ? 25 : 100;
}

export class PaintTool implements Tool {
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
  /** Which of the Brush panel's sections the right-hand column is showing. */
  private section = 'tip';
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
      : kind === 'ink' ? { ...defaultBrush(), size: 6, hardness: 1, spacing: 0.08, smoothing: 0.35, pressureSize: true }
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

  /** Hard square pixels: the Pixel Brush, and the Spline Brush that lays its stroke along a curve. */
  private get pixelStroke(): boolean {
    return this.kind === 'pixel' || this.kind === 'spline';
  }

  /** The settings this tool edits: the shared brush, or its own. The Spline Brush draws with the Pixel Brush's. */
  private settings(ctx: ToolContext): BrushSettings {
    if (this.kind === 'spline') return pixelBrushTool.own!;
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
    // The curve is already smooth, and its taper arrives as pressure.
    if (this.kind === 'spline') Object.assign(s, { smoothing: 0, pressureSize: true });
    const { hard, block } = this.fixed();
    if (hard) Object.assign(s, { aliased: true, hardness: 1, flow: 1, buildUp: false, tip: 'round' });
    if (block) Object.assign(s, { square: true, size: BLOCK_SCREEN_PX / Math.max(1e-3, ctx.docScale()), opacity: 1, pressureSize: false, pressureOpacity: false, smoothing: 0 });
    return s;
  }

  private colorFor(ctx: ToolContext): string {
    if (ctx.target === 'mask') return '#ffffff';
    if (this.paintingMatte(ctx)) return ctx.store.doc.matte;
    if (this.erasing) return '#000000';
    if (this.inPaintMode()) return pencilColour(ctx.brushSettings.color);
    return ctx.brushSettings.color;
  }

  /** cpaint's pencil: black unless the coloured pencil is picked. */
  private inPaintMode(): boolean {
    return paintMode.on && PAINT_MODE_BRUSHES.has(this.id);
  }

  private modeFor(ctx: ToolContext, s: BrushSettings): GlobalCompositeOperation {
    if (this.erasing) return this.paintingMatte(ctx) ? 'source-over' : 'destination-out';
    // A mask has no colour to blend: the brush only reveals.
    return ctx.target === 'mask' ? 'source-over' : s.mode;
  }

  // ------------------------------------------------------------------ the bar

  /**
   * The bar for Brush and Eraser, in Photoshop's and Photopea's order: the
   * tip's chip and its picker, Size, the blend mode, Opacity, Flow, Smooth,
   * the pen's two pressure buttons, and the colour. Hardness is not here:
   * Photoshop keeps it in the picker and the Brush panel, and so does this.
   *
   * The feather tools carry Fotox's own row instead: Size, Feather, Opacity,
   * Flow, Breakup, Smooth.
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
      host.appendChild(this.barSelect('Blend Mode', BLEND_MODES, s.mode, (v) => { s.mode = v; changed(); }));
    }
    host.appendChild(disable(pct('Opacity', () => s.opacity, (v) => { s.opacity = v; }, 1), block));
    if (!this.pixelStroke) {
      host.appendChild(disable(pct('Flow', () => s.flow, (v) => { s.flow = v; }, 1), hard));
    }
    if (this.feathered) host.appendChild(pct('Breakup', () => s.breakup, (v) => { s.breakup = v; }));
    if (!this.pixelStroke) {
      host.appendChild(pct('Smooth', () => s.smoothing, (v) => { s.smoothing = Math.min(0.95, v); }));
      host.appendChild(vline());
      host.appendChild(iconToggle('Pen pressure controls size', PRESSURE_ICON.size, s.pressureSize, (v) => { s.pressureSize = v; changed(); }));
      host.appendChild(iconToggle('Pen pressure controls opacity', PRESSURE_ICON.opacity, s.pressureOpacity, (v) => { s.pressureOpacity = v; changed(); }));
    }
    if (!this.erasing && ctx.target !== 'mask') {
      host.appendChild(vline());
      host.appendChild(swatchField('Colour', ctx.brushSettings.color, (v) => { ctx.brushSettings.color = v; changed(); }, 'Brush colour'));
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

  /** The preset chip: the tip itself, its size, and the picker behind it. */
  private chip(ctx: ToolContext): HTMLElement {
    const b = el('button', 'brush-chip');
    b.type = 'button';
    b.title = 'Brush Preset picker';
    b.setAttribute('aria-label', 'Brush Preset picker');
    const cv = el('canvas');
    cv.width = 52;
    cv.height = 52;
    const size = el('span', 'chip-size');
    b.append(cv, size);
    const draw = (): void => {
      const s = this.strokeSettings(ctx);
      const c = ctx2d(cv);
      c.clearRect(0, 0, cv.width, cv.height);
      c.drawImage(tipPicture(s, cv.width), 0, 0);
      size.textContent = String(Math.round(s.size));
    };
    draw();
    (b as HTMLElement & { redraw?: () => void }).redraw = draw;
    if (this.pixelStroke) return b;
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
   * The Brush Preset picker, as Photopea draws it: the tip in a box on the
   * left — dragged to turn it and to flatten it — the two numbers that matter
   * beside it, then the presets themselves: a folder row, then a grid of tips
   * with the size under each, and a preset's own menu behind a right-click.
   *
   * The search box is the app's own. Photopea has none, and forty presets with
   * names is exactly the case one is for.
   */
  private buildPicker(ctx: ToolContext): HTMLElement {
    const pop = el('div', 'brush-picker');
    const s = this.settings(ctx);
    const refresh = (): void => this.edited(ctx, 'both');

    const gauge = el('canvas', 'bp-gauge');
    gauge.width = 168;
    gauge.height = 168;
    gauge.title = 'The tip. Drag across it to turn it and to flatten it.';
    const drawGauge = (): void => drawTipGauge(gauge, this.strokeSettings(ctx));

    const ranges = el('div', 'bp-ranges');
    ranges.appendChild(rangeField({
      label: 'Size:', min: 1, max: 1000, unit: 'px', width: 52, value: Math.round(s.size),
      onInput: (n) => { s.size = n; drawGauge(); refresh(); },
    }));
    ranges.appendChild(this.feathered
      ? rangeField({
        label: 'Feather:', min: 0, max: 1000, unit: 'px', width: 52, value: Math.round(s.feather),
        onInput: (n) => { s.feather = n; drawGauge(); refresh(); },
      })
      : rangeField({
        label: 'Hardness:', min: 0, max: 100, unit: '%', width: 52, value: Math.round(s.hardness * 100),
        onInput: (n) => { s.hardness = n / 100; drawGauge(); refresh(); },
      }));
    const top = el('div', 'bp-top');
    top.append(gauge, ranges);
    pop.appendChild(top);

    // Dragging across the tip turns it and flattens it, as Photoshop's own box
    // does. A press on the middle would flatten it to nothing, so the drag only
    // starts once the pointer is off the centre.
    gauge.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      const box = gauge.getBoundingClientRect();
      const turn = (x: number, y: number): void => {
        const dx = x - (box.left + box.width / 2);
        const dy = y - (box.top + box.height / 2);
        const d = Math.hypot(dx, dy);
        if (d < 6) return;
        s.angle = Math.round((Math.atan2(dy, dx) * 180) / Math.PI);
        s.roundness = Math.max(0.05, Math.min(1, d / (box.width / 2)));
        drawGauge();
        refresh();
      };
      gauge.setPointerCapture(ev.pointerId);
      turn(ev.clientX, ev.clientY);
      const move = (m: PointerEvent): void => turn(m.clientX, m.clientY);
      const end = (): void => {
        gauge.removeEventListener('pointermove', move);
        gauge.removeEventListener('pointerup', end);
        gauge.removeEventListener('pointercancel', end);
      };
      gauge.addEventListener('pointermove', move);
      gauge.addEventListener('pointerup', end);
      gauge.addEventListener('pointercancel', end);
    });

    const search = el('input', 'bp-search');
    search.type = 'search';
    search.placeholder = 'Search Brushes';
    search.setAttribute('aria-label', 'Search Brushes');
    pop.appendChild(search);

    const grid = el('div', 'bp-grid');
    pop.appendChild(grid);
    const fill = (): void => {
      const q = search.value.trim().toLowerCase();
      const cells = this.presetCells(ctx, true).filter((c) => !q || c.name.toLowerCase().includes(q));
      grid.replaceChildren(cells.length ? presetGrid(cells) : hint('No brush by that name.'));
    };
    search.addEventListener('input', fill);
    fill();
    // Photopea manages presets from the cell's own menu; the section Photoshop
    // hides behind its gear is here as the one line saying why there is none.
    pop.appendChild(hint(PRESET_LOCK));
    drawGauge();
    return pop;
  }

  /**
   * Every preset as the picker's and the panel's cell: tip, size, folder. A
   * pick in the picker closes it; a pick in the panel leaves the panel open, as
   * Photoshop's does.
   */
  private presetCells(ctx: ToolContext, close: boolean): GridCell[] {
    const cells: GridCell[] = [];
    for (const group of BRUSH_GROUPS) {
      for (const p of presetsOf(group)) {
        const settings: BrushSettings = { ...defaultBrush(), ...p.settings };
        cells.push({
          name: p.name,
          group,
          size: String(Math.round(settings.size)),
          picture: tipPicture(settings, 48),
          current: p.name === this.presetName,
          pick: () => this.pickPreset(ctx, p, close),
          menu: [
            { label: 'Name Change…', disabled: true, title: PRESET_LOCK },
            { label: 'Delete…', disabled: true, title: PRESET_LOCK },
          ],
        });
      }
    }
    return cells;
  }

  private pickPreset(ctx: ToolContext, p: BrushPreset, close = true): void {
    const s = this.settings(ctx);
    // A preset owns the brush but not the colour, which stays whatever was mixed.
    const next = applyPreset(s, p);
    // The feather tools stay feather tools whatever preset is picked.
    if (this.feathered) next.tip = 'feather';
    Object.assign(s, next);
    this.presetName = p.name;
    persistSoon();
    if (close) closePopups();
    ctx.refreshOptions();
  }

  // ---------------------------------------------------------------- the panel

  /**
   * The Brush panel, as Photopea lays it out: the sections down the left, each
   * with its own switch; the tip's presets and the chosen section's controls on
   * the right; the stroke the brush would draw along the bottom.
   *
   * Photoshop's sections the app does not have stay in the list, in Photoshop's
   * order and greyed, holding the reason where their controls would be: a
   * missing feature read as missing is worth more than a panel that looks
   * complete.
   */
  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    this.panelHost = host;
    const s = this.settings(ctx);
    const onMask = ctx.target === 'mask';
    const { hard, block } = this.fixed();
    host.appendChild(sign(onMask ? `${this.label} — on mask` : this.label));

    const preview = el('canvas', 'brush-preview stroke');
    preview.width = 300;
    preview.height = 80;
    const drawPreview = (): void => {
      const c = ctx2d(preview);
      c.fillStyle = '#1b1b1b';
      c.fillRect(0, 0, preview.width, preview.height);
      c.globalAlpha = s.opacity;
      c.drawImage(previewStroke(preview.width, preview.height, this.strokeSettings(ctx), onMask || this.erasing ? '#ffffff' : ctx.brushSettings.color), 0, 0);
      c.globalAlpha = 1;
    };
    (preview as HTMLElement & { redraw?: () => void }).redraw = drawPreview;
    // Every control here also changes the bar's numbers and the chip.
    const changed = (): void => {
      this.presetName = '';
      persistSoon();
      drawPreview();
      this.schedule(ctx, 'bar');
    };
    // Photopea's number, which is Photoshop's too: caption and field on one
    // line, the slider under both.
    const range = (label: string, min: number, max: number, unit: string, value: number, set: (n: number) => void): HTMLElement =>
      rangeField({ label, min, max, unit, width: 56, value, onInput: (n) => { set(n); changed(); } });
    const pct = (label: string, min: number, max: number, value: number, set: (v: number) => void): HTMLElement =>
      range(label, min, max, '%', Math.round(value * 100), (n) => set(n / 100));

    if (this.pixelStroke) {
      host.appendChild(range('Size:', 1, 100, 'px', s.size, (n) => { s.size = n; }));
      host.appendChild(pct('Opacity:', 1, 100, s.opacity, (v) => { s.opacity = v; }));
      host.appendChild(hint('Hard square pixels, no antialiasing. Uses the active selection; Escape cancels.'));
      host.appendChild(preview);
      drawPreview();
      return;
    }

    // Photoshop's list, in its order, with the app's own Eraser after it.
    const sections: PanelSection[] = [
      {
        id: 'tip',
        label: 'Tip Shape',
        body: (b) => {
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
          b.appendChild(range(s.tip === 'feather' || this.feathered ? 'Core size:' : 'Size:', 1, 1000, 'px', Math.round(s.size), (n) => { s.size = n; }));
          if (s.tip === 'feather' || this.feathered) {
            b.appendChild(range('Feather:', 0, 1000, 'px', Math.round(s.feather), (n) => { s.feather = n; }));
            b.appendChild(pct('Breakup:', 0, 100, s.breakup, (v) => { s.breakup = v; }));
            b.appendChild(hint('Size is the solid core, Feather how far the fade runs on each side. The stroke keeps the strongest touch, so scrubbing back and forth never blotches; more strokes build up.'));
          } else if (!hard) {
            b.appendChild(pct('Hardness:', 0, 100, s.hardness, (v) => { s.hardness = v; }));
          }
          // A feather stroke is swept round, so it has no angle or roundness to turn.
          if (!block && s.tip !== 'feather' && !this.feathered) {
            b.appendChild(range('Angle:', -180, 180, '°', s.angle, (n) => { s.angle = n; }));
            b.appendChild(pct('Roundness:', 1, 100, s.roundness, (v) => { s.roundness = Math.max(0.01, v); }));
          }
          b.appendChild(pct('Spacing:', 1, 300, s.spacing, (v) => { s.spacing = Math.max(0.01, v); }));
          if (!hard && s.tip !== 'feather' && !this.feathered) {
            b.appendChild(checkbox('Aliased — pixel edges', s.aliased, (v) => { s.aliased = v; changed(); }));
          }
        },
      },
      {
        id: 'dynamics',
        label: 'Tip Dynamics',
        toggle: {
          value: () => s.pressureSize || s.sizeJitter > 0 || s.angleJitter > 0 || s.angleFollowsStroke,
          set: (on) => {
            if (on) s.pressureSize = true;
            else Object.assign(s, { pressureSize: false, sizeJitter: 0, angleJitter: 0, angleFollowsStroke: false });
            ctx.refreshOptions();
          },
        },
        body: (b) => {
          b.appendChild(checkbox('Pen pressure sets size', s.pressureSize, (v) => { s.pressureSize = v; changed(); }));
          b.appendChild(pct('Size jitter:', 0, 100, s.sizeJitter, (v) => { s.sizeJitter = v; }));
          b.appendChild(pct('Angle jitter:', 0, 100, s.angleJitter, (v) => { s.angleJitter = v; }));
          b.appendChild(checkbox('Angle follows the stroke', s.angleFollowsStroke, (v) => { s.angleFollowsStroke = v; changed(); }));
        },
      },
      {
        id: 'scatter',
        label: 'Scatter',
        toggle: {
          value: () => s.scatter > 0,
          set: (on) => {
            // Switching it on has to scatter something, or the switch would fall
            // straight back off: 1% is the least that reads as scattered.
            s.scatter = on ? Math.max(1, s.scatter) : 0;
            ctx.refreshOptions();
          },
        },
        body: (b) => {
          b.appendChild(pct('Scatter:', 0, 400, s.scatter, (v) => { s.scatter = v; }));
          b.appendChild(checkbox('Both axes', s.scatterBothAxes, (v) => { s.scatterBothAxes = v; changed(); }));
        },
      },
    ];

    // Photoshop's sections the app does not have, in Photoshop's order and
    // greyed: the panel reads as the brush settings it is aiming at, with the
    // gaps named rather than quietly missing.
    sections.push(
      {
        id: 'texture',
        label: 'Texture',
        missing: 'A brush here is one tip with one fade: there is no texture to stamp the tip through.',
      },
      {
        id: 'dual',
        label: 'Dual Brush',
        missing: 'One tip per brush: mixing a second tip into every dab is not in Lossy.',
      },
      {
        id: 'colour',
        label: 'Color Dynamics',
        missing: 'A stroke paints one colour. Foreground-to-background jitter and per-dab hue, saturation and brightness are not here yet.',
      },
      {
        id: 'transfer',
        label: 'Transfer',
        toggle: {
          value: () => s.pressureOpacity || s.pressureFlow,
          set: (on) => {
            // The brush's own opacity and flow are the bar's; what Transfer
            // holds is the pen's part in them.
            s.pressureOpacity = on;
            s.pressureFlow = on;
            ctx.refreshOptions();
          },
        },
        body: (b) => {
          b.appendChild(pct('Opacity:', 1, 100, s.opacity, (v) => { s.opacity = v; }));
          b.appendChild(pct('Flow:', 1, 100, s.flow, (v) => { s.flow = v; }));
          b.appendChild(checkbox('Pen pressure sets flow', s.pressureFlow, (v) => { s.pressureFlow = v; changed(); }));
          b.appendChild(checkbox('Pen pressure sets opacity', s.pressureOpacity, (v) => { s.pressureOpacity = v; changed(); }));
        },
      },
      {
        id: 'pose',
        label: 'Brush Pose',
        missing: 'Pressure is the only pen axis read: tilt, rotation and the stylus pose are not.',
      },
      {
        id: 'noise',
        label: 'Noise',
        missing: 'Dab edges are smooth: the grain Photoshop adds to a tip is not applied here.',
      },
      {
        id: 'wet',
        label: 'Wet Edges',
        toggle: { value: () => s.wetEdges, set: (on) => { s.wetEdges = on; ctx.refreshOptions(); } },
        body: (b) => {
          b.appendChild(hint('Lighter inside, darker at the rim, as a watercolour dries.'));
        },
      },
      {
        id: 'buildup',
        label: 'Build-up',
        toggle: { value: () => s.buildUp, set: (on) => { s.buildUp = on; ctx.refreshOptions(); } },
        body: (b) => {
          b.appendChild(range('Rate:', 4, 60, ' /s', s.buildUpRate, (n) => { s.buildUpRate = n; }));
          b.appendChild(hint('Airbrush: paint keeps arriving while the pointer rests.'));
        },
      },
      {
        id: 'smooth',
        label: 'Smoothing',
        toggle: {
          value: () => s.smoothing > 0,
          set: (on) => {
            s.smoothing = on ? (s.smoothing > 0 ? s.smoothing : 0.1) : 0;
            ctx.refreshOptions();
          },
        },
        body: (b) => {
          b.appendChild(pct('Smooth:', 0, 95, s.smoothing, (v) => { s.smoothing = v; }));
        },
      },
      {
        id: 'protect',
        label: 'Protect Texture',
        missing: "There to lock a texture's scale across presets, and there is no texture to lock.",
      },
    );

    if (this.erasing && !onMask) {
      sections.push({
        id: 'eraser',
        label: 'Eraser',
        body: (b) => {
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
        },
      });
    }

    // The list on the left, the tip's presets and the chosen section on the
    // right, and the stroke the brush would draw along the bottom.
    const chosen = sections.some((sec) => sec.id === this.section) ? this.section : sections[0]!.id;
    const list = el('div', 'bp-sections');
    for (const sec of sections) list.appendChild(this.sectionRow(sec, chosen, ctx));
    const right = el('div', 'bp-right');
    right.appendChild(presetGrid(this.presetCells(ctx, false)));
    const shown = sections.find((sec) => sec.id === chosen)!;
    if (shown.missing) {
      const note = hint(shown.missing);
      note.title = shown.missing;
      right.appendChild(note);
    } else {
      const body = el('div', 'bp-fields');
      shown.body?.(body);
      right.appendChild(body);
    }
    const cols = el('div', 'bp-cols');
    cols.append(list, right);
    host.appendChild(cols);
    host.appendChild(preview);
    host.appendChild(hint(onMask
      ? this.erasing
        ? 'Hides this layer where you paint. Switch to the brush to bring it back.'
        : 'Brings this layer back where you paint. Nothing here changes its pixels.'
      : '[ and ] resize the brush.'));
    drawPreview();
  }

  /** One row of the Brush panel's list: its switch, and the section's name. */
  private sectionRow(sec: PanelSection, chosen: string, ctx: ToolContext): HTMLElement {
    const row = el('div', 'bp-srow');
    row.dataset.section = sec.id;
    if (sec.id === chosen) row.classList.add('selected');
    if (sec.missing) {
      row.classList.add('off');
      row.title = sec.missing;
    }
    if (sec.toggle) {
      const box = el('input');
      box.type = 'checkbox';
      box.checked = sec.toggle.value();
      box.setAttribute('aria-label', `${sec.label} on`);
      box.addEventListener('click', (e) => {
        e.stopPropagation();
        sec.toggle!.set(box.checked);
      });
      row.appendChild(box);
    }
    row.appendChild(el('span', 'bp-sname', sec.label));
    if (sec.missing) row.appendChild(el('span', 'bsection-off', 'not here yet'));
    row.addEventListener('click', () => {
      this.section = sec.id;
      this.schedule(ctx, 'panel');
    });
    return row;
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
        const scroll = host.parentElement?.scrollTop ?? 0;
        host.textContent = '';
        this.buildOptions(host, ctx);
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
    // Before the selection is read: it is taken in this layer's own grid.
    let uncover: (() => void) | null = null;
    if (ctx.target === 'pixels' && this.kind !== 'eraser' && this.kind !== 'feather-eraser' && !layer.lockTransparency) uncover = ctx.store.coverForPainting(layer, ctx.target);
    // The selection, taken once: mask tiles on a layer no canvas can hold, one
    // layer-space canvas otherwise. Only the tile form can clip a native stroke.
    const clip = selectionClip(ctx.store, layer);
    this.nativeStroke = !!layer.surface && (layer.surface.width * layer.surface.height > 512 * 512 || layer.kind === 'paint' && ctx.store.doc.width * ctx.store.doc.height > 512 * 512) && (ctx.store.selection.empty || isLayerClip(clip)) && !layer.lockTransparency;
    if (!(this.nativeStroke ? ctx.target === 'mask' ? maskRef(layer) : rasterRef(layer) : ctx.store.surface(layer, ctx.target))) return;
    // History first, so it keeps the layer as it was, cropped, rather than
    // the full-size canvas the stroke needs.
    uncover?.();
    ctx.history.push();
    if (uncover) ctx.store.coverForPainting(layer, ctx.target);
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
    this.stroke = new BrushStroke(surface.width, surface.height, s, this.colorFor(ctx), start, this.nativeStroke, undefined, deferPreview, () => ctx.requestRender(true));
    if (this.inPaintMode() && paintMode.coloured && ctx.target !== 'mask') noteColour(ctx.brushSettings.color);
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
    ctx.store.emit(undefined, layer ? [layer.id] : undefined);
    // While the commit is landing the picture has not changed, and the settled
    // frame comes when it lands: another one now would draw the same thing.
    ctx.requestRender(this.settling !== null);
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
    this.stroke?.abandon();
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
    const useGpuStroke = flag('strokeShader') && !clip && live.target === 'pixels' && (live.mode === 'source-over' || live.mode === 'destination-out');
    if (useGpuStroke) {
      return {
        layerId: live.layerId,
        originX: stroke.originX, originY: stroke.originY,
        get buffer(): HTMLCanvasElement { return stroke.renderPreview(); },
        target: live.target,
        mode: live.mode,
        alpha: live.alpha,
        takeDirty: () => stroke.takeDirty(),
        version: () => stroke.revision,
        bounds: () => stroke.bounds,
        coverage: {
          token: stroke,
          width: stroke.width,
          height: stroke.height,
          colorWord: stroke.colorWord,
          readMask: (area: Rect) => stroke.maskOf(area),
        },
      };
    }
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
      version: () => stroke.revision,
      bounds: () => stroke.bounds,
    };
  }
}

const BRUSH_ICON =
  '<path d="M6 20c2.5 0 4-1.6 4-3.8 0-1.5-1-2.4-2.3-2.4C6.2 13.8 5 15 5 17c0 1.4-.6 2.3-2 3 .8.5 2 .6 3 0z"/><path d="M9.6 14.3 19 5"/>';
const ERASER_ICON = '<path d="M8.5 19H20"/><path d="m13 5 6 6-7.5 7.5H8L4.5 15z"/>';
const PIXEL_ICON = '<path d="M4 20v-4h4v-4h4V8h4V4h4v8h-4v4h-4v4z"/>';
const INK_ICON = '<path d="m12 3 4 8-4 9-4-9z"/><path d="M12 11v9"/><circle cx="12" cy="11" r="1"/>';
const FEATHER_ICON ='<path d="M20 4C11 4 6 9 5 19"/><path d="M20 4c0 7-5 11-12 11"/><path d="M9 11h6M7 15h4"/>';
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

export const inkPenTool = new PaintTool(
  'ink-pen', 'Ink Pen', INK_ICON,
  'A clean antialiased ink line, thinner where the pen presses lightly.',
  'b', 'ink', 'brush',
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
