import type { StrokeSample } from '../core/brush';
import { formatBytes } from '../core/canvas';
import { refineMask } from '../core/matting';
import { blurMask, maskFromPolygon, maskFromRect, type SelectionOp } from '../core/selection';
import type { MarqueeShape, PointerMods, PromptPoint } from '../core/types';
import type { SegmentMask, SegmentPoint, SegmentResult } from '../segment/types';
import { button, checkbox, chipRow, el, hint, row, sign, slider } from '../ui/controls';
import type { SelectionGuide, Tool, ToolContext } from './types';

/**
 * The three ways to say what you want.
 *
 * `object` is the hover gesture on its own — point at a thing and click it —
 * while the other two start from a shape the person draws and let the model
 * find the object inside it. They are one tool because they share every
 * decision about what a selection *is*; only the prompt differs.
 */
type SelectMode = 'rectangle' | 'lasso' | 'object';

/** Pointer travel before a press counts as a marquee rather than a click. */
const DRAG_SLOP = 4;

/** How far the pointer must move before a hover result is worth recomputing. */
const HOVER_STEP = 6;

/** Below this a box prompt tells the model nothing worth sending. */
const BOX_MIN = 3;

/** Point spacing along a lasso, in document pixels. */
const LASSO_STEP = 2;

const MODE_HINTS: Record<SelectMode, string> = {
  rectangle: 'Drag a box round what you want; the marquee snaps to the object inside it.',
  lasso: 'Draw round the object. The model looks inside your outline and snaps to what it finds.',
  object:
    'Point at an object and click it. Shift-click adds a point that keeps, Alt-click one that rejects, Enter applies.',
};

const ICON =
  '<rect x="3.5" y="4.5" width="17" height="15" rx="1.5" stroke-dasharray="3 2.4"/>' +
  '<circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/>';

/**
 * Select an object the way Photoshop's object selection tool does.
 *
 * The marquee the user drags is only ever a *prompt*. What comes back is a
 * pixel mask from Segment Anything, which is why the border can follow an arm
 * or a leaf where a rectangle cannot, and why the same tool can also snap to
 * whatever is under the pointer.
 *
 * Every commit lands in the store as a mask, so a rectangle, a lasso and a
 * model output are the same kind of thing afterwards and the add, subtract and
 * intersect keys do not have to know which gesture produced them.
 */
class SelectTool implements Tool {
  readonly id = 'select';
  readonly label = 'Object select';
  readonly icon = ICON;
  readonly shortcut = 'w';
  readonly hint = 'Marquee or point at an object and let the model snap a selection to its edge.';

  private mode: SelectMode = 'rectangle';
  private finder = false;
  private feather = 0;

  /**
   * The points handed to the model, in document space, in the order they were
   * placed.
   *
   * This is what makes the tool a conversation rather than a gesture: the model
   * is re-asked with the whole set every time one is added, so a hand holding a
   * cup can be described by keeping the cup and rejecting the hand. It is tool
   * state, not document state, so leaving the canvas must not throw it away.
   */
  private prompt: SegmentPoint[] = [];
  /** A click that arrived while the previous prompt was still being answered. */
  private promptQueued = false;
  /** How an object-mode answer merges with what is selected. */
  private combine: SelectionOp = 'replace';

  /**
   * Edge refinement, as Photoshop's Select and Mask. See `core/matting.ts`.
   *
   * Kept here rather than in the mask because it is a way of working, and it has
   * to survive being applied: refining twice with different numbers is the
   * normal way to arrive at an edge.
   */
  private refine = { radius: 6, smartRadius: true, smooth: 1, contrast: 0 };

  private drag: { start: StrokeSample; current: StrokeSample; points: number[] } | null = null;

  /** The last answer, kept so the chosen candidate can be re-shown or clicked. */
  private result: SegmentResult | null = null;
  /** The document point that answer was for. */
  private at: { x: number; y: number } | null = null;
  private chosen = -1;
  private preview: { canvas: HTMLCanvasElement; width: number; height: number; key: number } | null = null;

  private decoding = false;
  /** Latest pointer position when a decode is already running; only the last is kept. */
  private queued: { x: number; y: number } | null = null;
  private note = '';

  // -------------------------------------------------------------- the panel

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.appendChild(sign('Object select'));
    host.appendChild(
      chipRow<SelectMode>(
        'Mode',
        [
          { label: 'Rectangle', value: 'rectangle', title: 'Drag a box round the object' },
          { label: 'Lasso', value: 'lasso', title: 'Draw round the object' },
          { label: 'Object', value: 'object', title: 'Click an object directly' },
        ],
        (v) => this.mode === v,
        (v) => {
          this.mode = v;
          this.forget();
          ctx.refreshOptions();
          ctx.requestOverlay();
        },
      ),
    );

    host.appendChild(
      checkbox('Object finder — highlight on hover', this.finder, (v) => {
        this.finder = v;
        if (!v) {
          this.forget();
        } else {
          // Turning it on is the moment to read the image, rather than whenever
          // the pointer first happens to cross it. This is the whole-image scan,
          // and it runs in the worker so the canvas keeps drawing.
          void ctx.segmenter.warm(ctx.composite(), ctx.store.revision()).catch((e: unknown) => {
            this.note = messageOf(e);
            ctx.refreshOptions();
          });
        }
        ctx.refreshOptions();
        ctx.requestOverlay();
      }),
    );

    if (this.mode === 'object') {
      // In this mode Shift and Alt belong to the prompt, which is where the
      // model needs them: they are how you say what else to keep and what to
      // reject. What the answer then does to the selection is a setting rather
      // than a key, so the two never have to be guessed apart.
      host.appendChild(
        chipRow<SelectionOp>(
          'Combine',
          [
            { label: 'New', value: 'replace', title: 'Replace whatever is selected' },
            { label: 'Add', value: 'add', title: 'Add this object to the selection' },
            { label: 'Subtract', value: 'subtract', title: 'Take this object out of the selection' },
          ],
          (v) => this.combine === v,
          (v) => {
            this.combine = v;
            ctx.refreshOptions();
          },
        ),
      );
    }

    host.appendChild(this.modelRow(ctx));

    if (this.prompt.length) {
      const keeps = this.prompt.filter((p) => p.label === 1).length;
      host.appendChild(
        el('p', 'hint',
          `${this.prompt.length} point${this.prompt.length === 1 ? '' : 's'} — ${keeps} keeping, ` +
            `${this.prompt.length - keeps} rejecting. Shift adds another that keeps, Alt one that rejects, ` +
            'Enter applies it.'),
      );
      host.appendChild(
        row(
          button('Clear points', () => {
            this.prompt = [];
            this.forget();
            ctx.refreshOptions();
            ctx.requestOverlay();
          }, 'chip', 'Start the prompt again from nothing'),
        ),
      );
    }

    const result = this.result;
    if (result && (this.at || this.prompt.length)) {
      host.appendChild(
        chipRow<number>(
          'Candidate',
          result.scores.map((s, i) => ({
            label: `${i + 1} · ${(s * 100).toFixed(0)}%`,
            value: i,
            title: 'Three readings of the same point: part of the object, the object, and its surroundings',
          })),
          (v) => v === this.activeIndex(),
          (v) => {
            this.chosen = v;
            this.syncPreview();
            ctx.refreshOptions();
            ctx.requestOverlay();
          },
        ),
      );
    }

    if (this.note) host.appendChild(el('p', 'hint', this.note));

    // --- refine edges, in the order the filter applies them
    host.appendChild(sign('Refine edges'));
    host.appendChild(
      slider({
        label: 'Edge band', min: 0, max: 40, value: this.refine.radius, unit: ' px',
        onInput: (n) => { this.refine.radius = n; },
      }),
    );
    host.appendChild(
      checkbox('Smart radius — follow the edge it finds', this.refine.smartRadius, (v) => {
        this.refine.smartRadius = v;
      }),
    );
    host.appendChild(
      slider({
        label: 'Smooth', min: 0, max: 12, value: this.refine.smooth, unit: ' px',
        onInput: (n) => { this.refine.smooth = n; },
      }),
    );
    host.appendChild(
      slider({
        label: 'Feather', min: 0, max: 40, value: this.feather, unit: ' px',
        onInput: (n) => { this.feather = n; },
      }),
    );
    host.appendChild(
      slider({
        label: 'Contrast', min: -100, max: 100, value: this.refine.contrast, unit: '%',
        onInput: (n) => { this.refine.contrast = n; },
      }),
    );
    host.appendChild(
      row(
        button('Refine selection', () => this.refineSelection(ctx),
          ctx.store.selection.empty ? 'chip' : 'chip accent',
          'Pull the selection boundary onto the edge in the picture'),
      ),
    );
    host.appendChild(
      hint('The band says how far from the boundary to look for the real edge, and the guide is the picture under it. Smooth and Feather soften what is left; Contrast tightens it again.'),
    );

    // Both are read inside the handlers even though they are read here too: the
    // accent colour wants to know now, but acting on a stale answer is how a
    // button reports success over an unchanged document. Undo is the case that
    // makes it real — it rebuilds the layer array with a copy of every layer
    // (`History.capture`), so a layer captured when the panel was built is no
    // longer the one the document holds, and the panel is not rebuilt for it.
    const empty = ctx.store.selection.empty;
    host.appendChild(
      row(
        button('Mask from selection', () => {
          const layer = ctx.store.activeLayer();
          if (!layer || ctx.store.selection.empty) return;
          ctx.history.push();
          ctx.store.selectionToMask(layer);
          this.note = `Masked ${layer.name} to the selection.`;
          ctx.refreshOptions();
        }, empty ? 'chip' : 'chip accent', 'Turn the selection into the layer mask'),
        button('Cut', () => {
          const layer = ctx.store.activeLayer();
          if (!layer || ctx.store.selection.empty) return;
          ctx.history.push();
          ctx.store.cutSelection(layer);
          this.note = 'Took the selected pixels out of the layer.';
          ctx.refreshOptions();
        }, 'chip', 'Delete the selected pixels from the active layer'),
      ),
    );
    host.appendChild(
      row(
        button('Invert', () => {
          if (ctx.store.selection.empty) return;
          ctx.history.push();
          ctx.store.invertSelection();
          ctx.refreshOptions();
          ctx.requestOverlay();
        }, 'chip', 'Swap what is selected for what is not'),
        button('Clear', () => {
          if (ctx.store.selection.empty) return;
          ctx.history.push();
          this.forget();
          ctx.store.clearSelection();
          ctx.refreshOptions();
          ctx.requestOverlay();
        }, 'chip', 'Deselect'),
      ),
    );

    const bounds = ctx.store.selectionBounds();
    host.appendChild(
      el('p', 'hint',
        bounds
          ? `Selected ${Math.round(bounds.width)} × ${Math.round(bounds.height)} px at ${Math.round(bounds.x)}, ${Math.round(bounds.y)}.`
          : 'Nothing selected. Shift adds to a selection, Alt takes away.'),
    );
    host.appendChild(hint(MODE_HINTS[this.mode]));
  }

  /** What the model is doing, and the one thing to do about it. */
  private modelRow(ctx: ToolContext): HTMLElement {
    const s = ctx.segmenter;
    const wrap = el('div', 'field');
    wrap.appendChild(el('span', 'sign', 'Segment Anything'));

    if (s.status === 'ready') {
      wrap.appendChild(el('p', 'hint', `Ready on ${s.device}. A selection costs a few milliseconds now.`));
    } else if (s.status === 'loading') {
      const p = s.progress;
      wrap.appendChild(el('p', 'hint', p
        ? `Downloading the model — ${formatBytes(p.loaded)} of ${formatBytes(p.total)}. It is cached after this.`
        : 'Loading the model…'));
    } else if (s.status === 'encoding') {
      wrap.appendChild(el('p', 'hint', 'Reading the image…'));
    } else if (s.status === 'error') {
      wrap.appendChild(el('p', 'hint', s.error ?? 'The model could not be loaded.'));
      wrap.appendChild(row(button('Retry', () => { void s.load().catch(ignore); }, 'chip accent')));
    } else {
      wrap.appendChild(el('p', 'hint',
        'Loads on first use — a one-off download of 14–40 MB, depending on what the device can run, and cached afterwards. Without it a marquee is a plain rectangle or lasso.'));
      wrap.appendChild(row(button('Load now', () => { void s.load().catch(ignore); }, 'chip')));
    }
    return wrap;
  }

  // ------------------------------------------------------------ the pointer

  onPointerDown(p: StrokeSample, ctx: ToolContext): void {
    this.note = '';
    this.drag = { start: p, current: p, points: [p.x, p.y] };
    ctx.requestOverlay();
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    const d = this.drag;
    if (!d) return;
    d.current = p;
    if (this.mode === 'lasso') {
      // Decimated as it is drawn. A lasso can run to thousands of points, and
      // every one of them is stroked on every animation frame.
      const n = d.points.length;
      if (Math.hypot(p.x - d.points[n - 2]!, p.y - d.points[n - 1]!) >= LASSO_STEP) {
        d.points.push(p.x, p.y);
      }
    }
    ctx.requestOverlay();
  }

  onPointerUp(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    d.current = p;
    if (this.mode === 'lasso') d.points.push(p.x, p.y);
    if (this.mode === 'object') {
      // Shift keeps, Alt rejects, and neither means add or subtract here: what
      // the answer does to the selection is the Combine setting.
      void this.addPoint(ctx, p.x, p.y, mods?.shift ? 1 : mods?.alt ? 0 : -1);
      return;
    }
    void this.finish(ctx, d, opFor(mods));
  }

  onPointerHover(p: StrokeSample, ctx: ToolContext): void {
    if (!this.finder || this.drag) return;
    // A prompt in progress is the question being asked. A hover preview from
    // wherever the pointer happened to be would replace its answer on screen
    // with one that has nothing to do with the points that are drawn.
    if (this.prompt.length) return;
    // Hovering must never be what starts a 14 MB download. The finder toggle
    // and the buttons are the explicit ways to ask for that.
    if (!ctx.segmenter.ready) return;
    if (this.decoding) {
      this.queued = { x: p.x, y: p.y };
      return;
    }
    if (this.at && Math.hypot(p.x - this.at.x, p.y - this.at.y) < HOVER_STEP) return;
    void this.decodePoint(ctx, p.x, p.y);
  }

  onPointerLeave(ctx: ToolContext): void {
    if (!this.at && !this.preview) return;
    this.forget();
    ctx.requestOverlay();
    // The prompt stays: the points are something the person built, and leaving
    // the canvas on the way to a slider must not stand for throwing them away.
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (e.key === 'Escape') {
      if (ctx.store.selection.empty && !this.result && !this.prompt.length) return false;
      ctx.history.push();
      this.prompt = [];
      this.forget();
      ctx.store.clearSelection();
      ctx.refreshOptions();
      ctx.requestOverlay();
      return true;
    }
    if (e.key === 'Enter' && (this.prompt.length || this.at)) {
      if (this.prompt.length) {
        // The whole set, exactly as drawn: committing has to be the same
        // question the preview answered.
        void this.commitPrompt(ctx, [...this.prompt], this.combine, this.activeIndex());
      } else if (this.at) {
        const at = this.at;
        void this.commitPrompt(ctx, [{ x: at.x, y: at.y, label: 1 }], 'replace', this.activeIndex());
      }
      return true;
    }
    if ((e.key === '[' || e.key === ']') && this.result && this.result.masks.length > 1) {
      // Claimed from the app's brush-size shortcut: the candidates on screen are
      // what someone pressing this is looking at.
      const n = this.result.masks.length;
      this.chosen = (this.activeIndex() + (e.key === ']' ? 1 : n - 1)) % n;
      this.syncPreview();
      ctx.refreshOptions();
      ctx.requestOverlay();
      return true;
    }
    return false;
  }

  guide(): SelectionGuide | null {
    // A live marquee replaces the preview: at that moment the person is drawing
    // the prompt, and a highlight from wherever the pointer entered would only
    // compete with it.
    const shape = this.drag ? this.marquee() : null;
    const preview = this.drag ? null : this.preview;
    const points: PromptPoint[] = this.prompt.map((p) => ({ x: p.x, y: p.y, positive: p.label === 1 }));
    if (!shape && !preview && !points.length) return null;
    return { shape, preview, points };
  }

  // ------------------------------------------------------------- the inside

  private marquee(): MarqueeShape | null {
    const d = this.drag;
    if (!d || this.mode === 'object') return null;
    if (this.mode === 'lasso') return { kind: 'polygon', points: d.points };
    const r = rectOf(d.start, d.current);
    return { kind: 'rect', x: r.x, y: r.y, width: r.width, height: r.height };
  }

  private activeIndex(): number {
    return this.chosen >= 0 ? this.chosen : (this.result?.best ?? 0);
  }

  /**
   * Bumped whenever the hover preview is dropped, so an answer still on its
   * way from the model — for a pointer that has since left, or a tool that has
   * been put down — is recognised as stale and not shown.
   */
  private hoverGen = 0;

  private forget(): void {
    this.hoverGen++;
    // A hover waiting its turn belongs to the preview being dropped.
    this.queued = null;
    this.result = null;
    this.at = null;
    this.chosen = -1;
    this.preview = null;
  }

  /** Point the drawn preview at the chosen candidate, if there is one. */
  private syncPreview(): void {
    const mask = this.masksOf(this.activeIndex());
    const result = this.result;
    this.preview =
      mask && result
        ? { canvas: mask.canvas, width: mask.width, height: mask.height, key: result.revision }
        : null;
  }

  private masksOf(i: number): SegmentMask | null {
    return this.result?.masks[i] ?? null;
  }

  private async decodePoint(ctx: ToolContext, x: number, y: number): Promise<void> {
    if (this.decoding) {
      this.queued = { x, y };
      return;
    }
    this.decoding = true;
    const first = this.result === null;
    const gen = this.hoverGen;
    try {
      const result = await ctx.segmenter.segment(ctx.composite(), ctx.store.revision(), {
        points: [{ x, y, label: 1 }],
        box: null,
        restrict: null,
      });
      if (gen !== this.hoverGen) return;
      this.result = result;
      this.at = { x, y };
      this.chosen = -1;
      this.note = '';
      this.syncPreview();
      ctx.requestOverlay();
      // The candidate chips appear with the first preview; rebuilding the panel
      // on every hover would be a DOM cost paid several times a second for
      // numbers that are already on screen.
      if (first) ctx.refreshOptions();
    } catch (e) {
      this.note = messageOf(e);
      ctx.refreshOptions();
    } finally {
      this.decoding = false;
      const next = this.queued;
      this.queued = null;
      if (next) void this.decodePoint(ctx, next.x, next.y);
    }
  }

  /** Click-to-select, decoding fresh so a commit cannot race a hover preview. */
  private async selectAt(
    ctx: ToolContext,
    x: number,
    y: number,
    op: SelectionOp,
    index = -1,
  ): Promise<void> {
    await this.commitPrompt(ctx, [{ x, y, label: 1 }], op, index);
  }

  /**
   * Ask the model about a set of points and commit the chosen answer.
   *
   * Re-decoded rather than reusing the preview, because a hover or an earlier
   * click may have been answered already and committing the wrong one is
   * indistinguishable from the model being wrong.
   */
  private async commitPrompt(
    ctx: ToolContext,
    points: SegmentPoint[],
    op: SelectionOp,
    index: number,
  ): Promise<void> {
    try {
      const result = await ctx.segmenter.segment(ctx.composite(), ctx.store.revision(), {
        points,
        box: null,
        restrict: null,
      });
      const i = index >= 0 && index < result.masks.length ? index : result.best;
      this.commit(ctx, result.masks[i]!.canvas, op);
    } catch (e) {
      this.note = messageOf(e);
      ctx.refreshOptions();
    }
  }

  /**
   * Add a point to the prompt and ask again.
   *
   * A plain click with a prompt already built starts over instead of adding to
   * it: "click the thing I want" has to keep working after a prompt has gone
   * wrong, and it is what that gesture means in every other editor.
   */
  private async addPoint(ctx: ToolContext, x: number, y: number, label: 0 | 1 | -1): Promise<void> {
    const next: SegmentPoint = { x, y, label: label === 0 ? 0 : 1 };
    // Assigned as a new array every time, which is what makes the identity check
    // in `decodePrompt` mean "the prompt has moved on since this was asked".
    this.prompt = label === -1 ? [next] : [...this.prompt, next];
    this.note = '';
    // Drawn before the model is asked anything: a click has to appear where it
    // was put, and the answer is the part that arrives late.
    ctx.requestOverlay();

    if (this.decoding) {
      // A click that lands while the last one is still being answered replaces
      // its question rather than queueing behind it. Serialising matters more
      // here than it looks: two overlapping calls also send the image to the
      // worker twice, and the encoder is the expensive half of the model.
      this.promptQueued = true;
      ctx.refreshOptions();
      return;
    }

    this.decoding = true;
    try {
      await this.decodePrompt(ctx);
    } finally {
      this.decoding = false;
      if (this.promptQueued) {
        this.promptQueued = false;
        await this.decodePrompt(ctx);
      }
    }
  }

  /** Ask about the prompt as it stands now, and show what comes back. */
  private async decodePrompt(ctx: ToolContext): Promise<void> {
    const mine = this.prompt;
    try {
      const result = await ctx.segmenter.segment(ctx.composite(), ctx.store.revision(), {
        points: [...mine],
        box: null,
        restrict: null,
      });
      // A click may have landed while this was decoding, which makes this the
      // answer to a question nobody is asking any more.
      if (this.prompt !== mine) return;
      this.result = result;
      // The prompt owns the state now, so the hover's own point is dropped:
      // what is on screen has to have come from the points that are drawn.
      this.at = null;
      this.chosen = -1;
      this.syncPreview();
    } catch (e) {
      if (this.prompt === mine) this.note = messageOf(e);
    }
    ctx.refreshOptions();
    ctx.requestOverlay();
  }

  /**
   * Refine the selection boundary against the picture.
   *
   * A separate action rather than something the commit path does on the way
   * past: this is the one step whose cost scales with the selection rather than
   * with the gesture, and the numbers are meant to be tried. Running it twice
   * is normal, and each run is one history step.
   */
  private refineSelection(ctx: ToolContext): void {
    const mask = ctx.store.selection.mask;
    if (!mask) return;
    ctx.history.push();
    const refined = refineMask(mask, ctx.composite(), ctx.store.doc, {
      ...this.refine,
      feather: this.feather,
    });
    // `replace` is the honest op: what comes back is the same selection with a
    // different edge, never a union of it with itself.
    ctx.store.setSelection(refined, 'replace');
    this.note = `Refined the edge over a ${this.refine.radius} px band.`;
    ctx.refreshOptions();
    ctx.requestOverlay();
  }

  private async finish(
    ctx: ToolContext,
    d: { start: StrokeSample; current: StrokeSample; points: number[] },
    op: SelectionOp,
  ): Promise<void> {
    if (this.mode === 'object') {
      await this.selectAt(ctx, d.current.x, d.current.y, op);
      return;
    }

    const doc = ctx.store.doc;
    const plain =
      this.mode === 'lasso'
        ? maskFromPolygon(d.points, doc)
        : maskFromRect(
          Math.min(d.start.x, d.current.x),
          Math.min(d.start.y, d.current.y),
          Math.abs(d.current.x - d.start.x),
          Math.abs(d.current.y - d.start.y),
          doc,
        );

    if (this.mode === 'lasso' ? d.points.length < 6 : smallDrag(d)) {
      // Not a drag at all. A click means "the thing here", which is the only
      // reading of it that matches the object mode of the same tool.
      await this.selectAt(ctx, d.current.x, d.current.y, op);
      return;
    }

    if (!ctx.segmenter.ready) {
      // No model yet. The shape that was drawn is already a good selection, so
      // use it, and start the model so the next drag snaps instead of the
      // first person to try the tool waiting on a download they did not ask
      // for. The note is set before the commit, because the commit is what
      // redraws the panel and it would otherwise rebuild without it.
      this.note = 'Selected the shape you drew. The model is loading — drag again once it is ready and it will snap to the edge.';
      this.commit(ctx, plain, op);
      if (ctx.segmenter.status === 'idle') void ctx.segmenter.load().catch(ignore);
      return;
    }

    const box = this.mode === 'lasso' ? lassoBox(d.points) : bboxOfRect(d);
    try {
      const result = await ctx.segmenter.segment(ctx.composite(), ctx.store.revision(), {
        points: [],
        box,
        // The drawn shape is the boundary for both modes. It has to be: the
        // model has no box prompt, so what it is asked is the middle of the
        // shape, and this is what stops the answer from spilling outside the
        // lasso or the rectangle the person drew.
        restrict: plain,
      });
      this.commit(ctx, result.masks[result.best]!.canvas, op);
    } catch (e) {
      this.note = messageOf(e);
      this.commit(ctx, plain, op);
    }
  }

  private commit(ctx: ToolContext, mask: HTMLCanvasElement, op: SelectionOp): void {
    const feathered = this.feather > 0 ? blurMask(mask, this.feather, ctx.store.doc) : mask;
    ctx.history.push();
    ctx.store.setSelection(feathered, op);
    this.queued = null;
    this.prompt = [];
    this.forget();
    // The panel is the only place the selection's size and position are written
    // down, and every path here ends the gesture — so this is the one place
    // that has to redraw it, or the numbers on screen describe the last
    // selection instead of this one.
    ctx.refreshOptions();
    ctx.requestOverlay();
  }
}

const ignore = (): void => {
  /* the panel shows the failure */
};

/** The op a gesture means, read from the keys held when it finished. */
function opFor(mods: PointerMods | undefined): SelectionOp {
  if (!mods) return 'replace';
  if (mods.shift && mods.alt) return 'intersect';
  if (mods.shift) return 'add';
  if (mods.alt) return 'subtract';
  return 'replace';
}

function rectOf(a: StrokeSample, b: StrokeSample): { x: number; y: number; width: number; height: number } {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(b.x - a.x),
    height: Math.abs(b.y - a.y),
  };
}

function smallDrag(d: { start: StrokeSample; current: StrokeSample }): boolean {
  const r = rectOf(d.start, d.current);
  return r.width < DRAG_SLOP || r.height < DRAG_SLOP;
}

function bboxOfRect(d: { start: StrokeSample; current: StrokeSample }): [number, number, number, number] {
  const r = rectOf(d.start, d.current);
  return [r.x, r.y, r.x + r.width, r.y + r.height];
}

/**
 * The bounding box of a lasso.
 *
 * Not the same as the box round where the drag started and stopped: a lasso
 * that wanders left and right comes back to where it began, and the drag's own
 * two ends describe none of the excursion.
 */
function lassoBox(points: number[]): [number, number, number, number] {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (let i = 0; i < points.length - 1; i += 2) {
    x1 = Math.min(x1, points[i]!);
    y1 = Math.min(y1, points[i + 1]!);
    x2 = Math.max(x2, points[i]!);
    y2 = Math.max(y2, points[i + 1]!);
  }
  if (!(x2 - x1 >= BOX_MIN && y2 - y1 >= BOX_MIN)) return [x1, y1, x1 + BOX_MIN, y1 + BOX_MIN];
  return [x1, y1, x2, y2];
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export const selectTool = new SelectTool();
