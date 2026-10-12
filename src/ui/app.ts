import { Brush, defaultBrush, type BrushSettings, type StrokeSample } from '../core/brush';
import { copyCanvas, ctx2d, formatBytes, newCanvas } from '../core/canvas';
import { Compositor } from '../core/compositor';
import { History } from '../core/history';
import { traceMask } from '../core/outline';
import { Store } from '../core/store';
import type { DocState, EditTarget, PointerMods } from '../core/types';
import { SegmenterClient } from '../segment/client';
import { registerBuiltinFilters } from '../filters/builtin';
import { allFilters } from '../filters/registry';
import { acceptFiles, IMAGE_TYPES } from '../io/files';
import { deserialize, PROJECT_EXTENSION, projectBlob, serialize } from '../io/project';
import { saveFile } from '../io/save';
import { registerBuiltinCodecs } from '../pipeline/builtinCodecs';
import { allCodecs, getCodec } from '../pipeline/codecs';
import { crunch, defaultCrunch, paramsFor, type CrunchSettings } from '../pipeline/crunch';
import { registerTool, allTools, getTool, toolForShortcut } from '../tools/registry';
import { brushTool, eraserTool } from '../tools/paint';
import { cropTool } from '../tools/crop';
import { moveTool } from '../tools/move';
import { gradientTool } from '../tools/gradient';
import { selectTool as objectSelect } from '../tools/select';
import type { Tool, ToolContext } from '../tools/types';
import { el } from './controls';
import type { SelectionChrome } from './selectionOverlay';
import { CrunchPanel } from './crunchPanel';
import { FilterPanel } from './filterPanel';
import { LayerPanel } from './layerPanel';
import { openNewDocument } from './newDocument';
import { seedDocument } from './seed';
import { StylePanel } from './stylePanel';
import { Viewport, type ViewMode, type Zoom } from './viewport';

export class App {
  private store = new Store();
  private history = new History(this.store);
  private compositor = new Compositor(() => this.store.pixelsVersion);
  private brush = new Brush();

  private brushSettings: BrushSettings = defaultBrush();
  /** Which surface of the active layer the tools write to. */
  private editTarget: EditTarget = 'pixels';
  private crunchSettings: CrunchSettings = defaultCrunch();
  private segmenter = new SegmenterClient();

  /** The last flattened document, which is what the object finder looks at. */
  private compositeCanvas: HTMLCanvasElement | null = null;
  /** Outline of the current selection, retraced only when the selection moves. */
  private outlineCache: { version: number; contours: number[][] } | null = null;

  private tool: Tool;
  private viewport: Viewport;
  private layerPanel: LayerPanel;
  private filterPanel: FilterPanel;
  private stylePanel: StylePanel;
  private crunchPanel: CrunchPanel;

  private toolButtons = new Map<string, HTMLButtonElement>();
  private optionsHost = el('div', 'block');
  private toolHint = el('p', 'hint');
  private stats: Record<string, HTMLElement> = {};
  private historyButtons: Record<string, HTMLButtonElement> = {};
  private statusEl = el('p', 'note');

  /** Cost of the last full render, used to budget the drag preview. */
  private lastFullMs = 0;
  private lastFullPasses = 0;

  private renderSeq = 0;
  private renderBusy = false;
  private renderQueued: false | 'fast' | 'full' = false;

  constructor(private mount: HTMLElement) {
    registerBuiltinFilters();
    registerBuiltinCodecs();
    registerTool(moveTool);
    registerTool(cropTool);
    registerTool(brushTool);
    registerTool(eraserTool);
    registerTool(gradientTool);
    registerTool(objectSelect);
    this.tool = eraserTool;

    this.viewport = new Viewport({
      onDown: (p, m) => this.dispatch('down', p, m),
      onMove: (p, m) => this.dispatch('move', p, m),
      onUp: (p, m) => this.dispatch('up', p, m),
      onHover: (p, m) => this.tool.onPointerHover?.(p, this.context(), m),
      onLeave: () => this.tool.onPointerLeave?.(this.context()),
    });
    this.viewport.setSelectionSource(() => this.selectionChrome());
    // The model's state is part of the tool panel, and it changes on its own
    // schedule, so the panel has to hear about it rather than only being built
    // when the tool changes.
    this.segmenter.subscribe(
      () => {
        if (this.tool.id === objectSelect.id) this.buildToolOptions();
      },
    );

    this.layerPanel = new LayerPanel(
      this.store,
      this.history,
      () => {
        this.buildToolOptions();
        this.refresh(false);
      },
      () => this.resolvedTarget(),
      (t) => { this.editTarget = t; },
    );
    this.filterPanel = new FilterPanel(
      this.store,
      this.history,
      () => this.refresh(true),
      (p) => { this.compositor.pixelPreview = p; },
    );
    this.stylePanel = new StylePanel(this.store, this.history, (fast) => this.refresh(fast));
    this.crunchPanel = new CrunchPanel(
      this.crunchSettings,
      () => this.store.doc.matte,
      (v) => { this.store.doc.matte = v; },
      (fast) => this.refresh(fast),
    );

    this.build();
    this.history.subscribe(() => this.syncHistoryButtons());

    seedDocument(this.store);
    this.layerPanel.render();
    this.buildToolOptions();
    this.refresh(false);
  }

  // ------------------------------------------------------------- tool context

  private context(): ToolContext {
    return {
      store: this.store,
      history: this.history,
      brush: this.brush,
      brushSettings: this.brushSettings,
      target: this.resolvedTarget(),
      composite: () => this.composite(),
      segmenter: this.segmenter,
      requestRender: (fast) => this.refresh(fast),
      requestOverlay: () => this.viewport.requestSelectionDraw(),
      docScale: () => this.viewport.docScale(),
      refreshOptions: () => this.buildToolOptions(),
    };
  }

  /**
   * The flattened document, for anything that needs to look at the picture.
   *
   * Handed out as a canvas of its own, never the compositor's reusable buffer:
   * the object finder awaits before it reads this, and the buffer is rewritten
   * by the next frame, so a caller that held on to it would read whatever was
   * drawn over it in the meantime. A copy is far cheaper than that bug. It is
   * built on demand rather than by every refresh, because a second full pass
   * over the stack on each pointer move is real work for a finder that may not
   * even be switched on.
   */
  private composite(): HTMLCanvasElement {
    if (!this.compositeCanvas) {
      // Without a live stroke: a half-drawn one would teach the finder about
      // pixels that are about to change.
      // Nor a filter preview: the finder caches by `Store.revision()`, which a
      // preview does not change, so it would remember pixels that never existed.
      const preview = this.compositor.pixelPreview;
      this.compositor.pixelPreview = null;
      this.compositeCanvas = copyCanvas(this.compositor.composite(this.store.doc, null));
      this.compositor.pixelPreview = preview;
    }
    return this.compositeCanvas;
  }

  /**
   * Everything the selection looks like on screen.
   *
   * The outline is cached against the selection's version, because tracing a
   * contour is the one part of drawing the marquee that scales with the size of
   * the document, and the ants redraw sixty times a second.
   */
  private selectionChrome(): SelectionChrome | null {
    const doc = this.store.doc;
    const sel = this.store.selection;
    const mask = sel.mask;

    let contours: number[][] = [];
    if (mask) {
      if (this.outlineCache?.version !== sel.version) {
        this.outlineCache = { version: sel.version, contours: traceMask(mask) };
      }
      contours = this.outlineCache.contours;
    } else {
      this.outlineCache = null;
    }

    const guide = this.tool.guide?.() ?? null;
    const crop = guide?.crop ?? null;
    const points = guide?.points ?? null;
    if (!contours.length && !guide?.shape && !guide?.preview && !crop && !points?.length) return null;
    return {
      docWidth: doc.width,
      docHeight: doc.height,
      contours,
      preview: guide?.preview ?? null,
      shape: guide?.shape ?? null,
      points,
      crop,
    };
  }

  /**
   * The edit target, guarded: a layer with no mask can only be painted on
   * directly, so the tools never have to check for a missing surface.
   */
  private resolvedTarget(): EditTarget {
    const l = this.store.activeLayer();
    if (this.editTarget === 'mask' && (!l || !l.mask)) return 'pixels';
    return this.editTarget;
  }

  private dispatch(phase: 'down' | 'move' | 'up', p: StrokeSample, mods: PointerMods): void {
    // A filter preview stands in for the layer's pixels, so a stroke made under
    // it would be invisible; touching the canvas ends the preview.
    if (phase === 'down') this.filterPanel.revert();
    const ctx = this.context();
    if (phase === 'down') this.tool.onPointerDown(p, ctx, mods);
    else if (phase === 'move') this.tool.onPointerMove(p, ctx, mods);
    else {
      this.tool.onPointerUp(p, ctx, mods);
    }
  }

  private selectTool(t: Tool): void {
    // Whatever the old tool was showing goes with it.
    this.tool.onPointerLeave?.(this.context());
    this.tool = t;
    // Taking hold comes before the panel is built, so a tool whose chrome is
    // state — the crop frame — has armed it by the time its own controls read
    // it. The redraw is here because nothing else repaints the overlay when the
    // tool changes, and the chrome the last tool was drawing has to go.
    t.onActivate?.(this.context());
    this.viewport.requestSelectionDraw();
    for (const [id, b] of this.toolButtons) {
      b.setAttribute('aria-pressed', id === t.id ? 'true' : 'false');
    }
    this.toolHint.textContent = t.hint;
    this.buildToolOptions();
  }

  private buildToolOptions(): void {
    this.optionsHost.textContent = '';
    this.tool.buildOptions(this.optionsHost, this.context());
  }

  // ------------------------------------------------------------------ render

  /**
   * Recomposite and re-encode. A `fast` pass forces a single compression pass
   * so dragging stays interactive; the full pass count runs when things settle.
   * Overlapping calls collapse into one trailing render.
   */
  private refresh(fast: boolean): void {
    // The clean view is the surface being drawn on, and compositing is cheap.
    // It must never wait behind an encode, or a slow method makes the brush
    // itself feel broken rather than just the preview lagging.
    const overlay = this.tool.overlay?.() ?? null;
    // Mid-gesture frames may show layer effects as drafts; see Compositor.fxDraft.
    this.compositor.fxDraft = fast;
    const composite = this.compositor.composite(this.store.doc, overlay);
    this.compositor.fxDraft = false;
    this.viewport.showClean(composite);
    // Whatever the finder was holding describes the previous frame. It is
    // rebuilt when it is next asked for, and the copy it wants is the one
    // *without* a stroke in progress.
    this.compositeCanvas = null;
    this.stats['layers']!.textContent = String(this.store.layers.length);
    // Cheap, and the only place every path that can change a selection — undo,
    // a project load, a new document, a tool — is guaranteed to pass through.
    this.viewport.requestSelectionDraw();

    if (this.renderBusy) {
      // A pending full render outranks a fast one.
      if (this.renderQueued !== 'full') this.renderQueued = fast ? 'fast' : 'full';
      return;
    }
    this.renderBusy = true;
    const seq = ++this.renderSeq;

    if (!this.store.layers.length) {
      this.viewport.clearCompressed();
      this.stats['size']!.textContent = '—';
      this.renderBusy = false;
      this.drainQueue();
      return;
    }

    const passes = fast ? this.dragPasses() : this.crunchSettings.passes;
    // `composite` is the compositor's own reusable buffer, and `crunch` copies
    // it before its first await, so this is safe — but only while nothing
    // composites again in between. Both panes showing a stroke as it is drawn
    // depends on nothing doing that, because the buffer being overwritten is
    // what used to hand the encoder a frame from before the stroke.
    void crunch(composite, this.crunchSettings, passes, () => seq !== this.renderSeq)
      .then((result) => {
        if (seq !== this.renderSeq) return;
        this.viewport.showCompressed(result.canvas);
        if (result.bytes) this.stats['size']!.textContent = formatBytes(result.bytes);
        this.stats['method']!.textContent = getCodec(this.crunchSettings.codecId)?.label ?? '—';
        const reduced = fast && passes < this.crunchSettings.passes;
        this.stats['passes']!.textContent = passes + (reduced ? ' (preview)' : '');
        this.stats['time']!.textContent = `${Math.round(result.elapsedMs)} ms`;
        if (!fast && result.passes > 0) {
          this.lastFullMs = result.elapsedMs;
          this.lastFullPasses = result.passes;
        }
      })
      .catch(() => {
        /* a newer render superseded this one */
      })
      .finally(() => {
        this.renderBusy = false;
        this.drainQueue();
      });
  }

  /**
   * Passes to run while the pointer is down.
   *
   * Showing fewer than the real count makes a strong method look weak exactly
   * when you are judging it, so the default is to show the truth and only
   * trim if the user asks for it.
   */
  private dragPasses(): number {
    const want = this.crunchSettings.passes;
    if (want <= 1) return want;
    switch (this.crunchSettings.livePreview) {
      case 'full':
        return want;
      case 'fast':
        return 1;
      case 'adaptive': {
        if (this.lastFullPasses <= 0 || this.lastFullMs <= 0) return want;
        const perPass = this.lastFullMs / this.lastFullPasses;
        const affordable = Math.floor(120 / Math.max(1, perPass));
        return Math.max(1, Math.min(want, affordable));
      }
    }
  }

  private drainQueue(): void {
    const q = this.renderQueued;
    if (!q) return;
    this.renderQueued = false;
    this.refresh(q === 'fast');
  }

  private status(text: string): void {
    this.statusEl.textContent = text;
  }

  // ------------------------------------------------------------------- files

  private async handleFiles(files: readonly File[]): Promise<void> {
    if (!files.length) return;
    const result = await acceptFiles(this.store, files, () => this.history.push());
    if (result.projectLoaded) this.history.clear();
    this.buildToolOptions();
    this.refresh(false);

    const parts: string[] = [];
    if (result.projectLoaded) parts.push('Project opened.');
    if (result.imagesAdded) parts.push(`${result.imagesAdded} image${result.imagesAdded > 1 ? 's' : ''} added.`);
    parts.push(...result.errors);
    this.status(parts.join(' '));
  }

  private async exportJpeg(btn: HTMLButtonElement): Promise<void> {
    if (!this.store.layers.length) return;
    const label = btn.textContent ?? 'Export JPEG';
    btn.textContent = 'Encoding…';
    // Export the document, not a filter that has not been applied.
    this.filterPanel.revert();
    const composite = this.compositor.composite(this.store.doc, null);
    const result = await crunch(composite, this.crunchSettings, this.crunchSettings.passes);
    if (!result.blob) {
      btn.textContent = label;
      this.status('The encoder returned nothing.');
      return;
    }
    const outcome = await saveFile(result.blob, this.exportName(result.blob.type));
    btn.textContent = label;
    this.status(
      outcome === 'saved' ? `Saved ${formatBytes(result.blob.size)}.`
        : outcome === 'declined' ? 'Save cancelled.'
          : 'Saving is not available here.',
    );
  }

  /** Name the file after the method and whatever its leading control is. */
  private exportName(mime: string): string {
    const s = this.crunchSettings;
    const codec = getCodec(s.codecId);
    const ext = mime === 'image/webp' ? 'webp' : mime === 'image/png' ? 'png' : 'jpg';
    const bits = [codec?.id ?? 'lossy'];
    if (codec) {
      const values = paramsFor(s, codec);
      const lead = codec.params.find((p) => p.kind === 'range');
      if (lead) bits.push(`${lead.key}${String(values[lead.key] ?? '')}`);
    }
    if (s.passes > 1) bits.push(`x${s.passes}`);
    return `${bits.join('_')}.${ext}`;
  }

  private async saveProject(btn: HTMLButtonElement): Promise<void> {
    if (!this.store.layers.length) return;
    const label = btn.textContent ?? 'Save project';
    btn.textContent = 'Writing…';
    const blob = projectBlob(this.store);
    const outcome = await saveFile(blob, `untitled.${PROJECT_EXTENSION}`);
    btn.textContent = label;
    this.status(
      outcome === 'saved' ? `Project saved, ${formatBytes(blob.size)}, layers intact.`
        : outcome === 'declined' ? 'Save cancelled.'
          : 'Saving is not available here.',
    );
  }

  // -------------------------------------------------------------------- shell

  private build(): void {
    // --- top bar
    const bar = el('header', 'bar');
    const brand = el('div', 'brand');
    const h1 = el('h1', undefined, 'Lossy Layers');
    brand.append(h1, el('p', 'tag', 'Stack it, erase it, watch the JPEG eat it.'));

    const fileInput = el('input');
    fileInput.type = 'file';
    fileInput.accept = `${IMAGE_TYPES},application/json,.json`;
    fileInput.multiple = true;
    fileInput.hidden = true;
    fileInput.addEventListener('change', () => {
      void this.handleFiles(Array.from(fileInput.files ?? [])).then(() => { fileInput.value = ''; });
    });

    const newBtn = this.barButton('New', () => {
      openNewDocument((choice) => {
        this.store.newDocument(choice.width, choice.height, choice.matte, choice.fill);
        this.history.clear();
        this.buildToolOptions();
        this.crunchPanel.render();
        this.refresh(false);
        this.status(`New document, ${choice.width} × ${choice.height}.`);
      });
    }, 'btn');

    const openLabel = el('label', 'btn');
    openLabel.append(
      document.createRange().createContextualFragment(
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 16v3h16v-3M12 4v11m0 0l-4-4m4 4l4-4"/></svg>',
      ),
      document.createTextNode('Open'),
      fileInput,
    );

    this.historyButtons['undo'] = this.barButton('Undo', () => {
      this.filterPanel.revert();
      this.stylePanel.commit();
      this.history.undo();
      this.buildToolOptions();
      this.refresh(false);
    }, 'btn ghost');
    this.historyButtons['redo'] = this.barButton('Redo', () => {
      this.filterPanel.revert();
      this.stylePanel.commit();
      this.history.redo();
      this.buildToolOptions();
      this.refresh(false);
    }, 'btn ghost');

    const saveBtn = this.barButton('Save project', () => { void this.saveProject(saveBtn); }, 'btn');
    const exportBtn = this.barButton('Export JPEG', () => { void this.exportJpeg(exportBtn); }, 'btn primary');

    bar.append(brand, newBtn, openLabel, this.historyButtons['undo']!, this.historyButtons['redo']!, saveBtn, exportBtn);

    // --- tool rail
    const rail = el('aside', 'panel rail');
    const railScroll = el('div', 'scroll');
    const toolBlock = el('div', 'block');
    toolBlock.appendChild(el('p', 'sign', 'Tools'));
    const toolGrid = el('div', 'tool-grid');
    for (const t of allTools()) {
      const b = el('button', 'tool');
      b.type = 'button';
      b.title = t.shortcut ? `${t.label} (${t.shortcut.toUpperCase()})` : t.label;
      b.setAttribute('aria-pressed', t.id === this.tool.id ? 'true' : 'false');
      b.innerHTML =
        `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${t.icon}</svg><span>${t.label}</span>`;
      b.addEventListener('click', () => this.selectTool(t));
      this.toolButtons.set(t.id, b);
      toolGrid.appendChild(b);
    }
    toolBlock.append(toolGrid, this.toolHint);
    this.toolHint.textContent = this.tool.hint;
    railScroll.append(toolBlock, this.optionsHost, this.filterPanel.root);
    rail.appendChild(railScroll);

    // --- stage
    const stage = el('section', 'stage');
    const viewbar = el('div', 'viewbar');
    viewbar.append(
      this.segmented<ViewMode>(
        [
          { label: 'Split', value: 'split' },
          { label: 'Clean', value: 'clean' },
          { label: 'Compressed', value: 'compressed' },
        ],
        'split',
        (v) => this.viewport.setMode(v),
      ),
      this.segmented<Zoom>(
        [
          { label: 'Fit', value: 'fit' },
          { label: '50%', value: 0.5 },
          { label: '100%', value: 1 },
          { label: '200%', value: 2 },
        ],
        'fit',
        (v) => this.viewport.setZoom(v),
      ),
      this.viewport.note,
    );

    const readout = el('div', 'readout');
    for (const [key, label] of [
      ['size', 'Encoded size'], ['method', 'Method'], ['passes', 'Passes'],
      ['layers', 'Layers'], ['time', 'Encode time'],
    ] as const) {
      const stat = el('div', key === 'size' ? 'stat hero' : 'stat');
      const value = el('span', 'stat-value mono', '—');
      stat.append(el('span', 'sign', label), value);
      this.stats[key] = value;
      readout.appendChild(stat);
    }

    stage.append(viewbar, this.viewport.root, readout, this.statusEl);

    // --- right side
    const side = el('aside', 'panel side');
    const sideScroll = el('div', 'scroll');
    sideScroll.append(this.layerPanel.root, this.stylePanel.root, this.crunchPanel.root);
    side.appendChild(sideScroll);

    const grid = el('main', 'grid');
    grid.append(rail, stage, side);

    const app = el('div', 'app');
    app.append(bar, grid);
    this.mount.appendChild(app);

    this.installGlobalEvents();
    this.syncHistoryButtons();
  }

  private barButton(label: string, onClick: () => void, className: string): HTMLButtonElement {
    const b = el('button', className, label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  private segmented<T>(
    items: readonly { label: string; value: T }[],
    initial: T,
    onPick: (v: T) => void,
  ): HTMLElement {
    const seg = el('div', 'seg');
    const buttons: HTMLButtonElement[] = [];
    for (const item of items) {
      const b = el('button', undefined, item.label);
      b.type = 'button';
      b.setAttribute('aria-pressed', item.value === initial ? 'true' : 'false');
      b.addEventListener('click', () => {
        for (const other of buttons) other.setAttribute('aria-pressed', 'false');
        b.setAttribute('aria-pressed', 'true');
        onPick(item.value);
      });
      buttons.push(b);
      seg.appendChild(b);
    }
    return seg;
  }

  private syncHistoryButtons(): void {
    this.historyButtons['undo']!.disabled = !this.history.canUndo;
    this.historyButtons['redo']!.disabled = !this.history.canRedo;
  }

  private installGlobalEvents(): void {
    let overlay: HTMLElement | null = null;
    const showOverlay = (): void => {
      if (overlay) return;
      overlay = el('div', 'dropzone');
      overlay.appendChild(el('p', undefined, 'Drop images or a project'));
      document.body.appendChild(overlay);
    };
    const hideOverlay = (): void => {
      overlay?.remove();
      overlay = null;
    };

    for (const type of ['dragenter', 'dragover'] as const) {
      document.addEventListener(type, (e) => { e.preventDefault(); showOverlay(); });
    }
    document.addEventListener('dragleave', (e) => {
      e.preventDefault();
      if (!e.relatedTarget) hideOverlay();
    });
    document.addEventListener('drop', (e) => {
      e.preventDefault();
      hideOverlay();
      void this.handleFiles(Array.from(e.dataTransfer?.files ?? []));
    });
    document.addEventListener('paste', (e) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (files.length) {
        e.preventDefault();
        void this.handleFiles(files);
      }
    });

    document.addEventListener('keydown', (e) => {
      // Not every keydown target is an element: with nothing focused it is
      // the document, which has no `matches`.
      const t = e.target;
      if (t instanceof Element && t.matches('input, select, textarea')) return;
      const k = e.key.toLowerCase();

      if (e.ctrlKey || e.metaKey) {
        if (k === 'z') {
          e.preventDefault();
          this.filterPanel.revert();
          this.stylePanel.commit();
          if (e.shiftKey) this.history.redo(); else this.history.undo();
          this.buildToolOptions();
          this.refresh(false);
        } else if (k === 'y') {
          e.preventDefault();
          this.filterPanel.revert();
          this.stylePanel.commit();
          this.history.redo();
          this.buildToolOptions();
          this.refresh(false);
        }
        return;
      }

      if (e.key === '[' || e.key === ']') {
        const d = e.key === '[' ? -4 : 4;
        this.brushSettings.size = Math.max(1, Math.min(400, this.brushSettings.size + d));
        this.brush.invalidate();
        this.buildToolOptions();
        return;
      }

      // A tool that has keys of its own gets first refusal: the selection tool
      // wants the bracket keys the brush uses for its size, and only while it
      // has candidates to cycle.
      if (this.tool.onKey?.(e, this.context())) {
        e.preventDefault();
        return;
      }

      const tool = toolForShortcut(k);
      if (tool) this.selectTool(tool);
    });
  }

  /** Exposed so the console and future tests can drive the app. */
  debug(): Record<string, unknown> {
    return {
      store: this.store,
      history: this.history,
      tools: allTools(),
      getTool,
      filters: allFilters(),
      crunchSettings: this.crunchSettings,
      codecs: allCodecs(),
      /** The object finder, loadable and callable from the console. */
      segmenter: this.segmenter,
      selection: this.store.selection,
      objectSelect,
      /** Flatten the document and hand it to the finder, for a scripted check. */
      findObjectAt: async (x: number, y: number): Promise<unknown> => {
        const result = await this.segmenter.segment(this.composite(), this.store.revision(), {
          points: [{ x, y, label: 1 }], box: null, restrict: null,
        });
        return { best: result.best, scores: result.scores, masks: result.masks.map((m) => `${m.width}x${m.height}`) };
      },
      /** Outline of the current selection, in document coordinates. */
      selectionOutline: (): number[][] => this.selectionChrome()?.contours?.map((c) => [...c]) ?? [],
      serialize: () => serialize(this.store.doc),
      openProject: async (text: string): Promise<void> => {
        this.store.load(await deserialize(text));
        this.history.clear();
        this.buildToolOptions();
        this.refresh(false);
      },
      refresh: (fast = false): void => this.refresh(fast),

      /**
       * Draw a stroke through the path the viewport drives, and sample both
       * panes before, during and after it.
       *
       * The failure this catches is invisible in a screenshot. Both panes come
       * off one reusable canvas, so an extra composite between painting the
       * clean pane and starting the encode shows up only as a compressed pane a
       * frame behind — which is to say, a stroke you cannot see while you are
       * drawing it. It draws on the active layer, so run it on a document you
       * do not mind marking.
       *
       * `mods` is how the gestures that need a key are reached from here, since
       * a scripted pointer event carries no modifier state of its own: the
       * object finder's Shift and Alt clicks are the ones that need it.
       */
      stroke: async (opts?: {
        x0?: number; y0?: number; x1?: number; y1?: number; settleMs?: number;
        mods?: Partial<PointerMods>;
      }) => {
        const doc = this.store.doc;
        const x0 = opts?.x0 ?? doc.width * 0.25;
        const y0 = opts?.y0 ?? doc.height * 0.5;
        const x1 = opts?.x1 ?? doc.width * 0.75;
        const y1 = opts?.y1 ?? doc.height * 0.5;
        const settle = opts?.settleMs ?? 250;
        const midX = (x0 + x1) / 2;
        const midY = (y0 + y1) / 2;
        // Sampled through each canvas's own geometry: a crunch that resizes has
        // a different document size than the clean view does.
        const at = (cv: HTMLCanvasElement): string => {
          const x = Math.max(0, Math.min(cv.width - 1, Math.round((midX / doc.width) * cv.width)));
          const y = Math.max(0, Math.min(cv.height - 1, Math.round((midY / doc.height) * cv.height)));
          const d = ctx2d(cv).getImageData(x, y, 1, 1).data;
          return `${d[0]},${d[1]},${d[2]},${d[3]}`;
        };
        const settleFrame = (): Promise<void> => new Promise((res) => setTimeout(res, settle));
        const mods: PointerMods = { shift: false, alt: false, meta: false, ...opts?.mods };
        const before = { clean: at(this.viewport.clean), compressed: at(this.viewport.compressed) };

        this.dispatch('down', { x: x0, y: y0, pressure: 0.5 }, mods);
        this.dispatch('move', { x: x1, y: y1, pressure: 0.5 }, mods);
        await settleFrame();
        const during = { clean: at(this.viewport.clean), compressed: at(this.viewport.compressed) };

        this.dispatch('up', { x: x1, y: y1, pressure: 0.5 }, mods);
        await settleFrame();
        const after = { clean: at(this.viewport.clean), compressed: at(this.viewport.compressed) };

        return {
          tool: this.tool.id,
          pixel: { x: Math.round(midX), y: Math.round(midY) },
          before,
          during,
          after,
          /** Both panes have to move while the pointer is still down. */
          liveInBothPanes: during.clean !== before.clean && during.compressed !== before.compressed,
        };
      },

      /**
       * Time the two halves of a frame against a document built for the job.
       *
       * Not a micro-benchmark: it composites the way the app composites and runs
       * the same crunch over the result, so the numbers can be compared with
       * what a pointer move pays. It allocates `side² × 4 × layers` bytes of
       * layer pixels, so ask for a size you can afford — twenty layers at 3000
       * square is 720 MB before the composites.
       */
      bench: async (opts?: { side?: number; layers?: number; iterations?: number }) => {
        const side = Math.max(32, Math.round(opts?.side ?? 3000));
        const count = Math.max(1, Math.round(opts?.layers ?? 5));
        const iterations = Math.max(1, Math.round(opts?.iterations ?? 7));
        const noise = (): HTMLCanvasElement => {
          const c = newCanvas(side, side);
          const g = ctx2d(c);
          g.fillStyle = `hsl(${Math.round(Math.random() * 360)} 60% 50%)`;
          g.fillRect(0, 0, side, side);
          return c;
        };
        const benchDoc: DocState = {
          width: side,
          height: side,
          matte: '#101010',
          activeId: 1,
          layers: Array.from({ length: count }, (_, i) => ({
            id: i + 1,
            name: `bench ${i}`,
            canvas: noise(),
            mask: null,
            maskEnabled: true,
            x: 0,
            y: 0,
            scale: 1,
            visible: true,
            opacity: 0.9,
            blend: 'source-over' as const,
            kind: 'paint' as const,
          })),
        };

        const compositeMs: number[] = [];
        const crunchMs: number[] = [];
        for (let i = 0; i < iterations; i++) {
          let t = performance.now();
          const frame = this.compositor.composite(benchDoc, null);
          // A canvas command is queued for the GPU, not performed, so timing
          // the composite alone measures how long it took to describe the work.
          // One pixel read back is what forces the queued work to have happened
          // — and it is what the encoder pays anyway, which is why a composite
          // looks free while the encode right after it looks expensive.
          ctx2d(frame).getImageData(0, 0, 1, 1);
          compositeMs.push(performance.now() - t);
          t = performance.now();
          await crunch(frame, this.crunchSettings, this.crunchSettings.passes);
          crunchMs.push(performance.now() - t);
        }
        const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;
        return {
          side,
          layers: count,
          iterations,
          megapixels: +((side * side) / 1e6).toFixed(2),
          layerBytes: side * side * 4 * count,
          compositeMs: +median(compositeMs).toFixed(2),
          crunchMs: +median(crunchMs).toFixed(2),
          method: this.crunchSettings.codecId,
          passes: this.crunchSettings.passes,
        };
      },
    };
  }
}
