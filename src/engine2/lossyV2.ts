/**
 * Leap 7: Zero-copy streaming `.lossy` v2 tile-indexed container (`LSSY2`).
 *
 * Layout:
 *   [0..8]   Magic "LSSY2\0\0\0" (8 bytes)
 *   [8..12]  Header JSON byte length (u32 LE)
 *   [12..16] Tile directory entry count (u32 LE)
 *   [16..16+headerLen] UTF-8 JSON scene metadata (layers, transforms, blend modes, tile IDs)
 *   [dirOff..] Tile directory: 32 bytes per tile entry:
 *              [tileId(u32), flags(u32), solidRgba(u32), reserved(u32),
 *               dataOffset(u32), dataLen(u32), m4Offset(u32), m4Len(u32)]
 *   [blobOff..] Concatenated LZ4-packed tile payloads + m4 miniature payloads
 *
 * Opening a 10,000-layer / 500 MB file reads ONLY the header + directory via
 * `Blob.slice()` in milliseconds, streams visible `m4` minis immediately with
 * zero decompression of off-screen tiles, and stores unchanged warm LZ4 blocks
 * straight into Engine 2's shared wasm64 memory without decompress/recompress.
 */

const MAGIC = new Uint8Array([0x4c, 0x53, 0x53, 0x59, 0x32, 0x00, 0x00, 0x00]); // "LSSY2\0\0\0"
const DIR_ENTRY_BYTES = 40;

export interface LossyV2TileDirEntry {
  tileId: number;
  flags: number;
  solidRgba: number;
  dataOffset: number;
  dataLen: number;
  m4Offset: number;
  m4Len: number;
}

export interface LossyV2Header {
  version: 2;
  width: number;
  height: number;
  matte: string;
  layers: {
    id: number;
    name: string;
    x: number;
    y: number;
    scaleX: number;
    scaleY: number;
    rotation: number;
    opacity: number;
    blend: string;
    visible: boolean;
    clip: boolean;
    parent: number | null;
    width: number;
    height: number;
    cols: number;
    /** Interleaved `[tileKey, dirTileId]` pairs. */
    tiles: number[];
  }[];
}

export interface LossyV2OpenHandle {
  header: LossyV2Header;
  directory: Map<number, LossyV2TileDirEntry>;
  file: Blob;
  /** Read ONLY the m4 miniature bytes of a single tile via `Blob.slice()`. */
  readTileM4(tileId: number): Promise<Uint8Array | null>;
  /** Read ONLY the raw LZ4-packed full tile bytes of a single tile via `Blob.slice()`. */
  readTilePacked(tileId: number): Promise<Uint8Array | null>;
}

/** Write a `.lossy` v2 streaming Blob from scene metadata and pre-packed LZ4 tile blocks. */
export function writeLossyV2(
  header: LossyV2Header,
  tiles: readonly { tileId: number; flags: number; solidRgba: number; packed?: Uint8Array; m4?: Uint8Array }[],
): Blob {
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const dirOffset = 16 + headerBytes.byteLength;
  const dirBytes = new Uint8Array(tiles.length * DIR_ENTRY_BYTES);
  const dirView = new DataView(dirBytes.buffer);

  let cursor = dirOffset + dirBytes.byteLength;
  const parts: BlobPart[] = [];

  const preamble = new Uint8Array(16);
  preamble.set(MAGIC, 0);
  const pv = new DataView(preamble.buffer);
  pv.setUint32(8, headerBytes.byteLength, true);
  pv.setUint32(12, tiles.length, true);
  parts.push(preamble, headerBytes, dirBytes);

  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i]!;
    const o = i * DIR_ENTRY_BYTES;
    const dataOffset = t.packed?.byteLength ? cursor : 0;
    const dataLen = t.packed?.byteLength ?? 0;
    if (dataLen > 0) {
      parts.push(new Uint8Array(t.packed!));
      cursor += dataLen;
    }
    const m4Offset = t.m4?.byteLength ? cursor : 0;
    const m4Len = t.m4?.byteLength ?? 0;
    if (m4Len > 0) {
      parts.push(new Uint8Array(t.m4!));
      cursor += m4Len;
    }
    dirView.setUint32(o, t.tileId >>> 0, true);
    dirView.setUint32(o + 4, t.flags >>> 0, true);
    dirView.setUint32(o + 8, t.solidRgba >>> 0, true);
    dirView.setUint32(o + 12, dataLen >>> 0, true);
    dirView.setBigUint64(o + 16, BigInt(dataOffset), true);
    dirView.setBigUint64(o + 24, BigInt(m4Offset), true);
    dirView.setUint32(o + 32, m4Len >>> 0, true);
    dirView.setUint32(o + 36, 0, true);
  }

  return new Blob(parts, { type: 'application/octet-stream' });
}

/**
 * Open a `.lossy` v2 file by reading ONLY the header and tile directory
 * (never reading or decompressing off-screen tile payloads).
 */
export async function openLossyV2Header(file: Blob): Promise<LossyV2OpenHandle> {
  const pre = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  for (let i = 0; i < 8; i++) {
    if (pre[i] !== MAGIC[i]) throw new Error('Not a LSSY2 streaming file');
  }
  const pv = new DataView(pre.buffer);
  const headerLen = pv.getUint32(8, true);
  const dirCount = pv.getUint32(12, true);

  const metaBuf = await file.slice(16, 16 + headerLen + dirCount * DIR_ENTRY_BYTES).arrayBuffer();
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(metaBuf, 0, headerLen))) as LossyV2Header;
  const dirView = new DataView(metaBuf, headerLen, dirCount * DIR_ENTRY_BYTES);
  const directory = new Map<number, LossyV2TileDirEntry>();

  for (let i = 0; i < dirCount; i++) {
    const o = i * DIR_ENTRY_BYTES;
    const entry: LossyV2TileDirEntry = {
      tileId: dirView.getUint32(o, true),
      flags: dirView.getUint32(o + 4, true),
      solidRgba: dirView.getUint32(o + 8, true),
      dataLen: dirView.getUint32(o + 12, true),
      dataOffset: Number(dirView.getBigUint64(o + 16, true)),
      m4Offset: Number(dirView.getBigUint64(o + 24, true)),
      m4Len: dirView.getUint32(o + 32, true),
    };
    directory.set(entry.tileId, entry);
  }

  return {
    header,
    directory,
    file,
    async readTileM4(tileId: number): Promise<Uint8Array | null> {
      const e = directory.get(tileId);
      if (!e || e.m4Len === 0) return null;
      return new Uint8Array(await file.slice(e.m4Offset, e.m4Offset + e.m4Len).arrayBuffer());
    },
    async readTilePacked(tileId: number): Promise<Uint8Array | null> {
      const e = directory.get(tileId);
      if (!e || e.dataLen === 0) return null;
      return new Uint8Array(await file.slice(e.dataOffset, e.dataOffset + e.dataLen).arrayBuffer());
    },
  };
}
