import { refine as refineMask, load as loadRefiner } from './cascadePsp';
import { decodeEfficientSam, encodeEfficientSam, loadEfficientSam, type EfficientSamSlot } from './efficientSam';
import { fetchFiles, NativeSession, nativeOn, processorAffine, setNative, type TensorIn, type TensorOut } from './native';
import { DEPTH_MODEL, type DepthRequest, type NativeOp, type SalientRequest, type WorkerRequest, type WorkerResponse } from './types';

declare function postMessage(message: unknown, transfer?: Transferable[]): void;

/**
 * Every 2D canvas in this worker is a CPU one.
 *
 * transformers.js resizes pictures (and the subject model's answer) on an
 * OffscreenCanvas and reads them straight back, and a default canvas lives on
 * the GPU, so each read was a GPU readback: 1.66 s of `getImageData` in the
 * subject worker during one rectangle. Nothing here draws a canvas to the
 * screen, so nothing is lost by keeping them in memory.
 */
{
  const proto = (globalThis as unknown as { OffscreenCanvas?: { prototype: { getContext(type: string, options?: object): unknown } } }).OffscreenCanvas?.prototype;
  if (proto) {
    const getContext = proto.getContext;
    proto.getContext = function (type: string, options?: object) {
      return getContext.call(this, type, type === '2d' ? { willReadFrequently: true, ...options } : options);
    };
  }
}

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

/** The model loaded by the first `load`; the client chooses it (see `SEGMENT_MODELS`). */
let modelId = '';
const CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.2.0';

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
  data: Float32Array | Uint8Array;
}

interface SamOutput {
  /** Low-resolution logits, `[batch, prompt, candidate, 256, 256]`, over the padded input square. */
  pred_masks: MaskTensor;
  iou_scores: { data: Float32Array };
}

interface SamLike {
  get_image_embeddings(inputs: unknown): Promise<Record<string, unknown>>;
  (inputs: Record<string, unknown>): Promise<SamOutput>;
}

interface ProcessorLike {
  (image: unknown): Promise<ProcessorInputs>;
  post_process_masks(
    masks: unknown,
    original: unknown,
    reshaped: unknown,
    options?: { binarize?: boolean },
  ): Promise<MaskTensor[]>;
}

interface TransformersModule {
  SamModel: { from_pretrained(id: string, options: Record<string, unknown>): Promise<SamLike> };
  Sam2Model: { from_pretrained(id: string, options: Record<string, unknown>): Promise<SamLike> };
  AutoProcessor: { from_pretrained(id: string): Promise<ProcessorLike> };
  RawImage: new (data: Uint8ClampedArray, width: number, height: number, channels: number) => unknown;
  Tensor: new (type: string, data: readonly number[] | readonly bigint[], dims: number[]) => unknown;
}

let lib: TransformersModule | null = null;
let model: SamLike | null = null;
let processor: ProcessorLike | null = null;
let device = 'wasm';
let dtype = 'q8';

/**
 * The pictures read so far, by the client's key, most recently used last:
 * what the processor made of each, and its embeddings.
 *
 * Two, because the tool reads two kinds of picture: the whole one, which the
 * object finder's hover asks about, and a close-up round each drawn box. With
 * one slot each evicted the other, so a hover after a drag re-read the whole
 * picture and the next drag waited behind it (0.6-0.8 s of a rectangle).
 */
const slots = new Map<string, { processed: ProcessorInputs; embeddings: Record<string, unknown> }>();
const effSlots = new Map<string, EfficientSamSlot>();
/**
 * Encoded images kept: the picture, and the close-up windows round recent
 * shapes (see objectSelect `window`), so a box drawn again near the last one,
 * or encoded ahead while it was being dragged, answers with the decoder only.
 */
const SLOTS = 8;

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
async function load(wanted?: string): Promise<void> {
  if (wanted === 'efficientsam-vitt' || (!wanted && modelId === 'efficientsam-vitt')) {
    if (modelId === 'efficientsam-vitt') return;
    model = null;
    processor = null;
    slots.clear();
    effSlots.clear();
    await loadEfficientSam(true);
    modelId = 'efficientsam-vitt';
    device = 'webgpu';
    dtype = 'fp32';
    return;
  }
  if (model && processor && lib && (!wanted || wanted === modelId)) return;
  const id = wanted ?? modelId;
  if (!id) throw new Error('no segmentation model has been chosen');
  // A different model means different embeddings: nothing encoded survives it.
  model = null;
  processor = null;
  slots.clear();
  effSlots.clear();
  const mod = (await import(/* @vite-ignore */ CDN)) as unknown as TransformersModule;
  lib = mod;

  if (nativeOn() && id.includes('sam2')) {
    // The desktop app's DirectML runtime; the processor (resize, normalise,
    // mask upsampling) is plain JavaScript and stays the library's.
    model = await nativeSam(id);
    processor = await mod.AutoProcessor.from_pretrained(id);
    modelId = id;
    device = 'DirectML';
    dtype = 'fp16';
    return;
  }

  let last: unknown = null;
  for (const option of await candidates()) {
    try {
      // SAM 2 is a different graph behind the same calls: multi-scale
      // embeddings, and a decoder that takes a box.
      const cls = id.includes('sam2') ? mod.Sam2Model : mod.SamModel;
      model = await cls.from_pretrained(id, {
        device: option.device,
        dtype: option.dtype,
        progress_callback: (p: { status?: string; loaded?: number; total?: number; file?: string }) => {
          if (p.status === 'progress' && typeof p.total === 'number') {
            post({ type: 'progress', loaded: p.loaded ?? 0, total: p.total, file: p.file ?? '' });
          }
        },
      });
      processor = await mod.AutoProcessor.from_pretrained(id);
      modelId = id;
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

/** Where the desktop app keeps a Hugging Face repository's ONNX files. */
const hub = (repo: string, file: string): { name: string; url: string } => ({
  name: file.split('/').pop()!,
  url: `https://huggingface.co/${repo}/resolve/main/${file}`,
});

/** Stash names for SAM's embeddings, one per encode (see `nativeSam`). */
let stashSeq = 0;

/**
 * SAM 2 on the desktop runtime, behind the calls the worker makes of the
 * library's model: the same two ONNX graphs, and the decoder's inputs
 * defaulted as the library's `Sam2Model.forward` defaults them.
 *
 * The embeddings never come back here. `get_image_embeddings` leaves them in
 * the app under a fresh name and answers with that name, which `ask` spreads
 * into the decoder's inputs like the real thing; the decoder takes them from
 * there. Each encode gets its own name, so a warm-up cannot replace the
 * picture a later prompt is about.
 */
async function nativeSam(id: string): Promise<SamLike> {
  const dir = `sam2--${id}`;
  const files = ['vision_encoder_fp16.onnx', 'vision_encoder_fp16.onnx_data', 'prompt_encoder_mask_decoder_fp16.onnx', 'prompt_encoder_mask_decoder_fp16.onnx_data'];
  await fetchFiles(dir, files.map((f) => hub(id, `onnx/${f}`)));
  const encoder = await NativeSession.open(dir, `${dir}/encoder`, 'vision_encoder_fp16.onnx', true);
  const decoder = await NativeSession.open(dir, `${dir}/decoder`, 'prompt_encoder_mask_decoder_fp16.onnx', true);
  const tensor = (t: TensorOut): MaskTensor => new lib!.Tensor('float32', t.data as unknown as number[], t.dims) as MaskTensor;
  const call = async (inputs: Record<string, unknown>): Promise<SamOutput> => {
    const points = inputs.input_points as TensorIn | undefined;
    const feeds: Record<string, TensorIn> = {};
    if (points) {
      feeds.input_points = points;
      feeds.input_labels = (inputs.input_labels as TensorIn | undefined)
        ?? { type: 'int64', data: new BigInt64Array(points.dims[2]!).fill(1n), dims: points.dims.slice(0, -1) };
      feeds.input_boxes = (inputs.input_boxes as TensorIn | undefined) ?? { type: 'float32', data: new Float32Array(0), dims: [points.dims[0]!, 0, 4] };
    } else {
      throw new Error('the native decoder is always asked with points');
    }
    const out = await decoder.run(feeds, { from: [inputs[STASH] as string] });
    return { pred_masks: tensor(out.pred_masks!), iou_scores: tensor(out.iou_scores!) as unknown as { data: Float32Array } };
  };
  return Object.assign(call, {
    get_image_embeddings: async (inputs: unknown): Promise<Record<string, unknown>> => {
      const name = `sam-embeddings-${++stashSeq}`;
      const pixels = (inputs as { pixel_values: TensorIn }).pixel_values;
      await encoder.run({ pixel_values: withAffine(pixels, processor) }, { stash: name });
      return { [STASH]: name };
    },
  }) as unknown as SamLike;
}

/** The key under which native embeddings carry their stash name. */
const STASH = '__nativeStash';

/** `t` marked with the map its processor applied, so it can travel as bytes. */
const withAffine = (t: TensorIn, proc: unknown): TensorIn => ({ type: t.type, data: t.data, dims: t.dims, affine: processorAffine(proc) ?? undefined });

async function encode(msg: Extract<WorkerRequest, { type: 'encode' }>): Promise<void> {
  await load();
  if (modelId === 'efficientsam-vitt') {
    const slot = await encodeEfficientSam(msg.pixels, msg.width, msg.height);
    effSlots.delete(msg.key);
    effSlots.set(msg.key, slot);
    while (effSlots.size > SLOTS) effSlots.delete(effSlots.keys().next().value!);
    return;
  }
  const image = new lib!.RawImage(new Uint8ClampedArray(msg.pixels), msg.width, msg.height, 4);
  const inputs = await processor!(image);
  // This is the one expensive call. Everything after it is a decoder.
  const embeddings = await model!.get_image_embeddings(inputs);
  slots.delete(msg.key);
  slots.set(msg.key, { processed: inputs, embeddings });
  while (slots.size > SLOTS) slots.delete(slots.keys().next().value!);
}

/**
 * A grey picture of the shape a document usually is, for warming models up.
 *
 * Every model here resizes what it is given to its own input size, so the
 * picture's content is irrelevant and only its aspect can matter (Depth
 * Anything keeps it); 4:3 is the common case.
 */
const blank = (w = 1024, h = 768): Uint8ClampedArray => new Uint8ClampedArray(w * h * 4).fill(128);

/**
 * Run the encoder and the decoder once, and keep nothing.
 *
 * The first run of a WebGPU graph compiles its shaders, and on SAM 2.1 that
 * was 0.85 s on the encoder and 0.8 s on the decoder, paid inside the first
 * gesture. Here it is paid while the model loads. The embeddings stay local:
 * the module's own are what `decode` answers from, and a blank must never be
 * what a real prompt is answered with.
 */
async function warmSam(): Promise<void> {
  if (modelId === 'efficientsam-vitt') return;
  const inputs = await processor!(new lib!.RawImage(blank(), 1024, 768, 4));
  const blankEmbeddings = await model!.get_image_embeddings(inputs);
  await model!({
    ...blankEmbeddings,
    input_points: new lib!.Tensor('float32', [512, 384], [1, 1, 1, 2]),
    input_labels: new lib!.Tensor('int64', [1n], [1, 1, 1]),
    // SAM 2's box path is the one a rectangle takes; SAM 1 has none.
    ...(modelId.includes('sam2') ? { input_boxes: new lib!.Tensor('float32', [256, 192, 768, 576], [1, 1, 4]) } : {}),
  });
}

/** Load an auxiliary model, and with `warm`, run it once on a blank (see `warmSam`). */
async function loadAux(name: Extract<WorkerRequest, { type: 'loadAux' }>['model'], warm: boolean): Promise<void> {
  if (name === 'depth') {
    await loadDepth();
    if (warm) await depthTensor(blank(256, 192), 256, 192).catch(() => {});
  } else if (name === 'cascadepsp') {
    await loadRefiner();
    // Its passes are sized by the region, up to 640 on the long side.
    if (warm) await refineMask(blank(640, 480), 640, 480, new Uint8Array(640 * 480).fill(255, 0, 640 * 240)).catch(() => {});
  } else {
    await loadSalient(name === 'subject' ? undefined : name);
    if (warm) await salientMask(blank(256, 192), 256, 192).catch(() => {});
  }
}

async function decode(msg: Extract<WorkerRequest, { type: 'decode' }>): Promise<void> {
  await load();
  if (modelId === 'efficientsam-vitt') {
    const slot = effSlots.get(msg.key);
    if (!slot) throw new Error('the image has not been encoded yet');
    effSlots.delete(msg.key);
    effSlots.set(msg.key, slot);
    const res = await decodeEfficientSam(slot, msg.scale, msg.points, msg.box);
    post({ id: msg.id, type: 'masks', width: res.width, height: res.height, scores: res.scores, data: res.data, best: res.best }, res.data);
    return;
  }
  const slot = slots.get(msg.key);
  if (!slot) throw new Error('the image has not been encoded yet');
  // Used now, so it is the last to go.
  slots.delete(msg.key);
  slots.set(msg.key, slot);
  const { processed, embeddings } = slot;

  const [oh, ow] = [processed.original_sizes[0]![0]!, processed.original_sizes[0]![1]!];
  const [rh, rw] = [processed.reshaped_input_sizes[0]![0]!, processed.reshaped_input_sizes[0]![1]!];
  // Prompts arrive in the pixels we sent, and the processor may have resized
  // those again on the way in, so both factors belong here rather than at the
  // call site: this is the only place that knows what the processor did.
  const kx = (rw / ow) * msg.scale;
  const ky = (rh / oh) * msg.scale;

  const sam2 = modelId.includes('sam2');
  const ask = (pts: Pt[], box: [number, number, number, number] | null = null): Promise<SamOutput> => {
    // A prompt can never actually be empty — every gesture sends points or a
    // box — but the point tensor is still required, and SAM's own convention
    // for "this point does not count" is label -1.
    const list = pts.length ? pts : [{ x: 0, y: 0, label: -1 }];
    const coords: number[] = [];
    const labels: bigint[] = [];
    for (const p of list) {
      coords.push(p.x * kx, p.y * ky);
      labels.push(BigInt(p.label));
    }
    return model!({
      ...embeddings,
      input_points: new lib!.Tensor('float32', coords, [1, 1, list.length, 2]),
      input_labels: new lib!.Tensor('int64', labels, [1, 1, list.length]),
      ...(box ? { input_boxes: new lib!.Tensor('float32', [box[0] * kx, box[1] * ky, box[2] * kx, box[3] * ky], [1, 1, 4]) } : {}),
    });
  };

  const base: Pt[] = msg.points.map((p) => ({ x: p.x, y: p.y, label: p.label }));
  let out: SamOutput;
  let best: number | undefined;
  if (msg.box) {
    // This decoder takes no box (`input_boxes` is dropped with a warning, and
    // corner points labelled 2 and 3 select the whole frame in this export).
    // A single point at the middle of the box was the old stand-in, and it
    // answered about whatever sat at the middle: a face on a photo, never the
    // photo the box was drawn round. So the box is asked several ways, and the
    // answer kept is the one that fills it; see `boxFit`.
    const docW = ow / msg.scale;
    const docH = oh / msg.scale;
    let top: { out: SamOutput; index: number; fit: number } | null = null;
    if (sam2) {
      // SAM 2 takes the box itself, which is the question as it was asked, and
      // its own quality estimate picks among its answers. The point prompts
      // below are SAM 1's stand-in for a box; letting them compete here, on
      // how well an answer's bounds fill the box, picked "ribbon and the hair
      // it is tied round" over the ribbon, since together they fill it better.
      const o = await ask(base, msg.box);
      const s = o.iou_scores.data;
      let k = 0;
      for (let i = 1; i < s.length; i++) if (s[i]! > s[k]!) k = i;
      // A tie in SAM's own estimate is no decision: a box round a stone on a
      // shelf scored the stone and the stone with the shelf behind it 0.848
      // each, and Photoshop answered with the stone. The tie goes to the
      // smaller answer: what the larger adds is what SAM was unsure of.
      // Filling the box was tried as the tie-break and took the shelf, since
      // a box is drawn loose and the shelf is what fills the slack.
      const top1 = Number(s[k]);
      let area = Infinity;
      for (let i = 0; i < s.length; i++) {
        if (Number(s[i]) < top1 - SCORE_TIE) continue;
        const a = logitArea(o, i);
        if (a > 0 && a < area) { area = a; k = i; }
      }
      top = { out: o, index: k, fit: Infinity };
    }
    if (!sam2) for (const pts of boxPrompts(msg.box, base, docW, docH)) {
      const o = await ask(pts);
      const r = boxFit(o, msg.box, kx, ky, rw, rh);
      if (!top || r.fit > top.fit) top = { out: o, index: r.index, fit: r.fit };
    }
    out = top!.out;
    best = top!.index;
  } else {
    out = await ask(base);
    best = wholeObject(out, base, kx, ky, rw, rh);
  }

  // Not binarised: the upsampled logits become a soft edge below, where a
  // thresholded mask is a staircase at the model's 256-pixel resolution.
  const masks = await processor!.post_process_masks(
    out.pred_masks,
    processed.original_sizes,
    processed.reshaped_input_sizes,
    { binarize: false },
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
    for (let i = 0; i < plane; i++) {
      // Logit to coverage, steep enough to stay crisp: about two pixels of edge.
      const v = 0.5 + Number(m.data[base + i]) * 0.5;
      out[i] = v <= 0 ? 0 : v >= 1 ? 255 : v * 255;
    }
    data.push(out.buffer);
  }
  const scores = Array.from(out.iou_scores.data);

  post({ id: msg.id, type: 'masks', width: w, height: h, scores, data, best }, data);
}

interface Pt {
  x: number;
  y: number;
  label: number;
}

/**
 * The ways a box is asked about, in document pixels.
 *
 * The middle alone; the middle with negatives just outside each side, which
 * tells the model where the object stops; and a spread of positives inside
 * with those negatives, which pulls the answer out to the whole of what the
 * box holds rather than the part under its centre. Points placed by hand ride
 * along with every one.
 */
function boxPrompts(box: [number, number, number, number], base: Pt[], docW: number, docH: number): Pt[][] {
  const [x1, y1, x2, y2] = box;
  const w = x2 - x1;
  const h = y2 - y1;
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  const m = Math.max(4, 0.05 * Math.max(w, h));
  const inside = (x: number, y: number): boolean => x >= x1 && x <= x2 && y >= y1 && y <= y2;
  // Outside the box but inside the picture. A box against the edge has no
  // outside on that side, and a negative clamped back into it would contradict it.
  const neg = (x: number, y: number): Pt[] => {
    const px = Math.min(docW - 1, Math.max(0, x));
    const py = Math.min(docH - 1, Math.max(0, y));
    return inside(px, py) ? [] : [{ x: px, y: py, label: 0 }];
  };
  const sides = [
    ...neg(x1 - m, cy), ...neg(x2 + m, cy), ...neg(cx, y1 - m), ...neg(cx, y2 + m),
  ];
  const corners = [
    ...neg(x1 - m, y1 - m), ...neg(x2 + m, y1 - m), ...neg(x1 - m, y2 + m), ...neg(x2 + m, y2 + m),
  ];
  const centre: Pt = { x: cx, y: cy, label: 1 };
  const spread: Pt[] = [
    centre,
    { x: x1 + w * 0.25, y: cy, label: 1 }, { x: x1 + w * 0.75, y: cy, label: 1 },
    { x: cx, y: y1 + h * 0.25, label: 1 }, { x: cx, y: y1 + h * 0.75, label: 1 },
  ];
  // Just inside the corners: on a framed thing (a photo, a card, a sign) that
  // is the frame, which is what tells the model the object is the whole of it.
  const inset = [
    { x: x1 + w * 0.12, y: y1 + h * 0.12, label: 1 }, { x: x2 - w * 0.12, y: y1 + h * 0.12, label: 1 },
    { x: x1 + w * 0.12, y: y2 - h * 0.12, label: 1 }, { x: x2 - w * 0.12, y: y2 - h * 0.12, label: 1 },
  ];
  const grid: Pt[] = [];
  for (const fy of [0.2, 0.5, 0.8]) {
    for (const fx of [0.2, 0.5, 0.8]) grid.push({ x: x1 + w * fx, y: y1 + h * fy, label: 1 });
  }
  return [
    [...base, centre],
    [...base, centre, ...sides],
    [...base, ...spread, ...sides],
    [...base, ...spread, ...sides, ...corners],
    [...base, centre, ...inset, ...sides, ...corners],
    [...base, ...grid, ...sides, ...corners],
  ];
}

/**
 * Which of a point answer's candidates is *the object* that was clicked.
 *
 * SAM answers a point with three guesses about the object under it, and the
 * three are nested: a muzzle inside a face inside the whole subject. The score
 * attached to each is the model's confidence in that *shape*, not in its being
 * the thing somebody meant, and it is at its highest for the innermost guess —
 * measured on a photograph, clicking a wrapped-up dog scores 0.885 for the
 * whole animal, 0.932 for its face and 0.879 for its muzzle, the two small
 * guesses lying wholly inside the large one. Taking the top score therefore
 * answers a click on a dog with its muzzle, which is not what the tool is for.
 *
 * The tool's promise is the object, so a guess that lies inside another guess
 * is that other guess's part and is dropped; of the outermost guesses left, the
 * largest is taken. The same reading fixes a case with no large guess at all:
 * on a leaf, the three guesses were a 27-pixel speck and the plant it sits in,
 * and the speck scored highest.
 *
 * One guess has to be thrown out before any of that, because it inverts the
 * rule: the analysis of a plain area answers with the scene itself, a mask
 * whose bounds are the picture's, and that mask contains every real object.
 * Read as an object it would make every click come back as the whole picture —
 * on a flat ground with a square and a circle on it, a click on the square
 * answered with an 82 % mask spanning the frame. See `SCENE_SPAN`.
 *
 * Reading it off the low-resolution logits costs no upsampling, so the choice
 * is free next to the decode that produced the candidates.
 */
function wholeObject(
  out: SamOutput,
  pts: Pt[],
  kx: number,
  ky: number,
  rw: number,
  rh: number,
): number {
  const t = out.pred_masks;
  const dims = t.dims;
  const L = dims[dims.length - 1]!;
  const count = dims[dims.length - 3]!;
  if (count < 2) return 0;

  const plane = L * L;
  const s = L / Math.max(rw, rh);
  const W = Math.min(L, Math.ceil(rw * s));
  const H = Math.min(L, Math.ceil(rh * s));

  const bits: Uint8Array[] = [];
  const areas = new Int32Array(count);
  /** `x1, y1, x2, y2` per guess: how far each one reaches. */
  const spans = new Int32Array(count * 4);
  for (let k = 0; k < count; k++) {
    const base = k * plane;
    const bit = new Uint8Array(plane);
    let n = 0;
    let x1 = W;
    let y1 = H;
    let x2 = -1;
    let y2 = -1;
    for (let y = 0; y < H; y++) {
      const row = base + y * L;
      for (let x = 0; x < W; x++) {
        if (Number(t.data[row + x]) <= 0) continue;
        bit[y * L + x] = 1;
        n++;
        if (x < x1) x1 = x;
        if (x > x2) x2 = x;
        if (y < y1) y1 = y;
        if (y > y2) y2 = y;
      }
    }
    bits.push(bit);
    areas[k] = n;
    spans[k * 4] = x1;
    spans[k * 4 + 1] = y1;
    spans[k * 4 + 2] = x2;
    spans[k * 4 + 3] = y2;
  }

  const score = (k: number): number => out.iou_scores.data[k] ?? 0;
  const candidates = Array.from({ length: count }, (_, k) => k).filter((k) => areas[k]! > 0);
  if (!candidates.length) return 0;

  // The scene is not an object under the prompt, so it cannot be the answer
  // when something else can be — see `SCENE_SPAN` for the measurement.
  const objects = candidates.filter(
    (k) =>
      spans[k * 4 + 2]! - spans[k * 4]! + 1 < W * SCENE_SPAN ||
      spans[k * 4 + 3]! - spans[k * 4 + 1]! + 1 < H * SCENE_SPAN,
  );
  const askable = objects.length ? objects : candidates;

  // A guess has to have the prompt under it to be an answer to the prompt. A
  // rejected point is meant to be outside, so only the kept points are asked.
  const kept = pts.filter((p) => p.label !== 0);
  const asked = kept.length ? kept : pts;
  const holds = (k: number): boolean =>
    asked.every((p) => {
      const x = Math.min(L - 1, Math.max(0, Math.round(p.x * kx * s)));
      const y = Math.min(L - 1, Math.max(0, Math.round(p.y * ky * s)));
      const bit = bits[k]!;
      // A point on the boundary rounds to a pixel either side of it.
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = Math.min(L - 1, Math.max(0, x + dx));
          const yy = Math.min(L - 1, Math.max(0, y + dy));
          if (bit[yy * L + xx]) return true;
        }
      }
      return false;
    });

  const fitting = askable.filter(holds);
  const pool = fitting.length ? fitting : askable;

  const isPartOf = (i: number, j: number): boolean => {
    if (i === j || areas[i]! >= areas[j]!) return false;
    const bi = bits[i]!;
    const bj = bits[j]!;
    let shared = 0;
    for (let p = 0; p < plane; p++) if (bi[p] && bj[p]) shared++;
    return shared >= areas[i]! * PART_INSIDE;
  };

  const outer = pool.filter((i) => !pool.some((j) => isPartOf(i, j)));
  const rest = outer.length ? outer : pool;
  let best = rest[0]!;
  for (const k of rest) {
    if (areas[k]! > areas[best]! || (areas[k] === areas[best] && score(k) > score(best))) best = k;
  }
  return best;
}

/**
 * How much of a guess has to lie inside another before it is that one's part.
 *
 * Not all of it, because the boundary of the same object comes back a pixel
 * different from a differently-sized guess, and the two nest only to within
 * that pixel.
 */
const PART_INSIDE = 0.97;

/** SAM 2 scores closer than this are a tie, settled in favour of the smaller answer. */
const SCORE_TIE = 0.02;

/** How many of candidate `k`'s low-resolution logits say "inside". */
function logitArea(out: SamOutput, k: number): number {
  const t = out.pred_masks;
  const L = t.dims[t.dims.length - 1]!;
  const o = k * L * L;
  let n = 0;
  for (let p = 0; p < L * L; p++) if (Number(t.data[o + p]) > 0) n++;
  return n;
}

/**
 * How far a guess has to reach in *both* directions to be read as the scene.
 *
 * A mask that runs from the first row and column of the picture to the last is
 * the analysis saying "this is all of it", and it is offered for prompts that
 * land on a plain area — flat ground, a wall, a sky. It contains every object
 * in the picture, so a rule that prefers the outermost guess would return the
 * whole scene for a click on any of them.
 *
 * Nearly the whole way, not the whole way: a guess's edge comes back a pixel
 * inside the picture's. And both directions, not one: the ground of a
 * photograph runs edge to edge across it while stopping well short of the sky,
 * and that is a thing somebody can point at, which the scene is not.
 */
const SCENE_SPAN = 0.98;

/**
 * Which candidate of an answer best fills the box, and how well.
 *
 * Read off the low-resolution logits, so judging four prompts costs no
 * upsampling. A good answer to a box is an object whose own bounds are the
 * box and which barely leaves it: the overlap of the two bounding boxes, times
 * the share of the mask inside the box, nudged by the model's own confidence
 * so a tie goes to the mask it believes in.
 */
function boxFit(
  out: SamOutput,
  box: [number, number, number, number],
  kx: number,
  ky: number,
  rw: number,
  rh: number,
): { index: number; fit: number } {
  const t = out.pred_masks;
  const dims = t.dims;
  const L = dims[dims.length - 1]!;
  const count = dims[dims.length - 3]!;
  // The logits cover the padded square the longest side was resized to.
  const s = L / Math.max(rw, rh);
  const bx1 = box[0] * kx * s;
  const by1 = box[1] * ky * s;
  const bx2 = box[2] * kx * s;
  const by2 = box[3] * ky * s;
  const W = Math.min(L, Math.ceil(rw * s));
  const H = Math.min(L, Math.ceil(rh * s));
  const plane = L * L;
  let bestI = 0;
  let bestFit = -1;
  for (let k = 0; k < count; k++) {
    const o = k * plane;
    let total = 0;
    let inBox = 0;
    let mx1 = Infinity;
    let my1 = Infinity;
    let mx2 = -Infinity;
    let my2 = -Infinity;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (Number(t.data[o + y * L + x]) <= 0) continue;
        total++;
        if (x + 0.5 >= bx1 && x + 0.5 <= bx2 && y + 0.5 >= by1 && y + 0.5 <= by2) inBox++;
        if (x < mx1) mx1 = x;
        if (y < my1) my1 = y;
        if (x + 1 > mx2) mx2 = x + 1;
        if (y + 1 > my2) my2 = y + 1;
      }
    }
    if (!total) continue;
    const ix = Math.max(0, Math.min(mx2, bx2) - Math.max(mx1, bx1));
    const iy = Math.max(0, Math.min(my2, by2) - Math.max(my1, by1));
    const inter = ix * iy;
    const union = (mx2 - mx1) * (my2 - my1) + (bx2 - bx1) * (by2 - by1) - inter;
    const boundsIoU = union > 0 ? inter / union : 0;
    const score = out.iou_scores.data[k] ?? 0;
    const fit = boundsIoU * (inBox / total) * (0.7 + 0.3 * score);
    if (fit > bestFit) {
      bestFit = fit;
      bestI = k;
    }
  }
  return { index: bestI, fit: bestFit };
}

// ------------------------------------------------------------------ saliency

/**
 * BiRefNet-lite at 1024, with its graph rewritten to run on WebGPU.
 *
 * The onnx-community export of the same weights cannot run in a browser: 59
 * Split nodes with 32 outputs each need more storage buffers per shader than
 * any adapter allows, and its 80 GatherND nodes (deformable convolution) have
 * no WebGPU kernel, so they fall back to the CPU and run the 32-bit wasm heap
 * out of memory. This repository rewrites both and keeps the weights. The file
 * is already fp16; dtype 'fp32' only stops the library appending a suffix.
 *
 * It answers "what is in front", and answers it far better than RMBG-1.4 did:
 * on an illustration of a girl lying on a quilted mattress RMBG kept patches
 * of mattress and lost the ponytail; BiRefNet keeps the girl, strands and all.
 * It is no good at parts of things — asked about a crop round a ribbon it
 * answers with the hair, ribbon and skirt in front of the mattress — which is
 * SAM's job, and why small shapes fall through to SAM (see objectSelect).
 */
const BIREFNET_ID = 'imquentinn/birefnet-lite-1024-webgpu';
/** The fallback where WebGPU cannot run fp16: smaller, plainer, worse. */
const RMBG_ID = 'briaai/RMBG-1.4';

type SalientTensor = { sigmoid(): SalientTensor; mul(n: number): { to(t: string): unknown } };

interface SalientModel {
  (inputs: Record<string, unknown>): Promise<Record<string, SalientTensor[]>>;
}

/** Which model `salientModel` is, since they take and give differently named tensors. */
let salientKind: 'birefnet' | 'rmbg' = 'birefnet';

interface SalientProcessor {
  (image: unknown): Promise<{ pixel_values: unknown }>;
}

interface RawImageLike {
  rgb(): unknown;
  resize(w: number, h: number): Promise<{ data: Uint8Array | Uint8ClampedArray }>;
}

interface RawImageStatic {
  new (data: Uint8ClampedArray, width: number, height: number, channels: number): RawImageLike;
  fromTensor(t: unknown): RawImageLike;
}

let salientModel: SalientModel | null = null;
let salientProcessor: SalientProcessor | null = null;

/**
 * The subject model loads on first use, separately from SAM: Select Subject
 * and box prompts need it, a click on its own does not. BiRefNet where WebGPU
 * runs fp16; otherwise RMBG-1.4 on the same backend ladder as SAM.
 */
async function loadSalient(wanted?: 'birefnet'|'rmbg'): Promise<void> {
  if (salientModel && salientProcessor && (!wanted || wanted === salientKind)) return;
  salientModel = null; salientProcessor = null;
  const mod = (await import(/* @vite-ignore */ CDN)) as unknown as TransformersModule & {
    AutoModel: { from_pretrained(id: string, o: Record<string, unknown>): Promise<SalientModel> };
    AutoProcessor: { from_pretrained(id: string, o?: Record<string, unknown>): Promise<SalientProcessor> };
  };
  lib = mod;
  const progress_callback = (p: { status?: string; loaded?: number; total?: number; file?: string }): void => {
    if (p.status === 'progress' && typeof p.total === 'number') {
      post({ type: 'progress', loaded: p.loaded ?? 0, total: p.total, file: p.file ?? '' });
    }
  };
  if (nativeOn() && wanted !== 'rmbg') {
    const dir = `birefnet--${BIREFNET_ID}`;
    await fetchFiles(dir, [hub(BIREFNET_ID, 'onnx/model_fp16.onnx')]);
    const session = await NativeSession.open(dir, dir, 'model_fp16.onnx');
    salientModel = async (inputs) => {
      const out = await session.run({ input_image: withAffine(inputs.input_image as TensorIn, salientProcessor) });
      const t = out.output_image!;
      // A tensor, not a list of one: `salientMask` takes `[0]` of the batch,
      // which a library tensor answers with its first item.
      return { output_image: new mod.Tensor('float32', t.data as unknown as number[], t.dims) as unknown as SalientTensor[] };
    };
    salientProcessor = await mod.AutoProcessor.from_pretrained(BIREFNET_ID, {});
    salientKind = 'birefnet';
    return;
  }
  const options = await candidates();
  let last: unknown = null;
  if (wanted !== 'rmbg' && (wanted === 'birefnet' || options.some((o) => o.device === 'webgpu' && o.dtype === 'fp16'))) {
    try {
      salientModel = await mod.AutoModel.from_pretrained(BIREFNET_ID, {
        device: 'webgpu', dtype: 'fp32', model_file_name: 'model_fp16', progress_callback,
      });
      // The repository's own preprocessing: 1024 square, ImageNet mean and std.
      salientProcessor = await mod.AutoProcessor.from_pretrained(BIREFNET_ID, {});
      salientKind = 'birefnet';
      return;
    } catch (e) {
      last = e;
      salientModel = null;
      salientProcessor = null;
      if (wanted === 'birefnet') throw e;
    }
  }
  for (const option of options) {
    try {
      salientModel = await mod.AutoModel.from_pretrained(RMBG_ID, {
        config: { model_type: 'custom' },
        device: option.device,
        dtype: option.dtype,
        progress_callback,
      });
      salientKind = 'rmbg';
      // The repository's own preprocessing: 1024 square, mean 0.5, std 1.
      salientProcessor = await mod.AutoProcessor.from_pretrained(RMBG_ID, {
        config: {
          do_normalize: true,
          do_pad: false,
          do_rescale: true,
          do_resize: true,
          image_mean: [0.5, 0.5, 0.5],
          feature_extractor_type: 'ImageFeatureExtractor',
          image_std: [1, 1, 1],
          resample: 2,
          rescale_factor: 1 / 255,
          size: { width: 1024, height: 1024 },
        },
      });
      return;
    } catch (e) {
      last = e;
      salientModel = null;
      salientProcessor = null;
    }
  }
  throw last ?? new Error('the subject model could not be loaded');
}

async function salient(msg: SalientRequest): Promise<void> {
  await loadSalient(msg.model);
  const data = (await salientMask(new Uint8ClampedArray(msg.pixels), msg.width, msg.height)).buffer as ArrayBuffer;
  post({ id: msg.id, type: 'salient', width: msg.width, height: msg.height, data }, [data]);
}

/** Coverage of what stands out, one byte per pixel, from the loaded subject model. */
async function salientMask(pixels: Uint8ClampedArray, width: number, height: number): Promise<Uint8Array> {
  const Raw = lib!.RawImage as unknown as RawImageStatic;
  const image = new Raw(pixels, width, height, 4);
  const { pixel_values } = await salientProcessor!(image.rgb());
  // BiRefNet answers in logits, RMBG in coverage already.
  const alpha = salientKind === 'birefnet'
    ? (await salientModel!({ input_image: pixel_values })).output_image![0]!.sigmoid()
    : (await salientModel!({ input: pixel_values })).output![0]!;
  const mask = await Raw.fromTensor(alpha.mul(255).to('uint8')).resize(width, height);
  return new Uint8Array(mask.data);
}

/**
 * Relative depth, at the size asked for: 255 is nearest.
 *
 * Depth Anything V2 small, which the library runs as it ships — unlike the
 * saliency model above, its graph needs no rewriting. It answers "how near",
 * which nothing else here does: the number compares with other numbers from
 * the same picture, never with a distance.
 */
interface DepthOutput { predicted_depth: { dims: number[]; data: Float32Array } }
interface DepthLike { (inputs: Record<string, unknown>): Promise<DepthOutput> }
interface DepthProcessorLike { (image: unknown): Promise<{ pixel_values: unknown }> }

/**
 * Just enough of the library for the depth model, declared apart from
 * `TransformersModule` because `AutoProcessor` returns a different shape here
 * — a depth processor gives `pixel_values`, SAM's gives embeddings' inputs.
 */
interface DepthModule {
  AutoModelForDepthEstimation: { from_pretrained(id: string, o?: Record<string, unknown>): Promise<DepthLike> };
  AutoProcessor: { from_pretrained(id: string, o?: Record<string, unknown>): Promise<DepthProcessorLike> };
  RawImage: unknown;
}

let depthModel: DepthLike | null = null;
let depthProcessor: DepthProcessorLike | null = null;

async function loadDepth(): Promise<void> {
  if (depthModel && depthProcessor) return;
  const mod = (await import(/* @vite-ignore */ CDN)) as unknown as DepthModule;
  lib = mod as unknown as TransformersModule;
  if (nativeOn()) {
    const dir = `depth--${DEPTH_MODEL.id}`;
    await fetchFiles(dir, [hub(DEPTH_MODEL.id, 'onnx/model_fp16.onnx')]);
    const session = await NativeSession.open(dir, dir, 'model_fp16.onnx', true);
    depthModel = async (inputs) => ({ predicted_depth: (await session.run({ pixel_values: withAffine(inputs.pixel_values as TensorIn, depthProcessor) })).predicted_depth! });
    depthProcessor = await mod.AutoProcessor.from_pretrained(DEPTH_MODEL.id);
    return;
  }
  const progress_callback = (p: { status?: string; loaded?: number; total?: number; file?: string }): void => {
    if (p.status === 'progress' && typeof p.total === 'number') {
      post({ type: 'progress', loaded: p.loaded ?? 0, total: p.total, file: p.file ?? '' });
    }
  };
  let last: unknown = null;
  for (const option of await candidates()) {
    try {
      depthModel = await mod.AutoModelForDepthEstimation.from_pretrained(DEPTH_MODEL.id, {
        device: option.device,
        dtype: option.dtype,
        progress_callback,
      });
      depthProcessor = await mod.AutoProcessor.from_pretrained(DEPTH_MODEL.id);
      return;
    } catch (e) {
      // Same rule as the other models: half a load is worse than none.
      last = e;
      depthModel = null;
      depthProcessor = null;
    }
  }
  throw last ?? new Error('the depth model could not be loaded');
}

/** The raw depth tensor for `pixels`, from the loaded depth model. */
async function depthTensor(pixels: Uint8ClampedArray, width: number, height: number): Promise<DepthOutput['predicted_depth']> {
  const Raw = lib!.RawImage as unknown as RawImageStatic;
  const image = new Raw(pixels, width, height, 4);
  const { pixel_values } = await depthProcessor!(image.rgb());
  return (await depthModel!({ pixel_values })).predicted_depth;
}

async function depth(msg: DepthRequest): Promise<void> {
  await loadDepth();
  const t = await depthTensor(new Uint8ClampedArray(msg.pixels), msg.width, msg.height);
  const h = t.dims[t.dims.length - 2]!;
  const w = t.dims[t.dims.length - 1]!;
  // The crop's own range, spread over 0..255.
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < w * h; i++) {
    const v = t.data[i]!;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const span = hi - lo || 1;
  // Nearest-neighbour to the size asked for: depth is smooth, and the caller
  // only asks which side of a split a mask's pixels fall on.
  const out = new Uint8Array(msg.width * msg.height);
  for (let y = 0; y < msg.height; y++) {
    const sy = Math.min(h - 1, Math.floor(((y + 0.5) / msg.height) * h));
    for (let x = 0; x < msg.width; x++) {
      const sx = Math.min(w - 1, Math.floor(((x + 0.5) / msg.width) * w));
      out[y * msg.width + x] = Math.round(((t.data[sy * w + sx]! - lo) / span) * 255);
    }
  }
  post({ id: msg.id, type: 'depth', width: msg.width, height: msg.height, data: out.buffer }, [out.buffer]);
}

/**
 * One request at a time, in the order they arrived.
 *
 * A worker is a thread of its own, so it looks like somewhere to be parallel,
 * but the models are the part that is not re-entrant: every handler below
 * awaits an inference, and a second request starting while the first is waiting
 * puts two runs on one set of onnxruntime sessions. The WebGPU backend refuses
 * that outright — hovering an object and then immediately asking for Select
 * Subject answers "Session mismatch", and a third request answers "Session
 * already started" — and the operation that was refused leaves nothing behind,
 * so the finder goes quiet until the page is reloaded.
 *
 * Nothing is lost by queueing: the client already sends encode before decode
 * and awaits each, hover decodes are dropped rather than piled up while one is
 * in flight, and a salient run is one download-less forward pass.
 */
let queue: Promise<void> = Promise.resolve();

async function handle(msg: WorkerRequest): Promise<void> {
  try {
    if (msg.type === 'load') {
      const fresh = !model || msg.model !== modelId;
      await load(msg.model);
      // Warming is a head start, never a reason for the load to fail.
      if (msg.warm && fresh) await warmSam().catch(() => {});
      post({ id: msg.id, type: 'loaded', device, dtype });
    } else if (msg.type === 'loadAux') {
      await loadAux(msg.model, msg.warm === true);
      post({ id: msg.id, type: 'loaded', device: msg.model, dtype: 'model-defined' });
    } else if (msg.type === 'encode') {
      await encode(msg);
      post({ id: msg.id, type: 'encoded' });
    } else if (msg.type === 'salient') {
      await salient(msg);
    } else if (msg.type === 'depth') {
      await depth(msg);
    } else if (msg.type === 'refine') {
      const out = await refineMask(new Uint8ClampedArray(msg.pixels), msg.width, msg.height, new Uint8Array(msg.mask), msg.fast);
      post({ id: msg.id, type: 'refined', width: msg.width, height: msg.height, data: out.buffer as ArrayBuffer }, [out.buffer as ArrayBuffer]);
    } else if (msg.type === 'decode') {
      await decode(msg);
    }
  } catch (e) {
    fail(msg.id, e);
  }
}

/** Native requests waiting on the main thread, by `nid`. */
const nativeWaiting = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
let nativeSeq = 0;

const nativeCall = (op: NativeOp): Promise<unknown> =>
  new Promise((ok, fail) => {
    const nid = ++nativeSeq;
    nativeWaiting.set(nid, { ok, fail });
    post({ type: 'native', nid, op });
  });

const onMessage = (ev: MessageEvent<WorkerRequest>): void => {
  const msg = ev.data;
  // Neither goes through the queue: the request at its head is the one
  // waiting for a native answer, and queueing that answer behind it would
  // wait forever.
  if (msg.type === 'config') {
    setNative(nativeCall, msg.native);
    return;
  }
  if (msg.type === 'nativeResult') {
    const slot = nativeWaiting.get(msg.nid);
    nativeWaiting.delete(msg.nid);
    if (msg.ok) slot?.ok(msg.value);
    else slot?.fail(new Error(msg.error ?? 'the native runtime failed'));
    return;
  }
  queue = queue.then(() => handle(msg));
};

// A module worker's own scope, reached without pulling the webworker lib in
// beside the DOM lib the rest of the app is typed against.
(self as unknown as { addEventListener(t: string, f: (e: MessageEvent<WorkerRequest>) => void): void })
  .addEventListener('message', onMessage);
