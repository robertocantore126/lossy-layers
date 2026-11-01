/*
 * CascadePSP (Cheng et al., CVPR 2020): a network that takes a picture and a
 * rough mask of something in it and answers with the mask corrected. It is
 * class-agnostic, so it refines whatever SAM was asked about, and it is the
 * same kind of stage as Photoshop's own refiners, which take the image plus the
 * current mask as a fourth channel (see docs/photoshop-object-selection-pipeline.md).
 *
 * The weights are the author's browser export, hkchengrex/CascadePSP-onnx (MIT):
 * the network split into three graphs — trunk, mid, head — whose weights come
 * in one int8 file and are put back into each graph's external data here. The
 * test-time schedule is not in the graphs; `refine` below is a port of
 * `process_high_res_im` and `PSPNet.forward` from the original repository.
 *
 * Runs inside the segment worker, one request at a time like the other models.
 */

import { NativeSession, nativeOn, putFile } from './native';

const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.webgpu.bundle.min.mjs';
const ORT_DIST = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
const REPO = 'https://huggingface.co/hkchengrex/CascadePSP-onnx/resolve/main/';
const CACHE = 'cascadepsp-onnx-v1';

/** The longest side the global step reads, and the tile size of the local step (the paper's L). */
const L = 900;
/** The local step's tile stride, and the margin of each tile that is not trusted. */
const STRIDE = 450;
const PAD = 16;

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

interface OrtTensor { data: Float32Array; dims: readonly number[] }
/** What a native session's run also takes (see `NativeSession.run`); never passed to onnxruntime-web. */
interface Keep { stash?: string; send?: string[]; from?: string[] }
interface OrtSession { run(feeds: Record<string, OrtTensor>, keep?: Keep): Promise<Record<string, OrtTensor>> }
interface Ort {
  env: { wasm: { wasmPaths: string } };
  Tensor: new (type: 'float32', data: Float32Array, dims: number[]) => OrtTensor;
  InferenceSession: {
    create(model: Uint8Array, opts: {
      executionProviders: string[];
      externalData: { path: string; data: Uint8Array }[];
    }): Promise<OrtSession>;
  };
}

interface Packed {
  n?: number;
  rows?: number;
  q: 'int8' | 'raw';
  scales?: number;
  src: number;
  off: number;
  bytes?: number;
}
interface Manifest {
  graphs: Record<'trunk' | 'mid' | 'head', { onnx: string; dataPath: string; dataBytes: number; tensors: Packed[] }>;
}

let ort: Ort | null = null;
let sessions: { trunk: OrtSession; mid: OrtSession; head: OrtSession } | null = null;
let loading: Promise<void> | null = null;

/** A file of the export, from the browser's cache when it has been fetched before. */
async function file(name: string): Promise<ArrayBuffer> {
  const url = REPO + name;
  let cache: Cache | null = null;
  try {
    cache = await caches.open(CACHE);
    const hit = await cache.match(url);
    if (hit) return hit.arrayBuffer();
  } catch {
    cache = null;
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`CascadePSP: ${name} answered ${res.status}`);
  if (cache) {
    try { await cache.put(url, res.clone()); } catch { /* fetched again next time */ }
  }
  return res.arrayBuffer();
}

/**
 * The three graphs on the desktop runtime. The app keeps them as files: on
 * the first run each graph and its rebuilt external data are written there,
 * after which opening them needs nothing from here.
 */
async function nativeSessions(): Promise<{ trunk: OrtSession; mid: OrtSession; head: OrtSession }> {
  const dir = 'cascadepsp--v1';
  const open = async (name: 'trunk' | 'mid' | 'head', manifest?: Manifest, blob?: ArrayBuffer): Promise<OrtSession> => {
    if (manifest && blob) {
      const g = manifest.graphs[name];
      await putFile(dir, g.dataPath, externalData(blob, g));
      await putFile(dir, `${name}.onnx`, new Uint8Array(await file(g.onnx)));
    }
    const s = await NativeSession.open(dir, `${dir}/${name}`, `${name}.onnx`, true);
    return { run: (feeds, keep) => s.run(feeds, keep) as Promise<Record<string, OrtTensor>> };
  };
  try {
    return { trunk: await open('trunk'), mid: await open('mid'), head: await open('head') };
  } catch {
    // Not written yet (or written by an older build): assemble and write them.
    const manifest = JSON.parse(new TextDecoder().decode(await file('manifest.json'))) as Manifest;
    const blob = await file('weights.bin');
    return { trunk: await open('trunk', manifest, blob), mid: await open('mid', manifest, blob), head: await open('head', manifest, blob) };
  }
}

/** One graph's external data, rebuilt from the shared weight file. */
function externalData(blob: ArrayBuffer, g: Manifest['graphs']['trunk']): Uint8Array {
  const out = new Uint8Array(g.dataBytes);
  const bytes = new Uint8Array(blob);
  for (const t of g.tensors) {
    if (t.q === 'raw') {
      out.set(bytes.subarray(t.src, t.src + t.bytes!), t.off);
      continue;
    }
    const n = t.n!, rows = t.rows!, cols = n / rows;
    const q = new Int8Array(blob, t.src, n);
    const scale = new Float32Array(blob.slice(t.scales!, t.scales! + rows * 4));
    const dst = new Float32Array(out.buffer, t.off, n);
    for (let r = 0; r < rows; r++) {
      const s = scale[r]!;
      for (let i = r * cols, e = i + cols; i < e; i++) dst[i] = q[i]! * s;
    }
  }
  return out;
}

export function load(): Promise<void> {
  if (sessions) return Promise.resolve();
  loading ??= (async () => {
    if (nativeOn()) {
      sessions = await nativeSessions();
      // `forward` builds its feeds with `ort.Tensor`; on the desktop runtime a
      // plain tensor is all a feed is.
      ort = { Tensor: class { constructor(readonly type: string, readonly data: Float32Array, readonly dims: number[]) {} } } as unknown as Ort;
      return;
    }
    ort = (await import(/* @vite-ignore */ ORT)) as unknown as Ort;
    ort.env.wasm.wasmPaths = ORT_DIST;
    const manifest = JSON.parse(new TextDecoder().decode(await file('manifest.json'))) as Manifest;
    const blob = await file('weights.bin');
    const open = async (name: 'trunk' | 'mid' | 'head'): Promise<OrtSession> => {
      const g = manifest.graphs[name];
      return ort!.InferenceSession.create(new Uint8Array(await file(g.onnx)), {
        executionProviders: ['webgpu', 'wasm'],
        externalData: [{ path: g.dataPath, data: externalData(blob, g) }],
      });
    };
    sessions = { trunk: await open('trunk'), mid: await open('mid'), head: await open('head') };
  })().catch((e) => {
    loading = null;
    throw e;
  });
  return loading;
}

// ------------------------------------------------------------------ maths

/** Rows of an adaptive average pool from `n` positions to `s`, as `pool_matrix` builds them. */
function poolMatrix(n: number, s: number, transposed: boolean): Float32Array {
  const m = new Float32Array(n * s);
  for (let i = 0; i < s; i++) {
    const start = Math.floor((i * n) / s);
    const end = Math.floor(((i + 1) * n + s - 1) / s);
    for (let p = start; p < end; p++) {
      if (transposed) m[p * s + i] = 1 / (end - start);
      else m[i * n + p] = 1 / (end - start);
    }
  }
  return m;
}

/** Bilinear resize of a one-channel plane (align_corners=False, as F.interpolate). */
function resize(src: Float32Array, w: number, h: number, W: number, H: number): Float32Array {
  if (w === W && h === H) return src;
  const out = new Float32Array(W * H);
  const sx = w / W, sy = h / H;
  for (let y = 0; y < H; y++) {
    const fy = Math.max(0, (y + 0.5) * sy - 0.5);
    const y0 = Math.min(h - 1, Math.floor(fy)), y1 = Math.min(h - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < W; x++) {
      const fx = Math.max(0, (x + 0.5) * sx - 0.5);
      const x0 = Math.min(w - 1, Math.floor(fx)), x1 = Math.min(w - 1, x0 + 1), tx = fx - x0;
      const a = src[y0 * w + x0]! * (1 - tx) + src[y0 * w + x1]! * tx;
      const b = src[y1 * w + x0]! * (1 - tx) + src[y1 * w + x1]! * tx;
      out[y * W + x] = a * (1 - ty) + b * ty;
    }
  }
  return out;
}

/** Box-average downscale of a one-channel plane, for shrinking (resize_max_side's 'area'). */
function area(src: Float32Array, w: number, h: number, W: number, H: number): Float32Array {
  if (W >= w && H >= h) return resize(src, w, h, W, H);
  const out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const ya = Math.floor((y * h) / H), yb = Math.max(ya + 1, Math.floor(((y + 1) * h) / H));
    for (let x = 0; x < W; x++) {
      const xa = Math.floor((x * w) / W), xb = Math.max(xa + 1, Math.floor(((x + 1) * w) / W));
      let s = 0;
      for (let yy = ya; yy < yb; yy++) for (let xx = xa; xx < xb; xx++) s += src[yy * w + xx]!;
      out[y * W + x] = s / ((yb - ya) * (xb - xa));
    }
  }
  return out;
}

/** A region's three normalised image channels. */
interface Planes { w: number; h: number; im: Float32Array[]; }

function cropPlane(src: Float32Array, w: number, x0: number, y0: number, cw: number, ch: number): Float32Array {
  const out = new Float32Array(cw * ch);
  for (let y = 0; y < ch; y++) out.set(src.subarray((y0 + y) * w + x0, (y0 + y) * w + x0 + cw), y * cw);
  return out;
}

const sigmoid = (v: number): number => 1 / (1 + Math.exp(-v));

/**
 * `PSPNet.forward`, through the three graphs: `seg` and the intermediate
 * planes are in -1..1. With `inter8` and `inter4` given, only the last of the
 * three iterations runs, as in the local step. Returns pred_224 and pred_56_2,
 * both sigmoids, at the region's size.
 */
async function forward(
  p: Planes,
  seg: Float32Array,
  inter8?: Float32Array,
  inter4?: Float32Array,
): Promise<{ p224: Float32Array; p56: Float32Array }> {
  const s = sessions!, o = ort!;
  const { w, h } = p;
  // Padded to multiples of 8: the image with zeros, the masks with -1 (`safe_forward`).
  const W = Math.ceil(w / 8) * 8, H = Math.ceil(h / 8) * 8;
  const plane = W * H;
  const padded = (src: Float32Array, fill: number): Float32Array => {
    if (W === w && H === h) return src;
    const out = new Float32Array(plane).fill(fill);
    for (let y = 0; y < h; y++) out.set(src.subarray(y * w, y * w + w), y * W);
    return out;
  };
  const im = p.im.map((c) => padded(c, 0));
  const sg = padded(seg, -1);
  const pools: Record<string, OrtTensor> = {};
  for (const k of [2, 3, 6]) {
    pools[`ph${k}`] = new o.Tensor('float32', poolMatrix(H / 8, k, false), [k, H / 8]);
    pools[`pwt${k}`] = new o.Tensor('float32', poolMatrix(W / 8, k, true), [W / 8, k]);
  }
  const x6 = (a: Float32Array, b: Float32Array): OrtTensor => {
    const x = new Float32Array(6 * plane);
    x.set(im[0]!, 0); x.set(im[1]!, plane); x.set(im[2]!, 2 * plane);
    x.set(sg, 3 * plane); x.set(a, 4 * plane); x.set(b, 5 * plane);
    return new o.Tensor('float32', x, [1, 6, H, W]);
  };
  const tanh = (t: OrtTensor): Float32Array => t.data.map(Math.tanh);

  // On the desktop runtime the feature maps one graph hands the next (tens of
  // MB a pass) stay in the app: each run keeps its outputs there and sends
  // back only the small masks read here. In a browser they are just values.
  const native = nativeOn();
  // onnxruntime-web reads a second argument as its own run options.
  const run = (g: OrtSession, feeds: Record<string, OrtTensor>, keep: Keep): Promise<Record<string, OrtTensor>> =>
    native ? g.run(feeds, keep) : g.run(feeds);
  const trunk = (feeds: Record<string, OrtTensor>, send: string[]): Promise<Record<string, OrtTensor>> =>
    run(s.trunk, feeds, { stash: 'psp/trunk', send });
  const midOf = (t: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>> =>
    run(s.mid, native ? {} : { p: t.p!, f2: t.f2! }, { stash: 'psp/mid', send: ['s4'], from: ['psp/trunk'] });

  let t8: Float32Array, t4: Float32Array;
  if (inter8 && inter4) {
    t8 = padded(inter8, -1);
    t4 = padded(inter4, -1);
  } else {
    const first = await trunk({ x: x6(sg, sg), ...pools }, ['s8']);
    const r8 = tanh(first.s8!);
    // (x, seg, tanh s8, tanh s8): the second iteration reads the first one's answer twice.
    const second = await trunk({ x: x6(r8, r8), ...pools }, ['s8']);
    const mid = await midOf(second);
    t8 = tanh(second.s8!);
    t4 = tanh(mid.s4!);
  }
  const third = await trunk({ x: x6(t8, t4), ...pools }, []);
  const mid = await midOf(third);
  const imT = new o.Tensor('float32', (() => {
    const a = new Float32Array(3 * plane);
    a.set(im[0]!, 0); a.set(im[1]!, plane); a.set(im[2]!, 2 * plane);
    return a;
  })(), [1, 3, H, W]);
  const head = await run(s.head, native ? { im: imT } : { q: mid.q!, f1: third.f1!, im: imT }, { from: ['psp/mid', 'psp/trunk'] });
  const crop = (d: Float32Array): Float32Array => {
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = sigmoid(d[y * W + x]!);
    return out;
  };
  return { p224: crop(head.s1!.data), p56: crop(mid.s4!.data) };
}

/**
 * `mask` (coverage, 0..255, `w`×`h`) corrected against `rgba`, as coverage.
 *
 * `process_high_res_im`: a global pass over the whole region (shrunk to L if
 * larger), then a local pass over L-sized tiles at full size, each starting
 * from the global answer, skipping tiles that are nearly all inside or out.
 */
export async function refine(rgba: Uint8ClampedArray, w: number, h: number, mask: Uint8Array, fast = false): Promise<Uint8Array> {
  await load();
  const n = w * h;
  const im = [0, 1, 2].map((c) => {
    const p = new Float32Array(n);
    for (let i = 0; i < n; i++) p[i] = (rgba[i * 4 + c]! / 255 - MEAN[c]!) / STD[c]!;
    return p;
  });
  const seg = new Float32Array(n);
  for (let i = 0; i < n; i++) seg[i] = (mask[i]! / 255 - 0.5) / 0.5;

  // Global step.
  const k = Math.min(1, L / Math.max(w, h));
  const gw = Math.max(1, Math.round(w * k)), gh = Math.max(1, Math.round(h * k));
  const global = await forward({ w: gw, h: gh, im: im.map((c) => area(c, w, h, gw, gh)) }, area(seg, w, h, gw, gh));
  if (fast && k === 1) {
    // The library's own `fast`: a region that fits L was read at full size
    // already, and the local step would run the last iteration over it again.
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = Math.round(Math.min(1, Math.max(0, global.p224[i]!)) * 255);
    return out;
  }

  // Local step, at full size.
  const r224 = resize(global.p224, gw, gh, w, h).map((v) => (v > 0.5 ? 1 : -1));
  const r56 = resize(global.p56, gw, gh, w, h).map((v) => v * 2 - 1);
  const sum = new Float32Array(n);
  const weight = new Float32Array(n);
  const step = STRIDE - PAD * 2;
  const seen = new Set<number>();
  for (let xi = 0; xi <= Math.floor(w / step); xi++) {
    for (let yi = 0; yi <= Math.floor(h / step); yi++) {
      let sx = xi * step, sy = yi * step, ex = sx + L, ey = sy + L;
      if (ey > h) { ey = h; sy = h - L; }
      if (ex > w) { ex = w; sx = w - L; }
      sx = Math.max(0, sx); sy = Math.max(0, sy);
      ex = Math.min(w, ex); ey = Math.min(h, ey);
      if (seen.has(sy * w + sx)) continue;
      seen.add(sy * w + sx);
      const cw = ex - sx, ch = ey - sy;
      const s224 = cropPlane(r224, w, sx, sy, cw, ch);
      let inside = 0;
      for (const v of s224) if (v > 0) inside++;
      const share = inside / (cw * ch);
      if (share > 0.9 || share < 0.1) continue;
      const tile = await forward(
        { w: cw, h: ch, im: im.map((c) => cropPlane(c, w, sx, sy, cw, ch)) },
        s224, s224, cropPlane(r56, w, sx, sy, cw, ch),
      );
      // The tile's own margin is not trusted, except where it is the region's edge.
      const px0 = sx ? PAD : 0, py0 = sy ? PAD : 0;
      const px1 = ex !== w ? cw - PAD : cw, py1 = ey !== h ? ch - PAD : ch;
      for (let y = py0; y < py1; y++) {
        for (let x = px0; x < px1; x++) {
          const i = (sy + y) * w + sx + x;
          sum[i] += tile.p224[y * cw + x]!;
          weight[i]! += 1;
        }
      }
    }
  }
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const v = weight[i] ? sum[i]! / weight[i]! : r224[i]! / 2 + 0.5;
    out[i] = Math.round(Math.min(1, Math.max(0, v)) * 255);
  }
  return out;
}
