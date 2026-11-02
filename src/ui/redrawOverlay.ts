import { onRedraw, type RedrawRoute } from '../core/redraws';
import { flag } from '../core/flags';
import type { Rect } from '../core/rect';

/** How long a mark stays, fading out, in milliseconds. */
const FADE_MS = 600;
const COLOURS: Record<RedrawRoute, string> = { engine: '60,220,90', worker: '250,200,40', sync: '240,60,200' };

/**
 * View › Show Redraw Regions: every area whose pixels on screen were just
 * replaced, drawn over the view as a box that fades in 0.6 s, coloured by who
 * redrew it (green the GPU engine, yellow the view workers, magenta this
 * thread). What should have changed and did not is the area with no box.
 * The screen recorder records this canvas too, so a trace shows the boxes.
 */
export class RedrawOverlay {
  readonly canvas = document.createElement('canvas');
  private marks: { area: Rect | 'all'; route: RedrawRoute; at: number }[] = [];
  private frame = 0;

  /**
   * `place` gives the document's top-left corner inside the holder, in CSS
   * pixels, and CSS pixels per document pixel.
   */
  constructor(
    private readonly holder: () => HTMLElement | null,
    private readonly place: () => { left: number; top: number; k: number; w: number; h: number } | null,
  ) {
    this.canvas.id = 'redraw-canvas';
    Object.assign(this.canvas.style, { position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', pointerEvents: 'none', zIndex: '3' });
    onRedraw((area, route) => {
      if (!flag('redrawOverlay')) return;
      this.marks.push({ area, route, at: performance.now() });
      if (this.marks.length > 400) this.marks.splice(0, this.marks.length - 400);
      if (!this.frame) this.frame = requestAnimationFrame(() => this.paint());
    });
  }

  private paint(): void {
    this.frame = 0;
    const holder = this.holder(), at = this.place();
    const now = performance.now();
    this.marks = this.marks.filter((m) => now - m.at < FADE_MS);
    if (!holder || !at || !this.marks.length) { this.canvas.remove(); return; }
    if (this.canvas.parentElement !== holder) holder.append(this.canvas);
    const dpr = devicePixelRatio, w = Math.round(holder.clientWidth * dpr), h = Math.round(holder.clientHeight * dpr);
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    const g = this.canvas.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, w, h);
    g.lineWidth = Math.max(1, dpr);
    for (const m of this.marks) {
      const a = m.area === 'all' ? { x: 0, y: 0, w: at.w, h: at.h } : m.area, fade = 1 - (now - m.at) / FADE_MS;
      const x = (at.left + a.x * at.k) * dpr, y = (at.top + a.y * at.k) * dpr, bw = a.w * at.k * dpr, bh = a.h * at.k * dpr;
      g.fillStyle = `rgba(${COLOURS[m.route]},${(0.18 * fade).toFixed(3)})`;
      g.strokeStyle = `rgba(${COLOURS[m.route]},${(0.9 * fade).toFixed(3)})`;
      g.fillRect(x, y, bw, bh);
      g.strokeRect(x + 0.5, y + 0.5, Math.max(0, bw - 1), Math.max(0, bh - 1));
    }
    this.frame = requestAnimationFrame(() => this.paint());
  }
}
