import { trackCanvas } from '../memory';
import { contentBounds, contentRef, copyCanvas, ctx2d, inheritContent, markDirty, markEmpty, newCanvas, newReadableCanvas } from '../canvas';
import { intersect, rect, union, type Rect } from '../rect';
import type { Point } from '../types';
import { CodecPool } from '../../io/codecPool';
import { CHUNK, writeChunkHeader } from '../../io/container';
import { registerTile, ensureHot, pinTile, tileTouched } from './residency';

export const TILE = 256;
export interface PackSource { file: Blob }
export interface Tile {
  readonly id: number;
  readonly width: number;
  readonly height: number;
  solid?: number;
  hot?: ImageBitmap;
  warm?: Uint8Array<ArrayBuffer>;
  cold?: { file: 'scratch' | 'pack'; offset: number; length: number; source?: PackSource; crc?: number };
  packed?: Tile['cold'];
  pending?: Promise<void>;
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
  registerTile(tile); return tile;
}
export async function encodeTile(tile: Tile): Promise<Uint8Array<ArrayBuffer>> {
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
  } finally { release(); }
}
export class TiledSurface {
  readonly cols: number;
  readonly identity: HTMLCanvasElement;
  tiles = new Map<number, Tile>();
  /** Bumped whenever `tiles` changes, so callers can compare instead of walking it. */
  tilesVersion = 0;
  private sceneId: { version: number; value: string } | null = null;
  /**
   * The tile list as one string, for scenes that re-send only changed surfaces.
   * Walking every tile of every layer on every frame was the drag bottleneck.
   */
  sceneIdentity(): string {
    if (this.sceneId?.version === this.tilesVersion) return this.sceneId.value;
    const value = `${this.width}:${this.height}:${this.fill}:${[...this.tiles].map(([index, tile]) => `${index}:${tile.id}`).join(',')}`;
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
  constructor(readonly width: number, readonly height: number, readonly fill = 0) {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) throw new Error('Invalid tiled dimensions');
    this.cols = Math.ceil(width / TILE); this.identity = newCanvas(width, height); markEmpty(this.identity); if (fill) markDirty(this.identity, rect(0,0,width,height));
  }
  static fromCanvas(source: HTMLCanvasElement): TiledSurface {
    const surface = new TiledSurface(source.width, source.height);
    surface.cached = trackCanvas(source,'tilesRaster'); surface.cacheId = contentRef(surface.identity).id;
    const b = contentBounds(source);
    if (b) void surface.commit(source, { x: 0, y: 0 }, b);
    surface.trackRaster(source);return surface;
  }
  private pruneEmpty():void {
    if(this.fill)return;
    for(const [index,tile] of this.tiles)if(tile.solid===0&&!tile.pending){this.tiles.delete(index);this.tilesVersion++;this.boundsId=-1;}
  }
  clone(): TiledSurface {
    this.flushRaster();this.pruneEmpty();
    // The clone starts from the same content id but owns its handle: the two
    // surfaces diverge on the next write, and that divergence (same `from`,
    // new `id`) is what tells the compositor and the history which pixels
    // changed. Sharing the canvas would bump the id on both sides and make an
    // undo restore a cache it can no longer identify.
    const clone = new TiledSurface(this.width, this.height, this.fill); clone.tiles = new Map(this.tiles); clone.fillTiles = this.fillTiles;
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
  draw(ctx: CanvasRenderingContext2D, r: Rect, dx: number, dy: number, scale: number): void {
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
      else if (tile.hot) ctx.drawImage(tile.hot, x, y, w, h);
      else void ensureHot(tile).then(notifyTiles).catch(() => {});
    }
    ctx.restore();
  }
  ownsRaster(canvas: HTMLCanvasElement): boolean { return this.cached === canvas; }
  materialize(r?: Rect): HTMLCanvasElement {
    const area = r ?? rect(0, 0, this.width, this.height);
    if (Math.max(area.w, area.h) > 16384) throw new Error('This tool requires a region smaller than 16384px; use tile-native painting/export.');
    const id = contentRef(this.identity).id;
    if (!r && this.cached && this.cacheId === id) { if (this.sharedCache) { this.cached = copyCanvas(this.cached, true); this.sharedCache = false; } this.trackRaster(this.cached!);return this.cached; }
    const result = trackCanvas(newReadableCanvas(area.w, area.h),'tilesRaster'); this.draw(ctx2d(result), area, 0, 0, 1);
    if (!r) { inheritContent(this.identity,result); this.cached = result; this.cacheId = id; this.trackRaster(result); }
    const missing = this.entries(area).some(([, tile]) => !tile.hot && tile.solid === undefined);
    if (!r) this.cacheComplete = !missing;
    if (missing) void this.ready(area).then(() => { if(!r && this.cacheId===id)this.cacheComplete = true; this.suppressTracking=true;try{ctx2d(result).clearRect(0, 0, area.w, area.h); this.draw(ctx2d(result), area, 0, 0, 1);}finally{this.suppressTracking=false;}notifyTiles(); });
    return result;
  }
  /** Install new immutable identities synchronously; bitmap completion never mutates shared map contents. */
  async commit(src: HTMLCanvasElement, origin: Point, dirty: Rect, mode: GlobalCompositeOperation = 'copy', alpha = 1): Promise<void> {
    const area = intersect(dirty, rect(0, 0, this.width, this.height)); if (!area) return;
    const writes: Promise<void>[] = [];
    for (let y = Math.floor(area.y / TILE); y < Math.ceil((area.y + area.h) / TILE); y++) for (let x = Math.floor(area.x / TILE); x < Math.ceil((area.x + area.w) / TILE); x++) {
      const index = y * this.cols + x, tx = x * TILE, ty = y * TILE;
      const w = Math.min(TILE, this.width - tx), h = Math.min(TILE, this.height - ty), old = this.tiles.get(index);
      const local = intersect(area, rect(tx, ty, w, h))!;
      // Snapshot input now, before the first await; the tool may reuse its buffer.
      const sourcePart = intersect(rect(tx, ty, w, h), rect(origin.x, origin.y, src.width, src.height));
      const snapshot = sourcePart ? createImageBitmap(src, sourcePart.x - origin.x, sourcePart.y - origin.y, sourcePart.w, sourcePart.h) : Promise.resolve(null);
      const tile = makeTile(w, h); this.tiles.set(index, tile);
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
        } finally { image?.close(); }
      })().then(() => { tile.pending = undefined; notifyTiles(); });
      writes.push(tile.pending);
    }
    this.tilesVersion++;
    if(src===this.cached)this.rasterDirty=false;
    markDirty(this.identity, area); this.cached = origin.x === 0 && origin.y === 0 && src.width === this.width && src.height === this.height && mode === 'copy' ? src : null;
    this.cacheId = contentRef(this.identity).id; this.cacheComplete = this.cached !== null;
    await Promise.all(writes);
  }
}
export function rgba(solid: number): string { return `rgba(${solid & 255},${solid >>> 8 & 255},${solid >>> 16 & 255},${(solid >>> 24) / 255})`; }
