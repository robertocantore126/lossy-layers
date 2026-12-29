/**
 * `.lossy` Container v2: Random-access binary container with:
 *   1. 64-byte footer pointing directly to binary FlatSceneTable, sorted 32-byte
 *      TileIndex, compact variable-length metaJson, and startup composite preview.
 *   2. Pre-computed 1/2, 1/4, 1/8, 1/16 mipmap pyramid (`mip` 1..4) with 64-bit
 *      content hashing for cross-session deduplication.
 *   3. Coalesced `file.slice()` demand-driven streaming directly into `SharedTileSlab`
 *      so opening multi-gigabyte documents reads only the footer + visible viewport.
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
import { TILE } from './codecTypes';
import {
  CHUNK, CODEC, CONTAINER_VERSION_V2, ContainerError, FOOTER_V2_SIZE, HEADER_SIZE,
  checkHeader, chunkAt, crc32, deflate, inflate, readFooterV2, readHeaderVersion, readRange,
  writeChunkHeader, writeFooterV2, writeHeader, type FooterV2,
} from './container';
import { docFromMeta, docMeta, layerFromMeta, layerMeta, type DocMeta, type LayerMeta } from './project';

export const SCENE_TABLE_MAGIC = 0x54534c46; // "FLST"
export const TILE_INDEX_MAGIC = 0x58444954;  // "TIDX"
export const TILE_INDEX_RECORD_BYTES = 32;

export const V2_CODEC_STORED = 0;
export const V2_CODEC_DEFLATE = 1;
export const V2_CODEC_SOLID = 3;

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

// ------------------------------------------------------------ Binary SceneTable

/**
 * Serialize document layer geometry/flags into a contiguous SoA binary buffer
 * matching `FlatSceneTable` layout (zero JSON.parse needed for viewport culling).
 */
export function encodeSceneTable(doc: DocState): Uint8Array<ArrayBuffer> {
  const n = doc.layers.length;
  const headerBytes = 24;
  // Per-layer bytes: 2*i32 (8) + 3*u8 (3) + 1*pad (1) + 10*f32 (40) = 52 B/layer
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
  // Copy to aligned buffer if byteOffset is not 4-byte aligned.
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

// ------------------------------------------------------------ Mipmap encoding

async function encodeMipChunk(
  hot: ImageBitmap,
  tileW: number,
  tileH: number,
  mip: number,
): Promise<{ chunk: Uint8Array<ArrayBuffer>; hash: { lo: number; hi: number } } | null> {
  const scale = 1 << mip; // mip 1=2, 2=4, 3=8, 4=16
  const mw = Math.max(1, Math.ceil(tileW / scale));
  const mh = Math.max(1, Math.ceil(tileH / scale));
  const c = new OffscreenCanvas(mw, mh);
  const g = c.getContext('2d', { willReadFrequently: true });
  if (!g) return null;
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.drawImage(hot, 0, 0, tileW, tileH, 0, 0, mw, mh);
  const rgba = g.getImageData(0, 0, mw, mh).data;
  const raw = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  const hash = hashBytes64(raw);
  // Prepend 6-byte mip header: [u16 w, u16 h, u8 mip, u8 pad] + raw RGBA
  const framed = new Uint8Array(6 + raw.byteLength);
  const dv = new DataView(framed.buffer);
  dv.setUint16(0, mw, true);
  dv.setUint16(2, mh, true);
  dv.setUint8(4, mip);
  dv.setUint8(5, 0);
  framed.set(raw, 6);
  const payload = await deflate(framed);
  const head = writeChunkHeader(CHUNK.mini, CODEC.deflate, payload.length, crc32(payload));
  const chunk = new Uint8Array(head.length + payload.length);
  chunk.set(head);
  chunk.set(payload, head.length);
  return { chunk, hash };
}

/** Decode a v2 mip chunk (mip 1..4) from raw chunk bytes. */
export async function decodeMipChunkV2(chunkBytes: Uint8Array): Promise<{ w: number; h: number; mip: number; bytes: Uint8Array }> {
  const { payload } = chunkAt(chunkBytes, 0, [CHUNK.mini]);
  const framed = await inflate(payload, 6 + 128 * 128 * 4, false);
  if (framed.byteLength < 6) throw new ContainerError('Corrupt v2 mip chunk.');
  const dv = new DataView(framed.buffer, framed.byteOffset, 6);
  const w = dv.getUint16(0, true);
  const h = dv.getUint16(2, true);
  const mip = dv.getUint8(4);
  const bytes = framed.subarray(6, 6 + w * h * 4);
  return { w, h, mip, bytes };
}

// ------------------------------------------------------------ Fast startup preview & streaming

export interface V2OpenedIndex {
  footer: FooterV2;
  sceneTable: BinarySceneTable;
  tileIndex: BinaryTileIndex;
  bytesRead: number;
}

/** Read ONLY the 64-byte footer + startup composite preview (1 file.slice(), zero manifest parse). */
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

/** Read ONLY the 64-byte footer + binary SceneTable + binary TileIndex (zero tile pixels read). */
export async function readIndexV2(file: Bytes): Promise<V2OpenedIndex> {
  const head = await readRange(file, 0, HEADER_SIZE);
  checkHeader(head);
  if (readHeaderVersion(head) !== CONTAINER_VERSION_V2) throw new ContainerError('Expected Container v2.');
  const footBytes = await readRange(file, file.size - FOOTER_V2_SIZE, FOOTER_V2_SIZE);
  const footer = readFooterV2(footBytes);
  const [stChunk, tiChunk] = await Promise.all([
    readRange(file, footer.sceneTableOffset, footer.sceneTableLen),
    readRange(file, footer.tileIndexOffset, footer.tileIndexLen),
  ]);
  const stC = chunkAt(stChunk, 0, [CHUNK.sceneTable]);
  const tiC = chunkAt(tiChunk, 0, [CHUNK.tileIndex]);
  const stBytes = stC.header.codec === CODEC.deflate ? await inflate(stC.payload, 64 * 1024 * 1024, false) : stC.payload;
  const tiBytes = tiC.header.codec === CODEC.deflate ? await inflate(tiC.payload, 128 * 1024 * 1024, false) : tiC.payload;
  return {
    footer,
    sceneTable: decodeSceneTable(stBytes),
    tileIndex: new BinaryTileIndex(tiBytes),
    bytesRead: HEADER_SIZE + FOOTER_V2_SIZE + footer.sceneTableLen + footer.tileIndexLen,
  };
}

/**
 * Demand-driven `file.slice()` streaming for a set of `TileIndexRecord`s.
 * Coalesces adjacent ranges within 64 KB and optionally writes decoded mip/tile bytes
 * straight into a `SharedTileSlab` slot for zero-copy handoff to WebGPU.
 */
export async function streamMipTilesV2(
  file: Bytes,
  records: readonly TileIndexRecord[],
  slab?: SharedTileSlab | null,
): Promise<{
  decoded: { record: TileIndexRecord; w: number; h: number; bytes: Uint8Array; slabSlot?: number }[];
  rangeReads: number;
  bytesRead: number;
}> {
  const ranges = coalesceRanges(records);
  const decoded: { record: TileIndexRecord; w: number; h: number; bytes: Uint8Array; slabSlot?: number }[] = [];
  let bytesRead = 0;

  await Promise.all(ranges.map(async (range) => {
    const slice = await readRange(file, range.start, range.end - range.start);
    bytesRead += slice.byteLength;
    for (const rec of range.records) {
      const localOff = rec.byteOffset - range.start;
      const chunkBytes = slice.subarray(localOff, localOff + rec.byteLen);
      if (rec.mip > 0) {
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
    }
  }));

  return { decoded, rangeReads: ranges.length, bytesRead };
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

/** Write a `DocState` as a `.lossy` Container v2 Blob. */
export async function writeProjectV2(doc: DocState, opts: V2WriteOptions = {}): Promise<Blob> {
  const parts: BlobPart[] = [writeHeader(CONTAINER_VERSION_V2, CONTAINER_VERSION_V2)];
  let offset = HEADER_SIZE;
  const append = (raw: BlobPart, len: number): number => { const at = offset; parts.push(raw); offset += len; return at; };

  const mipLevels = opts.mipLevels ?? [1, 2, 3, 4];
  const dedup = new Map<string, { at: number; len: number; hash: { lo: number; hi: number } }>();
  const tileRecords: TileIndexRecord[] = [];
  const metaLayers: V2MetaJson['layers'] = [];

  const writeSurface = async (layerId: number, target: 0 | 1, surf: TiledSurface): Promise<void> => {
    surf.flushRaster();
    for (const [index, tile] of surf.tiles) {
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
        const at = append(raw, raw.length);
        entry = { at, len: raw.length, hash };
        dedup.set(key, entry);
      }
      tileRecords.push({
        layerId, target, mip: 0, tx, ty,
        codecFlags: V2_CODEC_DEFLATE,
        byteOffset: entry.at,
        byteLen: entry.len,
        hashLo: hash.lo,
        hashHi: hash.hi,
      });

      // Pre-compute 1/2, 1/4, 1/8, 1/16 mipmap pyramid when tile pixels are hot.
      if (tile.hot && mipLevels.length > 0) {
        for (const mip of mipLevels) {
          const encodedMip = await encodeMipChunk(tile.hot, tile.width, tile.height, mip);
          if (!encodedMip) continue;
          const mKey = `${mip}:${encodedMip.hash.lo}:${encodedMip.hash.hi}:${encodedMip.chunk.length}`;
          let mEntry = dedup.get(mKey);
          if (!mEntry) {
            const at = append(encodedMip.chunk, encodedMip.chunk.length);
            mEntry = { at, len: encodedMip.chunk.length, hash: encodedMip.hash };
            dedup.set(mKey, mEntry);
          }
          tileRecords.push({
            layerId, target, mip, tx, ty,
            codecFlags: V2_CODEC_DEFLATE,
            byteOffset: mEntry.at,
            byteLen: mEntry.len,
            hashLo: mEntry.hash.lo,
            hashHi: mEntry.hash.hi,
          });
        }
      }
    }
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

  // Startup composite preview
  let previewOffset = 0, previewLen = 0;
  if (opts.thumbnail) {
    const png = previewPngBytes(opts.thumbnail, opts.thumbnailSide ?? 512);
    const head = writeChunkHeader(CHUNK.thumbnail, CODEC.stored, png.length, crc32(png));
    const chunk = new Uint8Array(head.length + png.length);
    chunk.set(head); chunk.set(png, head.length);
    previewOffset = append(chunk, chunk.length);
    previewLen = chunk.length;
  }

  // Binary FlatSceneTable chunk
  const stRaw = encodeSceneTable(doc);
  const stPacked = await deflate(stRaw);
  const stHead = writeChunkHeader(CHUNK.sceneTable, CODEC.deflate, stPacked.length, crc32(stPacked));
  const sceneTableOffset = append(stHead, stHead.length);
  append(stPacked.slice(), stPacked.length);
  const sceneTableLen = stHead.length + stPacked.length;

  // Binary sorted TileIndex chunk
  const tiRaw = encodeTileIndex(tileRecords);
  const tiPacked = await deflate(tiRaw);
  const tiHead = writeChunkHeader(CHUNK.tileIndex, CODEC.deflate, tiPacked.length, crc32(tiPacked));
  const tileIndexOffset = append(tiHead, tiHead.length);
  append(tiPacked.slice(), tiPacked.length);
  const tileIndexLen = tiHead.length + tiPacked.length;

  // Compact variable-length metaJson chunk
  const metaObj: V2MetaJson = { version: 2, doc: docMeta(doc), layers: metaLayers };
  const metaPacked = await deflate(new TextEncoder().encode(JSON.stringify(metaObj)));
  const metaHead = writeChunkHeader(CHUNK.metaJson, CODEC.deflate, metaPacked.length, crc32(metaPacked));
  const metaJsonOffset = append(metaHead, metaHead.length);
  append(metaPacked.slice(), metaPacked.length);
  const metaJsonLen = metaHead.length + metaPacked.length;

  // 64-byte v2 footer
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

/** Read a `.lossy` Container v2 file into a lazy `DocState` (zero full-file pixel decode on open). */
export async function readProjectV2(file: Bytes): Promise<DocState> {
  const { footer, tileIndex } = await readIndexV2(file);
  const metaChunk = await readRange(file, footer.metaJsonOffset, footer.metaJsonLen);
  const metaC = chunkAt(metaChunk, 0, [CHUNK.metaJson]);
  const metaBytes = await inflate(metaC.payload, 128 * 1024 * 1024, false);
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
        // Attach pre-computed 1/4 mip (mip === 2) if present for instant zoomed-out opening.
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

  // Attach fast startup preview if present.
  if (footer.previewOffset && footer.previewLen) {
    try {
      const prev = await readPreviewV2(file);
      if (prev) {
        const c = newCanvas(prev.bitmap.width, prev.bitmap.height);
        ctx2d(c).drawImage(prev.bitmap, 0, 0);
        prev.bitmap.close();
        doc.preview = c;
      }
    } catch { /* non-fatal */ }
  }

  return doc;
}
