/**
 * Fast synchronous LZ4 block codec for `.lossy` Container v2 tiles, mipmaps, and binary tables.
 *
 * Wire format: `[u32le uncompressedLength] + raw LZ4 block`.
 * Runs synchronously in V8 JIT (~1 GB/s decode) with zero Web Streams / Promise overhead,
 * both on the main thread and inside `codec.worker.ts`.
 */

const HASH_LOG = 14;
const HASH_SIZE = 1 << HASH_LOG;
const MIN_MATCH = 4;
const MF_LIMIT = 12;
const LAST_LITERALS = 5;
const MAX_DISTANCE = 65535;

// Reusable hash table per thread (64 KB) to avoid per-tile GC allocations.
const hashTable = new Int32Array(HASH_SIZE);

/** Compress `src` into `[u32le rawLen] + LZ4 block`. */
export function lz4Compress(src: Uint8Array): Uint8Array<ArrayBuffer> {
  const n = src.length;
  // Worst-case LZ4 output size: 4-byte length prefix + n + (n / 255) + 16
  const maxOut = 4 + n + ((n / 255) | 0) + 16;
  const out = new Uint8Array(maxOut);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, n, true);
  if (n === 0) return out.subarray(0, 4) as Uint8Array<ArrayBuffer>;

  hashTable.fill(-1);
  let ip = 0;
  let anchor = 0;
  let op = 4;
  const mflimit = n - MF_LIMIT;
  const matchLimit = n - LAST_LITERALS;

  if (n >= MF_LIMIT + 1) {
    while (ip < mflimit) {
      const seq = (src[ip]! | (src[ip + 1]! << 8) | (src[ip + 2]! << 16) | (src[ip + 3]! << 24)) >>> 0;
      const h = (Math.imul(seq, 2654435761) >>> (32 - HASH_LOG)) & (HASH_SIZE - 1);
      const ref = hashTable[h]!;
      hashTable[h] = ip;

      if (
        ref < 0 ||
        ip - ref > MAX_DISTANCE ||
        src[ref] !== src[ip] ||
        src[ref + 1] !== src[ip + 1] ||
        src[ref + 2] !== src[ip + 2] ||
        src[ref + 3] !== src[ip + 3]
      ) {
        ip++;
        continue;
      }

      // Emit literals [anchor .. ip)
      const litLen = ip - anchor;
      const tokenPos = op++;
      if (litLen >= 15) {
        out[tokenPos] = 0xf0;
        let rem = litLen - 15;
        while (rem >= 255) { out[op++] = 255; rem -= 255; }
        out[op++] = rem;
      } else {
        out[tokenPos] = litLen << 4;
      }
      for (let i = 0; i < litLen; i++) out[op++] = src[anchor + i]!;

      // Emit match offset (little-endian u16)
      const dist = ip - ref;
      out[op++] = dist & 0xff;
      out[op++] = (dist >>> 8) & 0xff;

      // Extend match
      let mIp = ip + MIN_MATCH;
      let mRef = ref + MIN_MATCH;
      while (mIp < matchLimit && src[mIp] === src[mRef]) { mIp++; mRef++; }
      const matchLen = mIp - ip - MIN_MATCH;
      if (matchLen >= 15) {
        out[tokenPos] = out[tokenPos]! | 0x0f;
        let rem = matchLen - 15;
        while (rem >= 255) { out[op++] = 255; rem -= 255; }
        out[op++] = rem;
      } else {
        out[tokenPos] = out[tokenPos]! | matchLen;
      }

      ip = mIp;
      anchor = ip;
    }
  }

  // Emit trailing literals [anchor .. n)
  const lastLit = n - anchor;
  if (lastLit >= 15) {
    out[op++] = 0xf0;
    let rem = lastLit - 15;
    while (rem >= 255) { out[op++] = 255; rem -= 255; }
    out[op++] = rem;
  } else {
    out[op++] = lastLit << 4;
  }
  for (let i = 0; i < lastLit; i++) out[op++] = src[anchor + i]!;

  return out.slice(0, op);
}

/** Decompress `[u32le rawLen] + LZ4 block` into a newly allocated `Uint8Array`. */
export function lz4Decompress(src: Uint8Array, maxBytes = 64 * 1024 * 1024): Uint8Array<ArrayBuffer> {
  if (src.byteLength < 4) throw new Error('Corrupt LZ4 block (too short).');
  const dv = new DataView(src.buffer, src.byteOffset, 4);
  const rawLen = dv.getUint32(0, true);
  if (rawLen > maxBytes) throw new Error(`LZ4 block exceeds limit (${rawLen} > ${maxBytes}).`);
  const out = new Uint8Array(rawLen);
  if (rawLen === 0) return out;

  let ip = 4;
  let op = 0;
  const end = src.byteLength;

  while (ip < end) {
    const token = src[ip++]!;
    let litLen = token >>> 4;
    if (litLen === 15) {
      let s: number;
      do {
        if (ip >= end) throw new Error('Corrupt LZ4 literal length.');
        s = src[ip++]!;
        litLen += s;
      } while (s === 255);
    }
    if (ip + litLen > end || op + litLen > rawLen) throw new Error('Corrupt LZ4 literal copy.');
    out.set(src.subarray(ip, ip + litLen), op);
    ip += litLen;
    op += litLen;

    if (ip >= end) break; // End of block after last literals

    if (ip + 2 > end) throw new Error('Corrupt LZ4 match offset.');
    const dist = src[ip]! | (src[ip + 1]! << 8);
    ip += 2;
    if (dist === 0 || dist > op) throw new Error('Corrupt LZ4 match distance.');

    let matchLen = (token & 0x0f) + MIN_MATCH;
    if ((token & 0x0f) === 15) {
      let s: number;
      do {
        if (ip >= end) throw new Error('Corrupt LZ4 match length.');
        s = src[ip++]!;
        matchLen += s;
      } while (s === 255);
    }
    if (op + matchLen > rawLen) throw new Error('Corrupt LZ4 match overflow.');

    let mPos = op - dist;
    if (dist >= matchLen) {
      out.set(out.subarray(mPos, mPos + matchLen), op);
      op += matchLen;
    } else {
      for (let i = 0; i < matchLen; i++) out[op++] = out[mPos++]!;
    }
  }

  if (op !== rawLen) throw new Error(`Corrupt LZ4 block (decoded ${op} != ${rawLen}).`);
  return out;
}
