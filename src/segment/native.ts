import type { NativeEndpoint, NativeOp } from './types';

/**
 * The desktop app's ONNX Runtime, as the segment worker sees it.
 *
 * Inside Tauri the models run in the app's own process on DirectML
 * (src-tauri/src/ort_service.rs); in a browser this module is never switched
 * on and the worker keeps its WebGPU path. Tensors and model files go to the
 * app's loopback endpoint as raw bytes, in the layout `encode` writes and Rust
 * reads; the few small calls only Tauri can take (download, load) go through
 * the main thread, since a worker cannot reach Tauri.
 *
 * Only the networks move. Each model's pre- and post-processing stays in the
 * worker, shared with the browser path, so the two cannot answer differently
 * in anything but the arithmetic of the network itself.
 */

type Call = (op: NativeOp) => Promise<unknown>;

let call: Call | null = null;
let endpoint: NativeEndpoint | null = null;

/** Switch native on (with the worker's way to reach the main thread), or off. */
export function setNative(c: Call | null, e: NativeEndpoint | null): void {
  call = c && e ? c : null;
  endpoint = c && e ? e : null;
}

export function nativeOn(): boolean {
  return call !== null;
}

/** POST `body` to the endpoint's `path` with `params`; the answer's bytes. */
async function post(path: string, params: Record<string, string | undefined>, body: BodyInit): Promise<ArrayBuffer> {
  if (!endpoint) throw new Error('the native runtime is not switched on');
  const q = new URLSearchParams({ token: endpoint.token });
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, v);
  const res = await fetch(`${endpoint.url}${path}?${q}`, { method: 'POST', body });
  if (!res.ok) throw new Error(`native ${path}: ${await res.text()}`);
  return res.arrayBuffer();
}

/** A tensor going in: what transformers.js tensors and plain ones share. */
export interface TensorIn {
  /** `int64` or anything else for float32; a model's own outputs fed back have none. */
  type?: string;
  data: Float32Array | BigInt64Array | ArrayLike<number> | ArrayLike<bigint>;
  dims: readonly number[];
  /** When the values may be 8-bit pixels normalised by this map: sent as bytes if they are. */
  affine?: Affine;
}

/**
 * The map a transformers.js image processor applied to 8-bit pixels, from
 * its own settings: rescale, then normalise. Null when it does something
 * else, and the tensor then travels as float32.
 */
export function processorAffine(processor: unknown): Affine | null {
  const p = (processor as { image_processor?: Record<string, unknown> }).image_processor ?? (processor as Record<string, unknown>);
  const rescale = p.do_rescale === false ? 1 : Number(p.rescale_factor ?? 1 / 255);
  const three = (v: unknown): number[] | undefined => typeof v === 'number' ? [v, v, v] : (v as number[] | undefined);
  const mean = p.do_normalize === false ? [0, 0, 0] : three(p.image_mean);
  const std = p.do_normalize === false ? [1, 1, 1] : three(p.image_std);
  if (!mean || !std || mean.length !== 3 || std.length !== 3 || !Number.isFinite(rescale)) return null;
  return { scale: std.map((s) => rescale / s), bias: mean.map((m, c) => -m / std[c]!) };
}

/** A tensor coming out: always float32, the models' only output type here. */
export interface TensorOut {
  dims: number[];
  data: Float32Array;
}

const pad8 = (n: number): number => (n + 7) & ~7;

/**
 * `t` as bytes, when every value is `byte × scale + bias` of its channel
 * (axis 1) to within float rounding; null when one is not.
 *
 * A processed picture is: the library resizes in 8-bit and only then
 * rescales and normalises, so its values sit on a 256-step grid per channel.
 * Sent as bytes it is a quarter of the size, and the upload is what the
 * desktop path spends its time on (WebView2 sends about 120 MB/s).
 */
function quantize(t: TensorIn, affine: Affine): Uint8Array | null {
  const src = t.data as ArrayLike<number>;
  const n = src.length;
  const channels = t.dims[1] ?? 0;
  if (t.dims.length !== 4 || channels !== affine.scale.length || channels === 0) return null;
  const plane = n / channels / t.dims[0]!;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const c = Math.floor(i / plane) % channels;
    const s = affine.scale[c]!, b = affine.bias[c]!;
    const q = Math.round((src[i]! - b) / s);
    if (q < 0 || q > 255 || Math.abs(q * s + b - src[i]!) > 1e-3) return null;
    out[i] = q;
  }
  return out;
}

/** Per-channel `value = byte × scale + bias`. */
export interface Affine {
  scale: number[];
  bias: number[];
}

/** The wire layout; see `encode` in ort_service.rs for the description. */
function encode(feeds: Record<string, TensorIn>): ArrayBuffer {
  const enc = new TextEncoder();
  const parts = Object.entries(feeds).map(([name, t]) => {
    const n = t.dims.reduce((a, b) => a * b, 1);
    const bytes = t.type !== 'int64' && t.affine ? quantize(t, t.affine) : null;
    const kind = t.type === 'int64' ? 1 : bytes ? 2 : 0;
    const payload = kind === 1 ? n * 8 : kind === 2 ? t.affine!.scale.length * 8 + n : n * 4;
    return { name: enc.encode(name), kind, t, n, bytes, payload };
  });
  let size = 4;
  for (const p of parts) size = pad8(pad8(size + 4 + p.name.length + 2) + p.t.dims.length * 8 + p.payload);
  const buf = new ArrayBuffer(size);
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);
  let at = 0;
  view.setUint32(at, parts.length, true); at += 4;
  for (const p of parts) {
    view.setUint32(at, p.name.length, true); at += 4;
    u8.set(p.name, at); at += p.name.length;
    view.setUint8(at++, p.kind);
    view.setUint8(at++, p.t.dims.length);
    at = pad8(at);
    for (const d of p.t.dims) { view.setBigInt64(at, BigInt(d), true); at += 8; }
    if (p.kind === 1) {
      const out = new BigInt64Array(buf, at, p.n);
      const src = p.t.data;
      for (let i = 0; i < p.n; i++) out[i] = BigInt((src as ArrayLike<bigint | number>)[i]!);
    } else if (p.kind === 2) {
      const { scale, bias } = p.t.affine!;
      for (const v of [...scale, ...bias]) { view.setFloat32(at, v, true); at += 4; }
      u8.set(p.bytes!, at);
    } else {
      const out = new Float32Array(buf, at, p.n);
      const src = p.t.data as ArrayLike<number>;
      if (src instanceof Float32Array) out.set(src);
      else for (let i = 0; i < p.n; i++) out[i] = Number(src[i]);
    }
    at = pad8(at + (p.kind === 1 ? p.n * 8 : p.kind === 2 ? p.n : p.n * 4));
  }
  return buf;
}

function decode(buf: ArrayBuffer): Record<string, TensorOut> {
  const view = new DataView(buf);
  const dec = new TextDecoder();
  const out: Record<string, TensorOut> = {};
  let at = 0;
  const count = view.getUint32(at, true); at += 4;
  for (let k = 0; k < count; k++) {
    const len = view.getUint32(at, true); at += 4;
    const name = dec.decode(new Uint8Array(buf, at, len)); at += len;
    const type = view.getUint8(at++);
    const rank = view.getUint8(at++);
    at = pad8(at);
    const dims: number[] = [];
    for (let i = 0; i < rank; i++) { dims.push(Number(view.getBigInt64(at, true))); at += 8; }
    if (type !== 0) throw new Error(`output ${name} is not float32`);
    const n = dims.reduce((a, b) => a * b, 1);
    out[name] = { dims, data: new Float32Array(buf, at, n) };
    at = pad8(at + n * 4);
  }
  return out;
}

function need(): Call {
  if (!call) throw new Error('the native runtime is not switched on');
  return call;
}

/** Download each of `files` into model folder `dir`, unless it is already there. */
export async function fetchFiles(dir: string, files: { name: string; url: string }[]): Promise<void> {
  // One at a time: they share one connection's worth of bandwidth anyway, and
  // the progress the panel shows then reads as one file after another.
  for (const f of files) await need()({ op: 'fetch', dir, name: f.name, url: f.url });
}

/** Store `bytes` as `name` in model folder `dir` (for models assembled here). */
export async function putFile(dir: string, name: string, bytes: Uint8Array): Promise<void> {
  await post('/put', { dir, name }, bytes as Uint8Array<ArrayBuffer>);
}

export class NativeSession {
  private constructor(
    readonly key: string,
    readonly inputNames: string[],
    readonly outputNames: string[],
  ) {}

  /** Load `main` from folder `dir` as session `key`; loading twice is free. */
  static async open(dir: string, key: string, main: string, fuse = false): Promise<NativeSession> {
    const info = (await need()({ op: 'load', dir, key, main, fuse })) as { inputs: string[]; outputs: string[] };
    return new NativeSession(key, info.inputs, info.outputs);
  }

  /**
   * Run on `feeds` (only the ones the model takes are sent). With `stash`,
   * the outputs stay in the app under that name and only those in `send` come
   * back; `from` adds those stashes' tensors to the inputs.
   */
  async run(
    feeds: Record<string, TensorIn>,
    opts: { stash?: string; send?: string[]; from?: string[] } = {},
  ): Promise<Record<string, TensorOut>> {
    const sent: Record<string, TensorIn> = {};
    for (const name of this.inputNames) if (feeds[name]) sent[name] = feeds[name]!;
    return decode(await post('/run', {
      key: this.key,
      stash: opts.stash,
      send: opts.send?.join(','),
      from: opts.from?.join(','),
    }, encode(sent)));
  }
}
