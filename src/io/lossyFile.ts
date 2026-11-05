import { migrateScale } from './project';
import { flag } from '../core/flags';
import { attachSurface, snapshotLayer } from '../core/tiles/layer';
import { TiledSurface, makeTile, encodeTile, type Tile, type PackSource } from '../core/tiles/surface';
import { contentBounds, ctx2d, markDirty, markEmpty, newCanvas } from '../core/canvas';
import { rect, union, type Rect } from '../core/rect';
import type { DocState, Layer } from '../core/types';
import { BLEND_MODES } from '../core/types';
import {
  CHUNK, CHUNK_HEADER_SIZE, CODEC, ContainerError, FOOTER_SIZE, HEADER_SIZE,
  checkHeader, chunkAt, crc32, deflate, inflate, isContainer, readFooter, readRange,
  readChunkHeader, writeChunkHeader, writeFooter, writeHeader,
} from './container';
import { partAt, wholeAsBlob, type Bytes } from './bytes';
import { CodecPool } from './codecPool';
import { TILE, type EncodedTile } from './codecTypes';
import {
  checkProject, docFromMeta, docMeta, layerFromMeta, layerMeta, ProjectError,
  type DocMeta, type LayerMeta,
} from './project';

/**
 * Projects as `.lossy` files: the binary container of `container.ts` holding
 * a JSON manifest and each layer's pixels as 256-square tiles.
 *
 * What this buys over the old JSON-with-data-URLs file:
 * - Nothing is ever one giant string, so document size is bounded by memory,
 *   not by the engine's string limit.
 * - Reading back and compressing pixels happens in workers, several bands at
 *   once, and the main thread only hands out bitmaps.
 * - Transparent tiles are not stored, and a tile of one colour is four bytes:
 *   a sticker on a large canvas costs what the sticker covers.
 * - Identical tiles are stored once (a duplicated layer, a flat mask).
 * - The manifest is found from the footer, so later saves can append changed
 *   tiles and a new manifest instead of rewriting the file.
 */

export const PROJECT_EXTENSION = 'lossy';
/** Manifest versions continue the JSON format's numbering, which ended at 6. 8: effects as a list, global light. */
const MANIFEST_VERSION = 9;
/** Tile rows per worker job. */
const BAND_ROWS = 4;
const THUMBNAIL_SIDE = 256;
/** Limits checked before allocating anything a file asks for. */
const MAX_SIDE = 32767;
const MAX_SURFACE_PIXELS = 268_435_456;
const MAX_TOTAL_PIXELS = 4_000_000_000;
const MAX_MANIFEST_BYTES = 256 * 1024 * 1024;

/** A layer surface: its size and [col, row, chunk offset] for every stored tile. */
interface SurfaceRef {
  w: number;
  h: number;
  tiles: number[];
  /**
   * Each tile's chunk length, in the same order as `tiles`. Optional: files
   * written before this field existed do not have it, and the decoder then
   * reads a maximum-sized chunk past the last offset instead.
   */
  lengths?: number[];
}

interface BinLayer extends LayerMeta {
  pixels: SurfaceRef;
  mask: SurfaceRef | null;
}

interface Manifest extends DocMeta {
  version: number;
  tileSize: number;
  thumbnail?: { offset: number; w: number; h: number };
  layers: BinLayer[];
}

interface PackContext { source: PackSource; offsets: Map<number, number>; liveBytes: number; garbage: number }
const appendOffsets = new WeakMap<Blob, number>();
export function projectAppendOffset(blob: Blob): number | undefined { return appendOffsets.get(blob); }
const packContexts = new WeakMap<DocState, PackContext>();
const pendingProjects = new WeakMap<Blob, { doc: DocState; context: PackContext; tiles: Map<number, Tile>; used: Map<number, number> }>();

/** Publish a prepared pack only after the destination has been verified. */
export function commitProject(doc: DocState, blob: Blob, file: Blob = blob): void {
  const pending = pendingProjects.get(blob);
  if (!pending || pending.doc !== doc) return;
  pending.context.source.file = file;
  packContexts.set(doc, pending.context);
  for (const tile of pending.tiles.values()) {
    const at = pending.context.offsets.get(tile.id);
    if (at !== undefined) tile.packed = { file: 'pack', source: pending.context.source, offset: at, length: pending.used.get(tile.id) ?? 0 };
  }
  pendingProjects.delete(blob);
}

/** Preserve lazy and history readers before a disk file is replaced. */
export async function preserveProjectSource(doc: DocState): Promise<void> {
  const context = packContexts.get(doc);
  if (context) await import('../core/tiles/residency').then(r => r.preservePack(context.source));
}

/** After an uncertain disk commit, retry with a fresh pack from preserved pixels. */
export function forgetProjectSource(doc: DocState): void { packContexts.delete(doc); }
export function rebindProjectSource(doc: DocState, file: Blob): void {
  const context = packContexts.get(doc); if (context) context.source.file = file;
  for (const layer of doc.layers) for (const surface of [layer.surface, layer.maskSurface]) for (const tile of surface?.tiles.values() ?? []) {
    if (tile.packed?.source) tile.packed.source.file = file;
  }
}
export type Progress = (fraction: number) => void;

function toProjectError(e: unknown): Error {
  if (e instanceof ProjectError) return e;
  if (e instanceof ContainerError) return new ProjectError(e.message);
  return new ProjectError(e instanceof Error && /damaged|codec|newer/.test(e.message) ? e.message : 'That project could not be read.');
}

/** Whether a file is a `.lossy` container (as opposed to a legacy JSON project). */
export async function isLossyFile(file: Bytes): Promise<boolean> {
  return file.size >= HEADER_SIZE && isContainer(await readRange(file, 0, HEADER_SIZE));
}

// ------------------------------------------------------------------ writing

/** The tile-aligned bands of a surface that can hold pixels. */
function bands(canvas: HTMLCanvasElement): Rect[] {
  const b = contentBounds(canvas);
  if (!b) return [];
  const c0 = Math.floor(b.x / TILE);
  const c1 = Math.ceil((b.x + b.w) / TILE);
  const r0 = Math.floor(b.y / TILE);
  const r1 = Math.ceil((b.y + b.h) / TILE);
  const x = c0 * TILE;
  const w = Math.min(c1 * TILE, canvas.width) - x;
  const out: Rect[] = [];
  for (let r = r0; r < r1; r += BAND_ROWS) {
    const y = r * TILE;
    out.push(rect(x, y, w, Math.min(Math.min(r + BAND_ROWS, r1) * TILE, canvas.height) - y));
  }
  return out;
}

function thumbnailPng(source: HTMLCanvasElement): { bytes: Uint8Array; w: number; h: number } {
  const k = Math.min(1, THUMBNAIL_SIDE / Math.max(source.width, source.height));
  const c = newCanvas(source.width * k, source.height * k);
  const x = ctx2d(c);
  x.imageSmoothingQuality = 'high';
  x.drawImage(source, 0, 0, c.width, c.height);
  const b64 = c.toDataURL('image/png').split(',')[1] ?? '';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, w: c.width, h: c.height };
}

export interface WriteOptions {
  /** The caller will commit only after a successful, verified save. */
  deferCommit?: boolean;
  /** Existing append-only pack; omitted to use the current project pack. */
  base?: Bytes;
  incremental?: boolean;
  /** The flattened document, for the preview stored in the file. */
  thumbnail?: HTMLCanvasElement | null;
  onProgress?: Progress;
}

/**
 * The document as a `.lossy` file.
 *
 * Works on a snapshot taken at the call: layer pixels are copy-on-write, so a
 * canvas held here is never drawn on again, and editing can go on while the
 * bands are encoded.
 */
export async function writeProject(doc: DocState, opts: WriteOptions = {}): Promise<Blob> {
  if (flag('tiles') && doc.layers.some(l => l.surface)) return writeTiledProject(doc, opts);
  const layers: Layer[] = doc.layers.map(snapshotLayer);
  const meta = docMeta(doc);

  const parts: BlobPart[] = [writeHeader()];
  let offset = HEADER_SIZE;
  const append = (type: number, codec: number, payload: Uint8Array, crc = crc32(payload)): number => {
    const at = offset;
    parts.push(writeChunkHeader(type, codec, payload.length, crc), payload as BlobPart);
    offset += CHUNK_HEADER_SIZE + payload.length;
    return at;
  };

  // Identical tiles are written once. The CRC narrows the search; the bytes decide.
  const written = new Map<string, { at: number; payload: Uint8Array }[]>();
  const place = (t: EncodedTile): number => {
    const key = `${t.type}:${t.payload.length}:${t.crc}`;
    const same = written.get(key);
    const hit = same?.find((s) => s.payload.every((v, i) => v === t.payload[i]));
    if (hit) return hit.at;
    const at = append(t.type, t.codec, t.payload, t.crc);
    if (same) same.push({ at, payload: t.payload });
    else written.set(key, [{ at, payload: t.payload }]);
    return at;
  };

  let thumbnail: Manifest['thumbnail'];
  if (opts.thumbnail) {
    const t = thumbnailPng(opts.thumbnail);
    thumbnail = { offset: append(CHUNK.thumbnail, CODEC.stored, t.bytes), w: t.w, h: t.h };
  }

  const surface = (canvas: HTMLCanvasElement): { ref: SurfaceRef; jobs: Rect[] } => ({
    ref: { w: canvas.width, h: canvas.height, tiles: [], lengths: [] },
    jobs: bands(canvas),
  });
  const plan = layers.map((l) => ({
    layer: l,
    pixels: surface(l.canvas),
    mask: l.mask ? surface(l.mask) : null,
  }));
  const total = plan.reduce((n, p) => n + p.pixels.jobs.length + (p.mask?.jobs.length ?? 0), 0);
  let done = 0;
  opts.onProgress?.(0);

  const pool = new CodecPool();
  try {
    const work: Promise<void>[] = [];
    const encode = (canvas: HTMLCanvasElement, s: { ref: SurfaceRef; jobs: Rect[] }) => {
      for (const b of s.jobs) {
        work.push(pool.run(async () => {
          const bitmap = await createImageBitmap(canvas, b.x, b.y, b.w, b.h);
          return [{ op: 'encode', bitmap, x0: b.x, y0: b.y }, [bitmap]];
        }).then((res) => {
          if (!('tiles' in res)) throw new Error('Unexpected codec reply.');
          for (const t of res.tiles) { s.ref.tiles.push(t.col, t.row, place(t)); (s.ref.lengths ??= []).push(CHUNK_HEADER_SIZE + t.payload.length); }
          opts.onProgress?.(++done / total);
        }));
      }
    };
    for (const p of plan) {
      encode(p.layer.canvas, p.pixels);
      if (p.layer.mask && p.mask) encode(p.layer.mask, p.mask);
    }
    await Promise.all(work);
  } finally {
    pool.close();
  }

  const manifest: Manifest = {
    ...meta,
    version: MANIFEST_VERSION,
    tileSize: TILE,
    ...(thumbnail ? { thumbnail } : {}),
    layers: plan.map((p) => ({ ...layerMeta(p.layer), pixels: p.pixels.ref, mask: p.mask?.ref ?? null })),
  };
  const json = new TextEncoder().encode(JSON.stringify(manifest));
  const packed = await deflate(json);
  const manifestAt = append(CHUNK.manifest, CODEC.deflate, packed);
  parts.push(writeFooter(manifestAt, CHUNK_HEADER_SIZE + packed.length));
  return new Blob(parts, { type: 'application/octet-stream' });
}

// ------------------------------------------------------------------ reading

function checkSurface(s: unknown, firstChunk: number, lastChunk: number): SurfaceRef {
  const bad = () => new ProjectError('That project has an invalid layer surface.');
  if (typeof s !== 'object' || s === null) throw bad();
  const { w, h, tiles } = s as Partial<SurfaceRef>;
  if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w! < 1 || h! < 1 || w! > MAX_SIDE || h! > MAX_SIDE || (!flag('tiles') && w! * h! > MAX_SURFACE_PIXELS)) throw bad();
  if (!Array.isArray(tiles) || tiles.length % 3 !== 0) throw bad();
  const cols = Math.ceil(w! / TILE);
  const rows = Math.ceil(h! / TILE);
  for (let i = 0; i < tiles.length; i += 3) {
    const c = tiles[i], r = tiles[i + 1], at = tiles[i + 2];
    if (!Number.isSafeInteger(c) || !Number.isSafeInteger(r) || !Number.isSafeInteger(at)) throw bad();
    if (c! < 0 || c! >= cols || r! < 0 || r! >= rows || at! < firstChunk || at! > lastChunk) throw bad();
  }
  return { w: w!, h: h!, tiles };
}

async function readManifest(file: Bytes): Promise<Manifest> {
  if (file.size < HEADER_SIZE + FOOTER_SIZE) throw new ProjectError('That project is incomplete.');
  checkHeader(await readRange(file, 0, HEADER_SIZE));
  const end = readFooter(await readRange(file, file.size - FOOTER_SIZE, FOOTER_SIZE));
  if (end.offset < HEADER_SIZE || end.size < CHUNK_HEADER_SIZE || end.offset + end.size > file.size - FOOTER_SIZE) {
    throw new ProjectError('That project is damaged (manifest location).');
  }
  const { header, payload } = chunkAt(await readRange(file, end.offset, end.size), 0, [CHUNK.manifest]);
  if (header.codec !== CODEC.deflate) throw new ProjectError('That project uses an unknown manifest codec.');
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(await inflate(payload, MAX_MANIFEST_BYTES, false)));
  } catch (e) {
    throw e instanceof ContainerError ? e : new ProjectError('That project is damaged (manifest is not JSON).');
  }
  const p = checkProject<BinLayer>(raw, MANIFEST_VERSION) as Manifest;
  if (p.version < 7 || p.tileSize !== TILE) throw new ProjectError('That project has an unsupported tile layout.');

  const lastChunk = file.size - FOOTER_SIZE - CHUNK_HEADER_SIZE;
  let pixels = 0;
  for (const l of p.layers) {
    l.pixels = checkSurface(l.pixels, HEADER_SIZE, lastChunk);
    pixels += l.pixels.w * l.pixels.h;
    if (l.mask != null) {
      l.mask = checkSurface(l.mask, HEADER_SIZE, lastChunk);
      // A group's mask covers the document, not its 1×1 placeholder raster.
      if ((l as { kind?: string }).kind !== 'group' && (l.mask.w !== l.pixels.w || l.mask.h !== l.pixels.h)) throw new ProjectError('That project has a mask of the wrong size.');
      pixels += l.mask.w * l.mask.h;
    } else {
      l.mask = null;
    }
  }
  if (!flag('tiles') && pixels > MAX_TOTAL_PIXELS) throw new ProjectError('That project is larger than this app can hold.');
  return p;
}

/** The preview stored in a `.lossy` file, if it has one. */
export async function readThumbnail(file: Bytes): Promise<Blob | null> {
  try {
    const p = await readManifest(file);
    if (!p.thumbnail) return null;
    const head = await readRange(file, p.thumbnail.offset, CHUNK_HEADER_SIZE);
    const len = new DataView(head.buffer).getUint32(4, true);
    const { payload } = chunkAt(await readRange(file, p.thumbnail.offset, CHUNK_HEADER_SIZE + len), 0, [CHUNK.thumbnail]);
    return new Blob([payload as BlobPart], { type: 'image/png' });
  } catch {
    return null;
  }
}

export async function readProject(file: Bytes, onProgress?: Progress): Promise<DocState> {
  try {
    const p = await readManifest(file);
    if (flag('tiles') && flag('lazyOpen')) {
      const source: PackSource = { file }, dedup = new Map<string, Tile>();
      const packed = (ref: SurfaceRef): TiledSurface => {
        const surface = new TiledSurface(ref.w, ref.h);
        for (let i = 0; i < ref.tiles.length; i += 3) {
          const col = ref.tiles[i]!, row = ref.tiles[i + 1]!, offset = ref.tiles[i + 2]!;
          const width = Math.min(TILE, ref.w - col * TILE), height = Math.min(TILE, ref.h - row * TILE), key = `${width}:${height}:${offset}`;
          let tile = dedup.get(key);
          if (!tile) { const cold = { file: 'pack' as const, offset, length: 0, source }; tile = makeTile(width, height, { cold, packed: cold }); dedup.set(key, tile); }
          surface.tiles.set(row * surface.cols + col, tile);
        }
        const bounds = surface.bounds(); if (bounds) markDirty(surface.identity, bounds);
        return surface;
      };
      const layers = p.layers.map(meta => {
        const surface = packed(meta.pixels), mask = meta.mask ? packed(meta.mask) : undefined;
        return attachSurface(layerFromMeta(meta, surface.identity, mask?.identity ?? null), surface, mask);
      });
      const doc = docFromMeta(p, layers); packContexts.set(doc, { source, offsets: new Map([...dedup.values()].map(tile => [tile.id, tile.packed!.offset])), liveBytes: file.size, garbage: 0 });
      if (p.thumbnail) {
        try {
          const header=readChunkHeader(await readRange(file,p.thumbnail.offset,CHUNK_HEADER_SIZE));
          const {payload}=chunkAt(await readRange(file,p.thumbnail.offset,CHUNK_HEADER_SIZE+header.length),0,[CHUNK.thumbnail]);
          const bitmap=await createImageBitmap(new Blob([payload.slice()],{type:'image/png'}));
          doc.preview=newCanvas(bitmap.width,bitmap.height);ctx2d(doc.preview).drawImage(bitmap,0,0);bitmap.close();
        } catch { /* A missing optional thumbnail never prevents opening pixels. */ }
      }
      onProgress?.(1); return doc;
    }

    // Group each surface's tiles into the bands the workers decode.
    interface Job { canvas: HTMLCanvasElement; ref: SurfaceRef; y0: number; bandHeight: number; tiles: number[]; lengths: number[] }
    const jobs: Job[] = [];
    const surface = (ref: SurfaceRef): HTMLCanvasElement => {
      const canvas = newCanvas(ref.w, ref.h);
      const byBand = new Map<number, { tiles: number[]; lengths: number[] }>();
      let bounds: Rect | null = null;
      for (let i = 0; i < ref.tiles.length; i += 3) {
        const c = ref.tiles[i]!, r = ref.tiles[i + 1]!;
        const band = Math.floor(r / BAND_ROWS);
        const entry = byBand.get(band) ?? { tiles: [], lengths: [] };
        entry.tiles.push(c, r, ref.tiles[i + 2]!);
        if (ref.lengths) entry.lengths.push(ref.lengths[i / 3] ?? 0);
        byBand.set(band, entry);
        bounds = union(bounds, rect(c * TILE, r * TILE, TILE, TILE));
      }
      for (const [band, entry] of byBand) {
        const y0 = band * BAND_ROWS * TILE;
        jobs.push({ canvas, ref, y0, bandHeight: Math.min(BAND_ROWS * TILE, ref.h - y0), tiles: entry.tiles, lengths: entry.lengths });
      }
      // The tiles say where the pixels can be, so nobody has to read them back to find out.
      markEmpty(canvas);
      if (bounds) markDirty(canvas, bounds);
      return canvas;
    };
    const layers: Layer[] = p.layers.map((s) => layerFromMeta(s, surface(s.pixels), s.mask ? surface(s.mask) : null));

    // A codec worker decodes from a Blob, so this is the one path that needs
    // every byte at once; the lazy path above never asks for them.
    const blob = await wholeAsBlob(file);
    let done = 0;
    onProgress?.(0);
    const pool = new CodecPool();
    try {
      await Promise.all(jobs.map((j) => pool.run(async () => [{
        op: 'decode', file: blob, width: j.ref.w, height: j.ref.h, y0: j.y0, bandHeight: j.bandHeight, tiles: j.tiles,
        ...(j.lengths.some((n) => n > 0) ? { lengths: j.lengths } : {}),
      }, []]).then((res) => {
        if (!('bitmap' in res)) throw new Error('Unexpected codec reply.');
        ctx2d(j.canvas).drawImage(res.bitmap, 0, j.y0);
        res.bitmap.close();
        onProgress?.(++done / jobs.length);
      })));
    } finally {
      pool.close();
    }
    return docFromMeta(p, layers);
  } catch (e) {
    throw toProjectError(e);
  }
}

/** Append only identities absent from the existing pack; old footers remain valid. */
async function writeTiledProject(doc: DocState, opts: WriteOptions): Promise<Blob> {
  const meta = docMeta(doc);
  let context = packContexts.get(doc);
  if(!context){
    const tiles=doc.layers.flatMap(l=>[...(l.surface?.tiles.values()??[]),...(l.maskSurface?.tiles.values()??[])]);
    const source=tiles.find(t=>t.packed?.source)?.packed?.source;
    if(source){context={source,offsets:new Map(tiles.filter(t=>t.packed?.source===source).map(t=>[t.id,t.packed!.offset])),liveBytes:source.file.size,garbage:0};packContexts.set(doc,context);}
  }
  const base = opts.incremental === false ? undefined : opts.base ?? context?.source.file;
  const compact = !!base && !!context && context.garbage >= 64 * 1024 * 1024 && context.garbage > context.liveBytes;
  if ((compact || !base) && context) await import('../core/tiles/residency').then(r => r.preservePack(context.source));
  // A new file is composed around the bytes of the old one, so saving still
  // needs them all at once; opening is what stopped reading the whole file.
  const appendBase = compact || !base ? undefined : await wholeAsBlob(base);
  const parts: BlobPart[] = appendBase ? [appendBase] : [writeHeader()];
  let offset = appendBase?.size ?? HEADER_SIZE;
  const offsets = appendBase && context ? new Map(context.offsets) : new Map<number, number>();
  const savedTiles = new Map<number,Tile>();
  const used = new Map<number, number>(), layers = doc.layers.map(snapshotLayer);
  const plan = layers.map(layer => ({
    layer,
    pixels: layer.surface ?? TiledSurface.fromCanvas(layer.canvas),
    mask: layer.maskSurface ?? (layer.mask ? TiledSurface.fromCanvas(layer.mask) : null),
  }));
  const count = (s: TiledSurface | null): number => !s ? 0 : s.fill ? s.cols * Math.ceil(s.height / TILE) : s.tiles.size;
  const total = plan.reduce((sum, p) => sum + count(p.pixels) + count(p.mask), 0);
  let completed = 0;
  opts.onProgress?.(0);
  let liveBytes = HEADER_SIZE;
  const append = (raw: BlobPart, length: number): number => { const at = offset; parts.push(raw); offset += length; return at; };
  const surface = async (s: TiledSurface): Promise<SurfaceRef> => {
    s.flushRaster();
    const ref: SurfaceRef = { w: s.width, h: s.height, tiles: [], lengths: [] };
    const entries = new Map(s.tiles);
    if(s.fill){for(let y=0;y<Math.ceil(s.height/TILE);y++)for(let x=0;x<s.cols;x++){const index=y*s.cols+x;if(entries.has(index))continue;const w=Math.min(TILE,s.width-x*TILE),h=Math.min(TILE,s.height-y*TILE);entries.set(index,s.fillTile(w,h));}}
    for (const [index, tile] of entries) {
      try {
        savedTiles.set(tile.id,tile);
        if (tile.pending) await tile.pending;
        if (tile.solid === 0) continue;
        let at = offsets.get(tile.id), length = tile.packed?.length ?? 0;
        if (!length && tile.packed?.source) tile.packed.length = length = CHUNK_HEADER_SIZE + readChunkHeader(await readRange(tile.packed.source.file, tile.packed.offset, CHUNK_HEADER_SIZE)).length;
        if (at === undefined) {
          let raw: Uint8Array<ArrayBuffer> | Blob;
          if (tile.warm) raw = tile.warm;
          else if (tile.packed?.source) {
            const packed = tile.packed;
            if (!packed.length) packed.length = CHUNK_HEADER_SIZE + readChunkHeader(await readRange(packed.source!.file, packed.offset, CHUNK_HEADER_SIZE)).length;
            raw = await partAt(packed.source!.file, packed.offset, packed.length);
          } else raw = await encodeTile(tile);
          length = raw instanceof Blob ? raw.size : raw.length;
          if (!length) continue;
          at = append(raw, length); offsets.set(tile.id, at);
        }
        if (!used.has(tile.id)) { used.set(tile.id, length); liveBytes += length; }
        ref.tiles.push(index % s.cols, Math.floor(index / s.cols), at);
        (ref.lengths ??= []).push(length);
      } finally { opts.onProgress?.(++completed / Math.max(1, total)); }
    }
    return ref;
  };
  const metadata: BinLayer[] = [];
  for (const p of plan) {
    const pixels = await surface(p.pixels);
    const mask = p.mask ? await surface(p.mask) : null;
    metadata.push({ ...layerMeta(p.layer), pixels, mask });
  }
  let thumbnail: Manifest['thumbnail'];
  if (opts.thumbnail) { const t = thumbnailPng(opts.thumbnail); const raw = new Uint8Array(CHUNK_HEADER_SIZE + t.bytes.length); raw.set(writeChunkHeader(CHUNK.thumbnail, CODEC.stored, t.bytes.length, crc32(t.bytes))); raw.set(t.bytes, CHUNK_HEADER_SIZE); thumbnail = { offset: append(raw, raw.length), w: t.w, h: t.h }; liveBytes += raw.length; }
  const manifest: Manifest = { ...meta, version: MANIFEST_VERSION, tileSize: TILE, layers: metadata, ...(thumbnail ? { thumbnail } : {}) };
  const packed = await deflate(new TextEncoder().encode(JSON.stringify(manifest)));
  const head = writeChunkHeader(CHUNK.manifest, CODEC.deflate, packed.length, crc32(packed));
  const manifestAt = append(head, head.length); append(packed.slice(), packed.length); parts.push(writeFooter(manifestAt, head.length + packed.length));
  const blob = new Blob(parts, { type: 'application/octet-stream' });
  if (appendBase) appendOffsets.set(blob, appendBase.size);
  const source = { file: blob };
  pendingProjects.set(blob, { doc, context: { source, offsets, liveBytes: liveBytes + head.length + packed.length + FOOTER_SIZE, garbage: Math.max(0, blob.size - liveBytes - head.length - packed.length - FOOTER_SIZE) }, tiles: savedTiles, used });
  if (!opts.deferCommit) commitProject(doc, blob);
  opts.onProgress?.(1);
  return blob;
}

/** Check metadata, every referenced chunk/checksum and decoded tile length without rasterizing the document. */
// A Blob never changes, so one that passed is not checked again: Save checks
// before the picker, and writeTo checks again before it writes.
const validated = new WeakSet<object>();
export async function validateProject(file: Bytes, onProgress?: Progress): Promise<void> {
  // A Blob never changes, so one that passed is not checked again. A file read
  // from disk by range can be replaced under us, so it is checked every time.
  const memo = file instanceof Blob;
  if (memo && validated.has(file)) { onProgress?.(1); return; }
  await validateOnce(file, onProgress);
  if (memo) validated.add(file);
}
async function validateOnce(file: Bytes, onProgress?: Progress): Promise<void> {
  const manifest = await readManifest(file);
  if (![manifest.width, manifest.height].every(n => Number.isSafeInteger(n) && n > 0 && n <= MAX_SIDE)) {
    throw new ProjectError('Invalid project dimensions.');
  }
  if (typeof manifest.matte !== 'string' || (manifest.activeId != null && !manifest.layers.some(l => l.id === manifest.activeId))) {
    throw new ProjectError('Invalid document metadata.');
  }
  for (const layer of manifest.layers) {
    migrateScale(layer);
    if (typeof layer.name !== 'string' || typeof layer.visible !== 'boolean' ||
      ![layer.x, layer.y, layer.scaleX, layer.scaleY, layer.rotation, layer.opacity].every(Number.isFinite) || layer.scaleX === 0 || layer.scaleY === 0 ||
      layer.opacity < 0 || layer.opacity > 1 || !BLEND_MODES.includes(layer.blend)) {
      throw new ProjectError('Invalid layer metadata.');
    }
    if (layer.frame && (![layer.frame.x, layer.frame.y, layer.frame.w, layer.frame.h].every(Number.isFinite) || layer.frame.w <= 0 || layer.frame.h <= 0)) {
      throw new ProjectError('Invalid layer frame.');
    }
  }
  const jobs = new Map<string, { at: number; bytes: number }>();
  for (const layer of manifest.layers) for (const surface of [layer.pixels, layer.mask]) {
    if (!surface) continue;
    const positions = new Set<number>();
    for (let i = 0; i < surface.tiles.length; i += 3) {
      const col = surface.tiles[i]!, row = surface.tiles[i + 1]!, at = surface.tiles[i + 2]!;
      const position = row * Math.ceil(surface.w / TILE) + col;
      if (positions.has(position)) throw new ProjectError('Duplicate tile in project.');
      positions.add(position);
      const bytes = Math.min(TILE, surface.w - col * TILE) * Math.min(TILE, surface.h - row * TILE) * 4;
      jobs.set(`${at}:${bytes}`, { at, bytes });
    }
  }
  onProgress?.(0);
  let done = 0;
  for (const { at, bytes } of jobs.values()) {
    const header = readChunkHeader(await readRange(file, at, CHUNK_HEADER_SIZE));
    if (header.length > TILE * TILE * 4 + 1024) throw new ProjectError('Oversized project tile.');
    const chunk = chunkAt(await readRange(file, at, CHUNK_HEADER_SIZE + header.length), 0, [CHUNK.tile, CHUNK.solid]);
    if (chunk.header.type === CHUNK.solid) {
      if (chunk.header.codec !== CODEC.stored || chunk.payload.length !== 4) throw new ProjectError('Invalid solid tile.');
    } else {
      if (chunk.header.codec !== CODEC.deflate) throw new ProjectError('Unknown tile codec.');
      await inflate(chunk.payload, bytes);
    }
    onProgress?.(++done / Math.max(1, jobs.size));
  }
  if (manifest.thumbnail) {
    const at = manifest.thumbnail.offset;
    const head = readChunkHeader(await readRange(file, at, CHUNK_HEADER_SIZE));
    if (head.length > 4 * 1024 * 1024) throw new ProjectError('Oversized project thumbnail.');
    const chunk = chunkAt(await readRange(file, at, CHUNK_HEADER_SIZE + head.length), 0, [CHUNK.thumbnail]);
    if (chunk.header.codec !== CODEC.stored) throw new ProjectError('Invalid thumbnail codec.');
    const bitmap = await createImageBitmap(new Blob([chunk.payload.slice()], { type: 'image/png' }));
    const valid = bitmap.width === manifest.thumbnail.w && bitmap.height === manifest.thumbnail.h;
    bitmap.close();
    if (!valid) throw new ProjectError('Invalid project thumbnail.');
  }
  onProgress?.(1);
}
