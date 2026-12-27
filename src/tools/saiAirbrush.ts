import { persistSoon, recall, remember } from '../core/brush-memory';
import { ctx2d, markDirty, newCanvas } from '../core/canvas';
import { saiPaintPixel, type SaiZone } from '../core/sai/fill';
import { LineworkStroke, type Box } from '../core/sai/linework';

/**
 * SAI's Airbrush (its softest tip, built up to a density along the stroke),
 * held inside a zone: the right button dragged with the SAI tools paints
 * where the right-click fill would have filled, nowhere else. The zone and the
 * paint are the fill's own (`saiZone`, `saiPaintPixel`): it climbs a line's
 * antialiased edge to the ridge and goes under the line, so shading a flat
 * area never paints over the lines around it.
 *
 * Only the stroke lives here; the app finds the zone and lands the pixels.
 */
export const airbrushOpts: { size: number; density: number } = recall('sai-airbrush.opts', { size: 60, density: 0.3 });
remember('sai-airbrush.opts', () => airbrushOpts);

export function setAirbrush(next: Partial<typeof airbrushOpts>): void {
  Object.assign(airbrushOpts, next);
  persistSoon();
}

export interface ZoneAirbrushInput {
  zone: SaiZone;
  /** The layer's pixels before the stroke, straight RGBA, `zone.w × zone.h`. */
  base: Uint8ClampedArray;
  color: readonly [number, number, number];
  opacity: number;
  /** Per pixel 0..255, where paint may land (a selection), or null. */
  clip: Uint8Array | null;
  /** Transparency locked: the layer's alpha stays as it was. */
  keepAlpha: boolean;
}

/** One right-drag of the zone airbrush, in the layer's own pixels. */
export class ZoneAirbrush {
  private readonly stroke: LineworkStroke;
  private readonly out: ImageData;
  /** The layer as it would be with the stroke so far: shown in place of the layer's own. */
  readonly canvas: HTMLCanvasElement;
  /** Everything the stroke has changed, x1/y1 exclusive; empty while x1 <= x0. */
  readonly painted: Box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  private readonly F: readonly number[];

  constructor(private readonly o: ZoneAirbrushInput) {
    const { w, h } = o.zone;
    this.stroke = new LineworkStroke(airbrushOpts.size, w, h, { button: 0, density: airbrushOpts.density });
    this.out = new ImageData(o.base.slice(), w, h);
    this.canvas = newCanvas(w, h);
    ctx2d(this.canvas).putImageData(this.out, 0, 0);
    this.F = [o.color[0], o.color[1], o.color[2], 255];
  }

  /** A point of the stroke, in layer pixels; false when nothing on screen changed. */
  add(x: number, y: number): boolean {
    this.stroke.push({ x, y, rounded: true });
    const cov = this.stroke.coverage();
    if (!cov) return false;
    const z = this.o.zone, ch = this.stroke.changed;
    const x0 = Math.max(ch.x0, z.x0), y0 = Math.max(ch.y0, z.y0), x1 = Math.min(ch.x1, z.x1), y1 = Math.min(ch.y1, z.y1);
    if (x1 <= x0 || y1 <= y0) return false;
    const { base, clip, keepAlpha, opacity } = this.o, out = this.out.data, w = z.w, bw = z.x1 - z.x0, S = z.seed;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = y * w + x, j = i * 4;
        const cx = x - cov.x0, cy = y - cov.y0;
        const c = cx >= 0 && cy >= 0 && cx < cov.w && cy < cov.h ? cov.c[cy * cov.w + cx]! / 32767 : 0;
        const k = z.room[(y - z.y0) * bw + x - z.x0]! * c * opacity * (clip ? clip[i]! / 255 : 1);
        if (k <= 0) { out[j] = base[j]!; out[j + 1] = base[j + 1]!; out[j + 2] = base[j + 2]!; out[j + 3] = base[j + 3]!; continue; }
        saiPaintPixel(base, i, out, i, S, this.F, k);
        if (keepAlpha) out[j + 3] = base[j + 3]!;
      }
    }
    ctx2d(this.canvas).putImageData(this.out, 0, 0, x0, y0, x1 - x0, y1 - y0);
    markDirty(this.canvas, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    const p = this.painted;
    if (x0 < p.x0) p.x0 = x0; if (y0 < p.y0) p.y0 = y0; if (x1 > p.x1) p.x1 = x1; if (y1 > p.y1) p.y1 = y1;
    return true;
  }

  /** The finished pixels, to put on the layer over `painted`. */
  get result(): ImageData { return this.out; }
}
