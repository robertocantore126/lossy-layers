/**
 * `.lossy` Container v2: Random-access binary container with:
 *   1. 64-byte footer + single contiguous tail `file.slice()` reading footer,
 *      preview, binary FlatSceneTable, sorted 32-byte TileIndex, and metaJson
 *      in 1 I/O call.
 *   2. Pre-computed 1/2, 1/4, 1/8, 1/16 mipmap pyramid (`mip` 1..4) built via a
 *      single tile readback + 2×2 box-filter TypedArray cascade and compressed
 *      with synchronous LZ4 (`CODEC.lz4`) + 64-bit content-hash deduplication.
 *   3. Coalesced `file.slice()` demand-driven streaming fanned out across
 *      `CodecPool` workers writing directly into `SharedTileSlab` slots.
 *   4. `openFastV2()` for instant Frame-0 startup from `BinarySceneTable` +
 *      `BinaryTileIndex` without blocking on `metaJson` / JS `Layer` hydration.
 */

import { ctx2d, markDirty, newCanvas } from '../core/canvas';
import { groupMasked } from '../core/layerTree';
import { boundsOf, placementOf } from '../core/transform';
import { attachSurface, snapshotLayer } from '../core/tiles/layer';
import { SharedTileSlab, SLAB_TILE_BYTES } from '../core/tiles/sharedSlab';
import { encodeTile, makeTile, TiledSurface, type PackSource, type Tile } from '../core/tiles/surface';
import { BLEND_MODES, type DocState, type Layer } from '../core/types';
import { styleIsActive } from '../effects/style';
import {
  KIND_ADJUSTMENT, KIND_GROUP, KIND_IMAGE,
  SCENE_CACHED_GROUP, SCENE_GROUP_MASKED, SCENE_HAS_BOUNDS, SCENE_HAS_SURFACE,
  SCENE_PASS_THROUGH, SCENE_STYLED, SCENE_STYLED_LEAF, SCENE_VISIBLE,
} from '../gpu/sceneTable';
import { wholeAsBlob, type Bytes } from './bytes';
import { CodecPool } from './codecPool';
import { TILE } from './codecTypes';
import {
  CHUNK, CODEC, CONTAINER_VERSION_V2, ContainerError, FOOTER_V2_SIZE, HEADER_SIZE,
  checkHeader, chunkAt, crc32, deflate, inflate, readFooterV2, readHeaderVersion, readRange,
  writeChunkHeader, writeFooterV2, writeHeader, type FooterV2,
} from './container';
import { lz4Compress, lz4Decompress } from './lz4';
import { docFromMeta, docMeta, layerFromMeta, layerMeta, type DocMeta, type LayerMeta } from './project';

export const SCENE_TABLE_MAGIC = 0x54534c46; // "FLST"
export const TILE_INDEX_MAGIC = 0x58444954;  // "TIDX"
export const TILE_INDEX_RECORD_BYTES = 32;

export const V2_CODEC_STORED = 0;
export const V2_CODEC_DEFLATE = 1;
export const V2_CODEC_LZ4 = 2;
export const V2_CODEC_SOLID = 3;

/** Default tail probe window (256 KB) to fetch footer + preview + binary tables in 1 I/O call. */
const TAIL_PROBE_BYTES = 256 * 1024;

export interface BinarySceneTable {
  docWidth: number;
  docHeight: number;
  activeId: number;
  count: number;
  ids: Int32Array;
  parentIds: Int32Array;
  kind: Uint8Array;
  flags: Uint8Array;
  blend: Uint8Array;
  opacity: Float32Array;
  x: Float32Array;
  y: Float32Array;
  scaleX: Float32Array;
  scaleY: Float32Array;
  rotation: Float32Array;
  bx0: Float32Array;
  by0: Float32Array;
  bx1: Float32Array;
  by1: Float32Array;
}

export interface TileIndexRecord {
  layerId: number;
  /** 0 = pixels, 1 = mask */
  target: 0 | 1;
  /** 0 = 1/1 (256), 1 = 1/2 (128), 2 = 1/4 (64), 3 = 1/8 (32), 4 = 1/16 (16) */
  mip: number;
  tx: number;
  ty: number;
  codecFlags: number;
  /** File byte offset of chunk (or packed RGBA word when codecFlags === V2_CODEC_SOLID). */
  byteOffset: number;
  byteLen: number;
  hashLo: number;
  hashHi: number;
}

export interface CoalescedRange {
  start: number;
  end: number;
  records: TileIndexRecord[];
}

export interface V2WriteOptions {
  thumbnail?: HTMLCanvasElement | null;
  thumbnailSide?: number;
  /** Mip levels to generate (default [1, 2, 3, 4] = 1/2, 1/4, 1/8, 1/16). */
  mipLevels?: readonly number[];
  onProgress?: (fraction: number) => void;
}

// ------------------------------------------------------------ 64-bit hash

export function hashBytes64(data: Uint8Array): { lo: number; hi: number } {
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < data.length; i++) {
    const b = data[i]!;
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((b + i) & 0xff), 0x85ebca6b) >>> 0;
  }
  return { lo: h1, hi: h2 };
}

function packFastChunk(chunkType: number, raw: Uint8Array): { chunk: Uint8Array<ArrayBuffer>; codec: number } {
  const lz = lz4Compress(raw);
  const useLz4 = lz.byteLength < raw.byteLength;
  const payload = useLz4 ? lz : raw;
  const codec = useLz4 ? CODEC.lz4 : CODEC.stored;
  const head = writeChunkHeader(chunkType, codec, payload.byteLength, crc32(payload));
  const chunk = new Uint8Array(head.byteLength + payload.byteLength);
  chunk.set(head);
  chunk.set(payload, head.byteLength);
  return { chunk, codec };
}

async function unpackChunkPayload(codec: number, payload: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (codec === CODEC.lz4) return lz4Decompress(payload, maxBytes);
  if (codec === CODEC.deflate) return inflate(payload, maxBytes, false);
  if (codec === CODEC.stored) return payload;
  throw new ContainerError(`Unsupported chunk codec ${codec}.`);
}

// ------------------------------------------------------------ Binary SceneTable

/**
 * Serialize document layer geometry/flags into a contiguous SoA binary buffer
 * matching `FlatSceneTable` layout (zero JSON.parse needed for viewport culling).
 */
export function encodeSceneTable(doc: DocState): Uint8Array<ArrayBuffer> {
  const n = doc.layers.length;
  const headerBytes = 24;
  const pad4 = (v: number) => (v + 3) & ~3;
  const idsOff = headerBytes;
  const parentOff = idsOff + n * 4;
  const kindOff = parentOff + n * 4;
  const flagsOff = kindOff + pad4(n);
  const blendOff = flagsOff + pad4(n);
  const f32Base = blendOff + pad4(n);
  const totalBytes = f32Base + n * 10 * 4;

  const buf = new ArrayBuffer(totalBytes);
  const v = new DataView(buf);
  v.setUint32(0, SCENE_TABLE_MAGIC, true);
  v.setUint32(4, n, true);
  v.setUint32(8, doc.width, true);
  v.setUint32(12, doc.height, true);
  v.setInt32(16, doc.activeId ?? -1, true);
  v.setUint32(20, 0, true);

  const ids = new Int32Array(buf, idsOff, n);
  const parentIds = new Int32Array(buf, parentOff, n);
  const kind = new Uint8Array(buf, kindOff, n);
  const flags = new Uint8Array(buf, flagsOff, n);
  const blend = new Uint8Array(buf, blendOff, n);
  const opacity = new Float32Array(buf, f32Base + n * 0 * 4, n);
  const xs = new Float32Array(buf, f32Base + n * 1 * 4, n);
  const ys = new Float32Array(buf, f32Base + n * 2 * 4, n);
  const sxs = new Float32Array(buf, f32Base + n * 3 * 4, n);
  const sys = new Float32Array(buf, f32Base + n * 4 * 4, n);
  const rots = new Float32Array(buf, f32Base + n * 5 * 4, n);
  const bx0 = new Float32Array(buf, f32Base + n * 6 * 4, n);
  const by0 = new Float32Array(buf, f32Base + n * 7 * 4, n);
  const bx1 = new Float32Array(buf, f32Base + n * 8 * 4, n);
  const by1 = new Float32Array(buf, f32Base + n * 9 * 4, n);

  for (let i = 0; i < n; i++) {
    const l = doc.layers[i]!;
    ids[i] = l.id;
    parentIds[i] = l.parent ?? -1;
    const k = l.kind === 'group' ? KIND_GROUP : l.kind === 'adjustment' ? KIND_ADJUSTMENT : KIND_IMAGE;
    kind[i] = k;
    blend[i] = Math.max(0, BLEND_MODES.indexOf(l.blend));
    opacity[i] = l.opacity;
    const pl = placementOf(l);
    xs[i] = pl.x;
    ys[i] = pl.y;
    sxs[i] = pl.scaleX;
    sys[i] = pl.scaleY;
    rots[i] = pl.rotation;

    const styled = styleIsActive(l.styles);
    const gMasked = k === KIND_GROUP && groupMasked(l);
    const pt = l.passThrough !== false;
    let f = 0;
    if (l.visible && l.opacity > 0) f |= SCENE_VISIBLE;
    if (pt) f |= SCENE_PASS_THROUGH;
    if (gMasked) f |= SCENE_GROUP_MASKED;
    if (styled) f |= SCENE_STYLED;
    if (l.surface) f |= SCENE_HAS_SURFACE;
    if (k === KIND_GROUP && (!pt || l.opacity < 1 || gMasked || styled)) f |= SCENE_CACHED_GROUP;
    if (k !== KIND_GROUP && styled) f |= SCENE_STYLED_LEAF;

    const w = l.surface?.width ?? l.canvas?.width ?? 0;
    const h = l.surface?.height ?? l.canvas?.height ?? 0;
    if (k !== KIND_GROUP && w > 0 && h > 0) {
      const b = boundsOf(pl, 0, 0, w, h);
      f |= SCENE_HAS_BOUNDS;
      bx0[i] = b.x; by0[i] = b.y; bx1[i] = b.x + b.w; by1[i] = b.y + b.h;
    }
    flags[i] = f;
  }
  return new Uint8Array(buf);
}

export function decodeSceneTable(bytes: Uint8Array): BinarySceneTable {
  if (bytes.byteLength < 24) throw new ContainerError('Corrupt v2 sceneTable header.');
  const aligned = (bytes.byteOffset & 3) === 0 ? bytes : new Uint8Array(bytes);
  const buf = aligned.buffer;
  const base = aligned.byteOffset;
  const v = new DataView(buf, base, aligned.byteLength);
  if (v.getUint32(0, true) !== SCENE_TABLE_MAGIC) throw new ContainerError('Invalid v2 sceneTable magic.');
  const n = v.getUint32(4, true);
  const docWidth = v.getUint32(8, true);
  const docHeight = v.getUint32(12, true);
  const activeId = v.getInt32(16, true);
  const pad4 = (x: number) => (x + 3) & ~3;
  const idsOff = base + 24;
  const parentOff = idsOff + n * 4;
  const kindOff = parentOff + n * 4;
  const flagsOff = kindOff + pad4(n);
  const blendOff = flagsOff + pad4(n);
  const f32Base = blendOff + pad4(n);
  if (f32Base - base + n * 10 * 4 > aligned.byteLength) throw new ContainerError('Truncated v2 sceneTable.');

  return {
    docWidth,
    docHeight,
    activeId,
    count: n,
    ids: new Int32Array(buf, idsOff, n),
    parentIds: new Int32Array(buf, parentOff, n),
    kind: new Uint8Array(buf, kindOff, n),
    flags: new Uint8Array(buf, flagsOff, n),
    blend: new Uint8Array(buf, blendOff, n),
    opacity: new Float32Array(buf, f32Base + n * 0 * 4, n),
    x: new Float32Array(buf, f32Base + n * 1 * 4, n),
    y: new Float32Array(buf, f32Base + n * 2 * 4, n),
    scaleX: new Float32Array(buf, f32Base + n * 3 * 4, n),
    scaleY: new Float32Array(buf, f32Base + n * 4 * 4, n),
    rotation: new Float32Array(buf, f32Base + n * 5 * 4, n),
    bx0: new Float32Array(buf, f32Base + n * 6 * 4, n),
    by0: new Float32Array(buf, f32Base + n * 7 * 4, n),
    bx1: new Float32Array(buf, f32Base + n * 8 * 4, n),
    by1: new Float32Array(buf, f32Base + n * 9 * 4, n),
  };
}

// ------------------------------------------------------------ Binary TileIndex

function compareRecords(a: TileIndexRecord, b: TileIndexRecord): number {
  return (a.layerId - b.layerId)
    || (a.target - b.target)
    || (a.mip - b.mip)
    || (a.ty - b.ty)
    || (a.tx - b.tx);
}

/** Encode sorted 32-byte tile directory records into a binary buffer. */
export function encodeTileIndex(records: TileIndexRecord[]): Uint8Array<ArrayBuffer> {
  const sorted = records.slice().sort(compareRecords);
  const buf = new ArrayBuffer(16 + sorted.length * TILE_INDEX_RECORD_BYTES);
  const v = new DataView(buf);
  v.setUint32(0, TILE_INDEX_MAGIC, true);
  v.setUint32(4, sorted.length, true);
  v.setUint32(8, TILE_INDEX_RECORD_BYTES, true);
  v.setUint32(12, 0, true);
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i]!;
    const o = 16 + i * TILE_INDEX_RECORD_BYTES;
    v.setUint32(o, r.layerId >>> 0, true);
    v.setUint8(o + 4, r.target);
    v.setUint8(o + 5, r.mip);
    v.setUint16(o + 6, r.tx, true);
    v.setUint16(o + 8, r.ty, true);
    v.setUint16(o + 10, r.codecFlags, true);
    v.setUint32(o + 12, r.byteOffset % 0x1_0000_0000, true);
    v.setUint32(o + 16, Math.floor(r.byteOffset / 0x1_0000_0000), true);
    v.setUint32(o + 20, r.byteLen >>> 0, true);
    v.setUint32(o + 24, r.hashLo >>> 0, true);
    v.setUint32(o + 28, r.hashHi >>> 0, true);
  }
  return new Uint8Array(buf);
}

/** Random-access O(log T) binary tile index over the raw decoded bytes. */
export class BinaryTileIndex {
  readonly count: number;
  private readonly view: DataView;

  constructor(bytes: Uint8Array) {
    if (bytes.byteLength < 16) throw new ContainerError('Corrupt v2 tileIndex header.');
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (this.view.getUint32(0, true) !== TILE_INDEX_MAGIC) throw new ContainerError('Invalid v2 tileIndex magic.');
    this.count = this.view.getUint32(4, true);
    if (16 + this.count * TILE_INDEX_RECORD_BYTES > bytes.byteLength) {
      throw new ContainerError('Truncated v2 tileIndex.');
    }
  }

  at(index: number): TileIndexRecord {
    const o = 16 + index * TILE_INDEX_RECORD_BYTES;
    const v = this.view;
    return {
      layerId: v.getUint32(o, true),
      target: (v.getUint8(o + 4) ? 1 : 0) as 0 | 1,
      mip: v.getUint8(o + 5),
      tx: v.getUint16(o + 6, true),
      ty: v.getUint16(o + 8, true),
      codecFlags: v.getUint16(o + 10, true),
      byteOffset: v.getUint32(o + 12, true) + v.getUint32(o + 16, true) * 0x1_0000_0000,
      byteLen: v.getUint32(o + 20, true),
      hashLo: v.getUint32(o + 24, true),
      hashHi: v.getUint32(o + 28, true),
    };
  }

  private cmpKey(index: number, layerId: number, target: number, mip: number, ty: number, tx: number): number {
    const o = 16 + index * TILE_INDEX_RECORD_BYTES;
    const v = this.view;
    const d0 = v.getUint32(o, true) - layerId; if (d0) return d0;
    const d1 = v.getUint8(o + 4) - target; if (d1) return d1;
    const d2 = v.getUint8(o + 5) - mip; if (d2) return d2;
    const d3 = v.getUint16(o + 8, true) - ty; if (d3) return d3;
    return v.getUint16(o + 6, true) - tx;
  }

  /** O(log T) exact lookup for (layerId, target, mip, tx, ty). */
  lookup(layerId: number, target: 0 | 1, mip: number, tx: number, ty: number): TileIndexRecord | null {
    let lo = 0, hi = this.count - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const c = this.cmpKey(mid, layerId, target, mip, ty, tx);
      if (c === 0) return this.at(mid);
      if (c < 0) lo = mid + 1; else hi = mid - 1;
    }
    return null;
  }

  /** Return all records for a given (layerId, target, mip) within tile rect [tx0, tx1) x [ty0, ty1). */
  queryLayerMip(layerId: number, target: 0 | 1, mip: number, tx0 = 0, ty0 = 0, tx1 = 0xffff, ty1 = 0xffff): TileIndexRecord[] {
    let lo = 0, hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.cmpKey(mid, layerId, target, mip, ty0, tx0) < 0) lo = mid + 1;
      else hi = mid;
    }
    const out: TileIndexRecord[] = [];
    for (let i = lo; i < this.count; i++) {
      const r = this.at(i);
      if (r.layerId !== layerId || r.target !== target || r.mip !== mip || r.ty >= ty1) break;
      if (r.tx >= tx0 && r.tx < tx1 && r.ty >= ty0) out.push(r);
    }
    return out;
  }
}

/** Merge adjacent file byte ranges within `maxGap` bytes to minimize `file.slice()` I/O calls. */
export function coalesceRanges(records: readonly TileIndexRecord[], maxGap = 65536): CoalescedRange[] {
  const disk = records.filter(r => r.codecFlags !== V2_CODEC_SOLID && r.byteLen > 0)
    .sort((a, b) => a.byteOffset - b.byteOffset);
  const out: CoalescedRange[] = [];
  for (const r of disk) {
    const start = r.byteOffset, end = r.byteOffset + r.byteLen;
    const prev = out[out.length - 1];
    if (prev && start <= prev.end + maxGap) {
      if (end > prev.end) prev.end = end;
      prev.records.push(r);
    } else {
      out.push({ start, end, records: [r] });
    }
  }
  return out;
}

// ------------------------------------------------------------ Fast 2x2 Mip Cascade (1 readback per tile)

let mipScratchCanvas: OffscreenCanvas | null = null;
let mipScratchCtx: OffscreenCanvasRenderingContext2D | null = null;

function readBitmapOnce(hot: ImageBitmap, w: number, h: number): Uint8Array | null {
  if (!mipScratchCanvas) {
    mipScratchCanvas = new OffscreenCanvas(TILE, TILE);
    mipScratchCtx = mipScratchCanvas.getContext('2d', { willReadFrequently: true });
  }
  const g = mipScratchCtx;
  if (!g) return null;
  g.clearRect(0, 0, w, h);
  g.drawImage(hot, 0, 0, w, h, 0, 0, w, h);
  const rgba = g.getImageData(0, 0, w, h).data;
  return new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
}

/** Pure TypedArray 2×2 box filter downsampling (handles odd edge dimensions). */
export function downsample2x2(src: Uint8Array, sw: number, sh: number): { bytes: Uint8Array; w: number; h: number } {
  const dw = Math.max(1, (sw + 1) >>> 1);
  const dh = Math.max(1, (sh + 1) >>> 1);
  const dst = new Uint8Array(dw * dh * 4);
  for (let dy = 0; dy < dh; dy++) {
    const sy0 = dy << 1;
    const sy1 = sy0 + 1 < sh ? sy0 + 1 : sy0;
    const row0 = sy0 * sw * 4;
    const row1 = sy1 * sw * 4;
    const dRow = dy * dw * 4;
    for (let dx = 0; dx < dw; dx++) {
      const sx0 = (dx << 1) * 4;
      const sx1 = ((dx << 1) + 1 < sw ? (dx << 1) + 1 : (dx << 1)) * 4;
      const p00 = row0 + sx0;
      const p10 = row0 + sx1;
      const p01 = row1 + sx0;
      const p11 = row1 + sx1;
      const o = dRow + dx * 4;
      dst[o]     = (src[p00]!     + src[p10]!     + src[p01]!     + src[p11]!     + 2) >>> 2;
      dst[o + 1] = (src[p00 + 1]! + src[p10 + 1]! + src[p01 + 1]! + src[p11 + 1]! + 2) >>> 2;
      dst[o + 2] = (src[p00 + 2]! + src[p10 + 2]! + src[p01 + 2]! + src[p11 + 2]! + 2) >>> 2;
      dst[o + 3] = (src[p00 + 3]! + src[p10 + 3]! + src[p01 + 3]! + src[p11 + 3]! + 2) >>> 2;
    }
  }
  return { bytes: dst, w: dw, h: dh };
}

/**
 * Generate and LZ4-compress the entire mipmap pyramid (`mip 1..maxMip`) from a single
 * tile readback via a 2×2 box-filter cascade (`256 → 128 → 64 → 32 → 16`).
 */
function encodeMipPyramid(
  hot: ImageBitmap,
  tileW: number,
  tileH: number,
  mipLevels: readonly number[],
): { mip: number; chunk: Uint8Array<ArrayBuffer>; codec: number; hash: { lo: number; hi: number } }[] {
  if (mipLevels.length === 0) return [];
  const base = readBitmapOnce(hot, tileW, tileH);
  if (!base) return [];
  const maxMip = Math.max(...mipLevels);
  const want = new Set(mipLevels);
  const out: { mip: number; chunk: Uint8Array<ArrayBuffer>; codec: number; hash: { lo: number; hi: number } }[] = [];

  let curBytes = base;
  let curW = tileW;
  let curH = tileH;
  for (let mip = 1; mip <= maxMip; mip++) {
    const next = downsample2x2(curBytes, curW, curH);
    curBytes = next.bytes;
    curW = next.w;
    curH = next.h;
    if (!want.has(mip)) continue;

    const hash = hashBytes64(curBytes);
    const framed = new Uint8Array(6 + curBytes.byteLength);
    const dv = new DataView(framed.buffer);
    dv.setUint16(0, curW, true);
    dv.setUint16(2, curH, true);
    dv.setUint8(4, mip);
    dv.setUint8(5, 0);
    framed.set(curBytes, 6);
    const { chunk, codec } = packFastChunk(CHUNK.mini, framed);
    out.push({ mip, chunk, codec, hash });
  }
  return out;
}

/** Decode a v2 mip chunk (mip 1..4, LZ4 / deflate / stored) from raw chunk bytes. */
export async function decodeMipChunkV2(chunkBytes: Uint8Array): Promise<{ w: number; h: number; mip: number; bytes: Uint8Array }> {
  const { header, payload } = chunkAt(chunkBytes, 0, [CHUNK.mini]);
  const framed = await unpackChunkPayload(header.codec, payload, 6 + 128 * 128 * 4);
  if (framed.byteLength < 6) throw new ContainerError('Corrupt v2 mip chunk.');
  const dv = new DataView(framed.buffer, framed.byteOffset, 6);
  const w = dv.getUint16(0, true);
  const h = dv.getUint16(2, true);
  const mip = dv.getUint8(4);
  const bytes = framed.subarray(6, 6 + w * h * 4);
  return { w, h, mip, bytes };
}

// ------------------------------------------------------------ Single-Tail Read & Fast Startup

interface TailBundle {
  footer: FooterV2;
  tailStart: number;
  tailBytes: Uint8Array;
  ioCalls: number;
  bytesRead: number;
}

/**
 * Fetch the 64-byte footer plus all contiguous tail chunks (preview, sceneTable,
 * tileIndex, metaJson) in 1 `file.slice()` call (or 2 if the tail exceeds 256 KB).
 */
async function readTailV2(file: Bytes): Promise<TailBundle> {
  if (file.size < HEADER_SIZE + FOOTER_V2_SIZE) throw new ContainerError('Truncated v2 file.');
  const probeLen = Math.min(file.size, TAIL_PROBE_BYTES);
  const probeStart = file.size - probeLen;
  const probe = await readRange(file, probeStart, probeLen);
  const footer = readFooterV2(probe.subarray(probe.byteLength - FOOTER_V2_SIZE));

  // Find earliest offset among the tail metadata chunks.
  let minOff = file.size - FOOTER_V2_SIZE;
  if (footer.previewOffset > 0 && footer.previewOffset < minOff) minOff = footer.previewOffset;
  if (footer.sceneTableOffset > 0 && footer.sceneTableOffset < minOff) minOff = footer.sceneTableOffset;
  if (footer.tileIndexOffset > 0 && footer.tileIndexOffset < minOff) minOff = footer.tileIndexOffset;
  if (footer.metaJsonOffset > 0 && footer.metaJsonOffset < minOff) minOff = footer.metaJsonOffset;

  if (minOff >= probeStart) {
    return { footer, tailStart: probeStart, tailBytes: probe, ioCalls: 1, bytesRead: probe.byteLength };
  }

  // Tail exceeds 256 KB (e.g. huge 10,000-layer document): fetch the missing prefix in 1 call.
  const missingLen = probeStart - minOff;
  const prefix = await readRange(file, minOff, missingLen);
  const combined = new Uint8Array(missingLen + probe.byteLength);
  combined.set(prefix, 0);
  combined.set(probe, missingLen);
  return { footer, tailStart: minOff, tailBytes: combined, ioCalls: 2, bytesRead: combined.byteLength };
}

function sliceTail(bundle: TailBundle, offset: number, length: number): Uint8Array {
  const rel = offset - bundle.tailStart;
  if (rel < 0 || rel + length > bundle.tailBytes.byteLength) {
    throw new ContainerError('v2 tail chunk out of range.');
  }
  return bundle.tailBytes.subarray(rel, rel + length);
}

export interface V2OpenedIndex {
  footer: FooterV2;
  sceneTable: BinarySceneTable;
  tileIndex: BinaryTileIndex;
  ioCalls: number;
  bytesRead: number;
}

/** Read ONLY the 64-byte footer + startup composite preview (1 file.slice() when tail <= 256 KB). */
export async function readPreviewV2(file: Bytes): Promise<{ bitmap: ImageBitmap; bytesRead: number } | null> {
  if (file.size < HEADER_SIZE + FOOTER_V2_SIZE) return null;
  const footBytes = await readRange(file, file.size - FOOTER_V2_SIZE, FOOTER_V2_SIZE);
  const footer = readFooterV2(footBytes);
  if (!footer.previewOffset || !footer.previewLen) return null;
  const chunk = await readRange(file, footer.previewOffset, footer.previewLen);
  const { payload } = chunkAt(chunk, 0, [CHUNK.thumbnail]);
  const bitmap = await createImageBitmap(new Blob([payload as BlobPart], { type: 'image/png' }));
  return { bitmap, bytesRead: FOOTER_V2_SIZE + footer.previewLen };
}

/** Read binary SceneTable + binary TileIndex via single-tail read (zero tile pixels read). */
export async function readIndexV2(file: Bytes): Promise<V2OpenedIndex> {
  const bundle = await readTailV2(file);
  const { footer } = bundle;
  const stC = chunkAt(sliceTail(bundle, footer.sceneTableOffset, footer.sceneTableLen), 0, [CHUNK.sceneTable]);
  const tiC = chunkAt(sliceTail(bundle, footer.tileIndexOffset, footer.tileIndexLen), 0, [CHUNK.tileIndex]);
  const [stBytes, tiBytes] = await Promise.all([
    unpackChunkPayload(stC.header.codec, stC.payload, 64 * 1024 * 1024),
    unpackChunkPayload(tiC.header.codec, tiC.payload, 128 * 1024 * 1024),
  ]);
  return {
    footer,
    sceneTable: decodeSceneTable(stBytes),
    tileIndex: new BinaryTileIndex(tiBytes),
    ioCalls: bundle.ioCalls,
    bytesRead: FOOTER_V2_SIZE + footer.sceneTableLen + footer.tileIndexLen,
  };
}

// ------------------------------------------------------------ Parallel Worker Streaming

let sharedStreamPool: CodecPool | null = null;
function getStreamPool(): CodecPool {
  return sharedStreamPool ??= new CodecPool(Math.min(6, Math.max(2, (navigator.hardwareConcurrency || 4) - 1)));
}

export interface StreamedMipTile {
  record: TileIndexRecord;
  w: number;
  h: number;
  bytes: Uint8Array;
  slabSlot?: number;
}

/**
 * Demand-driven `file.slice()` streaming for a set of `TileIndexRecord`s.
 * Coalesces adjacent ranges within 64 KB and fans them out across `CodecPool`
 * workers writing directly into `SharedTileSlab` slots (zero copy when COI).
 */
export async function streamMipTilesV2(
  file: Bytes,
  records: readonly TileIndexRecord[],
  slab?: SharedTileSlab | null,
): Promise<{
  decoded: StreamedMipTile[];
  rangeReads: number;
  bytesRead: number;
  usedWorkers: boolean;
}> {
  const ranges = coalesceRanges(records);
  if (ranges.length === 0) return { decoded: [], rangeReads: 0, bytesRead: 0, usedWorkers: false };

  const decoded: StreamedMipTile[] = [];
  let bytesRead = 0;

  // Worker fast path for Blob files in browser/worker environments.
  if (file instanceof Blob && typeof Worker !== 'undefined') {
    const pool = getStreamPool();
    await Promise.all(ranges.map(async (range) => {
      const mipRecs = range.records.filter(r => r.mip > 0);
      if (mipRecs.length === 0) return;

      // Pre-claim SharedTileSlab slots so workers write straight into shared memory with zero copy.
      const claimedSlots = slab ? slab.alloc(mipRecs.length) : null;
      const reqRecs = mipRecs.map((rec, i) => ({
        localOff: rec.byteOffset - range.start,
        byteLen: rec.byteLen,
        ...(claimedSlots ? { slabSlot: claimedSlots[i]! } : {}),
      }));

      try {
        const res = await pool.run(() => [{
          op: 'decode-v2-mip-range',
          file,
          start: range.start,
          end: range.end,
          records: reqRecs,
          ...(claimedSlots && slab ? { slabBuffer: slab.buffer, slabSlotCount: slab.slotCount } : {}),
        }, []]);
        if (!('v2Mips' in res)) throw new Error('Unexpected codec worker response for v2 mip range.');
        bytesRead += res.bytesRead;
        for (let i = 0; i < res.v2Mips.length; i++) {
          const m = res.v2Mips[i]!;
          const rec = mipRecs[i]!;
          if (m.slabSlot !== undefined && slab) {
            decoded.push({
              record: rec,
              w: m.w,
              h: m.h,
              bytes: slab.view(m.slabSlot).subarray(0, m.byteLen),
              slabSlot: m.slabSlot,
            });
          } else if (m.buf) {
            decoded.push({
              record: rec,
              w: m.w,
              h: m.h,
              bytes: new Uint8Array(m.buf, 0, m.byteLen),
            });
          }
        }
      } catch (err) {
        if (claimedSlots && slab) slab.freeAll(claimedSlots);
        throw err;
      }
    }));
    return { decoded, rangeReads: ranges.length, bytesRead, usedWorkers: true };
  }

  // Fallback for non-Blob `Bytes` (still synchronous LZ4 decode!).
  await Promise.all(ranges.map(async (range) => {
    const slice = await readRange(file, range.start, range.end - range.start);
    bytesRead += slice.byteLength;
    for (const rec of range.records) {
      if (rec.mip <= 0) continue;
      const localOff = rec.byteOffset - range.start;
      const chunkBytes = slice.subarray(localOff, localOff + rec.byteLen);
      const mip = await decodeMipChunkV2(chunkBytes);
      let slabSlot: number | undefined;
      let outBytes = mip.bytes;
      if (slab && mip.bytes.byteLength <= SLAB_TILE_BYTES) {
        const claimed = slab.alloc(1);
        if (claimed) {
          slabSlot = claimed[0]!;
          const view = slab.view(slabSlot);
          view.set(mip.bytes);
          outBytes = view.subarray(0, mip.bytes.byteLength);
        }
      }
      decoded.push({ record: rec, w: mip.w, h: mip.h, bytes: outBytes, slabSlot });
    }
  }));

  return { decoded, rangeReads: ranges.length, bytesRead, usedWorkers: false };
}

// ------------------------------------------------------------ Instant Frame-0 Open API

export interface FastOpenV2 {
  footer: FooterV2;
  preview: ImageBitmap | null;
  sceneTable: BinarySceneTable;
  tileIndex: BinaryTileIndex;
  ioCalls: number;
  bytesRead: number;
  /** Cull visible layers via BinarySceneTable AABBs and stream only intersecting viewport mip tiles. */
  streamViewportMips(
    viewport: { x: number; y: number; w: number; h: number },
    mip: number,
    slab?: SharedTileSlab | null,
  ): Promise<{
    visibleLayers: number;
    decoded: StreamedMipTile[];
    rangeReads: number;
    bytesRead: number;
    usedWorkers: boolean;
  }>;
  /** Lazily hydrate full DocState from already-fetched tail metaJson (0 extra I/O). */
  hydrateDoc(): Promise<DocState>;
}

/**
 * Instant Frame-0 opener for `.lossy` v2 files:
 * Performs 1 contiguous tail `file.slice()` to return the startup composite preview,
 * binary `FlatSceneTable`, and `BinaryTileIndex` without parsing `metaJson` or
 * allocating JS `Layer` objects.
 */
export async function openFastV2(file: Bytes): Promise<FastOpenV2> {
  const bundle = await readTailV2(file);
  const { footer } = bundle;
  const stC = chunkAt(sliceTail(bundle, footer.sceneTableOffset, footer.sceneTableLen), 0, [CHUNK.sceneTable]);
  const tiC = chunkAt(sliceTail(bundle, footer.tileIndexOffset, footer.tileIndexLen), 0, [CHUNK.tileIndex]);

  const previewPromise: Promise<ImageBitmap | null> = footer.previewOffset && footer.previewLen
    ? (() => {
      const { payload } = chunkAt(sliceTail(bundle, footer.previewOffset, footer.previewLen), 0, [CHUNK.thumbnail]);
      return createImageBitmap(new Blob([payload as BlobPart], { type: 'image/png' })).catch(() => null);
    })()
    : Promise.resolve(null);

  const [stBytes, tiBytes, preview] = await Promise.all([
    unpackChunkPayload(stC.header.codec, stC.payload, 64 * 1024 * 1024),
    unpackChunkPayload(tiC.header.codec, tiC.payload, 128 * 1024 * 1024),
    previewPromise,
  ]);
  const sceneTable = decodeSceneTable(stBytes);
  const tileIndex = new BinaryTileIndex(tiBytes);

  let hydrated: Promise<DocState> | null = null;

  return {
    footer,
    preview,
    sceneTable,
    tileIndex,
    ioCalls: bundle.ioCalls,
    bytesRead: bundle.bytesRead,
    async streamViewportMips(viewport, mip, slab) {
      const vx0 = viewport.x, vy0 = viewport.y;
      const vx1 = viewport.x + viewport.w, vy1 = viewport.y + viewport.h;
      const records: TileIndexRecord[] = [];
      let visibleLayers = 0;

      for (let i = 0; i < sceneTable.count; i++) {
        const f = sceneTable.flags[i]!;
        if ((f & SCENE_VISIBLE) === 0 || (f & SCENE_HAS_BOUNDS) === 0) continue;
        if (sceneTable.bx1[i]! <= vx0 || sceneTable.bx0[i]! >= vx1 || sceneTable.by1[i]! <= vy0 || sceneTable.by0[i]! >= vy1) {
          continue;
        }
        visibleLayers++;
        const layerId = sceneTable.ids[i]!;
        // Conservative tile bounds in layer space (axis-aligned approximation for fast initial stream).
        const sx = Math.abs(sceneTable.scaleX[i]!) || 1;
        const sy = Math.abs(sceneTable.scaleY[i]!) || 1;
        const lx0 = Math.max(0, Math.floor((vx0 - sceneTable.x[i]!) / sx / TILE));
        const ly0 = Math.max(0, Math.floor((vy0 - sceneTable.y[i]!) / sy / TILE));
        const lx1 = Math.max(lx0 + 1, Math.ceil((vx1 - sceneTable.x[i]!) / sx / TILE));
        const ly1 = Math.max(ly0 + 1, Math.ceil((vy1 - sceneTable.y[i]!) / sy / TILE));
        const recs = tileIndex.queryLayerMip(layerId, 0, mip, lx0, ly0, lx1, ly1);
        for (const r of recs) records.push(r);
      }

      const res = await streamMipTilesV2(file, records, slab);
      return { visibleLayers, ...res };
    },
    hydrateDoc() {
      return hydrated ??= hydrateDocFromTail(file, bundle, tileIndex, preview);
    },
  };
}

// ------------------------------------------------------------ Full v2 Write & Read

interface V2MetaJson {
  version: number;
  doc: DocMeta;
  layers: (LayerMeta & {
    pw: number; ph: number; pFill?: number;
    mw?: number; mh?: number; mFill?: number;
  })[];
}

function previewPngBytes(source: HTMLCanvasElement, side = 512): Uint8Array<ArrayBuffer> {
  const k = Math.min(1, side / Math.max(1, source.width, source.height));
  const c = newCanvas(Math.max(1, Math.round(source.width * k)), Math.max(1, Math.round(source.height * k)));
  const g = ctx2d(c);
  g.imageSmoothingQuality = 'high';
  g.drawImage(source, 0, 0, c.width, c.height);
  const b64 = c.toDataURL('image/png').split(',')[1] ?? '';
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Write a `DocState` as a `.lossy` Container v2 Blob with mip-banded contiguous disk layout. */
export async function writeProjectV2(doc: DocState, opts: V2WriteOptions = {}): Promise<Blob> {
  const mipLevels = opts.mipLevels ?? [1, 2, 3, 4];
  const maxBucket = Math.max(0, ...mipLevels);
  // Group chunks by mip level (0 = full, 1 = 1/2, 2 = 1/4, 3 = 1/8, 4 = 1/16) so
  // coalesced viewport mip reads fetch 100% dense mip bytes without reading full-res tiles.
  const bucketParts: BlobPart[][] = Array.from({ length: maxBucket + 1 }, () => []);
  const bucketLen = new Array<number>(maxBucket + 1).fill(0);
  const appendBucket = (mip: number, raw: BlobPart, len: number): number => {
    const at = bucketLen[mip]!;
    bucketParts[mip]!.push(raw);
    bucketLen[mip] = at + len;
    return at;
  };

  const dedup = new Map<string, { at: number; len: number; codec: number; hash: { lo: number; hi: number } }>();
  const tileRecords: TileIndexRecord[] = [];
  const metaLayers: V2MetaJson['layers'] = [];

  const writeSurface = async (layerId: number, target: 0 | 1, surf: TiledSurface): Promise<void> => {
    surf.flushRaster();
    const entries = [...surf.tiles.entries()];
    if (entries.length === 0) return;

    // Encode full tiles with bounded concurrency (6 workers); build 2x2 mip pyramids via single readback + LZ4.
    let nextIdx = 0;
    const workers = Math.min(6, entries.length);
    const runWorker = async (): Promise<void> => {
      for (;;) {
        const i = nextIdx++;
        if (i >= entries.length) return;
        const [index, tile] = entries[i]!;
        const tx = index % surf.cols;
        const ty = Math.floor(index / surf.cols);
        if (tile.solid !== undefined) {
          if (tile.solid === 0 && surf.fill === 0) continue;
          tileRecords.push({
            layerId, target, mip: 0, tx, ty,
            codecFlags: V2_CODEC_SOLID,
            byteOffset: tile.solid >>> 0,
            byteLen: 0,
            hashLo: tile.solid >>> 0,
            hashHi: 0,
          });
          continue;
        }
        const raw = await encodeTile(tile);
        const hash = hashBytes64(raw);
        const key = `0:${hash.lo}:${hash.hi}:${raw.length}`;
        let entry = dedup.get(key);
        if (!entry) {
          const at = appendBucket(0, raw, raw.length);
          entry = { at, len: raw.length, codec: V2_CODEC_DEFLATE, hash };
          dedup.set(key, entry);
        }
        tileRecords.push({
          layerId, target, mip: 0, tx, ty,
          codecFlags: entry.codec,
          byteOffset: entry.at,
          byteLen: entry.len,
          hashLo: hash.lo,
          hashHi: hash.hi,
        });

        // Pre-compute 1/2, 1/4, 1/8, 1/16 mipmap pyramid with 1 readback + 2×2 cascade + synchronous LZ4.
        if (tile.hot && mipLevels.length > 0) {
          const pyramid = encodeMipPyramid(tile.hot, tile.width, tile.height, mipLevels);
          for (const m of pyramid) {
            const mKey = `${m.mip}:${m.hash.lo}:${m.hash.hi}:${m.chunk.length}`;
            let mEntry = dedup.get(mKey);
            if (!mEntry) {
              const at = appendBucket(m.mip, m.chunk, m.chunk.length);
              mEntry = { at, len: m.chunk.length, codec: m.codec, hash: m.hash };
              dedup.set(mKey, mEntry);
            }
            tileRecords.push({
              layerId, target, mip: m.mip, tx, ty,
              codecFlags: mEntry.codec,
              byteOffset: mEntry.at,
              byteLen: mEntry.len,
              hashLo: mEntry.hash.lo,
              hashHi: mEntry.hash.hi,
            });
          }
        }
      }
    };
    await Promise.all(Array.from({ length: workers }, runWorker));
  };

  for (const rawLayer of doc.layers) {
    const l = snapshotLayer(rawLayer);
    const ownSurf = !l.surface;
    const surf = l.surface ? l.surface.clone() : TiledSurface.preview(l.canvas);
    try {
      await writeSurface(l.id, 0, surf);
      let mw: number | undefined, mh: number | undefined, mFill: number | undefined;
      if (l.maskSurface || l.mask) {
        const ownMask = !l.maskSurface;
        const mSurf = l.maskSurface ? l.maskSurface.clone() : TiledSurface.preview(l.mask!);
        try {
          await writeSurface(l.id, 1, mSurf);
          mw = mSurf.width; mh = mSurf.height; mFill = mSurf.fill || undefined;
        } finally {
          if (ownMask) mSurf.release();
        }
      }
      metaLayers.push({
        ...layerMeta(l),
        pw: surf.width,
        ph: surf.height,
        ...(surf.fill ? { pFill: surf.fill } : {}),
        ...(mw !== undefined ? { mw, mh, ...(mFill ? { mFill } : {}) } : {}),
      });
    } finally {
      if (ownSurf) surf.release();
    }
  }

  // Assemble mip-banded body: [header, mip0..., mip1..., mip2..., mip3..., mip4...]
  const parts: BlobPart[] = [writeHeader(CONTAINER_VERSION_V2, CONTAINER_VERSION_V2)];
  let offset = HEADER_SIZE;
  const bucketBase = new Array<number>(maxBucket + 1).fill(0);
  for (let b = 0; b <= maxBucket; b++) {
    bucketBase[b] = offset;
    for (const part of bucketParts[b]!) parts.push(part);
    offset += bucketLen[b]!;
  }
  for (const rec of tileRecords) {
    if (rec.codecFlags !== V2_CODEC_SOLID) {
      rec.byteOffset += bucketBase[rec.mip]!;
    }
  }
  const append = (raw: BlobPart, len: number): number => { const at = offset; parts.push(raw); offset += len; return at; };

  // Contiguous tail block: preview + binary SceneTable (LZ4) + binary TileIndex (LZ4) + metaJson + 64 B footer.
  let previewOffset = 0, previewLen = 0;
  if (opts.thumbnail) {
    const png = previewPngBytes(opts.thumbnail, opts.thumbnailSide ?? 512);
    const head = writeChunkHeader(CHUNK.thumbnail, CODEC.stored, png.length, crc32(png));
    const chunk = new Uint8Array(head.length + png.length);
    chunk.set(head); chunk.set(png, head.length);
    previewOffset = append(chunk, chunk.length);
    previewLen = chunk.length;
  }

  const stPacked = packFastChunk(CHUNK.sceneTable, encodeSceneTable(doc)).chunk;
  const sceneTableOffset = append(stPacked, stPacked.byteLength);
  const sceneTableLen = stPacked.byteLength;

  const tiPacked = packFastChunk(CHUNK.tileIndex, encodeTileIndex(tileRecords)).chunk;
  const tileIndexOffset = append(tiPacked, tiPacked.byteLength);
  const tileIndexLen = tiPacked.byteLength;

  const metaObj: V2MetaJson = { version: 2, doc: docMeta(doc), layers: metaLayers };
  const metaPacked = await deflate(new TextEncoder().encode(JSON.stringify(metaObj)));
  const metaHead = writeChunkHeader(CHUNK.metaJson, CODEC.deflate, metaPacked.length, crc32(metaPacked));
  const metaJsonOffset = append(metaHead, metaHead.length);
  append(metaPacked.slice(), metaPacked.length);
  const metaJsonLen = metaHead.length + metaPacked.length;

  parts.push(writeFooterV2({
    sceneTableOffset, sceneTableLen,
    tileIndexOffset, tileIndexLen,
    metaJsonOffset, metaJsonLen,
    previewOffset, previewLen,
    flags: 0,
  }));

  opts.onProgress?.(1);
  return wholeAsBlob(new Blob(parts, { type: 'application/octet-stream' }));
}

async function hydrateDocFromTail(
  file: Bytes,
  bundle: TailBundle,
  tileIndex: BinaryTileIndex,
  existingPreview?: ImageBitmap | null,
): Promise<DocState> {
  const { footer } = bundle;
  const metaC = chunkAt(sliceTail(bundle, footer.metaJsonOffset, footer.metaJsonLen), 0, [CHUNK.metaJson]);
  const metaBytes = await unpackChunkPayload(metaC.header.codec, metaC.payload, 128 * 1024 * 1024);
  const meta = JSON.parse(new TextDecoder().decode(metaBytes)) as V2MetaJson;
  const source: PackSource = { file };

  const hydrateSurface = (layerId: number, target: 0 | 1, w: number, h: number, fill = 0): TiledSurface => {
    const surf = new TiledSurface(w, h, fill);
    const fullRecs = tileIndex.queryLayerMip(layerId, target, 0);
    for (const r of fullRecs) {
      const tw = Math.min(TILE, w - r.tx * TILE);
      const th = Math.min(TILE, h - r.ty * TILE);
      if (tw <= 0 || th <= 0) continue;
      let tile: Tile;
      if (r.codecFlags === V2_CODEC_SOLID) {
        tile = makeTile(tw, th, { solid: r.byteOffset >>> 0 });
      } else {
        const cold = { file: 'pack' as const, source, offset: r.byteOffset, length: r.byteLen };
        const m4 = tileIndex.lookup(layerId, target, 2, r.tx, r.ty);
        const packedMini = m4 && m4.byteLen > 0
          ? { source, offset: m4.byteOffset, length: m4.byteLen, w: Math.max(1, Math.ceil(tw / 4)), h: Math.max(1, Math.ceil(th / 4)) }
          : undefined;
        tile = makeTile(tw, th, { cold, packed: cold, ...(packedMini ? { packedMini } : {}) });
      }
      surf.tiles.set(r.ty * surf.cols + r.tx, tile);
    }
    const bounds = surf.bounds();
    if (bounds) markDirty(surf.identity, bounds);
    return surf;
  };

  const layers: Layer[] = [];
  for (const ml of meta.layers) {
    const pixels = hydrateSurface(ml.id, 0, ml.pw, ml.ph, ml.pFill ?? 0);
    const mask = ml.mw !== undefined && ml.mh !== undefined
      ? hydrateSurface(ml.id, 1, ml.mw, ml.mh, ml.mFill ?? 0)
      : undefined;
    const layer: Layer = attachSurface(
      layerFromMeta(ml, pixels.identity, mask?.identity ?? null),
      pixels,
      mask,
    );
    layers.push(layer);
  }
  const doc = docFromMeta(meta.doc, layers);

  if (existingPreview) {
    const c = newCanvas(existingPreview.width, existingPreview.height);
    ctx2d(c).drawImage(existingPreview, 0, 0);
    doc.preview = c;
  } else if (footer.previewOffset && footer.previewLen) {
    try {
      const { payload } = chunkAt(sliceTail(bundle, footer.previewOffset, footer.previewLen), 0, [CHUNK.thumbnail]);
      const bitmap = await createImageBitmap(new Blob([payload as BlobPart], { type: 'image/png' }));
      const c = newCanvas(bitmap.width, bitmap.height);
      ctx2d(c).drawImage(bitmap, 0, 0);
      bitmap.close();
      doc.preview = c;
    } catch { /* non-fatal */ }
  }

  return doc;
}

/** Read a `.lossy` Container v2 file into a lazy `DocState` (single tail read, zero pixel decode on open). */
export async function readProjectV2(file: Bytes): Promise<DocState> {
  const head = await readRange(file, 0, HEADER_SIZE);
  checkHeader(head);
  if (readHeaderVersion(head) !== CONTAINER_VERSION_V2) throw new ContainerError('Expected Container v2.');
  const bundle = await readTailV2(file);
  const { footer } = bundle;
  const tiC = chunkAt(sliceTail(bundle, footer.tileIndexOffset, footer.tileIndexLen), 0, [CHUNK.tileIndex]);
  const tiBytes = await unpackChunkPayload(tiC.header.codec, tiC.payload, 128 * 1024 * 1024);
  return hydrateDocFromTail(file, bundle, new BinaryTileIndex(tiBytes));
}
