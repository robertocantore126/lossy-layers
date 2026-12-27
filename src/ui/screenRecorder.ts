import { tracer, type TraceArgs } from '../core/trace';
import { flag } from '../core/flags';
import ScreenEncoder from './screenEncoder.worker?worker&inline';

/** A thumbnail's longer side, in pixels. Big enough to see a 300 px layer at 4096². */
const SIDE = 360;
/** Thumbnails a trace keeps; past this, changes are still logged, without the picture. */
const KEEP = 900;
/** The grid that decides whether the view changed, taken from the thumbnail. */
const CHECK_W = 64, CHECK_H = 36;
/** Pictures waiting for the encoder. A glitch lasts a frame or two: the ones
 * between the first and the last change of a burst are the ones nobody needs. */
const QUEUE = 8;
/**
 * How long one picture may wait for its encoder before the queue moves on.
 *
 * `convertToBlob` is asynchronous and, on some embedders, throttled; a worker
 * that never answers used to leave `sending` true for the rest of the trace,
 * so every later frame was silently dropped. The deadline records the frame
 * without a picture and treats the encoder as broken.
 */
const ENCODE_DEADLINE = 2000;

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
interface Waiting { id: number; args: TraceArgs; bitmap: ImageBitmap; /** `performance.now()` when the picture was taken. */ drawnAt: number }
/** What an encoder replies with: the picture, and what making it cost. */
interface Encoded { id: number; image: string; encodeMs?: number; method?: string }

/**
 * While a trace records, what the view actually shows, once per frame it
 * changes: every canvas stacked in the holder (the clean view, the GPU
 * engine's frame, the lifted layers over it) drawn where the page has placed
 * it, into one small picture, saved in the trace as a `screen` event.
 *
 * The other events say what was computed; only this one says what reached the
 * screen. A layer that vanishes for a few frames (a backdrop without it shown
 * before the picture that carries it, a damaged area redrawn too small) is
 * invisible in spans and counters and plain in a strip of these — which is why
 * the cheap path samples every frame and lets the queue drop the ones in
 * between, instead of sampling twice a second and missing a two-frame glitch.
 *
 * `?perf=-traceScreen` turns it off. `?perf=-cheapTraceScreen` goes back to
 * encoding a JPEG of every frame here, which cost 20–43% of the main thread
 * and is where the trace's own long tasks came from.
 */
export class ScreenRecorder {
  private frame = 0;
  private last = '';
  private kept = 0;
  private readonly thumb = document.createElement('canvas');
  // The cheap path: an offscreen thumbnail compared on a grid, and a queue of
  // pictures for one encoder.
  private cheap: OffscreenCanvas | null = null;
  private readonly probe = new OffscreenCanvas(CHECK_W, CHECK_H);
  private grid: Uint8ClampedArray | null = null;
  private shownKey = '';
  private queue: Waiting[] = [];
  private sending = false;
  private serial = 0;
  private dropped = 0;
  private shownSerial = '';
  private lastSampleAt = 0;
  private encoder: Worker | null = null;
  private waiting: Waiting | null = null;
  private deadline: number | undefined;

  constructor(
    private readonly holder: () => HTMLElement | null,
    private readonly layers: () => { name: string; canvas: HTMLCanvasElement }[],
    private readonly state: () => TraceArgs,
  ) {
    tracer.watch((on) => (on ? this.start() : this.stop()));
  }

  private start(): void {
    if (!flag('traceScreen')) return;
    this.last = ''; this.kept = 0; this.grid = null; this.shownKey = ''; this.shownSerial = ''; this.dropped = 0; this.lastSampleAt = 0;
    const tick = (): void => {
      if (!tracer.enabled) { this.frame = 0; return; }
      try { this.sample(); } catch { /* A frame that cannot be sampled is skipped, never the trace. */ }
      this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
  }

  private stop(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    clearTimeout(this.deadline); this.deadline = undefined;
    for (const item of this.queue) item.bitmap.close();
    this.queue = [];
    this.waiting = null;
    this.sending = false;
    this.encoder?.terminate();
    this.encoder = null;
  }

  private sample(): void {
    if (flag('cheapTraceScreen')) { this.sampleCheap(); return; }
    const holder = this.holder();
    if (!holder) return;
    const box = holder.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) return;
    const k = Math.min(1, SIDE / Math.max(box.width, box.height));
    const w = Math.max(1, Math.round(box.width * k)), h = Math.max(1, Math.round(box.height * k));
    if (this.thumb.width !== w) this.thumb.width = w;
    if (this.thumb.height !== h) this.thumb.height = h;
    const g = this.thumb.getContext('2d');
    if (!g) return;
    // The picture is taken now; what it costs to encode it comes after. The
    // event is placed at this instant, not at the one the JPEG was ready.
    const drawnAt = performance.now();
    const shown = this.paint(g, holder, box, k, w, h);
    // toDataURL, not toBlob: the async encoders are throttled to about one
    // call a second in some embedders.
    const image = this.thumb.toDataURL('image/jpeg', 0.8);
    const encodedMs = performance.now() - drawnAt;
    const key = image + JSON.stringify(shown);
    if (key === this.last) return;
    this.last = key;
    const args: TraceArgs = { layers: shown, scale: +k.toFixed(4), at: drawnAt, encodeMs: +encodedMs.toFixed(1), ...this.state() };
    if (this.kept < KEEP) { args.image = image; this.kept++; }
    tracer.at('screen', 'screen', drawnAt, Math.max(0.001, encodedMs), args);
  }

  /**
   * Every frame: draw the thumbnail and compare it on a 64×36 grid plus the
   * canvases shown, so a glitch of one or two frames is seen. Only a changed
   * frame becomes a bitmap, and its JPEG is made in a worker.
   */
  private sampleCheap(): void {
    // Check engine busy / unchanged serial BEFORE calling getBoundingClientRect()
    // so idle and busy frames never trigger forced layout reflows.
    const frames = this.state(), serial = `${String(frames['engineSerial'])}:${String(frames['liftSerial'])}`;
    const layers = this.layers();
    const hasEngine = layers.some((l) => l.name === 'engine' && l.canvas.width > 0 && l.canvas.height > 0);
    if (hasEngine) {
      if (frames['engineBusy'] === true || (this.shownSerial !== '' && serial === this.shownSerial)) return;
    } else {
      // Non-engine frames require a 64x36 getImageData probe; throttle to 4 Hz (250 ms)
      // instead of forcing a synchronous GPU readback at 60 fps.
      const t = performance.now();
      if (this.lastSampleAt > 0 && t - this.lastSampleAt < 250) return;
      this.lastSampleAt = t;
    }
    const holder = this.holder();
    if (!holder) return;
    const box = holder.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) return;
    const k = Math.min(1, SIDE / Math.max(box.width, box.height));
    const w = Math.max(1, Math.round(box.width * k)), h = Math.max(1, Math.round(box.height * k));
    const thumb = this.cheap ??= new OffscreenCanvas(w, h);
    if (thumb.width !== w) thumb.width = w;
    if (thumb.height !== h) thumb.height = h;
    const g = thumb.getContext('2d');
    if (!g) return;
    const drawnAt = performance.now();
    const shown = this.paint(g, holder, box, k, w, h);
    const key = JSON.stringify(shown);
    let same: boolean;
    if (shown.some((s) => s.name === 'engine')) {
      same = key === this.shownKey && serial === this.shownSerial;
      this.grid = null;
    } else {
      const probe = this.probe.getContext('2d');
      if (!probe) return;
      probe.drawImage(thumb, 0, 0, CHECK_W, CHECK_H);
      const grid = probe.getImageData(0, 0, CHECK_W, CHECK_H).data, prior = this.grid;
      same = key === this.shownKey && !!prior && prior.length === grid.length;
      if (same) for (let i = 0; i < grid.length; i++) if (prior![i] !== grid[i]) { same = false; break; }
      this.grid = new Uint8ClampedArray(grid);
    }
    this.shownSerial = serial;
    this.shownKey = key;
    if (same) return;
    // The time the picture was taken, not the time its JPEG arrives: the trace
    // puts an event on a timeline, and the encoder runs a few milliseconds late.
    const args: TraceArgs = { layers: shown, scale: +k.toFixed(4), at: drawnAt, ...frames };
    const bitmap = thumb.transferToImageBitmap();
    this.queue.push({ id: ++this.serial, args, bitmap, drawnAt });
    // Never the first change of a sequence, never the last: the ones in between
    // are the same picture twice over for a burst that only needs its ends.
    while (this.queue.length > QUEUE) {
      const gone = this.queue.splice(1, 1)[0];
      gone?.bitmap.close();
      this.dropped++;
    }
    this.send();
  }

  private send(): void {
    if (this.sending) return;
    const next = this.queue.shift();
    if (!next) return;
    this.sending = true;
    this.waiting = next;
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => {
      this.deadline = undefined;
      const stuck = this.waiting;
      if (!stuck || stuck.id !== next.id) return;
      // No answer: the frame belongs in the trace (it says what the screen
      // held) and the queue must go on. The encoder is not trusted again.
      this.waiting = null;
      this.sending = false;
      stuck.bitmap.close();
      this.encoder?.terminate();
      this.encoder = null;
      this.record(stuck, '', 0, 'deadline');
      this.send();
    }, ENCODE_DEADLINE) as unknown as number;
    this.ensureEncoder().postMessage({ id: next.id, bitmap: next.bitmap }, [next.bitmap]);
  }

  /**
   * One frame of the trace, at the instant the picture was taken. The duration
   * is what the encode cost, and `method` says how the encoder answered: a
   * `convertToBlob` that a WebView throttles shows up here as a slow `blob`.
   */
  private record(wait: Waiting, image: string, encodeMs: number, method: string): void {
    const args: TraceArgs = { ...wait.args, dropped: this.dropped, encodeMs: +encodeMs.toFixed(1), method };
    if (image && this.kept < KEEP) { args.image = image; this.kept++; }
    tracer.at('screen', 'screen', wait.drawnAt, Math.max(0.001, encodeMs), args);
  }

  private ensureEncoder(): Worker {
    if (this.encoder) return this.encoder;
    const worker = new ScreenEncoder();
    worker.onmessage = (ev: MessageEvent<Encoded>) => {
      const wait = this.waiting;
      this.waiting = null;
      this.sending = false;
      clearTimeout(this.deadline);
      this.deadline = undefined;
      if (wait && ev.data.id === wait.id) this.record(wait, ev.data.image, ev.data.encodeMs ?? 0, ev.data.method ?? 'blob');
      this.send();
    };
    // A worker that throws must not stop the queue: nothing else would send
    // the pictures queued after it, and the trace would lose every later
    // frame. The frame is recorded without its picture and a new worker takes
    // the next one.
    worker.onerror = () => {
      const wait = this.waiting;
      this.waiting = null;
      this.sending = false;
      clearTimeout(this.deadline);
      this.deadline = undefined;
      worker.terminate();
      if (this.encoder === worker) this.encoder = null;
      if (wait) { wait.bitmap.close(); this.record(wait, '', 0, 'error'); }
      this.send();
    };
    this.encoder = worker;
    return worker;
  }

  /** The stacked canvases, drawn where the page has placed them. */
  private paint(g: Ctx, holder: HTMLElement, box: DOMRect, k: number, w: number, h: number): TraceArgs[] {
    g.fillStyle = getComputedStyle(holder).backgroundColor || '#000';
    g.fillRect(0, 0, w, h);
    // Placed by their page rectangles, so a canvas the page has moved, scaled
    // or left behind is recorded the way it is seen, CSS and all.
    const shown: TraceArgs[] = [];
    for (const { name, canvas } of this.layers()) {
      if (!canvas.isConnected || canvas.width < 2 || canvas.height < 2) continue;
      const r = canvas.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      g.drawImage(canvas, (r.left - box.left) * k, (r.top - box.top) * k, r.width * k, r.height * k);
      shown.push({ name, x: Math.round(r.left - box.left), y: Math.round(r.top - box.top), w: Math.round(r.width), h: Math.round(r.height), px: [canvas.width, canvas.height] });
    }
    return shown;
  }
}
