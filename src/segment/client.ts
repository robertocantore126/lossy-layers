import { ctx2d, newCanvas } from '../core/canvas';
import type {
  SegmentMask,
  SegmentPrompt,
  SegmentResult,
  SegmentStatus,
  WorkerRequest,
  WorkerResponse,
} from './types';
import SamWorker from './worker?worker&inline';

/**
 * SAM's input size. The processor resizes the longest side to this itself, so
 * the only thing this number decides here is how many pixels we upload.
 */
const LONG_SIDE = 1024;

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

    this.loading = this.send({ id: ++this.seq, type: 'load' })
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

    this.setStatus('encoding');
    const data = this.prepare(composite, w, h);
    const pixels = data.data.buffer;
    await this.send({ id: ++this.seq, type: 'encode', width: w, height: h, pixels }, [pixels]);
    this.encoded = key;
    this.setStatus('ready');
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
