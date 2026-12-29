import { CHUNK, CHUNK_HEADER_SIZE, CODEC, chunkAt, crc32, deflate, inflate, readChunkHeader, readRange } from './container';
import { lz4Decompress } from './lz4';
import { SharedTileSlab, SLAB_TILE_BYTES } from '../core/tiles/sharedSlab';
import type { CodecRequest, CodecResponse, EncodedTile } from './codecTypes';
import type { WorkerTiming } from '../core/trace';
import { TILE } from './codecTypes';
import { FxTiles } from '../core/tiles/fx/glue';
import { PACKED_META, type PackedTiles } from '../core/tiles/fx/packed';

declare function postMessage(message: unknown, transfer?: Transferable[]): void;

/**
 * Tile encoding and decoding for project files, off the main thread.
 *
 * Encoding gets a band of a layer as an ImageBitmap, reads it back here, and
 * returns the tiles that hold anything. Decoding gets the file itself (a Blob
 * crosses by reference, not by copy) and a band's tile table, and returns the
 * band as an ImageBitmap the main thread draws in one call. So the readback,
 * the premultiply/unpremultiply and the compression all happen here, and
 * several bands run at once, one per worker.
 *
 * A tile's pixels are stored as four planes (R, G, B, A), each row as
 * differences from the pixel to its left. Neighbouring pixels are alike, so
 * the differences are mostly small and deflate packs them far better than the
 * raw interleaved bytes, for much less work than PNG's per-row filter search.
 */

// ---------------------------------------------------------------- encoding

function filterTile(src: Uint8ClampedArray, stride: number, x0: number, y0: number, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  let o = 0;
  for (let c = 0; c < 4; c++) {
    for (let y = 0; y < h; y++) {
      let i = ((y0 + y) * stride + x0) * 4 + c;
      let prev = 0;
      for (let x = 0; x < w; x++, i += 4) {
        const v = src[i]!;
        out[o++] = v - prev;
        prev = v;
      }
    }
  }
  return out;
}

/** 'empty' when fully transparent, the colour when uniform, otherwise null. */
function classify(words: Uint32Array, stride: number, x0: number, y0: number, w: number, h: number): 'empty' | number | null {
  const first = words[y0 * stride + x0]!;
  let uniform = true;
  let anyAlpha = false;
  for (let y = 0; y < h; y++) {
    let i = (y0 + y) * stride + x0;
    for (let x = 0; x < w; x++, i++) {
      const v = words[i]!;
      // Little-endian words: alpha is the top byte.
      if (v >>> 24) anyAlpha = true;
      if (v !== first) uniform = false;
      if (anyAlpha && !uniform) return null;
    }
  }
  if (!anyAlpha) return 'empty';
  return first;
}

async function encode(bitmap: ImageBitmap, x0: number, y0: number, workerSpans?: WorkerTiming[]): Promise<EncodedTile[]> {
  const w = bitmap.width;
  const h = bitmap.height;
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('2D context unavailable in the codec worker');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const readbackStart = performance.now();
  const data = ctx.getImageData(0, 0, w, h).data;
  if (workerSpans) workerSpans.push({
    name: 'getImageData',
    startTimeOriginMs: performance.timeOrigin + readbackStart,
    durationMs: performance.now() - readbackStart,
    args: { width: w, height: h, pixels: w * h },
  });
  const words = new Uint32Array(data.buffer, data.byteOffset, data.length / 4);

  const tiles: EncodedTile[] = [];
  const work: Promise<void>[] = [];
  for (let ty = 0; ty < h; ty += TILE) {
    for (let tx = 0; tx < w; tx += TILE) {
      const tw = Math.min(TILE, w - tx);
      const th = Math.min(TILE, h - ty);
      const col = (x0 + tx) / TILE;
      const row = (y0 + ty) / TILE;
      const kind = classify(words, w, tx, ty, tw, th);
      if (kind === 'empty') continue;
      if (kind !== null) {
        const payload = new Uint8Array(new Uint32Array([kind]).buffer);
        tiles.push({ col, row, type: CHUNK.solid, codec: CODEC.stored, payload, crc: crc32(payload) });
        continue;
      }
      const filtered = filterTile(data, w, tx, ty, tw, th);
      work.push(deflate(filtered).then((payload) => {
        tiles.push({ col, row, type: CHUNK.tile, codec: CODEC.deflate, payload, crc: crc32(payload) });
      }));
    }
  }
  await Promise.all(work);
  return tiles;
}

// ---------------------------------------------------------------- decoding

/** The most a tile chunk can take on disk: deflate's stored blocks add a few bytes per 64 KB. */
const MAX_TILE_CHUNK = CHUNK_HEADER_SIZE + TILE * TILE * 4 + 1024;
/** A band's tiles are read in one slice unless they are spread wider than this. */
const MAX_SPAN = 64 * 1024 * 1024;

function unfilterTile(src: Uint8Array, dst: Uint8ClampedArray, w: number, h: number): void {
  let o = 0;
  for (let c = 0; c < 4; c++) {
    for (let y = 0; y < h; y++) {
      let i = y * w * 4 + c;
      let prev = 0;
      for (let x = 0; x < w; x++, i += 4) {
        prev = (prev + src[o++]!) & 0xff;
        dst[i] = prev;
      }
    }
  }
}

/**
 * Where to find each tile's chunk: one slice of the file, or one read per tile.
 *
 * `lengths`, when the manifest carries them, are each chunk's real size, so the
 * slice ends at the last byte of the last chunk. Without them it has to assume
 * a maximum-sized chunk past the last offset: a band of a few small tiles then
 * read a quarter of a megabyte it never looks at, once per job.
 */
async function tileReader(file: Blob, offsets: number[], lengths?: number[]): Promise<(at: number) => Promise<{ data: Uint8Array; at: number }>> {
  const lo = Math.min(...offsets);
  let hi = Math.min(file.size, Math.max(...offsets) + MAX_TILE_CHUNK);
  if (lengths && lengths.length === offsets.length && lengths.every((n) => n > 0)) {
    let end = 0;
    for (let i = 0; i < offsets.length; i++) end = Math.max(end, offsets[i]! + lengths[i]!);
    if (end > lo) hi = Math.min(file.size, end);
  } else {
    // A file written before the manifest carried lengths: the last chunk in the
    // span is the only one whose end is unknown, so read its 16-byte header and
    // stop there. Two small reads instead of a maximum tile past the last one.
    try {
      const last = Math.max(...offsets);
      const { length } = readChunkHeader(await readRange(file, last, CHUNK_HEADER_SIZE));
      hi = Math.min(file.size, last + CHUNK_HEADER_SIZE + length);
    } catch { /* Not a chunk header: keep the maximum-chunk bound. */ }
  }
  if (hi - lo <= MAX_SPAN) {
    const span = await readRange(file, lo, hi - lo);
    return async (at) => ({ data: span, at: at - lo });
  }
  return async (at) => {
    const head = await readRange(file, at, CHUNK_HEADER_SIZE);
    const { length } = readChunkHeader(head);
    return { data: await readRange(file, at, CHUNK_HEADER_SIZE + length), at: 0 };
  };
}

async function decode(file: Blob, width: number, height: number, y0: number, bandHeight: number, table: number[], lengths?: number[]): Promise<ImageBitmap> {
  const canvas = new OffscreenCanvas(width, bandHeight);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('2D context unavailable in the codec worker');
  const offsets: number[] = [];
  for (let i = 2; i < table.length; i += 3) offsets.push(table[i]!);
  const read = await tileReader(file, offsets, lengths);

  const images = new Map<string, ImageData>();
  for (let i = 0; i < table.length; i += 3) {
    const col = table[i]!;
    const row = table[i + 1]!;
    const x = col * TILE;
    const y = row * TILE;
    const tw = Math.min(TILE, width - x);
    const th = Math.min(TILE, height - y);
    const key = `${tw}x${th}`;
    let img = images.get(key);
    if (!img) { img = new ImageData(tw, th); images.set(key, img); }

    const { data, at } = await read(table[i + 2]!);
    await decodeChunk(data, at, img, tw, th);
    ctx.putImageData(img, x, y - y0);
  }
  return canvas.transferToImageBitmap();
}

/** One chunk's straight RGBA pixels, written into `img`. */
async function decodeChunk(data: Uint8Array, at: number, img: ImageData, width: number, height: number): Promise<void> {
  const { header, payload } = chunkAt(data, at, [CHUNK.tile, CHUNK.solid]);
  if (header.type === CHUNK.solid) {
    if (header.codec !== CODEC.stored || payload.length !== 4) throw new Error('That project is damaged (bad solid tile).');
    const colour = new Uint32Array(payload.slice().buffer)[0]!;
    new Uint32Array(img.data.buffer).fill(colour);
  } else {
    if (header.codec !== CODEC.deflate) throw new Error('That project uses an unknown tile codec.');
    unfilterTile(await inflate(payload, width * height * 4), img.data, width, height);
  }
}

/**
 * A tile straight into the store's shape, with no bitmap on the way: going
 * through one meant a premultiply here and a canvas readback on the main thread.
 */
async function decodeRaw(file: Blob, width: number, height: number): Promise<ArrayBuffer> {
  const read = await tileReader(file, [0]);
  const { data, at } = await read(0);
  const img = new ImageData(width, height);
  await decodeChunk(data, at, img, width, height);
  if (width === TILE && height === TILE) return img.data.buffer as ArrayBuffer;
  const out = new Uint8ClampedArray(TILE * TILE * 4);
  for (let y = 0; y < height; y++) out.set(img.data.subarray(y * width * 4, (y + 1) * width * 4), y * TILE * 4);
  return out.buffer;
}

async function decodeRawFromBytes(data: Uint8Array, at: number, width: number, height: number): Promise<ArrayBuffer> {
  const img = new ImageData(width, height);
  await decodeChunk(data, at, img, width, height);
  if (width === TILE && height === TILE) return img.data.buffer as ArrayBuffer;
  const out = new Uint8ClampedArray(TILE * TILE * 4);
  for (let y = 0; y < height; y++) out.set(img.data.subarray(y * width * 4, (y + 1) * width * 4), y * TILE * 4);
  return out.buffer;
}

async function decodeRawBatch(items: { file: Blob; width: number; height: number }[]): Promise<ArrayBuffer[]> {
  return Promise.all(items.map((it) => decodeRaw(it.file, it.width, it.height)));
}

async function decodeRawPackBatch(
  file: Blob,
  items: { offset: number; length: number; width: number; height: number }[],
): Promise<ArrayBuffer[]> {
  if (!items.length) return [];
  let minOff = Infinity;
  let maxEnd = 0;
  for (const it of items) {
    if (it.offset < minOff) minOff = it.offset;
    const end = it.offset + it.length;
    if (end > maxEnd) maxEnd = end;
  }
  if (maxEnd - minOff <= 16 * 1024 * 1024) {
    const span = new Uint8Array(await file.slice(minOff, maxEnd).arrayBuffer());
    return Promise.all(items.map((it) => decodeRawFromBytes(span, it.offset - minOff, it.width, it.height)));
  }
  return Promise.all(items.map(async (it) => {
    const buf = new Uint8Array(await file.slice(it.offset, it.offset + it.length).arrayBuffer());
    return decodeRawFromBytes(buf, 0, it.width, it.height);
  }));
}

/** The store's module in this worker, with memory of its own: only its codec is used. */
interface Packer { fx: FxTiles; tile: number; block: number; m4: number; m16: number; meta: number; span: number; spanBytes: number }
let packer: Promise<Packer> | null = null;
const BLOCK_CAP = FxTiles.TILE_BYTES + 4096;
/** More than one colour's tile takes packed (it is LZ4 of a run). */
const BLOCK_SOLID = 8192;
/** Tag of a block that is a project file's own (native/fx-tiles/src/codec.rs). */
const FILE_BLOCK = 4;
function loadPacker(url: string): Promise<Packer> {
  return packer ??= FxTiles.load(url, { readAt: () => -1, writeAt: () => -1, flush: () => 0, size: () => 0, nowMs: () => performance.now(), log: () => {} })
    .then((fx) => ({ fx, tile: fx.alloc(FxTiles.TILE_BYTES), block: fx.alloc(BLOCK_CAP), m4: fx.alloc(64 * 64 * 4), m16: fx.alloc(16 * 16 * 4), meta: fx.alloc(24), span: 0, spanBytes: 0 }))
    .catch((error: unknown) => { packer = null; throw error; });
}

/**
 * Tiles for the store, with the reductions a zoomed-out view draws from. The
 * store keeps a chunk's own bytes, inflated again when the whole tile is
 * wanted: packing them another way was a third of the work of opening a file.
 */
async function decodeStoreBatch(file: Blob, items: { offset: number; length: number; width: number; height: number; full?: boolean }[], url: string): Promise<PackedTiles> {
  const lo = Math.min(...items.map((it) => it.offset)), hi = Math.max(...items.map((it) => it.offset + it.length));
  const [p, span] = await Promise.all([loadPacker(url), file.slice(lo, hi).arrayBuffer().then((b) => new Uint8Array(b))]);
  // Nothing waits from here on: `p`'s buffers belong to one batch, one tile at a time.
  const { fx } = p, n = items.length, meta = new Int32Array(n * PACKED_META);
  if (p.spanBytes < span.length) {
    if (p.span) fx.free(p.span, p.spanBytes);
    p.spanBytes = 0; p.span = fx.alloc(span.length); if (!p.span) throw new Error('Out of memory'); p.spanBytes = span.length;
  }
  fx.view(p.span, span.length).set(span);
  const minis = (w: number, h: number): [number, number] => { const mw = Math.ceil(w / 4), mh = Math.ceil(h / 4); return [mw * mh * 4, Math.ceil(mw / 4) * Math.ceil(mh / 4) * 4]; };
  const bytes = new Uint8Array(items.reduce((sum, it) => { const [a, b] = minis(it.width, it.height); return sum + Math.max(it.length, 3 + it.length - CHUNK_HEADER_SIZE, BLOCK_SOLID) + a + b + (it.full ? FxTiles.TILE_BYTES : 0); }, 0));
  let at = 0;
  items.forEach(({ offset, width: w, height: h, full }, i) => {
    const from = offset - lo, header = readChunkHeader(span, from), body = from + CHUNK_HEADER_SIZE;
    if (body + header.length > span.length) throw new Error('That project is damaged (a chunk points past the end).');
    let length: number;
    if (header.type === CHUNK.tile && header.codec === CODEC.deflate) {
      if (fx.fileTile(p.span + body, header.length, header.crc, w, h, p.tile) !== 0) throw new Error('That project is damaged (a tile does not inflate).');
      length = 3 + header.length;
      bytes[at] = FILE_BLOCK; bytes[at + 1] = w - 1; bytes[at + 2] = h - 1;
      bytes.set(span.subarray(body, body + header.length), at + 3);
    } else {
      const { payload } = chunkAt(span, from, [CHUNK.solid]);
      if (header.codec !== CODEC.stored || payload.length !== 4) throw new Error('That project is damaged (bad solid tile).');
      const tile = fx.view(p.tile, FxTiles.TILE_BYTES).fill(0);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) tile.set(payload, (y * TILE + x) * 4);
      length = fx.tilePack(p.tile, p.block, BLOCK_CAP);
      if (length <= 0 || length > BLOCK_SOLID) throw new Error('Tile pack failed');
      bytes.set(fx.view(p.block, length), at);
    }
    if (fx.mini(p.tile, TILE, w, h, p.m4, p.m16, p.meta) !== 0) throw new Error('Tile reduction failed');
    const [a, b] = minis(w, h), row = i * PACKED_META;
    meta[row] = at; meta[row + 1] = length;
    // One colour?, which, and the box of its pixels.
    meta.set(new Int32Array(fx.memory.buffer, p.meta, 6), row + 2);
    bytes.set(fx.view(p.m4, a), at + length); bytes.set(fx.view(p.m16, b), at + length + a);
    at += length + a + b;
    meta[row + 8] = full ? at : -1;
    if (full) { bytes.set(fx.view(p.tile, FxTiles.TILE_BYTES), at); at += FxTiles.TILE_BYTES; }
  });
  return { bytes: at === bytes.length ? bytes.buffer : bytes.slice(0, at).buffer, meta: meta.buffer };
}
async function inflateJsonChunk(file: Blob, offset: number, length: number, maxBytes: number): Promise<unknown> {
  const bytes = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
  const { header, payload } = chunkAt(bytes, 0, [CHUNK.manifest]);
  if (header.codec !== CODEC.deflate) throw new Error('That project uses an unknown manifest codec.');
  const raw = await inflate(payload, maxBytes, false);
  return JSON.parse(new TextDecoder().decode(raw));
}

async function decodeV2MipRange(
  file: Blob,
  start: number,
  end: number,
  records: { localOff: number; byteLen: number; slabSlot?: number }[],
  slabBuffer?: SharedArrayBuffer,
  slabSlotCount?: number,
): Promise<{
  v2Mips: { w: number; h: number; mip: number; byteLen: number; slabSlot?: number; buf?: ArrayBuffer }[];
  bytesRead: number;
  transfer: Transferable[];
}> {
  const slice = new Uint8Array(await file.slice(start, end).arrayBuffer());
  const slab = slabBuffer && slabSlotCount ? SharedTileSlab.attach(slabBuffer, slabSlotCount) : null;
  const v2Mips: { w: number; h: number; mip: number; byteLen: number; slabSlot?: number; buf?: ArrayBuffer }[] = [];
  const transfer: Transferable[] = [];
  for (const rec of records) {
    const chunkBytes = slice.subarray(rec.localOff, rec.localOff + rec.byteLen);
    const { header, payload } = chunkAt(chunkBytes, 0, [CHUNK.mini]);
    const framed = header.codec === CODEC.lz4
      ? lz4Decompress(payload, 6 + 128 * 128 * 4)
      : header.codec === CODEC.deflate
        ? await inflate(payload, 6 + 128 * 128 * 4, false)
        : payload;
    if (framed.byteLength < 6) throw new Error('Corrupt v2 mip chunk.');
    const dv = new DataView(framed.buffer, framed.byteOffset, 6);
    const w = dv.getUint16(0, true);
    const h = dv.getUint16(2, true);
    const mip = dv.getUint8(4);
    const byteLen = w * h * 4;
    const rgba = framed.subarray(6, 6 + byteLen);
    if (slab && rec.slabSlot !== undefined && byteLen <= SLAB_TILE_BYTES) {
      slab.view(rec.slabSlot).set(rgba);
      v2Mips.push({ w, h, mip, byteLen, slabSlot: rec.slabSlot });
    } else {
      const buf = rgba.slice().buffer;
      transfer.push(buf);
      v2Mips.push({ w, h, mip, byteLen, buf });
    }
  }
  return { v2Mips, bytesRead: slice.byteLength, transfer };
}

// ---------------------------------------------------------------- dispatch

addEventListener('message', (ev: MessageEvent<CodecRequest>) => {
  const req = ev.data;
  const started = req.trace ? performance.now() : 0;
  const reply = (msg: CodecResponse, transfer: Transferable[] = []) => postMessage({
    ...msg,
    ...(req.trace ? { workerTiming: {
      name: `${req.op} worker task`,
      startTimeOriginMs: performance.timeOrigin + started,
      durationMs: performance.now() - started,
    } } : {}),
  }, transfer);
  const fail = (e: unknown) => reply({ id: req.id, error: e instanceof Error ? e.message : String(e) });
  if (req.op === 'encode') {
    const workerSpans = req.trace ? [] : undefined;
    encode(req.bitmap, req.x0, req.y0, workerSpans)
      .then((tiles) => reply({ id: req.id, tiles, workerSpans }, tiles.map((t) => t.payload.buffer as ArrayBuffer)))
      .catch(fail);
  } else if (req.op === 'decode-raw') {
    decodeRaw(req.file, req.width, req.height)
      .then((raw) => reply({ id: req.id, raw }, [raw]))
      .catch(fail);
  } else if (req.op === 'decode-raw-batch') {
    decodeRawBatch(req.items)
      .then((raws) => reply({ id: req.id, raws }, raws))
      .catch(fail);
  } else if (req.op === 'decode-raw-pack-batch') {
    decodeRawPackBatch(req.file, req.items)
      .then((raws) => reply({ id: req.id, raws }, raws))
      .catch(fail);
  } else if (req.op === 'warm-store') {
    loadPacker(req.wasmUrl).then(() => reply({ id: req.id, warm: true }, [])).catch(fail);
  } else if (req.op === 'decode-store-batch') {
    decodeStoreBatch(req.file, req.items, req.wasmUrl)
      .then((packed) => reply({ id: req.id, packed }, [packed.bytes, packed.meta]))
      .catch(fail);
  } else if (req.op === 'inflate-json') {
    inflateJsonChunk(req.file, req.offset, req.length, req.maxBytes)
      .then((json) => reply({ id: req.id, json }))
      .catch(fail);
  } else if (req.op === 'decode-v2-mip-range') {
    decodeV2MipRange(req.file, req.start, req.end, req.records, req.slabBuffer, req.slabSlotCount)
      .then(({ v2Mips, bytesRead, transfer }) => reply({ id: req.id, v2Mips, bytesRead }, transfer))
      .catch(fail);
  } else {
    decode(req.file, req.width, req.height, req.y0, req.bandHeight, req.tiles, req.lengths)
      .then((bitmap) => reply({ id: req.id, bitmap }, [bitmap]))
      .catch(fail);
  }
});
