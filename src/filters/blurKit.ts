import { clamp, ctx2d, newReadableCanvas } from '../core/canvas';
import { registerFilter } from './registry';
import { num, type Filter } from './types';

/*
 * The rest of Photoshop's Blur group: Box, Surface and Lens.
 *
 * All three read a fixed neighbourhood and none of them cares where a pixel
 * is, so each declares `halo`. That is what lets the runner filter a
 * selection's own bounds plus that halo instead of the whole layer, and it is
 * why the edges here read the edge pixels repeated rather than transparency.
 */

interface Pixels {
  out: HTMLCanvasElement;
  c: CanvasRenderingContext2D;
  img: ImageData;
  d: Uint8ClampedArray;
}

function pixels(src: HTMLCanvasElement): Pixels {
  const out = newReadableCanvas(src.width, src.height);
  const c = ctx2d(out);
  c.drawImage(src, 0, 0);
  const img = c.getImageData(0, 0, out.width, out.height);
  return { out, c, img, d: img.data };
}

function done(p: Pixels): HTMLCanvasElement {
  p.c.putImageData(p.img, 0, 0);
  return p.out;
}

function luma(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/**
 * Box blur, exact: a running sum along each row, then down each column, so a
 * pixel costs the same at radius 1 and radius 100.
 *
 * Everything is summed premultiplied, so a transparent pixel adds its weight
 * and nothing else and the picture never bleeds towards the colour of nothing.
 */
const boxBlur: Filter = {
  id: 'box-blur',
  pure: true,
  label: 'Box Blur',
  group: 'Blur',
  halo: (v) => Math.round(num(v, 'radius', 4)) + 1,
  params: [{ kind: 'range', key: 'radius', label: 'Radius', min: 1, max: 100, default: 4, unit: ' px' }],
  apply(src, v) {
    const r = Math.max(1, Math.round(num(v, 'radius', 4)));
    const w = src.width, h = src.height;
    const p = pixels(src);
    const d = p.d;
    const sum = new Float32Array(w * h * 4);
    const countsX = new Uint16Array(w), countsY = new Uint16Array(h);
    for (let x = 0; x < w; x++) countsX[x] = Math.min(w - 1, x + r) - Math.max(0, x - r) + 1;
    for (let y = 0; y < h; y++) countsY[y] = Math.min(h - 1, y + r) - Math.max(0, y - r) + 1;
    for (let y = 0; y < h; y++) {
      const row = y * w * 4;
      let sr = 0, sg = 0, sb = 0, sa = 0;
      const add = (x: number): void => {
        const i = row + x * 4;
        const a = d[i + 3]! / 255;
        sr += d[i]! * a; sg += d[i + 1]! * a; sb += d[i + 2]! * a; sa += a;
      };
      const drop = (x: number): void => {
        const i = row + x * 4;
        const a = d[i + 3]! / 255;
        sr -= d[i]! * a; sg -= d[i + 1]! * a; sb -= d[i + 2]! * a; sa -= a;
      };
      for (let x = 0; x <= Math.min(w - 1, r); x++) add(x);
      for (let x = 0; x < w; x++) {
        if (x > 0) { if (x + r < w) add(x + r); if (x - r - 1 >= 0) drop(x - r - 1); }
        const o = row + x * 4;
        sum[o] = sr; sum[o + 1] = sg; sum[o + 2] = sb; sum[o + 3] = sa;
      }
    }
    for (let x = 0; x < w; x++) {
      let sr = 0, sg = 0, sb = 0, sa = 0;
      const add = (y: number): void => {
        const o = (y * w + x) * 4;
        sr += sum[o]!; sg += sum[o + 1]!; sb += sum[o + 2]!; sa += sum[o + 3]!;
      };
      const drop = (y: number): void => {
        const o = (y * w + x) * 4;
        sr -= sum[o]!; sg -= sum[o + 1]!; sb -= sum[o + 2]!; sa -= sum[o + 3]!;
      };
      for (let y = 0; y <= Math.min(h - 1, r); y++) add(y);
      for (let y = 0; y < h; y++) {
        if (y > 0) { if (y + r < h) add(y + r); if (y - r - 1 >= 0) drop(y - r - 1); }
        const i = (y * w + x) * 4;
        const n = countsX[x]! * countsY[y]!;
        const a = sa / n;
        d[i + 3] = clamp(Math.round(a * 255), 0, 255);
        if (a > 1 / 512) {
          d[i] = clamp(Math.round(sr / n / a), 0, 255);
          d[i + 1] = clamp(Math.round(sg / n / a), 0, 255);
          d[i + 2] = clamp(Math.round(sb / n / a), 0, 255);
        } else {
          d[i] = 0; d[i + 1] = 0; d[i + 2] = 0;
        }
      }
    }
    return done(p);
  },
};

/**
 * Surface blur: a bilateral filter that averages only what is within
 * `threshold` of the centre, so flat areas smooth out and an edge stays put.
 *
 * Row pass then column pass. A true 2-D bilateral is not separable, so this is
 * a close cousin rather than the same operation, chosen because a square
 * window at radius 100 reads 40 000 samples a pixel; beyond ten taps a side the
 * samples thin out for the same reason.
 */
const surfaceBlur: Filter = {
  id: 'surface-blur',
  pure: true,
  label: 'Surface Blur',
  group: 'Blur',
  halo: (v) => Math.round(num(v, 'radius', 5)) + 2,
  params: [
    { kind: 'range', key: 'radius', label: 'Radius', min: 1, max: 100, default: 5, unit: ' px' },
    { kind: 'range', key: 'threshold', label: 'Threshold', min: 2, max: 255, default: 15 },
  ],
  apply(src, v) {
    const r = Math.max(1, Math.round(num(v, 'radius', 5)));
    const t = Math.max(1, num(v, 'threshold', 15));
    const step = Math.max(1, Math.round(r / 10));
    const w = src.width, h = src.height;
    const p = pixels(src);
    const d = p.d;
    const mid = new Float32Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const cl = luma(d[i]!, d[i + 1]!, d[i + 2]!);
        let sr = 0, sg = 0, sb = 0, aa = 0, sw = 0;
        const start = -Math.floor(r / step) * step;
        for (let dx = start; dx <= r; dx += step) {
          const j = (y * w + Math.min(w - 1, Math.max(0, x + dx))) * 4;
          const a = d[j + 3]! / 255;
          if (a <= 0) continue;
          const wgt = 1 - Math.min(1, Math.abs(luma(d[j]!, d[j + 1]!, d[j + 2]!) - cl) / t);
          if (wgt <= 0) continue;
          const aw = wgt * a;
          sr += d[j]! * aw; sg += d[j + 1]! * aw; sb += d[j + 2]! * aw;
          aa += aw; sw += wgt;
        }
        if (sw > 0) {
          mid[i] = sr / aa; mid[i + 1] = sg / aa; mid[i + 2] = sb / aa; mid[i + 3] = aa / sw;
        }
      }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const cl = luma(mid[i]!, mid[i + 1]!, mid[i + 2]!);
        let sr = 0, sg = 0, sb = 0, aa = 0, sw = 0;
        const start = -Math.floor(r / step) * step;
        for (let dy = start; dy <= r; dy += step) {
          const j = (Math.min(h - 1, Math.max(0, y + dy)) * w + x) * 4;
          const a = mid[j + 3]!;
          if (a <= 0) continue;
          const wgt = 1 - Math.min(1, Math.abs(luma(mid[j]!, mid[j + 1]!, mid[j + 2]!) - cl) / t);
          if (wgt <= 0) continue;
          const aw = wgt * a;
          sr += mid[j]! * aw; sg += mid[j + 1]! * aw; sb += mid[j + 2]! * aw;
          aa += aw; sw += wgt;
        }
        if (sw > 0) {
          d[i] = clamp(Math.round(sr / aa), 0, 255);
          d[i + 1] = clamp(Math.round(sg / aa), 0, 255);
          d[i + 2] = clamp(Math.round(sb / aa), 0, 255);
          d[i + 3] = clamp(Math.round((aa / sw) * 255), 0, 255);
        } else {
          d[i] = 0; d[i + 1] = 0; d[i + 2] = 0; d[i + 3] = 0;
        }
      }
    }
    return done(p);
  },
};

/** How many places the lens iris reads: a sparse disc, so one apply stays a second. */
const TAPS = 48;

/**
 * Lens blur: the picture convolved with the shape of the aperture, so a bright
 * speck becomes a disc (or a polygon, with `blades`) instead of a smudge.
 *
 * The iris is scanned once, outside the pixel loop: the same offsets for every
 * pixel is what keeps the result independent of position, and therefore
 * tileable. `highlights` lifts bright samples before they are averaged and
 * leaves them lifted, which is what makes a bokeh disc read as light.
 */
const lensBlur: Filter = {
  id: 'lens-blur',
  pure: true,
  label: 'Lens Blur',
  group: 'Blur',
  halo: (v) => Math.ceil(num(v, 'radius', 15)) + 2,
  params: [
    { kind: 'range', key: 'radius', label: 'Radius', min: 0, max: 100, default: 15, unit: ' px' },
    { kind: 'range', key: 'blades', label: 'Blades', min: 3, max: 8, default: 6 },
    { kind: 'range', key: 'rotation', label: 'Rotation', min: -180, max: 180, default: 0, unit: '°' },
    { kind: 'range', key: 'highlights', label: 'Specular highlights', min: 0, max: 100, default: 0, unit: '%' },
  ],
  apply(src, v) {
    const radius = Math.max(0, num(v, 'radius', 15));
    const p = pixels(src);
    const d = p.d;
    if (radius < 0.5) return done(p);
    const w = src.width, h = src.height;
    const blades = Math.max(3, Math.round(num(v, 'blades', 6)));
    const rot = (num(v, 'rotation', 0) * Math.PI) / 180;
    const hl = (clamp(num(v, 'highlights', 0), 0, 100) / 100) * 2;
    const dxs = new Float32Array(TAPS), dys = new Float32Array(TAPS);
    const sector = (Math.PI * 2) / blades;
    for (let k = 0; k < TAPS; k++) {
      // Golden-angle spiral: even coverage of the disc without a per-pixel table.
      const a = (k + 0.5) * 2.39996323 + rot;
      const rr = Math.sqrt((k + 0.5) / TAPS) * radius;
      const rel = ((a % sector) + sector) % sector - sector / 2;
      const iris = Math.cos(sector / 2) / Math.cos(rel);
      dxs[k] = Math.cos(a) * rr * iris;
      dys[k] = Math.sin(a) * rr * iris;
    }
    const out = new Uint8ClampedArray(d.length);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sr = 0, sg = 0, sb = 0, sa = 0, weightedAlpha = 0;
        for (let k = 0; k < TAPS; k++) {
          const xx = Math.min(w - 1, Math.max(0, Math.round(x + dxs[k]!)));
          const yy = Math.min(h - 1, Math.max(0, Math.round(y + dys[k]!)));
          const i = (yy * w + xx) * 4;
          const a = d[i + 3]! / 255;
          if (a <= 0) continue;
          const l = luma(d[i]!, d[i + 1]!, d[i + 2]!) / 255;
          const wgt = 1 + hl * l * l;
          sr += d[i]! * a * wgt; sg += d[i + 1]! * a * wgt; sb += d[i + 2]! * a * wgt;
          weightedAlpha += a * wgt;
          sa += a;
        }
        const o = (y * w + x) * 4;
        if (sa <= 0) {
          out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 0;
          continue;
        }
        out[o] = clamp(Math.round(sr / weightedAlpha), 0, 255);
        out[o + 1] = clamp(Math.round(sg / weightedAlpha), 0, 255);
        out[o + 2] = clamp(Math.round(sb / weightedAlpha), 0, 255);
        out[o + 3] = clamp(Math.round((sa / TAPS) * 255), 0, 255);
      }
    }
    d.set(out);
    return done(p);
  },
};

export function registerBlurKitFilters(): void {
  for (const f of [boxBlur, surfaceBlur, lensBlur]) registerFilter(f);
}
