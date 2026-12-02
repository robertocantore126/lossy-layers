/**
 * The bytes a project is read from: a Blob already in memory, or a file on
 * disk that answers one range at a time.
 *
 * A `.lossy` file is built to be read by range — the manifest is found from
 * the footer, and later saves append tiles — so the reader only ever asks for
 * the ranges it needs (see `readRange` in `container.ts`). In the browser that
 * is free: a `File` is a lazy reference and `slice().arrayBuffer()` fetches
 * just those bytes. In the desktop window the file lives behind Rust, and the
 * page used to pull the whole thing over the loopback before it could look at
 * the header. `LazyBytes` closes that gap: it is a `size` and a function that
 * reads a range, so opening a 2 GB project costs the manifest and the
 * thumbnail, not the 2 GB.
 *
 * A caller that genuinely needs every byte (a codec worker, or a save that
 * composes a new file around the old one) asks for them with `wholeAsBlob`,
 * which is the one place that pays the full read.
 */

/** Bytes read on demand, in ranges. */
export interface ByteSource {
  readonly size: number;
  /** `len` bytes from `at`, clamped to the end of the file. */
  read(at: number, len: number): Promise<Uint8Array<ArrayBuffer>>;
  /** The same bytes as a Blob, for a `BlobPart` or a codec worker. */
  part(at: number, len: number): Promise<Blob>;
  /** Every byte, as a Blob. */
  whole(): Promise<Blob>;
}

/** A file the reader can take: one in memory, or one read by range. */
export type Bytes = Blob | ByteSource;

const isBlob = (b: Bytes): b is Blob => b instanceof Blob;

/** `len` bytes from `at`, whatever kind of source this is. */
export async function readAt(b: Bytes, at: number, len: number): Promise<Uint8Array<ArrayBuffer>> {
  if (isBlob(b)) return new Uint8Array(await b.slice(at, at + len).arrayBuffer());
  return b.read(at, len);
}

/** The same bytes, kept as a Blob rather than copied into a typed array. */
export async function partAt(b: Bytes, at: number, len: number): Promise<Blob> {
  if (isBlob(b)) return b.slice(at, at + len);
  return b.part(at, len);
}

/** Every byte, for a caller that cannot work in ranges. */
export async function wholeAsBlob(b: Bytes): Promise<Blob> {
  return isBlob(b) ? b : b.whole();
}

/**
 * A file read through a caller's range reader — the desktop window's loopback
 * endpoint, in practice.
 *
 * `whole()` is cached: a save reads the old pack once to compose the new file
 * around it, and asking twice should not cross the wire twice.
 */
export class LazyBytes implements ByteSource {
  /** Ranges read so far, and how many bytes crossed the wire: for the trace. */
  reads = 0;
  readBytes = 0;

  constructor(
    readonly name: string,
    readonly size: number,
    private readonly fetchRange: (at: number, len: number) => Promise<Uint8Array<ArrayBuffer>>,
  ) {}

  async read(at: number, len: number): Promise<Uint8Array<ArrayBuffer>> {
    const start = Math.max(0, Math.min(at, this.size));
    const want = Math.max(0, Math.min(len, this.size - start));
    if (want === 0) return new Uint8Array(0);
    const bytes = await this.fetchRange(start, want);
    this.reads++;
    this.readBytes += bytes.length;
    // A short answer is a real answer (the file shrank under us); a long one
    // would put bytes from outside the requested range into a chunk.
    return bytes.length > want ? bytes.subarray(0, want) : bytes;
  }

  async part(at: number, len: number): Promise<Blob> {
    return new Blob([await this.read(at, len) as BlobPart], { type: 'application/octet-stream' });
  }

  private wholeOnce: Promise<Blob> | null = null;

  whole(): Promise<Blob> {
    this.wholeOnce ??= this.part(0, this.size).catch((e: unknown) => {
      this.wholeOnce = null;
      throw e;
    });
    return this.wholeOnce;
  }
}

/**
 * Zero-copy concatenation of an existing `Bytes` pack and an appended `Blob`
 * tail. Range reads and slices route directly to `base` or `tail` without
 * materializing the base file in memory via `wholeAsBlob`.
 */
export class CompositeBytes implements ByteSource {
  readonly size: number;

  constructor(
    readonly base: Bytes,
    readonly tail: Blob,
  ) {
    this.size = base.size + tail.size;
  }

  async read(at: number, len: number): Promise<Uint8Array<ArrayBuffer>> {
    const start = Math.max(0, Math.min(at, this.size));
    const want = Math.max(0, Math.min(len, this.size - start));
    if (want === 0) return new Uint8Array(0);
    const split = this.base.size;
    if (start + want <= split) return readAt(this.base, start, want);
    if (start >= split) return readAt(this.tail, start - split, want);
    const leftLen = split - start;
    const [left, right] = await Promise.all([
      readAt(this.base, start, leftLen),
      readAt(this.tail, 0, want - leftLen),
    ]);
    const out = new Uint8Array(left.length + right.length);
    out.set(left, 0);
    out.set(right, left.length);
    return out;
  }

  async part(at: number, len: number): Promise<Blob> {
    const start = Math.max(0, Math.min(at, this.size));
    const want = Math.max(0, Math.min(len, this.size - start));
    if (want === 0) return new Blob([]);
    const split = this.base.size;
    if (start + want <= split) return partAt(this.base, start, want);
    if (start >= split) return partAt(this.tail, start - split, want);
    const leftLen = split - start;
    const [left, right] = await Promise.all([
      partAt(this.base, start, leftLen),
      partAt(this.tail, 0, want - leftLen),
    ]);
    return new Blob([left, right], { type: 'application/octet-stream' });
  }

  async whole(): Promise<Blob> {
    return new Blob([await wholeAsBlob(this.base), this.tail], { type: 'application/octet-stream' });
  }
}

/** Zero-copy view of the first `size` bytes of an existing `Bytes` source. */
export class PrefixBytes implements ByteSource {
  readonly size: number;

  constructor(
    readonly base: Bytes,
    size: number,
  ) {
    this.size = Math.max(0, Math.min(size, base.size));
  }

  async read(at: number, len: number): Promise<Uint8Array<ArrayBuffer>> {
    const start = Math.max(0, Math.min(at, this.size));
    const want = Math.max(0, Math.min(len, this.size - start));
    if (want === 0) return new Uint8Array(0);
    return readAt(this.base, start, want);
  }

  async part(at: number, len: number): Promise<Blob> {
    const start = Math.max(0, Math.min(at, this.size));
    const want = Math.max(0, Math.min(len, this.size - start));
    if (want === 0) return new Blob([]);
    return partAt(this.base, start, want);
  }

  whole(): Promise<Blob> {
    return this.part(0, this.size);
  }
}
