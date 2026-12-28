import { sortLine, sortVertical } from './scanlines';
import { clamp, ctx2d, hexToRgb, newCanvas, newReadableCanvas } from '../core/canvas';
import { registerFilter } from './registry';
import { bool, num, str, type Filter } from './types';
import { CURVE_LINE, curveTable } from '../core/curve';

/*
 * The second batch of filters: the Photoshop staples (levels, hue/saturation,
 * unsharp mask, motion blur, emboss…) plus a few that suit the lossy look.
 *
 * Two ways of doing the work, chosen per filter. Anything that is a sum of
 * shifted or scaled copies of the image (motion and zoom blur, bloom, ripple)
 * is drawn with the canvas itself, which runs on the GPU. Anything per pixel
 * reads the pixels once, works on the typed array, and writes them once.
 */

interface Pixels {
  out: HTMLCanvasElement;
  c: CanvasRenderingContext2D;
  img: ImageData;
  d: Uint8ClampedArray;
}

export function pixels(src: HTMLCanvasElement): Pixels {
  const out = newReadableCanvas(src.width, src.height);
  const c = ctx2d(out);
  c.drawImage(src, 0, 0);
  const img = c.getImageData(0, 0, out.width, out.height);
  return { out, c, img, d: img.data };
}

export function done(p: Pixels): HTMLCanvasElement {
  p.c.putImageData(p.img, 0, 0);
  return p.out;
}

type Tables = [Uint8Array, Uint8Array, Uint8Array];
let asked: { src: HTMLCanvasElement; tables: Tables[] } | null = null;
/**
 * The tables a filter applies, when that is all it does; null for any other.
 * The GPU needs only the tables: running a filter over a 256-pixel ramp to get
 * them took three canvases and two readbacks for each adjustment layer.
 */
export function filterTables(f: Filter, values: Parameters<Filter['apply']>[1]): Tables | null {
  const src = askedCanvas ??= newReadableCanvas(1, 1), ask = asked = { src, tables: [] as Tables[] };
  try { return f.apply(src, values) === src && ask.tables.length === 1 ? ask.tables[0]! : null; }
  catch { return null; } finally { asked = null; }
}
let askedCanvas: HTMLCanvasElement | null = null;

/** Apply one lookup table per channel. Alpha is left alone. */
export function lut(src: HTMLCanvasElement, r: Uint8Array, g: Uint8Array = r, b: Uint8Array = r): HTMLCanvasElement {
  if (asked?.src === src) { asked.tables.push([r, g, b]); return src; }
  const p = pixels(src);
  const d = p.d;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = r[d[i]!]!;
    d[i + 1] = g[d[i + 1]!]!;
    d[i + 2] = b[d[i + 2]!]!;
  }
  return done(p);
}

export function table(fn: (v: number) => number): Uint8Array {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) t[i] = clamp(Math.round(fn(i)), 0, 255);
  return t;
}

export function luma(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/** The same image blurred by the native filter, which is far faster than any loop here. */
export function blurred(src: HTMLCanvasElement, radius: number): Uint8ClampedArray {
  const b = newCanvas(src.width, src.height);
  const c = ctx2d(b);
  c.filter = `blur(${radius}px)`;
  c.drawImage(src, 0, 0);
  return c.getImageData(0, 0, b.width, b.height).data;
}

// ------------------------------------------------------------------ adjust

const levels: Filter = {
  id: 'levels-io',
  pure: true,
  label: 'Levels',
  group: 'Adjust',
  halo: () => 0,
  params: [
    { kind: 'range', key: 'inBlack', label: 'Input black', min: 0, max: 253, default: 0 },
    { kind: 'range', key: 'gamma', label: 'Gamma', min: 0.1, max: 9.99, step: 0.01, default: 1 },
    { kind: 'range', key: 'inWhite', label: 'Input white', min: 2, max: 255, default: 255 },
    { kind: 'range', key: 'outBlack', label: 'Output black', min: 0, max: 255, default: 0 },
    { kind: 'range', key: 'outWhite', label: 'Output white', min: 0, max: 255, default: 255 },
  ],
  apply(src, v) {
    const lo = num(v, 'inBlack', 0);
    const hi = Math.max(lo + 1, num(v, 'inWhite', 255));
    const g = 1 / Math.max(0.01, num(v, 'gamma', 1));
    const ob = num(v, 'outBlack', 0);
    const ow = num(v, 'outWhite', 255);
    return lut(src, table((x) => ob + (ow - ob) * Math.pow(clamp((x - lo) / (hi - lo), 0, 1), g)));
  },
};

export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h / 6, s, l];
}

function hue2rgb(p: number, q: number, t: number): number {
  if (t < 0) t += 1;
  if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
  return p;
}

export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s <= 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue2rgb(p, q, h + 1 / 3), hue2rgb(p, q, h), hue2rgb(p, q, h - 1 / 3)];
}

const hueSat: Filter = {
  id: 'hue-saturation',
  pure: true,
  label: 'Hue / Saturation',
  group: 'Adjust',
  halo: () => 0,
  params: [
    { kind: 'range', key: 'hue', label: 'Hue', min: -180, max: 180, default: 0, unit: '°' },
    { kind: 'range', key: 'sat', label: 'Saturation', min: -100, max: 100, default: 0 },
    { kind: 'range', key: 'light', label: 'Lightness', min: -100, max: 100, default: 0 },
    { kind: 'toggle', key: 'colorize', label: 'Colorize', default: false },
  ],
  apply(src, v) {
    const dh = num(v, 'hue', 0) / 360;
    const ds = num(v, 'sat', 0) / 100;
    const dl = num(v, 'light', 0) / 100;
    const colorize = bool(v, 'colorize');
    const p = pixels(src);
    const d = p.d;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] === 0) continue;
      let [h, s, l] = rgbToHsl(d[i]! / 255, d[i + 1]! / 255, d[i + 2]! / 255);
      if (colorize) {
        h = ((dh % 1) + 1) % 1;
        s = clamp(0.25 + ds * 0.75, 0, 1);
      } else {
        h = (((h + dh) % 1) + 1) % 1;
        s = ds >= 0 ? s + (1 - s) * ds * s : s * (1 + ds);
      }
      l = dl >= 0 ? l + (1 - l) * dl : l * (1 + dl);
      const [r, g, b] = hslToRgb(h, clamp(s, 0, 1), clamp(l, 0, 1));
      d[i] = r * 255;
      d[i + 1] = g * 255;
      d[i + 2] = b * 255;
    }
    return done(p);
  },
};

const posterize: Filter = {
  id: 'posterize',
  pure: true,
  label: 'Posterize',
  group: 'Adjust',
  halo: () => 0,
  params: [{ kind: 'range', key: 'levels', label: 'Levels', min: 2, max: 32, default: 4 }],
  apply(src, v) {
    const n = Math.max(2, Math.round(num(v, 'levels', 4)));
    return lut(src, table((x) => Math.round(Math.floor((x / 256) * n) * (255 / (n - 1)))));
  },
};

const threshold: Filter = {
  id: 'threshold',
  pure: true,
  label: 'Threshold',
  group: 'Adjust',
  halo: () => 0,
  params: [{ kind: 'range', key: 'level', label: 'Level', min: 1, max: 255, default: 128 }],
  apply(src, v) {
    const t = num(v, 'level', 128);
    const p = pixels(src);
    const d = p.d;
    for (let i = 0; i < d.length; i += 4) {
      const o = luma(d[i]!, d[i + 1]!, d[i + 2]!) >= t ? 255 : 0;
      d[i] = o; d[i + 1] = o; d[i + 2] = o;
    }
    return done(p);
  },
};

const invert: Filter = {
  id: 'invert',
  pure: true,
  label: 'Invert',
  group: 'Adjust',
  halo: () => 0,
  params: [],
  apply(src) {
    return lut(src, table((x) => 255 - x));
  },
};

const gradientMap: Filter = {
  id: 'gradient-map',
  pure: true,
  label: 'Gradient map',
  group: 'Adjust',
  halo: () => 0,
  params: [
    { kind: 'color', key: 'from', label: 'Shadows', default: '#1a0f3a' },
    { kind: 'color', key: 'to', label: 'Highlights', default: '#ffd27a' },
    { kind: 'range', key: 'mix', label: 'Amount', min: 0, max: 100, default: 100, unit: '%' },
  ],
  apply(src, v) {
    const a = hexToRgb(str(v, 'from', '#000000'));
    const b = hexToRgb(str(v, 'to', '#ffffff'));
    const m = num(v, 'mix', 100) / 100;
    const p = pixels(src);
    const d = p.d;
    for (let i = 0; i < d.length; i += 4) {
      const t = luma(d[i]!, d[i + 1]!, d[i + 2]!) / 255;
      for (let ch = 0; ch < 3; ch++) {
        const mapped = a[ch]! + (b[ch]! - a[ch]!) * t;
        d[i + ch] = d[i + ch]! + (mapped - d[i + ch]!) * m;
      }
    }
    return done(p);
  },
};

// ----------------------------------------------------------------- sharpen

const unsharp: Filter = {
  id: 'unsharp',
  pure: true,
  label: 'Unsharp mask',
  group: 'Sharpen',
  halo: (v) => num(v, 'radius', 1.5) * 3 + 1,
  params: [
    { kind: 'range', key: 'amount', label: 'Amount', min: 1, max: 500, default: 100, unit: '%' },
    { kind: 'range', key: 'radius', label: 'Radius', min: 0.1, max: 50, step: 0.1, default: 1.5, unit: ' px' },
    { kind: 'range', key: 'threshold', label: 'Threshold', min: 0, max: 255, default: 0 },
  ],
  apply(src, v) {
    const amount = num(v, 'amount', 100) / 100;
    const t = num(v, 'threshold', 0);
    const bl = blurred(src, num(v, 'radius', 1.5));
    const p = pixels(src);
    const d = p.d;
    for (let i = 0; i < d.length; i += 4) {
      for (let ch = 0; ch < 3; ch++) {
        const diff = d[i + ch]! - bl[i + ch]!;
        if (Math.abs(diff) >= t) d[i + ch] = d[i + ch]! + diff * amount;
      }
    }
    return done(p);
  },
};

const highPass: Filter = {
  id: 'high-pass',
  pure: true,
  label: 'High pass',
  group: 'Sharpen',
  halo: (v) => num(v, 'radius', 6) * 3 + 1,
  params: [{ kind: 'range', key: 'radius', label: 'Radius', min: 0.5, max: 100, step: 0.5, default: 6, unit: ' px' }],
  apply(src, v) {
    const bl = blurred(src, num(v, 'radius', 6));
    const p = pixels(src);
    const d = p.d;
    for (let i = 0; i < d.length; i += 4) {
      for (let ch = 0; ch < 3; ch++) d[i + ch] = 128 + d[i + ch]! - bl[i + ch]!;
    }
    return done(p);
  },
};

// -------------------------------------------------------------------- blur

/**
 * Average `n` transformed copies on the GPU: drawing copy k at alpha 1/k over
 * the running result keeps it the mean of everything drawn so far.
 */
function average(src: HTMLCanvasElement, n: number, place: (c: CanvasRenderingContext2D, t: number) => void): HTMLCanvasElement {
  const out = newCanvas(src.width, src.height);
  const c = ctx2d(out);
  for (let k = 0; k < n; k++) {
    c.save();
    c.globalAlpha = 1 / (k + 1);
    place(c, n === 1 ? 0.5 : k / (n - 1));
    c.drawImage(src, 0, 0);
    c.restore();
  }
  return out;
}

const motionBlur: Filter = {
  id: 'motion-blur',
  pure: true,
  label: 'Motion blur',
  group: 'Blur',
  halo: (v) => num(v, 'distance', 20) + 1,
  params: [
    { kind: 'range', key: 'angle', label: 'Angle', min: -90, max: 90, default: 0, unit: '°' },
    { kind: 'range', key: 'distance', label: 'Distance', min: 1, max: 300, default: 20, unit: ' px' },
  ],
  apply(src, v) {
    const dist = num(v, 'distance', 20);
    const a = (num(v, 'angle', 0) * Math.PI) / 180;
    const n = Math.max(2, Math.min(96, Math.ceil(dist)));
    return average(src, n, (c, t) => c.translate(Math.cos(a) * dist * (t - 0.5), -Math.sin(a) * dist * (t - 0.5)));
  },
};

const zoomBlur: Filter = {
  id: 'zoom-blur',
  // Per-tile path not byte-identical even with whole columns: 1400-21078 channels differ,
  // max 3-42 (positional-filters-parity-regression ?report=1, 26 Oct). Still refused.
  tileUnproven: true,
  label: 'Zoom blur',
  group: 'Blur',
  params: [
    { kind: 'range', key: 'amount', label: 'Amount', min: 1, max: 100, default: 20, unit: '%' },
    { kind: 'range', key: 'cx', label: 'Centre X', min: 0, max: 100, default: 50, unit: '%' },
    { kind: 'range', key: 'cy', label: 'Centre Y', min: 0, max: 100, default: 50, unit: '%' },
  ],
  apply(src, v) {
    const amount = num(v, 'amount', 20) / 100;
    const cx = (num(v, 'cx', 50) / 100) * src.width;
    const cy = (num(v, 'cy', 50) / 100) * src.height;
    const reachPx = amount * Math.hypot(src.width, src.height) / 2;
    const n = Math.max(2, Math.min(64, Math.ceil(reachPx / 2)));
    return average(src, n, (c, t) => {
      const s = 1 + amount * t;
      c.translate(cx, cy);
      c.scale(s, s);
      c.translate(-cx, -cy);
    });
  },
  rasterBands: 'vertical',
  tileHalo: (v,w,h) => Math.ceil(num(v, 'amount', 20) / (100 + num(v, 'amount', 20)) * Math.max(w,h)) + 2,
  applyAt(src, v, originX, originY, layerW, layerH) {
    const amount = num(v, 'amount', 20) / 100;
    const cx = (num(v, 'cx', 50) / 100) * layerW;
    const cy = (num(v, 'cy', 50) / 100) * layerH;
    const reachPx = amount * Math.hypot(layerW, layerH) / 2;
    const n = Math.max(2, Math.min(64, Math.ceil(reachPx / 2)));
    const out = newCanvas(src.width,src.height), c=ctx2d(out);
    for(let k=0;k<n;k++) {
      const t=k/(n-1), scale=1+amount*t;
      c.globalAlpha=1/(k+1);
      c.drawImage(src, -originX, -originY, layerW, layerH,
        cx-scale*cx-originX, cy-scale*cy-originY, layerW*scale, layerH*scale);
    }
    return out;
  },

};

/**
 * Median per channel with Huang's sliding histogram: each step along a row
 * adds a column and drops one, so the cost per pixel grows with the radius,
 * not its square.
 */
const median: Filter = {
  id: 'median',
  pure: true,
  label: 'Median (despeckle)',
  group: 'Blur',
  halo: (v) => num(v, 'radius', 2) + 1,
  params: [{ kind: 'range', key: 'radius', label: 'Radius', min: 1, max: 10, default: 2, unit: ' px' }],
  apply(src, v) {
    const r = Math.max(1, Math.round(num(v, 'radius', 2)));
    const p = pixels(src);
    const w = p.out.width;
    const h = p.out.height;
    const s = new Uint8ClampedArray(p.d);
    const d = p.d;
    const hist = new Int32Array(256);
    for (let ch = 0; ch < 3; ch++) {
      for (let y = 0; y < h; y++) {
        hist.fill(0);
        const y0 = Math.max(0, y - r);
        const y1 = Math.min(h - 1, y + r);
        let count = 0;
        // `m` is the tracked median and `lt` how many samples sit below it,
        // kept current as samples come and go.
        let m = 0;
        let lt = 0;
        const addCol = (x: number, sign: number): void => {
          for (let yy = y0; yy <= y1; yy++) {
            const val = s[(yy * w + x) * 4 + ch]!;
            hist[val]! += sign;
            if (val < m) lt += sign;
          }
          count += sign * (y1 - y0 + 1);
        };
        for (let x = 0; x <= Math.min(w - 1, r); x++) addCol(x, 1);
        for (let x = 0; x < w; x++) {
          if (x > 0) {
            if (x + r < w) addCol(x + r, 1);
            if (x - r - 1 >= 0) addCol(x - r - 1, -1);
          }
          const half = count >> 1;
          while (lt > half && m > 0) { m--; lt -= hist[m]!; }
          while (lt + hist[m]! <= half && m < 255) { lt += hist[m]!; m++; }
          d[(y * w + x) * 4 + ch] = m;
        }
      }
    }
    return done(p);
  },
};

// ----------------------------------------------------------------- stylize

const emboss: Filter = {
  id: 'emboss',
  pure: true,
  label: 'Emboss',
  group: 'Stylize',
  halo: (v) => num(v, 'height', 3) + 2,
  params: [
    { kind: 'range', key: 'angle', label: 'Angle', min: -180, max: 180, default: 135, unit: '°' },
    { kind: 'range', key: 'height', label: 'Height', min: 1, max: 10, default: 3, unit: ' px' },
    { kind: 'range', key: 'amount', label: 'Amount', min: 1, max: 500, default: 100, unit: '%' },
    { kind: 'toggle', key: 'color', label: 'Keep colour', default: false },
  ],
  apply(src, v) {
    const a = (num(v, 'angle', 135) * Math.PI) / 180;
    const hgt = num(v, 'height', 3);
    const amount = num(v, 'amount', 100) / 100;
    const keep = bool(v, 'color');
    const dx = Math.round(Math.cos(a) * hgt);
    const dy = Math.round(-Math.sin(a) * hgt);
    const p = pixels(src);
    const w = p.out.width;
    const h = p.out.height;
    const s = new Uint8ClampedArray(p.d);
    const d = p.d;
    const at = (x: number, y: number): number => {
      const i = (clamp(y, 0, h - 1) * w + clamp(x, 0, w - 1)) * 4;
      return luma(s[i]!, s[i + 1]!, s[i + 2]!);
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const e = (at(x + dx, y + dy) - at(x - dx, y - dy)) * amount;
        if (keep) {
          d[i] = s[i]! + e; d[i + 1] = s[i + 1]! + e; d[i + 2] = s[i + 2]! + e;
        } else {
          const g = 128 + e;
          d[i] = g; d[i + 1] = g; d[i + 2] = g;
        }
      }
    }
    return done(p);
  },
};

const findEdges: Filter = {
  id: 'find-edges',
  pure: true,
  label: 'Find edges',
  group: 'Stylize',
  halo: () => 2,
  params: [
    { kind: 'range', key: 'strength', label: 'Strength', min: 10, max: 400, default: 100, unit: '%' },
    { kind: 'toggle', key: 'dark', label: 'Glowing edges', default: false },
  ],
  apply(src, v) {
    const k = num(v, 'strength', 100) / 100;
    const dark = bool(v, 'dark');
    const p = pixels(src);
    const w = p.out.width;
    const h = p.out.height;
    const s = new Uint8ClampedArray(p.d);
    const d = p.d;
    for (let y = 0; y < h; y++) {
      const ym = Math.max(0, y - 1) * w;
      const y0 = y * w;
      const yp = Math.min(h - 1, y + 1) * w;
      for (let x = 0; x < w; x++) {
        const xm = Math.max(0, x - 1);
        const xp = Math.min(w - 1, x + 1);
        const i = (y0 + x) * 4;
        for (let ch = 0; ch < 3; ch++) {
          const g = (o: number): number => s[o * 4 + ch]!;
          const gx = g(ym + xp) + 2 * g(y0 + xp) + g(yp + xp) - g(ym + xm) - 2 * g(y0 + xm) - g(yp + xm);
          const gy = g(yp + xm) + 2 * g(yp + x) + g(yp + xp) - g(ym + xm) - 2 * g(ym + x) - g(ym + xp);
          const m = Math.sqrt(gx * gx + gy * gy) * 0.25 * k;
          d[i + ch] = dark ? m : 255 - m;
        }
      }
    }
    return done(p);
  },
};

const halftone: Filter = {
  id: 'halftone',
  // Per-tile path not byte-identical even with whole rows: the dots' antialiasing follows
  // the strip's clip (12 channels, max 8 at cell 21 / 17 degrees). Still refused.
  tileUnproven: true,
  label: 'Halftone',
  group: 'Stylize',
  params: [
    { kind: 'range', key: 'cell', label: 'Cell size', min: 3, max: 60, default: 8, unit: ' px' },
    { kind: 'range', key: 'angle', label: 'Screen angle', min: 0, max: 90, default: 45, unit: '°' },
    {
      kind: 'choice', key: 'mode', label: 'Dots', default: 'mono', options: [
        { value: 'mono', label: 'Black on white' }, { value: 'color', label: 'Coloured' },
      ],
    },
  ],
  rasterBands: 'horizontal',
  tileHalo: (v) => Math.ceil(Math.max(3, num(v, 'cell', 8)) * 6 + 4),
  apply(src, v) {
    const cell = Math.max(3, num(v, 'cell', 8));
    const a = (num(v, 'angle', 45) * Math.PI) / 180;
    const color = str(v, 'mode', 'mono') === 'color';
    const w = src.width;
    const h = src.height;
    const sample = blurred(src, cell / 2);
    const out = newCanvas(w, h);
    const c = ctx2d(out);
    c.fillStyle = '#ffffff';
    c.fillRect(0, 0, w, h);
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    // Walk the rotated grid over a square big enough to cover the image.
    const R = Math.hypot(w, h) / 2;
    const cx = w / 2;
    const cy = h / 2;
    const n = Math.ceil(R / cell);
    for (let j = -n; j <= n; j++) {
      for (let i = -n; i <= n; i++) {
        const u = i * cell;
        const t = j * cell;
        const x = cx + u * cos - t * sin;
        const y = cy + u * sin + t * cos;
        if (x < -cell || y < -cell || x > w + cell || y > h + cell) continue;
        const k = (clamp(Math.round(y), 0, h - 1) * w + clamp(Math.round(x), 0, w - 1)) * 4;
        const al = sample[k + 3]! / 255;
        if (al <= 0) continue;
        const dark = 1 - luma(sample[k]!, sample[k + 1]!, sample[k + 2]!) / 255;
        const rad = Math.sqrt(color ? 1 - dark * 0.15 : dark) * cell * 0.71 * (color ? 1 : al);
        if (rad < 0.3) continue;
        c.fillStyle = color ? `rgba(${sample[k]},${sample[k + 1]},${sample[k + 2]},${al})` : '#000000';
        c.beginPath();
        c.arc(x, y, rad, 0, Math.PI * 2);
        c.fill();
      }
    }
    // Keep the layer's own silhouette.
    c.globalCompositeOperation = 'destination-in';
    c.drawImage(src, 0, 0);
    return out;
  },
  applyAt(src, v, originX, originY, layerW, layerH) {
    const cell = Math.max(3, num(v, 'cell', 8));
    const a = (num(v, 'angle', 45) * Math.PI) / 180;
    const color = str(v, 'mode', 'mono') === 'color';
    const w = src.width;
    const h = src.height;
    const sample = blurred(src, cell / 2);
    const out = newCanvas(w, h);
    const c = ctx2d(out);
    c.fillStyle = '#ffffff';
    c.fillRect(0, 0, w, h);
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    // Walk the rotated grid over a square big enough to cover the image.
    const R = Math.hypot(layerW, layerH) / 2;
    const cx = layerW / 2;
    const cy = layerH / 2;
    const n = Math.ceil(R / cell);
    for (let j = -n; j <= n; j++) {
      for (let i = -n; i <= n; i++) {
        const u = i * cell;
        const t = j * cell;
        const x = cx + u * cos - t * sin;
        const y = cy + u * sin + t * cos;
        if (x < -cell || y < -cell || x > layerW + cell || y > layerH + cell) continue;
        if (x < originX - cell || x > originX + w + cell || y < originY - cell || y > originY + h + cell) continue;
        const k = (clamp(Math.round(y) - originY, 0, h - 1) * w + clamp(Math.round(x) - originX, 0, w - 1)) * 4;
        const al = sample[k + 3]! / 255;
        if (al <= 0) continue;
        const dark = 1 - luma(sample[k]!, sample[k + 1]!, sample[k + 2]!) / 255;
        const rad = Math.sqrt(color ? 1 - dark * 0.15 : dark) * cell * 0.71 * (color ? 1 : al);
        if (rad < 0.3) continue;
        c.fillStyle = color ? `rgba(${sample[k]},${sample[k + 1]},${sample[k + 2]},${al})` : '#000000';
        const dot = new Path2D();
        dot.arc(x, y, rad, 0, Math.PI * 2);
        c.save(); c.translate(-originX, -originY);
        c.fill(dot); c.restore();
      }
    }
    // Keep the layer's own silhouette.
    c.globalCompositeOperation = 'destination-in';
    c.drawImage(src, 0, 0);
    return out;
  },
};

const bloom: Filter = {
  id: 'bloom',
  pure: true,
  label: 'Bloom',
  group: 'Stylize',
  halo: (v) => num(v, 'radius', 24) * 3 + 1,
  params: [
    { kind: 'range', key: 'threshold', label: 'Threshold', min: 0, max: 255, default: 180 },
    { kind: 'range', key: 'radius', label: 'Radius', min: 1, max: 120, default: 24, unit: ' px' },
    { kind: 'range', key: 'intensity', label: 'Intensity', min: 0, max: 300, default: 100, unit: '%' },
  ],
  apply(src, v) {
    const t = num(v, 'threshold', 180);
    const bright = pixels(src);
    const d = bright.d;
    for (let i = 0; i < d.length; i += 4) {
      const l = luma(d[i]!, d[i + 1]!, d[i + 2]!);
      const k = l <= t ? 0 : (l - t) / Math.max(1, 255 - t);
      d[i] = d[i]! * k; d[i + 1] = d[i + 1]! * k; d[i + 2] = d[i + 2]! * k;
    }
    done(bright);
    const glow = newCanvas(src.width, src.height);
    const g = ctx2d(glow);
    g.filter = `blur(${num(v, 'radius', 24)}px)`;
    g.drawImage(bright.out, 0, 0);
    const out = newCanvas(src.width, src.height);
    const c = ctx2d(out);
    c.drawImage(src, 0, 0);
    c.globalCompositeOperation = 'lighter';
    let rest = num(v, 'intensity', 100) / 100;
    while (rest > 0) {
      c.globalAlpha = Math.min(1, rest);
      c.drawImage(glow, 0, 0);
      rest -= 1;
    }
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'destination-in';
    c.drawImage(src, 0, 0);
    return out;
  },
};

const vignette: Filter = {
  id: 'vignette',
  label: 'Vignette',
  group: 'Optical',
  params: [
    { kind: 'range', key: 'amount', label: 'Amount', min: 0, max: 100, default: 60, unit: '%' },
    { kind: 'range', key: 'size', label: 'Size', min: 10, max: 150, default: 70, unit: '%' },
    { kind: 'range', key: 'soft', label: 'Softness', min: 1, max: 100, default: 60, unit: '%' },
    { kind: 'color', key: 'color', label: 'Colour', default: '#000000' },
  ],
  rasterBands: 'vertical',
  apply(src, v) {
    const out = newCanvas(src.width, src.height);
    const c = ctx2d(out);
    c.drawImage(src, 0, 0);
    const w = src.width;
    const h = src.height;
    const R = Math.hypot(w, h) / 2;
    const outer = R * (num(v, 'size', 70) / 100);
    const inner = outer * (1 - num(v, 'soft', 60) / 100);
    const [r, g, b] = hexToRgb(str(v, 'color', '#000000'));
    const grad = c.createRadialGradient(w / 2, h / 2, inner, w / 2, h / 2, Math.max(inner + 1, outer));
    grad.addColorStop(0, `rgba(${r},${g},${b},0)`);
    grad.addColorStop(1, `rgba(${r},${g},${b},${num(v, 'amount', 60) / 100})`);
    c.globalCompositeOperation = 'source-atop';
    c.fillStyle = grad;
    c.fillRect(0, 0, w, h);
    return out;
  },
  applyAt(src, v, originX, originY, layerW, layerH) {
    const out = newCanvas(src.width, src.height);
    const c = ctx2d(out);
    c.drawImage(src, 0, 0);
    const w = layerW;
    const h = layerH;
    const R = Math.hypot(w, h) / 2;
    const outer = R * (num(v, 'size', 70) / 100);
    const inner = outer * (1 - num(v, 'soft', 60) / 100);
    const [r, g, b] = hexToRgb(str(v, 'color', '#000000'));
    const grad = c.createRadialGradient(w / 2 - originX, h / 2 - originY, inner, w / 2 - originX, h / 2 - originY, Math.max(inner + 1, outer));
    grad.addColorStop(0, `rgba(${r},${g},${b},0)`);
    grad.addColorStop(1, `rgba(${r},${g},${b},${num(v, 'amount', 60) / 100})`);
    c.globalCompositeOperation = 'source-atop';
    c.fillStyle = grad;
    c.fillRect(0, 0, src.width, src.height);
    return out;
  },
};

// ------------------------------------------------------------------ distort

const ripple: Filter = {
  id: 'ripple',
  tilePure: true,
  tileHalo: (v) => Math.max(num(v, 'ampX', 8), num(v, 'ampY', 0)) + 2,
  label: 'Wave',
  group: 'Distort',
  params: [
    { kind: 'range', key: 'ampX', label: 'Horizontal amplitude', min: 0, max: 100, default: 8, unit: ' px' },
    { kind: 'range', key: 'ampY', label: 'Vertical amplitude', min: 0, max: 100, default: 0, unit: ' px' },
    { kind: 'range', key: 'wave', label: 'Wavelength', min: 4, max: 600, default: 80, unit: ' px' },
    { kind: 'range', key: 'phase', label: 'Phase', min: 0, max: 360, default: 0, unit: '°' },
  ],
  apply(src, v) { return this.applyAt!(src, v, 0, 0, src.width, src.height); },
  applyAt(src, v, originX, originY) {
    const ax = num(v, 'ampX', 8);
    const ay = num(v, 'ampY', 0);
    const k = (Math.PI * 2) / Math.max(1, num(v, 'wave', 80));
    const ph = (num(v, 'phase', 0) * Math.PI) / 180;
    const w = src.width;
    const h = src.height;
    // One strip per row, then one per column: displacement as drawImage calls.
    let cur: HTMLCanvasElement = src;
    if (ax > 0) {
      const o = newCanvas(w, h);
      const c = ctx2d(o);
      for (let y = 0; y < h; y++) c.drawImage(cur, 0, y, w, 1, Math.sin((y + originY) * k + ph) * ax, y, w, 1);
      cur = o;
    }
    if (ay > 0) {
      const o = newCanvas(w, h);
      const c = ctx2d(o);
      for (let x = 0; x < w; x++) c.drawImage(cur, x, 0, 1, h, x, Math.sin((x + originX) * k + ph) * ay, 1, h);
      cur = o;
    }
    if (cur === src) {
      const o = newCanvas(w, h);
      ctx2d(o).drawImage(src, 0, 0);
      cur = o;
    }
    return cur;
  },
};

/**
 * Sort runs of pixels by brightness: the datamosh look. A run is a stretch of
 * pixels whose brightness sits between the two thresholds.
 */
const pixelSort: Filter = {
  scanline: sortLine,
  scanlineVertical: sortVertical,
  id: 'pixel-sort',
  label: 'Pixel sort',
  group: 'Damage',
  params: [
    { kind: 'range', key: 'low', label: 'Low threshold', min: 0, max: 255, default: 60 },
    { kind: 'range', key: 'high', label: 'High threshold', min: 0, max: 255, default: 220 },
    {
      kind: 'choice', key: 'dir', label: 'Direction', default: 'h', options: [
        { value: 'h', label: 'Horizontal' }, { value: 'v', label: 'Vertical' },
      ],
    },
    { kind: 'toggle', key: 'reverse', label: 'Dark first', default: false },
  ],
  apply(src, v) {
    const lo = num(v, 'low', 60);
    const hi = num(v, 'high', 220);
    const vertical = str(v, 'dir', 'h') === 'v';
    const rev = bool(v, 'reverse');
    const p = pixels(src);
    const w = p.out.width;
    const h = p.out.height;
    const d = p.d;
    const u32 = new Uint32Array(d.buffer, d.byteOffset, d.length >> 2);
    const lines = vertical ? w : h;
    const len = vertical ? h : w;
    const idx = (line: number, i: number): number => (vertical ? i * w + line : line * w + i);
    const run: number[] = [];
    const keys: number[] = [];
    const flush = (line: number, end: number): void => {
      if (run.length > 1) {
        const order = run.map((_, k) => k).sort((a, b) => (rev ? keys[b]! - keys[a]! : keys[a]! - keys[b]!));
        const vals = order.map((k) => run[k]!);
        const start = end - run.length;
        for (let k = 0; k < vals.length; k++) u32[idx(line, start + k)] = vals[k]!;
      }
      run.length = 0;
      keys.length = 0;
    };
    for (let line = 0; line < lines; line++) {
      for (let i = 0; i < len; i++) {
        const j = idx(line, i);
        const o = j * 4;
        const l = luma(d[o]!, d[o + 1]!, d[o + 2]!);
        if (l >= lo && l <= hi && d[o + 3]! > 0) {
          run.push(u32[j]!);
          keys.push(l);
        } else {
          flush(line, i);
        }
      }
      flush(line, len);
    }
    return done(p);
  },
};

/**
 * Curves: the RGB curve runs first, then each channel's own, as Photoshop
 * does. Both are tables of 256, so the pair composes into one table per
 * channel and the pixel loop stays a single lookup.
 */
const curves: Filter = {
  id: 'curves',
  pure: true,
  label: 'Curves',
  group: 'Adjust',
  halo: () => 0,
  params: [
    { kind: 'curve', key: 'rgb', label: 'RGB', default: CURVE_LINE },
    { kind: 'curve', key: 'red', label: 'Red', default: CURVE_LINE },
    { kind: 'curve', key: 'green', label: 'Green', default: CURVE_LINE },
    { kind: 'curve', key: 'blue', label: 'Blue', default: CURVE_LINE },
  ],
  apply(src, values) {
    const master = curveTable(str(values, 'rgb', CURVE_LINE));
    const channel = (key: string): Uint8Array => {
      const own = curveTable(str(values, key, CURVE_LINE));
      const out = new Uint8Array(256);
      for (let i = 0; i < 256; i++) out[i] = own[master[i]!]!;
      return out;
    };
    return lut(src, channel('red'), channel('green'), channel('blue'));
  },
};

export function registerExtraFilters(): void {
  for (const f of [
    levels, curves, hueSat, posterize, threshold, invert, gradientMap,
    unsharp, highPass,
    motionBlur, zoomBlur, median,
    emboss, findEdges, halftone, bloom,
    vignette, ripple, pixelSort,
  ]) {
    registerFilter(f);
  }
}
