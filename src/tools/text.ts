import type { StrokeSample } from '../core/brush';
import { newCanvas } from '../core/canvas';
import { getAvailableFonts, loadSystemFonts, systemFontsLoaded, systemFontsSupported } from '../core/fonts';
import { isLocked, isShown } from '../core/layerTree';
import {
  DEFAULT_TEXT,
  equalTextData,
  fontCssFamily,
  renderTextToCanvas,
  rerenderTextLayer,
  shapeInnerWidth,
  shapeLayoutMetrics,
  textLayerName,
  textLayerPad,
  textPadding,
} from '../core/text';
import { rasterRef } from '../core/tiles/layer';
import type { TiledSurface } from '../core/tiles/surface';
import type { Rect } from '../core/rect';
import { docToLayer, layerToDoc, placementOf } from '../core/transform';
import type { Layer, PointerMods, TextAlign, TextData } from '../core/types';
import { moveTool } from './move';
import { transformTool } from './transform';
import { button, colorField, el, hint, row, sign, slider } from '../ui/controls';
import type { SelectionGuide, Tool, ToolContext } from './types';
import { clipboardRuns, insertAtCaret, readEditor, runsToHtml } from './textRich';

const DRAG_THRESHOLD_PX = 6;
const EMPTY_PREVIEW = newCanvas(1, 1);

function maxBoxHeightFor(anchorY: number, pageHeight: number, pad: number, minLineH: number, scaleY = 1): number {
  if (anchorY >= pageHeight) return Infinity;
  const sy = Math.max(0.01, Math.abs(scaleY));
  return Math.max(minLineH, Math.floor((pageHeight - anchorY) / sy - pad));
}

interface InitialLayerSnapshot {
  surface?: TiledSurface;
  canvas: HTMLCanvasElement | null;
  x: number;
  y: number;
  text: TextData;
  name: string;
  frame?: Rect;
}

interface TextSession {
  ctx: ToolContext;
  layer: Layer | null;
  initialText: TextData | null;
  initialSnapshot: InitialLayerSnapshot | null;
  initialAnchor: { x: number; y: number } | null;
  draft: TextData;
  anchor: { x: number; y: number };
  rotation: number;
  scaleX: number;
  scaleY: number;
  overlay: HTMLElement;
  /** The contenteditable editor (formatted text): `.text-editor-input`. */
  textarea: HTMLElement;
  overflowMarker: HTMLElement;
  resizeHandle: HTMLElement | null;
  lastLiveKey: string;
  unsubGeometry: (() => void) | null;
  onOutsideDown: (ev: PointerEvent) => void;
}

class TextTool implements Tool {
  readonly id = 'text';
  readonly label = 'Text';
  readonly group = 'text';
  readonly shortcut = 't';
  readonly icon = '<path d="M4 4h16M12 4v17M8 21h8M4 4v4M20 4v4"/>';
  readonly hint = 'Click on canvas to type, or drag to create a wrapping text box. Click a box to select, drag to move, double-click (or F2/Enter) to edit, drag handles to transform freely.';

  private defaults: Omit<TextData, 'content' | 'boxWidth'> = {
    font: DEFAULT_TEXT.font,
    size: DEFAULT_TEXT.size,
    weight: DEFAULT_TEXT.weight,
    italic: DEFAULT_TEXT.italic,
    color: DEFAULT_TEXT.color,
    align: DEFAULT_TEXT.align,
    lineHeight: DEFAULT_TEXT.lineHeight,
    letterSpacing: DEFAULT_TEXT.letterSpacing,
  };

  private drag: { start: StrokeSample; current: StrokeSample; dragged: boolean } | null = null;
  private session: TextSession | null = null;
  /**
   * Set when a press outside the editor has just committed it. Consumed by
   * `App.dispatchTo` during the same event dispatch so clicking empty canvas
   * deselects or confirms without opening a second editor or painting a dab,
   * while clicking/dragging another box selects and moves it in one gesture.
   */
  private outsideCommitted = false;
  private outsideTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Called once when the open editor closes (committed or cancelled): a
   * double-click from another tool hands the pointer back to that tool then,
   * as draw.io returns to its pointer after a label.
   */
  afterSession: (() => void) | null = null;
  /** The text layer the last closed editor left (new or edited), or null when it made none. */
  lastCommitted: Layer | null = null;
  /** A press on a text box with this tool: it selects the box and a drag moves it (R-node's freeform items). */
  private moving = false;

  get editing(): boolean {
    return this.session !== null;
  }

  /** Consume and clear whether an outside press just committed the editor. */
  consumeOutsideCommit(): boolean {
    const v = this.outsideCommitted;
    this.outsideCommitted = false;
    if (this.outsideTimer !== null) {
      clearTimeout(this.outsideTimer);
      this.outsideTimer = null;
    }
    return v;
  }

  /** Current tool typography defaults (new text defaults to black `#000000`). */
  defaultStyle(_ctx?: ToolContext): Omit<TextData, 'content' | 'boxWidth'> {
    return { ...this.defaults };
  }

  private currentStyle(_ctx: ToolContext): TextData {
    if (this.session) return this.session.draft;
    return {
      ...this.defaults,
      content: '',
      boxWidth: null,
    };
  }

  private updateStyle(ctx: ToolContext, patch: Partial<TextData>, rebuildOptions = false): void {
    if (patch.font !== undefined) this.defaults.font = patch.font;
    if (patch.size !== undefined) this.defaults.size = patch.size;
    if (patch.weight !== undefined) this.defaults.weight = patch.weight;
    if (patch.italic !== undefined) this.defaults.italic = patch.italic;
    if (patch.align !== undefined) this.defaults.align = patch.align;
    if (patch.lineHeight !== undefined) this.defaults.lineHeight = patch.lineHeight;
    if (patch.letterSpacing !== undefined) this.defaults.letterSpacing = patch.letterSpacing;
    if (patch.color !== undefined) this.defaults.color = patch.color;

    if (this.session) {
      Object.assign(this.session.draft, patch);
      this.syncEditorLayout();
    }
    if (rebuildOptions) ctx.refreshOptions();
  }

  buildBar(host: HTMLElement, ctx: ToolContext): void {
    const cur = this.currentStyle(ctx);
    host.append(
      this.buildFontSelect(ctx, cur.font),
      this.buildSizeInput(ctx, cur.size),
      this.buildToggleChip('B', 'Bold', cur.weight === 'bold', (on) => this.updateStyle(ctx, { weight: on ? 'bold' : 'normal' }, true)),
      this.buildToggleChip('I', 'Italic', cur.italic, (on) => this.updateStyle(ctx, { italic: on }, true)),
      this.buildAlignGroup(ctx, cur.align),
      this.buildInlineColor(ctx, cur.color),
    );
    if (this.session) {
      const doneBtn = button('Done', () => this.commitPending(this.session?.ctx ?? ctx), 'chip accent', 'Commit text (Esc / Ctrl+Enter)');
      host.append(doneBtn);
    }
  }

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    const cur = this.currentStyle(ctx);
    const fontRow = el('div', 'field');
    fontRow.append(sign('Font'), this.buildFontSelect(ctx, cur.font));
    if (systemFontsSupported() && !systemFontsLoaded()) {
      const loadBtn = button('Load system fonts', () => {
        void loadSystemFonts().then(() => ctx.refreshOptions());
      }, 'chip', 'Read installed fonts from your computer');
      fontRow.appendChild(loadBtn);
    }

    const styleRow = row(
      this.buildToggleChip('Bold', 'Bold', cur.weight === 'bold', (on) => this.updateStyle(ctx, { weight: on ? 'bold' : 'normal' }, true)),
      this.buildToggleChip('Italic', 'Italic', cur.italic, (on) => this.updateStyle(ctx, { italic: on }, true)),
      this.buildAlignGroup(ctx, cur.align),
    );

    host.append(
      sign(this.label),
      fontRow,
      slider({
        label: 'Size', min: 6, max: 400, step: 1, value: cur.size, unit: ' px',
        onInput: (n) => this.updateStyle(ctx, { size: n }),
      }),
      styleRow,
      slider({
        label: 'Line height', min: 0.8, max: 3, step: 0.05, value: cur.lineHeight,
        onInput: (n) => this.updateStyle(ctx, { lineHeight: n }),
      }),
      slider({
        label: 'Letter spacing', min: -5, max: 40, step: 0.5, value: cur.letterSpacing, unit: ' px',
        onInput: (n) => this.updateStyle(ctx, { letterSpacing: n }),
      }),
      colorField('Colour', cur.color, (v) => this.updateStyle(ctx, { color: v })),
      hint(this.hint),
    );
    if (this.session) {
      host.append(row(
        button('Done', () => this.commitPending(this.session?.ctx ?? ctx), 'chip accent'),
        button('Cancel', () => this.cancelSession(), 'chip'),
      ));
    }
  }

  private buildFontSelect(ctx: ToolContext, activeFont: string): HTMLSelectElement {
    const select = el('select');
    select.setAttribute('aria-label', 'Font family');
    const fonts = [...getAvailableFonts()];
    if (activeFont && !fonts.includes(activeFont)) fonts.unshift(activeFont);
    for (const f of fonts) {
      const opt = el('option', undefined, f);
      opt.value = f;
      opt.selected = f === activeFont;
      select.appendChild(opt);
    }
    select.addEventListener('change', () => {
      this.updateStyle(ctx, { font: select.value });
      this.session?.textarea.focus();
    });
    return select;
  }

  private buildSizeInput(ctx: ToolContext, size: number): HTMLElement {
    const wrap = el('label', 'optbar-num');
    wrap.append(el('span', 'sign', 'Size'));
    const input = el('input');
    input.type = 'number';
    input.min = '6';
    input.max = '400';
    input.step = '1';
    input.value = String(Math.round(size));
    input.setAttribute('aria-label', 'Font size');
    input.style.width = '56px';
    input.addEventListener('input', () => {
      const n = input.valueAsNumber;
      if (Number.isFinite(n) && n >= 6 && n <= 400) this.updateStyle(ctx, { size: n });
    });
    wrap.append(input);
    return wrap;
  }

  private buildToggleChip(label: string, title: string, pressed: boolean, onToggle: (next: boolean) => void): HTMLButtonElement {
    const b = button(label, () => {
      const next = b.getAttribute('aria-pressed') !== 'true';
      onToggle(next);
      this.session?.textarea.focus();
    }, 'chip', title);
    b.setAttribute('aria-label', title);
    b.setAttribute('aria-pressed', String(pressed));
    return b;
  }

  private buildAlignGroup(ctx: ToolContext, current: TextAlign): HTMLElement {
    const seg = el('div', 'seg');
    for (const [value, label] of [['left', 'L'], ['center', 'C'], ['right', 'R']] as const) {
      const b = el('button', undefined, label);
      b.type = 'button';
      b.title = `Align ${value}`;
      b.setAttribute('aria-label', `Align ${value}`);
      b.setAttribute('aria-pressed', String(current === value));
      b.addEventListener('click', () => {
        this.updateStyle(ctx, { align: value }, true);
        this.session?.textarea.focus();
      });
      seg.appendChild(b);
    }
    return seg;
  }

  private buildInlineColor(ctx: ToolContext, value: string): HTMLInputElement {
    const input = el('input', 'colorpick');
    input.type = 'color';
    input.value = value;
    input.title = 'Text colour';
    input.setAttribute('aria-label', 'Text colour');
    input.style.width = '28px';
    input.addEventListener('input', () => {
      this.updateStyle(ctx, { color: input.value });
    });
    return input;
  }

  /** The context the selected box's frame is read from (the guide has none of its own). */
  private boxCtx: ToolContext | null = null;

  /** Whether the active layer is a text box shown with its frame (not while its editor is open). */
  private boxed(ctx: ToolContext | null): boolean {
    return !!ctx && !this.session && !!ctx.store.activeLayer()?.text;
  }

  onActivate(ctx: ToolContext): void {
    this.boxCtx = ctx;
    if (this.boxed(ctx)) transformTool.sync(ctx);
  }

  /** Called by the app when the store changes, so the frame follows the selection. */
  syncBox(ctx: ToolContext): void {
    this.boxCtx = ctx;
    if (this.boxed(ctx)) transformTool.sync(ctx);
  }

  guide(): SelectionGuide | null {
    const d = this.drag;
    // A selected text box shows its frame and handles, as a freeform node in
    // R-node: they resize (the text re-wraps), rotate and move it.
    if (!d?.dragged) return this.boxed(this.boxCtx) ? transformTool.guide() : null;
    const x = Math.min(d.start.x, d.current.x);
    const y = Math.min(d.start.y, d.current.y);
    const width = Math.max(1, Math.abs(d.current.x - d.start.x));
    const height = Math.max(1, Math.abs(d.current.y - d.start.y));
    return {
      shape: { kind: 'rect', x, y, width, height },
      preview: null,
    };
  }

  /** The layer the open editor is changing, or null (new text, or no editor). */
  get editingLayer(): Layer | null {
    return this.session?.layer ?? null;
  }

  /** The topmost editable text layer under a document point. */
  textLayerAt(p: StrokeSample, ctx: ToolContext): Layer | null {
    return this.hitTextLayer(p, ctx);
  }

  private textLayerCache: { layers: readonly Layer[]; revision: string; textLayers: Layer[] } | null = null;

  private hitTextLayer(p: StrokeSample, ctx: ToolContext): Layer | null {
    const doc = ctx.store.doc;
    const rev = ctx.store.revision();
    let list: Layer[];
    if (this.textLayerCache && this.textLayerCache.layers === doc.layers && this.textLayerCache.revision === rev) {
      list = this.textLayerCache.textLayers;
    } else {
      list = [];
      for (let i = doc.layers.length - 1; i >= 0; i--) {
        const l = doc.layers[i]!;
        if (l.text) list.push(l);
      }
      this.textLayerCache = { layers: doc.layers, revision: rev, textLayers: list };
    }
    for (let i = 0; i < list.length; i++) {
      const l = list[i]!;
      if (!isShown(doc, l) || isLocked(doc, l, 'pixels') || isLocked(doc, l, 'all')) continue;
      const local = docToLayer(placementOf(l), p.x, p.y);
      if (!local) continue;
      const w = rasterRef(l).width, h = rasterRef(l).height;
      if (local.x >= 0 && local.y >= 0 && local.x < w && local.y < h) return l;
    }
    return null;
  }

  cursor(p: StrokeSample, ctx: ToolContext): string | null {
    if (this.session) return null;
    if (this.boxed(ctx)) {
      transformTool.sync(ctx);
      const h = transformTool.hit(p, ctx);
      if (h !== null && h >= 0) return transformTool.cursorAt(p, ctx);
    }
    if (this.hitTextLayer(p, ctx)) return 'move';
    return 'text';
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    if (this.session) {
      this.commitPending(ctx);
      return;
    }
    this.boxCtx = ctx;
    // The selected box's handles (and the rotation knob) work with this tool
    // too: the press goes to the Move tool, which hands it to the frame.
    if (this.boxed(ctx)) {
      transformTool.sync(ctx);
      const handle = transformTool.hit(p, ctx);
      if (handle !== null && handle >= 0) {
        this.moving = true;
        moveTool.onPointerDown(p, ctx, { shift: false, alt: false, meta: false, ctrl: false, ...(mods ?? {}) });
        return;
      }
    }
    // R-node's freeform items, draw.io's text: a click on a text box selects
    // it and a drag moves it; a double-click inside it edits the text.
    const hit = this.hitTextLayer(p, ctx);
    if (hit) {
      ctx.store.select(hit.id);
      this.moving = true;
      moveTool.onPointerDown(p, ctx, { shift: false, alt: false, meta: false, ...(mods ?? {}), ctrl: true });
      return;
    }
    this.drag = { start: p, current: p, dragged: false };
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    if (this.moving) { moveTool.onPointerMove(p, ctx, mods); return; }
    if (!this.drag) return;
    this.drag.current = p;
    if (!this.drag.dragged && Math.hypot(p.x - this.drag.start.x, p.y - this.drag.start.y) * ctx.docScale() >= DRAG_THRESHOLD_PX) {
      this.drag.dragged = true;
    }
    if (this.drag.dragged) ctx.requestOverlay();
  }

  onPointerUp(p: StrokeSample, ctx: ToolContext): void {
    if (this.moving) { this.moving = false; moveTool.onPointerUp(p, ctx); this.syncBox(ctx); ctx.requestOverlay(); return; }
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    ctx.requestOverlay();
    if (d.dragged) {
      const anchor = { x: Math.round(Math.min(d.start.x, p.x)), y: Math.round(Math.min(d.start.y, p.y)) };
      const boxWidth = Math.max(40, Math.round(Math.abs(p.x - d.start.x)));
      this.startNewSession(anchor, boxWidth, ctx);
    } else {
      this.startNewSession({ x: Math.round(d.start.x), y: Math.round(d.start.y) }, null, ctx);
    }
  }

  onCancel(ctx: ToolContext): void {
    if (this.moving) {
      this.moving = false;
      moveTool.onCancel?.(ctx);
    }
    this.drag = null;
    if (this.session) this.commitPending(ctx);
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (this.session) {
      if (e.key === 'Escape') {
        this.commitPending(ctx);
        return true;
      }
      return false;
    }
    if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && ctx.store.layerTargets().length > 0) {
      ctx.store.deselectLayers();
      transformTool.sync(ctx);
      ctx.refreshOptions();
      ctx.requestOverlay();
      return true;
    }
    if (this.boxed(ctx) && !e.ctrlKey && !e.metaKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      return moveTool.onKey(e, ctx);
    }
    return false;
  }

  /** Open the on-canvas inline editor for an existing text layer. */
  editLayer(layer: Layer, ctx: ToolContext): void {
    if (!layer.text) return;
    if (this.session) this.commitPending(ctx);
    const t = { ...layer.text };
    this.defaults = {
      font: t.font,
      size: t.size,
      weight: t.weight,
      italic: t.italic,
      color: this.defaults.color,
      align: t.align,
      lineHeight: t.lineHeight,
      letterSpacing: t.letterSpacing,
    };
    ctx.store.select(layer.id);

    const pad = textLayerPad(t);
    const place = placementOf(layer);
    const anchor = layerToDoc(place, pad, pad);

    const initialSnapshot: InitialLayerSnapshot = {
      surface: layer.surface,
      canvas: layer.surface ? null : layer.canvas,
      x: layer.x,
      y: layer.y,
      text: {
        ...t,
        ...(t.runs ? { runs: t.runs.map((r) => ({ ...r })) } : {}),
        ...(t.shape ? { shape: { ...t.shape } } : {}),
      },
      name: layer.name,
      frame: layer.frame,
    };

    const previewCanvas = t.shape
      ? renderTextToCanvas({ ...t, content: '', runs: undefined }).canvas
      : EMPTY_PREVIEW;
    ctx.setPixelPreview?.({ layerId: layer.id, canvas: previewCanvas, replace: true });
    ctx.requestRender(true);

    this.openSession({
      ctx,
      layer,
      initialText: {
        ...t,
        ...(t.runs ? { runs: t.runs.map((r) => ({ ...r })) } : {}),
        ...(t.shape ? { shape: { ...t.shape } } : {}),
      },
      initialSnapshot,
      initialAnchor: { ...anchor },
      draft: t,
      anchor,
      rotation: place.rotation,
      scaleX: place.scaleX,
      scaleY: place.scaleY,
    });
  }

  /**
   * draw.io's double-click on an empty spot: a new text box whose first line
   * sits on the pointer, typed into at once.
   */
  startAt(p: { x: number; y: number }, ctx: ToolContext): void {
    if (this.session) this.commitPending(ctx);
    // R-node's freeform picker: the text's top-left corner is the point.
    this.startNewSession({ x: Math.round(p.x), y: Math.round(p.y) }, null, ctx);
  }

  private startNewSession(anchor: { x: number; y: number }, boxWidth: number | null, ctx: ToolContext): void {
    const draft: TextData = {
      ...this.defaults,
      content: '',
      boxWidth,
    };
    this.openSession({
      ctx,
      layer: null,
      initialText: null,
      initialSnapshot: null,
      initialAnchor: null,
      draft,
      anchor,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
    });
  }

  private openSession(opts: Omit<TextSession, 'overlay' | 'textarea' | 'overflowMarker' | 'resizeHandle' | 'lastLiveKey' | 'unsubGeometry' | 'onOutsideDown'>): void {
    const overlay = el('div', 'text-editor-overlay');
    if (opts.draft.boxWidth !== null) overlay.classList.add('boxed');
    // A formatted editor, not a textarea: a paste from Word or a web page shows
    // its bold, colours, sizes and bullets while editing, as in R-node.
    const textarea = el('div', 'text-editor-input');
    textarea.contentEditable = 'true';
    textarea.setAttribute('role', 'textbox');
    textarea.setAttribute('aria-multiline', 'true');
    textarea.setAttribute('aria-label', 'On-canvas text editor');
    textarea.spellcheck = true;
    textarea.innerHTML = runsToHtml(opts.draft.runs ?? [{ text: opts.draft.content }]);
    const overflowMarker = el('div', 'text-overflow-marker', '+');
    overflowMarker.title = 'Text reached the bottom of the page';
    overflowMarker.hidden = true;

    // The box is drawn as a selected freeform node (and as the transform
    // frame): a thin frame with square handles. Dragging the frame moves the
    // box; the corner and side squares set its width, and the text re-wraps
    // (the top stays put; a left handle keeps the right side where it is).
    const startMove = (ev: PointerEvent, grip: HTMLElement): void => {
      if (ev.button !== 0 || !this.session) return;
      ev.preventDefault();
      ev.stopPropagation();
      const from = { x: ev.clientX, y: ev.clientY, anchor: { ...this.session.anchor } };
      grip.setPointerCapture(ev.pointerId);
      const move = (e: PointerEvent): void => {
        const s = this.session;
        if (!s) return;
        const scale = Math.max(0.01, s.ctx.docScale());
        const nx = Math.round(from.anchor.x + (e.clientX - from.x) / scale);
        const ny = Math.round(from.anchor.y + (e.clientY - from.y) / scale);
        const dx = nx - s.anchor.x, dy = ny - s.anchor.y;
        if (dx === 0 && dy === 0) return;
        s.anchor = { x: nx, y: ny };
        if (s.layer) { s.layer.x += dx; s.layer.y += dy; }
        this.syncEditorLayout();
      };
      const end = (e: PointerEvent): void => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', end);
        grip.removeEventListener('pointercancel', end);
        if (grip.hasPointerCapture(e.pointerId)) grip.releasePointerCapture(e.pointerId);
        this.session?.textarea.focus();
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', end);
      grip.addEventListener('pointercancel', end);
    };
    const startResize = (ev: PointerEvent, grip: HTMLElement, side: 1 | -1): void => {
      if (ev.button !== 0 || !this.session) return;
      ev.preventDefault();
      ev.stopPropagation();
      const s0 = this.session;
      const from = { x: ev.clientX, y: ev.clientY, w: s0.draft.boxWidth ?? Math.max(40, Math.round(s0.textarea.offsetWidth)), anchor: { ...s0.anchor } };
      grip.setPointerCapture(ev.pointerId);
      const move = (e: PointerEvent): void => {
        const s = this.session;
        if (!s) return;
        const scale = Math.max(0.01, s.ctx.docScale());
        const cos = Math.cos(s.rotation), sin = Math.sin(s.rotation);
        const sx = Math.abs(s.scaleX) > 0.01 ? s.scaleX : 1;
        // The pointer's travel along the box's own x axis, in text pixels.
        const along = ((e.clientX - from.x) * cos + (e.clientY - from.y) * sin) / (scale * sx);
        const w = Math.max(40, Math.round(from.w + side * along));
        if (s.draft.shape) {
          s.draft.shape = { ...s.draft.shape, width: Math.max(48, w) };
          s.draft.boxWidth = shapeInnerWidth(s.draft.shape);
        } else {
          s.draft.boxWidth = w;
        }
        if (side < 0) {
          // The left side moves: the anchor follows it along the box's x axis.
          const shift = (from.w - w) * sx;
          s.anchor = { x: Math.round(from.anchor.x + shift * cos), y: Math.round(from.anchor.y + shift * sin) };
        }
        overlay.classList.add('boxed');
        this.syncEditorLayout();
        this.syncLiveLayerSize();
      };
      const end = (e: PointerEvent): void => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', end);
        grip.removeEventListener('pointercancel', end);
        if (grip.hasPointerCapture(e.pointerId)) grip.releasePointerCapture(e.pointerId);
        this.session?.textarea.focus();
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', end);
      grip.addEventListener('pointercancel', end);
    };
    const chrome: HTMLElement[] = [];
    for (const edge of ['t', 'r', 'b', 'l']) {
      const strip = el('div', `text-edge text-edge-${edge}`);
      strip.title = 'Drag to move the text box';
      strip.addEventListener('pointerdown', (ev) => startMove(ev, strip));
      chrome.push(strip);
    }
    const HANDLE_INDEX: Record<string, number> = { nw: 0, n: 1, ne: 2, e: 3, se: 4, s: 5, sw: 6, w: 7 };
    let resizeHandle: HTMLElement | null = null;
    for (const pos of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const) {
      const square = el('div', `text-handle text-handle-${pos}`);
      square.title = 'Drag to transform (Shift keeps proportions)';
      square.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0 || !this.session) return;
        const s0 = this.session;
        if (!s0.draft.content.trim() && !s0.draft.shape) {
          if (pos.includes('e') || pos.includes('w')) startResize(ev, square, pos.includes('e') ? 1 : -1);
          else { ev.preventDefault(); ev.stopPropagation(); }
          return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        const ctx = s0.ctx;
        const mods: PointerMods = { shift: ev.shiftKey, alt: ev.altKey, meta: ev.metaKey, ctrl: ev.ctrlKey };
        const p0 = ctx.screenToDocument?.(ev.clientX, ev.clientY);
        this.commitPending(ctx);
        const layer = this.lastCommitted;
        if (!layer || !ctx.store.doc.layers.includes(layer) || !p0) return;
        ctx.store.select(layer.id);
        transformTool.sync(ctx);
        transformTool.startHandleDrag({ x: p0.x, y: p0.y, pressure: 1 }, HANDLE_INDEX[pos]!, ctx, mods);
        const toSample = (e: PointerEvent): StrokeSample => {
          const pt = ctx.screenToDocument?.(e.clientX, e.clientY) ?? p0;
          return { x: pt.x, y: pt.y, pressure: 1 };
        };
        const toMods = (e: PointerEvent): PointerMods => ({ shift: e.shiftKey, alt: e.altKey, meta: e.metaKey, ctrl: e.ctrlKey });
        const onMove = (e: PointerEvent): void => {
          if (e.pointerId !== ev.pointerId) return;
          e.preventDefault();
          e.stopPropagation();
          transformTool.onPointerMove(toSample(e), ctx, toMods(e));
        };
        const onEnd = (e: PointerEvent): void => {
          if (e.pointerId !== ev.pointerId) return;
          window.removeEventListener('pointermove', onMove, true);
          window.removeEventListener('pointerup', onEnd, true);
          window.removeEventListener('pointercancel', onEnd, true);
          transformTool.onPointerUp(toSample(e), ctx);
          this.syncBox(ctx);
          ctx.requestOverlay();
          ctx.refreshOptions();
        };
        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', onEnd, true);
        window.addEventListener('pointercancel', onEnd, true);
      });
      if (pos === 'e') resizeHandle = square;
      chrome.push(square);
    }

    overlay.append(textarea, ...chrome, overflowMarker);

    const onOutsideDown = (ev: PointerEvent) => {
      if (!this.session) return;
      const target = ev.target;
      if (target instanceof Element && target.closest('.text-editor-overlay, .optionsbar, .optpop, .menu-pop, .menubar')) return;
      if (target instanceof Element && target.closest('.holder')) {
        this.outsideCommitted = true;
        if (this.outsideTimer !== null) clearTimeout(this.outsideTimer);
        this.outsideTimer = setTimeout(() => { this.outsideCommitted = false; this.outsideTimer = null; }, 0);
      }
      this.commitPending(this.session.ctx);
    };

    const session: TextSession = {
      ...opts,
      overlay,
      textarea,
      overflowMarker,
      resizeHandle,
      lastLiveKey: '',
      unsubGeometry: null,
      onOutsideDown,
    };
    this.session = session;

    const readBack = (): void => {
      if (!this.session) return;
      const { content, runs } = readEditor(textarea, this.session.draft);
      this.session.draft.content = content;
      if (runs) this.session.draft.runs = runs; else delete this.session.draft.runs;
      this.syncEditorLayout();
      this.syncLiveLayerSize();
    };
    textarea.addEventListener('input', readBack);
    // Pasted text keeps its formatting, by R-node's rules (Word, Docs, the web).
    textarea.addEventListener('paste', (e) => {
      e.stopPropagation();
      if (!this.session || !e.clipboardData) return;
      const runs = clipboardRuns(e.clipboardData);
      if (!runs.length) return;
      e.preventDefault();
      // Inserted by hand: execCommand('insertHTML') re-styled the spans
      // (pasted bold came out plain) and nested the paragraphs.
      insertAtCaret(textarea, runs);
      readBack();
      if (this.session && this.session.draft.boxWidth === null) {
        const sx = Math.max(0.1, Math.abs(this.session.scaleX));
        const maxAutoW = Math.max(240, Math.min(540, Math.round((this.session.ctx.store.doc.width - this.session.anchor.x - 32) / sx)));
        if (textarea.scrollWidth > maxAutoW) {
          this.session.draft.boxWidth = maxAutoW;
          overlay.classList.add('boxed');
          this.syncEditorLayout();
          this.syncLiveLayerSize();
        }
      }
    });
    textarea.addEventListener('keydown', (e) => {
      if (!this.session) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.commitPending(this.session.ctx);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        this.commitPending(this.session.ctx);
        return;
      }
      // Enter starts a new line (the editor's own behaviour); Ctrl+B/I/U
      // format the selection, as in every text editor.
      if ((e.ctrlKey || e.metaKey) && !e.altKey && ['b', 'i', 'u'].includes(e.key.toLowerCase())) {
        e.preventDefault();
        e.stopPropagation();
        document.execCommand(({ b: 'bold', i: 'italic', u: 'underline' } as Record<string, string>)[e.key.toLowerCase()]!);
        readBack();
        return;
      }
      // Everything else typed here is text, not an app shortcut.
      e.stopPropagation();
    });

    opts.ctx.mountCanvasOverlay?.(overlay);
    session.unsubGeometry = opts.ctx.onViewportGeometry?.(() => this.syncEditorLayout()) ?? null;
    document.addEventListener('pointerdown', onOutsideDown, true);
    this.syncEditorLayout();
    opts.ctx.refreshOptions();

    // Focus now, in the press's own task: deferred to a frame, the first keys
    // typed went to the app's shortcuts (Ctrl+A then Delete cleared the layer).
    // The viewport prevents the press's default, so nothing takes it back.
    const focus = (): void => {
      textarea.focus({ preventScroll: true });
      // Reopened text is selected whole, ready to replace; new text gets a caret.
      const range = document.createRange();
      range.selectNodeContents(textarea);
      if (!opts.layer) range.collapse(false);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    };
    focus();
    // The options bar is rebuilt above; if that stole the focus, take it back.
    requestAnimationFrame(() => {
      if (this.session === session && document.activeElement !== textarea) focus();
    });
  }

  private maxCanvasHeight(s: TextSession): number | undefined {
    const d = s.draft;
    const pad = textLayerPad(d);
    const availH = maxBoxHeightFor(s.anchor.y, s.ctx.store.doc.height, pad, Math.ceil(d.size * d.lineHeight), s.scaleY);
    return Number.isFinite(availH) ? availH + pad * 2 : undefined;
  }

  private syncEditorLayout(): void {
    const s = this.session;
    if (!s) return;
    const scale = s.ctx.docScale();
    const pos = s.ctx.documentToHolder?.(s.anchor.x, s.anchor.y) ?? { x: s.anchor.x * scale, y: s.anchor.y * scale };
    s.overlay.style.transform = `translate(${pos.x}px, ${pos.y}px) scale(${scale}) rotate(${s.rotation}rad) scale(${s.scaleX}, ${s.scaleY})`;
    // The frame and its squares keep their screen size at any zoom: the
    // overlay is scaled with the document, so they are scaled back.
    s.overlay.style.setProperty('--ix', String(1 / Math.max(0.001, Math.abs(scale * s.scaleX))));
    s.overlay.style.setProperty('--iy', String(1 / Math.max(0.001, Math.abs(scale * s.scaleY))));
    const d = s.draft;
    // The frame sits where the transform frame will once the text is
    // confirmed: around the layer's padding, not tight on the letters.
    s.overlay.style.setProperty('--tpad', `${textLayerPad(d)}px`);

    const ta = s.textarea;
    ta.style.fontFamily = fontCssFamily(d.font);
    ta.style.fontSize = `${d.size}px`;
    ta.style.fontWeight = d.weight;
    ta.style.fontStyle = d.italic ? 'italic' : 'normal';
    ta.style.color = d.color;
    ta.style.textAlign = d.align;
    ta.style.lineHeight = String(d.lineHeight);
    ta.style.letterSpacing = `${d.letterSpacing}px`;

    const minLineH = Math.ceil(d.size * d.lineHeight);
    if (d.shape) {
      const m = shapeLayoutMetrics(d.shape, 0);
      d.boxWidth = m.innerW;
      s.overlay.classList.add('shaped', 'boxed');
      s.overlay.style.width = `${m.outerW}px`;
      s.overlay.style.minHeight = `${Math.max(32, Math.round(d.shape.height))}px`;
      s.overlay.style.padding = `${m.padY}px ${m.padX}px`;
      ta.style.whiteSpace = 'pre-wrap';
      ta.style.width = `${m.innerW}px`;
      ta.style.minWidth = `${m.innerW}px`;
      ta.style.minHeight = `${minLineH}px`;
      ta.style.height = 'auto';
      ta.style.maxHeight = '';
      s.overlay.classList.remove('overflowing');
      s.overflowMarker.hidden = true;
      return;
    }

    s.overlay.classList.remove('shaped');
    s.overlay.style.width = '';
    s.overlay.style.minHeight = d.boxHeight != null ? `${Math.round(d.boxHeight)}px` : '';
    s.overlay.style.padding = '';
    s.overlay.style.display = d.boxHeight != null ? 'flex' : '';
    s.overlay.style.flexDirection = d.boxHeight != null ? 'column' : '';
    s.overlay.style.justifyContent = d.boxHeight != null ? 'center' : '';
    ta.style.whiteSpace = d.boxWidth !== null ? 'pre-wrap' : 'pre';

    // A box wraps at its width; point text grows with its longest line.
    ta.style.width = d.boxWidth !== null ? `${d.boxWidth}px` : 'max-content';
    ta.style.minWidth = `${Math.max(12, Math.min(40, Math.ceil(d.size)))}px`;
    ta.style.minHeight = `${minLineH}px`;
    ta.style.height = 'auto';

    const availH = maxBoxHeightFor(s.anchor.y, s.ctx.store.doc.height, textPadding(d.size), minLineH, s.scaleY);
    ta.style.maxHeight = Number.isFinite(availH) ? `${availH}px` : '';
    const overflowing = Number.isFinite(availH) && ta.scrollHeight > availH + 1;
    s.overlay.classList.toggle('overflowing', overflowing);
    s.overflowMarker.hidden = !overflowing;
  }

  private syncLiveLayerSize(): void {
    const s = this.session;
    if (!s || !s.layer || !s.ctx.store.doc.layers.includes(s.layer)) return;
    if (!s.draft.content.trim() && !s.draft.shape) return;
    const h = Math.round(s.textarea.scrollHeight);
    const key = `${h}:${s.draft.boxWidth ?? ''}:${s.draft.shape?.height ?? ''}`;
    if (key === s.lastLiveKey) return;
    s.lastLiveKey = key;
    if (s.draft.shape) {
      const m = shapeLayoutMetrics(s.draft.shape, h);
      const preview = renderTextToCanvas({
        ...s.draft,
        content: '',
        runs: undefined,
        shape: { ...s.draft.shape, height: m.outerH },
      });
      s.ctx.setPixelPreview?.({ layerId: s.layer.id, canvas: preview.canvas, replace: true });
      s.ctx.requestRender(true);
      return;
    }
    rerenderTextLayer(s.ctx.store, s.layer, { ...s.draft }, s.anchor, this.maxCanvasHeight(s));
  }

  private restoreInitialSnapshot(s: TextSession): void {
    const snap = s.initialSnapshot;
    const layer = s.layer;
    if (!snap || !layer) return;
    if (snap.surface) layer.surface = snap.surface;
    else if (snap.canvas) layer.canvas = snap.canvas;
    layer.x = snap.x;
    layer.y = snap.y;
    layer.text = snap.text;
    layer.name = snap.name;
    layer.frame = snap.frame;
  }

  private teardownSession(): { session: TextSession; after: (() => void) | null } | null {
    const s = this.session;
    if (!s) return null;
    this.session = null;
    s.unsubGeometry?.();
    document.removeEventListener('pointerdown', s.onOutsideDown, true);
    s.ctx.mountCanvasOverlay?.(null);
    s.ctx.setPixelPreview?.(null);
    const after = this.afterSession;
    this.afterSession = null;
    return { session: s, after };
  }

  private cancelSession(): void {
    const torn = this.teardownSession();
    if (!torn) return;
    const { session: s, after } = torn;
    this.restoreInitialSnapshot(s);
    const moved = Boolean(s.initialAnchor && (s.anchor.x !== s.initialAnchor.x || s.anchor.y !== s.initialAnchor.y));
    if (s.layer && (s.lastLiveKey !== '' || moved)) s.ctx.store.emit();
    s.ctx.requestRender(false);
    s.ctx.refreshOptions();
    after?.();
  }

  /** Commit the active inline edit session in one undo step. */
  commitPending(ctx?: ToolContext): void {
    const torn = this.teardownSession();
    if (!torn) return;
    const { session: s, after } = torn;
    this.lastCommitted = s.layer;
    const effectiveCtx = ctx ?? s.ctx;
    const content = s.draft.content;
    const maxH = this.maxCanvasHeight(s);

    if (!s.layer) {
      if (!content.trim()) {
        this.lastCommitted = null;
        effectiveCtx.requestRender(false);
        effectiveCtx.refreshOptions();
        after?.();
        return;
      }
      const next: TextData = { ...s.draft };
      const rendered = renderTextToCanvas(next, 1, null, 1, maxH);
      if (rendered.clipped) {
        effectiveCtx.status?.('The text layer was clipped to its limit (512 lines, 8 megapixels, 16384 px).');
      } else if (rendered.overflowed) {
        effectiveCtx.status?.('The text runs past the bottom of the page: the hidden lines are kept and show when the box is moved up or widened.');
      }
      effectiveCtx.history.push('Add Text');
      const layer = effectiveCtx.store.makeLayer(rendered.canvas, textLayerName(content), 'image');
      layer.text = next;
      layer.x = s.anchor.x - rendered.pad;
      layer.y = s.anchor.y - rendered.pad;
      effectiveCtx.store.placeNew(layer);
      effectiveCtx.store.doc.activeId = layer.id;
      this.lastCommitted = layer;
      effectiveCtx.store.emit();
      effectiveCtx.requestRender(false);
      effectiveCtx.refreshOptions();
      after?.();
      return;
    }

    const layer = s.layer;
    const moved = Boolean(s.initialAnchor && (s.anchor.x !== s.initialAnchor.x || s.anchor.y !== s.initialAnchor.y));
    const changed = moved || !s.initialText || !equalTextData(s.initialText, s.draft);
    // Restore original pre-edit layer pixels/metadata before pushing undo or cancelling.
    this.restoreInitialSnapshot(s);
    // Emptied text leaves nothing to show: the layer goes, as in Photoshop,
    // instead of staying behind as an invisible "Text" layer — UNLESS it is a
    // shape container, which keeps its visible shape even without text (R-node).
    if (!s.draft.shape && changed && !content.trim() && effectiveCtx.store.doc.layers.includes(layer)) {
      this.lastCommitted = null;
      effectiveCtx.history.push('Delete Text');
      effectiveCtx.store.select(layer.id);
      effectiveCtx.store.deleteSelected();
      effectiveCtx.store.emit();
      effectiveCtx.requestRender(false);
      effectiveCtx.refreshOptions();
      after?.();
      return;
    }
    if (changed && effectiveCtx.store.doc.layers.includes(layer)) {
      const next: TextData = { ...s.draft };
      effectiveCtx.history.push('Edit Text');
      const { clipped, overflowed } = rerenderTextLayer(effectiveCtx.store, layer, next, s.anchor, maxH);
      if (clipped) {
        effectiveCtx.status?.('The text layer was clipped to its limit (512 lines, 8 megapixels, 16384 px).');
      } else if (overflowed) {
        effectiveCtx.status?.('The text runs past the bottom of the page: the hidden lines are kept and show when the box is moved up or widened.');
      }
      effectiveCtx.store.emit();
    }
    effectiveCtx.requestRender(false);
    effectiveCtx.refreshOptions();
    after?.();
  }
}

export const textTool = new TextTool();
