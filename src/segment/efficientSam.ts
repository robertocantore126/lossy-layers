/*
 * EfficientSAM ViT-T for the browser, matching cphoto's AI Object Selection:
 *   - Encoder (`efficient_sam_vitt_encoder.onnx`): WebGPU (fallback WASM), 1024x1024 stretched RGB over white
 *   - Decoder (`efficient_sam_vitt_decoder.onnx`): WASM (CPU), so hover/click decodes never contend with GPU
 *   - Candidate picking & 4-connected BFS (`samPickBoxMask`, `samPickPointMask`, `keepConnectedMask`)
 *     ported from cphoto's `src/engine_ai_select.c`.
 */

const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.webgpu.bundle.min.mjs';
const ORT_DIST = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
// Absolute: this runs in a worker that is a blob: URL in the built page, where
// a relative path has nothing to resolve against. '/' locally, '/lossy-layers/'
// on GitHub Pages (LOSSY_BASE in vite.config.ts).
const MODEL_BASE = `${self.location.origin}${__LOSSY_BASE__}models/efficientsam-vitt/`;
const CACHE = 'efficientsam-vitt-v1';

export const EFFSAM_SIDE = 1024;
const EFFSAM_PIXELS = EFFSAM_SIDE * EFFSAM_SIDE;

interface OrtTensor {
  data: Float32Array | BigInt64Array;
  dims: readonly number[];
}

interface OrtSession {
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
}

interface Ort {
  env: { wasm: { wasmPaths: string } };
  Tensor: new (
    type: 'float32' | 'int64',
    data: Float32Array | BigInt64Array,
    dims: number[],
  ) => OrtTensor;
  InferenceSession: {
    create(model: Uint8Array, opts: { executionProviders: string[] }): Promise<OrtSession>;
  };
}

export interface EfficientSamSlot {
  embeddings: OrtTensor;
  origW: number;
  origH: number;
}

export interface EfficientSamDecoded {
  width: number;
  height: number;
  scores: number[];
  data: ArrayBuffer[];
  best: number;
}

let ort: Ort | null = null;
let encoder: OrtSession | null = null;
let decoder: OrtSession | null = null;
let loading: Promise<void> | null = null;

async function fetchCached(name: string): Promise<Uint8Array> {
  const url = MODEL_BASE + name;
  let cache: Cache | null = null;
  try {
    cache = await caches.open(CACHE);
    const hit = await cache.match(url);
    if (hit) return new Uint8Array(await hit.arrayBuffer());
  } catch {
    cache = null;
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`EfficientSAM: ${url} returned ${res.status}`);
  if (cache) {
    try { await cache.put(url, res.clone()); } catch { /* fetched again next time */ }
  }
  return new Uint8Array(await res.arrayBuffer());
}

/** Load onnxruntime-web and both EfficientSAM ViT-T sessions once. */
export async function loadEfficientSam(warm = true): Promise<void> {
  if (encoder && decoder) return;
  if (loading) return loading;
  loading = (async () => {
    const mod = (await import(/* @vite-ignore */ ORT)) as unknown as Ort;
    mod.env.wasm.wasmPaths = ORT_DIST;
    ort = mod;
    const [encBytes, decBytes] = await Promise.all([
      fetchCached('efficient_sam_vitt_encoder.onnx'),
      fetchCached('efficient_sam_vitt_decoder.onnx'),
    ]);
    // Encoder on WebGPU (with WASM fallback); decoder on WASM (CPU) just like cphoto
    // runs sam_dec on CPU so interactive decodes never stall on GPU dispatch.
    encoder = await mod.InferenceSession.create(encBytes, { executionProviders: ['webgpu', 'wasm'] });
    decoder = await mod.InferenceSession.create(decBytes, { executionProviders: ['wasm'] });
    if (warm) await warmEfficientSam();
  })();
  try {
    await loading;
  } catch (e) {
    loading = null;
    encoder = null;
    decoder = null;
    throw e;
  }
}

async function warmEfficientSam(): Promise<void> {
  if (!ort || !encoder || !decoder) return;
  const blank = new Float32Array(3 * EFFSAM_PIXELS).fill(0.5);
  const encOut = await encoder.run({
    batched_images: new ort.Tensor('float32', blank, [1, 3, EFFSAM_SIDE, EFFSAM_SIDE]),
  });
  const emb = encOut.image_embeddings!;
  await decoder.run({
    image_embeddings: emb,
    batched_point_coords: new ort.Tensor('float32', new Float32Array([512, 512]), [1, 1, 1, 2]),
    batched_point_labels: new ort.Tensor('float32', new Float32Array([1]), [1, 1, 1]),
    orig_im_size: new ort.Tensor('int64', new BigInt64Array([BigInt(EFFSAM_SIDE), BigInt(EFFSAM_SIDE)]), [2]),
  });
}

/**
 * Stretch RGBA `pixels` (`width x height`) to 1024x1024 RGB [0..1] composited over white,
 * matching cphoto's `render_composite_rgb` + `ai_bg_sam`, and run the encoder.
 */
export async function encodeEfficientSam(
  pixels: ArrayBuffer,
  width: number,
  height: number,
): Promise<EfficientSamSlot> {
  await loadEfficientSam(false);
  const rgba = new Uint8ClampedArray(pixels);
  const nchw = new Float32Array(3 * EFFSAM_PIXELS);
  const inv255 = 1 / 255;

  for (let dy = 0; dy < EFFSAM_SIDE; dy++) {
    const sy = Math.min(height - 1, Math.max(0, Math.floor(((dy + 0.5) * height) / EFFSAM_SIDE)));
    const srcRow = sy * width;
    const dstRow = dy * EFFSAM_SIDE;
    for (let dx = 0; dx < EFFSAM_SIDE; dx++) {
      const sx = Math.min(width - 1, Math.max(0, Math.floor(((dx + 0.5) * width) / EFFSAM_SIDE)));
      const p = (srcRow + sx) * 4;
      const a = rgba[p + 3]! * inv255;
      const bg = 1 - a;
      const dst = dstRow + dx;
      nchw[dst] = rgba[p]! * inv255 * a + bg;
      nchw[EFFSAM_PIXELS + dst] = rgba[p + 1]! * inv255 * a + bg;
      nchw[EFFSAM_PIXELS * 2 + dst] = rgba[p + 2]! * inv255 * a + bg;
    }
  }

  const out = await encoder!.run({
    batched_images: new ort!.Tensor('float32', nchw, [1, 3, EFFSAM_SIDE, EFFSAM_SIDE]),
  });
  return { embeddings: out.image_embeddings!, origW: width, origH: height };
}

function sigmoidfSafe(x: number): number {
  if (x >= 6) return 1;
  if (x <= -6) return 0;
  return 1 / (1 + Math.exp(-x));
}

function clampInt(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Port of cphoto's `sam_pick_box_mask`. */
function samPickBoxMask(
  m3: Float32Array,
  ious: Float32Array,
  bx0: number,
  by0: number,
  bx1: number,
  by1: number,
  tol: number,
): number {
  let best = -1;
  let bestIou = 0;
  let bestFill = -1;
  const boxAreaSample = Math.max(1, ((bx1 - bx0) * (by1 - by0)) / 4);

  for (let k = 0; k < 3; k++) {
    const off = k * EFFSAM_PIXELS;
    let tot = 0;
    let inB = 0;
    let side = 0;
    let nside = 0;
    for (let y = 0; y < EFFSAM_SIDE; y += 2) {
      const row = off + y * EFFSAM_SIDE;
      const inY = y >= by0 - tol && y < by1 + tol;
      const inBoxY = y >= by0 && y < by1;
      const rimY = y < by0 + 2 || y >= by1 - 2;
      for (let x = 0; x < EFFSAM_SIDE; x += 2) {
        const on = m3[row + x]! > 0;
        if (on) {
          tot++;
          if (inY && x >= bx0 - tol && x < bx1 + tol) inB++;
        }
        if (inBoxY && x >= bx0 && x < bx1 && (rimY || x < bx0 + 2 || x >= bx1 - 2)) {
          nside++;
          if (on) side++;
        }
      }
    }
    if (ious[k]! > ious[bestIou]!) bestIou = k;
    const fill = inB / boxAreaSample;
    const isObject = tot > 0 && inB / tot >= 0.85 && side / Math.max(1, nside) < 0.25 && fill >= 0.02;
    if (isObject && fill > bestFill) {
      bestFill = fill;
      best = k;
    }
  }
  return best >= 0 ? best : bestIou;
}

/** Port of cphoto's `sam_pick_point_mask`. */
function samPickPointMask(m3: Float32Array, ious: Float32Array, px: number, py: number): number {
  let best = -1;
  let bestIou = 0;
  let bestCover = -1;

  for (let k = 0; k < 3; k++) {
    const off = k * EFFSAM_PIXELS;
    let on = 0;
    let n = 0;
    let side = 0;
    let nside = 0;
    for (let y = 0; y < EFFSAM_SIDE; y += 2) {
      const row = off + y * EFFSAM_SIDE;
      const rimY = y < 2 || y >= EFFSAM_SIDE - 2;
      for (let x = 0; x < EFFSAM_SIDE; x += 2) {
        const v = m3[row + x]! > 0;
        if (v) on++;
        n++;
        if (rimY || x < 2 || x >= EFFSAM_SIDE - 2) {
          nside++;
          if (v) side++;
        }
      }
    }
    if (ious[k]! > ious[bestIou]!) bestIou = k;
    const cover = on / Math.max(1, n);
    const isObject = m3[off + py * EFFSAM_SIDE + px]! > 0 && cover < 0.5 && side / Math.max(1, nside) < 0.25;
    if (isObject && cover > bestCover) {
      bestCover = cover;
      best = k;
    }
  }
  return best >= 0 ? best : bestIou;
}

/** Port of cphoto's `keep_connected_mask` (4-connected BFS over `mask > 0.25`). */
function keepConnectedMask(
  mask: Float32Array,
  seedX: number,
  seedY: number,
  useBox: boolean,
  bx0: number,
  by0: number,
  bx1: number,
  by1: number,
): void {
  const vis = new Uint8Array(EFFSAM_PIXELS);
  const queue = new Int32Array(EFFSAM_PIXELS);
  let head = 0;
  let tail = 0;

  if (useBox) {
    const cx0 = clampInt(bx0, 0, EFFSAM_SIDE - 1);
    const cy0 = clampInt(by0, 0, EFFSAM_SIDE - 1);
    const cx1 = clampInt(bx1, 0, EFFSAM_SIDE - 1);
    const cy1 = clampInt(by1, 0, EFFSAM_SIDE - 1);
    const mx = (cx0 + cx1) >> 1;
    const my = (cy0 + cy1) >> 1;
    const mid = my * EFFSAM_SIDE + mx;
    if (mask[mid]! > 0.45) {
      vis[mid] = 1;
      queue[tail++] = mid;
    } else {
      for (let y = cy0; y <= cy1; y++) {
        for (let x = cx0; x <= cx1; x++) {
          const idx = y * EFFSAM_SIDE + x;
          if (mask[idx]! > 0.5 && !vis[idx]) {
            vis[idx] = 1;
            queue[tail++] = idx;
          }
        }
      }
    }
  } else {
    const sx = clampInt(seedX, 0, EFFSAM_SIDE - 1);
    const sy = clampInt(seedY, 0, EFFSAM_SIDE - 1);
    let bestIdx = -1;
    let bestD2 = 1 << 30;
    for (let dy = -6; dy <= 6; dy++) {
      for (let dx = -6; dx <= 6; dx++) {
        const nx = clampInt(sx + dx, 0, EFFSAM_SIDE - 1);
        const ny = clampInt(sy + dy, 0, EFFSAM_SIDE - 1);
        const idx = ny * EFFSAM_SIDE + nx;
        const d2 = dx * dx + dy * dy;
        if (mask[idx]! > 0.45 && d2 < bestD2) {
          bestD2 = d2;
          bestIdx = idx;
        }
      }
    }
    if (bestIdx >= 0) {
      vis[bestIdx] = 1;
      queue[tail++] = bestIdx;
    }
  }

  while (head < tail) {
    const cur = queue[head++]!;
    const cx = cur % EFFSAM_SIDE;
    const cy = (cur - cx) / EFFSAM_SIDE;
    if (cx > 0) {
      const nidx = cur - 1;
      if (!vis[nidx] && mask[nidx]! > 0.25) { vis[nidx] = 1; queue[tail++] = nidx; }
    }
    if (cx + 1 < EFFSAM_SIDE) {
      const nidx = cur + 1;
      if (!vis[nidx] && mask[nidx]! > 0.25) { vis[nidx] = 1; queue[tail++] = nidx; }
    }
    if (cy > 0) {
      const nidx = cur - EFFSAM_SIDE;
      if (!vis[nidx] && mask[nidx]! > 0.25) { vis[nidx] = 1; queue[tail++] = nidx; }
    }
    if (cy + 1 < EFFSAM_SIDE) {
      const nidx = cur + EFFSAM_SIDE;
      if (!vis[nidx] && mask[nidx]! > 0.25) { vis[nidx] = 1; queue[tail++] = nidx; }
    }
  }

  if (tail > 0) {
    for (let i = 0; i < EFFSAM_PIXELS; i++) {
      if (!vis[i]) mask[i] = 0;
    }
  }
}

export async function decodeEfficientSam(
  slot: EfficientSamSlot,
  scale: number,
  points: { x: number; y: number; label: number }[],
  box: [number, number, number, number] | null,
): Promise<EfficientSamDecoded> {
  await loadEfficientSam(false);
  const kx = (EFFSAM_SIDE / slot.origW) * scale;
  const ky = (EFFSAM_SIDE / slot.origH) * scale;

  let coords: Float32Array;
  let labels: Float32Array;
  let npts: number;
  let bx0 = 0;
  let by0 = 0;
  let bx1 = 0;
  let by1 = 0;

  if (box && points.length === 0) {
    bx0 = clampInt(Math.floor(box[0] * kx), 0, EFFSAM_SIDE - 1);
    by0 = clampInt(Math.floor(box[1] * ky), 0, EFFSAM_SIDE - 1);
    bx1 = clampInt(Math.ceil(box[2] * kx), bx0 + 1, EFFSAM_SIDE);
    by1 = clampInt(Math.ceil(box[3] * ky), by0 + 1, EFFSAM_SIDE);
    coords = new Float32Array([bx0, by0, bx1 - 1, by1 - 1]);
    labels = new Float32Array([2, 3]);
    npts = 2;
  } else {
    const list = points.length ? points : [{ x: 0, y: 0, label: -1 }];
    npts = list.length;
    coords = new Float32Array(npts * 2);
    labels = new Float32Array(npts);
    for (let i = 0; i < npts; i++) {
      coords[i * 2] = list[i]!.x * kx;
      coords[i * 2 + 1] = list[i]!.y * ky;
      labels[i] = list[i]!.label;
    }
  }

  const out = await decoder!.run({
    image_embeddings: slot.embeddings,
    batched_point_coords: new ort!.Tensor('float32', coords, [1, 1, npts, 2]),
    batched_point_labels: new ort!.Tensor('float32', labels, [1, 1, npts]),
    orig_im_size: new ort!.Tensor('int64', new BigInt64Array([BigInt(EFFSAM_SIDE), BigInt(EFFSAM_SIDE)]), [2]),
  });

  const m3 = out.output_masks!.data as Float32Array;
  const ious = out.iou_predictions!.data as Float32Array;

  let best: number;
  const maskF = new Float32Array(EFFSAM_PIXELS);

  if (box && points.length === 0) {
    const tol = Math.max(4, Math.floor(0.03 * Math.max(bx1 - bx0, by1 - by0)));
    const rx0 = Math.max(0, bx0 - tol);
    const ry0 = Math.max(0, by0 - tol);
    const rx1 = Math.min(EFFSAM_SIDE, bx1 + tol);
    const ry1 = Math.min(EFFSAM_SIDE, by1 + tol);
    best = samPickBoxMask(m3, ious, bx0, by0, bx1, by1, tol);
    const off = best * EFFSAM_PIXELS;
    for (let y = ry0; y < ry1; y++) {
      const row = y * EFFSAM_SIDE;
      for (let x = rx0; x < rx1; x++) {
        maskF[row + x] = sigmoidfSafe(m3[off + row + x]!);
      }
    }
    keepConnectedMask(maskF, (bx0 + bx1) >> 1, (by0 + by1) >> 1, true, bx0, by0, bx1 - 1, by1 - 1);
  } else {
    const px = clampInt(Math.floor(coords[0]!), 0, EFFSAM_SIDE - 1);
    const py = clampInt(Math.floor(coords[1]!), 0, EFFSAM_SIDE - 1);
    best = samPickPointMask(m3, ious, px, py);
    const off = best * EFFSAM_PIXELS;
    for (let i = 0; i < EFFSAM_PIXELS; i++) maskF[i] = sigmoidfSafe(m3[off + i]!);
    keepConnectedMask(maskF, px, py, false, 0, 0, 0, 0);
  }

  // Return 3 planes (keeping the candidate array shape expected by SegmenterClient);
  // `best` holds the post-processed mask, and the others hold sigmoid-converted logits.
  const data: ArrayBuffer[] = [];
  for (let k = 0; k < 3; k++) {
    const buf = new Uint8Array(EFFSAM_PIXELS);
    if (k === best) {
      for (let i = 0; i < EFFSAM_PIXELS; i++) buf[i] = Math.round(maskF[i]! * 255);
    } else {
      const off = k * EFFSAM_PIXELS;
      for (let i = 0; i < EFFSAM_PIXELS; i++) buf[i] = Math.round(sigmoidfSafe(m3[off + i]!) * 255);
    }
    data.push(buf.buffer);
  }

  return {
    width: EFFSAM_SIDE,
    height: EFFSAM_SIDE,
    scores: Array.from(ious),
    data,
    best,
  };
}
