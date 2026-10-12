import { el } from './controls';

/** Where the document is on screen right now, and how big it is in pixels. */
export interface RulerPlacement {
  rect: DOMRect;
  docW: number;
  docH: number;
}

/** Tick spacings in document pixels, smallest first. */
const STEPS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
/** Labels are never packed closer than this many screen pixels. */
const MIN_LABEL_GAP = 60;
const BG = '#323232';
const TICK = '#8a8a8a';
const TEXT = '#b2b2b2';

/**
 * A ruler in document pixels, drawn on a small canvas.
 *
 * Ticks are placed from the document's live screen rectangle, so the ruler is
 * right at any zoom and whatever the holder has scrolled to: each draw works
 * out where document pixel 0 sits relative to the ruler itself.
 */
export class Ruler {
  readonly canvas: HTMLCanvasElement;

  constructor(
    private readonly vertical: boolean,
    private readonly placement: () => RulerPlacement | null,
  ) {
    this.canvas = el('canvas', 'ruler');
    this.canvas.setAttribute('aria-hidden', 'true');
  }

  draw(): void {
    const own = this.canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(own.width));
    const h = Math.max(1, Math.round(own.height));
    const dpr = window.devicePixelRatio || 1;
    if (this.canvas.width !== Math.round(w * dpr)) this.canvas.width = Math.round(w * dpr);
    if (this.canvas.height !== Math.round(h * dpr)) this.canvas.height = Math.round(h * dpr);
    const g = this.canvas.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = BG;
    g.fillRect(0, 0, w, h);

    const src = this.placement();
    if (!src || src.docW <= 0 || src.docH <= 0) return;
    const length = this.vertical ? h : w;
    // Screen pixels per document pixel, and where document 0 falls inside this ruler.
    const size = this.vertical ? src.rect.height / src.docH : src.rect.width / src.docW;
    const origin = this.vertical ? src.rect.top - own.top : src.rect.left - own.left;
    if (!(size > 0)) return;

    const step = STEPS.find((s) => s * size >= MIN_LABEL_GAP) ?? STEPS[STEPS.length - 1]!;
    const sub = step / 5;
    const showSub = sub * size >= 4;
    const docStart = -origin / size;
    const docEnd = (length - origin) / size;

    g.fillStyle = TICK;
    g.font = '10px "Segoe UI", system-ui, sans-serif';
    g.textBaseline = 'top';
    const first = Math.floor(docStart / step) * step;
    for (let d = first; d <= docEnd; d += step) {
      const p = Math.round(origin + d * size);
      this.tick(g, p, w, h, 9);
      this.label(g, p, w, String(d));
      if (showSub) {
        for (let k = 1; k < 5; k++) {
          const q = Math.round(origin + (d + k * sub) * size);
          if (q >= 0 && q <= length) this.tick(g, q, w, h, 4);
        }
      }
    }
  }

  /** A tick hanging from the ruler's far edge (bottom, or right when vertical). */
  private tick(g: CanvasRenderingContext2D, p: number, w: number, h: number, len: number): void {
    if (p < 0 || p > (this.vertical ? h : w)) return;
    if (this.vertical) g.fillRect(w - len, p, len, 1);
    else g.fillRect(p, h - len, 1, len);
  }

  /** A number beside its tick: to the right of a horizontal one, reading up a vertical one. */
  private label(g: CanvasRenderingContext2D, p: number, w: number, text: string): void {
    g.fillStyle = TEXT;
    if (this.vertical) {
      g.save();
      g.translate(2, p + 2);
      g.rotate(-Math.PI / 2);
      g.textAlign = 'left';
      g.fillText(text, 0, 0);
      g.restore();
    } else {
      if (p < 0 || p > w) return;
      g.textAlign = 'left';
      g.fillText(text, p + 3, 1);
    }
    g.fillStyle = TICK;
  }
}
