import type { DocState, Layer, StrokeOverlay } from './types';
import { ctx2d, newCanvas, resizeCanvas } from './canvas';
import { assembleBody, bodySize, renderStyle, styleReach, type FxDraw, type StyledLayer } from '../effects/render';
import { intersect, intersects, rect, roundOut, union, type Rect } from './rect';
import { styleIsActive } from '../effects/style';
import { childrenOf } from './layerTree';
import { getFilter } from '../filters/registry';
import { tracer } from './trace';

/** Stable ids for objects compared by identity in the frame signature. */
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;
function idOf(o: object | null | undefined): number {
  if (!o) return 0;
  let id = objectIds.get(o);
  if (id === undefined) { id = nextObjectId++; objectIds.set(o, id); }
  return id;
}

function sameKey(a: readonly unknown[] | null, b: readonly unknown[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** A layer that draws its own pixels, as opposed to a group or an adjustment. */
function isPixelLayer(l: Layer): boolean {
  return l.kind !== 'group' && l.kind !== 'adjustment';
}

/** Where a write to a canvas landed, as `Store.canvasWrite` reports it. */
export type CanvasWrite = { rev: number; area: Rect | null };

/** A pixel layer as one frame drew it, for finding what the next frame must redraw. */
interface Snap {
  canvas: HTMLCanvasElement;
  canvasRev: number;
  mask: HTMLCanvasElement | null;
  maskRev: number;
  maskEnabled: boolean;
  x: number;
  y: number;
  scale: number;
  visible: boolean;
  opacity: number;
  blend: string;
  styles: unknown;
  /** Document pixels a change to this layer can affect, effects included. */
  pad: number;
  /** The document area the layer can paint, or null if it paints nothing. */
  reach: Rect | null;
}

/**
 * A layer's rendered style, with everything it was computed from.
 *
 * Effects cost distance transforms and blurs over the layer's whole shape, so
 * they are worth keeping across frames: moving another layer, scrubbing the
 * crunch settings or panning must not recompute them. Every input is compared
 * by identity, which copy-on-write makes exact, plus the store's pixel epoch
 * for the writes that keep their canvas (a stroke committing into the surface
 * it detached at pointer-down).
 */
interface FxEntry {
  canvas: HTMLCanvasElement;
  mask: HTMLCanvasElement | null;
  maskEnabled: boolean;
  styles: unknown;
  scale: number;
  /** -1 for a result computed from a live stroke, which is never final. */
  epoch: number;
  result: StyledLayer | null;
  ms: number;
}

/**
 * Above this, a style is not recomputed on every frame of a live stroke: the
 * stroke is shown through the effects as they were when it started, and the
 * real ones arrive when it is committed.
 */
const LIVE_FX_BUDGET_MS = 24;

/**
 * Frame size, in pixels, above which a draft is rendered at reduced
 * resolution. Effects are smooth by nature, so a draft at about a megapixel
 * reads the same while a slider moves, at a fraction of the cost.
 */
const DRAFT_FX_PIXELS = 1_000_000;

/**
 * Flattens the layer stack into one canvas.
 *
 * Two things happen per layer. A mask, if present and enabled, is applied as
 * a `destination-in` so the layer shows only where the mask is opaque. A
 * stroke in progress is drawn over whichever surface it targets, through
 * scratch canvases, so neither the layer's pixels nor its mask are touched
 * until the pointer lifts and the tool commits.
 */
export class Compositor {
  readonly output: HTMLCanvasElement = newCanvas(1, 1);
  private pixelScratch: HTMLCanvasElement = newCanvas(1, 1);
  private maskScratch: HTMLCanvasElement = newCanvas(1, 1);
  private maskedScratch: HTMLCanvasElement = newCanvas(1, 1);
  private bodyScratch: HTMLCanvasElement = newCanvas(1, 1);
  private fx = new Map<number, FxEntry>();
  /** Document-sized buffers for groups and clipping groups, by nesting depth and use. */
  private buffers: HTMLCanvasElement[] = [];
  /**
   * Pixels to show in place of one layer's own: a filter being previewed.
   * Lives here rather than in the document so nothing else can read it.
   */
  pixelPreview: { layerId: number; canvas: HTMLCanvasElement } | null = null;
  /**
   * Set for frames drawn mid-gesture (a slider drag, a stroke): effects that
   * have to be recomputed are rendered as drafts, and the next settled frame
   * replaces them.
   */
  fxDraft = false;

  /**
   * Bumped whenever `output` is redrawn, so a caller can tell an unchanged
   * frame from a new one and skip showing or encoding it again.
   */
  version = 0;
  /** What `output` was last drawn from; null when that included a live stroke. */
  private drawnFrom: unknown[] | null = null;

  // ---- what the last frame drew, for working out what this one must redraw
  private prevStructure: unknown[] | null = null;
  private prevSnaps = new Map<number, Snap>();
  private prevOverlay: { buffer: HTMLCanvasElement; reach: Rect } | null = null;
  private prevPreview: { layerId: number; canvas: HTMLCanvasElement } | null = null;
  private prevDraft = false;
  /** This frame's snapshots, for culling while drawing. */
  private snaps = new Map<number, Snap>();
  /** The region being redrawn; everything drawn this frame is clipped to it. */
  private region: Rect | null = null;
  /** Buffers with a clip pushed this frame, popped when the frame is done. */
  private clippedBuffers = new Set<HTMLCanvasElement>();
  /** Everything redrawn since `takeChanged` was last called. */
  private changed: Rect | null = null;

  /**
   * `epoch` reports writes that kept their canvas; see `Store.touchPixels`.
   * `writes` says where the last such write to a canvas landed, and
   * `untargeted` counts writes whose canvas was not named, which force a
   * full redraw since there is no telling what they touched.
   */
  constructor(
    private epoch: () => number = () => 0,
    private writes: (c: HTMLCanvasElement) => CanvasWrite = () => ({ rev: 0, area: null }),
    private untargeted: () => number = () => 0,
  ) {}

  /**
   * The area of the output redrawn since the last call, or null if none.
   * A block encoder only needs to redo this much.
   */
  takeChanged(): Rect | null {
    const c = this.changed;
    this.changed = null;
    return c;
  }

  /**
   * Everything the composite is made of, compared by identity: the same idea
   * as `Store.revision`, computed from the document actually passed in (the
   * bench composites one of its own), plus what only the compositor knows —
   * a filter preview standing in for a layer, and whether effects are drafts.
   */
  private signature(doc: DocState): unknown[] {
    const pv = this.pixelPreview;
    const key: unknown[] = [
      doc.width, doc.height, doc.matte, this.epoch(), this.fxDraft,
      pv ? pv.layerId : 0, idOf(pv?.canvas),
    ];
    for (const l of doc.layers) {
      key.push(
        l.id, idOf(l.canvas), idOf(l.mask), l.maskEnabled, l.visible, l.opacity, l.blend,
        l.x, l.y, l.scale, idOf(l.styles), l.kind, l.parent ?? null, l.clip === true,
        l.passThrough !== false, l.adjustment ? JSON.stringify(l.adjustment) : null,
      );
    }
    return key;
  }

  composite(doc: DocState, overlay: StrokeOverlay | null): HTMLCanvasElement {
    // Selecting a layer, rebuilding a panel, a tool asking for a refresh that
    // changed nothing: the output already shows this document.
    const key = this.signature(doc);
    if (!overlay && sameKey(this.drawnFrom, key) && this.output.width === doc.width && this.output.height === doc.height) {
      tracer.instant('composite skipped (unchanged)', 'render', { layers: doc.layers.length });
      return this.output;
    }
    const end = tracer.begin('composite', 'render', { layers: doc.layers.length, stroke: Boolean(overlay), draft: this.fxDraft });
    const docRect = rect(0, 0, doc.width, doc.height);
    let region = this.dirtyRegion(doc, overlay);
    if (resizeCanvas(this.output, doc.width, doc.height)) region = docRect;
    region = region && intersect(roundOut(region), docRect);
    if (region) {
      this.draw(doc, overlay, region);
      this.changed = union(this.changed, region);
      this.version++;
    }
    this.drawnFrom = overlay ? null : key;
    end({
      region,
      regionPct: region ? Math.round((region.w * region.h * 1000) / (doc.width * doc.height)) / 10 : 0,
    });
    return this.output;
  }

  // ------------------------------------------------------------ dirty regions

  /**
   * The document area that differs from the last frame drawn, or null.
   *
   * A layer whose pixels, placement or blending changed redraws where it
   * could paint before and after, widened by its effects and its groups'
   * effects. A stroke in progress redraws what it laid down since the last
   * frame. Anything structural — layers added, removed or reordered, a group
   * or an adjustment changed, a write to an unnamed canvas — redraws the
   * whole document, exactly as every frame used to.
   */
  private dirtyRegion(doc: DocState, overlay: StrokeOverlay | null): Rect | null {
    const all = rect(0, 0, doc.width, doc.height);
    const byId = new Map(doc.layers.map((l) => [l.id, l] as const));
    const pv = this.pixelPreview;

    // Everything structural, compared as one key.
    const structure: unknown[] = [doc.width, doc.height, doc.matte, this.untargeted()];
    let styledGroup = false;
    for (const l of doc.layers) {
      structure.push(l.id, l.kind, l.parent ?? null, l.clip === true);
      if (!isPixelLayer(l)) {
        if (l.kind === 'group' && styleIsActive(l.styles)) styledGroup = true;
        structure.push(
          l.visible, l.opacity, l.blend, l.passThrough !== false, idOf(l.styles),
          l.adjustment ? JSON.stringify(l.adjustment) : null,
          idOf(l.mask), l.mask ? this.writes(l.mask).rev : 0, l.maskEnabled,
          idOf(l.canvas), this.writes(l.canvas).rev,
        );
      }
    }

    // Snapshot every pixel layer.
    const snaps = new Map<number, Snap>();
    for (const l of doc.layers) {
      if (!isPixelLayer(l)) continue;
      let pad = 2 + Math.ceil(l.scale);
      if (styleIsActive(l.styles)) pad += Math.ceil(styleReach(l.styles) + 3 * l.scale);
      // A styled group's effects follow its contents.
      for (let p = l.parent ?? null; p !== null;) {
        const g = byId.get(p);
        if (!g) break;
        if (styleIsActive(g.styles)) pad += Math.ceil(styleReach(g.styles) + 3);
        p = g.parent ?? null;
      }
      let w = l.canvas.width;
      let h = l.canvas.height;
      if (pv && pv.layerId === l.id) { w = Math.max(w, pv.canvas.width); h = Math.max(h, pv.canvas.height); }
      const shown = l.visible && l.opacity > 0;
      snaps.set(l.id, {
        canvas: l.canvas, canvasRev: this.writes(l.canvas).rev,
        mask: l.mask, maskRev: l.mask ? this.writes(l.mask).rev : 0, maskEnabled: l.maskEnabled,
        x: l.x, y: l.y, scale: l.scale, visible: l.visible, opacity: l.opacity, blend: l.blend,
        styles: l.styles, pad,
        reach: shown ? roundOut({ x: l.x, y: l.y, w: w * l.scale, h: h * l.scale }, pad) : null,
      });
    }

    const prevStructure = this.prevStructure;
    const prevSnaps = this.prevSnaps;
    const prevOverlay = this.prevOverlay;
    const prevPreview = this.prevPreview;
    const prevDraft = this.prevDraft;
    this.prevStructure = structure;
    this.prevSnaps = snaps;
    this.snaps = snaps;
    this.prevPreview = pv ? { layerId: pv.layerId, canvas: pv.canvas } : null;
    this.prevDraft = this.fxDraft;

    // The live stroke: what it laid down since the last frame.
    const mapped = (s: Snap, r: Rect): Rect =>
      roundOut({ x: s.x + r.x * s.scale, y: s.y + r.y * s.scale, w: r.w * s.scale, h: r.h * s.scale }, s.pad);
    let dirty: Rect | null = null;
    const stroke = overlay ? snaps.get(overlay.layerId) : undefined;
    if (overlay && stroke) {
      const l = byId.get(overlay.layerId)!;
      const extent = rect(0, 0, Math.max(l.canvas.width, overlay.buffer.width), Math.max(l.canvas.height, overlay.buffer.height));
      const reach = mapped(stroke, extent);
      const continuing = prevOverlay?.buffer === overlay.buffer;
      const fresh = overlay.takeDirty ? overlay.takeDirty() : extent;
      if (!continuing && prevOverlay) dirty = union(dirty, prevOverlay.reach);
      // A stroke seen for the first time is drawn whole.
      const area = continuing ? fresh : extent;
      if (area) dirty = union(dirty, mapped(stroke, area));
      this.prevOverlay = { buffer: overlay.buffer, reach };
    } else {
      if (prevOverlay) dirty = union(dirty, prevOverlay.reach);
      this.prevOverlay = overlay ? { buffer: overlay.buffer, reach: all } : null;
      if (overlay) dirty = all;
    }

    if (!prevStructure || !sameKey(prevStructure, structure)) return all;

    // Pixel layers that changed.
    for (const [id, b] of snaps) {
      const a = prevSnaps.get(id);
      if (!a) return all;
      if (!a.reach && !b.reach) continue;
      const both = union(a.reach, b.reach);
      if (
        a.canvas !== b.canvas || a.mask !== b.mask || a.maskRev !== b.maskRev || a.maskEnabled !== b.maskEnabled
        || a.x !== b.x || a.y !== b.y || a.scale !== b.scale || a.visible !== b.visible || a.opacity !== b.opacity
        || a.blend !== b.blend || a.styles !== b.styles || a.pad !== b.pad
      ) {
        dirty = union(dirty, both);
        continue;
      }
      if (a.canvasRev !== b.canvasRev) {
        // One recorded write since the last frame, with its area: just that.
        const w = this.writes(b.canvas);
        dirty = union(dirty, w.rev === a.canvasRev + 1 && w.area ? mapped(b, w.area) : both);
      }
    }

    // A filter preview standing in for a layer, put up or taken down.
    for (const p of [prevPreview, pv]) {
      if (!p) continue;
      if (prevPreview?.layerId === pv?.layerId && prevPreview?.canvas === pv?.canvas) break;
      const s = snaps.get(p.layerId);
      dirty = union(dirty, s ? union(s.reach, prevSnaps.get(p.layerId)?.reach ?? null) : all);
    }

    // Effects swapped between drafts and finished renders.
    if (prevDraft !== this.fxDraft) {
      if (styledGroup) return all;
      for (const s of snaps.values()) if (styleIsActive(s.styles as never)) dirty = union(dirty, s.reach);
    }
    return dirty;
  }

  /** Whether a layer can paint anywhere in the region being redrawn. */
  private reaches(l: Layer, overlay: StrokeOverlay | null): boolean {
    if (!this.region || !isPixelLayer(l)) return true;
    if (overlay && overlay.layerId === l.id) return true;
    const s = this.snaps.get(l.id);
    return !s || intersects(s.reach, this.region);
  }

  private draw(doc: DocState, overlay: StrokeOverlay | null, region: Rect): void {
    this.region = region;
    const c = ctx2d(this.output);
    c.save();
    c.imageSmoothingQuality = 'high';
    c.beginPath();
    c.rect(region.x, region.y, region.w, region.h);
    c.clip();
    c.clearRect(region.x, region.y, region.w, region.h);
    c.fillStyle = doc.matte;
    c.fillRect(region.x, region.y, region.w, region.h);

    this.drawChildren(c, doc, null, overlay, 0);
    c.restore();
    for (const b of this.clippedBuffers) ctx2d(b).restore();
    this.clippedBuffers.clear();
    this.region = null;
    // Forget the effects of layers that are gone, or a deleted layer's maps
    // would be held for the rest of the session.
    if (this.fx.size) {
      for (const id of this.fx.keys()) {
        if (!doc.layers.some((l) => l.id === id && styleIsActive(l.styles))) this.fx.delete(id);
      }
    }
  }

  /**
   * A document-sized buffer, `slot` of `depth`, reused across frames: cleared
   * and clipped to the region being redrawn, since nothing outside it is read.
   */
  private buffer(doc: DocState, depth: number, slot: number): HTMLCanvasElement {
    const i = depth * 4 + slot;
    let b = this.buffers[i];
    if (!b) { b = newCanvas(1, 1); this.buffers[i] = b; }
    if (resizeCanvas(b, doc.width, doc.height)) this.clippedBuffers.delete(b);
    const g = ctx2d(b);
    // Pop the clip a previous use pushed this frame, then push this one.
    if (this.clippedBuffers.has(b)) g.restore();
    g.save();
    this.clippedBuffers.add(b);
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
    g.imageSmoothingQuality = 'high';
    const r = this.region ?? rect(0, 0, doc.width, doc.height);
    g.beginPath();
    g.rect(r.x, r.y, r.w, r.h);
    g.clip();
    g.clearRect(r.x, r.y, r.w, r.h);
    return b;
  }

  /**
   * The layers inside `parent` (null: the top level), bottom first.
   *
   * A layer with clipped layers above it is drawn together with them as a
   * clipping group: the base at full strength in a buffer, each clipped layer
   * cut to the base's shape and blended onto it, then the whole drawn with the
   * base's opacity and blend — Photoshop's clipping mask, with its clipped
   * layers blending as a group. A clipped layer with no unclipped layer under
   * it in its group has nothing to clip to and draws normally; one whose base
   * is hidden is hidden with it.
   */
  private drawChildren(c: CanvasRenderingContext2D, doc: DocState, parent: number | null, overlay: StrokeOverlay | null, depth: number): void {
    const items = childrenOf(doc, parent);
    let base = false;
    for (let i = 0; i < items.length; i++) {
      const l = items[i]!;
      if (l.clip && base) continue;
      if (!l.clip) base = true;
      const clipped: Layer[] = [];
      for (let j = i + 1; j < items.length && items[j]!.clip; j++) clipped.push(items[j]!);
      if (!l.visible || l.opacity <= 0) continue;
      // Nothing of it in the region being redrawn: skip it, and anything
      // clipped to it, which can only show where it does.
      if (!this.reaches(l, overlay)) continue;
      const shown = l.clip ? [] : clipped.filter((k) => k.visible && k.opacity > 0 && this.reaches(k, overlay));
      if (l.kind === 'adjustment') {
        this.drawAdjustment(c, doc, l, overlay, shown, depth + 1);
        continue;
      }
      if (!shown.length) {
        this.drawItem(c, doc, l, overlay, depth);
        continue;
      }
      const buf = this.buffer(doc, depth, 0);
      const bc = ctx2d(buf);
      this.drawItem(bc, doc, { ...l, opacity: 1, blend: 'source-over' }, overlay, depth + 1);
      const shape = this.buffer(doc, depth, 1);
      ctx2d(shape).drawImage(buf, 0, 0);
      for (const k of shown) {
        if (k.kind === 'adjustment') {
          this.drawAdjustment(bc, doc, k, overlay);
          continue;
        }
        const tmp = this.buffer(doc, depth, 2);
        const tc = ctx2d(tmp);
        this.drawItem(tc, doc, { ...k, opacity: 1, blend: 'source-over' }, overlay, depth + 1);
        tc.globalCompositeOperation = 'destination-in';
        tc.drawImage(shape, 0, 0);
        tc.globalCompositeOperation = 'source-over';
        bc.save();
        bc.globalAlpha = k.opacity;
        bc.globalCompositeOperation = k.blend;
        bc.drawImage(tmp, 0, 0);
        bc.restore();
      }
      c.save();
      c.globalAlpha = l.opacity;
      c.globalCompositeOperation = l.blend;
      c.drawImage(buf, 0, 0);
      c.restore();
    }
  }

  /** One layer or group into `c`, with its own opacity and blend. */
  private drawItem(c: CanvasRenderingContext2D, doc: DocState, layer: Layer, overlay: StrokeOverlay | null, depth: number): void {
    if (layer.kind === 'adjustment') {
      this.drawAdjustment(c, doc, layer, overlay);
      return;
    }
    if (layer.kind === 'group') {
      const styled = styleIsActive(layer.styles);
      // Pass Through at full opacity: the contents blend straight into what is
      // below, exactly as if the group were not there, at no cost.
      if (layer.passThrough !== false && layer.opacity >= 1 && !styled) {
        this.drawChildren(c, doc, layer.id, overlay, depth + 1);
        return;
      }
      const buf = this.buffer(doc, depth, 3);
      this.drawChildren(ctx2d(buf), doc, layer.id, overlay, depth + 1);
      if (styled) {
        // The group's look changes with any of its contents, so its effects
        // are not cached between frames.
        this.fx.delete(layer.id);
        this.drawStyled(c, { ...layer, canvas: buf, mask: null, x: 0, y: 0, scale: 1 }, buf, false);
        return;
      }
      c.save();
      c.globalAlpha = layer.opacity;
      c.globalCompositeOperation = layer.passThrough !== false ? 'source-over' : layer.blend;
      c.drawImage(buf, 0, 0);
      c.restore();
      return;
    }
    const pv = this.pixelPreview;
    const l = pv && pv.layerId === layer.id ? { ...layer, canvas: pv.canvas } : layer;
    const active = overlay && overlay.layerId === l.id ? overlay : null;
    const source = this.resolve(l, active);
    if (styleIsActive(l.styles)) {
      this.drawStyled(c, l, source, active !== null);
      return;
    }
    c.save();
    c.globalAlpha = l.opacity;
    c.globalCompositeOperation = l.blend;
    c.drawImage(source, l.x, l.y, source.width * l.scale, source.height * l.scale);
    c.restore();
  }

  /**
   * Transform the backdrop, interpolate RGB by opacity × mask, retain its alpha.
   *
   * Only over the region being redrawn: every adjustment is a per-pixel
   * colour operation, so a region of it is exactly that region of the whole,
   * and reading the whole document back from the GPU per adjustment layer
   * per frame was the single largest cost of having one.
   */
  private drawAdjustment(c: CanvasRenderingContext2D, doc: DocState, l: Layer, overlay: StrokeOverlay | null, clipped: Layer[] = [], depth = 0): void {
    const a = l.adjustment;
    const f = a && getFilter(a.filterId);
    if (!f || !a) return;
    const R = intersect(this.region ?? rect(0, 0, doc.width, doc.height), rect(0, 0, doc.width, doc.height));
    if (!R) return;
    const before = c.getImageData(R.x, R.y, R.w, R.h);
    const source = newCanvas(R.w, R.h);
    ctx2d(source).putImageData(before, 0, 0);
    const adjusted = f.apply(source, a.values);
    if (clipped.length) {
      const ac = ctx2d(adjusted);
      ac.save();
      ac.translate(-R.x, -R.y);
      for (const k of clipped) this.drawItem(ac, doc, k, overlay, depth);
      ac.restore();
    }
    let rgb = ctx2d(adjusted).getImageData(0, 0, R.w, R.h);
    if (l.blend !== 'source-over') {
      // Blend opaque RGB, independently from the backdrop's coverage.
      const opaque = new ImageData(new Uint8ClampedArray(before.data), R.w, R.h);
      for (let i = 3; i < opaque.data.length; i += 4) { opaque.data[i] = 255; rgb.data[i] = 255; }
      ctx2d(source).putImageData(opaque, 0, 0);
      ctx2d(adjusted).putImageData(rgb, 0, 0);
      ctx2d(source).globalCompositeOperation = l.blend;
      ctx2d(source).drawImage(adjusted, 0, 0);
      rgb = ctx2d(source).getImageData(0, 0, R.w, R.h);
    }
    let mask: Uint8ClampedArray | null = null;
    const active = overlay?.layerId === l.id && overlay.target === 'mask' ? overlay : null;
    if ((l.mask && l.maskEnabled) || active) {
      const m = newCanvas(R.w, R.h);
      const mc = ctx2d(m);
      mc.translate(-R.x, -R.y);
      if (!active && l.mask && l.scale === 1 && Number.isInteger(l.x) && Number.isInteger(l.y)) {
        // Unscaled, on the pixel grid, no stroke: the body cut by the mask,
        // built for the region only. The same two 1:1 draws `resolve` makes,
        // without first doing them over the whole layer every frame.
        mc.drawImage(l.canvas, l.x, l.y);
        mc.globalCompositeOperation = 'destination-in';
        mc.drawImage(l.mask, l.x, l.y);
      } else {
        const resolved = this.resolve(l, active);
        // resolve multiplies the mask by layer pixels; the virtual body is opaque.
        mc.drawImage(resolved, l.x, l.y, resolved.width * l.scale, resolved.height * l.scale);
      }
      mask = mc.getImageData(0, 0, R.w, R.h).data;
    }
    for (let i = 0; i < before.data.length; i += 4) {
      const k = l.opacity * (mask ? mask[i + 3]! / 255 : 1);
      for (let ch = 0; ch < 3; ch++) before.data[i + ch] += (rgb.data[i + ch]! - before.data[i + ch]!) * k;
    }
    c.putImageData(before, R.x, R.y);
  }

  /**
   * Draw one layer with its style into `c`: the effects under it against the
   * backdrop, the body with the layer's blend and opacity, then whatever part
   * of an outer bevel lies outside the shape.
   *
   * `pixels` is the layer's resolved look (mask applied, live stroke in).
   */
  drawStyled(c: CanvasRenderingContext2D, l: Layer, pixels: HTMLCanvasElement, live: boolean): void {
    const styled = this.styled(l, pixels, live);
    if (!styled || !l.styles) return;
    const s = l.scale * styled.res;
    const X = l.x + styled.ox * s;
    const Y = l.y + styled.oy * s;
    const draw = (fx: FxDraw, W: number, H: number): void => {
      c.save();
      c.globalAlpha = l.opacity * fx.alpha;
      c.globalCompositeOperation = fx.blend;
      c.drawImage(fx.canvas, X, Y, W, H);
      c.restore();
    };
    const W = styled.width * s;
    const H = styled.height * s;
    for (const fx of styled.below) draw(fx, W, H);
    // The body is always full resolution, whatever the effects were drawn at.
    const body = bodySize(styled);
    resizeCanvas(this.bodyScratch, body.w, body.h);
    assembleBody(this.bodyScratch, pixels, styled, l.styles.fillOpacity);
    draw({ canvas: this.bodyScratch, blend: l.blend, alpha: 1 }, body.w * l.scale, body.h * l.scale);
    for (const fx of styled.above) draw(fx, W, H);
  }

  /** The layer's styled frame, computed or cached, without drawing it. */
  peek(l: Layer, pixels: HTMLCanvasElement): StyledLayer | null {
    return styleIsActive(l.styles) ? this.styled(l, pixels, false) : null;
  }

  private styled(l: Layer, pixels: HTMLCanvasElement, live: boolean): StyledLayer | null {
    const e = this.fx.get(l.id);
    const epoch = this.epoch();
    const same = e !== undefined && e.styles === l.styles && e.scale === l.scale;
    if (!live && same && e.canvas === l.canvas && e.mask === l.mask && e.maskEnabled === l.maskEnabled && e.epoch === epoch) {
      return e.result;
    }
    // Mid-stroke and too slow to keep up: show the stroke through the effects
    // computed before it.
    if (live && same && e.result && e.ms > LIVE_FX_BUDGET_MS) return e.result;

    const draft = live || this.fxDraft;
    const t = performance.now();
    const result = renderStyle(pixels, l.styles!, l.scale, draft ? DRAFT_FX_PIXELS : Infinity);
    this.fx.set(l.id, {
      canvas: l.canvas,
      mask: l.mask,
      maskEnabled: l.maskEnabled,
      styles: l.styles,
      scale: l.scale,
      // A draft is never final: the next settled frame recomputes it.
      epoch: draft && result !== null && result.res > 1 ? -1 : live ? -1 : epoch,
      result,
      ms: performance.now() - t,
    });
    return result;
  }

  /** The layer's final pixels: its own, plus any live stroke, minus its mask. */
  private resolve(l: Layer, overlay: StrokeOverlay | null): HTMLCanvasElement {
    const paintingPixels = overlay?.target === 'pixels';
    const paintingMask = overlay?.target === 'mask';
    const hasMask = Boolean(l.mask) && l.maskEnabled;

    if (!overlay && !hasMask) return l.canvas;

    // Start from the layer's pixels, adding a live pixel stroke if there is one.
    let pixels: HTMLCanvasElement = l.canvas;
    if (paintingPixels) {
      resizeCanvas(this.pixelScratch, Math.max(l.canvas.width, overlay!.buffer.width), Math.max(l.canvas.height, overlay!.buffer.height));
      const p = ctx2d(this.pixelScratch);
      p.clearRect(0, 0, this.pixelScratch.width, this.pixelScratch.height);
      p.drawImage(l.canvas, 0, 0);
      p.save();
      p.globalAlpha = overlay!.alpha;
      p.globalCompositeOperation = overlay!.mode;
      p.drawImage(overlay!.buffer, 0, 0);
      p.restore();
      pixels = this.pixelScratch;
    }

    if (!hasMask && !paintingMask) return pixels;

    // Then the mask, again including any live stroke aimed at it.
    let mask: HTMLCanvasElement | null = l.maskEnabled ? l.mask : null;
    if (paintingMask && l.mask) {
      resizeCanvas(this.maskScratch, Math.max(l.mask.width, overlay!.buffer.width), Math.max(l.mask.height, overlay!.buffer.height));
      const m = ctx2d(this.maskScratch);
      m.clearRect(0, 0, this.maskScratch.width, this.maskScratch.height);
      m.drawImage(l.mask, 0, 0);
      m.save();
      m.globalAlpha = overlay!.alpha;
      m.globalCompositeOperation = overlay!.mode;
      m.drawImage(overlay!.buffer, 0, 0);
      m.restore();
      mask = this.maskScratch;
    }
    if (!mask) return pixels;

    // `pixels` may already be pixelScratch, so the masked result needs a
    // surface of its own rather than compositing over the one we read from.
    // The caller draws it before resolving the next layer, so one reused
    // scratch is enough and saves a full allocation per masked layer per frame.
    resizeCanvas(this.maskedScratch, pixels.width, pixels.height);
    const o = ctx2d(this.maskedScratch);
    o.clearRect(0, 0, this.maskedScratch.width, this.maskedScratch.height);
    o.globalCompositeOperation = 'source-over';
    o.drawImage(pixels, 0, 0);
    o.globalCompositeOperation = 'destination-in';
    o.drawImage(mask, 0, 0);
    return this.maskedScratch;
  }
}

/** Document space to a layer's own pixel space. */
export function toLayerSpace(p: { x: number; y: number }, l: Layer): { x: number; y: number } {
  return { x: (p.x - l.x) / l.scale, y: (p.y - l.y) / l.scale };
}
