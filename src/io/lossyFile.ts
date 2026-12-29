import { migrateScale } from './project';
import { flag } from '../core/flags';
import { attachSurface, snapshotLayer } from '../core/tiles/layer';
import { preservePack, releasePreservedTile } from '../core/tiles/residency';
import { readScratch } from '../core/tiles/scratch';
import { TiledSurface, makeTile, encodeTile, rgba, type Tile, type PackSource } from '../core/tiles/surface';
import { contentBounds, ctx2d, markDirty, markEmpty, newCanvas } from '../core/canvas';
import { rect, union, type Rect } from '../core/rect';
import type { DocState, FlashcardDeck, Layer, Notebook, QuizInfo, Topic } from '../core/types';
import { BLEND_MODES } from '../core/types';
import { cloneTopic, normalizeStoredQuiz } from '../core/quiz';
import { normalizeStoredDeck } from '../core/flashcards';
import {
  CHUNK, CHUNK_HEADER_SIZE, CODEC, CONTAINER_VERSION_V2, ContainerError, FOOTER_MAGIC, FOOTER_SIZE,
  FOOTER_V2_SIZE, HEADER_SIZE, checkHeader, chunkAt, crc32, deflate, inflate, isContainer, readFooter,
  readFooterV2, readHeaderVersion, readRange, readChunkHeader, writeChunkHeader, writeFooter, writeHeader,
} from './container';
import { readProjectV2, writeProjectV2 } from './lossyFileV2';
import { lz4Decompress } from './lz4';
import { CompositeBytes, PrefixBytes, partAt, wholeAsBlob, type Bytes } from './bytes';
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
/** Manifest versions continue the JSON format's numbering, which ended at 6. 8: effects as a list, global light. 10: multi-page notebooks & editable text. 11: notebook topics & solid-fill surfaces. */
const MANIFEST_VERSION = 11;
/** Tile rows per worker job. */
const BAND_ROWS = 4;
const THUMBNAIL_SIDE = 256;
/** The store refuses a preview over 4 MB; one that comes near is stored small instead. */
const PREVIEW_BYTES = 3 * 1024 * 1024;
/**
 * The longest side of the preview worth storing for a document. One that takes
 * a moment to open shows it until its layers are in, so it is made for the
 * screen; a small document is drawn before anyone could see it.
 */
export function previewSide(doc: DocState): number {
  let tiles = 0;
  for (const l of doc.layers) tiles += (l.surface?.tiles.size ?? 0) + (l.maskSurface?.tiles.size ?? 0);
  // A quarter of the document is what the engine's reduced tiles hold.
  return tiles < 200 ? THUMBNAIL_SIDE : Math.min(1600, Math.max(1024, Math.floor(Math.max(doc.width, doc.height) / 4)));
}
/** Limits checked before allocating anything a file asks for. */
const MAX_SIDE = 32767;
const MAX_SURFACE_PIXELS = 268_435_456;
const MAX_TOTAL_PIXELS = 4_000_000_000;
const MAX_MANIFEST_BYTES = 256 * 1024 * 1024;
const MAX_PAGES = 2000;
const MAX_LAYERS_PER_PAGE = 65_536;
const MAX_TOTAL_LAYERS = 65_536;
const MAX_TOTAL_TILE_REFS = 2_000_000;
const MAX_TEXT_RUNS = 100_000;

/** A layer surface: its size, optional uniform fill colour (0xAABBGGRR), and [col, row, chunk offset] for every stored tile. */
interface SurfaceRef {
  w: number;
  h: number;
  fill?: number;
  tiles: number[];
  /**
   * Each tile's chunk length, in the same order as `tiles`. Optional: files
   * written before this field existed do not have it, and the decoder then
   * reads a maximum-sized chunk past the last offset instead.
   */
  lengths?: number[];
  /** Optional stored 1/4-scale (<=64x64) mipmap chunk offsets parallel to `tiles` (0 = none). */
  minis?: number[];
  /** Optional stored 1/4-scale mipmap chunk byte lengths parallel to `minis`. */
  miniLengths?: number[];
}

interface BinLayer extends LayerMeta {
  pixels: SurfaceRef;
  mask: SurfaceRef | null;
}

interface BinPage extends DocMeta {
  layers: BinLayer[];
}

interface Manifest extends DocMeta {
  version: number;
  tileSize: number;
  thumbnail?: { offset: number; w: number; h: number };
  layers: BinLayer[];
  /** Multi-page notebook pages (format 10+). Absent on single-page files. */
  pages?: BinPage[];
  activePage?: number;
  /** Notebook topic groups (format 11+). Absent on older files. */
  topics?: Topic[];
}

function cssToRgbaWord(css: string): number {
  const c = ctx2d(newCanvas(1, 1));
  c.fillStyle = css;
  c.fillRect(0, 0, 1, 1);
  const a = c.getImageData(0, 0, 1, 1).data;
  return ((a[0]! | (a[1]! << 8) | (a[2]! << 16) | (a[3]! << 24)) >>> 0);
}

function wordToHex(word: number): string {
  const r = word & 255;
  const g = (word >>> 8) & 255;
  const b = (word >>> 16) & 255;
  const a = (word >>> 24) & 255;
  if (a === 255) {
    return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
  }
  return rgba(word);
}

interface PackContext { source: PackSource; offsets: Map<number, number>;
  /** Where the quarter-size copies of tiles lie in the file. Without it every save added them all again. */
  minis: Map<number, { at: number; length: number }>; liveBytes: number; garbage: number }
/** The quarter-size copies `source` already holds of these tiles. */
function minisIn(source: PackSource, tiles: Iterable<Tile>): PackContext['minis'] {
  const out: PackContext['minis'] = new Map();
  for (const t of tiles) if (t.packedMini?.source === source) out.set(t.id, { at: t.packedMini.offset, length: t.packedMini.length });
  return out;
}
const appendOffsets = new WeakMap<object, number>();
export function projectAppendOffset(blob: Bytes): number | undefined { return appendOffsets.get(blob); }
const packContexts = new WeakMap<object, PackContext>();
const pendingProjects = new WeakMap<object, { doc: object; context: PackContext; tiles: Map<number, Tile>; used: Map<number, number> }>();

function targetLayers(target: DocState | Notebook): Layer[] {
  return 'pages' in target ? target.pages.flatMap((p) => p.layers) : target.layers;
}

function getPackContext(target: DocState | Notebook): PackContext | undefined {
  return packContexts.get(target) ?? ('pages' in target && target.pages.length === 1 ? packContexts.get(target.pages[0]!) : undefined);
}

/** Publish a prepared pack only after the destination has been verified. */
export function commitProject(doc: DocState | Notebook, blob: Bytes, file: Bytes = blob): void {
  const pending = pendingProjects.get(blob);
  if (!pending || pending.doc !== doc) return;
  pending.context.source.file = file;
  packContexts.set(doc, pending.context);
  if ('pages' in doc) for (const p of doc.pages) packContexts.set(p, pending.context);
  for (const tile of pending.tiles.values()) {
    const at = pending.context.offsets.get(tile.id);
    if (at !== undefined) {
      tile.packed = { file: 'pack', source: pending.context.source, offset: at, length: pending.used.get(tile.id) ?? 0 };
      releasePreservedTile(tile);
    }
    // Same pixels, read from the file that is there now: the old one may be gone from the disk.
    const mini = tile.packedMini && pending.context.minis.get(tile.id);
    if (mini) tile.packedMini = { ...tile.packedMini!, offset: mini.at, length: mini.length, source: pending.context.source };
  }
  pendingProjects.delete(blob);
}

/** Preserve lazy and history readers before a disk file is replaced. */
export async function preserveProjectSource(doc: DocState | Notebook): Promise<void> {
  const context = getPackContext(doc);
  if (context) await preservePack(context.source);
}

/** After an uncertain disk commit, retry with a fresh pack from preserved pixels. */
export function forgetProjectSource(doc: DocState | Notebook): void {
  packContexts.delete(doc);
  if ('pages' in doc) for (const p of doc.pages) packContexts.delete(p);
}
export function rebindProjectSource(doc: DocState | Notebook, file: Bytes): void {
  const context = getPackContext(doc); if (context) context.source.file = file;
  for (const layer of targetLayers(doc)) for (const surface of [layer.surface, layer.maskSurface]) for (const tile of surface?.tiles.values() ?? []) {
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

function thumbnailPng(source: HTMLCanvasElement, side = THUMBNAIL_SIDE): { bytes: Uint8Array; w: number; h: number } {
  const k = Math.min(1, side / Math.max(source.width, source.height));
  const c = newCanvas(source.width * k, source.height * k);
  const x = ctx2d(c);
  x.imageSmoothingQuality = 'high';
  x.drawImage(source, 0, 0, c.width, c.height);
  const b64 = c.toDataURL('image/png').split(',')[1] ?? '';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (bytes.length > PREVIEW_BYTES && side > THUMBNAIL_SIDE) return thumbnailPng(source);
  return { bytes, w: c.width, h: c.height };
}

export interface WriteOptions {
  /** The caller will commit only after a successful, verified save. */
  deferCommit?: boolean;
  /** Write a standalone full pack without mutating live `packContexts` or `pendingProjects` (e.g. crash-recovery journal). */
  isolated?: boolean;
  /** Existing append-only pack; omitted to use the current project pack. */
  base?: Bytes;
  incremental?: boolean;
  /** The flattened document, for the preview stored in the file. */
  thumbnail?: HTMLCanvasElement | null;
  /** The preview's longest side (previewSide). */
  thumbnailSide?: number;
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
  if (flag('lossyFormatV2') && !opts.incremental && !opts.base) {
    return writeProjectV2(doc, opts);
  }
  return wholeAsBlob(await writePagesBytes([doc], 0, [], doc, opts));
}

/** Write a multi-page (or single-page) notebook as a `.lossy` container, returning zero-copy `Bytes` when appending to a lazy source. */
export async function writeNotebookBytes(notebook: Notebook, opts: WriteOptions = {}): Promise<Bytes> {
  const pages = notebook.pages.length ? notebook.pages : [{ width: 1080, height: 1080, matte: '#000000', layers: [], activeId: null }];
  const active = Math.max(0, Math.min(pages.length - 1, notebook.active | 0));
  const topics = (notebook.topics ?? []).map(cloneTopic);
  return writePagesBytes(pages, active, topics, notebook, opts);
}

/** Write a multi-page (or single-page) notebook as a `.lossy` Blob, deduplicating identical tiles across pages. */
export async function writeNotebook(notebook: Notebook, opts: WriteOptions = {}): Promise<Blob> {
  return wholeAsBlob(await writeNotebookBytes(notebook, opts));
}

async function writePagesBytes(pages: readonly DocState[], activePage: number, topics: readonly Topic[], packKey: object, opts: WriteOptions): Promise<Bytes> {
  if (flag('tiles') && pages.some((p) => p.layers.some((l) => l.surface))) {
    return writeTiledPages(pages, activePage, topics, packKey, opts);
  }
  const activeDoc = pages[activePage] ?? pages[0]!;
  const meta = docMeta(activeDoc);

  const parts: BlobPart[] = [writeHeader()];
  let offset = HEADER_SIZE;
  const append = (type: number, codec: number, payload: Uint8Array, crc = crc32(payload)): number => {
    const at = offset;
    parts.push(writeChunkHeader(type, codec, payload.length, crc), payload as BlobPart);
    offset += CHUNK_HEADER_SIZE + payload.length;
    return at;
  };

  // Identical tiles are written once across all layers and pages. The CRC narrows the search; the bytes decide.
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
    const t = thumbnailPng(opts.thumbnail, opts.thumbnailSide);
    thumbnail = { offset: append(CHUNK.thumbnail, CODEC.stored, t.bytes), w: t.w, h: t.h };
  }

  const surface = (canvas: HTMLCanvasElement, solidFill?: string, docW?: number, docH?: number): { ref: SurfaceRef; jobs: Rect[] } => (
    solidFill && docW && docH
      ? { ref: { w: docW, h: docH, fill: cssToRgbaWord(solidFill), tiles: [], lengths: [] }, jobs: [] }
      : { ref: { w: canvas.width, h: canvas.height, tiles: [], lengths: [] }, jobs: bands(canvas) }
  );
  const pagePlans = pages.map((page) => ({
    page,
    layers: page.layers.map(snapshotLayer).map((l) => ({
      layer: l,
      pixels: surface(l.canvas, l.solidFill, page.width, page.height),
      mask: l.mask ? surface(l.mask) : null,
    })),
  }));
  const total = pagePlans.reduce(
    (sum, pp) => sum + pp.layers.reduce((n, p) => n + p.pixels.jobs.length + (p.mask?.jobs.length ?? 0), 0),
    0,
  );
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
          opts.onProgress?.(++done / Math.max(1, total));
        }));
      }
    };
    for (const pp of pagePlans) {
      for (const p of pp.layers) {
        encode(p.layer.canvas, p.pixels);
        if (p.layer.mask && p.mask) encode(p.layer.mask, p.mask);
      }
    }
    await Promise.all(work);
  } finally {
    pool.close();
  }

  const toBinLayers = (items: typeof pagePlans[number]['layers']): BinLayer[] =>
    items.map((p) => ({ ...layerMeta(p.layer), pixels: p.pixels.ref, mask: p.mask?.ref ?? null }));
  const topicField = topics.length ? { topics: topics.map((t) => ({ ...t })) } : {};
  const manifest: Manifest = pages.length === 1
    ? {
      ...meta,
      version: MANIFEST_VERSION,
      tileSize: TILE,
      ...(thumbnail ? { thumbnail } : {}),
      ...topicField,
      layers: toBinLayers(pagePlans[0]!.layers),
    }
    : {
      ...meta,
      version: MANIFEST_VERSION,
      tileSize: TILE,
      ...(thumbnail ? { thumbnail } : {}),
      ...topicField,
      layers: [],
      pages: pagePlans.map((pp) => ({ ...docMeta(pp.page), layers: toBinLayers(pp.layers) })),
      activePage,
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
  const { w, h, fill, tiles, lengths, minis, miniLengths } = s as Partial<SurfaceRef>;
  if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w! < 1 || h! < 1 || w! > MAX_SIDE || h! > MAX_SIDE || (!flag('tiles') && w! * h! > MAX_SURFACE_PIXELS)) throw bad();
  if (fill !== undefined && (!Number.isSafeInteger(fill) || fill < 0 || fill > 0xffffffff)) throw bad();
  if (!Array.isArray(tiles) || tiles.length % 3 !== 0) throw bad();
  const cols = Math.ceil(w! / TILE);
  const rows = Math.ceil(h! / TILE);
  for (let i = 0; i < tiles.length; i += 3) {
    const c = tiles[i], r = tiles[i + 1], at = tiles[i + 2];
    if (!Number.isSafeInteger(c) || !Number.isSafeInteger(r) || !Number.isSafeInteger(at)) throw bad();
    if (c! < 0 || c! >= cols || r! < 0 || r! >= rows || at! < firstChunk || at! > lastChunk) throw bad();
  }
  let validLengths: number[] | undefined;
  if (lengths !== undefined) {
    if (!Array.isArray(lengths) || lengths.length !== tiles.length / 3) throw bad();
    for (const len of lengths) {
      if (!Number.isSafeInteger(len) || len <= 0 || len > TILE * TILE * 4 + 1024) throw bad();
    }
    validLengths = lengths;
  }
  let validMinis: number[] | undefined;
  let validMiniLengths: number[] | undefined;
  if (minis !== undefined && miniLengths !== undefined) {
    if (!Array.isArray(minis) || !Array.isArray(miniLengths) || minis.length !== tiles.length / 3 || miniLengths.length !== minis.length) throw bad();
    for (let i = 0; i < minis.length; i++) {
      const mo = minis[i]!, ml = miniLengths[i]!;
      if (!Number.isSafeInteger(mo) || !Number.isSafeInteger(ml)) throw bad();
      if (mo === 0 && ml === 0) continue;
      if (mo < firstChunk || mo > lastChunk || ml <= CHUNK_HEADER_SIZE || ml > 64 * 64 * 4 + 1024) throw bad();
    }
    validMinis = minis;
    validMiniLengths = miniLengths;
  }
  return {
    w: w!, h: h!,
    ...(fill !== undefined ? { fill } : {}),
    tiles,
    ...(validLengths ? { lengths: validLengths } : {}),
    ...(validMinis && validMiniLengths ? { minis: validMinis, miniLengths: validMiniLengths } : {}),
  };
}

async function readManifest(file: Bytes): Promise<Manifest> {
  if (file.size < HEADER_SIZE + FOOTER_SIZE) throw new ProjectError('That project is incomplete.');
  checkHeader(await readRange(file, 0, HEADER_SIZE));
  const end = readFooter(await readRange(file, file.size - FOOTER_SIZE, FOOTER_SIZE));
  if (end.offset < HEADER_SIZE || end.size < CHUNK_HEADER_SIZE || end.offset + end.size > file.size - FOOTER_SIZE) {
    throw new ProjectError('That project is damaged (manifest location).');
  }
  let raw: unknown;
  if (file instanceof Blob && end.size >= 64 * 1024 && typeof Worker !== 'undefined') {
    const pool = new CodecPool(1);
    try {
      const res = await pool.run(() => [{ op: 'inflate-json', file, offset: end.offset, length: end.size, maxBytes: MAX_MANIFEST_BYTES }, []]);
      if ('json' in res) raw = res.json;
    } catch {
      raw = undefined;
    } finally {
      pool.close();
    }
  }
  if (raw === undefined) {
    const { header, payload } = chunkAt(await readRange(file, end.offset, end.size), 0, [CHUNK.manifest]);
    if (header.codec !== CODEC.deflate) throw new ProjectError('That project uses an unknown manifest codec.');
    try {
      raw = JSON.parse(new TextDecoder().decode(await inflate(payload, MAX_MANIFEST_BYTES, false)));
    } catch (e) {
      throw e instanceof ContainerError ? e : new ProjectError('That project is damaged (manifest is not JSON).');
    }
  }
  const p = checkProject<BinLayer>(raw, MANIFEST_VERSION) as Manifest;
  if (p.version < 7 || p.tileSize !== TILE) throw new ProjectError('That project has an unsupported tile layout.');

  const lastChunk = file.size - FOOTER_SIZE - CHUNK_HEADER_SIZE;
  let pixels = 0;
  let totalLayers = 0;
  let totalTileRefs = 0;
  const checkPageLayers = (layers: BinLayer[]) => {
    if (layers.length > MAX_LAYERS_PER_PAGE || (totalLayers += layers.length) > MAX_TOTAL_LAYERS) {
      throw new ProjectError('That project has too many layers.');
    }
    for (const l of layers) {
      const text = (l as { text?: { runs?: unknown } }).text;
      if (text && Array.isArray(text.runs) && text.runs.length > MAX_TEXT_RUNS) {
        throw new ProjectError('That project has an oversized text layer.');
      }
      l.pixels = checkSurface(l.pixels, HEADER_SIZE, lastChunk);
      totalTileRefs += l.pixels.tiles.length / 3;
      pixels += l.pixels.w * l.pixels.h;
      if (l.mask != null) {
        l.mask = checkSurface(l.mask, HEADER_SIZE, lastChunk);
        totalTileRefs += l.mask.tiles.length / 3;
        // A group's mask covers the document, not its 1×1 placeholder raster.
        if ((l as { kind?: string }).kind !== 'group' && (l.mask.w !== l.pixels.w || l.mask.h !== l.pixels.h)) throw new ProjectError('That project has a mask of the wrong size.');
        pixels += l.mask.w * l.mask.h;
      } else {
        l.mask = null;
      }
      if (totalTileRefs > MAX_TOTAL_TILE_REFS) {
        throw new ProjectError('That project has too many tiles.');
      }
    }
  };

  if (p.topics !== undefined) {
    if (!Array.isArray(p.topics)) throw new ProjectError('That project has invalid topics.');
    const seen = new Set<string>();
    p.topics = p.topics.map((rawTopic) => {
      const t = rawTopic as Partial<Topic> | null;
      if (!t || typeof t !== 'object' || typeof t.id !== 'string' || !t.id || seen.has(t.id) || typeof t.name !== 'string'
        || (t.collapsed !== undefined && typeof t.collapsed !== 'boolean')
        || (t.showQuizMistakes !== undefined && typeof t.showQuizMistakes !== 'boolean')) {
        throw new ProjectError('That project has invalid topics.');
      }
      seen.add(t.id);
      let quizzes: QuizInfo[] | undefined;
      if (t.quizzes !== undefined) {
        if (!Array.isArray(t.quizzes) || t.quizzes.length > 50) throw new ProjectError('That project has invalid chapter quizzes.');
        quizzes = t.quizzes.map((rq) => {
          const q = normalizeStoredQuiz(rq);
          if (!q) throw new ProjectError('That project has invalid chapter quizzes.');
          return q;
        });
      }
      let flashcards: FlashcardDeck[] | undefined;
      if (t.flashcards !== undefined) {
        if (!Array.isArray(t.flashcards) || t.flashcards.length > 50) throw new ProjectError('That project has invalid chapter flashcards.');
        flashcards = t.flashcards.map((rd) => {
          const d = normalizeStoredDeck(rd);
          if (!d) throw new ProjectError('That project has invalid chapter flashcards.');
          return d;
        });
      }
      return {
        id: t.id,
        name: t.name,
        ...(t.collapsed ? { collapsed: true } : {}),
        ...(quizzes?.length ? { quizzes } : {}),
        ...(flashcards?.length ? { flashcards } : {}),
        ...(t.showQuizMistakes ? { showQuizMistakes: true } : {}),
      };
    });
  }

  if (p.pages !== undefined) {
    if (!Array.isArray(p.pages) || p.pages.length < 1) throw new ProjectError('That project has an invalid page list.');
    if (p.pages.length > MAX_PAGES) throw new ProjectError('That project has too many pages.');
    if (p.activePage !== undefined && (!Number.isSafeInteger(p.activePage) || p.activePage < 0 || p.activePage >= p.pages.length)) {
      throw new ProjectError('That project has an invalid active page index.');
    }
    p.pages = p.pages.map((rawPage) => {
      const rec = typeof rawPage === 'object' && rawPage !== null ? rawPage as unknown as Record<string, unknown> : null;
      const checked = checkProject<BinLayer>(
        rec ? { format: p.format, version: p.version, ...rec } : rawPage,
        MANIFEST_VERSION,
      );
      checkPageLayers(checked.layers);
      return checked;
    });
  }
  checkPageLayers(p.layers);
  if (!flag('tiles') && pixels > MAX_TOTAL_PIXELS) throw new ProjectError('That project is larger than this app can hold.');
  return p;
}

/** The preview stored in a `.lossy` file, if it has one. */
export async function readThumbnail(file: Bytes): Promise<Blob | null> {
  try {
    if (file.size >= HEADER_SIZE + FOOTER_V2_SIZE && readHeaderVersion(await readRange(file, 0, HEADER_SIZE)) === CONTAINER_VERSION_V2) {
      const f = readFooterV2(await readRange(file, file.size - FOOTER_V2_SIZE, FOOTER_V2_SIZE));
      if (!f.previewOffset || !f.previewLen) return null;
      const { payload } = chunkAt(await readRange(file, f.previewOffset, f.previewLen), 0, [CHUNK.thumbnail]);
      return new Blob([payload as BlobPart], { type: 'image/png' });
    }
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

export async function readNotebook(file: Bytes, onProgress?: Progress): Promise<Notebook> {
  try {
    if (file.size >= HEADER_SIZE + FOOTER_V2_SIZE && readHeaderVersion(await readRange(file, 0, HEADER_SIZE)) === CONTAINER_VERSION_V2) {
      const doc = await readProjectV2(file);
      onProgress?.(1);
      return { pages: [doc], active: 0 };
    }
    const p = await readManifest(file);
    const binPages: BinPage[] = p.pages?.length ? p.pages : [p];
    const active = Math.max(0, Math.min(binPages.length - 1, p.activePage ?? 0));
    const topics: Topic[] = (p.topics ?? []).map(cloneTopic);
    const topicIds = new Set(topics.map((t) => t.id));

    if (flag('tiles') && flag('lazyOpen')) {
      const source: PackSource = { file }, dedup = new Map<string, Tile>();
      const packed = (ref: SurfaceRef): TiledSurface => {
        const surface = new TiledSurface(ref.w, ref.h, ref.fill ?? 0);
        for (let i = 0; i < ref.tiles.length; i += 3) {
          const col = ref.tiles[i]!, row = ref.tiles[i + 1]!, offset = ref.tiles[i + 2]!;
          const ti = i / 3;
          const length = ref.lengths?.[ti] ?? 0;
          const miniOff = ref.minis?.[ti] ?? 0;
          const miniLen = ref.miniLengths?.[ti] ?? 0;
          const width = Math.min(TILE, ref.w - col * TILE), height = Math.min(TILE, ref.h - row * TILE), key = `${width}:${height}:${offset}`;
          let tile = dedup.get(key);
          if (!tile) {
            const cold = { file: 'pack' as const, offset, length, source };
            const packedMini = miniOff > 0 && miniLen > CHUNK_HEADER_SIZE
              ? { offset: miniOff, length: miniLen, w: Math.max(1, Math.ceil(width / 4)), h: Math.max(1, Math.ceil(height / 4)), source }
              : undefined;
            tile = makeTile(width, height, { cold, packed: cold, ...(packedMini ? { packedMini } : {}) });
            dedup.set(key, tile);
          }
          surface.tiles.set(row * surface.cols + col, tile);
        }
        const bounds = surface.bounds(); if (bounds) markDirty(surface.identity, bounds);
        return surface;
      };
      const docs = binPages.map((bp) => {
        const layers = bp.layers.map((meta) => {
          const surface = packed(meta.pixels), mask = meta.mask ? packed(meta.mask) : undefined;
          return attachSurface(layerFromMeta(meta, surface.identity, mask?.identity ?? null), surface, mask);
        });
        const doc = docFromMeta(bp, layers);
        if (doc.topicId && !topicIds.has(doc.topicId)) delete doc.topicId;
        return doc;
      });
      const packCtx: PackContext = { source, offsets: new Map([...dedup.values()].map(tile => [tile.id, tile.packed!.offset])), minis: minisIn(source, dedup.values()), liveBytes: file.size, garbage: 0 };
      const nb: Notebook = { pages: docs, active, ...(topics.length ? { topics } : {}) };
      packContexts.set(nb, packCtx);
      for (const doc of docs) packContexts.set(doc, packCtx);
      const activeDoc = docs[active] ?? docs[0]!;
      if (p.thumbnail) {
        try {
          const header = readChunkHeader(await readRange(file, p.thumbnail.offset, CHUNK_HEADER_SIZE));
          const { payload } = chunkAt(await readRange(file, p.thumbnail.offset, CHUNK_HEADER_SIZE + header.length), 0, [CHUNK.thumbnail]);
          const bitmap = await createImageBitmap(new Blob([payload.slice()], { type: 'image/png' }));
          activeDoc.preview = newCanvas(bitmap.width, bitmap.height); ctx2d(activeDoc.preview).drawImage(bitmap, 0, 0); bitmap.close();
        } catch { /* A missing optional thumbnail never prevents opening pixels. */ }
      }
      onProgress?.(1);
      return nb;
    }

    // Group each surface's tiles into the bands the workers decode.
    interface Job { canvas: HTMLCanvasElement; ref: SurfaceRef; y0: number; bandHeight: number; tiles: number[]; lengths: number[] }
    const jobs: Job[] = [];
    const surface = (ref: SurfaceRef, allowSolid = false): { canvas: HTMLCanvasElement; solidFill?: string } => {
      if (allowSolid && ref.fill !== undefined && ref.tiles.length === 0) {
        const blank = newCanvas(1, 1);
        markEmpty(blank);
        return { canvas: blank, solidFill: wordToHex(ref.fill) };
      }
      const canvas = newCanvas(ref.w, ref.h);
      markEmpty(canvas);
      if (ref.fill) {
        const c = ctx2d(canvas);
        c.fillStyle = wordToHex(ref.fill);
        c.fillRect(0, 0, ref.w, ref.h);
        markDirty(canvas, rect(0, 0, ref.w, ref.h));
      }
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
      if (bounds) markDirty(canvas, bounds);
      return { canvas };
    };
    const docs = binPages.map((bp) => {
      const layers: Layer[] = bp.layers.map((s) => {
        const px = surface(s.pixels, true);
        const mk = s.mask ? surface(s.mask).canvas : null;
        const l = layerFromMeta(s, px.canvas, mk);
        if (px.solidFill) l.solidFill = px.solidFill;
        return l;
      });
      const doc = docFromMeta(bp, layers);
      if (doc.topicId && !topicIds.has(doc.topicId)) delete doc.topicId;
      return doc;
    });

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
        const c = ctx2d(j.canvas);
        if (j.ref.fill) {
          for (let i = 0; i < j.tiles.length; i += 3) {
            const tx = j.tiles[i]! * TILE, ty = j.tiles[i + 1]! * TILE;
            c.clearRect(tx, ty, Math.min(TILE, j.ref.w - tx), Math.min(TILE, j.ref.h - ty));
          }
        }
        c.drawImage(res.bitmap, 0, j.y0);
        res.bitmap.close();
        onProgress?.(++done / Math.max(1, jobs.length));
      })));
    } finally {
      pool.close();
    }
    onProgress?.(1);
    return { pages: docs, active, ...(topics.length ? { topics } : {}) };
  } catch (e) {
    throw toProjectError(e);
  }
}

export async function readProject(file: Bytes, onProgress?: Progress): Promise<DocState> {
  const nb = await readNotebook(file, onProgress);
  return nb.pages[nb.active] ?? nb.pages[0]!;
}

/**
 * Decode a tile's stored 1/4-scale (<=64x64) mipmap chunk directly from the `.lossy` file
 * without unpacking the full 256×256 tile. Returns premultiplied RGBA bytes ready for GPU upload.
 */
export async function readPackedMini4(tile: Tile): Promise<{ bytes: Uint8Array; w: number; h: number } | null> {
  const pm = tile.packedMini;
  if (!pm) return null;
  try {
    const raw = await readRange(pm.source.file, pm.offset, pm.length);
    const { header, payload } = chunkAt(raw, 0, [CHUNK.mini]);
    const expected = pm.w * pm.h * 4;
    const inflated = header.codec === CODEC.lz4
      ? lz4Decompress(payload, expected + 6)
      : header.codec === CODEC.deflate
        ? await inflate(payload, expected + 6, false)
        : payload;
    // Support both v1 raw RGBA mip chunks and v2 6-byte framed [u16 w, u16 h, u8 mip, u8 pad] mip chunks.
    const straight = inflated.length === expected + 6 ? inflated.subarray(6, 6 + expected) : inflated;
    if (straight.length !== expected) return null;
    const premul = new Uint8Array(expected);
    for (let i = 0; i < expected; i += 4) {
      const a = straight[i + 3]!;
      if (a === 255) {
        premul[i] = straight[i]!; premul[i + 1] = straight[i + 1]!; premul[i + 2] = straight[i + 2]!; premul[i + 3] = 255;
      } else if (a > 0) {
        const k = a / 255;
        premul[i] = Math.round(straight[i]! * k);
        premul[i + 1] = Math.round(straight[i + 1]! * k);
        premul[i + 2] = Math.round(straight[i + 2]! * k);
        premul[i + 3] = a;
      }
    }
    return { bytes: premul, w: pm.w, h: pm.h };
  } catch {
    return null;
  }
}

/** Append only identities absent from the existing pack; old footers remain valid. */
async function writeTiledPages(pages: readonly DocState[], activePage: number, topics: readonly Topic[], packKey: object, opts: WriteOptions): Promise<Bytes> {
  const activeDoc = pages[activePage] ?? pages[0]!;
  const meta = docMeta(activeDoc);
  const isolated = !!opts.isolated;
  let context = isolated ? undefined : packContexts.get(packKey) ?? (pages.length === 1 ? packContexts.get(pages[0]!) : undefined);
  if (!isolated && !context) {
    const tiles = pages.flatMap((p) => p.layers.flatMap((l) => [...(l.surface?.tiles.values() ?? []), ...(l.maskSurface?.tiles.values() ?? [])]));
    const source = tiles.find((t) => t.packed?.source)?.packed?.source;
    if (source) {
      context = { source, offsets: new Map(tiles.filter((t) => t.packed?.source === source).map((t) => [t.id, t.packed!.offset])), minis: minisIn(source, tiles), liveBytes: source.file.size, garbage: 0 };
      packContexts.set(packKey, context);
    }
  }
  const base = isolated || opts.incremental === false ? undefined : opts.base ?? context?.source.file;
  const compact = !isolated && !!base && !!context && context.garbage >= 64 * 1024 * 1024 && context.garbage > context.liveBytes;
  if (!isolated && (compact || !base) && context) {
    await preservePack(context.source);
    context.offsets.clear();
  }
  const canAppend = !isolated && !compact && !!base;
  const appendOffset = canAppend ? base.size : undefined;
  const lazyAppend = canAppend && !(base instanceof Blob);
  const parts: BlobPart[] = canAppend ? (base instanceof Blob ? [base] : []) : [writeHeader()];
  let offset = canAppend ? base.size : HEADER_SIZE;
  const offsets = canAppend && context ? new Map(context.offsets) : new Map<number, number>();
  const savedTiles = new Map<number, Tile>();
  const used = new Map<number, number>();
  // Synchronously clone every TiledSurface at the start so async saves and
  // Save As picker pauses serialize a true point-in-time snapshot.
  const pagePlans = pages.map((page) => ({
    page: { ...page, ...(page.annotations ? { annotations: page.annotations.map((a) => ({ ...a })) } : {}) },
    layers: page.layers.map((l) => {
      const snap = snapshotLayer(l);
      return {
        meta: snap,
        surface: snap.surface ? snap.surface.clone() : undefined,
        maskSurface: snap.maskSurface ? snap.maskSurface.clone() : undefined,
        solidFill: snap.solidFill,
        canvas: snap.surface || snap.solidFill ? undefined : snap.canvas,
        mask: snap.maskSurface ? undefined : snap.mask,
      };
    }),
  }));
  const estTiles = (l: typeof pagePlans[number]['layers'][number]): number => {
    const main = l.surface ? l.surface.tiles.size : (l.solidFill || !l.canvas ? 0 : Math.ceil(l.canvas.width / TILE) * Math.ceil(l.canvas.height / TILE));
    const mask = l.maskSurface ? l.maskSurface.tiles.size : (l.mask ? Math.ceil(l.mask.width / TILE) * Math.ceil(l.mask.height / TILE) : 0);
    return main + mask;
  };
  const total = pagePlans.reduce((sum, pp) => sum + pp.layers.reduce((s, l) => s + estTiles(l), 0), 0);
  let completed = 0;
  opts.onProgress?.(0);
  let liveBytes = HEADER_SIZE;
  const append = (raw: BlobPart, length: number): number => { const at = offset; parts.push(raw); offset += length; return at; };
  const zeroSolidPayload = new Uint8Array(4);
  const zeroSolidHead = writeChunkHeader(CHUNK.solid, CODEC.stored, 4, crc32(zeroSolidPayload));
  const zeroSolidChunk = new Uint8Array(zeroSolidHead.length + 4);
  zeroSolidChunk.set(zeroSolidHead);
  const inFlight = new Map<string, Promise<{ at: number; length: number } | null>>();
  const encodeOne = (tile: Tile, keepEmpty = false): Promise<{ at: number; length: number } | null> => {
    const flightKey = `${tile.id}:${keepEmpty ? 1 : 0}`;
    if (!tile.transient) {
      const existing = inFlight.get(flightKey);
      if (existing) return existing;
    }
    const work = (async (): Promise<{ at: number; length: number } | null> => {
      if (tile.pending) await tile.pending;
      if (tile.solid === 0 && !keepEmpty) return null;
      const track = !tile.transient;
      if (track) savedTiles.set(tile.id, tile);
      let at = track ? offsets.get(tile.id) : undefined;
      let length = tile.packed?.length ?? 0;
      if (!length && tile.packed?.source) {
        tile.packed.length = length = CHUNK_HEADER_SIZE + readChunkHeader(await readRange(tile.packed.source.file, tile.packed.offset, CHUNK_HEADER_SIZE)).length;
      }
      if (at !== undefined && !length) at = undefined;
      if (at === undefined) {
        let raw: Uint8Array<ArrayBuffer> | Blob;
        if (tile.solid === 0 && keepEmpty) raw = zeroSolidChunk;
        else if (tile.warm) raw = tile.warm;
        else if (tile.packed?.source) {
          const packed = tile.packed;
          if (!packed.length) packed.length = CHUNK_HEADER_SIZE + readChunkHeader(await readRange(packed.source!.file, packed.offset, CHUNK_HEADER_SIZE)).length;
          raw = await partAt(packed.source!.file, packed.offset, packed.length);
        } else if (tile.cold?.file === 'scratch') {
          raw = await readScratch(tile.cold);
        } else {
          raw = await encodeTile(tile);
        }
        length = raw instanceof Blob ? raw.size : raw.length;
        if (!length) {
          if (!keepEmpty) return null;
          raw = zeroSolidChunk;
          length = zeroSolidChunk.length;
        }
        at = append(raw, length);
        if (track) offsets.set(tile.id, at);
      }
      if (!track) liveBytes += length;
      else if (!used.has(tile.id)) { used.set(tile.id, length); liveBytes += length; }
      return { at, length };
    })();
    if (!tile.transient) inFlight.set(flightKey, work);
    return work;
  };
  const miniOffsets = canAppend && context ? new Map(context.minis) : new Map<number, { at: number; length: number }>();
  const usedMinis = new Set<number>();
  const encodeMini4 = async (tile: Tile): Promise<{ at: number; length: number } | null> => {
    if (!flag('fileMipTiles') || tile.solid !== undefined) return null;
    /** Kept for the next save, unless the tile was only made for this one, and counted once. */
    const keep = (res: { at: number; length: number }): { at: number; length: number } => {
      if (!tile.transient) miniOffsets.set(tile.id, res);
      if (tile.transient || !usedMinis.has(tile.id)) { usedMinis.add(tile.id); liveBytes += res.length; }
      return res;
    };
    const prev = miniOffsets.get(tile.id);
    if (prev) return keep(prev);
    if (tile.packedMini) {
      // Only a shortcut for opening the file: one that cannot be read any more does not stop a save.
      const raw = await partAt(tile.packedMini.source.file, tile.packedMini.offset, tile.packedMini.length).catch(() => null);
      if (raw) {
        const length = raw instanceof Blob ? raw.size : (raw as Uint8Array).length;
        return keep({ at: append(raw, length), length });
      }
    }
    if (!tile.hot) return null;
    const mw = Math.max(1, Math.ceil(tile.width / 4)), mh = Math.max(1, Math.ceil(tile.height / 4));
    const c = new OffscreenCanvas(mw, mh), g = c.getContext('2d', { willReadFrequently: true });
    if (!g) return null;
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(tile.hot, 0, 0, tile.width, tile.height, 0, 0, mw, mh);
    const rgbaBytes = g.getImageData(0, 0, mw, mh).data;
    const payload = await deflate(new Uint8Array(rgbaBytes.buffer, rgbaBytes.byteOffset, rgbaBytes.byteLength));
    const head = writeChunkHeader(CHUNK.mini, CODEC.deflate, payload.length, crc32(payload));
    const chunk = new Uint8Array(head.length + payload.length);
    chunk.set(head); chunk.set(payload, head.length);
    return keep({ at: append(chunk, chunk.length), length: chunk.length });
  };
  const surface = async (s: TiledSurface): Promise<SurfaceRef> => {
    s.flushRaster();
    const keepEmpty = s.fill !== 0;
    const storeMinis = flag('fileMipTiles') && s.tiles.size >= 4;
    const ref: SurfaceRef = { w: s.width, h: s.height, ...(s.fill ? { fill: s.fill } : {}), tiles: [], lengths: [] };
    const entries = [...s.tiles.entries()];
    const results = new Array<{ col: number; row: number; at: number; length: number; miniAt: number; miniLen: number } | null>(entries.length).fill(null);
    let nextIdx = 0;
    const workers = Math.min(6, entries.length);
    const runWorker = async (): Promise<void> => {
      for (;;) {
        const i = nextIdx++;
        if (i >= entries.length) return;
        const [index, tile] = entries[i]!;
        try {
          const encoded = await encodeOne(tile, keepEmpty);
          if (encoded) {
            const mini = storeMinis ? await encodeMini4(tile) : null;
            results[i] = { col: index % s.cols, row: Math.floor(index / s.cols), at: encoded.at, length: encoded.length, miniAt: mini?.at ?? 0, miniLen: mini?.length ?? 0 };
          }
        } finally {
          opts.onProgress?.(Math.min(1, ++completed / Math.max(1, total)));
        }
      }
    };
    await Promise.all(Array.from({ length: workers }, runWorker));
    let anyMini = false;
    for (const r of results) {
      if (!r) continue;
      ref.tiles.push(r.col, r.row, r.at);
      ref.lengths!.push(r.length);
      if (r.miniAt > 0) anyMini = true;
    }
    if (anyMini) {
      ref.minis = [];
      ref.miniLengths = [];
      for (const r of results) {
        if (!r) continue;
        ref.minis.push(r.miniAt);
        ref.miniLengths.push(r.miniLen);
      }
    }
    return ref;
  };
  const pagesMeta: BinPage[] = [];
  for (const pp of pagePlans) {
    const metadata: BinLayer[] = [];
    for (const layer of pp.layers) {
      let pixels: SurfaceRef;
      if (layer.surface) {
        pixels = await surface(layer.surface);
      } else if (layer.solidFill) {
        pixels = { w: pp.page.width, h: pp.page.height, fill: cssToRgbaWord(layer.solidFill), tiles: [], lengths: [] };
      } else {
        const tmp = TiledSurface.preview(layer.canvas!);
        try { pixels = await surface(tmp); } finally { tmp.release(); }
      }
      let mask: SurfaceRef | null = null;
      if (layer.maskSurface) {
        mask = await surface(layer.maskSurface);
      } else if (layer.mask) {
        const tmpMask = TiledSurface.preview(layer.mask);
        try { mask = await surface(tmpMask); } finally { tmpMask.release(); }
      }
      metadata.push({ ...layerMeta(layer.meta), pixels, mask });
    }
    pagesMeta.push({ ...docMeta(pp.page), layers: metadata });
  }
  let thumbnail: Manifest['thumbnail'];
  if (opts.thumbnail) { const t = thumbnailPng(opts.thumbnail, opts.thumbnailSide); const raw = new Uint8Array(CHUNK_HEADER_SIZE + t.bytes.length); raw.set(writeChunkHeader(CHUNK.thumbnail, CODEC.stored, t.bytes.length, crc32(t.bytes))); raw.set(t.bytes, CHUNK_HEADER_SIZE); thumbnail = { offset: append(raw, raw.length), w: t.w, h: t.h }; liveBytes += raw.length; }
  const topicField = topics.length ? { topics: topics.map((t) => ({ ...t })) } : {};
  const manifest: Manifest = pages.length === 1
    ? { ...meta, version: MANIFEST_VERSION, tileSize: TILE, ...topicField, layers: pagesMeta[0]!.layers, ...(thumbnail ? { thumbnail } : {}) }
    : { ...meta, version: MANIFEST_VERSION, tileSize: TILE, ...topicField, layers: [], pages: pagesMeta, activePage, ...(thumbnail ? { thumbnail } : {}) };
  const packed = await deflate(new TextEncoder().encode(JSON.stringify(manifest)));
  const head = writeChunkHeader(CHUNK.manifest, CODEC.deflate, packed.length, crc32(packed));
  const manifestAt = append(head, head.length); append(packed.slice(), packed.length); parts.push(writeFooter(manifestAt, head.length + packed.length));
  const tailBlob = new Blob(parts, { type: 'application/octet-stream' });
  const out: Bytes = lazyAppend ? new CompositeBytes(base!, tailBlob) : tailBlob;
  if (!isolated) {
    if (appendOffset !== undefined) appendOffsets.set(out, appendOffset);
    const source: PackSource = { file: out };
    pendingProjects.set(out, { doc: packKey, context: { source, offsets, minis: miniOffsets, liveBytes: liveBytes + head.length + packed.length + FOOTER_SIZE, garbage: Math.max(0, out.size - liveBytes - head.length - packed.length - FOOTER_SIZE) }, tiles: savedTiles, used });
    if (!opts.deferCommit) commitProject(packKey as DocState | Notebook, out);
  }
  opts.onProgress?.(1);
  return out;
}

/** Check metadata, every referenced chunk/checksum and decoded tile length without rasterizing the document. */
// A Blob or CompositeBytes never changes, so one that passed from <= sinceOffset
// is not checked again: Save checks before the picker, and writeTo checks again.
const validatedFrom = new WeakMap<object, number>();
export async function validateProject(file: Bytes, onProgress?: Progress, sinceOffset = 0): Promise<void> {
  const memo = file instanceof Blob || file instanceof CompositeBytes;
  if (memo) {
    const prev = validatedFrom.get(file);
    if (prev !== undefined && prev <= sinceOffset) { onProgress?.(1); return; }
  }
  await validateOnce(file, onProgress, sinceOffset);
  if (memo) {
    const prev = validatedFrom.get(file);
    validatedFrom.set(file, prev === undefined ? sinceOffset : Math.min(prev, sinceOffset));
  }
}
async function validateOnce(file: Bytes, onProgress?: Progress, sinceOffset = 0): Promise<void> {
  const manifest = await readManifest(file);
  const pagesToCheck: BinPage[] = manifest.pages?.length ? manifest.pages : [manifest];
  const jobs = new Map<string, { at: number; bytes: number }>();
  for (const page of pagesToCheck) {
    if (![page.width, page.height].every(n => Number.isSafeInteger(n) && n > 0 && n <= MAX_SIDE)) {
      throw new ProjectError('Invalid project dimensions.');
    }
    if (typeof page.matte !== 'string' || (page.activeId != null && !page.layers.some(l => l.id === page.activeId))) {
      throw new ProjectError('Invalid document metadata.');
    }
    for (const layer of page.layers) {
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
    for (const layer of page.layers) for (const surface of [layer.pixels, layer.mask]) {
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
  }
  const checkJobs = sinceOffset > 0 ? [...jobs.values()].filter((j) => j.at >= sinceOffset) : [...jobs.values()];
  onProgress?.(0);
  let done = 0, nextIdx = 0;
  const workers = Math.min(8, checkJobs.length);
  const runCheck = async (): Promise<void> => {
    for (;;) {
      const i = nextIdx++;
      if (i >= checkJobs.length) return;
      const { at, bytes } = checkJobs[i]!;
      const header = readChunkHeader(await readRange(file, at, CHUNK_HEADER_SIZE));
      if (header.length > TILE * TILE * 4 + 1024) throw new ProjectError('Oversized project tile.');
      const chunk = chunkAt(await readRange(file, at, CHUNK_HEADER_SIZE + header.length), 0, [CHUNK.tile, CHUNK.solid]);
      if (chunk.header.type === CHUNK.solid) {
        if (chunk.header.codec !== CODEC.stored || chunk.payload.length !== 4) throw new ProjectError('Invalid solid tile.');
      } else {
        if (chunk.header.codec !== CODEC.deflate) throw new ProjectError('Unknown tile codec.');
        await inflate(chunk.payload, bytes);
      }
      onProgress?.(++done / Math.max(1, checkJobs.length));
    }
  };
  await Promise.all(Array.from({ length: workers }, runCheck));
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

/**
 * Scan backwards inside an append-only `.lossy` file for an earlier intact
 * footer + manifest + validated chunks when the tail was truncated or damaged.
 */
export async function findRecoverableOffset(file: Bytes): Promise<number | null> {
  if (file.size < HEADER_SIZE + FOOTER_SIZE * 2) return null;
  try {
    checkHeader(await readRange(file, 0, HEADER_SIZE));
  } catch {
    return null;
  }
  const magic = new TextEncoder().encode(FOOTER_MAGIC);
  const chunkSize = 256 * 1024;
  let hi = file.size;
  while (hi > HEADER_SIZE + FOOTER_SIZE) {
    const lo = Math.max(HEADER_SIZE, hi - chunkSize - FOOTER_SIZE);
    const slice = await readRange(file, lo, hi - lo);
    for (let i = slice.length - magic.length; i >= 0; i--) {
      let match = true;
      for (let k = 0; k < magic.length; k++) {
        if (slice[i + k] !== magic[k]) { match = false; break; }
      }
      if (!match) continue;
      const endPos = lo + i + magic.length;
      if (endPos >= file.size || endPos < HEADER_SIZE + FOOTER_SIZE) continue;
      try {
        readFooter(await readRange(file, endPos - FOOTER_SIZE, FOOTER_SIZE));
        const prefix = new PrefixBytes(file, endPos);
        await validateProject(prefix);
        return endPos;
      } catch {
        // Continue searching earlier footers.
      }
    }
    if (lo <= HEADER_SIZE) break;
    hi = Math.max(HEADER_SIZE + FOOTER_SIZE, hi - chunkSize);
  }
  return null;
}

/** Recover the most recent intact snapshot from a damaged append-only `.lossy` file. */
export async function recoverNotebook(file: Bytes, onProgress?: Progress): Promise<{ notebook: Notebook; recoveredSize: number } | null> {
  const recoveredSize = await findRecoverableOffset(file);
  if (recoveredSize === null) return null;
  const notebook = await readNotebook(new PrefixBytes(file, recoveredSize), onProgress);
  return { notebook, recoveredSize };
}
