import { contentBounds, contentRef, copyCanvas, ctx2d, inheritContent, markDirty, markEmpty, newCanvas } from '../canvas';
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
    await ensureHot(tile);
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
  private cachedRef: WeakRef<HTMLCanvasElement> | null = null;
  private get cached(): HTMLCanvasElement | null { return this.cachedRef?.deref() ?? null; }
  private set cached(canvas: HTMLCanvasElement | null) { this.cachedRef = canvas ? new WeakRef(canvas) : null; }
  private cacheId = -1;
  private sharedCache = false;
  private cacheComplete = true;
  constructor(readonly width: number, readonly height: number, readonly fill = 0) {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) throw new Error('Invalid tiled dimensions');
    this.cols = Math.ceil(width / TILE); this.identity = newCanvas(width, height); markEmpty(this.identity);
  }
  static fromCanvas(source: HTMLCanvasElement): TiledSurface {
    const surface = new TiledSurface(source.width, source.height);
    surface.cached = source; surface.cacheId = contentRef(surface.identity).id;
    const b = contentBounds(source);
    if (b) void surface.commit(source, { x: 0, y: 0 }, b);
    return surface;
  }
  clone(): TiledSurface {
    const clone = new TiledSurface(this.width, this.height, this.fill); clone.tiles = new Map(this.tiles);
    inheritContent(this.identity, clone.identity);
    clone.cached = this.cached; clone.cacheId = this.cacheId; clone.sharedCache = true; clone.cacheComplete = this.cacheComplete; return clone;
  }
  bounds(): Rect | null {
    if (this.fill) return rect(0, 0, this.width, this.height);
    let out: Rect | null = null;
    for (const [index, tile] of this.tiles) if (tile.solid !== 0) out = union(out, rect(index % this.cols * TILE, Math.floor(index / this.cols) * TILE, tile.width, tile.height));
    return out;
  }
  async ready(r: Rect = rect(0, 0, this.width, this.height)): Promise<void> {
    await Promise.all(this.entries(r).map(([, tile]) => ensureHot(tile)));
  }
  entries(r: Rect): [number, Tile][] {
    const result: [number, Tile][] = [], area = intersect(r, rect(0, 0, this.width, this.height)); if (!area) return result;
    for (let y = Math.floor(area.y / TILE); y < Math.ceil((area.y + area.h) / TILE); y++)
      for (let x = Math.floor(area.x / TILE); x < Math.ceil((area.x + area.w) / TILE); x++) { const index = y * this.cols + x, tile = this.tiles.get(index); if (tile) result.push([index, tile]); }
    return result;
  }
  draw(ctx: CanvasRenderingContext2D, r: Rect, dx: number, dy: number, scale: number): void {
    if (this.cached && this.cacheComplete && this.cacheId === contentRef(this.identity).id && this.entries(r).some(([, tile]) => tile.pending || (!tile.hot && tile.solid === undefined))) {
      ctx.drawImage(this.cached, r.x, r.y, r.w, r.h, dx, dy, r.w * scale, r.h * scale); return;
    }
    ctx.save(); ctx.beginPath(); ctx.rect(dx, dy, r.w * scale, r.h * scale); ctx.clip();
    if (this.fill) { ctx.fillStyle = rgba(this.fill); ctx.fillRect(dx, dy, r.w * scale, r.h * scale); }
    for (const [index, tile] of this.entries(r)) {
      const x = dx + (index % this.cols * TILE - r.x) * scale, y = dy + (Math.floor(index / this.cols) * TILE - r.y) * scale;
      tileTouched(tile);
      if (tile.solid !== undefined) { if (tile.solid) { ctx.fillStyle = rgba(tile.solid); ctx.fillRect(x, y, tile.width * scale, tile.height * scale); } }
      else if (tile.hot) ctx.drawImage(tile.hot, x, y, tile.width * scale, tile.height * scale);
      else void ensureHot(tile).then(notifyTiles).catch(() => {});
    }
    ctx.restore();
  }
  ownsRaster(canvas: HTMLCanvasElement): boolean { return this.cached === canvas; }
  materialize(r?: Rect): HTMLCanvasElement {
    const area = r ?? rect(0, 0, this.width, this.height);
    if (Math.max(area.w, area.h) > 16384) throw new Error('This tool requires a region smaller than 16384px; use tile-native painting/export.');
    const id = contentRef(this.identity).id;
    if (!r && this.cached && this.cacheId === id) { if (this.sharedCache) { this.cached = copyCanvas(this.cached, true); this.sharedCache = false; } return this.cached; }
    const result = newCanvas(area.w, area.h); this.draw(ctx2d(result), area, 0, 0, 1);
    if (!r) { this.cached = result; this.cacheId = id; }
    const missing = this.entries(area).some(([, tile]) => !tile.hot && tile.solid === undefined);
    this.cacheComplete = !missing;
    if (missing) void this.ready(area).then(() => { this.cacheComplete = true; ctx2d(result).clearRect(0, 0, area.w, area.h); this.draw(ctx2d(result), area, 0, 0, 1); notifyTiles(); });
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
    markDirty(this.identity, area); this.cached = origin.x === 0 && origin.y === 0 && src.width === this.width && src.height === this.height && mode === 'copy' ? src : null;
    this.cacheId = contentRef(this.identity).id; this.cacheComplete = this.cached !== null;
    await Promise.all(writes);
  }
}
export function rgba(solid: number): string { return `rgba(${solid & 255},${solid >>> 8 & 255},${solid >>> 16 & 255},${(solid >>> 24) / 255})`; }
