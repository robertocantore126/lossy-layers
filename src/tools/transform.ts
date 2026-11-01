// PERF-TODO: tile-native pixel algorithms; this tool uses the materialize/commit compatibility bridge.
import { forgetLayerShape, rasterRef, snapshotLayer } from '../core/tiles/layer';
import { TiledSurface } from '../core/tiles/surface';
import type { StrokeSample } from '../core/brush';
import { ctx2d, newCanvas } from '../core/canvas';
import { maxDocumentSide } from '../core/store';
import type { Layer, PointerMods } from '../core/types';
import { button, checkbox, el, hint, row, sign } from '../ui/controls';
import type { SelectionGuide, Tool, ToolContext, TransformFrame } from './types';

type Frame = TransformFrame;
/**
 * A drag on the box. `handle`: -1 the body (move), 0–7 a corner or edge, 8 the
 * rotation knob, 9 outside the box (rotate, as in Photoshop; a click there
 * without a drag applies the transform instead).
 */
type Grab = { start: StrokeSample; from: Frame; handle: number; shift: boolean; alt: boolean; moved: boolean };
/** Screen pixels a press must travel before it is a drag rather than a click. */
const CLICK_PX = 3;
/** Two presses inside the box this close together apply the transform, as a double-click does in Photoshop. */
const DOUBLE_CLICK_MS = 350;
const HANDLES = [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]] as const;

/**
 * A signed size kept at least a pixel from zero, so a side dragged across
 * the opposite one passes straight into a flip instead of stopping there.
 */
function signedSize(v: number): number {
  const sign = v < 0 ? -1 : 1;
  return sign * Math.min(maxDocumentSide(), Math.max(1, Math.abs(v)));
}

/**
 * The fraction of full size a drag preview is drawn at: what the screen shows
 * (zoom in CSS pixels times the device ratio), and never more than about four
 * megapixels, so a pointer move stays inside a frame.
 */
function previewScale(zoom: number, width: number, height: number): number {
  const screen = zoom * (globalThis.devicePixelRatio || 1);
  return Math.min(1, Math.max(1 / 64, screen), Math.sqrt(4_000_000 / Math.max(1, width * height)));
}

function restoreGeometry(layer: Layer, source: Layer): void {
  if(source.surface){layer.surface=source.surface;layer.maskSurface=source.maskSurface;}else{layer.canvas = source.canvas; layer.mask = source.mask;} layer.frame = source.frame;
  layer.x = source.x; layer.y = source.y; layer.scale = source.scale; layer.kind = source.kind;
}

/** Free transform, with an immutable source throughout the entire preview. */
export class TransformTool implements Tool {
  readonly id = 'transform';
  readonly label = 'Transform';
  readonly group = 'move';
  readonly icon = '<rect x="5" y="5" width="14" height="14"/><path d="M3 3h4v4H3zM17 3h4v4h-4zM3 17h4v4H3zM17 17h4v4h-4z"/>';
  readonly hint = 'Transform the whole active layer. Drag handles to resize, blue circle to rotate. Enter applies; Escape cancels.';
  private layer: Layer | null = null;
  private original: Layer | null = null;
  private frame: Frame | null = null;
  private grab: Grab | null = null;
  private changed = false;
  private note = '';
  private notice: HTMLElement | null = null;
  /**
   * Off (the default, as Rob wants it): corners scale freely and Shift keeps
   * the proportions. On, the reverse — the options bar's chain.
   */
  keepAspect = false;
  /**
   * The box before each change of the pending transform, for Ctrl+Z inside
   * it (Photoshop steps back through the adjustments before the transform is
   * applied), and what those undos took back, for Ctrl+Shift+Z.
   */
  private undoFrames: Frame[] = [];
  private redoFrames: Frame[] = [];
  private lastInsideClick = 0;
  /**
   * The raster a non-uniform preview drew, kept so Apply can hand it to the
   * store exactly once; null while the preview only moves or scales uniformly.
   */
  private previewRaster: { pixels: HTMLCanvasElement; mask: HTMLCanvasElement | null } | null = null;
  /** The layer shows a drag preview drawn below full resolution; Apply redraws it at full size. */
  private reducedPreview = false;
  /** The display-only surfaces standing in for those pixels, released as they are replaced. */
  private previewSurfaces: TiledSurface[] = [];

  /** A transform has been dragged or typed and not yet applied or cancelled. */
  get pending(): boolean { return this.changed; }

  private setNote(message: string): void {
    this.note = message;
    if (this.notice) { this.notice.textContent = message; this.notice.hidden = !message; }
  }

  onActivate(ctx: ToolContext): void { this.arm(ctx); }

  /**
   * Follow the active layer when nothing is pending: a box armed on a layer
   * that has since been moved, scaled or swapped for another is re-armed.
   */
  sync(ctx: ToolContext): void {
    const l = ctx.store.activeLayer();
    if (this.changed) {
      if (l === this.layer) return;
      // Another layer was made active with a transform pending: apply it, as
      // PhotoCraft does when another layer is picked.
      this.commit(ctx);
      return;
    }
    const o = this.original;
    if (l && o && l === this.layer && l.x === o.x && l.y === o.y && l.scale === o.scale && rasterRef(l) === rasterRef(o)) return;
    this.layer = null; this.frame = null; this.original = null;
    this.arm(ctx);
  }

  /** What a press at `p` lands on: a handle (0–8), the body (-1), or outside the box (null). */
  hit(p: StrokeSample, ctx: ToolContext): number | null {
    const f = this.frame; if (!f) return null;
    const [x, y] = this.local(p, f), tolerance = 9 / ctx.docScale();
    // Sizes are signed (a flip is negative); the knob and the body are
    // placed by the box's extent, the handles by the signed size so each
    // keeps following the side it was dragged from.
    const aw = Math.abs(f.width), ah = Math.abs(f.height);
    if (Math.hypot(x, y + ah / 2 - Math.min(ah / 3, 25 / ctx.docScale())) <= tolerance) return 8;
    const h = HANDLES.findIndex(([hx, hy]) => Math.hypot(x - hx * f.width / 2, y - hy * f.height / 2) <= tolerance);
    if (h >= 0) return h;
    return Math.abs(x) <= aw / 2 && Math.abs(y) <= ah / 2 ? -1 : null;
  }

  /** Arrow keys while a transform is pending move the box, not the layer. */
  nudge(dx: number, dy: number, ctx: ToolContext): void {
    if (!this.frame) return;
    this.remember();
    this.frame = { ...this.frame, cx: this.frame.cx + dx, cy: this.frame.cy + dy };
    this.preview(ctx);
  }

  /** Record the box as it is, before a change, as one step of the transform's own undo. */
  private remember(): void {
    if (!this.frame) return;
    this.undoFrames.push({ ...this.frame });
    this.redoFrames = [];
  }

  /**
   * Ctrl+Z with a transform pending: the last change of the box is taken
   * back; with none left, the transform is cancelled. The document's own
   * history is not touched — the transform is not in it until applied.
   */
  undoStep(ctx: ToolContext): void {
    const prev = this.undoFrames.pop();
    if (!prev || !this.frame) {
      this.onCancel(ctx);
      this.arm(ctx);
      ctx.refreshOptions();
      return;
    }
    this.redoFrames.push({ ...this.frame });
    this.frame = prev;
    if (!this.undoFrames.length) {
      // Back where it started: nothing is pending any more.
      this.onCancel(ctx);
      this.arm(ctx);
    } else {
      this.preview(ctx);
    }
    ctx.refreshOptions();
  }

  /** Ctrl+Shift+Z with a transform pending: put back what Ctrl+Z took. */
  redoStep(ctx: ToolContext): void {
    const next = this.redoFrames.pop();
    if (!next || !this.frame) return;
    this.undoFrames.push({ ...this.frame });
    this.frame = next;
    this.preview(ctx);
    ctx.refreshOptions();
  }

  /** There is a pending-transform step to redo, so Ctrl+Shift+Z belongs to it. */
  get canRedoStep(): boolean { return this.redoFrames.length > 0; }

  private arm(ctx: ToolContext): void {
    const l = ctx.store.activeLayer();
    if (this.layer === l && this.frame) return;
    this.onCancel(ctx);
    if (!l) return;
    // No box on a group (it has no pixels of its own to transform; the Move
    // tool moves its contents) or on a layer whose position is locked.
    if (l.kind === 'group' || ctx.store.lockReason(l, 'position')) return;
    // The box is the layer's whole extent, not just what is painted on it.
    ctx.store.uncrop(l);
    this.layer = l;
    this.original = snapshotLayer(l);
    this.frame = {
      cx: l.x + rasterRef(l).width * l.scale / 2,
      cy: l.y + rasterRef(l).height * l.scale / 2,
      width: rasterRef(l).width * l.scale, height: rasterRef(l).height * l.scale,
      angle: 0, rotateInset: Math.min(rasterRef(l).height * l.scale / 3, 25 / ctx.docScale()),
    };
    this.note = '';
    ctx.requestOverlay();
  }

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    this.arm(ctx);
    host.append(sign('Free transform'));
    if (!this.frame) { host.append(hint('Add or select a layer first.')); return; }
    host.append(hint('Whole active layer, including its mask. A pixel selection does not limit this tool.'));
    host.append(hint('Drag inside to move, corners to resize (Shift keeps proportions), edges to stretch, outside or the knob to rotate (Shift: 15°). Alt scales from the centre. Enter, a double-click or a click outside applies; Escape cancels; Ctrl+Z steps back.'));
    host.append(checkbox('Keep Aspect Ratio', this.keepAspect, (v) => { this.keepAspect = v; }));
    const fields = row();
    for (const [label, key, factor] of [['Width', 'width', 1], ['Height', 'height', 1], ['Angle', 'angle', 180 / Math.PI]] as const) {
      const wrap = el('label', 'field');
      wrap.append(el('span', '', label));
      const input = el('input'); input.type = 'number'; input.step = key === 'angle' ? '1' : '0.1';
      input.value = String(Math.round(this.frame[key] * factor * 10) / 10);
      input.setAttribute('aria-label', `Transform ${label.toLowerCase()}`);
      input.style.width = '70px';
      // Width and height are signed, as in Photopea: negative is flipped.
      if (key !== 'angle') { input.min = String(-maxDocumentSide()); input.max = String(maxDocumentSide()); }
      input.addEventListener('focus', () => this.remember());
      input.addEventListener('input', () => {
        const n = input.valueAsNumber;
        if (!this.frame || !Number.isFinite(n) || (key !== 'angle' && (Math.abs(n) < 1 || Math.abs(n) > maxDocumentSide()))) return;
        this.frame = { ...this.frame, [key]: n / factor };
        this.preview(ctx);
      });
      // A typed value is applied once it is committed (Enter or leaving the field).
      input.addEventListener('change', () => { if (this.changed) this.commit(ctx); });
      input.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.onKey(e, ctx); } });
      wrap.append(input); fields.append(wrap);
    }
    host.append(fields, row(button('Apply', () => this.commit(ctx)), button('Cancel', () => { this.onCancel(ctx); this.arm(ctx); ctx.refreshOptions(); })));
    this.notice = hint(this.note); this.notice.hidden = !this.note;
    this.notice.setAttribute('role', 'status'); host.append(this.notice);
  }

  guide(): SelectionGuide | null { return this.frame ? { shape: null, preview: null, transform: this.frame } : null; }

  private local(p: StrokeSample, f: Frame): [number, number] {
    const dx = p.x - f.cx, dy = p.y - f.cy, c = Math.cos(f.angle), s = Math.sin(f.angle);
    return [dx * c + dy * s, -dx * s + dy * c];
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    this.arm(ctx);
    const f = this.frame; if (!f) return;
    f.rotateInset = Math.min(Math.abs(f.height) / 3, 25 / ctx.docScale());
    const handle = this.hit(p, ctx) ?? 9;
    if (handle === -1) {
      const now = performance.now();
      if (this.changed && now - this.lastInsideClick < DOUBLE_CLICK_MS) {
        this.lastInsideClick = 0;
        this.commit(ctx);
        return;
      }
      this.lastInsideClick = now;
    }
    this.grab = { start: p, from: { ...f }, handle, shift: !!mods?.shift, alt: !!mods?.alt, moved: false };
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    const g = this.grab; if (!g) return;
    if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) * ctx.docScale() < CLICK_PX) return;
    if (!g.moved) {
      // The box before this drag is one undo step.
      this.undoFrames.push({ ...g.from });
      this.redoFrames = [];
      // On a large document the layer follows the pointer over a backdrop
      // composed once without it, instead of recomposing the stack per move.
      // Over the GPU engine too: a free transform is new pixels on every move.
      if (this.layer) ctx.liftLayers?.([this.layer], { overEngine: true });
    }
    g.moved = true;
    // Shift and Alt are read live, so they can be pressed mid-drag as in Photoshop.
    if (mods) { g.shift = mods.shift; g.alt = mods.alt; }
    const f = g.from;
    if (g.handle === -1) {
      let dx = p.x - g.start.x, dy = p.y - g.start.y;
      if (g.shift) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
      this.frame = { ...f, cx: f.cx + dx, cy: f.cy + dy };
    } else if (g.handle === 8 || g.handle === 9) {
      let angle = f.angle + Math.atan2(p.y - f.cy, p.x - f.cx) - Math.atan2(g.start.y - f.cy, g.start.x - f.cx);
      if (g.shift) angle = Math.round(angle / (Math.PI / 12)) * Math.PI / 12;
      this.frame = { ...f, angle };
    } else {
      const [hx, hy] = HANDLES[g.handle]!;
      const [x, y] = this.local(p, f), [sx, sy] = this.local(g.start, f);
      // Alt scales about the centre, so the far side moves as much as the near one.
      const k = g.alt ? 2 : 1;
      // No floor at the opposite side: carrying on past it flips the layer.
      let width = hx ? signedSize(f.width + k * hx * (x - sx)) : f.width;
      let height = hy ? signedSize(f.height + k * hy * (y - sy)) : f.height;
      if (hx && hy && this.keepAspect !== g.shift) {
        // Proportional: the pointer's travel along the corner's diagonal, so
        // dragging a corner inwards shrinks the box (PhotoCraft's rule), and
        // on past the opposite corner mirrors it on both axes.
        const len = Math.hypot(f.width, f.height);
        const along = ((x - sx) * hx * f.width + (y - sy) * hy * f.height) / len;
        let ratio = (len + k * along) / len;
        const least = 1 / Math.max(Math.abs(f.width), Math.abs(f.height));
        if (Math.abs(ratio) < least) ratio = ratio < 0 ? -least : least;
        width = signedSize(f.width * ratio); height = signedSize(f.height * ratio);
      }
      const dx = g.alt ? 0 : hx * (width - f.width) / 2, dy = g.alt ? 0 : hy * (height - f.height) / 2;
      this.frame = { ...f, width, height, cx: f.cx + dx * Math.cos(f.angle) - dy * Math.sin(f.angle), cy: f.cy + dx * Math.sin(f.angle) + dy * Math.cos(f.angle) };
    }
    this.preview(ctx);
  }

  onPointerUp(_p: StrokeSample, ctx: ToolContext): void {
    const g = this.grab;
    if (!g) return;
    this.grab = null;
    if (g.moved) ctx.liftLayers?.(null);
    // A click outside the box, not a drag, applies the transform.
    if (g.handle === 9 && !g.moved) { if (this.changed) this.commit(ctx); return; }
    // Releasing a drag applies it (Rob's rule): nothing is left pending for a
    // later click, tool switch or panel action to resolve, or to lose. Each
    // drag is one step of the document's history, so Ctrl+Z takes it back.
    if (g.moved && this.changed) { this.commit(ctx); return; }
    ctx.requestRender(false); ctx.refreshOptions();
  }

  private preview(ctx: ToolContext): void {
    const l = this.layer, o = this.original, f = this.frame;
    if (!l || !o || !f) return;
    // Avoid a fractional sliver adding a bitmap row at exact quarter turns.
    const rawC = Math.cos(f.angle), rawS = Math.sin(f.angle);
    const c = Math.abs(rawC) < 1e-10 ? 0 : rawC, s = Math.abs(rawS) < 1e-10 ? 0 : rawS;
    const aw = Math.abs(f.width), ah = Math.abs(f.height);
    const bw = Math.abs(c) * aw + Math.abs(s) * ah;
    const bh = Math.abs(s) * aw + Math.abs(c) * ah;
    const sx = f.width / rasterRef(o).width, sy = f.height / rasterRef(o).height;
    const uniform = Math.abs(f.angle % (Math.PI * 2)) < 1e-10 && Math.abs(sx - sy) < 1e-8 && sx > 0;
    if (!uniform && (bw > Math.min(16384,maxDocumentSide()) || bh > Math.min(16384,maxDocumentSide()) || bw * bh > 32_000_000)) {
      this.setNote('Transform exceeds the supported bitmap size. Reduce width or height.');
      ctx.requestOverlay(); return;
    }
    this.setNote('');
    // Translation and uniform scale keep the original bitmap losslessly. A
    // flip (negative scale) needs the bitmap mirrored, so it renders below.
    if (uniform) {
      this.reducedPreview = false;
      if (o.surface) { this.dropPreview(); l.surface = o.surface; l.maskSurface = o.maskSurface; }
      else { l.canvas = o.canvas; l.mask = o.mask; }
      l.x = f.cx - f.width / 2; l.y = f.cy - f.height / 2; l.scale = sx;
      l.kind = o.kind;
    } else {
      const left = Math.floor(f.cx - bw / 2), top = Math.floor(f.cy - bh / 2);
      const width = Math.ceil(f.cx + bw / 2) - left, height = Math.ceil(f.cy + bh / 2) - top;
      // While dragging, the preview is drawn at the resolution it is seen at:
      // a full-size raster of a 2000² layer per pointer move cost ~150 ms.
      // Apply draws it once at full size (see commit).
      const k = this.grab ? previewScale(ctx.docScale(), width, height) : 1;
      const outW = Math.max(1, Math.ceil(width * k)), outH = Math.max(1, Math.ceil(height * k)), drawn = outW / width;
      const render = (source: HTMLCanvasElement): HTMLCanvasElement => {
        const out = newCanvas(outW, outH), outCtx = ctx2d(out);
        outCtx.imageSmoothingQuality = 'high';
        outCtx.scale(drawn, drawn);
        outCtx.translate(f.cx - left, f.cy - top); outCtx.rotate(f.angle);
        // Mirror within the box's own axes, so a flip follows its rotation.
        outCtx.scale(Math.sign(f.width), Math.sign(f.height));
        outCtx.drawImage(source, -aw / 2, -ah / 2, aw, ah);
        return out;
      };
      const pixels = render(o.canvas), mask = o.mask ? render(o.mask) : null;
      if (o.surface) {
        // A preview is shown, not kept: the surface it is drawn from never
        // reaches the tile store (no readback, no worker round trip per move).
        // Apply rebuilds it once, below, and that one is stored as usual.
        this.dropPreview();
        this.previewRaster = { pixels, mask };
        l.surface = this.holdPreview(pixels);
        l.maskSurface = mask ? this.holdPreview(mask) : undefined;
      } else {
        l.canvas = pixels; l.mask = mask;
      }
      l.x = left; l.y = top; l.scale = 1 / drawn;
      this.reducedPreview = drawn < 1;
      // A transformed paint bitmap must not be re-materialized to document size.
      l.kind = 'image';
    }
    this.changed = rasterRef(l) !== rasterRef(o) || l.x !== o.x || l.y !== o.y || l.scale !== o.scale;
    ctx.requestRender(true); ctx.requestOverlay();
  }

  /** Hand one preview raster to the compositor without going through the store. */
  private holdPreview(pixels: HTMLCanvasElement): TiledSurface {
    const surface = TiledSurface.preview(pixels);
    this.previewSurfaces.push(surface);
    return surface;
  }

  /** Let go of the last preview's surfaces and of the raster it kept for Apply. */
  private dropPreview(): void {
    for (const surface of this.previewSurfaces) surface.release();
    this.previewSurfaces = [];
    this.previewRaster = null;
  }

  private commit(ctx: ToolContext): void {
    const l = this.layer, o = this.original;
    if (!l || !o || this.note) { ctx.refreshOptions(); return; }
    if (this.changed && ctx.store.doc.layers.includes(l)) {
      // A drag preview was drawn at screen resolution; what is applied is full size.
      if (this.reducedPreview) { const grab = this.grab; this.grab = null; this.preview(ctx); this.grab = grab; }
      // The pending pixels became a real surface once, here, and through the
      // store as a normal commit does; the previews it replaced are dropped.
      if (this.previewRaster && l.surface && this.previewSurfaces.includes(l.surface)) {
        l.surface = TiledSurface.fromCanvas(this.previewRaster.pixels);
        l.maskSurface = this.previewRaster.mask ? TiledSurface.fromCanvas(this.previewRaster.mask) : undefined;
      }
      const after = snapshotLayer(l);
      restoreGeometry(l, o);
      ctx.history.push();
      Object.defineProperties(l, Object.getOwnPropertyDescriptors(after)); forgetLayerShape(l);
    }
    this.dropPreview(); this.reducedPreview = false;
    this.layer = null; this.original = null; this.frame = null; this.grab = null; this.changed = false;
    this.undoFrames = []; this.redoFrames = [];
    ctx.store.emit(); this.arm(ctx); ctx.requestRender(false); ctx.refreshOptions();
  }

  /** Resolve a valid pending transform before another edit changes its source. */
  commitPending(ctx: ToolContext): void {
    if (this.changed && !this.note) this.commit(ctx);
    else if (this.changed) this.onCancel(ctx);
  }

  onCancel(ctx: ToolContext): void {
    const wasChanged = this.changed;
    if (this.changed && this.layer && this.original && ctx.store.doc.layers.includes(this.layer)) restoreGeometry(this.layer, this.original);
    if (this.grab?.moved) ctx.liftLayers?.(null);
    this.dropPreview(); this.reducedPreview = false;
    this.layer = null; this.original = null; this.frame = null; this.grab = null; this.changed = false; this.note = '';
    this.undoFrames = []; this.redoFrames = [];
    if (wasChanged) ctx.requestRender(false);
    ctx.requestOverlay();
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    const arrows: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const a = arrows[e.key];
    if (a) {
      const n = e.shiftKey ? 10 : 1;
      this.nudge(a[0] * n, a[1] * n, ctx);
      // Applied at once too, like a drag; each press is one undo step.
      if (this.changed) this.commit(ctx); else ctx.refreshOptions();
      return true;
    }
    if (e.key === 'Enter') { this.commit(ctx); return true; }
    if (e.key === 'Escape') { this.onCancel(ctx); this.arm(ctx); ctx.refreshOptions(); return true; }
    return false;
  }
}

export const transformTool = new TransformTool();
