import { ctx2d, newCanvas } from '../core/canvas';
import { boundsOf, drawPlaced, layerToDoc, placementOf } from '../core/transform';
import { forgetLayerShape, maskRef, rasterRef, snapshotLayer } from '../core/tiles/layer';
import { TiledSurface } from '../core/tiles/surface';
import type { StrokeSample } from '../core/brush';
import type { Layer, PointerMods } from '../core/types';
import { button, hint, row, sign } from '../ui/controls';
import { pinReach, renderPuppet, renderQuad, type Pin, type Pt, type WarpRect, type WarpSource } from '../core/warp';
import type { SelectionGuide, Tool, ToolContext } from './types';

/**
 * Perspective, Distort and Puppet Warp.
 *
 * The frame lives here, in document space; nothing about it enters the layer
 * until Apply. A drag renders a proxy through the same inverse map the bake
 * uses and shows it as a pixel preview, so what is on screen is what gets
 * written, at whatever resolution the drag can afford.
 */
const PREVIEW_PIXELS = 420_000;
const LIMIT = 16384;
const MAX_PIXELS = 32_000_000;

type Mode = 'perspective' | 'distort' | 'puppet';

const MODES: readonly [Mode, string][] = [
  ['perspective', 'Perspective'],
  ['distort', 'Distort'],
  ['puppet', 'Puppet Warp'],
];

interface Grab {
  kind: 'corner' | 'pin' | 'quad';
  /** Corner or pin index; -1 for the whole frame. */
  i: number;
  start: Pt;
  quad: Pt[];
  pins: Pin[];
}

export class WarpTool implements Tool {
  readonly id = 'warp';
  readonly label = 'Warp';
  readonly group = 'move';
  readonly icon = '<path d="M4 7l16-3v16L4 17z"/><path d="M4 7v10M20 4v16"/>';
  readonly hint = 'Warp the active layer: perspective and distort its four corners, or pull puppet pins. Enter applies, Escape cancels.';
  private mode: Mode = 'perspective';
  private layer: Layer | null = null;
  private original: Layer | null = null;
  private base: Pt[] = [];
  private quad: Pt[] = [];
  private pins: Pin[] = [];
  private grab: Grab | null = null;
  private note = '';
  private notice: HTMLElement | null = null;
  private cache: { k: number; src: WarpSource & { rect: WarpRect } } | null = null;

  onActivate(ctx: ToolContext): void { this.arm(ctx); }

  /** Follow the active layer when nothing is pending. */
  sync(ctx: ToolContext): void {
    const l = ctx.store.activeLayer();
    if (this.layer && l !== this.layer) this.onCancel(ctx);
    this.arm(ctx);
  }

  private setNote(message: string): void {
    this.note = message;
    if (this.notice) { this.notice.textContent = message; this.notice.hidden = !message; }
  }

  private arm(ctx: ToolContext): void {
    const l = ctx.store.activeLayer();
    if (this.layer === l && this.quad.length) return;
    this.drop(ctx);
    if (!l) return;
    // A group has no pixels of its own, and a locked layer is not ours to move.
    if (l.kind === 'group' || ctx.store.lockReason(l, 'position') || ctx.store.lockReason(l, 'pixels')) return;
    ctx.store.uncrop(l);
    this.layer = l;
    this.original = snapshotLayer(l);
    this.cache = null;
    const raster = rasterRef(l), w = raster.width, h = raster.height, place = placementOf(l);
    this.base = [
      layerToDoc(place, 0, 0), layerToDoc(place, w, 0),
      layerToDoc(place, w, h), layerToDoc(place, 0, h),
    ];
    this.quad = this.base.map((q) => ({ ...q }));
    this.pins = [];
    ctx.requestOverlay();
  }

  /** Put the layer back and forget the frame. */
  private drop(ctx: ToolContext): void {
    if (this.layer && this.original) this.restore(this.layer, this.original);
    ctx.setPixelPreview?.(null);
    this.layer = null; this.original = null;
    this.base = []; this.quad = []; this.pins = []; this.grab = null; this.cache = null;
  }

  private changed(): boolean {
    for (let i = 0; i < 4; i++) {
      const q = this.quad[i]!, b = this.base[i]!;
      if (Math.abs(q.x - b.x) > 0.01 || Math.abs(q.y - b.y) > 0.01) return true;
    }
    return this.pins.some((p) => p.dx !== 0 || p.dy !== 0);
  }

  /** The layer's pixels, placed in document space at `k` pixels per document pixel. */
  private placed(k: number): WarpSource & { rect: WarpRect } {
    if (this.cache && this.cache.k === k) return this.cache.src;
    const o = this.original!;
    const raster = rasterRef(o), place = placementOf(o);
    const rect = boundsOf(place, 0, 0, raster.width, raster.height);
    const canvas = newCanvas(Math.max(1, Math.round(rect.w * k)), Math.max(1, Math.round(rect.h * k)));
    const c = ctx2d(canvas);
    c.setTransform(k, 0, 0, k, -rect.x * k, -rect.y * k);
    drawPlaced(c, place, raster);
    const src = { img: c.getImageData(0, 0, canvas.width, canvas.height), x: rect.x, y: rect.y, unit: 1 / k, rect };
    this.cache = { k, src };
    return src;
  }

  /** Where the warp lands: the moved corners, or the layer with room for the pins' pull. */
  private outRect(): WarpRect {
    const pts = this.mode === 'puppet' ? this.base : this.quad;
    const pad = this.mode === 'puppet' ? pinReach(this.pins) + 1 : 0;
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
    const x = Math.floor(Math.min(...xs) - pad), y = Math.floor(Math.min(...ys) - pad);
    return {
      x, y,
      w: Math.max(1, Math.ceil(Math.max(...xs) + pad) - x),
      h: Math.max(1, Math.ceil(Math.max(...ys) + pad) - y),
    };
  }

  private radius(rect: WarpRect): number {
    return Math.max(24, Math.min(rect.w, rect.h) * 0.3);
  }

  private render(out: WarpRect, k: number): ImageData {
    const src = this.placed(k);
    return this.mode === 'puppet'
      ? renderPuppet(src, this.pins, this.radius(src.rect), out, k)
      : renderQuad(src, src.rect, this.quad, out, k);
  }

  private preview(ctx: ToolContext): void {
    const l = this.layer;
    if (!l || !this.original) return;
    const out = this.outRect();
    const area = out.w * out.h;
    if (area > MAX_PIXELS || out.w > LIMIT || out.h > LIMIT) {
      this.setNote('The warp is too large. Pull it back towards the layer.');
      return;
    }
    this.setNote('');
    const k = area <= PREVIEW_PIXELS ? 1 : Math.sqrt(PREVIEW_PIXELS / area);
    const image = this.render(out, k);
    const canvas = newCanvas(image.width, image.height);
    ctx2d(canvas).putImageData(image, 0, 0);
    // The preview stands in for the raster, so the layer is placed at the
    // result's own origin and one raster pixel is `1 / k` document pixels.
    l.x = out.x; l.y = out.y; l.scaleX = 1 / k; l.scaleY = 1 / k; l.rotation = 0;
    ctx.setPixelPreview?.({ layerId: l.id, canvas });
    ctx.requestRender(true);
    ctx.requestOverlay();
  }

  private inside(p: Pt): boolean {
    let hit = false;
    for (let i = 0, j = 3; i < 4; j = i++) {
      const a = this.quad[i]!, b = this.quad[j]!;
      if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) hit = !hit;
    }
    return hit;
  }

  hit(p: Pt, ctx: ToolContext): { kind: 'corner' | 'pin' | 'quad'; i: number } | null {
    if (!this.quad.length) return null;
    const tol = 10 / Math.max(0.01, ctx.docScale());
    if (this.mode === 'puppet') {
      const i = this.pins.findIndex((pin) => Math.hypot(pin.x + pin.dx - p.x, pin.y + pin.dy - p.y) <= tol);
      if (i >= 0) return { kind: 'pin', i };
      return this.inside(p) ? { kind: 'quad', i: -1 } : null;
    }
    const corner = this.quad.findIndex((q) => Math.hypot(q.x - p.x, q.y - p.y) <= tol);
    if (corner >= 0) return { kind: 'corner', i: corner };
    return this.inside(p) ? { kind: 'quad', i: -1 } : null;
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext, _mods?: PointerMods): void {
    this.arm(ctx);
    const hit = this.hit(p, ctx);
    if (!hit) return;
    if (hit.kind === 'quad' && this.mode === 'puppet') {
      // A click inside plants a pin and starts pulling it.
      this.pins.push({ x: p.x, y: p.y, dx: 0, dy: 0 });
      this.grab = { kind: 'pin', i: this.pins.length - 1, start: { x: p.x, y: p.y }, quad: this.quad.map((q) => ({ ...q })), pins: this.pins.map((q) => ({ ...q })) };
      this.preview(ctx);
      return;
    }
    this.grab = { kind: hit.kind, i: hit.i, start: { x: p.x, y: p.y }, quad: this.quad.map((q) => ({ ...q })), pins: this.pins.map((q) => ({ ...q })) };
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext, _mods?: PointerMods): void {
    const g = this.grab;
    if (!g) return;
    if (g.kind === 'pin') {
      const pin = this.pins[g.i];
      if (!pin) return;
      pin.dx = p.x - pin.x;
      pin.dy = p.y - pin.y;
    } else if (g.kind === 'quad') {
      const dx = p.x - g.start.x, dy = p.y - g.start.y;
      this.quad = g.quad.map((q) => ({ x: q.x + dx, y: q.y + dy }));
    } else {
      const q = g.quad.map((c) => ({ ...c }));
      q[g.i] = { x: p.x, y: p.y };
      if (this.mode === 'perspective') {
        // The opposite corner follows, so the frame stays a perspective of the
        // rectangle instead of a free quadrilateral.
        const a = q[(g.i + 1) % 4]!, b = q[(g.i + 3) % 4]!;
        q[(g.i + 2) % 4] = { x: a.x + b.x - p.x, y: a.y + b.y - p.y };
      }
      this.quad = q;
    }
    this.preview(ctx);
  }

  onPointerUp(_p: StrokeSample, ctx: ToolContext): void {
    this.grab = null;
    ctx.requestOverlay();
    ctx.refreshOptions();
  }

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    this.arm(ctx);
    host.append(sign('Warp'));
    if (!this.quad.length) { host.append(hint('Select a pixel layer to warp.')); return; }
    const modes = row();
    for (const [mode, label] of MODES) {
      const b = button(label, () => {
        this.mode = mode;
        this.grab = null;
        this.refreshPreview(ctx);
        ctx.refreshOptions();
      });
      b.setAttribute('aria-pressed', this.mode === mode ? 'true' : 'false');
      modes.append(b);
    }
    host.append(modes);
    host.append(hint(this.mode === 'puppet'
      ? 'Click to plant a pin, drag a pin to pull the pixels. Enter applies, Escape cancels.'
      : this.mode === 'perspective'
        ? 'Drag a corner: the opposite corner follows, so the frame stays a perspective of the rectangle. Drag inside to move it. Enter applies, Escape cancels.'
        : 'Drag any corner on its own; drag inside to move the frame. Enter applies, Escape cancels.'));
    host.append(row(
      button('Apply', () => this.commit(ctx)),
      button('Reset', () => {
        this.quad = this.base.map((q) => ({ ...q }));
        this.pins = [];
        this.grab = null;
        this.drop(ctx);
        this.arm(ctx);
        ctx.requestRender(false);
        ctx.refreshOptions();
      }),
      button('Cancel', () => { this.onCancel(ctx); this.arm(ctx); ctx.refreshOptions(); }),
    ));
    this.notice = hint(this.note);
    this.notice.hidden = !this.note;
    this.notice.setAttribute('role', 'status');
    host.append(this.notice);
  }

  /** Re-render the pending frame, or put the layer back when nothing is pending. */
  private refreshPreview(ctx: ToolContext): void {
    const l = this.layer, o = this.original;
    if (!l || !o) return;
    if (!this.changed()) {
      this.restore(l, o);
      ctx.setPixelPreview?.(null);
      ctx.requestRender(false);
      ctx.requestOverlay();
      return;
    }
    this.preview(ctx);
  }

  guide(): SelectionGuide | null {
    if (!this.quad.length) return null;
    return {
      shape: null,
      preview: null,
      warp: {
        base: this.base,
        quad: this.quad,
        pins: this.pins.map((p, i) => ({ x: p.x + p.dx, y: p.y + p.dy, active: i === this.grab?.i && this.grab.kind === 'pin' })),
      },
    };
  }

  private commit(ctx: ToolContext): void {
    const l = this.layer, o = this.original;
    if (!l || !o || !ctx.store.doc.layers.includes(l)) { this.setNote('That layer is gone.'); return; }
    if (!this.changed()) { this.onCancel(ctx); this.arm(ctx); ctx.refreshOptions(); return; }
    const out = this.outRect();
    if (out.w * out.h > MAX_PIXELS || out.w > LIMIT || out.h > LIMIT) {
      this.setNote('The result is larger than this app can hold. Pull the warp back.');
      return;
    }
    const image = this.render(out, 1);
    const canvas = newCanvas(image.width, image.height);
    ctx2d(canvas).putImageData(image, 0, 0);
    // The mask goes through the same map, or it stays where the layer was.
    let mask: HTMLCanvasElement | null = null;
    if (maskRef(o)) {
      const src = this.placed(1);
      const maskSrc = { ...src, img: this.placedMask() };
      const maskImage = this.mode === 'puppet'
        ? renderPuppet(maskSrc, this.pins, this.radius(src.rect), out, 1)
        : renderQuad(maskSrc, src.rect, this.quad, out, 1);
      mask = newCanvas(maskImage.width, maskImage.height);
      ctx2d(mask).putImageData(maskImage, 0, 0);
    }
    ctx.setPixelPreview?.(null);
    this.assign(l, canvas, mask, out);
    const after = snapshotLayer(l);
    this.restore(l, o);
    ctx.history.push();
    Object.defineProperties(l, Object.getOwnPropertyDescriptors(after));
    forgetLayerShape(l);
    ctx.store.settle(l);
    this.layer = null; this.original = null; this.base = []; this.quad = []; this.pins = []; this.grab = null; this.cache = null;
    this.note = '';
    ctx.store.emit();
    ctx.requestRender(false);
    this.arm(ctx);
    ctx.refreshOptions();
  }

  /** The mask, drawn through the layer's placement, as a document-space image. */
  private placedMask(): ImageData {
    const o = this.original!;
    const mask = maskRef(o), raster = rasterRef(o), place = placementOf(o);
    const rect = boundsOf(place, 0, 0, raster.width, raster.height);
    const canvas = newCanvas(Math.max(1, Math.round(rect.w)), Math.max(1, Math.round(rect.h)));
    const c = ctx2d(canvas);
    c.setTransform(1, 0, 0, 1, -rect.x, -rect.y);
    drawPlaced(c, place, mask!);
    return c.getImageData(0, 0, canvas.width, canvas.height);
  }

  private assign(l: Layer, canvas: HTMLCanvasElement, mask: HTMLCanvasElement | null, out: WarpRect): void {
    if (l.surface) l.surface = TiledSurface.fromCanvas(canvas); else l.canvas = canvas;
    if (mask) {
      if (l.maskSurface) l.maskSurface = TiledSurface.fromCanvas(mask);
      else l.mask = mask;
    }
    l.x = out.x;
    l.y = out.y;
    l.scaleX = 1;
    l.scaleY = 1;
    l.rotation = 0;
    l.frame = { x: 0, y: 0, w: canvas.width, h: canvas.height };
  }

  private restore(l: Layer, source: Layer): void {
    if (source.surface) { l.surface = source.surface; l.maskSurface = source.maskSurface; }
    else { l.canvas = source.canvas; l.mask = source.mask; }
    l.frame = source.frame;
    l.x = source.x; l.y = source.y;
    l.scaleX = source.scaleX; l.scaleY = source.scaleY;
    l.rotation = source.rotation;
  }

  /** Another edit is about to happen: the pending frame is not worth keeping. */
  commitPending(ctx: ToolContext): void {
    if (this.grab) return;
    this.onCancel(ctx);
    this.arm(ctx);
  }

  onCancel(ctx: ToolContext): void {
    const pending = this.changed();
    this.drop(ctx);
    if (pending) ctx.requestRender(false);
    ctx.requestOverlay();
    ctx.history.abandonIfUnchanged();
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (e.key === 'Enter') { this.commit(ctx); return true; }
    if (e.key === 'Escape') { this.onCancel(ctx); this.arm(ctx); ctx.refreshOptions(); return true; }
    return false;
  }
}

export const warpTool = new WarpTool();
