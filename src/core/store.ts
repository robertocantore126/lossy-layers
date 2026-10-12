import type { BlendMode, CropFrame, DocState, EditTarget, Layer, LayerKind } from './types';
import { copyCanvas, ctx2d, fitScale, newCanvas } from './canvas';
import { Compositor } from './compositor';
import { styleIsActive } from '../effects/style';
import {
  clearLayerSelection,
  maskToLayerSpace,
  Selection,
  type SelectionBounds,
  type SelectionOp,
} from './selection';

/**
 * The largest document the editor will create. Well past anything a browser
 * will composite comfortably, so the dialog warns rather than forbids.
 */
export const MAX_DOC = 16384;

/**
 * Imports larger than this get sampled down. Separate from MAX_DOC because
 * choosing a big canvas is deliberate, whereas dropping a 100-megapixel photo
 * into a collage usually is not.
 */
export const MAX_IMPORT = 8192;

type Listener = () => void;

/**
 * The document and every operation that mutates it.
 *
 * Layer pixels are shared by reference with history snapshots, so anything
 * that writes pixels must call `detach` first. That copy-on-write is what
 * keeps undo to one canvas copy per edit instead of a copy of the whole stack.
 */
export class Store {
  /**
   * The document that is open before anything is loaded: the same 1080 square
   * the New document dialog opens on, so the two agree.
   */
  doc: DocState = { width: 1080, height: 1080, matte: '#000000', layers: [], activeId: null };

  /**
   * The active selection.
   *
   * It lives beside the document rather than inside it: a selection is how you
   * are working, not what you are working on, so it is not saved with a
   * project and a reopened file starts with nothing selected.
   */
  readonly selection = new Selection();

  private nextId = 1;
  /** Renders layer styles for merges and rasterizing; keeps its own cache. */
  private styleRenderer = new Compositor(() => this.pixelsEpoch);
  private listeners = new Set<Listener>();

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(): void {
    for (const fn of this.listeners) fn();
  }

  // ---------------------------------------------------------------- queries

  get layers(): Layer[] {
    return this.doc.layers;
  }

  activeLayer(): Layer | null {
    return this.doc.layers.find((l) => l.id === this.doc.activeId) ?? null;
  }

  activeIndex(): number {
    return this.doc.layers.findIndex((l) => l.id === this.doc.activeId);
  }

  layerById(id: number): Layer | null {
    return this.doc.layers.find((l) => l.id === id) ?? null;
  }

  // ---------------------------------------------------------------- identity

  /*
   * Canvas identity, which is the other half of copy-on-write.
   *
   * `detach` gives a layer a fresh canvas before anything writes to it, so a
   * canvas that has been drawn on is never the same object it was. That makes
   * the *identity* of a layer's canvas an exact record of whether its pixels
   * changed, which is what `revision` turns into a key an expensive consumer of
   * the composite can compare. A downscaled thumbnail cannot do this job: one
   * brush stroke, or a small element nudged, moves no average at all, while
   * always moving the canvas.
   *
   * A WeakMap, because canvases are dropped constantly — every stroke detaches
   * one — and nothing here should be what keeps them alive.
   */
  private canvasIds = new WeakMap<HTMLCanvasElement, number>();
  private nextCanvasId = 1;
  /** Bumped by a write that changed pixels without changing the canvas. */
  private pixelsEpoch = 0;

  private canvasId(c: HTMLCanvasElement | null): number {
    if (!c) return 0;
    let id = this.canvasIds.get(c);
    if (id === undefined) {
      id = this.nextCanvasId++;
      this.canvasIds.set(c, id);
    }
    return id;
  }

  /**
   * Record a write to pixels that kept the canvas they were already in.
   *
   * Only for a canvas the caller already owns privately: a stroke commits into
   * the surface that was detached at pointer-down, and a filter preview writes
   * into the copy it took. Everything else detaches, and a fresh canvas reports
   * itself.
   */
  touchPixels(): void {
    this.pixelsEpoch++;
  }

  /** The count `touchPixels` bumps, for caches keyed on canvas identity. */
  get pixelsVersion(): number {
    return this.pixelsEpoch;
  }

  /** Styles are immutable, so their identity is their revision too. */
  private styleIds = new WeakMap<object, number>();

  private styleId(s: object | null | undefined): number {
    if (!s) return 0;
    let id = this.styleIds.get(s);
    if (id === undefined) {
      id = this.nextCanvasId++;
      this.styleIds.set(s, id);
    }
    return id;
  }

  /**
   * Identity of everything the flattened document is made of, as a string.
   *
   * Exact and cheap: no pixel is read, and two documents that would composite
   * differently cannot share one. Placement and blending are in here as well as
   * pixels, because moving or hiding a layer changes the picture just as surely
   * as drawing on it.
   */
  revision(): string {
    const d = this.doc;
    const parts: (string | number)[] = [d.width, d.height, d.matte, this.pixelsEpoch];
    for (const l of d.layers) {
      parts.push(
        l.id,
        this.canvasId(l.canvas),
        this.canvasId(l.mask),
        l.maskEnabled ? 1 : 0,
        l.visible ? 1 : 0,
        l.opacity,
        l.blend,
        l.x,
        l.y,
        l.scale,
        this.styleId(l.styles),
      );
    }
    return parts.join('|');
  }

  // ---------------------------------------------------------------- mutation

  /** Give a layer its own pixels so existing history snapshots stay valid. */
  detach(layer: Layer): void {
    layer.canvas = copyCanvas(layer.canvas);
  }

  /** The same copy-on-write rule, for the mask. */
  detachMask(layer: Layer): void {
    if (layer.mask) layer.mask = copyCanvas(layer.mask);
  }

  /** Copy-on-write whichever surface a tool is about to draw into. */
  detachTarget(layer: Layer, target: EditTarget): void {
    if (target === 'mask') this.detachMask(layer);
    else this.detach(layer);
  }

  /** The canvas a tool should draw into, or null if the mask is missing. */
  surface(layer: Layer, target: EditTarget): HTMLCanvasElement | null {
    return target === 'mask' ? layer.mask : layer.canvas;
  }

  makeLayer(canvas: HTMLCanvasElement, name: string, kind: LayerKind = 'paint'): Layer {
    return {
      id: this.nextId++,
      name,
      canvas,
      mask: null,
      maskEnabled: true,
      x: 0,
      y: 0,
      scale: 1,
      visible: true,
      opacity: 1,
      blend: 'source-over',
      kind,
    };
  }

  /** Keeps ids unique after a project load hands us layers made elsewhere. */
  reserveIds(usedMax: number): void {
    this.nextId = Math.max(this.nextId, usedMax + 1);
  }

  /**
   * A new paint layer allocates nothing.
   *
   * At a 3000 square document a full buffer is 36 MB, so a handful of empty
   * layers would cost more than the artwork. The canvas is grown to document
   * size by `materialize` the first time something actually draws on it,
   * which is also how Photoshop behaves from the user's side: an empty layer
   * is free.
   */
  addPaintLayer(): Layer {
    const l = this.makeLayer(newCanvas(1, 1), `Layer ${this.nextId}`, 'paint');
    this.doc.layers.push(l);
    this.doc.activeId = l.id;
    this.emit();
    return l;
  }

  /**
   * Grow an unallocated paint layer to document size, preserving anything on
   * it. Image layers are left alone: their canvas is deliberately their own
   * natural size, which is what keeps a collage of small elements cheap.
   */
  materialize(layer: Layer): void {
    if (layer.kind !== 'paint') return;
    if (layer.canvas.width >= this.doc.width && layer.canvas.height >= this.doc.height) return;
    const grown = newCanvas(this.doc.width, this.doc.height);
    ctx2d(grown).drawImage(layer.canvas, 0, 0);
    layer.canvas = grown;
    if (layer.mask) {
      const mask = newCanvas(this.doc.width, this.doc.height);
      const mc = ctx2d(mask);
      mc.fillStyle = '#ffffff';
      mc.fillRect(0, 0, mask.width, mask.height);
      mc.globalCompositeOperation = 'copy';
      mc.drawImage(layer.mask, 0, 0);
      layer.mask = mask;
    }
  }

  /** Start a fresh document, discarding everything currently open. */
  newDocument(width: number, height: number, matte: string, fill: string | null): void {
    // A selection is document-space pixels, so it cannot survive the document
    // it was measured against.
    this.selection.clear();
    this.doc = {
      width: Math.max(1, Math.min(MAX_DOC, Math.round(width))),
      height: Math.max(1, Math.min(MAX_DOC, Math.round(height))),
      matte,
      layers: [],
      activeId: null,
    };
    const bg = this.makeLayer(newCanvas(1, 1), 'Background', 'paint');
    this.doc.layers.push(bg);
    this.doc.activeId = bg.id;
    if (fill) {
      // A filled background has real pixels, so it has to exist for real.
      this.materialize(bg);
      const c = ctx2d(bg.canvas);
      c.fillStyle = fill;
      c.fillRect(0, 0, bg.canvas.width, bg.canvas.height);
    }
    this.emit();
  }

  /**
   * Import an image as its own layer. The first image also sets the document
   * size, and a crop moves them on purpose, which is the one other place.
   */
  /**
   * Redefine the frame the document is seen through, which is what a crop is.
   *
   * Only the frame moves. Every layer keeps its own pixels and its own natural
   * size and is translated with the picture, so cropping to one corner of a
   * collage leaves the rest of the stack exactly where it sat in the picture.
   *
   * Nothing is trimmed, which is the one place this deliberately differs from
   * Photoshop's crop tool: pixels outside the new frame stop being shown rather
   * than being destroyed, so cropping back out brings them back and a crop
   * costs no snapshot of any canvas to undo. A frame that reaches past the old
   * edges is the same operation with a negative origin, which is what makes
   * dragging a handle outward add canvas.
   *
   * Caller pushes history first, as every other mutation does.
   */
  cropDocument(rect: CropFrame): void {
    const width = Math.max(1, Math.min(MAX_DOC, Math.round(rect.width)));
    const height = Math.max(1, Math.min(MAX_DOC, Math.round(rect.height)));
    const dx = Math.round(rect.x);
    const dy = Math.round(rect.y);
    if (width === this.doc.width && height === this.doc.height && dx === 0 && dy === 0) return;

    this.doc.width = width;
    this.doc.height = height;
    for (const l of this.doc.layers) {
      l.x -= dx;
      l.y -= dy;
    }
    if (this.doc.annotations) this.doc.annotations = this.doc.annotations.map(a => ({ ...a, x: a.x - dx, y: a.y - dy }));

    // A selection is document-space pixels like everything else, so it travels
    // with the frame instead of being thrown away. What falls outside is gone,
    // exactly as it would be had it been drawn after the crop.
    const selection = this.selection.mask;
    if (selection) {
      const next = newCanvas(width, height);
      ctx2d(next).drawImage(selection, -dx, -dy);
      this.selection.restore(next);
    }
    this.emit();
  }

  addImageLayer(img: CanvasImageSource, natW: number, natH: number, name: string): Layer {
    if (this.doc.layers.length === 0) {
      let dw = natW;
      let dh = natH;
      if (Math.max(dw, dh) > MAX_IMPORT) {
        const r = MAX_IMPORT / Math.max(dw, dh);
        dw = Math.round(dw * r);
        dh = Math.round(dh * r);
      }
      this.doc.width = dw;
      this.doc.height = dh;
    }

    let cw = natW;
    let ch = natH;
    if (Math.max(cw, ch) > MAX_IMPORT) {
      const r = MAX_IMPORT / Math.max(cw, ch);
      cw = Math.round(cw * r);
      ch = Math.round(ch * r);
    }

    const canvas = newCanvas(cw, ch);
    const c = ctx2d(canvas);
    c.imageSmoothingQuality = 'high';
    c.drawImage(img, 0, 0, cw, ch);

    const l = this.makeLayer(canvas, name, 'image');
    l.scale = fitScale(cw, ch, this.doc.width, this.doc.height);
    this.centre(l);

    this.doc.layers.push(l);
    this.doc.activeId = l.id;
    this.emit();
    return l;
  }

  centre(l: Layer): void {
    l.x = Math.round((this.doc.width - l.canvas.width * l.scale) / 2);
    l.y = Math.round((this.doc.height - l.canvas.height * l.scale) / 2);
  }

  fitToCanvas(l: Layer): void {
    l.scale = Math.min(this.doc.width / l.canvas.width, this.doc.height / l.canvas.height);
    this.centre(l);
  }

  duplicateActive(): Layer | null {
    const l = this.activeLayer();
    if (!l) return null;
    const d = this.makeLayer(copyCanvas(l.canvas), `${l.name} copy`, l.kind);
    d.x = l.x;
    d.y = l.y;
    d.scale = l.scale;
    d.opacity = l.opacity;
    d.blend = l.blend;
    d.mask = l.mask ? copyCanvas(l.mask) : null;
    d.maskEnabled = l.maskEnabled;
    // Shared, not copied: a style is never mutated in place.
    d.styles = l.styles ?? null;
    this.doc.layers.splice(this.activeIndex() + 1, 0, d);
    this.doc.activeId = d.id;
    this.emit();
    return d;
  }

  deleteActive(): void {
    const i = this.activeIndex();
    if (i < 0) return;
    this.doc.layers.splice(i, 1);
    this.doc.activeId = this.doc.layers.length ? this.doc.layers[Math.max(0, i - 1)]!.id : null;
    this.emit();
  }

  /** `dir` is +1 toward the top of the stack. */
  moveActive(dir: 1 | -1): void {
    const i = this.activeIndex();
    const j = i + dir;
    if (i < 0 || j < 0 || j >= this.doc.layers.length) return;
    const t = this.doc.layers[i]!;
    this.doc.layers[i] = this.doc.layers[j]!;
    this.doc.layers[j] = t;
    this.emit();
  }

  /** Drop a layer at an absolute position in the stack, for drag reordering. */
  moveLayerTo(id: number, index: number): boolean {
    const from = this.doc.layers.findIndex((l) => l.id === id);
    if (from < 0) return false;
    const to = Math.max(0, Math.min(this.doc.layers.length - 1, Math.round(index)));
    if (from === to) return false;
    const [moved] = this.doc.layers.splice(from, 1);
    this.doc.layers.splice(to, 0, moved!);
    this.emit();
    return true;
  }

  mergeDown(): void {
    const i = this.activeIndex();
    if (i < 1) return;
    const top = this.doc.layers[i]!;
    const bottom = this.doc.layers[i - 1]!;

    // Merge in document space, then hand the result back as a full-size layer.
    const merged = newCanvas(this.doc.width, this.doc.height);
    const c = ctx2d(merged);
    for (const l of [bottom, top]) {
      if (!l.visible) continue;
      c.save();
      c.globalAlpha = l.opacity;
      c.globalCompositeOperation = l.blend;
      // Masks have to be honoured here, or merging would resurrect pixels the
      // mask was hiding.
      const pixels = this.maskedPixels(l);
      if (styleIsActive(l.styles)) {
        // Effects are part of how the layer looks, so merging bakes them in.
        c.restore();
        this.styleRenderer.drawStyled(c, l, pixels, false);
        continue;
      }
      c.drawImage(pixels, l.x, l.y, l.canvas.width * l.scale, l.canvas.height * l.scale);
      c.restore();
    }

    const out = this.makeLayer(merged, bottom.name, 'paint');
    this.doc.layers.splice(i - 1, 2, out);
    this.doc.activeId = out.id;
    this.emit();
  }

  // -------------------------------------------------------------- masks

  /** The layer's pixels with its mask applied, as a standalone canvas. */
  maskedPixels(l: Layer): HTMLCanvasElement {
    if (!l.mask || !l.maskEnabled) return l.canvas;
    const out = copyCanvas(l.canvas);
    const c = ctx2d(out);
    c.globalCompositeOperation = 'destination-in';
    c.drawImage(l.mask, 0, 0);
    return out;
  }

  /** A new mask starts fully opaque, so adding one changes nothing on screen. */
  addMask(l: Layer): void {
    if (l.mask) return;
    const m = newCanvas(l.canvas.width, l.canvas.height);
    const c = ctx2d(m);
    c.fillStyle = '#ffffff';
    c.fillRect(0, 0, m.width, m.height);
    l.mask = m;
    l.maskEnabled = true;
    this.emit();
  }

  removeMask(l: Layer): void {
    l.mask = null;
    this.emit();
  }

  toggleMask(l: Layer): void {
    l.maskEnabled = !l.maskEnabled;
    this.emit();
  }

  /** Swap hidden for shown. The fastest way to flip a blend you painted backwards. */
  invertMask(l: Layer): void {
    if (!l.mask) return;
    this.detachMask(l);
    const m = l.mask!;
    const c = ctx2d(m);
    const img = c.getImageData(0, 0, m.width, m.height);
    const d = img.data;
    for (let i = 3; i < d.length; i += 4) d[i] = 255 - d[i]!;
    c.putImageData(img, 0, 0);
    this.emit();
  }

  /** Bake the mask into the pixels and drop it. */
  applyMask(l: Layer): void {
    if (!l.mask) return;
    const flattened = this.maskedPixels(l);
    l.canvas = flattened === l.canvas ? copyCanvas(l.canvas) : flattened;
    l.mask = null;
    this.emit();
  }

  fillMask(l: Layer, white: boolean): void {
    if (!l.mask) return;
    this.detachMask(l);
    const c = ctx2d(l.mask!);
    c.save();
    c.globalCompositeOperation = white ? 'source-over' : 'destination-out';
    c.fillStyle = '#ffffff';
    c.fillRect(0, 0, l.mask!.width, l.mask!.height);
    c.restore();
    this.emit();
  }

  /**
   * Bake a layer's style into its pixels and drop the style.
   *
   * The result is an image layer over the union of the layer and its effects'
   * reach, so a shadow falling past the document edge is kept, not clipped.
   * Effect blend modes are applied against transparency, as Photoshop's
   * "Rasterize Layer Style" does.
   */
  rasterizeStyle(l: Layer): void {
    if (!styleIsActive(l.styles)) {
      l.styles = null;
      this.emit();
      return;
    }
    const pixels = this.maskedPixels(l);
    const styled = this.styleRenderer.peek(l, pixels);
    if (!styled) {
      l.styles = null;
      this.emit();
      return;
    }
    const x0 = Math.floor(l.x + styled.ox * l.scale);
    const y0 = Math.floor(l.y + styled.oy * l.scale);
    const w = Math.ceil(styled.width * l.scale) + 1;
    const h = Math.ceil(styled.height * l.scale) + 1;
    const out = newCanvas(w, h);
    const c = ctx2d(out);
    c.translate(-x0, -y0);
    this.styleRenderer.drawStyled(c, { ...l, opacity: 1, blend: 'source-over' }, pixels, false);
    l.canvas = out;
    l.mask = null;
    l.x = x0;
    l.y = y0;
    l.scale = 1;
    l.kind = 'image';
    l.styles = null;
    this.emit();
  }

  setBlend(l: Layer, blend: BlendMode): void {
    l.blend = blend;
    this.emit();
  }

  select(id: number): void {
    this.doc.activeId = id;
    this.emit();
  }

  /** Replace the whole document, as a project load does. */
  load(doc: DocState): void {
    this.selection.clear();
    this.doc = doc;
    this.reserveIds(doc.layers.reduce((m, l) => Math.max(m, l.id), 0));
    this.emit();
  }

  // -------------------------------------------------------------- selection

  /*
   * Selection changes deliberately do not `emit`.
   *
   * The layer panel renders from a store subscription and its render asks for a
   * fresh render, which means a full re-encode of the document. Re-encoding on
   * every mouse move during a hover preview would be absurd, so a selection is
   * its own cheap channel: the version bumps and whoever draws the canvas
   * chrome redraws it. The operations below that really do change layers do
   * emit, and say so.
   */

  /** Fold a mask into the selection, in document space. */
  setSelection(source: HTMLCanvasElement, op: SelectionOp): void {
    this.selection.apply(source, op, this.doc);
  }

  clearSelection(): void {
    this.selection.clear();
  }

  invertSelection(): void {
    this.selection.invert(this.doc);
  }

  featherSelection(radius: number): void {
    this.selection.feather(radius, this.doc);
  }

  selectionBounds(): SelectionBounds | null {
    return this.selection.bounds();
  }

  /**
   * Turn the selection into the layer's mask.
   *
   * A mask is sized to its layer, so this is the one place the two spaces meet:
   * the selection is a document-space rectangle and the layer may be a small
   * image sitting somewhere inside it.
   *
   * An existing mask is replaced rather than merged with. "Mask this selection"
   * has to mean the same thing whether or not the layer has been masked before,
   * and merging would make the result depend on history nobody can see.
   */
  selectionToMask(layer: Layer): boolean {
    const sel = this.selection.mask;
    if (!sel) return false;
    this.materialize(layer);
    layer.mask = maskToLayerSpace(sel, layer, this.doc);
    layer.maskEnabled = true;
    this.emit();
    return true;
  }

  /** Take the selected pixels out of a layer, into its own history step. */
  cutSelection(layer: Layer): boolean {
    const sel = this.selection.mask;
    if (!sel) return false;
    this.materialize(layer);
    this.detach(layer);
    clearLayerSelection(layer, sel, this.doc);
    this.emit();
    return true;
  }
}
