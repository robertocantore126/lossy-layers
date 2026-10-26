import { tapeLine } from './scanlines';
import { clamp, ctx2d, newReadableCanvas } from '../core/canvas';
import type { ParamValues } from '../core/types';
import { registerFilter } from './registry';
import { num, type Filter } from './types';
import { registerExtraFilters } from './extra';

/** Callers read the result back or re-upload it, so it lives in CPU memory. */
function sameSize(src: HTMLCanvasElement): { out: HTMLCanvasElement; c: CanvasRenderingContext2D } {
  const out = newReadableCanvas(src.width, src.height);
  return { out, c: ctx2d(out) };
}

/** Splits the colour channels sideways, the way a cheap lens fringes an edge. */
const chromatic: Filter = {
  id: 'chromatic',
  pure: true,
  label: 'Chromatic aberration',
  group: 'Optical',
  halo: (v) => num(v, 'shift', 6) + 1,
  params: [
    { kind: 'range', key: 'shift', label: 'Shift', min: 0, max: 40, default: 6, unit: ' px' },
    { kind: 'range', key: 'angle', label: 'Angle', min: 0, max: 360, default: 0, unit: '°' },
  ],
  apply(src, values) {
    const shift = num(values, 'shift', 6);
    const rad = (num(values, 'angle', 0) * Math.PI) / 180;
    const dx = Math.cos(rad) * shift;
    const dy = Math.sin(rad) * shift;
    const { out, c } = sameSize(src);

    // Draw the same image three times, each time keeping one channel.
    const passes: [number, number, string][] = [
      [dx, dy, 'rgb(255,0,0)'],
      [0, 0, 'rgb(0,255,0)'],
      [-dx, -dy, 'rgb(0,0,255)'],
    ];
    for (const [ox, oy, keep] of passes) {
      const tmp = newReadableCanvas(src.width, src.height);
      const t = ctx2d(tmp);
      t.drawImage(src, ox, oy);
      t.globalCompositeOperation = 'multiply';
      t.fillStyle = keep;
      t.fillRect(0, 0, tmp.width, tmp.height);
      // Restore the alpha the multiply just flattened.
      t.globalCompositeOperation = 'destination-in';
      t.drawImage(src, ox, oy);

      c.globalCompositeOperation = 'lighter';
      c.drawImage(tmp, 0, 0);
    }
    return out;
  },
};

/** Horizontal slice displacement: the classic torn-signal look. */
const glitch: Filter = {
  id: 'glitch',
  // Per-tile path written in the interrupted pass, parity with the canvas path not proven:
  // measured tile/canvas differences are recorded in docs/handoff-log.md. Still refused.
  tileUnproven: true,
  label: 'Slice glitch',
  group: 'Damage',
  params: [
    { kind: 'range', key: 'slices', label: 'Slices', min: 1, max: 60, default: 14 },
    { kind: 'range', key: 'amount', label: 'Displacement', min: 0, max: 200, default: 40, unit: ' px' },
    { kind: 'range', key: 'seed', label: 'Seed', min: 0, max: 999, default: 7 },
  ],
  apply(src, values) {
    const slices = Math.max(1, Math.round(num(values, 'slices', 14)));
    const amount = num(values, 'amount', 40);
    let seed = num(values, 'seed', 7) + 1;
    const rand = (): number => {
      // Small deterministic PRNG so the same seed gives the same tear.
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    const { out, c } = sameSize(src);
    const h = src.height / slices;
    for (let i = 0; i < slices; i++) {
      const y = i * h;
      const dx = (rand() * 2 - 1) * amount;
      c.drawImage(src, 0, y, src.width, h, dx, y, src.width, h);
      // Wrap the slice so no gap is left at the edge.
      c.drawImage(src, 0, y, src.width, h, dx + (dx > 0 ? -src.width : src.width), y, src.width, h);
    }
    return out;
  },
  rasterBands: 'horizontal',
  tileHalo: () => 2,
  applyAt(src, values, originX, originY, layerW, layerH) {
    const slices = Math.max(1, Math.round(num(values, 'slices', 14)));
    const amount = num(values, 'amount', 40);
    let seed = num(values, 'seed', 7) + 1;
    const rand = (): number => {
      // Small deterministic PRNG so the same seed gives the same tear.
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    const { out, c } = sameSize(src);
    const h = layerH / slices;
    for (let i = 0; i < slices; i++) {
      const y = i * h;
      const dx = (rand() * 2 - 1) * amount;
      c.drawImage(src, -originX, y-originY, layerW, h, dx-originX, y-originY, layerW, h);
      // Wrap the slice so no gap is left at the edge.
      c.drawImage(src, -originX, y-originY, layerW, h, dx + (dx > 0 ? -layerW : layerW)-originX, y-originY, layerW, h);
    }
    return out;
  },
};

/** Ordered dithering on a 4x4 Bayer matrix, then a hard colour-depth cut. */
const dither: Filter = {
  tilePure: true,
  id: 'dither',
  label: 'Ordered dither',
  group: 'Damage',
  params: [
    { kind: 'range', key: 'levels', label: 'Levels per channel', min: 2, max: 16, default: 4 },
    { kind: 'range', key: 'strength', label: 'Strength', min: 0, max: 100, default: 100, unit: '%' },
  ],
  apply(src, values) { return this.applyAt!(src, values, 0, 0, src.width, src.height); },
  applyAt(src, values, originX, originY) {
    const levels = Math.max(2, Math.round(num(values, 'levels', 4)));
    const strength = num(values, 'strength', 100) / 100;
    const { out, c } = sameSize(src);
    c.drawImage(src, 0, 0);
    const img = c.getImageData(0, 0, out.width, out.height);
    const d = img.data;

    const bayer = [
      0, 8, 2, 10,
      12, 4, 14, 6,
      3, 11, 1, 9,
      15, 7, 13, 5,
    ];
    const step = 255 / (levels - 1);

    for (let y = 0; y < out.height; y++) {
      for (let x = 0; x < out.width; x++) {
        const i = (y * out.width + x) * 4;
        const threshold = ((bayer[((y + originY) % 4) * 4 + ((x + originX) % 4)]! + 0.5) / 16 - 0.5) * step * strength;
        for (let ch = 0; ch < 3; ch++) {
          const v = d[i + ch]! + threshold;
          d[i + ch] = clamp(Math.round(v / step) * step, 0, 255);
        }
      }
    }
    c.putImageData(img, 0, 0);
    return out;
  },
};

/** Darkened lines across the image, like an interlaced display. */
const scanlines: Filter = {
  tilePure: true,
  id: 'scanlines',
  label: 'Scanlines',
  group: 'Optical',
  params: [
    { kind: 'range', key: 'gap', label: 'Line spacing', min: 2, max: 24, default: 4, unit: ' px' },
    { kind: 'range', key: 'strength', label: 'Darkness', min: 0, max: 100, default: 45, unit: '%' },
  ],
  apply(src, values) { return this.applyAt!(src, values, 0, 0, src.width, src.height); },
  applyAt(src, values, _originX, originY) {
    const gap = Math.max(2, Math.round(num(values, 'gap', 4)));
    const strength = num(values, 'strength', 45) / 100;
    const { out, c } = sameSize(src);
    c.drawImage(src, 0, 0);
    c.save();
    c.globalCompositeOperation = 'source-atop';
    c.fillStyle = `rgba(0,0,0,${strength})`;
    for (let y = -((originY % gap + gap) % gap); y < out.height; y += gap) {
      c.fillRect(0, y, out.width, Math.max(1, Math.floor(gap / 2)));
    }
    c.restore();
    return out;
  },
};

/** Per-pixel noise, monochrome or coloured. */
const noise: Filter = {
  id: 'noise',
  label: 'Noise',
  group: 'Damage',
  halo: () => 0,
  params: [
    { kind: 'range', key: 'amount', label: 'Amount', min: 0, max: 100, default: 18, unit: '%' },
    { kind: 'toggle', key: 'colored', label: 'Coloured', default: false },
  ],
  apply(src, values) {
    const amount = (num(values, 'amount', 18) / 100) * 255;
    const colored = values['colored'] === true;
    const { out, c } = sameSize(src);
    c.drawImage(src, 0, 0);
    const img = c.getImageData(0, 0, out.width, out.height);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      if (colored) {
        d[i] = clamp(d[i]! + (Math.random() - 0.5) * amount, 0, 255);
        d[i + 1] = clamp(d[i + 1]! + (Math.random() - 0.5) * amount, 0, 255);
        d[i + 2] = clamp(d[i + 2]! + (Math.random() - 0.5) * amount, 0, 255);
      } else {
        const n = (Math.random() - 0.5) * amount;
        d[i] = clamp(d[i]! + n, 0, 255);
        d[i + 1] = clamp(d[i + 1]! + n, 0, 255);
        d[i + 2] = clamp(d[i + 2]! + n, 0, 255);
      }
    }
    c.putImageData(img, 0, 0);
    return out;
  },
};

/** Brightness, contrast and saturation in one pass, via the native filter. */
const levels: Filter = {
  id: 'levels',
  pure: true,
  label: 'Brightness and contrast',
  group: 'Adjust',
  halo: () => 0,
  params: [
    { kind: 'range', key: 'brightness', label: 'Brightness', min: 0, max: 300, default: 100, unit: '%' },
    { kind: 'range', key: 'contrast', label: 'Contrast', min: 0, max: 300, default: 100, unit: '%' },
    { kind: 'range', key: 'saturate', label: 'Saturation', min: 0, max: 300, default: 100, unit: '%' },
    { kind: 'range', key: 'hue', label: 'Hue shift', min: 0, max: 360, default: 0, unit: '°' },
  ],
  apply(src, values: ParamValues) {
    const { out, c } = sameSize(src);
    c.filter = [
      `brightness(${num(values, 'brightness', 100)}%)`,
      `contrast(${num(values, 'contrast', 100)}%)`,
      `saturate(${num(values, 'saturate', 100)}%)`,
      `hue-rotate(${num(values, 'hue', 0)}deg)`,
    ].join(' ');
    c.drawImage(src, 0, 0);
    return out;
  },
};

/** Gaussian blur, again through the native filter so it stays fast. */
const blur: Filter = {
  id: 'blur',
  pure: true,
  label: 'Gaussian Blur',
  group: 'Blur',
  halo: (v) => num(v, 'radius', 3) * 3 + 1,
  params: [{ kind: 'range', key: 'radius', label: 'Radius', min: 0, max: 60, step: 0.5, default: 3, unit: ' px' }],
  apply(src, values) {
    const { out, c } = sameSize(src);
    c.filter = `blur(${num(values, 'radius', 3)}px)`;
    c.drawImage(src, 0, 0);
    return out;
  },
};

/** Snap the image to a coarse grid of blocks. */
const pixelate: Filter = {
  id: 'pixelate',
  // Per-tile path written in the interrupted pass, parity with the canvas path not proven:
  // measured tile/canvas differences are recorded in docs/handoff-log.md. Still refused.
  tileUnproven: true,
  label: 'Pixelate',
  group: 'Damage',
  params: [{ kind: 'range', key: 'block', label: 'Block size', min: 2, max: 64, default: 8, unit: ' px' }],
  apply(src, values) {
    const block = Math.max(2, Math.round(num(values, 'block', 8)));
    const w = Math.max(1, Math.round(src.width / block));
    const h = Math.max(1, Math.round(src.height / block));
    const small = newReadableCanvas(w, h);
    const sc = ctx2d(small);
    sc.imageSmoothingEnabled = true;
    sc.drawImage(src, 0, 0, w, h);

    const { out, c } = sameSize(src);
    c.imageSmoothingEnabled = false;
    c.drawImage(small, 0, 0, out.width, out.height);
    return out;
  },
  rasterBands: 'horizontal',
  tileHalo: (v) => Math.max(2, Math.round(num(v, 'block', 8))) * 2 + 2,
  applyAt(src, values, originX, originY, layerW, layerH) {
    const block = Math.max(2, Math.round(num(values, 'block', 8)));
    const w = Math.max(1, Math.round(layerW / block)), h = Math.max(1, Math.round(layerH / block));
    const left = Math.max(0, Math.floor(originX * w / layerW)), top = Math.max(0, Math.floor(originY * h / layerH));
    const right = Math.min(w, Math.ceil((originX + src.width) * w / layerW)), bottom = Math.min(h, Math.ceil((originY + src.height) * h / layerH));
    const small = newReadableCanvas(right-left, bottom-top), sc = ctx2d(small);
    sc.imageSmoothingEnabled = true;
    sc.setTransform(w/layerW, 0, 0, h/layerH, -left, -top);
    sc.drawImage(src, originX, originY);
    const { out, c } = sameSize(src); c.imageSmoothingEnabled = false;
    c.setTransform(layerW/w, 0, 0, layerH/h, -originX, -originY);
    c.drawImage(small, left, top);
    return out;
  },

};

/**
 * Seconds of picture in one PAL line.
 *
 * Treating the image width as one active line is what lets a cutoff be
 * quoted in kHz at all. The filter itself only ever works in cycles per
 * sample; the hertz are for our benefit, not its. It does mean a wider image
 * smears further in pixels at the same setting, which is exactly what a
 * fixed analogue bandwidth does to a more finely sampled signal.
 */
const PAL_ACTIVE_LINE = 52e-6;

/**
 * A two-pole state variable lowpass, run along `row` in place.
 *
 * This is the topology-preserving form rather than the classic Chamberlin
 * one. Same two poles, same 12 dB per octave, same resonance control, but
 * Chamberlin comes apart as the cutoff climbs and this does not, so the
 * cutoff stays where it was put across the whole range.
 *
 * Each extra pass is another two poles, which is the steeper rolloff that
 * gives tape its boxy detail. Cascading also drags the corner down a little,
 * so a steeper setting reads as darker as well as blunter.
 *
 * The state starts settled on the first sample rather than at zero. From
 * zero the filter spends the start of every line charging up, and the image
 * gets a dark bar down its left edge.
 */
function svfLowpass(row: Float32Array, g: number, k: number, passes: number): void {
  const a1 = 1 / (1 + g * (g + k));
  const a2 = g * a1;
  const a3 = g * a2;
  for (let p = 0; p < passes; p++) {
    let ic1 = 0;
    let ic2 = row[0]!;
    for (let i = 0; i < row.length; i++) {
      const v3 = row[i]! - ic2;
      const v1 = a1 * ic1 + a2 * v3;
      const v2 = ic2 + a2 * ic1 + a3 * v3;
      ic1 = 2 * v1 - ic1;
      ic2 = 2 * v2 - ic2;
      row[i] = v2;
    }
  }
}

/**
 * Bandlimits each scanline the way a tape head does.
 *
 * Video is recorded as brightness and colour on separate carriers, and the
 * colour one is far narrower, which is why tape holds edges but lets colour
 * run past them. So the line is split into luma and chroma, each gets its
 * own lowpass, and they are put back together.
 *
 * The filter only runs left to right, never back again. A tape is played in
 * one direction and the smear trails the edge that caused it; a symmetric
 * blur would lose the single most recognisable part of the look.
 */
const vhs: Filter = {
  scanline: tapeLine,
  id: 'vhs',
  // Per-tile path written in the interrupted pass, parity with the canvas path not proven:
  // measured tile/canvas differences are recorded in docs/handoff-log.md. Still refused.
  tileUnproven: true,
  label: 'Tape bandwidth',
  group: 'Damage',
  params: [
    { kind: 'range', key: 'luma', label: 'Luma', min: 100, max: 4000, step: 25, default: 1200, unit: ' kHz' },
    { kind: 'range', key: 'chroma', label: 'Chroma', min: 20, max: 1500, step: 10, default: 200, unit: ' kHz' },
    { kind: 'range', key: 'q', label: 'Resonance', min: 0.5, max: 4, step: 0.01, default: 0.71 },
    { kind: 'range', key: 'stages', label: 'Rolloff', min: 1, max: 4, default: 1, unit: ' × 12 dB/oct' },
  ],
  apply(src, values) {
    const lumaHz = num(values, 'luma', 1200) * 1000;
    const chromaHz = num(values, 'chroma', 200) * 1000;
    const k = 1 / Math.max(0.1, num(values, 'q', 0.71));
    const passes = Math.max(1, Math.round(num(values, 'stages', 1)));

    const { out, c } = sameSize(src);
    c.drawImage(src, 0, 0);
    const w = out.width;
    const h = out.height;
    const img = c.getImageData(0, 0, w, h);
    const d = img.data;

    const rate = w / PAL_ACTIVE_LINE;
    const gain = (hz: number): number => Math.tan(Math.PI * clamp(hz / rate, 1e-5, 0.49));
    const gLuma = gain(lumaHz);
    const gChroma = gain(chromaHz);

    const y = new Float32Array(w);
    const u = new Float32Array(w);
    const v = new Float32Array(w);
    const a = new Float32Array(w);

    for (let row = 0; row < h; row++) {
      const base = row * w * 4;
      for (let x = 0; x < w; x++) {
        const i = base + x * 4;
        // Premultiplied, or a hole in the layer smears black across the line.
        const al = d[i + 3]! / 255;
        const r = d[i]! * al;
        const g = d[i + 1]! * al;
        const b = d[i + 2]! * al;
        y[x] = 0.299 * r + 0.587 * g + 0.114 * b;
        u[x] = -0.14713 * r - 0.28886 * g + 0.436 * b;
        v[x] = 0.615 * r - 0.51499 * g - 0.10001 * b;
        a[x] = al;
      }

      svfLowpass(y, gLuma, k, passes);
      svfLowpass(u, gChroma, k, passes);
      svfLowpass(v, gChroma, k, passes);
      // Alpha rides with the luma, so a cut edge softens like the picture does.
      svfLowpass(a, gLuma, k, passes);

      for (let x = 0; x < w; x++) {
        const i = base + x * 4;
        const al = clamp(a[x]!, 0, 1);
        if (al < 1 / 512) {
          d[i] = 0; d[i + 1] = 0; d[i + 2] = 0; d[i + 3] = 0;
          continue;
        }
        const yy = y[x]!;
        const uu = u[x]!;
        const vv = v[x]!;
        d[i] = clamp((yy + 1.13983 * vv) / al, 0, 255);
        d[i + 1] = clamp((yy - 0.39465 * uu - 0.58060 * vv) / al, 0, 255);
        d[i + 2] = clamp((yy + 2.03211 * uu) / al, 0, 255);
        d[i + 3] = Math.round(al * 255);
      }
    }
    c.putImageData(img, 0, 0);
    return out;
  },
};

export function registerBuiltinFilters(): void {
  for (const f of [levels, blur, chromatic, scanlines, glitch, dither, noise, pixelate, vhs]) {
    registerFilter(f);
  }
  registerExtraFilters();
}
