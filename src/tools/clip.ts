import { ctx2d, newCanvas, resizeCanvas } from '../core/canvas';
import { flag } from '../core/flags';
import { intersect, rect } from '../core/rect';
import { maskToLayerSpace } from '../core/selection';
import { maskTile, type DocSelection } from '../core/selectionTiles';
import { TILE, type TiledSurface } from '../core/tiles/surface';
import type { Store } from '../core/store';
import type { Layer } from '../core/types';

/**
 * The selection in a layer's own pixel grid, for tools that paint: with a
 * selection active, paint lands inside it only (soft edges included), as in
 * every editor. Null when nothing is selected.
 *
 * Taken once at pointer-down, because the stroke is one gesture against the
 * selection as it was when it began.
 *
 * A layer no canvas can hold cannot pay a layer-sized mask canvas, so there it
 * is a `LayerClip` instead: the mask read one 256² tile at a time, as painting
 * needs it. Above 16384 px that is the only form; `tileClip` forces it on
 * smaller documents too, so a test can compare the two paths byte for byte.
 */
export function selectionClip(store: Store, layer: Layer): HTMLCanvasElement | LayerClip | null {
  if (store.selection.empty) return null;
  const surface = layer.surface;
  if (surface && (store.selection.tiled || Math.max(surface.width, surface.height) > 16384 || flag('tileClip'))) {
    return new MaskTileClip(store, layer);
  }
  const sel = store.selection.mask;
  return sel ? maskToLayerSpace(sel, layer, store.doc) : null;
}

/**
 * The clip for a tool that can only work from one layer-space canvas (flood
 * fill, gradient, retouch): the tile form is refused by name rather than
 * silently painting outside the selection.
 */
export function canvasSelectionClip(store: Store, layer: Layer): HTMLCanvasElement | null {
  const clip = selectionClip(store, layer);
  if (!isLayerClip(clip)) return clip;
  // `tileClip` exercises the tile form on documents that could also hold one
  // canvas; it must not take that canvas away from a tool that has no tile
  // form. Only a tiled selection, or a layer no canvas can hold, has no other
  // form left.
  const mask = store.selection.mask;
  const width = layer.surface?.width ?? store.doc.width, height = layer.surface?.height ?? store.doc.height;
  if (mask && !store.selection.tiled && Math.max(width, height) <= 16384) return maskToLayerSpace(mask, layer, store.doc);
  throw new SelectionClipUnavailable();
}

/** Thrown when a layer-sized clip cannot exist and the tool has no tile form. */
export class SelectionClipUnavailable extends Error {
  constructor() { super('Painting inside a selection is not available yet on documents above 16384 px.'); }
}

/** Whether `clip` is the tile mask rather than one canvas. */
export function isLayerClip(clip: HTMLCanvasElement | LayerClip | null): clip is LayerClip {
  return !!clip && !(clip instanceof HTMLCanvasElement);
}

/**
 * The selection as mask tiles, for a layer no canvas can hold.
 *
 * `region` is the whole interface, and it must stay synchronous: the tools ask
 * for the mask of the buffer they are about to clip, inside the frame. The
 * tiles behind it are computed once, with `maskTile`, and cached; a tile that is
 * not there yet reads as **nothing selected**, so a stroke can never paint
 * outside the selection while it waits, and `onReady` asks for the frame again
 * once it arrives.
 */
export interface LayerClip {
  /** The selection over a layer-space rect, 1:1. Tiles not loaded yet read as unselected. */
  region(x: number, y: number, w: number, h: number): HTMLCanvasElement;
  /** Ask for the mask tiles `area` needs; `onReady` runs whenever any of them arrive. */
  prefetch(area: { x: number; y: number; w: number; h: number }, onReady?: () => void): void;
  /** Every mask tile `area` needs is cached. */
  ready(area: { x: number; y: number; w: number; h: number }): Promise<void>;
}

/**
 * Mask tiles for one gesture.
 *
 * The selection is snapshotted at construction — the promise of the settled
 * tiles in tiled mode, the canvas itself otherwise — so nothing done to the
 * selection during the stroke changes the mask underneath it, which is the rule
 * the canvas clip has always followed.
 *
 * The cache is bounded: a stroke across a huge layer touches thousands of
 * tiles, and the ones the stroke has left behind are not worth 256 KB each.
 * Dropping one is safe — it reads as unselected until it is computed again,
 * and `prefetch` recomputes it when the stroke comes back.
 */
class MaskTileClip implements LayerClip {
  private static readonly MAX_TILES = 256;
  private readonly cache = new Map<number, HTMLCanvasElement>();
  private readonly loading = new Map<number, Promise<void>>();
  private readonly mask: HTMLCanvasElement | Promise<TiledSurface | null>;
  private readonly cols: number;
  private readonly rows: number;

  constructor(private readonly store: Store, private readonly layer: Layer) {
    const selection = store.selection;
    this.mask = selection.tiled ? selection.ready() : (selection.mask ?? Promise.resolve(null));
    const surface = layer.surface;
    this.cols = Math.ceil((surface?.width ?? store.doc.width) / TILE);
    this.rows = Math.ceil((surface?.height ?? store.doc.height) / TILE);
  }

  /** The selection as `maskTile` wants it, fixed at pointer-down. */
  private async selection(): Promise<DocSelection | null> {
    const mask = await this.mask;
    return mask ? { mask, layer: this.layer, doc: this.store.doc } : null;
  }

  private key(tx: number, ty: number): number { return ty * this.cols + tx; }

  private *span(area: { x: number; y: number; w: number; h: number }): Generator<[number, number]> {
    const inner = intersect(rect(Math.floor(area.x), Math.floor(area.y), Math.ceil(area.w), Math.ceil(area.h)), rect(0, 0, this.cols * TILE, this.rows * TILE));
    if (!inner) return;
    for (let ty = Math.floor(inner.y / TILE); ty < Math.min(this.rows, Math.ceil((inner.y + inner.h) / TILE)); ty++)
      for (let tx = Math.floor(inner.x / TILE); tx < Math.min(this.cols, Math.ceil((inner.x + inner.w) / TILE)); tx++) yield [tx, ty];
  }

  region(x: number, y: number, w: number, h: number): HTMLCanvasElement {
    const out = newCanvas(Math.max(1, w), Math.max(1, h));
    const c = ctx2d(out);
    for (const [tx, ty] of this.span({ x, y, w, h })) {
      const tile = this.cache.get(this.key(tx, ty));
      if (tile) c.drawImage(tile, tx * TILE - x, ty * TILE - y);
    }
    return out;
  }

  prefetch(area: { x: number; y: number; w: number; h: number }, onReady?: () => void): void {
    for (const [tx, ty] of this.span(area)) {
      const key = this.key(tx, ty);
      if (this.cache.has(key) || this.loading.has(key)) continue;
      const work = this.load(tx, ty).then((tile) => {
        if (tile) this.cache.set(key, tile);
        // One stroke leaves thousands of tiles behind it; the ones it has
        // passed are recomputable, the ones ahead of it are not yet needed.
        while (this.cache.size > MaskTileClip.MAX_TILES) this.cache.delete(this.cache.keys().next().value!);
        onReady?.();
      }).finally(() => this.loading.delete(key));
      this.loading.set(key, work);
    }
  }

  async ready(area: { x: number; y: number; w: number; h: number }): Promise<void> {
    this.prefetch(area);
    const wanted: Promise<void>[] = [];
    for (const [tx, ty] of this.span(area)) {
      const work = this.loading.get(this.key(tx, ty));
      if (work) wanted.push(work);
    }
    await Promise.all(wanted);
    // A tile the cache dropped while a newer one came in: compute it again.
    const missing = [...this.span(area)].filter(([tx, ty]) => !this.cache.has(this.key(tx, ty)));
    if (!missing.length) return;
    await Promise.all(missing.map(([tx, ty]) => this.load(tx, ty).then((tile) => { if (tile) this.cache.set(this.key(tx, ty), tile); })));
  }

  private async load(tx: number, ty: number): Promise<HTMLCanvasElement | null> {
    const selection = await this.selection();
    if (!selection) return null;
    const x = tx * TILE, y = ty * TILE;
    return maskTile(selection, x, y, Math.min(TILE, this.cols * TILE - x), Math.min(TILE, this.rows * TILE - y));
  }
}

/**
 * `buffer` cut to `clip`, drawn into `scratch` (reused across frames).
 *
 * The buffer itself is never clipped in place: a stroke keeps adding to it,
 * and clipping a feathered edge once per frame would multiply that edge down
 * a little more every time.
 */
export function clipped(buffer: HTMLCanvasElement, clip: HTMLCanvasElement, scratch: HTMLCanvasElement, originX = 0, originY = 0): HTMLCanvasElement {
  resizeCanvas(scratch, buffer.width, buffer.height);
  const c = ctx2d(scratch);
  c.save();
  c.globalCompositeOperation = 'copy';
  c.drawImage(buffer, 0, 0);
  c.globalCompositeOperation = 'destination-in';
  c.drawImage(clip, -originX, -originY);
  c.restore();
  return scratch;
}

/**
 * `clipped` for a `LayerClip`: the mask is read only for the rect the buffer
 * covers, so nothing the size of the layer is ever built.
 */
export function clippedRegion(buffer: HTMLCanvasElement, clip: LayerClip, scratch: HTMLCanvasElement, originX = 0, originY = 0): HTMLCanvasElement {
  return clipped(buffer, clip.region(originX, originY, buffer.width, buffer.height), scratch);
}
