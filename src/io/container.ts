/**
 * The `.lossy` container: a header, a run of checksummed chunks, a footer.
 *
 *   header   16 B   "LOSSYLYR", u16 container version, u16 oldest reader
 *                   version that can open it, u32 flags (0)
 *   chunk    12 B   u8 type, u8 codec, u16 0, u32 payload length, u32 CRC-32
 *                   of the payload as stored, then the payload
 *   footer   24 B   u64 manifest chunk offset, u32 manifest chunk size, u32
 *                   CRC-32 of those 12 bytes, "LOSSYEND"
 *
 * Everything is little-endian. A reader starts from the footer, so a file can
 * grow by appending chunks, a new manifest and a new footer: the last footer
 * wins and whatever the old manifest referenced is still there. Nothing here
 * touches the DOM, so the codec workers use it too.
 */

import { readAt, type Bytes } from './bytes';

export const MAGIC = 'LOSSYLYR';
export const FOOTER_MAGIC = 'LOSSYEND';
export const CONTAINER_VERSION = 1;
export const HEADER_SIZE = 16;
export const CHUNK_HEADER_SIZE = 12;
export const FOOTER_SIZE = 24;

export const CHUNK = {
  /** The project metadata, JSON, deflated. */
  manifest: 1,
  /** 256-square (or smaller, at an edge) RGBA tile, planar with left deltas, deflated. */
  tile: 2,
  /** A tile of one colour: four bytes of straight RGBA. */
  solid: 3,
  /** A small PNG of the composite, for previews. */
  thumbnail: 4,
  /** Reduced 1/4-scale (<=64x64) premultiplied/straight RGBA mipmap of a tile, deflated (flag fileMipTiles). */
  mini: 5,
} as const;

export const CODEC = { stored: 0, deflate: 1 } as const;

export class ContainerError extends Error {}

// ------------------------------------------------------------------ CRC-32

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array, crc = 0): number {
  let c = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

// -------------------------------------------------------------- structures

function ascii(s: string, out: Uint8Array, at: number): void {
  for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i);
}

function matches(s: string, data: Uint8Array, at: number): boolean {
  for (let i = 0; i < s.length; i++) if (data[at + i] !== s.charCodeAt(i)) return false;
  return true;
}

export function writeHeader(): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(HEADER_SIZE);
  ascii(MAGIC, out, 0);
  const v = new DataView(out.buffer);
  v.setUint16(8, CONTAINER_VERSION, true);
  v.setUint16(10, CONTAINER_VERSION, true);
  return out;
}

/** Whether these bytes start a `.lossy` container. */
export function isContainer(head: Uint8Array): boolean {
  return head.length >= MAGIC.length && matches(MAGIC, head, 0);
}

export function checkHeader(head: Uint8Array): void {
  if (head.length < HEADER_SIZE || !isContainer(head)) throw new ContainerError('That file is not a Lossy project.');
  const minReader = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint16(10, true);
  if (minReader > CONTAINER_VERSION) throw new ContainerError('That project needs a newer version of the app.');
}

export function writeChunkHeader(type: number, codec: number, length: number, crc: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(CHUNK_HEADER_SIZE);
  const v = new DataView(out.buffer);
  v.setUint8(0, type);
  v.setUint8(1, codec);
  v.setUint32(4, length, true);
  v.setUint32(8, crc, true);
  return out;
}

export interface ChunkHeader {
  type: number;
  codec: number;
  length: number;
  crc: number;
}

export function readChunkHeader(data: Uint8Array, at = 0): ChunkHeader {
  const v = new DataView(data.buffer, data.byteOffset + at, CHUNK_HEADER_SIZE);
  return { type: v.getUint8(0), codec: v.getUint8(1), length: v.getUint32(4, true), crc: v.getUint32(8, true) };
}

export function writeFooter(manifestOffset: number, manifestSize: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(FOOTER_SIZE);
  const v = new DataView(out.buffer);
  v.setUint32(0, manifestOffset % 0x1_0000_0000, true);
  v.setUint32(4, Math.floor(manifestOffset / 0x1_0000_0000), true);
  v.setUint32(8, manifestSize, true);
  v.setUint32(12, crc32(out.subarray(0, 12)), true);
  ascii(FOOTER_MAGIC, out, 16);
  return out;
}

export function readFooter(data: Uint8Array): { offset: number; size: number } {
  if (data.length !== FOOTER_SIZE || !matches(FOOTER_MAGIC, data, 16)) {
    throw new ContainerError('That project is incomplete: its end is missing.');
  }
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (v.getUint32(12, true) !== crc32(data.subarray(0, 12))) throw new ContainerError('That project is damaged (footer checksum).');
  return { offset: v.getUint32(0, true) + v.getUint32(4, true) * 0x1_0000_0000, size: v.getUint32(8, true) };
}

// ----------------------------------------------------------------- reading

export async function readRange(file: Bytes, start: number, length: number): Promise<Uint8Array> {
  if (start < 0 || length < 0 || start + length > file.size) throw new ContainerError('That project is damaged (a chunk points past the end).');
  return readAt(file, start, length);
}

/**
 * The chunk starting at `at` within `data`, checked: type, bounds and
 * checksum. The payload is a view, still compressed if it was.
 */
export function chunkAt(data: Uint8Array, at: number, types: readonly number[]): { header: ChunkHeader; payload: Uint8Array } {
  if (at < 0 || at + CHUNK_HEADER_SIZE > data.length) throw new ContainerError('That project is damaged (a chunk points past the end).');
  const header = readChunkHeader(data, at);
  const start = at + CHUNK_HEADER_SIZE;
  if (!types.includes(header.type) || start + header.length > data.length) {
    throw new ContainerError('That project is damaged (unexpected chunk).');
  }
  const payload = data.subarray(start, start + header.length);
  if (crc32(payload) !== header.crc) throw new ContainerError('That project is damaged (chunk checksum).');
  return { header, payload };
}

// ------------------------------------------------------------ compression

export async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Inflates into exactly `expected` bytes, or at most `expected` when `exact`
 * is false, and refuses anything that would grow past it: a damaged or
 * hostile chunk cannot make the reader allocate more than its caller allowed.
 */
export async function inflate(data: Uint8Array, expected: number, exact = true): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > expected) throw new ContainerError('That project is damaged (a chunk inflates too far).');
      parts.push(value);
    }
  } catch (e) {
    void reader.cancel().catch(() => undefined);
    throw e instanceof ContainerError ? e : new ContainerError('That project is damaged (a chunk does not inflate).');
  }
  if (exact && total !== expected) throw new ContainerError('That project is damaged (a chunk is short).');
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
