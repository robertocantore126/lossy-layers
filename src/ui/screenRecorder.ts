import { tracer, type TraceArgs } from '../core/trace';
import { flag } from '../core/flags';
import ScreenEncoder from './screenEncoder.worker?worker&inline';

/** A thumbnail's longer side, in pixels. Big enough to see a 300 px layer at 4096². */
const SIDE = 360;
/** Thumbnails a trace keeps; past this, changes are still logged, without the picture. */
const KEEP = 900;
/** How often the cheap path may look at the view. */
const SAMPLE_MS = 500;
/** The grid that decides whether the view changed, taken from the thumbnail. */
const CHECK = 16;

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * While a trace records, what the view actually shows, once per frame it
 * changes: every canvas stacked in the holder (the clean view, the GPU
 * engine's frame, the lifted layers over it) drawn where the page has placed
 * it, into one small picture, saved in the trace as a `screen` event.
 *
 * The other events say what was computed; only this one says what reached the
 * screen. A layer that vanishes for a few frames (a backdrop without it shown
 * before the picture that carries it, a damaged area redrawn too small) is
 * invisible in spans and counters and plain in a strip of these.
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
  // The cheap path: an offscreen thumbnail, a 16×16 grid to compare, and one
  // encode at a time in a worker.
  private cheap: OffscreenCanvas | null = null;
  private readonly probe = new OffscreenCanvas(CHECK, CHECK);
  private grid: Uint8ClampedArray | null = null;
  private shownKey = '';
  private sending = false;
  private serial = 0;
  private encoder: Worker | null = null;
  private waiting: { id: number; args: TraceArgs } | null = null;
  private lastAt = -Infinity;

  constructor(
    private readonly holder: () => HTMLElement | null,
    private readonly layers: () => { name: string; canvas: HTMLCanvasElement }[],
    private readonly state: () => TraceArgs,
  ) {
    tracer.watch((on) => (on ? this.start() : this.stop()));
  }

  private start(): void {
    if (!flag('traceScreen')) return;
    this.last = ''; this.kept = 0; this.grid = null; this.shownKey = ''; this.lastAt = -Infinity;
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
    this.encoder?.terminate();
    this.encoder = null;
    this.waiting = null;
    this.sending = false;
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
    const shown = this.paint(g, holder, box, k, w, h);
    // toDataURL, not toBlob: the async encoders are throttled to about one
    // call a second in some embedders.
    const image = this.thumb.toDataURL('image/jpeg', 0.8);
    const key = image + JSON.stringify(shown);
    if (key === this.last) return;
    this.last = key;
    const args: TraceArgs = { layers: shown, scale: +k.toFixed(4), ...this.state() };
    if (this.kept < KEEP) { args.image = image; this.kept++; }
    tracer.instant('screen', 'screen', args);
  }

  /**
   * Two samples a second, a 16×16 grid to tell whether the picture changed,
   * and the JPEG made in a worker. The event carries the frame a few
   * milliseconds after it was taken, which is the price of not encoding here.
   */
  private sampleCheap(): void {
    const holder = this.holder();
    if (!holder) return;
    const now = performance.now();
    if (this.sending || now - this.lastAt < SAMPLE_MS) return;
    const box = holder.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) return;
    const k = Math.min(1, SIDE / Math.max(box.width, box.height));
    const w = Math.max(1, Math.round(box.width * k)), h = Math.max(1, Math.round(box.height * k));
    const thumb = this.cheap ??= new OffscreenCanvas(w, h);
    if (thumb.width !== w) thumb.width = w;
    if (thumb.height !== h) thumb.height = h;
    const g = thumb.getContext('2d');
    if (!g) return;
    this.lastAt = now;
    const shown = this.paint(g, holder, box, k, w, h);
    const key = JSON.stringify(shown);
    const probe = this.probe.getContext('2d');
    if (!probe) return;
    probe.drawImage(thumb, 0, 0, CHECK, CHECK);
    const grid = probe.getImageData(0, 0, CHECK, CHECK).data;
    const prior = this.grid;
    let same = key === this.shownKey && !!prior && prior.length === grid.length;
    if (same) for (let i = 0; i < grid.length; i++) if (prior![i] !== grid[i]) { same = false; break; }
    this.grid = new Uint8ClampedArray(grid);
    this.shownKey = key;
    if (same) return;
    const id = ++this.serial;
    const args: TraceArgs = { layers: shown, scale: +k.toFixed(4), ...this.state() };
    const bitmap = thumb.transferToImageBitmap();
    this.waiting = { id, args };
    this.sending = true;
    this.ensureEncoder().postMessage({ id, bitmap }, [bitmap]);
  }

  private ensureEncoder(): Worker {
    if (this.encoder) return this.encoder;
    const worker = new ScreenEncoder();
    worker.onmessage = (ev: MessageEvent<{ id: number; image: string }>) => {
      const wait = this.waiting;
      this.waiting = null;
      this.sending = false;
      // A late picture shows a frame already replaced: the trace wants the last one.
      if (!wait || ev.data.id !== wait.id) return;
      if (ev.data.image && this.kept < KEEP) { wait.args.image = ev.data.image; this.kept++; }
      tracer.instant('screen', 'screen', wait.args);
    };
    worker.onerror = () => { this.waiting = null; this.sending = false; };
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
