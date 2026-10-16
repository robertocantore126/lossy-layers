import { rasterRef, maskRef } from '../core/tiles/layer';
import { drawDab, smoothToward, StrokeBuffer, type BrushSettings, type StrokeSample } from '../core/brush';
import { applyPreset, BRUSH_GROUPS, findPreset, presetsOf } from '../core/brush-presets';
import { ctx2d, newCanvas } from '../core/canvas';
import { clipped, selectionClip } from './clip';
import { toLayerSpace } from '../core/compositor';
import type { EditTarget, StrokeOverlay } from '../core/types';
import { checkbox, chipRow, colorField, el, hint, sign, slider } from '../ui/controls';
import type { Tool, ToolContext } from './types';

/**
 * What an eraser stroke does to the pixels under it.
 *
 * `subtract` is the everyday one: it takes alpha away and leaves a hole.
 * `matte` is the behaviour editors fall back to on a flattened background,
 * where there is no alpha to take and the eraser paints the page colour
 * instead. Here that is the document matte, which is exactly what a hole in
 * the bottom layer shows through to, so the two agree on screen and differ
 * only in what survives a flatten.
 */
type EraseMode = 'subtract' | 'matte';

/** The two tips worth a shortcut, as hardness values the slider can hold. */
const TIP_PRESETS = [
  { label: 'Soft', value: 0, title: 'A lit core with a long faint tail.' },
  { label: 'Hard', value: 1, title: 'A clean disc, antialiased at the rim only.' },
] as const;

/**
 * Brush and eraser are the same tool, differing only in how the finished
 * stroke merges and which controls the panel offers.
 *
 * On a mask the pair reads the way people expect without anyone having to
 * remember a colour convention: the brush reveals the layer, the eraser
 * hides it, and neither touches the layer's own pixels.
 */
class PaintTool implements Tool {
  private stroke: StrokeBuffer | null = null;
  private strokeLayerId = -1;
  private strokeTarget: EditTarget = 'pixels';
  /** Locked in at pointer-down so the live overlay matches what commits. */
  private strokeAlpha = 1;
  private strokeMode: GlobalCompositeOperation = 'source-over';
  private strokeSettings: BrushSettings | null = null;
  /** Whether the stroke's dabs are alpha-only. Locked with the rest. */
  private strokeAlphaOnly = false;
  /** The selection in layer space, when there is one: the stroke stays inside it. */
  private strokeClip: HTMLCanvasElement | null = null;
  private clipScratch = newCanvas(1, 1);
  private eraseMode: EraseMode = 'subtract';

  /** Airbrush emission, while the pointer is down and the brush builds up. */
  private idle: number | null = null;
  private lastEmit = 0;
  /**
   * The direction the pointer is moving in, in radians.
   *
   * A tip that lies along the stroke is turned by the segment it is drawn on,
   * which the brush works out for itself, but the airbrush's dabs while the
   * pointer rests are on no segment at all and take last direction instead.
   * Downwards until the stroke has moved, which is where photocraft starts one.
   */
  private strokeTravel = Math.PI / 2;
  /** The preset this brush was last taken from, for the panel to name. */
  private presetName = '';

  constructor(
    readonly id: string,
    readonly label: string,
    readonly icon: string,
    readonly hint: string,
    readonly shortcut: string,
    private readonly erasing: boolean,
  ) {
    // Brush and eraser are separate tools, so each is its own group in the strip.
    this.group = id;
  }

  readonly group: string;

  /**
   * A mask has no page colour to fall back to, so an eraser on one always
   * subtracts however the mode is set.
   */
  private paintingMatte(ctx: ToolContext): boolean {
    return this.erasing && this.eraseMode === 'matte' && ctx.target !== 'mask';
  }

  private modeFor(ctx: ToolContext): GlobalCompositeOperation {
    return this.erasing && !this.paintingMatte(ctx) ? 'destination-out' : 'source-over';
  }

  /**
   * A mask carries no colour, so painting one always lays down white; an
   * eraser in matte mode lays down the document's own background colour.
   */
  private settingsFor(ctx: ToolContext): BrushSettings {
    if (ctx.target === 'mask') return { ...ctx.brushSettings, color: '#ffffff' };
    if (this.paintingMatte(ctx)) return { ...ctx.brushSettings, color: ctx.store.doc.matte };
    return ctx.brushSettings;
  }

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    const s = ctx.brushSettings;
    const onMask = ctx.target === 'mask';
    host.appendChild(sign(onMask ? `${this.label} — on mask` : this.label));
    host.appendChild(this.presetField(ctx));
    // Dragging any slider means the brush is no longer the preset, and the
    // panel should stop saying it is. Caught on the way past rather than in
    // every handler: one listener, and rebuilding the panel per slider move is
    // exactly what the rest of this file avoids.
    host.addEventListener('input', () => {
      this.presetName = '';
    });

    const preview = el('canvas', 'brush-preview');
    preview.width = 186;
    preview.height = 54;
    host.appendChild(preview);
    const matteMode = this.paintingMatte(ctx);
    const drawPreview = (): void => {
      const c = ctx2d(preview);
      c.clearRect(0, 0, preview.width, preview.height);
      // A dark matte on a dark swatch would show nothing, so the matte
      // preview sits on grey instead.
      c.fillStyle = matteMode ? '#6b7280' : '#0c0e11';
      c.fillRect(0, 0, preview.width, preview.height);
      // Show the eraser's shape rather than the hole it would punch.
      const tint = onMask ? '#ffffff' : matteMode ? ctx.store.doc.matte : s.color;
      const stamp = ctx.brush.stamp({ ...s, color: tint }, false, s.size);
      const d = Math.min(preview.height - 8, s.size);
      c.globalAlpha = s.opacity;
      // Placed through the same call the stroke uses, so the flat tip in the
      // panel is the flat tip the pointer will leave behind. The stroke's own
      // direction is deliberately not used here: a preview has no direction.
      drawDab(c, stamp, preview.width / 2, preview.height / 2, d, (s.angle * Math.PI) / 180, s.roundness);
    };

    host.appendChild(
      slider({
        label: 'Size', min: 1, max: 400, value: s.size, unit: ' px',
        onInput: (n) => { s.size = n; drawPreview(); },
      }),
    );
    // The two ends of the hardness range, one click away. The slider still
    // owns the value, so a preset is only a place to jump to, and dragging
    // off one unlights it rather than leaving a chip claiming to be current.
    const tips = chipRow<number>(
      'Tip',
      TIP_PRESETS,
      (v) => s.hardness === v,
      (v) => {
        if (s.hardness === v) return;
        s.hardness = v;
        ctx.brush.invalidate();
        // Rebuild rather than sync, because the slider has to move too.
        ctx.refreshOptions();
      },
    );
    host.appendChild(tips);
    const syncTips = (): void => {
      const buttons = tips.querySelectorAll('button');
      TIP_PRESETS.forEach((p, i) => {
        buttons[i]?.setAttribute('aria-pressed', s.hardness === p.value ? 'true' : 'false');
      });
    };

    host.appendChild(
      slider({
        label: 'Hardness', min: 0, max: 100, value: Math.round(s.hardness * 100), unit: '%',
        onInput: (n) => { s.hardness = n / 100; ctx.brush.invalidate(); syncTips(); drawPreview(); },
      }),
    );
    host.appendChild(
      slider({
        label: 'Roundness', min: 5, max: 100, value: Math.round(s.roundness * 100), unit: '%',
        onInput: (n) => { s.roundness = n / 100; drawPreview(); },
      }),
    );
    // Either the stroke turns the tip or the slider does, never both, which is
    // how photocraft pairs a base angle with a Direction control. The slider
    // leaves the panel rather than sitting there dead, the same way the
    // airbrush's rate appears only with the airbrush.
    if (!s.angleFollowsStroke) {
      host.appendChild(
        slider({
          label: 'Angle', min: -180, max: 180, value: s.angle, unit: '°',
          onInput: (n) => { s.angle = n; drawPreview(); },
        }),
      );
    }
    host.appendChild(
      checkbox('Angle follows the stroke', s.angleFollowsStroke, (v) => {
        s.angleFollowsStroke = v;
        ctx.refreshOptions();
      }),
    );
    if (s.roundness >= 1) {
      host.appendChild(
        hint('A round tip looks the same from every direction, so Roundness below 100% is what gives Angle and a following stroke anything to turn.'),
      );
    }
    host.appendChild(
      checkbox('Wet edges — pool the paint at the rim', s.wetEdges, (v) => {
        s.wetEdges = v;
        ctx.brush.invalidate();
        drawPreview();
      }),
    );
    host.appendChild(
      checkbox('Aliased — pixel edges', s.aliased, (v) => {
        s.aliased = v;
        ctx.brush.invalidate();
        drawPreview();
      }),
    );
    host.appendChild(
      slider({
        label: 'Opacity', min: 2, max: 100, value: Math.round(s.opacity * 100), unit: '%',
        onInput: (n) => { s.opacity = n / 100; drawPreview(); },
      }),
    );
    host.appendChild(
      slider({
        label: 'Flow', min: 1, max: 100, value: Math.round(s.flow * 100), unit: '%',
        onInput: (n) => { s.flow = n / 100; },
      }),
    );
    host.appendChild(
      hint(
        s.flow < 1
          ? 'Flow below 100% builds up as the stroke crosses itself, stopping at Opacity.'
          : 'Drop Flow to build a blend up gradually instead of laying it down at once.',
      ),
    );
    host.appendChild(
      checkbox('Airbrush — keep spraying while held', s.buildUp, (v) => {
        s.buildUp = v;
        // The panel gains or loses the rate slider with it.
        ctx.refreshOptions();
      }),
    );
    if (s.buildUp) {
      host.appendChild(
        slider({
          label: 'Spray rate', min: 4, max: 60, value: s.buildUpRate, unit: ' /s',
          onInput: (n) => { s.buildUpRate = n; },
        }),
      );
      host.appendChild(
        hint('Paint keeps arriving while the pointer rests, off the stroke clock rather than the paint \u0022frame\u0022 \u2014 holding still deepens the colour exactly as if you kept passing over it.'),
      );
    }
    host.appendChild(
      slider({
        label: 'Spacing', min: 2, max: 60, value: Math.round(s.spacing * 100), unit: '%',
        onInput: (n) => { s.spacing = n / 100; },
      }),
    );
    host.appendChild(
      checkbox('Spacing does not change build-up', s.evenBuildup, (v) => { s.evenBuildup = v; }),
    );
    host.appendChild(
      slider({
        label: 'Scatter', min: 0, max: 100, value: Math.round(s.scatter * 100), unit: '%',
        onInput: (n) => { s.scatter = n / 100; },
      }),
    );
    host.appendChild(
      slider({
        label: 'Angle jitter', min: 0, max: 100, value: Math.round(s.angleJitter * 100), unit: '%',
        onInput: (n) => { s.angleJitter = n / 100; },
      }),
    );
    host.appendChild(
      slider({
        label: 'Size jitter', min: 0, max: 100, value: Math.round(s.sizeJitter * 100), unit: '%',
        onInput: (n) => { s.sizeJitter = n / 100; },
      }),
    );
    host.appendChild(
      hint('Jitter is per dab, off the stroke rather than off the pointer: a scattered brush holds the same diameter along a pass, a jittered one does not.'),
    );
    host.appendChild(
      slider({
        label: 'Smoothing', min: 0, max: 90, value: Math.round(s.smoothing * 100), unit: '%',
        onInput: (n) => { s.smoothing = n / 100; },
      }),
    );

    host.appendChild(checkbox('Pen pressure sets size', s.pressureSize, (v) => { s.pressureSize = v; }));
    host.appendChild(checkbox('Pen pressure sets flow', s.pressureFlow, (v) => { s.pressureFlow = v; }));
    host.appendChild(
      checkbox('Pen pressure sets opacity', s.pressureOpacity, (v) => { s.pressureOpacity = v; }),
    );

    if (!this.erasing && !onMask) {
      host.appendChild(
        colorField('Colour', s.color, (v) => { s.color = v; drawPreview(); }),
      );
    }

    if (this.erasing && !onMask) {
      host.appendChild(
        chipRow<EraseMode>(
          'Erases by',
          [
            { label: 'Cutting out', value: 'subtract', title: 'Takes alpha away and leaves a hole.' },
            { label: 'Matte colour', value: 'matte', title: 'Paints the document matte over the pixels instead.' },
          ],
          (v) => this.eraseMode === v,
          (v) => {
            if (this.eraseMode === v) return;
            this.eraseMode = v;
            ctx.refreshOptions();
          },
        ),
      );
      host.appendChild(
        hint(
          matteMode
            ? `Paints ${ctx.store.doc.matte} over the layer rather than punching through it. Layers below stay hidden, and the result survives a flatten to JPEG unchanged.`
            : 'Takes alpha away, so whatever sits below shows through the hole.',
        ),
      );
    }

    host.appendChild(
      hint(
        onMask
          ? this.erasing
            ? 'Hides this layer where you paint, revealing what sits underneath. Switch to the brush to bring it back.'
            : 'Brings this layer back where you paint. Nothing here changes its pixels.'
          : '[ and ] resize the brush.',
      ),
    );
    drawPreview();
  }

  private nativeStroke = false;
  onPointerDown(p: StrokeSample, ctx: ToolContext): void {
    const layer = ctx.store.activeLayer();
    if (!layer) return;
    this.nativeStroke = !!layer.surface && (layer.surface.width * layer.surface.height > 512 * 512 || layer.kind === 'paint' && ctx.store.doc.width * ctx.store.doc.height > 512 * 512) && !ctx.store.selection.mask && !layer.lockTransparency;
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
    this.stroke = new StrokeBuffer(surface.width, surface.height, start, this.nativeStroke);
    this.strokeLayerId = layer.id;
    this.strokeTarget = ctx.target;
    this.strokeAlpha = ctx.brushSettings.opacity;
    this.strokeMode = this.modeFor(ctx);
    // A copy: dragging a slider mid-stroke must not change the stroke under way.
    this.strokeSettings = { ...this.settingsFor(ctx) };
    this.strokeClip = selectionClip(ctx.store, layer);
    this.strokeAlphaOnly = this.erasing && !this.paintingMatte(ctx);
    // Nothing has moved yet, so the tip starts where photocraft's does.
    this.strokeTravel = Math.PI / 2;
    this.stroke.touch(start, start, this.strokeSettings);
    ctx.brush.dab(this.stroke.ctx, this.strokeSettings, this.strokeAlphaOnly, start, this.strokeTravel);
    if (ctx.brushSettings.buildUp) this.startBuildUp(ctx);
    ctx.liftLayers?.([layer]);
    ctx.requestRender(true);
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    if (!this.stroke) return;
    const layer = ctx.store.layerById(this.strokeLayerId);
    if (!layer) return;
    const local = toLayerSpace(p, layer);
    const raw: StrokeSample = { x: local.x, y: local.y, pressure: p.pressure };
    // Smoothing lags the pen behind the pointer, which is what irons out shake.
    const next = smoothToward(this.stroke.last, raw, ctx.brushSettings.smoothing);
    const s = this.strokeSettings ?? this.settingsFor(ctx);
    // Read before `last` moves on: this is the direction the segment about to
    // be drawn is going in, smoothed with the pen rather than taken raw.
    this.strokeTravel = Math.atan2(next.y - this.stroke.last.y, next.x - this.stroke.last.x);
    this.stroke.touch(this.stroke.last, next, s);
    ctx.brush.segment(this.stroke.ctx, s, this.strokeAlphaOnly, this.stroke.last, next);
    this.stroke.last = next;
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
      const end: StrokeSample = { x: local.x, y: local.y, pressure: p.pressure };
      this.strokeTravel = Math.atan2(end.y - stroke.last.y, end.x - stroke.last.x);
      stroke.touch(stroke.last, end, this.strokeSettings ?? this.settingsFor(ctx));
      ctx.brush.segment(
        stroke.ctx,
        this.strokeSettings ?? this.settingsFor(ctx),
        this.strokeAlphaOnly,
        stroke.last,
        end,
      );

      const tiled = this.nativeStroke ? this.strokeTarget === 'mask' ? layer.maskSurface : layer.surface : undefined;
      if (tiled && stroke.bounds) {
        void tiled.commit(stroke.canvas, { x: stroke.originX, y: stroke.originY }, stroke.bounds, this.strokeMode, this.strokeAlpha).catch(console.error);
        ctx.store.touchSurface(layer);
      } else {
        // PERF-TODO: tile-native selection/alpha-lock stroke; compatibility materialization.
      const surface = ctx.store.surface(layer, this.strokeTarget);
      if (surface) {
        const c = ctx2d(surface);
        c.save();
        c.globalAlpha = this.strokeAlpha;
        c.globalCompositeOperation = this.strokeMode;
        c.drawImage(this.strokeClip ? clipped(stroke.canvas, this.strokeClip, this.clipScratch, stroke.originX, stroke.originY) : stroke.canvas, stroke.originX, stroke.originY);
        c.restore();
      }
      // The stroke lands in the surface detached at pointer-down, so the canvas
      // is one the layer's identity already accounts for. The write is what has
      // to be declared, or anything holding a picture of the document keeps the
      // pre-stroke one. Where it landed lets the compositor redraw only that.
      ctx.store.touchPixels(surface, stroke.bounds);
      // Back down to what is painted, now the stroke is in.
      }
      ctx.store.settle(layer);
    }
    this.strokeSettings = null;
    this.strokeClip = null;
    ctx.liftLayers?.(null);
    ctx.store.emit();
    ctx.requestRender(false);
  }

  /**
   * Keep dabbing while the pointer rests.
   *
   * Every other brush only dabs when the pointer moves, so a held pointer does
   * nothing at all. An airbrush is the brush whose paint keeps arriving, and
   * the rate is in dabs per second off the stroke clock rather than per frame:
   * how dark a spot gets is then a function of how long the brush was held, not
   * of how fast the machine happens to be. Whole dabs only, with the leftover
   * fraction carried into the next frame, so a rate the frame rate cannot divide
   * still averages out instead of being rounded away.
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
      const rate = Math.max(1, ctx.brushSettings.buildUpRate);
      const now = performance.now();
      const due = ((now - this.lastEmit) / 1000) * rate;
      if (due >= 1) {
        const n = Math.floor(due);
        this.lastEmit += (n / rate) * 1000;
        const settings = this.strokeSettings ?? this.settingsFor(ctx);
        stroke.touch(stroke.last, stroke.last, settings);
        for (let i = 0; i < n; i++) {
          ctx.brush.dab(stroke.ctx, settings, this.strokeAlphaOnly, stroke.last, this.strokeTravel);
        }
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
    this.strokeSettings = null;
    if (active) { ctx.liftLayers?.(null); ctx.requestRender(false); }
  }

  overlay(): StrokeOverlay | null {
    if (!this.stroke) return null;
    return {
      layerId: this.strokeLayerId,
      originX: this.stroke.originX, originY: this.stroke.originY,
      buffer: this.strokeClip ? clipped(this.stroke.canvas, this.strokeClip, this.clipScratch, this.stroke.originX, this.stroke.originY) : this.stroke.canvas,
      target: this.strokeTarget,
      mode: this.strokeMode,
      alpha: this.strokeAlpha,
      takeDirty: () => this.stroke?.takeDirty() ?? null,
      bounds: () => this.stroke?.bounds ?? null,
    };
  }

  /**
   * The brushes that ship, in folders.
   *
   * A select rather than a wall of chips: twelve brushes shown as buttons would
   * push the controls that matter off the bottom of a panel this narrow, and a
   * folder is exactly what `optgroup` draws.
   */
  private presetField(ctx: ToolContext): HTMLElement {
    const field = el('div', 'field');
    field.appendChild(el('span', 'sign', 'Brush'));

    const sel = el('select');
    sel.setAttribute('aria-label', 'Brush preset');
    const placeholder = el('option');
    placeholder.value = '';
    placeholder.textContent = this.presetName || 'Custom';
    sel.appendChild(placeholder);

    for (const group of BRUSH_GROUPS) {
      const og = el('optgroup');
      og.label = group;
      for (const p of presetsOf(group)) {
        const opt = el('option');
        opt.value = p.name;
        opt.textContent = p.name;
        og.appendChild(opt);
      }
      sel.appendChild(og);
    }
    sel.value = findPreset(this.presetName) ? this.presetName : '';

    sel.addEventListener('change', () => {
      const preset = findPreset(sel.value);
      if (!preset) return;
      // Applied onto the shared settings object, which is the one every tool
      // reads: the brush that changes here is the one the toolbar already has.
      Object.assign(ctx.brushSettings, applyPreset(ctx.brushSettings, preset));
      this.presetName = preset.name;
      ctx.brush.invalidate();
      ctx.refreshOptions();
    });

    field.appendChild(sel);
    return field;
  }
}

const BRUSH_ICON =
  '<path d="M6 20c2.5 0 4-1.6 4-3.8 0-1.5-1-2.4-2.3-2.4C6.2 13.8 5 15 5 17c0 1.4-.6 2.3-2 3 .8.5 2 .6 3 0z"/><path d="M9.6 14.3 19 5"/>';
const ERASER_ICON = '<path d="M8.5 19H20"/><path d="m13 5 6 6-7.5 7.5H8L4.5 15z"/>';

export const brushTool = new PaintTool(
  'brush', 'Brush', BRUSH_ICON,
  'Paints on the selected layer, or reveals it when a mask is selected.',
  'b', false,
);

export const eraserTool = new PaintTool(
  'eraser', 'Eraser', ERASER_ICON,
  'Rubs through the selected layer. With a mask selected it hides instead of deleting, so you can paint it back.',
  'e', true,
);
