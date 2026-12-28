import { inverseOf, placementOf } from './transform';
import { clamp, copyCanvas, ctx2d, newCanvas } from './canvas';
import type { Layer, Size } from './types';
import { TiledSurface } from './tiles/surface';
import { canvasSurface, combineSurfaces, featherSurface, invertSurface, shapeSurface, surfaceBounds, thresholdSurface, tiledSelection, type MaskShape } from './selectionTiles';

/**
 * How an incoming mask merges with what is already selected.
 *
 * `replace` is the plain gesture; the other three are what the Shift and Alt
 * keys turn it into, and they are exactly the four canvas composite
 * operations, which is why the whole merge is one `drawImage`.
 */
export type SelectionOp = 'replace' | 'add' | 'subtract' | 'intersect';

export interface SelectionBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Longest side of the copy a bounding box is measured from.
 *
 * `bounds` only ever answers "roughly where, and is there anything at all" for
 * the panel buttons, and a full-resolution readback of a 3000 square mask is
 * 36 MB of pixels for a rectangle. Downscaling first with smoothing on keeps
 * thin selections visible and turns the measurement into a 512 square scan.
 */
const BOUNDS_CAP = 512;

/**
 * The active selection: a document-space alpha mask, opaque where selected.
 *
 * There is no rectangle or lasso stored, only the pixels it produced. That is
 * what lets a SAM result, a box, a lasso and a hand-edited edge all be the
 * same kind of thing, and it is what the marching-ants renderer reads.
 *
 * A selection with no mask means nothing is selected, which is *not* the same
 * as everything being selected: operations that need a subject (Mask from
 * selection, Cut) simply have nothing to do. The one place the difference
 * shows is `intersect` with nothing selected, which keeps the incoming mask,
 * because intersecting against "all" is the identity people expect there.
 *
 * Writing always goes through a fresh canvas, so history snapshots that share
 * the old one by reference stay valid — the same copy-on-write rule the layer
 * stack runs on.
 */
export class Selection {
  private canvas: HTMLCanvasElement | null = null;
  /**
   * Tiled mode (`tiledSelection`): the mask as tiles, the last settled state.
   * Tile operations are asynchronous; they run in order on `chain`, each from
   * the state the previous one produced, and `pending` counts those not done.
   */
  private tiles: TiledSurface | null = null;
  private chain: Promise<TiledSurface | null> = Promise.resolve(null);
  private pending = 0;
  private tileGen = 0;
  private listeners = new Set<() => void>();
  private rev = 0;
  private measuredRev = -1;
  private measuredBounds: SelectionBounds | null = null;

  /**
   * The mask itself, when it is one canvas. Treat it as read-only; mutate
   * through the methods here. Null in tiled mode: test `empty` for "is there
   * a selection", and read `surface` / `ready()` for the tiles.
   */
  get mask(): HTMLCanvasElement | null {
    return this.canvas;
  }

  /** The settled tiled mask, in tiled mode. */
  get surface(): TiledSurface | null {
    return this.tiles;
  }

  /** Whether the selection is kept as tiles (or is becoming tiles). */
  get tiled(): boolean {
    return this.tiles !== null || this.pending > 0;
  }

  /** The tiled mask once every queued operation has finished. */
  ready(): Promise<TiledSurface | null> {
    return this.chain;
  }

  /** Called when a tile operation settles, so outlines and enabled states can update. */
  onSettled(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Bumped on every change, so outlines and overlays can invalidate caches. */
  get version(): number {
    return this.rev;
  }

  get empty(): boolean {
    return this.canvas === null && this.tiles === null && this.pending === 0;
  }

  private bump(): void {
    this.rev++;
  }

  /** Run a tile operation after the ones already queued. */
  private enqueue(op: (current: TiledSurface | null) => Promise<TiledSurface | null>): void {
    const gen = this.tileGen;
    this.pending++;
    this.canvas = null;
    this.chain = this.chain.then((cur) => (this.tileGen === gen ? op(cur) : null)).then(
      (next) => { if (this.tileGen !== gen) return null; this.tiles = next && next.tiles.size ? next : null; return this.tiles; },
      (error) => { if (this.tileGen !== gen) return null; console.error('selection tile operation failed', error); return this.tiles; },
    ).finally(() => { if (this.tileGen !== gen) return; this.pending--; if (this.pending === 0) this.settleToCanvas(); this.bump(); for (const fn of this.listeners) fn(); });
    this.bump();
  }

  /** The document size the last operation was given, for `settleToCanvas`. */
  private lastDoc: Size | null = null;
  /**
   * On a document whose selection is one canvas, tiles that settled become
   * that canvas. Tiles arrive from the AI and flood tools and from undoing to
   * a tiled state; left as tiles, every command took the tiled road a marquee
   * selection never takes (Copy refused moved, scaled or untiled layers with
   * "not available yet above 16384 px"). A selection follows the same rules
   * whichever tool made it. Only once nothing is queued, so no later
   * operation can be overtaken; tiles not readable yet stay tiles.
   */
  private settleToCanvas(): void {
    const doc = this.lastDoc, t = this.tiles;
    if (!doc || !t || tiledSelection(doc) || Math.max(t.width, t.height) > 16384) return;
    for (const tile of t.tiles.values()) if (tile.pending || (!tile.hot && tile.solid === undefined)) return;
    this.canvas = copyCanvas(t.materialize());
    this.tiles = null;
  }

  /** Tiled mode: replace the tiles with `fn` of them, after the queued operations. */
  reshape(fn: (current: TiledSurface) => Promise<TiledSurface | null>): void {
    if (!this.tiled) return;
    this.enqueue(async (current) => current ? fn(current) : null);
  }

  clear(): void {
    if (this.empty) return;
    if (this.tiled) { this.enqueue(async () => null); return; }
    this.canvas = null;
    this.bump();
  }

  /** What `restore` takes back: a canvas, the tiles (settled or still coming), or nothing. */
  snapshot(): SelectionSnapshot {
    return this.tiled ? { tiles: this.chain } : this.canvas;
  }

  /**
   * Put a previous mask back, as an undo does.
   *
   * The canvas is adopted rather than copied: history snapshots share pixels
   * by reference throughout, and every write here goes through a fresh canvas
   * so an adopted one can never be scribbled on afterwards. Tiles are
   * immutable, so a tiled snapshot is adopted the same way.
   */
  restore(mask: SelectionSnapshot): void {
    if (mask && !(mask instanceof HTMLCanvasElement)) { const tiles = mask.tiles; this.enqueue(() => tiles); return; }
    if (this.tiled) {
      this.tileGen++;
      this.tiles = null;
      this.pending = 0;
      this.chain = Promise.resolve(null);
    }
    this.canvas = mask;
    this.bump();
  }

  /**
   * Fold `source` into the selection.
   *
   * `source` may be any size — a SAM candidate comes back at model
   * resolution — so it is drawn scaled into a document-sized canvas first.
   * In tiled mode it is drawn into tiles instead, and may already be tiles.
   */
  apply(source: HTMLCanvasElement | TiledSurface | MaskShape, op: SelectionOp, doc: Size, opts: { hardEdge?: boolean; feather?: number } = {}): void {
    this.lastDoc = { width: doc.width, height: doc.height };
    // While tiles are still in flight (or still held), a canvas joins the
    // queue too: applied beside them it was overwritten when they settled.
    if (tiledSelection(doc) || !(source instanceof HTMLCanvasElement) || this.tiled) {
      const old = this.canvas;
      this.enqueue(async (current) => {
        let incoming = source instanceof TiledSurface ? source
          : source instanceof HTMLCanvasElement ? await canvasSurface(source, doc) : await shapeSurface(source, doc);
        if (opts.hardEdge) incoming = await thresholdSurface(incoming);
        if (opts.feather && opts.feather > 0) incoming = await featherSurface(incoming, opts.feather);
        const base = current ?? (old ? await canvasSurface(old, doc) : null);
        if (!base) return op === 'subtract' ? null : incoming;
        return combineSurfaces(base, incoming, op);
      });
      return;
    }
    if (!this.canvas) {
      // Nothing is selected, so there is no existing mask to add to, subtract
      // from or intersect with. Everything but subtraction lands on the
      // incoming mask unchanged; subtracting from everything is the one case
      // that has to come back still empty.
      if (op === 'subtract') return;
      this.canvas = fit(source, doc);
      this.bump();
      return;
    }

    const next = copyCanvas(this.canvas);
    const c = ctx2d(next);
    c.save();
    c.globalCompositeOperation =
      op === 'replace' ? 'copy'
        : op === 'add' ? 'source-over'
          : op === 'subtract' ? 'destination-out'
            : 'destination-in';
    c.globalAlpha = 1;
    // `copy` ignores the existing canvas entirely, so a replace never needs a
    // separate clear; the other three read what is already there.
    c.drawImage(fit(source, doc), 0, 0);
    c.restore();
    this.canvas = next;
    this.bump();
  }

  /** Swap selected for unselected, within the document rectangle. */
  invert(doc: Size): void {
    this.lastDoc = { width: doc.width, height: doc.height };
    if (this.tiled) { this.enqueue(async (current) => current ? invertSurface(current) : null); return; }
    if (!this.canvas) return;
    const next = newCanvas(doc.width, doc.height);
    const c = ctx2d(next);
    c.fillStyle = '#ffffff';
    c.fillRect(0, 0, next.width, next.height);
    // Subtracting the old mask from a full rectangle leaves its complement,
    // and doing it this way keeps a soft edge soft.
    c.globalCompositeOperation = 'destination-out';
    c.drawImage(this.canvas, 0, 0);
    this.canvas = next;
    this.bump();
  }

  /** Soften every edge by `radius` document pixels. */
  feather(radius: number, doc: Size): void {
    if (radius <= 0) return;
    this.lastDoc = { width: doc.width, height: doc.height };
    if (this.tiled) { this.enqueue(async (current) => current ? featherSurface(current, radius) : null); return; }
    if (!this.canvas) return;
    this.canvas = blurMask(this.canvas, radius, doc);
    this.bump();
  }

  /** Where the selected pixels are, or null if there are none. */
  bounds(): SelectionBounds | null {
    if (this.measuredRev === this.rev) return this.measuredBounds;
    this.measuredRev = this.rev;
    this.measuredBounds = this.canvas ? measure(this.canvas) : this.tiles ? surfaceBounds(this.tiles) : null;
    return this.measuredBounds;
  }
}

export type SelectionSnapshot = HTMLCanvasElement | { tiles: Promise<TiledSurface | null> } | null;

/**
 * A rectangle or lasso as the selection tools hand it over: a document-sized
 * canvas, or in tiled mode the shape itself, rasterized tile by tile.
 */
export type MaskSource = HTMLCanvasElement | MaskShape;

/** `source` drawn scaled to document size, as a canvas of its own. */
function fit(source: HTMLCanvasElement, doc: Size): HTMLCanvasElement {
  if (source.width === doc.width && source.height === doc.height) return copyCanvas(source);
  const out = newCanvas(doc.width, doc.height);
  const c = ctx2d(out);
  c.imageSmoothingQuality = 'high';
  c.drawImage(source, 0, 0, out.width, out.height);
  return out;
}

/** A rectangle of a document, white on transparent. */
export function maskFromRect(x: number, y: number, width: number, height: number, doc: Size): MaskSource {
  if (tiledSelection(doc)) return { kind: 'rect', x, y, width, height };
  const out = newCanvas(doc.width, doc.height);
  const c = ctx2d(out);
  c.fillStyle = '#ffffff';
  c.fillRect(x, y, width, height);
  return out;
}

/** A closed lasso, as `[x0, y0, x1, y1, …]`, white on transparent. */
export function maskFromPolygon(points: readonly number[], doc: Size): MaskSource {
  if (tiledSelection(doc)) return { kind: 'polygon', points: [...points] };
  const out = newCanvas(doc.width, doc.height);
  const c = ctx2d(out);
  if (points.length < 6) return out;
  c.fillStyle = '#ffffff';
  c.beginPath();
  c.moveTo(points[0]!, points[1]!);
  for (let i = 2; i < points.length - 1; i += 2) c.lineTo(points[i]!, points[i + 1]!);
  c.closePath();
  // A lasso can cross itself, and even-odd is what people expect the
  // overlap to do when it does.
  c.fill('evenodd');
  return out;
}

/**
 * `src` blurred by `radius`, as a new canvas.
 *
 * The blur runs off the edge of a canvas as if nothing were beyond it, so a
 * feather on a selection that reaches the document border softens that border
 * too. Photoshop feathers a selection without moving its boundary; this moves
 * it by roughly one radius, which is the honest cost of doing it in one pass
 * rather than solving for the true offset.
 */
export function blurMask(src: HTMLCanvasElement, radius: number, doc: Size): HTMLCanvasElement {
  const base = fit(src, doc);
  const out = newCanvas(doc.width, doc.height);
  const c = ctx2d(out);
  c.filter = `blur(${Math.max(0, radius)}px)`;
  c.drawImage(base, 0, 0);
  return out;
}

/**
 * A document-space selection expressed in a layer's own pixel space.
 *
 * A layer is placed by `x`, `y` and `scale`, and this is the inverse of that
 * placement, so the single transform here is what keeps a selection landing on
 * the right pixels of a scaled, offset image layer rather than on whatever
 * happens to sit at the same coordinates in the stack.
 */
export function maskToLayerSpace(sel: HTMLCanvasElement, layer: Layer, doc: Size): HTMLCanvasElement {
  const out = newCanvas(layer.canvas.width, layer.canvas.height);
  const c = ctx2d(out);
  c.imageSmoothingQuality = 'high';
  setDocToLayer(c, layer);
  c.drawImage(sel, 0, 0, doc.width, doc.height);
  return out;
}

/**
 * Take the selected pixels out of a layer.
 *
 * Caller detaches first, exactly as the paint tools do. `destination-out`
 * means a feathered selection takes a proportional bite rather than a hard
 * one, which is the whole point of feathering.
 */
export function clearLayerSelection(layer: Layer, sel: HTMLCanvasElement, doc: Size): void {
  const c = ctx2d(layer.canvas);
  c.save();
  setDocToLayer(c, layer);
  c.globalCompositeOperation = 'destination-out';
  c.drawImage(sel, 0, 0, doc.width, doc.height);
  c.restore();
}

/** Document coordinates to a layer's pixel grid, as a context transform. */
function setDocToLayer(c: CanvasRenderingContext2D, layer: Layer): void {
  const m = inverseOf(placementOf(layer));
  if (!m) { c.setTransform(1, 0, 0, 1, 0, 0); return; }
  c.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
}

/**
 * The tight box around everything non-transparent, or null if there is none.
 *
 * Measured from a capped copy; see `BOUNDS_CAP` for why that is enough.
 */
function measure(src: HTMLCanvasElement): SelectionBounds | null {
  const r = Math.min(1, BOUNDS_CAP / Math.max(src.width, src.height));
  const w = Math.max(1, Math.round(src.width * r));
  const h = Math.max(1, Math.round(src.height * r));
  const small = newCanvas(w, h);
  const c = ctx2d(small);
  c.drawImage(src, 0, 0, w, h);
  const d = c.getImageData(0, 0, w, h).data;

  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Any alpha at all counts: a box that clips a soft edge is a box a
      // future crop would cut, and the 512 sample already rounds outward (B12).
      if (d[(y * w + x) * 4 + 3] === 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;

  // Grow back to document pixels, rounding outward so the box never clips a
  // sliver of what the downscale found.
  const s = 1 / r;
  const x0 = Math.floor(minX * s);
  const y0 = Math.floor(minY * s);
  return {
    x: x0,
    y: y0,
    width: clamp(Math.ceil((maxX + 1) * s) - x0, 0, src.width - x0),
    height: clamp(Math.ceil((maxY + 1) * s) - y0, 0, src.height - y0),
  };
}
