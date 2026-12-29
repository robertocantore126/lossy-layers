import { flag } from '../flags';
import { trackCanvas } from '../memory';
import { contentBounds, contentRef, copyCanvas, ctx2d, inheritContent, markDirty, markEmpty, newCanvas, newReadableCanvas } from '../canvas';
import { intersect, rect, union, type Rect } from '../rect';
import type { Point } from '../types';
import { CodecPool } from '../../io/codecPool';
import { CHUNK, writeChunkHeader } from '../../io/container';
import type { Bytes } from '../../io/bytes';
import { adoptWasmTile, bytesOfTile, closeHot, registerTile, ensureHot, ensureWasmTile, pinTile, tileTouched } from './residency';
import { wasmTier, wasmTierEnabled, type CommitTile, type StoreMask } from './wasmTier';
import { renderCoverageMask } from '../brush-coverage';
import type { AlphaBox } from './alphaBox';
import type { KernelId } from './fx/kernelPool';

export interface RecipeParams {
  readonly kernel: KernelId;
  readonly params: readonly number[] | Uint8Array;
  readonly cheap: boolean;
  readonly halo: number;
  readonly lockAlpha?: boolean;
  /** Optional GPU recipe node descriptor for Part 6 instant preview. */
  readonly gpuNode?: unknown;
}

export interface TileRecipe {
  readonly shared: RecipeParams;
  inputs: (Tile | null)[];
  readonly inputCols: number;
  readonly inputRows: number;
  /** What the kernel reads, relative to the top-left of the first input tile. */
  readonly block: Rect;
  /** Where the tile starts inside `block` (its halo), 0 without one. */
  readonly cropX?: number;
  readonly cropY?: number;
  readonly fill: number;
  readonly tileIndex: number;
  readonly coverage?: { selection: TiledSurface; x: number; y: number };
  readonly depth: number;
  computing?: Promise<void>;
}

export const TILE = 256;

/**
 * Thrown when something asks for a layer as one canvas past 16384 px, which a
 * browser canvas cannot hold. Tools and commands report it in the status bar
 * instead of half-starting; tile-native paths never meet it.
 */
export class CanvasWall extends Error {
  constructor() { super('This needs the whole layer as one picture, which is not possible above 16384 px yet.'); this.name = 'CanvasWall'; }
}
/** The bytes a pack lives in: held in memory, or on the desktop read by range. */
export interface PackSource { file: Bytes }
export interface Tile {
  readonly id: number;
  readonly width: number;
  readonly height: number;
  solid?: number;
  /** N14.2: True when every pixel in this tile has alpha === 255 (known at write time). */
  opaque?: boolean;
  hot?: ImageBitmap;
  /** Worker-local display fallback for a store-owned GPU scene tile. */
  load?: () => Promise<ImageBitmap>;
  warm?: Uint8Array<ArrayBuffer>;
  cold?: { file: 'scratch' | 'pack'; offset: number; length: number; source?: PackSource; crc?: number };
  /**
   * `wasmStore`: the handle of this tile in the tile store worker, which holds
   * the pixels once `hot` is dropped (raw in wasm memory, LZ4, then OPFS).
   */
  wasmId?: number;
  /**
   * The exact box of this tile's pixels, when it was known as it was written.
   * `undefined` means nobody computed it; `null` means the tile is empty.
   */
  alphaBox?: AlphaBox | null;
  packed?: Tile['cold'];
  /** Optional stored 1/4-scale (<=64x64) mipmap chunk in the `.lossy` pack file (flag fileMipTiles). */
  packedMini?: { offset: number; length: number; w: number; h: number; source: PackSource };
  pending?: Promise<void>;
  /**
   * Pixels of a preview only: they will be replaced by the commit that ends
   * the gesture, so the store is never asked to keep them (see
   * `TiledSurface.preview`).
   */
  transient?: boolean;
  /** A released preview tile that was pinned at the time: the last unpin closes its bitmap. */
  released?: boolean;
  /** Worker-side marker: tile description was staged without pixels yet (outside view or pending). */
  missing?: boolean;
  /** Deferred recipe describing how to compute this tile's pixels on demand (Part 5). */
  recipe?: TileRecipe;
  /** Conservative bounding box of pixels (inputs' boxes grown by reach) for culling without materialising. */
  outerBox?: AlphaBox | null;
  /**
   * The tile this one replaced, drawn in its place until this one has pixels: a
   * commit publishes the new tile at once, and a frame drawn before its bitmap
   * arrives would otherwise show a hole where the edit was.
   */
  previous?: Tile;
  pins: number;
  secondChance: boolean;
}
let nextId = 1;
let pool: CodecPool | undefined;
const rasterHooks = new WeakMap<HTMLCanvasElement,{owner:WeakRef<TiledSurface>}>();
export function tilePool(): CodecPool { return pool ??= new CodecPool(); }
let readyRevision = 0;
export function tileReadyRevision(): number { return readyRevision; }
const listeners = new Set<() => void>();
export function onTilesReady(fn: () => void): () => void { listeners.add(fn); return () => listeners.delete(fn); }
export function notifyTiles(): void { readyRevision++; for (const fn of listeners) fn(); }
export function makeTile(width: number, height: number, data: Partial<Tile> = {}): Tile {
  const tile: Tile = { id: nextId++, width, height, pins: 0, secondChance: true, ...data };
  if (tile.opaque === undefined && tile.solid !== undefined) tile.opaque = (tile.solid >>> 24) === 255;
  // Deferred tiles without pixels of their own are registered only when they receive pixels (Part 5.2).
  if (!tile.recipe || tile.hot || tile.wasmId !== undefined || tile.solid !== undefined) registerTile(tile);
  return tile;
}
/** Whether a tile has pixels of its own somewhere, or still has to be computed. */
export function hasPixels(tile: Tile): boolean {
  return !!(tile.hot || tile.warm || tile.cold || tile.packed || tile.load) || tile.wasmId !== undefined || tile.solid !== undefined;
}
/**
 * The tile to show in place of the one that replaces `old`: `old` itself, or
 * what it was standing on while it has no pixels yet. One link only, or a
 * chain of edits would keep every version of the tile in memory.
 */
export function standIn(old: Tile): Tile | undefined {
  if (old.recipe && !hasPixels(old)) return old.previous;
  old.previous = undefined;
  return old;
}
export async function encodeTile(tile: Tile): Promise<Uint8Array<ArrayBuffer>> {
  const wasCold = !tile.hot && tile.wasmId !== undefined;
  const release = pinTile(tile);
  try {
    await ensureHot(tile, false);
    const source = tile.hot!;
    const response = await tilePool().run(async () => {
      const bitmap = await createImageBitmap(source); return [{ op: 'encode', bitmap, x0: 0, y0: 0 }, [bitmap]];
    });
    if (!('tiles' in response)) throw new Error('Unexpected tile codec response');
    const encoded = response.tiles[0];
    if (!encoded) { tile.solid = 0; return new Uint8Array(); }
    if (encoded.type === CHUNK.solid) tile.solid = new DataView(encoded.payload.buffer, encoded.payload.byteOffset, 4).getUint32(0, true);
    const head = writeChunkHeader(encoded.type, encoded.codec, encoded.payload.length, encoded.crc);
    const bytes = new Uint8Array(head.length + encoded.payload.length); bytes.set(head); bytes.set(encoded.payload, head.length); return bytes;
  } finally {
    release();
    if (wasCold && tile.pins === 0 && tile.wasmId !== undefined) closeHot(tile);
  }
}
export class TiledSurface {
  readonly cols: number;
  readonly identity: HTMLCanvasElement;
  tiles = new Map<number, Tile>();
  /** Bumped whenever `tiles` changes, so callers can compare instead of walking it. */
  tilesVersion = 0;
  /** Optional GPU recipe preview chain pointing at the pre-command source surface (Part 6). */
  gpuRecipe?: { source: TiledSurface; nodes: unknown[] };
  /** Bumped when a tile a commit left pending has its pixels: what is drawn changed there. */
  readyVersion = 0;
  private sceneId: { version: number; value: string } | null = null;
  /**
   * The tile list as one string, for scenes that re-send only changed surfaces.
   * Walking every tile of every layer on every frame was the drag bottleneck.
   */
  sceneIdentity(): string {
    const kept = this.sceneId?.version === this.tilesVersion ? this.sceneId.value : undefined;
    if (kept !== undefined && !flag('revCheck')) return kept;
    const value = `${this.width}:${this.height}:${this.fill}:${[...this.tiles].map(([index, tile]) => `${index}:${tile.id}`).join(',')}`;
    // The cache trusts every writer to bump tilesVersion: revCheck tests that.
    if (kept !== undefined && kept !== value) throw new Error('revCheck: a surface changed its tiles without bumping tilesVersion');
    this.sceneId = { version: this.tilesVersion, value };
    return value;
  }
  private fillTiles = new Map<string,Tile>();
  fillTile(width:number,height:number):Tile{const key=`${width}:${height}`;let tile=this.fillTiles.get(key);if(!tile){tile=makeTile(width,height,{solid:this.fill});this.fillTiles.set(key,tile);}return tile;}
  private cachedRef: WeakRef<HTMLCanvasElement> | null = null;
  private get cached(): HTMLCanvasElement | null { return this.cachedRef?.deref() ?? null; }
  private set cached(canvas: HTMLCanvasElement | null) { this.cachedRef = canvas ? new WeakRef(canvas) : null; }
  private cacheId = -1;
  private sharedCache = false;
  private rasterDirty = false;
  private suppressTracking = false;
  private trackRaster(canvas:HTMLCanvasElement):void{
    const known=rasterHooks.get(canvas);if(known){known.owner=new WeakRef(this);return;}
    const entry={owner:new WeakRef(this)};rasterHooks.set(canvas,entry);
    const context=ctx2d(canvas) as unknown as Record<string,(...args:unknown[])=>unknown>;
    for(const name of ['drawImage','fillRect','strokeRect','clearRect','fill','stroke','fillText','strokeText','putImageData']){
      const original=context[name]!;context[name]=function(this:unknown,...args:unknown[]){const result=original.apply(this,args);const owner=entry.owner.deref();if(owner&&!owner.suppressTracking)owner.rasterDirty=true;return result;};
    }
  }
  flushRaster():void{
    const canvas=this.cached;if(this.rasterDirty&&canvas&&this.cacheComplete){this.rasterDirty=false;void this.commit(canvas,{x:0,y:0},rect(0,0,this.width,this.height)).catch(console.error);}
  }
  /** Drop any materialized layer raster cache when all pixels are safely stored in tiles. */
  releaseCachedRaster(): void {
    this.flushRaster();
    if (!this.rasterDirty && this.cached && this.cacheComplete) {
      this.cached = null;
      this.cacheId = -1;
    }
  }
  private cacheComplete = true;
  /**
   * `identity` is the surface's content handle, not its pixels: `contentRef`
   * and `contentBounds` read the id and bounds recorded on this canvas, and
   * `markDirty` clips what it records to the canvas size — so it has to keep
   * the surface's size even though nothing is drawn on it. It carries no
   * pixels, but it must belong to one surface only: sharing it between a
   * history snapshot and the layer being edited makes a write on one
   * invalidate the other's cache and identity (see `clone`).
   */
  constructor(readonly width: number, readonly height: number, readonly fill = 0, readonly transient = false) {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) throw new Error('Invalid tiled dimensions');
    this.cols = Math.ceil(width / TILE); this.identity = { width, height } as unknown as HTMLCanvasElement; markEmpty(this.identity); if (fill) markDirty(this.identity, rect(0,0,width,height));
  }
  static fromCanvas(source: HTMLCanvasElement): TiledSurface {
    const surface = new TiledSurface(source.width, source.height);
    surface.cached = trackCanvas(source,'tilesRaster'); surface.cacheId = contentRef(surface.identity).id;
    const b = contentBounds(source);
    if (b) void surface.commit(source, { x: 0, y: 0 }, b);
    surface.trackRaster(source);return surface;
  }
  /**
   * A surface for pixels that are only being shown, never kept.
   *
   * A free-transform preview redraws its layer on every pointer move; through
   * `fromCanvas` each redraw handed its tiles to the WASM store, which read
   * every one back with `getImageData` on the main thread and posted it to the
   * worker — 264 readbacks for a 30-move drag of a 320-px layer. A preview's
   * tiles are gone by the end of the gesture, so nothing should keep them: they
   * go to the view as bitmaps and are never staged, evicted or committed.
   */
  static preview(source: HTMLCanvasElement): TiledSurface {
    const surface = new TiledSurface(source.width, source.height, 0, true);
    surface.cached = trackCanvas(source,'tilesRaster'); surface.cacheId = contentRef(surface.identity).id;
    const b = contentBounds(source);
    if (b) void surface.commit(source, { x: 0, y: 0 }, b);
    surface.trackRaster(source);return surface;
  }
  /** Let go of a preview's tiles: nothing else will read them again. */
  release(): void {
    if (!this.transient) return;
    for (const tile of this.tiles.values()) {
      // A pin means a reader is drawing it right now: the last unpin closes it
      // (pinTile), since eviction never touches a transient tile.
      if (tile.transient && tile.hot) {
        if (tile.pins) tile.released = true;
        else closeHot(tile);
      }
      tile.secondChance = false;
    }
    this.tiles.clear(); this.tilesVersion++;
  }
  private pruneEmpty():void {
    if(this.fill)return;
    for(const [index,tile] of this.tiles)if(tile.solid===0&&!tile.pending){this.tiles.delete(index);this.tilesVersion++;this.boundsId=-1;}
  }
  /**
   * The same pixels on a larger surface: `left` and `top` whole tiles are added
   * before the first column and row, and the result is `width` x `height`. Only
   * tiles that were cut short by the old edge are redrawn, and only they wait
   * for it; every other tile is shared. `outside` is what the added area holds.
   */
  extended(left: number, top: number, width: number, height: number, outside = this.fill): TiledSurface {
    this.flushRaster();
    const out = new TiledSurface(width, height, outside, this.transient);
    // A tile that is missing reads as the fill: with another fill around it,
    // each one inside the old edge has to be there in its own right.
    if (outside !== this.fill) for (let y = 0; y < Math.ceil(this.height / TILE); y++) for (let x = 0; x < this.cols; x++) {
      if (this.tiles.has(y * this.cols + x)) continue;
      const w = Math.min(TILE, this.width - x * TILE), h = Math.min(TILE, this.height - y * TILE);
      const nw = Math.min(TILE, width - (x + left) * TILE), nh = Math.min(TILE, height - (y + top) * TILE);
      const old = makeTile(w, h, { solid: this.fill });
      out.tiles.set((y + top) * out.cols + x + left, w === nw && h === nh ? old : this.widened(old, nw, nh, outside, out));
    }
    for (const [index, tile] of this.tiles) {
      const x = index % this.cols + left, y = Math.floor(index / this.cols) + top;
      const w = Math.min(TILE, width - x * TILE), h = Math.min(TILE, height - y * TILE);
      out.tiles.set(y * out.cols + x, tile.width === w && tile.height === h ? tile : this.widened(tile, w, h, outside, out));
    }
    out.tilesVersion++;
    markDirty(out.identity, rect(0, 0, width, height));
    return out;
  }
  /**
   * What lies just past this surface, judged by its four corners: opaque white
   * when most of them are, nothing otherwise. A mask that was painted or loaded
   * no longer says so in `fill`.
   */
  edgeFill(): number {
    if (this.fill) return this.fill;
    let white = 0;
    for (const [x, y] of [[0, 0], [this.width - 1, 0], [0, this.height - 1], [this.width - 1, this.height - 1]] as const) {
      const tile = this.tiles.get(Math.floor(y / TILE) * this.cols + Math.floor(x / TILE));
      if (!tile) continue;
      if (tile.solid !== undefined) { if (tile.solid >>> 24 >= 128) white++; continue; }
      const bitmap = tile.hot ?? tile.previous?.hot;
      if (!bitmap) continue;
      const c = ctx2d(newCanvas(1, 1));
      c.drawImage(bitmap, -(x % TILE), -(y % TILE));
      if (c.getImageData(0, 0, 1, 1).data[3]! >= 128) white++;
    }
    return white >= 3 ? 0xffffffff : 0;
  }
  /** The one opaque colour every corner tile is filled with, or 0. */
  solidEdge(): number {
    if (this.fill) return this.fill >>> 24 === 255 ? this.fill : 0;
    const right = this.cols - 1, bottom = Math.ceil(this.height / TILE) - 1;
    const corners = [0, right, bottom * this.cols, bottom * this.cols + right].map((i) => this.tiles.get(i)?.solid);
    const first = corners[0];
    return first !== undefined && first >>> 24 === 255 && corners.every((c) => c === first) ? first : 0;
  }
  /** A tile from the old edge at its new size on `out`; what it did not cover is `fill`. */
  private widened(old: Tile, w: number, h: number, fill: number, out: TiledSurface): Tile {
    const data: Partial<Tile> = this.transient ? { transient: true } : {};
    if (old.solid !== undefined && old.solid === fill) return makeTile(w, h, { ...data, solid: fill });
    const drawOn = (c: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D): void => {
      if (fill) { c.fillStyle = rgba(fill); c.fillRect(0, 0, w, h); c.clearRect(0, 0, old.width, old.height); }
      if (old.solid !== undefined) { if (old.solid) { c.fillStyle = rgba(old.solid); c.fillRect(0, 0, old.width, old.height); } }
      else if (old.hot) c.drawImage(old.hot, 0, 0);
    };
    // With its pixels in reach the tile is ready at once: a tool that grows its
    // layer draws on it in the same call, and must not find a hole there.
    if (!old.pending && (old.solid !== undefined || old.hot)) {
      const canvas = new OffscreenCanvas(w, h);
      drawOn(canvas.getContext('2d')!);
      return makeTile(w, h, { ...data, hot: canvas.transferToImageBitmap() });
    }
    const tile = makeTile(w, h, data), release = pinTile(old);
    tile.pending = (async () => {
      try {
        if (old.pending) await old.pending;
        await ensureHot(old, false);
        const canvas = newCanvas(w, h);
        drawOn(ctx2d(canvas));
        tile.hot = await createImageBitmap(canvas);
        tileTouched(tile);
      } finally { release(); tile.pending = undefined; }
      out.readyVersion++;
      notifyTiles();
    })();
    return tile;
  }
  clone(): TiledSurface {
    this.flushRaster();this.pruneEmpty();
    // The clone starts from the same content id but owns its handle: the two
    // surfaces diverge on the next write, and that divergence (same `from`,
    // new `id`) is what tells the compositor and the history which pixels
    // changed. Sharing the canvas would bump the id on both sides and make an
    // undo restore a cache it can no longer identify.
    const clone = new TiledSurface(this.width, this.height, this.fill, this.transient); clone.tiles = new Map(this.tiles); clone.fillTiles = this.fillTiles;
    inheritContent(this.identity, clone.identity);
    clone.cached = this.cached; clone.cacheId = this.cacheId; clone.sharedCache = true; clone.cacheComplete = this.cacheComplete; return clone;
  }
  private boundsId = -1;
  private boundsCache: Rect|null = null;
  bounds(): Rect | null {
    if (this.fill) return rect(0, 0, this.width, this.height);
    // The cached bounds already ignore empty (`solid === 0`) tiles, so the
    // sweep over the whole tile map can be skipped while the identity is
    // unchanged. This runs for every layer of every frame.
    const id=contentRef(this.identity).id;if(this.boundsId===id)return this.boundsCache;
    this.pruneEmpty();
    let out: Rect | null = null;
    for (const [index, tile] of this.tiles) if (tile.solid !== 0) out = union(out, rect(index % this.cols * TILE, Math.floor(index / this.cols) * TILE, tile.width, tile.height));
    this.boundsId=id;this.boundsCache=out;return out;
  }
  async ready(r: Rect = rect(0, 0, this.width, this.height)): Promise<void> {
    await Promise.all(this.entries(r).map(([, tile]) => ensureHot(tile)));
  }
  entries(r: Rect): [number, Tile][] {
    this.pruneEmpty();
    const result: [number, Tile][] = [], area = intersect(r, rect(0, 0, this.width, this.height)); if (!area) return result;
    for (let y = Math.floor(area.y / TILE); y < Math.ceil((area.y + area.h) / TILE); y++)
      for (let x = Math.floor(area.x / TILE); x < Math.ceil((area.x + area.w) / TILE); x++) { const index = y * this.cols + x, tile = this.tiles.get(index); if (tile) result.push([index, tile]); }
    return result;
  }
  draw(ctx: CanvasRenderingContext2D, r: Rect, dx: number, dy: number, scale: number, scaleY = scale): void {
    // Two axes: lay the sub-image out in layer space, then stretch each of them.
    if (scaleY !== scale) { ctx.save(); ctx.translate(dx, dy); ctx.scale(scale, scaleY); this.draw(ctx, r, 0, 0, 1); ctx.restore(); return; }
    // One sweep of the touched tiles, shared by the cache check and the loop.
    const entries = this.entries(r);
    if (this.cached && this.cacheComplete && this.cacheId === contentRef(this.identity).id && entries.some(([, tile]) => tile.pending || (!tile.hot && tile.solid === undefined))) {
      ctx.drawImage(this.cached, r.x, r.y, r.w, r.h, dx, dy, r.w * scale, r.h * scale); return;
    }
    ctx.save(); ctx.beginPath(); ctx.rect(dx, dy, r.w * scale, r.h * scale); ctx.clip();
    if (this.fill) { ctx.fillStyle = rgba(this.fill);
      for(let y=Math.max(0,Math.floor(r.y/TILE));y<Math.min(Math.ceil(this.height/TILE),Math.ceil((r.y+r.h)/TILE));y++) for(let x=Math.max(0,Math.floor(r.x/TILE));x<Math.min(this.cols,Math.ceil((r.x+r.w)/TILE));x++) if(!this.tiles.has(y*this.cols+x)) ctx.fillRect(dx+(x*TILE-r.x)*scale,dy+(y*TILE-r.y)*scale,Math.min(TILE,this.width-x*TILE)*scale,Math.min(TILE,this.height-y*TILE)*scale);
    }
    // At fractional scales each tile edge lands mid-pixel and is antialiased on its own,
    // leaving a darker seam where neighbours meet. Interior edges snap to whole pixels.
    const seam = (v: number): number => scale === 1 ? v : Math.round(v);
    for (const [index, tile] of entries) {
      const tx = index % this.cols * TILE, ty = Math.floor(index / this.cols) * TILE;
      const x0 = dx + (tx - r.x) * scale, y0 = dy + (ty - r.y) * scale, x1 = x0 + tile.width * scale, y1 = y0 + tile.height * scale;
      const x = tx ? seam(x0) : x0, y = ty ? seam(y0) : y0;
      const w = (tx + tile.width < this.width ? seam(x1) : x1) - x, h = (ty + tile.height < this.height ? seam(y1) : y1) - y;
      tileTouched(tile);
      if (tile.solid !== undefined) { if (tile.solid) { ctx.fillStyle = rgba(tile.solid); ctx.fillRect(x, y, w, h); } }
      else if (tile.hot) { ctx.drawImage(tile.hot, x, y, w, h); tile.previous = undefined; }
      else {
        const stand = tile.previous;
        if (stand?.solid !== undefined) { if (stand.solid) { ctx.fillStyle = rgba(stand.solid); ctx.fillRect(x, y, w, h); } }
        else if (stand?.hot) ctx.drawImage(stand.hot, x, y, w, h);
        void ensureHot(tile).then(notifyTiles).catch(() => {});
      }
    }
    ctx.restore();
  }
  ownsRaster(canvas: HTMLCanvasElement): boolean { return this.cached === canvas; }
  materialize(r?: Rect): HTMLCanvasElement {
    const area = r ?? rect(0, 0, this.width, this.height);
    if (Math.max(area.w, area.h) > 16384) throw new CanvasWall();
    const id = contentRef(this.identity).id;
    if (!r && this.cached && this.cacheId === id) { if (this.sharedCache) { this.cached = copyCanvas(this.cached, true); this.sharedCache = false; } this.trackRaster(this.cached!);return this.cached; }
    const result = trackCanvas(newReadableCanvas(area.w, area.h),'tilesRaster'); this.draw(ctx2d(result), area, 0, 0, 1);
    if (!r) { inheritContent(this.identity,result); this.cached = result; this.cacheId = id; this.trackRaster(result); }
    const missing = this.entries(area).some(([, tile]) => !tile.hot && tile.solid === undefined);
    if (!r) this.cacheComplete = !missing;
    if (missing) void this.ready(area).then(() => { if(!r && this.cacheId===id)this.cacheComplete = true; this.suppressTracking=true;try{ctx2d(result).clearRect(0, 0, area.w, area.h); this.draw(ctx2d(result), area, 0, 0, 1);}finally{this.suppressTracking=false;}notifyTiles(); });
    return result;
  }
  /**
   * How many tiles a commit may hand to the store eagerly.
   *
   * The point is that the *next* edit of this surface finds handles instead of
   * bitmaps and pays no readback, which is what a stroke needs. A large commit
   * — a paste, a filter over the document — would enqueue thousands of tiles and
   * sit on them, so it leaves its tiles to the idle eviction that already
   * compresses them: the same work, at the time it belongs.
   */
  private static readonly EAGER_STORE_TILES = 32;
  /** Install new immutable identities synchronously; bitmap completion never mutates shared map contents. */
  async commit(src: HTMLCanvasElement, origin: Point, dirty: Rect, mode: GlobalCompositeOperation = 'copy', alpha = 1): Promise<void> {
    const area = intersect(dirty, rect(0, 0, this.width, this.height)); if (!area) return;
    const writes: Promise<void>[] = [];
    // A preview is not kept: handing its tiles to the store would read every
    // one of them back for pixels that are thrown away on the next move.
    const eager = wasmTierEnabled() && !this.transient;
    const eagerCount = (Math.ceil((area.x + area.w) / TILE) - Math.floor(area.x / TILE))
      * (Math.ceil((area.y + area.h) / TILE) - Math.floor(area.y / TILE));
    // One snapshot of the source for the whole commit, cut into tiles from
    // there: `createImageBitmap(canvas, crop)` per tile snapshotted the canvas
    // each time, ~0.6 ms a call, 104 ms of a 2000² transform preview's move.
    const whole = eagerCount > 1 ? intersect(area, rect(origin.x, origin.y, src.width, src.height)) : null;
    const shared = whole ? createImageBitmap(src, whole.x - origin.x, whole.y - origin.y, whole.w, whole.h) : null;
    for (let y = Math.floor(area.y / TILE); y < Math.ceil((area.y + area.h) / TILE); y++) for (let x = Math.floor(area.x / TILE); x < Math.ceil((area.x + area.w) / TILE); x++) {
      const index = y * this.cols + x, tx = x * TILE, ty = y * TILE;
      const w = Math.min(TILE, this.width - tx), h = Math.min(TILE, this.height - ty), old = this.tiles.get(index);
      const local = intersect(area, rect(tx, ty, w, h))!;
      // Snapshot input now, before the first await; the tool may reuse its buffer.
      const sourcePart = intersect(rect(tx, ty, w, h), rect(origin.x, origin.y, src.width, src.height));
      const snapshot = !sourcePart ? Promise.resolve(null)
        : shared && whole ? shared.then(b => createImageBitmap(b, sourcePart.x - whole.x, sourcePart.y - whole.y, sourcePart.w, sourcePart.h))
        : createImageBitmap(src, sourcePart.x - origin.x, sourcePart.y - origin.y, sourcePart.w, sourcePart.h);
      const tile = makeTile(w, h, this.transient ? { transient: true } : {}); this.tiles.set(index, tile);
      if (old) tile.previous = standIn(old);
      tile.pending = (async () => {
        const image = await snapshot, canvas = newCanvas(w, h), c = ctx2d(canvas);
        try {
          if (old) { const release = pinTile(old); try { await ensureHot(old); if (old.hot) c.drawImage(old.hot, 0, 0); } finally { release(); } }
          else if (this.fill) { c.fillStyle = rgba(this.fill); c.fillRect(0, 0, w, h); }
          c.save(); c.beginPath(); c.rect(local.x - tx, local.y - ty, local.w, local.h); c.clip();
          c.globalCompositeOperation = mode; c.globalAlpha = alpha;
          if (mode === 'copy') c.clearRect(local.x - tx, local.y - ty, local.w, local.h);
          if (image && sourcePart) c.drawImage(image, sourcePart.x - tx, sourcePart.y - ty); c.restore();
          tile.hot = await createImageBitmap(canvas); tileTouched(tile);
          // The tile's alpha box is deliberately NOT read back here. A
          // getImageData on this canvas waits for the GPU: a 256-px tile cost up
          // to 183 ms under load, and the 13:41 trace shows 750 of them for
          // 1.6 s of main thread. The box belongs where the bytes are already
          // raw, the store worker's commit; this field is where it arrives.
        } finally { image?.close(); }
      })().then(() => {
        tile.pending = undefined; this.readyVersion++; notifyTiles();
        // `wasmStore`: give the tile a handle now, while its pixels are in
        // reach, so a stroke over it later reads nothing back. Not part of
        // `pending`: the tile is usable once it has its bitmap, and every
        // command waits on `pending` (170 ms against 13 for a new document).
        if (eager && eagerCount <= TiledSurface.EAGER_STORE_TILES) void ensureWasmTile(tile);
      });
      writes.push(tile.pending);
    }
    this.tilesVersion++;
    if(src===this.cached)this.rasterDirty=false;
    // A full-size source is the whole surface only when the commit touched the
    // whole surface: a band edit of a full-size canvas must not be cached as if
    // the rest of that canvas had been written too. A canvas that already is the
    // cache was edited in place, so it stays one.
    const touchedAll = area.x === 0 && area.y === 0 && area.w === this.width && area.h === this.height;
    markDirty(this.identity, area); this.cached = src === this.cached || touchedAll && origin.x === 0 && origin.y === 0 && src.width === this.width && src.height === this.height && mode === 'copy' ? src : null;
    this.cacheId = contentRef(this.identity).id; this.cacheComplete = this.cached !== null;
    // Every tile has cut its piece once its own snapshot resolved.
    if (shared) void Promise.allSettled(writes).then(() => shared).then(b => b.close(), () => {});
    await Promise.all(writes);
  }
  /**
   * The same commit as [`commit`], from a coverage mask instead of a canvas:
   * each tile the mask touches is composited in the wasm store, which already
   * holds its pixels, so nothing is rasterized on this thread, no tile canvas is
   * allocated and no tile is re-encoded here. `mask` is one byte per pixel with
   * its top-left at `maskRect`, in layer space; `color` is `0xAABBGGRR`, `alpha`
   * is the stroke's opacity 0..1, `mode` 0 is source-over and 1 is
   * destination-out. (The store's own units are 0..255 for alpha; the
   * conversion happens here so no caller can pass the fraction by mistake.)
   *
   * Tiles are immutable, so every touched tile is replaced by a **new** tile
   * that lives only in the store (`wasmId`, no bitmap) and the old ones stay
   * readable for history. Tiles the store has not seen yet pay one
   * `getImageData` to get their pixels across, and nothing more.
   *
   * Publishes pending immutable identities synchronously, just like `commit`.
   * Readers, history clones and subsequent edits all wait on the same tiles.
   * Returns false only before publication. A worker failure completes those
   * identities with a bounded canvas fallback instead of overwriting a later edit.
   */
  async commitMask(
    mask: StoreMask,
    maskRect: Rect,
    color: number,
    alpha: number,
    mode: 0 | 1,
    area: Rect,
    clip?: [number, number, number, number],
    recoverMask?: () => Uint8Array,
  ): Promise<boolean> {
    if (!wasmTierEnabled()) return false;
    const dirty = intersect(area, rect(0, 0, this.width, this.height));
    if (!dirty || !maskRect.w || !maskRect.h) return false;
    if (mask instanceof Uint8Array && mask.length !== maskRect.w * maskRect.h) return false;
    const touched: { old?: Tile; tile: Tile; x: number; y: number }[] = [];
    const clipArea = clip ? intersect(dirty, rect(clip[0], clip[1], clip[2] - clip[0], clip[3] - clip[1])) : dirty;
    if (!clipArea) return false;
    for (let y = Math.floor(dirty.y / TILE); y < Math.ceil((dirty.y + dirty.h) / TILE); y++) {
      for (let x = Math.floor(dirty.x / TILE); x < Math.ceil((dirty.x + dirty.w) / TILE); x++) {
        const i = y * this.cols + x;
        const old = this.tiles.get(i);
        const tile = makeTile(Math.min(TILE, this.width - x * TILE), Math.min(TILE, this.height - y * TILE));
        if (old) tile.previous = standIn(old);
        touched.push({ old, tile, x: x * TILE, y: y * TILE });
        this.tiles.set(i, tile);
      }
    }
    // Start in a microtask so every placeholder has its pending promise before
    // any predecessor is awaited. Keep predecessors pinned through the request.
    const releases = touched.flatMap(({ old }) => old ? [pinTile(old)] : []);
    const work = Promise.resolve().then(async () => {
      const tiles: CommitTile[] = [];
      try {
        for (const { old, x, y } of touched) {
          if (old?.pending) await old.pending;
          // A tile still to be computed is computed in the store, not through a canvas.
          if (old?.recipe && !hasPixels(old)) await ensureWasmTile(old);
          const entry: CommitTile = { wasmId: old?.wasmId ?? -1, x, y, w: Math.min(TILE, this.width - x), h: Math.min(TILE, this.height - y) };
          if (entry.wasmId < 0) {
            if (old) { await ensureHot(old); entry.bytes = await bytesOfTile(old); }
            else {
              const bytes = new Uint8Array(TILE * TILE * 4);
              if (this.fill) new Uint32Array(bytes.buffer).fill(this.fill);
              entry.bytes = bytes.buffer;
            }
          }
          tiles.push(entry);
        }
        const tier = await wasmTier();
        const { ids, boxes, solids } = await tier.commit(tiles, mask, maskRect.w, maskRect.h, maskRect.x, maskRect.y, color,
          Math.max(0, Math.min(255, Math.round(alpha * 255))), mode,
          [clipArea.x, clipArea.y, clipArea.x + clipArea.w, clipArea.y + clipArea.h], !!recoverMask);
        // A coverage commit blends in the store's memory, so the tile's exact
        // alpha box and solid-colour status came back with its handle.
        const toEvict: number[] = [];
        touched.forEach(({ tile }, n) => {
          const solid = solids[n];
          if (flag('tileMinis') && solid !== undefined && tile.width === TILE && tile.height === TILE) {
            tile.solid = solid;
            tile.alphaBox = solid >>> 24 ? { x0: 0, y0: 0, x1: tile.width, y1: tile.height } : null;
            toEvict.push(ids[n]!);
          } else {
            adoptWasmTile(tile, ids[n]!);
            if (boxes[n] !== undefined) tile.alphaBox = boxes[n];
          }
        });
        if (toEvict.length) tier.evict(toEvict);
      } catch (error) {
        console.warn('tile store commit failed; completing pending tiles with canvas fallback', error);
        const fallbackMask = recoverMask ? recoverMask() : mask instanceof Uint8Array ? mask : renderCoverageMask(mask, maskRect);
        // Resolve the published identities, including history-only ones. No
        // map writes here: a successor may already own the current map slots.
        for (const { old, tile, x, y } of touched) {
          const canvas = newCanvas(tile.width, tile.height), c = ctx2d(canvas);
          if (old) { await ensureHot(old); if (old.hot) c.drawImage(old.hot, 0, 0); }
          else if (this.fill) { c.fillStyle = rgba(this.fill); c.fillRect(0, 0, tile.width, tile.height); }
          const area = intersect(clipArea, rect(x, y, tile.width, tile.height));
          const source = area && intersect(area, maskRect);
          if (source) {
            const picture = newCanvas(source.w, source.h), pc = ctx2d(picture);
            const image = new ImageData(source.w, source.h), words = new Uint32Array(image.data.buffer);
            for (let py = 0; py < source.h; py++) for (let px = 0; px < source.w; px++) {
              const a = fallbackMask[(source.y + py - maskRect.y) * maskRect.w + source.x + px - maskRect.x]!;
              words[py * source.w + px] = (color & 0xffffff) | (a << 24);
            }
            pc.putImageData(image, 0, 0);
            c.globalAlpha = Math.max(0, Math.min(1, alpha));
            c.globalCompositeOperation = mode === 1 ? 'destination-out' : 'source-over';
            c.drawImage(picture, source.x - x, source.y - y);
          }
          tile.hot = await createImageBitmap(canvas); tileTouched(tile);
        }
      } finally { releases.forEach(release => release()); }
    });
    const pending = work.then(() => {
      touched.forEach(({ tile }) => { tile.pending = undefined; tileTouched(tile); });
      this.readyVersion++; notifyTiles();
    });
    touched.forEach(({ tile }) => { tile.pending = pending; });
    this.tilesVersion++;
    markDirty(this.identity, dirty);
    this.cached = null;
    this.cacheId = contentRef(this.identity).id;
    this.cacheComplete = false;
    await pending;
    return true;
  }
}
/** `0xAABBGGRR`: the colour order `fx_blend_mask` and `ImageData` both use. */
export function rgbaWord(rgbaValue: readonly [number, number, number, number]): number {
  return ((rgbaValue[0] & 255) | ((rgbaValue[1] & 255) << 8) | ((rgbaValue[2] & 255) << 16) | ((rgbaValue[3] & 255) << 24)) >>> 0;
}

export function rgba(solid: number): string { return `rgba(${solid & 255},${solid >>> 8 & 255},${solid >>> 16 & 255},${(solid >>> 24) / 255})`; }
