import { tracer, type TraceArgs } from '../core/trace';
import { flag } from '../core/flags';

/** A thumbnail's longer side, in pixels. Big enough to see a 300 px layer at 4096². */
const SIDE = 360;
/** Thumbnails a trace keeps; past this, changes are still logged, without the picture. */
const KEEP = 900;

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
 * Costs about a millisecond a frame while tracing (a scaled draw and a small
 * JPEG); `?perf=-traceScreen` turns it off.
 */
export class ScreenRecorder {
  private frame = 0;
  private last = '';
  private kept = 0;
  private readonly thumb = document.createElement('canvas');

  constructor(
    private readonly holder: () => HTMLElement | null,
    private readonly layers: () => { name: string; canvas: HTMLCanvasElement }[],
    private readonly state: () => TraceArgs,
  ) {
    tracer.watch((on) => (on ? this.start() : this.stop()));
  }

  private start(): void {
    if (!flag('traceScreen')) return;
    this.last = ''; this.kept = 0;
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
  }

  private sample(): void {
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
}
