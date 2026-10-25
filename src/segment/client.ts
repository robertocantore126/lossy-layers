import { ctx2d, newCanvas } from '../core/canvas';
import {
  SEGMENT_MODELS,
  type SegmentMask,
  type SegmentModel,
  type SegmentPrompt,
  type SegmentResult,
  type SegmentStatus,
  type WorkerRequest,
  type WorkerResponse,
} from './types';

const MODEL_KEY = 'lossy-layers.segment-model';

/** The model last chosen on this browser; SAM 2.1 unless another was picked. */
function storedModel(): SegmentModel {
  try {
    const m = localStorage.getItem(MODEL_KEY);
    return m === 'fast' || m === 'accurate' ? m : 'precise';
  } catch {
    return 'precise';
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

/**
 * The segmenter, as the tool sees it: ask for a mask, get one.
 *
 * Two things about it are deliberate. It loads lazily and only once — the first
 * gesture pays for the model, and nothing else in the app ever does. And it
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

  private listeners = new Set<() => void>();
  private worker: Worker | null = null;
  private seq = 0;
  private waiting = new Map<number, { ok: (m: WorkerResponse) => void; fail: (e: Error) => void }>();
  private loading: Promise<void> | null = null;
  /** Identity of the image the worker currently holds embeddings for. */
  private encoded = '';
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
  private draft = newCanvas(1, 1);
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

    this.loading = this.send({ id: ++this.seq, type: 'load', model: SEGMENT_MODELS[this.model].id })
      .then((m) => {
        if (m.type === 'loaded') this.device = m.device;
        this.progress = null;
        this.setStatus('ready');
      })
      .catch((e: unknown) => {
        this.error = e instanceof Error ? e.message : String(e);
        // A worker that could not load a model is not worth keeping: half its
        // state is set and retrying into it would reuse the wreckage.
        this.dispose();
        this.setStatus('error');
        throw e;
      })
      .finally(() => {
        this.loading = null;
      });

    return this.loading;
  }

  /**
   * Switch model. The worker is restarted, so the next request downloads (or
   * takes from cache) the new one and re-reads the image with it.
   */
  setModel(m: SegmentModel): void {
    if (m === this.model) return;
    this.model = m;
    try {
      localStorage.setItem(MODEL_KEY, m);
    } catch {
      /* remembered for this session only */
    }
    this.dispose();
    this.loading = null;
    this.error = null;
    this.progress = null;
    this.setStatus('idle');
  }

  /** Free the worker and everything it held. The next request loads again. */
  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
    this.encoded = '';
    this.masks = [];
    this.maskSize = { w: 0, h: 0 };
    for (const [, slot] of this.waiting) slot.fail(new Error('the segmenter was restarted'));
    this.waiting.clear();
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
    const scale = await this.ensureEncoded(composite, identity);

    const response = await this.send({
      id: ++this.seq,
      type: 'decode',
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
    const crop = newCanvas(w, h);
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
      const small = newCanvas(res.width, res.height);
      ctx2d(small).putImageData(img, 0, 0);
      const out = newCanvas(rect.width, rect.height);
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
    const crop = newCanvas(w, h);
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
    const k = Math.min(1, REFINE_SIDE / Math.max(region.width, region.height));
    const w = Math.max(8, Math.round(region.width * k)), h = Math.max(8, Math.round(region.height * k));
    const small = newCanvas(w, h);
    const sc = ctx2d(small);
    sc.imageSmoothingQuality = 'high';
    sc.drawImage(region, 0, 0, w, h);
    const pixels = sc.getImageData(0, 0, w, h).data.buffer;
    const m = newCanvas(w, h);
    const mc = ctx2d(m);
    mc.drawImage(mask, 0, 0, w, h);
    const rgba = mc.getImageData(0, 0, w, h).data;
    const coverage = new Uint8Array(w * h);
    for (let i = 0; i < coverage.length; i++) coverage[i] = rgba[i * 4 + 3]!;
    const res = await this.send({ id: ++this.seq, type: 'refine', width: w, height: h, pixels, mask: coverage.buffer }, [pixels, coverage.buffer]);
    if (res.type !== 'refined') throw new Error('the segmenter answered with something unexpected');
    const data = new Uint8Array(res.data);
    const img = new ImageData(w, h);
    for (let i = 0; i < data.length; i++) img.data[i * 4 + 3] = data[i]!;
    const answer = newCanvas(w, h);
    ctx2d(answer).putImageData(img, 0, 0);
    if (w === region.width && h === region.height) return answer;
    const out = newCanvas(region.width, region.height);
    const oc = ctx2d(out);
    oc.imageSmoothingQuality = 'high';
    oc.drawImage(answer, 0, 0, region.width, region.height);
    return out;
  }

  /**
   * Read the image, without asking anything about it.
   *
   * This is the expensive half of SAM, and doing it here rather than inside the
   * first `segment` is what lets the object finder scan the picture the moment
   * it is switched on — so the first hover is already fast, instead of the
   * first hover being a several-second wait.
   */
  async warm(composite: HTMLCanvasElement, identity: string): Promise<void> {
    await this.load();
    await this.ensureEncoded(composite, identity);
  }

  /**
   * Upload the document if the worker is not already holding this one.
   *
   * The key pairs the size the model will see with the revision it came from,
   * so a change that cannot have moved a pixel costs a string comparison
   * instead of a re-encode.
   */
  private async ensureEncoded(composite: HTMLCanvasElement, identity: string): Promise<number> {
    const scale = Math.min(1, LONG_SIDE / Math.max(composite.width, composite.height));
    const w = Math.max(1, Math.round(composite.width * scale));
    const h = Math.max(1, Math.round(composite.height * scale));
    const key = `${w}x${h}:${identity}`;
    if (key === this.encoded) return scale;

    // The status is *given back*, not set on the way out, because `ready` is
    // the object finder's permission to ask at all: an upload that threw would
    // otherwise leave it on `encoding` and every later hover would be dropped
    // before it was sent, turning one failed gesture into a finder that has
    // gone quiet for the rest of the session.
    const prev = this.status;
    this.setStatus('encoding');
    try {
      const data = this.prepare(composite, w, h);
      const pixels = data.data.buffer;
      await this.send({ id: ++this.seq, type: 'encode', width: w, height: h, pixels }, [pixels]);
      this.encoded = key;
    } finally {
      if (this.status === 'encoding') this.setStatus(prev === 'encoding' ? 'ready' : prev);
    }
    return scale;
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
        canvas = newCanvas(res.width, res.height);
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

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = new SamWorker();
    w.addEventListener('message', (ev: MessageEvent<WorkerResponse>) => this.onMessage(ev.data));
    w.addEventListener('error', (ev) => {
      this.failAll(new Error(ev.message || 'the segmentation worker stopped'));
    });
    this.worker = w;
    return w;
  }

  private failAll(e: Error): void {
    for (const [, slot] of this.waiting) slot.fail(e);
    this.waiting.clear();
    if (this.status === 'loading' || this.status === 'encoding') {
      this.error = e.message;
      this.setStatus('error');
    }
  }

  private onMessage(m: WorkerResponse): void {
    if (m.type === 'progress') {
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
    const worker = this.ensureWorker();
    return new Promise((resolve, reject) => {
      this.waiting.set(req.id, { ok: resolve, fail: reject });
      worker.postMessage(req, transfer);
    });
  }
}
