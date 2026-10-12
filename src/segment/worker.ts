import type { WorkerRequest, WorkerResponse } from './types';

declare function postMessage(message: unknown, transfer?: Transferable[]): void;

/**
 * Segment Anything, off the main thread.
 *
 * Two things make this worth a worker at all. The image encoder is seconds of
 * work on a large image, and hover mode decodes continuously; either one on the
 * main thread would stall the very canvas it is supposed to be highlighting.
 *
 * The structural fact worth knowing is that SAM is two models, not one. The
 * vision encoder turns an image into embeddings once; the prompt encoder and
 * mask decoder turn embeddings plus a click into a mask in tens of
 * milliseconds. So the expensive half runs when the image changes — which is
 * exactly the "scan the image in the background" the tool promises — and hover
 * only ever pays the cheap half.
 *
 * The library arrives as a plain dynamic import from a URL, left alone by the
 * bundler on purpose. It only loads when someone first uses the tool, and an
 * app people open to erase a background has no business carrying an inference
 * runtime for everyone else.
 */

/** SlimSAM-77, uniform sampling: ~14 MB quantized, which is what makes this sane in a browser. */
const MODEL_ID = 'Xenova/slimsam-77-uniform';
const CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.0';

/**
 * Just enough of the library's shape to call it.
 *
 * Written out rather than imported because the package is not a dependency:
 * pulling its types in would tie the build to a version we deliberately load at
 * runtime instead.
 */
interface ProcessorInputs {
  reshaped_input_sizes: number[][];
  original_sizes: number[][];
}

interface MaskTensor {
  dims: number[];
  data: Uint8Array;
}

interface SamLike {
  get_image_embeddings(inputs: unknown): Promise<Record<string, unknown>>;
  (inputs: Record<string, unknown>): Promise<{ pred_masks: unknown; iou_scores: { data: Float32Array } }>;
}

interface ProcessorLike {
  (image: unknown): Promise<ProcessorInputs>;
  post_process_masks(masks: unknown, original: unknown, reshaped: unknown): Promise<MaskTensor[]>;
}

interface TransformersModule {
  SamModel: { from_pretrained(id: string, options: Record<string, unknown>): Promise<SamLike> };
  AutoProcessor: { from_pretrained(id: string): Promise<ProcessorLike> };
  RawImage: new (data: Uint8ClampedArray, width: number, height: number, channels: number) => unknown;
  Tensor: new (type: string, data: readonly number[] | readonly bigint[], dims: number[]) => unknown;
}

let lib: TransformersModule | null = null;
let model: SamLike | null = null;
let processor: ProcessorLike | null = null;
let device = 'wasm';
let dtype = 'q8';

/** What the processor made of the last image we sent. */
let processed: ProcessorInputs | null = null;
let embeddings: Record<string, unknown> | null = null;

const post = (m: WorkerResponse, transfer: Transferable[] = []): void => postMessage(m, transfer);

const fail = (id: number, e: unknown): void =>
  post({ id, type: 'error', message: e instanceof Error ? e.message : String(e) });

/** A backend and a precision, which are only ever chosen together. */
interface Candidate {
  device: string;
  dtype: string;
}

interface AdapterLike {
  features: { has(name: string): boolean };
}

/**
 * The backends to try, best first.
 *
 * WebGPU is not one thing: fp16 weights need the adapter's `shader-f16`
 * feature, and merely having `navigator.gpu` says nothing about it. This
 * browser has WebGPU without that feature, so "present" was the wrong test and
 * it failed at load with "the device (webgpu) does not support fp16". Hence a
 * probe rather than a check for the API, and full precision as the WebGPU
 * fallback: fp32 weights exist in the same repository and every adapter runs
 * them, at the cost of a larger download.
 *
 * wasm/q8 is last because it always works and is the only option with no GPU at
 * all — but it is also the slowest, so it is a floor rather than a preference.
 */
async function candidates(): Promise<Candidate[]> {
  const list: Candidate[] = [];
  try {
    const gpu = (navigator as unknown as {
      gpu?: { requestAdapter(): Promise<AdapterLike | null> };
    }).gpu;
    const adapter = gpu ? await gpu.requestAdapter() : null;
    if (adapter) {
      if (adapter.features.has('shader-f16')) list.push({ device: 'webgpu', dtype: 'fp16' });
      list.push({ device: 'webgpu', dtype: 'fp32' });
    }
  } catch {
    /* no WebGPU here is not an error, just the slower path */
  }
  list.push({ device: 'wasm', dtype: 'q8' });
  return list;
}

/**
 * Load on the first backend that takes, not the first one that looks right.
 *
 * The probe above narrows the odds but cannot settle them — a driver can still
 * refuse a model it advertises support for — and a failed load is recoverable
 * precisely because the weights are re-fetched by the next attempt. So each
 * candidate is a try rather than a claim, and the last one needs no hardware at
 * all.
 */
async function load(): Promise<void> {
  if (model && processor && lib) return;
  const mod = (await import(/* @vite-ignore */ CDN)) as unknown as TransformersModule;
  lib = mod;

  let last: unknown = null;
  for (const option of await candidates()) {
    try {
      model = await mod.SamModel.from_pretrained(MODEL_ID, {
        device: option.device,
        dtype: option.dtype,
        progress_callback: (p: { status?: string; loaded?: number; total?: number; file?: string }) => {
          if (p.status === 'progress' && typeof p.total === 'number') {
            post({ type: 'progress', loaded: p.loaded ?? 0, total: p.total, file: p.file ?? '' });
          }
        },
      });
      processor = await mod.AutoProcessor.from_pretrained(MODEL_ID);
      device = option.device;
      dtype = option.dtype;
      return;
    } catch (e) {
      // Half-loaded state is worse than none: clear it before the next attempt
      // so nothing reuses weights from a backend that just refused them.
      last = e;
      model = null;
      processor = null;
    }
  }
  throw last ?? new Error('no backend could load the segmentation model');
}

async function encode(msg: Extract<WorkerRequest, { type: 'encode' }>): Promise<void> {
  await load();
  const image = new lib!.RawImage(new Uint8ClampedArray(msg.pixels), msg.width, msg.height, 4);
  const inputs = await processor!(image);
  // This is the one expensive call. Everything after it is a decoder.
  embeddings = await model!.get_image_embeddings(inputs);
  processed = inputs;
}

async function decode(msg: Extract<WorkerRequest, { type: 'decode' }>): Promise<void> {
  await load();
  if (!embeddings || !processed) throw new Error('the image has not been encoded yet');

  const [oh, ow] = [processed.original_sizes[0]![0]!, processed.original_sizes[0]![1]!];
  const [rh, rw] = [processed.reshaped_input_sizes[0]![0]!, processed.reshaped_input_sizes[0]![1]!];
  // Prompts arrive in the pixels we sent, and the processor may have resized
  // those again on the way in, so both factors belong here rather than at the
  // call site: this is the only place that knows what the processor did.
  const kx = (rw / ow) * msg.scale;
  const ky = (rh / oh) * msg.scale;

  // This decoder takes four inputs, and `input_boxes` is not one of them, so a
  // drag cannot arrive as a box prompt — passing one gets the tensor dropped
  // with a warning and the model then answers about nothing. It becomes a
  // positive point at the middle of the box instead, and the caller clips the
  // answer to the shape that was drawn, which is what still makes the boundary
  // decide what can be selected.
  //
  // The two corners with labels 2 and 3 were the other candidate, since that is
  // the encoding the reference implementation uses before the prompt encoder.
  // Measured here, it selects the whole frame whatever the box: this export's
  // label embeddings do not carry those roles.
  const pts: { x: number; y: number; label: number }[] = msg.points.map((p) => ({
    x: p.x,
    y: p.y,
    label: p.label,
  }));
  if (msg.box) {
    const [x1, y1, x2, y2] = msg.box;
    pts.push({ x: (x1 + x2) / 2, y: (y1 + y2) / 2, label: 1 });
  }
  // A prompt can never actually be empty — every gesture sends points or a box
  // — but the point tensor is still required, and SAM's own convention for
  // "this point does not count" is label -1.
  if (!pts.length) pts.push({ x: 0, y: 0, label: -1 });

  const coords: number[] = [];
  const labels: bigint[] = [];
  for (const p of pts) {
    coords.push(p.x * kx, p.y * ky);
    labels.push(BigInt(p.label));
  }

  const inputs: Record<string, unknown> = {
    ...embeddings,
    input_points: new lib!.Tensor('float32', coords, [1, 1, pts.length, 2]),
    input_labels: new lib!.Tensor('int64', labels, [1, 1, pts.length]),
  };

  const out = await model!(inputs);
  const masks = await processor!.post_process_masks(
    out.pred_masks,
    processed.original_sizes,
    processed.reshaped_input_sizes,
  );

  const m = masks[0]!;
  const count = m.dims[1]!;
  const h = m.dims[2]!;
  const w = m.dims[3]!;

  // The tensor is `[batch, candidate, height, width]` in row-major order, so
  // each candidate is one contiguous plane and the stride is the plane size.
  // Reading it with the candidate count as the stride instead aliases the mask
  // three pixels at a time, which looks like a selection and is not one: it
  // reproduces the object at a third of its width, three times across.
  const data: ArrayBuffer[] = [];
  const plane = h * w;
  for (let k = 0; k < count; k++) {
    const out = new Uint8Array(plane);
    const base = k * plane;
    for (let i = 0; i < plane; i++) out[i] = m.data[base + i] ? 255 : 0;
    data.push(out.buffer);
  }
  const scores = Array.from(out.iou_scores.data);

  post({ id: msg.id, type: 'masks', width: w, height: h, scores, data }, data);
}

const onMessage = (ev: MessageEvent<WorkerRequest>): void => {
  const msg = ev.data;
  const run = msg.type === 'load' ? load() : msg.type === 'encode' ? encode(msg) : decode(msg);
  void run
    .then(() => {
      if (msg.type === 'load') post({ id: msg.id, type: 'loaded', device, dtype });
      else if (msg.type === 'encode') post({ id: msg.id, type: 'encoded' });
    })
    .catch((e) => fail(msg.id, e));
};

// A module worker's own scope, reached without pulling the webworker lib in
// beside the DOM lib the rest of the app is typed against.
(self as unknown as { addEventListener(t: string, f: (e: MessageEvent<WorkerRequest>) => void): void })
  .addEventListener('message', onMessage);
