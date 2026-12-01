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
  textLayerName,
  textPadding,
} from '../core/text';
import { rasterRef } from '../core/tiles/layer';
import { docToLayer, layerToDoc, placementOf } from '../core/transform';
import type { Layer, TextAlign, TextData } from '../core/types';
import { button, colorField, el, hint, row, sign, slider } from '../ui/controls';
import type { SelectionGuide, Tool, ToolContext } from './types';
import { clipboardRuns, insertAtCaret, readEditor, runsToHtml } from './textRich';

const DRAG_THRESHOLD_PX = 6;
const EMPTY_PREVIEW = newCanvas(1, 1);

interface TextSession {
  ctx: ToolContext;
  layer: Layer | null;
  initialText: TextData | null;
  draft: TextData;
  anchor: { x: number; y: number };
  rotation: number;
  scaleX: number;
  overlay: HTMLElement;
  /** The contenteditable editor (formatted text): `.text-editor-input`. */
  textarea: HTMLElement;
  resizeHandle: HTMLElement | null;
  unsubGeometry: (() => void) | null;
  onOutsideDown: (ev: PointerEvent) => void;
}

class TextTool implements Tool {
  readonly id = 'text';
  readonly label = 'Text';
  readonly group = 'text';
  readonly shortcut = 't';
  readonly icon = '<path d="M4 4h16M12 4v17M8 21h8M4 4v4M20 4v4"/>';
  readonly hint = 'Click on canvas to type a line, or drag to create a wrapping text box. Click existing text to edit. Enter/Esc or click outside confirms.';

  private defaults: Omit<TextData, 'content' | 'color' | 'boxWidth'> = {
    font: DEFAULT_TEXT.font,
    size: DEFAULT_TEXT.size,
    weight: DEFAULT_TEXT.weight,
    italic: DEFAULT_TEXT.italic,
    align: DEFAULT_TEXT.align,
    lineHeight: DEFAULT_TEXT.lineHeight,
    letterSpacing: DEFAULT_TEXT.letterSpacing,
  };

  private drag: { start: StrokeSample; current: StrokeSample; dragged: boolean } | null = null;
  private session: TextSession | null = null;
  /**
   * Set when a press outside the editor has just committed it. The same press
   * then reaches onPointerDown, which must not open a second, empty editor
   * where the user clicked only to finish typing. Cleared after that event.
   */
  private committedByPress = false;

  get editing(): boolean {
    return this.session !== null;
  }

  private currentStyle(ctx: ToolContext): TextData {
    if (this.session) return this.session.draft;
    return {
      ...this.defaults,
      content: '',
      color: ctx.brushSettings.color,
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
    if (patch.color !== undefined) ctx.brushSettings.color = patch.color;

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

  guide(): SelectionGuide | null {
    const d = this.drag;
    if (!d?.dragged) return null;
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

  private hitTextLayer(p: StrokeSample, ctx: ToolContext): Layer | null {
    const doc = ctx.store.doc;
    for (let i = doc.layers.length - 1; i >= 0; i--) {
      const l = doc.layers[i]!;
      if (!l.text || !isShown(doc, l) || isLocked(doc, l, 'pixels') || isLocked(doc, l, 'all')) continue;
      const local = docToLayer(placementOf(l), p.x, p.y);
      if (!local) continue;
      const w = rasterRef(l).width, h = rasterRef(l).height;
      if (local.x >= 0 && local.y >= 0 && local.x < w && local.y < h) return l;
    }
    return null;
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext): void {
    if (this.committedByPress) {
      this.committedByPress = false;
      return;
    }
    if (this.session) {
      this.commitPending(ctx);
      return;
    }
    const hit = this.hitTextLayer(p, ctx);
    if (hit) {
      this.editLayer(hit, ctx);
      return;
    }
    this.drag = { start: p, current: p, dragged: false };
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    if (!this.drag) return;
    this.drag.current = p;
    if (!this.drag.dragged && Math.hypot(p.x - this.drag.start.x, p.y - this.drag.start.y) * ctx.docScale() >= DRAG_THRESHOLD_PX) {
      this.drag.dragged = true;
    }
    if (this.drag.dragged) ctx.requestOverlay();
  }

  onPointerUp(p: StrokeSample, ctx: ToolContext): void {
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
    this.drag = null;
    if (this.session) this.commitPending(ctx);
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (!this.session) return false;
    if (e.key === 'Escape') {
      this.commitPending(ctx);
      return true;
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
      align: t.align,
      lineHeight: t.lineHeight,
      letterSpacing: t.letterSpacing,
    };
    ctx.brushSettings.color = t.color;
    ctx.store.select(layer.id);

    const pad = textPadding(t.size);
    const place = placementOf(layer);
    const anchor = layerToDoc(place, pad, pad);
    const scaleX = place.scaleY !== 0 ? place.scaleX / place.scaleY : 1;

    ctx.setPixelPreview?.({ layerId: layer.id, canvas: EMPTY_PREVIEW, replace: true });
    ctx.requestRender(true);

    this.openSession({
      ctx,
      layer,
      initialText: { ...t },
      draft: t,
      anchor,
      rotation: place.rotation,
      scaleX,
    });
  }

  private startNewSession(anchor: { x: number; y: number }, boxWidth: number | null, ctx: ToolContext): void {
    const draft: TextData = {
      ...this.defaults,
      content: '',
      color: ctx.brushSettings.color,
      boxWidth,
    };
    this.openSession({
      ctx,
      layer: null,
      initialText: null,
      draft,
      anchor,
      rotation: 0,
      scaleX: 1,
    });
  }

  private openSession(opts: Omit<TextSession, 'overlay' | 'textarea' | 'resizeHandle' | 'unsubGeometry' | 'onOutsideDown'>): void {
    const overlay = el('div', 'text-editor-overlay');
    // A formatted editor, not a textarea: a paste from Word or a web page shows
    // its bold, colours, sizes and bullets while editing, as in R-node.
    const textarea = el('div', 'text-editor-input');
    textarea.contentEditable = 'true';
    textarea.setAttribute('role', 'textbox');
    textarea.setAttribute('aria-multiline', 'true');
    textarea.setAttribute('aria-label', 'On-canvas text editor');
    textarea.spellcheck = false;
    textarea.innerHTML = runsToHtml(opts.draft.runs ?? [{ text: opts.draft.content }]);

    let resizeHandle: HTMLElement | null = null;
    if (opts.draft.boxWidth !== null) {
      overlay.classList.add('boxed');
      resizeHandle = el('div', 'text-editor-resize');
      resizeHandle.title = 'Drag to resize wrapping width';
      let resizing: { startX: number; startW: number } | null = null;
      resizeHandle.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0 || !this.session) return;
        ev.preventDefault();
        ev.stopPropagation();
        resizing = { startX: ev.clientX, startW: this.session.draft.boxWidth ?? 120 };
        resizeHandle!.setPointerCapture(ev.pointerId);
      });
      resizeHandle.addEventListener('pointermove', (ev) => {
        if (!resizing || !this.session) return;
        const dx = (ev.clientX - resizing.startX) / Math.max(0.01, this.session.ctx.docScale());
        this.session.draft.boxWidth = Math.max(40, Math.round(resizing.startW + dx));
        this.syncEditorLayout();
      });
      const endResize = (ev: PointerEvent) => {
        if (!resizing) return;
        resizing = null;
        if (resizeHandle!.hasPointerCapture(ev.pointerId)) resizeHandle!.releasePointerCapture(ev.pointerId);
        this.session?.textarea.focus();
      };
      resizeHandle.addEventListener('pointerup', endResize);
      resizeHandle.addEventListener('pointercancel', endResize);
      overlay.append(textarea, resizeHandle);
    } else {
      overlay.append(textarea);
    }

    const onOutsideDown = (ev: PointerEvent) => {
      if (!this.session) return;
      const target = ev.target;
      if (target instanceof Element && target.closest('.text-editor-overlay, .optionsbar, .optpop, .menu-pop, .menubar')) return;
      // A press on the canvas confirms only; it does not also start new text.
      // The flag lives for this event alone: the viewport's own handler runs
      // in the same dispatch, the timeout after it.
      if (target instanceof Element && target.closest('.holder')) {
        this.committedByPress = true;
        setTimeout(() => { this.committedByPress = false; }, 0);
      }
      this.commitPending(this.session.ctx);
    };

    const session: TextSession = {
      ...opts,
      overlay,
      textarea,
      resizeHandle,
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
    };
    textarea.addEventListener('input', readBack);
    // Pasted text keeps its formatting, by R-node's rules (Word, Docs, the web).
    textarea.addEventListener('paste', (e) => {
      if (!this.session || !e.clipboardData) return;
      const runs = clipboardRuns(e.clipboardData);
      if (!runs.length) return;
      e.preventDefault();
      // Inserted by hand: execCommand('insertHTML') re-styled the spans
      // (pasted bold came out plain) and nested the paragraphs.
      insertAtCaret(textarea, runs);
      readBack();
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

  private syncEditorLayout(): void {
    const s = this.session;
    if (!s) return;
    const scale = s.ctx.docScale();
    const pos = s.ctx.documentToHolder?.(s.anchor.x, s.anchor.y) ?? { x: s.anchor.x * scale, y: s.anchor.y * scale };
    s.overlay.style.transform = `translate(${pos.x}px, ${pos.y}px) scale(${scale}) rotate(${s.rotation}rad) scaleX(${s.scaleX})`;

    const d = s.draft;
    const ta = s.textarea;
    ta.style.fontFamily = fontCssFamily(d.font);
    ta.style.fontSize = `${d.size}px`;
    ta.style.fontWeight = d.weight;
    ta.style.fontStyle = d.italic ? 'italic' : 'normal';
    ta.style.color = d.color;
    ta.style.textAlign = d.align;
    ta.style.lineHeight = String(d.lineHeight);
    ta.style.letterSpacing = `${d.letterSpacing}px`;
    ta.style.whiteSpace = d.boxWidth !== null ? 'pre-wrap' : 'pre';

    // A box wraps at its width; point text grows with its longest line.
    ta.style.width = d.boxWidth !== null ? `${d.boxWidth}px` : 'max-content';
    ta.style.minWidth = `${Math.max(40, d.size)}px`;
    ta.style.minHeight = `${Math.ceil(d.size * d.lineHeight)}px`;
    ta.style.height = 'auto';
  }

  private teardownSession(): TextSession | null {
    const s = this.session;
    if (!s) return null;
    this.session = null;
    s.unsubGeometry?.();
    document.removeEventListener('pointerdown', s.onOutsideDown, true);
    s.ctx.mountCanvasOverlay?.(null);
    s.ctx.setPixelPreview?.(null);
    return s;
  }

  private cancelSession(): void {
    const s = this.teardownSession();
    if (!s) return;
    s.ctx.requestRender(false);
    s.ctx.refreshOptions();
  }

  /** Commit the active inline edit session in one undo step. */
  commitPending(ctx?: ToolContext): void {
    const s = this.teardownSession();
    if (!s) return;
    const effectiveCtx = ctx ?? s.ctx;
    const content = s.draft.content;

    if (!s.layer) {
      if (!content.trim()) {
        effectiveCtx.requestRender(false);
        effectiveCtx.refreshOptions();
        return;
      }
      const next: TextData = { ...s.draft };
      const rendered = renderTextToCanvas(next);
      if (rendered.clipped) {
        effectiveCtx.status?.('The text layer was clipped to its limit (512 lines, 8 megapixels, 16384 px).');
      }
      effectiveCtx.history.push('Add Text');
      const layer = effectiveCtx.store.makeLayer(rendered.canvas, textLayerName(content), 'image');
      layer.text = next;
      layer.x = s.anchor.x - rendered.pad;
      layer.y = s.anchor.y - rendered.pad;
      effectiveCtx.store.placeNew(layer);
      effectiveCtx.store.doc.activeId = layer.id;
      effectiveCtx.store.emit();
      effectiveCtx.requestRender(false);
      effectiveCtx.refreshOptions();
      return;
    }

    const layer = s.layer;
    const changed = !s.initialText || !equalTextData(s.initialText, s.draft);
    // Emptied text leaves nothing to show: the layer goes, as in Photoshop,
    // instead of staying behind as an invisible "Text" layer.
    if (changed && !content.trim() && effectiveCtx.store.doc.layers.includes(layer)) {
      effectiveCtx.history.push('Delete Text');
      effectiveCtx.store.select(layer.id);
      effectiveCtx.store.deleteSelected();
      effectiveCtx.store.emit();
      effectiveCtx.requestRender(false);
      effectiveCtx.refreshOptions();
      return;
    }
    if (changed && effectiveCtx.store.doc.layers.includes(layer)) {
      const next: TextData = { ...s.draft };
      effectiveCtx.history.push('Edit Text');
      const { clipped } = rerenderTextLayer(effectiveCtx.store, layer, next, s.anchor);
      if (clipped) {
        effectiveCtx.status?.('The text layer was clipped to its limit (512 lines, 8 megapixels, 16384 px).');
      }
      effectiveCtx.store.emit();
    }
    effectiveCtx.requestRender(false);
    effectiveCtx.refreshOptions();
  }
}

export const textTool = new TextTool();
