import { ctx2d, newReadableCanvas } from '../core/canvas';
import { nativeEndpoint, nativeOp, onNativeProgress } from './tauri';
import {
  SEGMENT_MODELS,
  type NativeEndpoint,
  type NativeOp,
  type SegmentMask,
  type SegmentModel,
  type SegmentPrompt,
  type SegmentResult,
  type SegmentStatus,
  type WorkerRequest,
  type WorkerResponse,
} from './types';

const MODEL_KEY = 'lossy-layers.segment-model';

/** The model last chosen on this browser; cphoto (EfficientSAM) unless another was picked. */
function storedModel(): SegmentModel {
  try {
    const m = localStorage.getItem(MODEL_KEY);
    return m === 'fast' || m === 'accurate' || m === 'precise' ? m : 'cphoto';
  } catch {
    return 'cphoto';
  }
}
import SamWorker from './worker?worker&inline';

/**
 * SAM's input size. The processor resizes the longest side to this itself, so
 * the only thing this number decides here is how many pixels we upload.
 */
const LONG_SIDE = 1024;
/** The longest side CascadePSP is given (see `refine`). */
const REFINE_SIDE = 640;
/** How many pictures' embeddings the worker keeps (`slots` there). */
/** As many as the worker keeps (its SLOTS). */
const ENCODED_SLOTS = 8;

/**
 * Which worker a request runs on: one per model.
 *
 * A gesture uses four models, and in one worker they loaded one after another,
 * since the worker's queue is what keeps two runs off one onnxruntime session.
 * Loading is mostly session setup on the worker's own thread, so four workers
 * set four sessions up side by side: everything ready in 12.5 s instead of
 * 21 s on an RTX 3060, cache warm. Each model still lives in exactly one worker,
 * so each queue still guards its sessions.
 */
type Lane = 'sam' | 'subject' | 'depth' | 'refine';

function laneOf(req: WorkerRequest): Lane {
  switch (req.type) {
    case 'salient': return 'subject';
    case 'depth': return 'depth';
    case 'refine': return 'refine';
    case 'loadAux': return req.model === 'depth' ? 'depth' : req.model === 'cascadepsp' ? 'refine' : 'subject';
    default: return 'sam';
  }
}

/**
 * The segmenter, as the tool sees it: ask for a mask, get one.
 *
 * Two things about it are deliberate. It loads lazily and only once — picking
 * the tool pays for the models, and nothing else in the app ever does. And it
 * keeps the encoded image, so the expensive encoder runs when the *picture*
 * changes rather than every time someone asks for a mask.
 *
 * That second point is why the picture is identified by `Store.revision()`
 * rather than re-encoded on every request. The revision is built from the
 * identity of each layer's canvas, and copy-on-write gives every write to
 * pixels a canvas of its own, so the revision costs a string to compute and
 * cannot miss an edit. It is a strictly better answer than the thumbnail hash
 * it replaced, which was blind by construction to anything smaller than the
 * thumbnail: one brush stroke moved no average, so the worker went on holding
 * embeddings of the picture before it.
 */
export class SegmenterClient {
  status: SegmentStatus = 'idle';
  progress: { loaded: number; total: number; file: string } | null = null;
  error: string | null = null;
  /** Which backend the worker settled on, for the panel to show. */
  device = '';
  /** Which model is (or will be) loaded. */
  model: SegmentModel = storedModel();
  /** The longest side CascadePSP reads; a field so the selection bench can vary it. */
  refineSide = REFINE_SIDE;
  /** CascadePSP's `fast` mode (see `RefineRequest.fast`). */
  // On by default: the same masks against Photoshop's (IoU 0.814 for 0.815,
  // boundary F 0.481 for 0.505) in 1.5 s instead of 2.1, and the GPU, which the
  // page shares, is held that much less after each answer.
  refineFast = true;
  /**
   * Whether the models run on the desktop app's ONNX Runtime (DirectML)
   * rather than WebGPU in the page. Settled once; false in a browser.
   */
  private native: Promise<NativeEndpoint | null> = nativeEndpoint();
  /**
   * Whether the models take turns on the GPU whoever asks, so asking two at
   * once costs nothing: true on the desktop app's runtime, which runs one at
   * a time. Known once the runtime has answered; false until then.
   */
  takesTurns = false;

  constructor() {
    void this.native.then((e) => { this.takesTurns = e !== null; });
    onNativeProgress((p) => {
      // SAM's files only, as with the browser's downloads (see `onMessage`).
      if (!p.dir.startsWith('sam2--') || this.status !== 'loading') return;
      this.progress = { loaded: p.loaded, total: p.total, file: p.name };
      this.notify();
    });
  }

  private listeners = new Set<() => void>();
  private workers = new Map<Lane, Worker>();
  private seq = 0;
  private waiting = new Map<number, { lane: Lane; ok: (m: WorkerResponse) => void; fail: (e: Error) => void }>();
  private loading: Promise<void> | null = null;
  /** The other models' loads, started once by `warm`. */
  private preloading: Promise<unknown> | null = null;
  /**
   * Keys of the pictures the worker holds embeddings for, most recently used
   * last; it keeps the same two (see `slots` in the worker).
   */
  private encoded: string[] = [];
  /** Encodes on their way, by key: a prefetch and the gesture that needs it share one. */
  private encoding = new Map<string, Promise<void>>();
  /**
   * Model-resolution canvases, reused across decodes.
   *
   * Hover decodes land a handful of times a second and each one would otherwise
   * allocate three megapixel canvases. A result is only valid until the next
   * decode, which is the contract this pool trades on: nothing keeps a mask
   * across a newer request.
   */
  private masks: HTMLCanvasElement[] = [];
  private maskSize = { w: 0, h: 0 };
  private draft = newReadableCanvas(1, 1);
  private revisions = 0;

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  get ready(): boolean {
    return this.status === 'ready';
  }

  private notify(): void {
    for (const fn of this.listeners) fn();
  }

  private setStatus(s: SegmentStatus): void {
    this.status = s;
    this.notify();
  }

  /** Load the model. Idempotent, and safe to call from every gesture. */
  async load(): Promise<void> {
    if (this.status === 'ready') return;
    if (this.loading) return this.loading;
    this.error = null;
    this.progress = null;
    this.setStatus('loading');

    this.loading = this.send({ id: ++this.seq, type: 'load', model: SEGMENT_MODELS[this.model].id, warm: true })
      .then((m) => {
        if (m.type === 'loaded') this.device = m.device;
        this.progress = null;
        this.setStatus('ready');
      })
      .catch((e: unknown) => {
        this.error = e instanceof Error ? e.message : String(e);
        // A worker that could not load a model is not worth keeping: half its
        // state is set and retrying into it would reuse the wreckage.
        this.disposeSam();
        this.setStatus('error');
        throw e;
      })
      .finally(() => {
        this.loading = null;
      });

    return this.loading;
  }

  /**
   * Switch model. SAM's worker is restarted, so the next request downloads (or
   * takes from cache) the new one and re-reads the image with it; the other
   * models are not SAM and stay loaded.
   */
  setModel(m: SegmentModel): void {
    if (m === this.model) return;
    this.model = m;
    try {
      localStorage.setItem(MODEL_KEY, m);
    } catch {
      /* remembered for this session only */
    }
    this.disposeSam();
    this.loading = null;
    this.error = null;
    this.progress = null;
    this.setStatus('idle');
  }

  /** Free every worker and everything they held. The next request loads again. */
  dispose(): void {
    for (const lane of [...this.workers.keys()]) this.stop(lane);
    this.preloading = null;
    this.disposeSam();
  }

  /** Free SAM's worker alone. */
  private disposeSam(): void {
    this.stop('sam');
    this.encoded = [];
    this.masks = [];
    this.maskSize = { w: 0, h: 0 };
  }

  private stop(lane: Lane): void {
    this.workers.get(lane)?.terminate();
    this.workers.delete(lane);
    this.failLane(lane, new Error('the segmenter was restarted'));
  }

  private failLane(lane: Lane, e: Error): void {
    for (const [id, slot] of this.waiting) {
      if (slot.lane !== lane) continue;
      this.waiting.delete(id);
      slot.fail(e);
    }
  }

  /**
   * Segment the object described by `prompt`.
   *
   * `composite` is the flattened document, and `identity` is the revision of
   * the state it was flattened from — the caller flattens, so only the caller
   * can say what went into it. The returned masks are at model resolution and
   * share canvases with the next call's, so treat them as valid until the next
   * `segment`.
   */
  async segment(
    composite: HTMLCanvasElement,
    identity: string,
    prompt: SegmentPrompt,
  ): Promise<SegmentResult> {
    await this.load();
    const { scale, key } = await this.ensureEncoded(composite, identity);

    const response = await this.send({
      id: ++this.seq,
      type: 'decode',
      key,
      scale,
      points: prompt.points,
      box: prompt.box,
    });
    if (response.type !== 'masks') throw new Error('the segmenter answered with something unexpected');
    return this.rasterize(response, prompt.restrict);
  }

  /**
   * What stands out in `rect` of `composite` (the whole of it by default), as
   * an alpha mask the size of `rect` in document pixels.
   *
   * This is the saliency model, not SAM: it needs no encoded image and no
   * prompt, and it is what finds a whole object in a box and the subject of a
   * picture. Its first use downloads it (about 90 MB), cached afterwards.
   */
  async salient(
    composite: HTMLCanvasElement,
    rect: { x: number; y: number; width: number; height: number } = { x: 0, y: 0, width: composite.width, height: composite.height },
  ): Promise<HTMLCanvasElement> {
    const scale = Math.min(1, LONG_SIDE / Math.max(rect.width, rect.height));
    const w = Math.max(1, Math.round(rect.width * scale));
    const h = Math.max(1, Math.round(rect.height * scale));
    const crop = newReadableCanvas(w, h);
    const c = ctx2d(crop);
    c.imageSmoothingQuality = 'high';
    // Transparency over neutral grey, as PhotoCraft reads it: read straight it
    // is black, and a dark object on an empty layer would vanish into it.
    c.fillStyle = '#808080';
    c.fillRect(0, 0, w, h);
    c.drawImage(composite, rect.x, rect.y, rect.width, rect.height, 0, 0, w, h);
    const pixels = c.getImageData(0, 0, w, h).data.buffer;
    const prev = this.status;
    if (prev !== 'loading') this.setStatus('encoding');
    try {
      const res = await this.send({ id: ++this.seq, type: 'salient', width: w, height: h, pixels }, [pixels]);
      if (res.type !== 'salient') throw new Error('the segmenter answered with something unexpected');
      const alpha = new Uint8Array(res.data);
      const img = new ImageData(res.width, res.height);
      for (let i = 0; i < alpha.length; i++) {
        img.data[i * 4] = 255;
        img.data[i * 4 + 1] = 255;
        img.data[i * 4 + 2] = 255;
        img.data[i * 4 + 3] = alpha[i]!;
      }
      const small = newReadableCanvas(res.width, res.height);
      ctx2d(small).putImageData(img, 0, 0);
      const out = newReadableCanvas(rect.width, rect.height);
      const o = ctx2d(out);
      o.imageSmoothingQuality = 'high';
      o.drawImage(small, 0, 0, rect.width, rect.height);
      return out;
    } finally {
      if (this.status === 'encoding') this.setStatus(prev === 'encoding' ? 'ready' : prev);
    }
  }

  /**
   * How near each part of `composite` is, 0..255, one byte per pixel.
   *
   * Best effort by design: a picture has to stay selectable when depth cannot
   * load, so the caller asks once and trims only if an answer comes back. The
   * canvas is downscaled to what the model reads (1024 on the long side), and
   * the map comes back at that size, so the caller compares it with a mask in
   * the same coordinates rather than in the document's.
   */
  async depth(composite: HTMLCanvasElement): Promise<{ width: number; height: number; data: Uint8Array }> {
    const scale = Math.min(1, LONG_SIDE / Math.max(composite.width, composite.height));
    const w = Math.max(1, Math.round(composite.width * scale));
    const h = Math.max(1, Math.round(composite.height * scale));
    const crop = newReadableCanvas(w, h);
    const c = ctx2d(crop);
    c.imageSmoothingQuality = 'high';
    c.drawImage(composite, 0, 0, w, h);
    const pixels = c.getImageData(0, 0, w, h).data.buffer;
    const prev = this.status;
    if (prev !== 'loading') this.setStatus('encoding');
    try {
      const res = await this.send({ id: ++this.seq, type: 'depth', width: w, height: h, pixels }, [pixels]);
      if (res.type !== 'depth') throw new Error('the segmenter answered with something unexpected');
      return { width: res.width, height: res.height, data: new Uint8Array(res.data) };
    } finally {
      if (this.status === 'encoding') this.setStatus(prev === 'encoding' ? 'ready' : prev);
    }
  }

  /**
   * `mask` corrected against `region` by CascadePSP, as a canvas of `region`'s size.
   *
   * `mask` is drawn at `region`'s size first, so any mask covering the same
   * area will do. Throws when the refiner cannot load; the caller keeps the
   * mask it had.
   */
  async refine(region: HTMLCanvasElement, mask: HTMLCanvasElement): Promise<HTMLCanvasElement> {
    // Read at REFINE_SIDE at most, as Photoshop's refiners read at 640: past
    // it the feature maps the three graphs hand each other run to tens of
    // megabytes a pass, and a box round a whole figure took over a minute.
    const k = Math.min(1, this.refineSide / Math.max(region.width, region.height));
    const w = Math.max(8, Math.round(region.width * k)), h = Math.max(8, Math.round(region.height * k));
    const small = newReadableCanvas(w, h);
    const sc = ctx2d(small);
    sc.imageSmoothingQuality = 'high';
    sc.drawImage(region, 0, 0, w, h);
    const pixels = sc.getImageData(0, 0, w, h).data.buffer;
    const m = newReadableCanvas(w, h);
    const mc = ctx2d(m);
    mc.drawImage(mask, 0, 0, w, h);
    const rgba = mc.getImageData(0, 0, w, h).data;
    const coverage = new Uint8Array(w * h);
    for (let i = 0; i < coverage.length; i++) coverage[i] = rgba[i * 4 + 3]!;
    const res = await this.send({ id: ++this.seq, type: 'refine', width: w, height: h, pixels, mask: coverage.buffer, fast: this.refineFast }, [pixels, coverage.buffer]);
    if (res.type !== 'refined') throw new Error('the segmenter answered with something unexpected');
    const data = new Uint8Array(res.data);
    const img = new ImageData(w, h);
    for (let i = 0; i < data.length; i++) img.data[i * 4 + 3] = data[i]!;
    const answer = newReadableCanvas(w, h);
    ctx2d(answer).putImageData(img, 0, 0);
    if (w === region.width && h === region.height) return answer;
    const out = newReadableCanvas(region.width, region.height);
    const oc = ctx2d(out);
    oc.imageSmoothingQuality = 'high';
    oc.drawImage(answer, 0, 0, region.width, region.height);
    return out;
  }

  /**
   * Get every model ready, and given a picture, read it without asking
   * anything about it.
   *
   * Reading is the expensive half of SAM, and doing it here rather than inside
   * the first `segment` is what lets the object finder scan the picture the
   * moment it is switched on — so the first hover is already fast, instead of
   * the first hover being a several-second wait.
   *
   * The subject, depth and edge models load beside it, each in its own worker
   * and each run once on a blank, because a rectangle needs all three: left to
   * the first gesture they made it a 21-second wait with the cache warm.
   */
  async warm(composite?: HTMLCanvasElement, identity = ''): Promise<void> {
    await this.load();
    if (composite) await this.ensureEncoded(composite, identity);
    this.preloadAux();
  }

  /**
   * Best effort: a model that fails here is asked again by the request that
   * needs it, and that request is the one that reports the failure.
   */
  preloadAux(): void {
    // One after another, behind SAM: four models compiling at once on one GPU
    // each ran many times slower than alone (the tool was ready a minute after
    // it was picked); in turn, SAM answers within seconds and the rest follow.
    this.preloading ??= (async () => {
      for (const model of ['subject', 'depth', 'cascadepsp'] as const) {
        try { await this.send({ id: ++this.seq, type: 'loadAux', model, warm: true }); } catch { /* asked again by the request that needs it */ }
      }
    })();
  }

  /**
   * Upload the document if the worker is not already holding this one.
   *
   * The key pairs the size the model will see with the revision it came from,
   * so a change that cannot have moved a pixel costs a string comparison
   * instead of a re-encode.
   */
  /** The key an image is encoded under, as `ensureEncoded` makes it. */
  private keyOf(composite: { width: number; height: number }, identity: string): { scale: number; w: number; h: number; key: string } {
    const scale = Math.min(1, LONG_SIDE / Math.max(composite.width, composite.height));
    const w = Math.max(1, Math.round(composite.width * scale));
    const h = Math.max(1, Math.round(composite.height * scale));
    return { scale, w, h, key: `${w}x${h}:${identity}` };
  }

  /** Whether SAM already holds this image, so a prompt on it costs the decoder only. */
  isEncoded(composite: { width: number; height: number }, identity: string): boolean {
    return this.status === 'ready' && this.encoded.includes(this.keyOf(composite, identity).key);
  }

  /** Whether this image's encode is on its way (a prefetch not finished yet). */
  isEncoding(composite: { width: number; height: number }, identity: string): boolean {
    return this.encoding.has(this.keyOf(composite, identity).key);
  }

  /**
   * Encode an image ahead of the prompt that will need it: the picture when the
   * tool is picked, the close-up round a box while it is still being dragged.
   * A gesture asking for the same image meanwhile waits for this encode
   * instead of starting its own.
   */
  async prefetch(composite: HTMLCanvasElement, identity: string): Promise<void> {
    await this.load();
    await this.ensureEncoded(composite, identity);
  }

  private async ensureEncoded(composite: HTMLCanvasElement, identity: string): Promise<{ scale: number; key: string }> {
    const { scale, w, h, key } = this.keyOf(composite, identity);
    if (this.encoded.includes(key)) {
      this.encoded = [...this.encoded.filter((k) => k !== key), key];
      return { scale, key };
    }
    const pending = this.encoding.get(key);
    if (pending) { await pending; if (this.encoded.includes(key)) return { scale, key }; }

    // The status is *given back*, not set on the way out, because `ready` is
    // the object finder's permission to ask at all: an upload that threw would
    // otherwise leave it on `encoding` and every later hover would be dropped
    // before it was sent, turning one failed gesture into a finder that has
    // gone quiet for the rest of the session.
    const prev = this.status;
    this.setStatus('encoding');
    const job = (async () => {
      const data = this.prepare(composite, w, h);
      const pixels = data.data.buffer;
      await this.send({ id: ++this.seq, type: 'encode', key, width: w, height: h, pixels }, [pixels]);
      this.encoded = [...this.encoded.filter((k) => k !== key), key].slice(-ENCODED_SLOTS);
    })();
    this.encoding.set(key, job);
    try {
      await job;
    } finally {
      this.encoding.delete(key);
      if (this.status === 'encoding') this.setStatus(prev === 'encoding' ? 'ready' : prev);
    }
    return { scale, key };
  }

  /** The document downscaled to what the model takes. */
  private prepare(src: HTMLCanvasElement, w: number, h: number): ImageData {
    if (this.draft.width !== w || this.draft.height !== h) {
      this.draft.width = w;
      this.draft.height = h;
    }
    const c = ctx2d(this.draft);
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, w, h);
    c.imageSmoothingQuality = 'high';
    c.drawImage(src, 0, 0, w, h);
    return c.getImageData(0, 0, w, h);
  }

  /** The worker's alpha planes, as canvases, with any restriction applied. */
  private rasterize(
    res: Extract<WorkerResponse, { type: 'masks' }>,
    restrict: HTMLCanvasElement | null,
  ): SegmentResult {
    if (this.maskSize.w !== res.width || this.maskSize.h !== res.height) {
      this.masks = [];
      this.maskSize = { w: res.width, h: res.height };
    }

    const masks: SegmentMask[] = [];
    for (let i = 0; i < res.data.length; i++) {
      let canvas = this.masks[i];
      if (!canvas) {
        canvas = newReadableCanvas(res.width, res.height);
        this.masks[i] = canvas;
      }
      const c = ctx2d(canvas);
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.globalCompositeOperation = 'copy';
      c.globalAlpha = 1;
      const alpha = new Uint8ClampedArray(res.data[i]!);
      // Only the alpha channel matters: a mask is coverage, never colour, and
      // filling the rest would be work the compositor throws away.
      const img = new ImageData(res.width, res.height);
      for (let p = 0; p < alpha.length; p++) img.data[p * 4 + 3] = alpha[p]!;
      c.putImageData(img, 0, 0);

      if (restrict) {
        // The lasso is a box prompt's companion: the box asks the model what is
        // here, and this says where the answer is allowed to be.
        c.globalCompositeOperation = 'destination-in';
        c.drawImage(restrict, 0, 0, res.width, res.height);
      }
      masks.push({ canvas, width: res.width, height: res.height });
    }

    let best = 0;
    for (let i = 1; i < res.scores.length; i++) {
      if (res.scores[i]! > res.scores[best]!) best = i;
    }
    if (res.best !== undefined && res.best >= 0 && res.best < masks.length) best = res.best;
    return { masks, scores: res.scores, best, revision: ++this.revisions };
  }

  private ensureWorker(lane: Lane): Worker {
    const existing = this.workers.get(lane);
    if (existing) return existing;
    const w = new SamWorker();
    w.addEventListener('message', (ev: MessageEvent<WorkerResponse>) => this.onMessage(lane, ev.data));
    w.addEventListener('error', (ev) => {
      this.failAll(lane, new Error(ev.message || 'the segmentation worker stopped'));
    });
    this.workers.set(lane, w);
    // Ahead of every request, which `send` queues behind the same promise.
    void this.native.then((native) => w.postMessage({ id: 0, type: 'config', native } satisfies WorkerRequest));
    return w;
  }

  /** A worker's request for the desktop app's runtime, answered back to it. */
  private forward(lane: Lane, nid: number, op: NativeOp): void {
    const reply = (m: WorkerRequest): void => this.workers.get(lane)?.postMessage(m);
    nativeOp(op).then(
      (value) => reply({ id: 0, type: 'nativeResult', nid, ok: true, value }),
      (e: unknown) => reply({ id: 0, type: 'nativeResult', nid, ok: false, error: e instanceof Error ? e.message : String(e) }),
    );
  }

  private failAll(lane: Lane, e: Error): void {
    this.failLane(lane, e);
    // The status is SAM's; another model's failure reaches its own caller.
    if (lane === 'sam' && (this.status === 'loading' || this.status === 'encoding')) {
      this.error = e.message;
      this.setStatus('error');
    }
  }

  private onMessage(lane: Lane, m: WorkerResponse): void {
    if (m.type === 'native') {
      this.forward(lane, m.nid, m.op);
      return;
    }
    if (m.type === 'progress') {
      // The panel shows SAM's download; four interleaved would make it jump about.
      if (lane !== 'sam') return;
      this.progress = { loaded: m.loaded, total: m.total, file: m.file };
      // Only worth redrawing while the panel is showing a download, not once
      // the model is up and the numbers are stale.
      if (this.status === 'loading') this.notify();
      return;
    }
    const slot = this.waiting.get(m.id);
    if (!slot) return;
    this.waiting.delete(m.id);
    if (m.type === 'error') slot.fail(new Error(m.message));
    else slot.ok(m);
  }

  private send(req: WorkerRequest, transfer: Transferable[] = []): Promise<WorkerResponse> {
    const lane = laneOf(req);
    const worker = this.ensureWorker(lane);
    return new Promise((resolve, reject) => {
      this.waiting.set(req.id, { lane, ok: resolve, fail: reject });
      // Behind the worker's `config`, so it knows where to run before it runs.
      void this.native.then(() => worker.postMessage(req, transfer));
    });
  }
}
