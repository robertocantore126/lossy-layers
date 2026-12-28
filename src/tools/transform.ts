import { boundsOf, layerToDoc, matrixOf, placementOf, type Affine } from '../core/transform';
import { bakeTextScale, renderTextToCanvas, shapeInnerWidth, textLayerPad } from '../core/text';
// PERF-TODO: tile-native pixel algorithms; this tool uses the materialize/commit compatibility bridge.
import { flag } from '../core/flags';
import { canDragLive, cancelLayerDrag, startLayerDrag, updateLayerDragMatrix, type LayerDragSession } from '../core/layerDrag';
import { forgetLayerShape, rasterRef, snapshotLayer } from '../core/tiles/layer';
import { layerVisibleBox, paintedBox } from '../core/tiles/visibleBox';
import { rect, type Rect } from '../core/rect';
import type { StrokeSample } from '../core/brush';
import { maxDocumentSide, type Store } from '../core/store';
import { compose, invert, placementFrom, transformMembers } from '../core/turn';
import type { Layer, PointerMods, TextData } from '../core/types';
import { button, checkbox, el, hint, row, sign } from '../ui/controls';
import type { SelectionGuide, Tool, ToolContext, TransformFrame } from './types';

type Frame = TransformFrame;
/**
 * A drag on the box. `handle`: -1 the body (move), 0–7 a corner or edge, 8 the
 * rotation knob, 9 outside the box (rotate, as in Photoshop; a click there
 * without a drag applies the transform instead).
 */
type Grab = { start: StrokeSample; from: Frame; handle: number; shift: boolean; alt: boolean; ctrl: boolean; moved: boolean };
/** Screen pixels a press must travel before it is a drag rather than a click. */
const CLICK_PX = 3;
/** Two presses inside the box this close together apply the transform, as a double-click does in Photoshop. */
const DOUBLE_CLICK_MS = 350;
const HANDLES = [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]] as const;
/** Curved double-arrow rotate cursor (Photoshop/cphoto style) for outside-corner rotation. */
const ROTATE_CURSOR = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 22 22"><path d="M5.5 9.5A6.5 6.5 0 0 1 15 5.2" fill="none" stroke="#000" stroke-width="3.2" stroke-linecap="round"/><path d="M5.5 9.5A6.5 6.5 0 0 1 15 5.2" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/><polygon points="2.5,8.5 7.5,7.2 5.6,12.2" fill="#fff" stroke="#000" stroke-width="0.9"/><polygon points="17.8,6.5 12.8,7.4 15.1,2.6" fill="#fff" stroke="#000" stroke-width="0.9"/></svg>')}") 11 11, grab`;

/**
 * A signed size kept at least a pixel from zero, so a side dragged across
 * the opposite one passes straight into a flip instead of stopping there.
 */
function signedSize(v: number): number {
  const sign = v < 0 ? -1 : 1;
  return sign * Math.min(maxDocumentSide(), Math.max(1, Math.abs(v)));
}

/** The box as an affine: the unit square centred on 0 to the box on the document. */
function frameMatrix(f: Frame): Affine {
  return matrixOf({ x: f.cx, y: f.cy, scaleX: f.width, scaleY: f.height, rotation: f.angle });
}
/**
 * The part of a layer's own plane its box goes around: its pixels. Painting
 * grows a layer to the whole document (`coverDocument`), so the box around the
 * plane was far larger than the picture. A text keeps its whole box, and an
 * empty layer has nothing else to show.
 */
function boxedArea(l: Layer): Rect {
  const { width, height } = rasterRef(l);
  return (!l.text && l.surface && paintedBox(l.surface)) || rect(0, 0, width, height);
}
function restoreGeometry(layer: Layer, source: Layer): void {
  if(source.surface){layer.surface=source.surface;layer.maskSurface=source.maskSurface;}else{layer.canvas = source.canvas; layer.mask = source.mask;} layer.frame = source.frame;
  layer.x = source.x; layer.y = source.y; layer.scaleX = source.scaleX; layer.scaleY = source.scaleY;
  layer.rotation = source.rotation; layer.kind = source.kind;
  // A text box resized as R-node's freeform items is re-laid out, not scaled.
  if (layer.text !== source.text) layer.text = source.text;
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
  /** What `frame` goes around, in the original layer's own pixels (one layer only). */
  private area: Rect = rect(0, 0, 1, 1);
  /**
   * A group, or several highlighted layers: every layer with pixels in it,
   * as each was when the box was armed. Empty for one layer, which takes the
   * box as its own plane instead.
   */
  private members: { layer: Layer; original: Layer }[] = [];
  /** The box the members were armed with: the transform is the change from it. */
  private base: Frame | null = null;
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
   * When false (default, R-node / draw.io style), dragging handles on text or
   * shape containers reflows and repositions text cleanly inside the box.
   * When true (or while Ctrl is held), corners/edges stretch glyphs Photopea-style.
   */
  freeTransformStretch = false;
  /**
   * The box before each change of the pending transform, for Ctrl+Z inside
   * it (Photoshop steps back through the adjustments before the transform is
   * applied), and what those undos took back, for Ctrl+Shift+Z.
   */
  private undoFrames: Frame[] = [];
  private redoFrames: Frame[] = [];
  private lastInsideClick = 0;
  private dragSession: LayerDragSession | null = null;
  private dragBase: Frame | null = null;
  /** The last box of the live drag the layers can hold, for a release where they cannot. */
  private dragHeld: Frame | null = null;

  /** Whether the current drag should reflow text inside the box instead of stretching pixels. */
  private isReflowGesture(): boolean {
    const g = this.grab;
    if (!g || this.members.length || !this.layer?.text || g.handle < 0 || g.handle > 7) return false;
    if (this.freeTransformStretch || g.ctrl) return false;
    const [hx, hy] = HANDLES[g.handle]!;
    // Proportional corner resize (Shift or Keep Aspect Ratio) scales font size uniformly.
    if (hx && hy && this.keepAspect !== g.shift) return false;
    return true;
  }

  /** A transform has been dragged or typed and not yet applied or cancelled. */
  get pending(): boolean { return this.changed; }
  pendingClicks(): boolean { return this.changed; }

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
    if (this.members.length && l === this.layer && this.sameMembers(ctx)) return;
    const o = this.original;
    if (l && o && !this.members.length && l === this.layer && l.x === o.x && l.y === o.y && l.scaleX === o.scaleX && l.scaleY === o.scaleY
      && l.rotation === o.rotation && rasterRef(l) === rasterRef(o) && this.sameArea(l)
      // The same active layer, but others may have joined it (Select All, a
      // marquee ending on it): the box stayed around the one, and moved only it.
      && ctx.store.layerTargets().length <= 1) return;
    this.layer = null; this.frame = null; this.original = null;
    this.arm(ctx);
  }

  /** Whether the box still fits the pixels: painting changes them, and tiles read later make a rough box exact. */
  private sameArea(l: Layer): boolean {
    const a = this.area, b = boxedArea(l);
    return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
  }

  /** What a press at `p` lands on: a handle (0–7), outside-corner rotate (8), the body (-1), or outside (null). */
  hit(p: StrokeSample, ctx: ToolContext): number | null {
    const f = this.frame; if (!f) return null;
    const [x, y] = this.local(p, f), px = ctx.docScale(), tolerance = 8 / px;
    // Sizes are signed (a flip is negative); the body and outside-corner zones are
    // placed by the box's extent, the handles by the signed size so each
    // keeps following the side it was dragged from.
    const aw = Math.abs(f.width), ah = Math.abs(f.height);
    const showMidX = aw * px >= 36, showMidY = ah * px >= 36;
    // A box too small on screen for its handles: keep the interior draggable for moving.
    const slim = (size: number) => size / 2 - Math.min(3 / px, size / 4);
    if (Math.min(aw, ah) * px < 40 && Math.abs(x) <= slim(aw) && Math.abs(y) <= slim(ah)) return -1;
    const h = HANDLES.findIndex(([hx, hy]) => {
      if (hx === 0 && !showMidX) return false;
      if (hy === 0 && !showMidY) return false;
      return Math.hypot(x - hx * f.width / 2, y - hy * f.height / 2) <= tolerance;
    });
    if (h >= 0) return h;
    // cphoto / Photoshop style: hovering just outside any of the 4 corners rotates.
    const outside = Math.abs(x) > aw / 2 || Math.abs(y) > ah / 2;
    if (outside) {
      const rotRadius = 24 / px;
      for (const cx of [-aw / 2, aw / 2]) {
        for (const cy of [-ah / 2, ah / 2]) {
          if (Math.hypot(x - cx, y - cy) <= rotRadius) return 8;
        }
      }
      return null;
    }
    return -1;
  }

  /** CSS cursor for `p` over the current transform frame (handles, body, outside-corner rotate). */
  cursorAt(p: StrokeSample, ctx: ToolContext): string | null {
    const f = this.frame;
    if (!f) return null;
    const hit = this.hit(p, ctx);
    if (hit === null) return this.changed ? ROTATE_CURSOR : null;
    if (hit === -1) return 'move';
    if (hit === 8) return ROTATE_CURSOR;
    const [hx, hy] = HANDLES[hit]!;
    const sx = f.width < 0 ? -1 : 1;
    const sy = f.height < 0 ? -1 : 1;
    const theta = (((Math.atan2(hy * sy, hx * sx) + f.angle) % Math.PI) + Math.PI) % Math.PI;
    const sector = Math.round(theta / (Math.PI / 4)) % 4;
    return (['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'] as const)[sector]!;
  }

  cursor(p: StrokeSample, ctx: ToolContext): string | null {
    this.sync(ctx);
    return this.cursorAt(p, ctx) ?? 'grab';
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
    // A group or a multi-selection: one box over every layer in it.
    const members = this.membersFor(ctx);
    if (members) { this.armMembers(ctx, l, members); return; }
    // No box on a layer whose position is locked.
    if (l.kind === 'group' || ctx.store.lockReason(l, 'position')) return;
    ctx.store.uncrop(l);
    this.layer = l;
    this.original = snapshotLayer(l);
    // The box follows the layer's own plane, which may already be turned or
    // stretched from an earlier transform.
    const place = placementOf(l), area = this.area = boxedArea(l), { w, h } = area;
    const centre = layerToDoc(place, area.x + w / 2, area.y + h / 2);
    this.frame = {
      cx: centre.x, cy: centre.y,
      width: w * place.scaleX, height: h * place.scaleY,
      angle: place.rotation, rotateInset: Math.min(Math.abs(h * place.scaleY) / 3, 25 / ctx.docScale()),
    };
    this.note = '';
    ctx.requestOverlay();
  }

  /**
   * The layers a box over a group or a multi-selection moves: every layer with
   * pixels inside it. Null when the box is one layer's own.
   */
  private membersFor(ctx: ToolContext): Layer[] | null {
    const all = transformMembers(ctx.store); if (!all) return null;
    // Locked layers of the set stay where they are, as they do when it is moved.
    const free = all.filter((m) => !ctx.store.lockReason(m, 'position'));
    return free.length ? free : all;
  }

  private sameMembers(ctx: ToolContext): boolean {
    const now = this.membersFor(ctx);
    if (!now || now.length !== this.members.length) return false;
    return this.members.every((m, i) => {
      const l = now[i]!, o = m.original;
      return l === m.layer && l.x === o.x && l.y === o.y && l.scaleX === o.scaleX && l.scaleY === o.scaleY && l.rotation === o.rotation;
    });
  }

  private armMembers(ctx: ToolContext, active: Layer, members: Layer[]): void {
    if (!members.length) return;
    const lockedBy = members.map((m) => ctx.store.lockReason(m, 'position')).find(Boolean);
    if (lockedBy) { ctx.status?.(lockedBy); return; }
    for (const m of members) if (m.frame) ctx.store.uncrop(m);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const m of members) {
      // Around what the set shows: a layer is often far larger than its pixels.
      const local = layerVisibleBox(m); if (!local) continue;
      const b = boundsOf(placementOf(m), local.x, local.y, local.w, local.h);
      x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
    }
    if (!(x1 > x0 && y1 > y0)) return;
    this.layer = active;
    this.original = snapshotLayer(active);
    this.members = members.map((m) => ({ layer: m, original: snapshotLayer(m) }));
    this.frame = { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, width: x1 - x0, height: y1 - y0, angle: 0, rotateInset: Math.min((y1 - y0) / 3, 25 / ctx.docScale()) };
    this.base = { ...this.frame };
    this.note = '';
    ctx.requestOverlay();
  }

  /**
   * During a live drag the box is one matrix for the renderer, and the layers
   * are written on release. Called once the placements it gives are known to
   * be ones the layers can hold.
   */
  private previewLive(ctx: ToolContext): boolean {
    const back = this.dragSession && this.dragBase ? invert(frameMatrix(this.dragBase)) : null;
    if (!back) return false;
    updateLayerDragMatrix(this.dragSession!, compose(frameMatrix(this.frame!), back));
    this.dragHeld = { ...this.frame! };
    this.changed = true;
    ctx.requestRender(true); ctx.requestOverlay();
    return true;
  }

  /** The members placed by the box: the change from the armed box, on each. */
  private previewMembers(ctx: ToolContext): void {
    const f = this.frame!, back = invert(frameMatrix(this.base!));
    if (!back) return;
    const delta = compose(frameMatrix(f), back);
    const placed: { x: number; y: number; scaleX: number; scaleY: number; rotation: number }[] = [];
    for (const { original: o } of this.members) {
      const m = compose(delta, matrixOf(placementOf(o)));
      const p = placementFrom(m, placementOf(o).scaleX) ?? placementFrom(m, placementOf(o).scaleX, true);
      if (!p) { this.setNote('Transform collapsed to zero size.'); ctx.requestOverlay(); return; }
      const box = boundsOf(p, 0, 0, rasterRef(o).width, rasterRef(o).height);
      const maxSide = maxDocumentSide();
      if ((!o.surface && box.w * box.h > 32_000_000) || box.w > maxSide || box.h > maxSide) {
        this.setNote('Transform exceeds the supported size. Reduce width or height.'); ctx.requestOverlay(); return;
      }
      placed.push(p);
    }
    this.setNote('');
    if (this.previewLive(ctx)) return;
    let changed = false;
    this.members.forEach(({ layer: l, original: o }, i) => {
      Object.assign(l, placed[i]!);
      changed ||= l.x !== o.x || l.y !== o.y || l.scaleX !== o.scaleX || l.scaleY !== o.scaleY || l.rotation !== o.rotation;
    });
    this.changed = changed;
    ctx.requestRender(true); ctx.requestOverlay();
  }

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    this.arm(ctx);
    host.append(sign('Free transform'));
    if (!this.frame) { host.append(hint('Add or select a layer first.')); return; }
    host.append(hint(this.members.length ? `${this.members.length} layers together, each keeping its own pixels.` : 'Whole active layer, including its mask. A pixel selection does not limit this tool.'));
    host.append(hint('Drag inside to move, corners to resize (Shift keeps proportions), edges to stretch, outside or the knob to rotate (Shift: 15°). Alt scales from the centre. Enter, a double-click or a click outside applies; Escape cancels; Ctrl+Z steps back.'));
    host.append(checkbox('Keep Aspect Ratio', this.keepAspect, (v) => { this.keepAspect = v; }));
    if (this.layer?.text) {
      host.append(checkbox('Free transform stretch (Ctrl)', this.freeTransformStretch, (v) => { this.freeTransformStretch = v; }));
    }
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

  guide(): SelectionGuide | null {
    if (!this.frame) return null;
    const g = this.grab;
    let hud: string | null = null;
    if (g?.moved) {
      if (g.handle === 8 || g.handle === 9) {
        let deg = ((this.frame.angle * 180 / Math.PI) % 360 + 360) % 360;
        if (deg > 180) deg -= 360;
        hud = `${deg.toFixed(1)}°`;
      } else if (g.handle >= 0 && g.handle <= 7) {
        hud = `${Math.round(Math.abs(this.frame.width))} × ${Math.round(Math.abs(this.frame.height))} px`;
      }
    }
    return {
      shape: null,
      preview: null,
      transform: { ...this.frame, activeHandle: g?.moved ? g.handle : null, hud },
    };
  }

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
    this.grab = { start: p, from: { ...f }, handle, shift: !!mods?.shift, alt: !!mods?.alt, ctrl: Boolean(mods?.ctrl || mods?.meta), moved: false };
  }

  /** Begin a live transform drag on a known handle index (used when handing off from an inline editor handle). */
  startHandleDrag(p: StrokeSample, handle: number, ctx: ToolContext, mods?: PointerMods): void {
    this.arm(ctx);
    const f = this.frame; if (!f) return;
    f.rotateInset = Math.min(Math.abs(f.height) / 3, 25 / ctx.docScale());
    this.grab = { start: p, from: { ...f }, handle, shift: !!mods?.shift, alt: !!mods?.alt, ctrl: Boolean(mods?.ctrl || mods?.meta), moved: false };
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    const g = this.grab; if (!g) return;
    // Resize/rotate handles (0..8) register on the very first pixel of movement (0px deadzone, like cphoto);
    // only interior moves (-1) and outside clicks (9) keep the 3px click-vs-drag threshold.
    const isHandle = g.handle >= 0 && g.handle <= 8;
    if (!g.moved && !isHandle && Math.hypot(p.x - g.start.x, p.y - g.start.y) * ctx.docScale() < CLICK_PX) return;
    if (!g.moved) {
      // The box before this drag is one undo step.
      this.undoFrames.push({ ...g.from });
      this.redoFrames = [];
      // Skip liftLayers when reflowing live text/shapes because the layer canvas itself updates on every move.
      if (!this.layer?.text || !this.isReflowGesture()) {
        if (this.members.length) ctx.liftLayers?.(this.members.map((m) => m.layer));
        else if (this.layer) ctx.liftLayers?.([this.layer]);
        // A text layer can turn to reflowing in the middle of the drag, which redraws it.
        if (flag('layerDrag') && canDragLive(ctx.store.doc) && (this.members.length || !this.layer?.text)) {
          const targets = this.members.length ? this.members.map((m) => m.layer) : (this.layer ? [this.layer] : []);
          if (targets.length) {
            this.dragSession = startLayerDrag(targets);
            this.dragBase = { ...g.from };
            this.dragHeld = { ...g.from };
          }
        }
      }
    }
    g.moved = true;
    // Shift, Alt and Ctrl are read live, so they can be pressed mid-drag.
    if (mods) { g.shift = mods.shift; g.alt = mods.alt; g.ctrl = Boolean(mods.ctrl || mods.meta); }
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
      // Corners are free for every layer, text included (Photopea/PS rule):
      // Shift, or the Keep Aspect Ratio box, keeps the proportions.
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
    if (this.dragSession) {
      cancelLayerDrag(this.dragSession);
      this.dragSession = null;
      this.dragBase = null;
      if (g.moved) {
        this.preview(ctx);
        if (this.note && this.dragHeld) { this.frame = this.dragHeld; this.preview(ctx); }
      }
    }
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
    if (this.members.length) { this.previewMembers(ctx); return; }

    if (this.isReflowGesture() && o.text) {
      const g = this.grab!;
      const [hx, hy] = HANDLES[g.handle]!;
      const targetW = Math.max(32, Math.round(Math.abs(f.width)));
      const targetH = Math.max(24, Math.round(Math.abs(f.height)));
      const pad = textLayerPad(o.text);
      const baseText = o.text;
      let nextText: TextData;
      if (baseText.shape) {
        const nextShape = {
          ...baseText.shape,
          width: Math.max(40, targetW - pad * 2),
          height: Math.max(32, targetH - pad * 2),
        };
        nextText = {
          ...baseText,
          ...(baseText.runs ? { runs: baseText.runs.map((r) => ({ ...r })) } : {}),
          boxWidth: shapeInnerWidth(nextShape),
          shape: nextShape,
        };
      } else {
        const nextBoxWidth = Math.max(24, targetW - pad * 2);
        const nextBoxHeight = hy !== 0 ? Math.max(20, targetH - pad * 2) : (baseText.boxHeight ?? null);
        nextText = {
          ...baseText,
          ...(baseText.runs ? { runs: baseText.runs.map((r) => ({ ...r })) } : {}),
          boxWidth: nextBoxWidth,
          boxHeight: nextBoxHeight,
        };
      }

      const rendered = renderTextToCanvas(nextText);
      const sx = f.width < 0 ? -1 : 1;
      const sy = f.height < 0 ? -1 : 1;
      const actualW = rendered.canvas.width;
      const actualH = rendered.canvas.height;
      const localShiftX = !g.alt && hx !== 0 ? hx * (actualW - Math.abs(f.width)) / 2 : 0;
      const localShiftY = g.alt
        ? 0
        : hy !== 0
          ? hy * (actualH - Math.abs(f.height)) / 2
          : (actualH - Math.abs(f.height)) / 2;
      const cos = Math.cos(f.angle), sin = Math.sin(f.angle);
      const nextCx = f.cx + localShiftX * cos - localShiftY * sin;
      const nextCy = f.cy + localShiftX * sin + localShiftY * cos;

      const plane = { x: 0, y: 0, scaleX: sx, scaleY: sy, rotation: f.angle };
      const centre = layerToDoc(plane, actualW / 2, actualH / 2);
      l.text = nextText;
      l.canvas = rendered.canvas;
      l.frame = undefined;
      l.scaleX = sx;
      l.scaleY = sy;
      l.rotation = f.angle;
      l.x = nextCx - centre.x;
      l.y = nextCy - centre.y;
      this.frame = { ...f, cx: nextCx, cy: nextCy, width: sx * actualW, height: sy * actualH };
      this.setNote('');
      this.changed = true;
      ctx.store.touchPixels(l.canvas);
      ctx.requestRender(true); ctx.requestOverlay();
      return;
    }

    // Restore original text canvas/dims if Ctrl was toggled mid-drag from reflow mode.
    if (o.text && l.text !== o.text) {
      l.text = o.text;
      l.canvas = o.canvas;
      l.frame = o.frame;
    }
    const w = rasterRef(o).width, h = rasterRef(o).height, area = this.area;
    const sx = f.width / area.w, sy = f.height / area.h;
    const plane = { x: 0, y: 0, scaleX: sx, scaleY: sy, rotation: f.angle };
    // A box far larger than any bitmap this app keeps would ask the canvas
    // renderer for a plane it cannot hold; tiled layers only transform placement.
    const box = boundsOf(plane, 0, 0, w, h);
    const maxSide = maxDocumentSide();
    if ((!o.surface && box.w * box.h > 32_000_000) || box.w > maxSide || box.h > maxSide) {
      this.setNote('Transform exceeds the supported size. Reduce width or height.');
      ctx.requestOverlay(); return;
    }
    this.setNote('');
    if (this.previewLive(ctx)) return;
    const centre = layerToDoc(plane, area.x + area.w / 2, area.y + area.h / 2);
    l.x = f.cx - centre.x;
    l.y = f.cy - centre.y;
    l.scaleX = sx;
    l.scaleY = sy;
    l.rotation = f.angle;
    this.changed = l.x !== o.x || l.y !== o.y || l.scaleX !== o.scaleX || l.scaleY !== o.scaleY || l.rotation !== o.rotation;
    ctx.requestRender(true); ctx.requestOverlay();
  }

  private applyTextScale(l: Layer, o: Layer, store: Store): void {
    if (l.text && l.text !== o.text && Math.abs(Math.abs(l.scaleX) - 1) < 1e-4 && Math.abs(Math.abs(l.scaleY) - 1) < 1e-4) {
      store.touchPixels(l.canvas);
      return;
    }
    bakeTextScale(l, o.scaleX, o.scaleY, store, 'center');
  }

  private commit(ctx: ToolContext): void {
    const l = this.layer, o = this.original;
    if (!l || !o || this.note) { ctx.refreshOptions(); return; }
    if (this.changed && this.members.length) {
      const live = this.members.filter((m) => ctx.store.doc.layers.includes(m.layer));
      const after = live.map((m) => snapshotLayer(m.layer));
      for (const m of live) restoreGeometry(m.layer, m.original);
      ctx.history.push('Free Transform');
      live.forEach((m, i) => {
        Object.defineProperties(m.layer, Object.getOwnPropertyDescriptors(after[i]!));
        forgetLayerShape(m.layer);
        this.applyTextScale(m.layer, m.original, ctx.store);
      });
    } else if (this.changed && ctx.store.doc.layers.includes(l)) {
      // Nothing was redrawn: the step records where the pixels now sit.
      const after = snapshotLayer(l);
      restoreGeometry(l, o);
      ctx.history.push('Free Transform');
      Object.defineProperties(l, Object.getOwnPropertyDescriptors(after)); forgetLayerShape(l);
      this.applyTextScale(l, o, ctx.store);
    }
    this.layer = null; this.original = null; this.frame = null; this.grab = null; this.changed = false;
    cancelLayerDrag(this.dragSession); this.dragSession = null; this.dragBase = null;
    this.members = []; this.base = null;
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
    if (this.changed && this.members.length) { for (const m of this.members) if (ctx.store.doc.layers.includes(m.layer)) restoreGeometry(m.layer, m.original); }
    else if (this.changed && this.layer && this.original && ctx.store.doc.layers.includes(this.layer)) restoreGeometry(this.layer, this.original);
    if (this.grab?.moved) ctx.liftLayers?.(null);
    cancelLayerDrag(this.dragSession); this.dragSession = null; this.dragBase = null;
    this.layer = null; this.original = null; this.frame = null; this.grab = null; this.changed = false; this.note = '';
    this.members = []; this.base = null;
    this.undoFrames = []; this.redoFrames = [];
    if (wasChanged) ctx.requestRender(false);
    ctx.requestOverlay();
    ctx.history.abandonIfUnchanged();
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
    if (e.key === 'Enter') { if (!this.changed) return false; this.commit(ctx); return true; }
    if (e.key === 'Escape') { this.onCancel(ctx); this.arm(ctx); ctx.refreshOptions(); return true; }
    return false;
  }
}

export const transformTool = new TransformTool();
