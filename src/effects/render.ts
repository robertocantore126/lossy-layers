import { ctx2d, hexToRgb, newCanvas } from '../core/canvas';
import { blur, signedDistance, tent, type Grid } from './maps';
import type { BevelFx, LayerStyle } from './style';

/** One effect surface, drawn with its own blend mode. */
export interface FxDraw {
  canvas: HTMLCanvasElement;
  blend: GlobalCompositeOperation;
  alpha: number;
}

/**
 * A styled layer, ready to composite.
 *
 * Everything shares one padded frame in the layer's own pixel space, whose
 * top-left sits at (`ox`, `oy`) frame pixels from the layer canvas origin.
 * A frame pixel is `res` layer pixels: 1 normally, more for a draft rendered
 * at reduced resolution while a slider is being dragged.
 *
 * `below` goes under the layer against the backdrop. `inner` is drawn over the
 * layer's own pixels (each already clipped to its shape) to make the body,
 * which is what the layer's blend mode and opacity apply to. `above` is the
 * part of an outer bevel or emboss that lies outside the shape.
 *
 * The body is assembled by the caller rather than here so a live stroke can be
 * shown through the previous effects without recomputing them every frame.
 */
export interface StyledLayer {
  ox: number;
  oy: number;
  width: number;
  height: number;
  res: number;
  below: FxDraw[];
  inner: FxDraw[];
  above: FxDraw[];
}

/** Size of the body canvas, in layer pixels: always full resolution. */
export function bodySize(s: StyledLayer): { w: number; h: number } {
  return { w: Math.ceil(s.width * s.res), h: Math.ceil(s.height * s.res) };
}

/**
 * The layer's body: its pixels at fill opacity with the interior effects over
 * them, drawn into `out`, which the caller has sized to `bodySize`.
 */
export function assembleBody(out: HTMLCanvasElement, pixels: HTMLCanvasElement, s: StyledLayer, fillOpacity: number): void {
  const c = ctx2d(out);
  c.save();
  c.clearRect(0, 0, out.width, out.height);
  c.globalAlpha = fillOpacity;
  c.globalCompositeOperation = 'source-over';
  c.drawImage(pixels, -s.ox * s.res, -s.oy * s.res);
  for (const fx of s.inner) {
    c.globalCompositeOperation = fx.blend;
    c.globalAlpha = fx.alpha;
    c.drawImage(fx.canvas, 0, 0, s.width * s.res, s.height * s.res);
  }
  c.restore();
}

/** How far past the shape an effect, or a blur feeding one, can reach, in document pixels. */
export function styleReach(s: LayerStyle): number {
  return reach(s);
}

function reach(s: LayerStyle): number {
  let r = 0;
  const d = s.dropShadow;
  if (d.enabled) r = Math.max(r, d.distance + d.size);
  if (s.outerGlow.enabled) r = Math.max(r, s.outerGlow.size);
  if (s.stroke.enabled && s.stroke.position !== 'inside') r = Math.max(r, s.stroke.size);
  const b = s.bevel;
  if (b.enabled) r = Math.max(r, b.size + b.soften);
  // Interior effects blur the outside of the shape inward, and a blur reads
  // past the frame edge as empty, so the frame has to hold their reach too.
  const is = s.innerShadow;
  if (is.enabled) r = Math.max(r, is.distance + is.size);
  if (s.innerGlow.enabled) r = Math.max(r, s.innerGlow.size);
  return r;
}

/** The bounding box of everything not fully transparent, or null if nothing is. */
function contentBounds(a: Uint8ClampedArray, w: number, h: number): { x0: number; y0: number; x1: number; y1: number } | null {
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y++) {
    const o = y * w * 4 + 3;
    let first = -1;
    for (let x = 0; x < w; x++) {
      if (a[o + x * 4]! !== 0) {
        first = x;
        break;
      }
    }
    if (first < 0) continue;
    let last = first;
    for (let x = w - 1; x > first; x--) {
      if (a[o + x * 4]! !== 0) {
        last = x;
        break;
      }
    }
    if (first < x0) x0 = first;
    if (last > x1) x1 = last;
    if (y < y0) y0 = y;
    y1 = y;
  }
  return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

/** An alpha map painted in one colour, as a canvas. */
function paint(map: Float32Array, g: Grid, color: string): HTMLCanvasElement {
  const [r, gg, b] = hexToRgb(color);
  const c = newCanvas(g.w, g.h);
  const x = ctx2d(c);
  const img = x.createImageData(g.w, g.h);
  const d = img.data;
  for (let i = 0, j = 0; i < map.length; i++, j += 4) {
    const v = map[i]!;
    if (v <= 0) continue;
    d[j] = r;
    d[j + 1] = gg;
    d[j + 2] = b;
    d[j + 3] = v >= 1 ? 255 : v * 255 + 0.5;
  }
  x.putImageData(img, 0, 0);
  return c;
}

// ------------------------------------------------- GPU-side alpha operations
//
// Shadows and glows are blurs of the shape, and the canvas does a Gaussian
// blur on the GPU in a few milliseconds where a loop over a float map takes a
// hundred or more. Their precision is the canvas's 8 bits, as in Photoshop.

/** `src` blurred (σ in frame pixels) and moved, as a new canvas. */
function blurredCopy(src: HTMLCanvasElement, g: Grid, sigma: number, dx = 0, dy = 0): HTMLCanvasElement {
  const c = newCanvas(g.w, g.h);
  const x = ctx2d(c);
  if (sigma >= 0.3) x.filter = `blur(${sigma}px)`;
  x.drawImage(src, Math.round(dx), Math.round(dy));
  return c;
}

/** Photoshop's spread and choke: raise alpha so the soft edge moves outward. */
function spreadAlpha(c: HTMLCanvasElement, percent: number): void {
  const s = Math.min(0.99, Math.max(0, percent / 100));
  if (s <= 0) return;
  const k = 1 / (1 - s);
  const x = ctx2d(c);
  const img = x.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  for (let i = 3; i < d.length; i += 4) d[i] = d[i]! * k;
  x.putImageData(img, 0, 0);
}

/** Recolour in place, keeping alpha. */
function tint(c: HTMLCanvasElement, color: string): void {
  const x = ctx2d(c);
  x.save();
  x.globalCompositeOperation = 'source-in';
  x.fillStyle = color;
  x.fillRect(0, 0, c.width, c.height);
  x.restore();
}

function composite(c: HTMLCanvasElement, src: HTMLCanvasElement, op: GlobalCompositeOperation, dx = 0, dy = 0): void {
  const x = ctx2d(c);
  x.save();
  x.globalCompositeOperation = op;
  x.drawImage(src, Math.round(dx), Math.round(dy));
  x.restore();
}

/** Everything outside the shape (moved by dx, dy), opaque. */
function hole(shape: HTMLCanvasElement, g: Grid, dx = 0, dy = 0): HTMLCanvasElement {
  const c = newCanvas(g.w, g.h);
  const x = ctx2d(c);
  x.fillStyle = '#ffffff';
  x.fillRect(0, 0, g.w, g.h);
  composite(c, shape, 'destination-out', dx, dy);
  return c;
}

/** Where the light is, as the screen offset a shadow is cast along. */
function castOffset(angleDeg: number, distance: number): [number, number] {
  const a = (angleDeg * Math.PI) / 180;
  return [-Math.cos(a) * distance, Math.sin(a) * distance];
}

/**
 * Bevel highlight and shadow maps.
 *
 * The shape becomes a height field (blurred for Smooth, a ramp of the exact
 * edge distance for Chisel), its gradient becomes a surface normal, and the
 * normal is lit from the bevel's angle and altitude. Wherever the surface faces
 * the light more than flat ground does is highlight, less is shadow, which is
 * the construction the Photoshop dialog describes and the one PhotoCraft uses.
 *
 * This stays on float maps: an 8-bit height field terraces the shading.
 */
function bevelMaps(
  alpha: Float32Array,
  g: Grid,
  b: BevelFx,
  k: number,
  sd: () => Float32Array,
): { inner: [Float32Array, Float32Array] | null; outer: [Float32Array, Float32Array] | null } {
  const size = Math.max(1, b.size * k);
  const emboss = b.style === 'emboss' || b.style === 'pillow';
  const width = emboss ? size / 2 : size;
  const smooth = b.technique === 'smooth';
  const sign = b.direction === 'up' ? 1 : -1;
  const depth = (b.depth / 100) * (smooth ? width : size) * sign;

  let hmap: Float32Array;
  if (smooth) {
    hmap = new Float32Array(alpha);
    tent(hmap, g, width);
  } else {
    const dist = sd();
    hmap = new Float32Array(alpha.length);
    for (let i = 0; i < hmap.length; i++) {
      const din = Math.max(0, -dist[i]!);
      const dout = Math.max(0, dist[i]!);
      if (b.style === 'outer') hmap[i] = 1 - Math.min(1, dout / size);
      else if (emboss) hmap[i] = din > 0 ? 0.5 + 0.5 * Math.min(1, din / width) : 0.5 - 0.5 * Math.min(1, dout / width);
      else hmap[i] = Math.min(1, din / size);
    }
  }
  if (b.soften >= 1) blur(hmap, g, b.soften * k);

  const a = (b.angle * Math.PI) / 180;
  const e = (Math.max(0, Math.min(90, b.altitude)) * Math.PI) / 180;
  const lx = Math.cos(a) * Math.cos(e);
  const ly = -Math.sin(a) * Math.cos(e);
  const lz = Math.sin(e);
  const { w, h } = g;

  const shade = (dep: number, outer: boolean): [Float32Array, Float32Array] => {
    const hi = new Float32Array(alpha.length);
    const sh = new Float32Array(alpha.length);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const region = outer ? (alpha[i]! < 0.999 && hmap[i]! > 1e-5 ? 1 - alpha[i]! : 0) : alpha[i]!;
        if (region <= 0) continue;
        const gx = (hmap[i + 1]! - hmap[i - 1]!) * 0.5 * dep;
        const gy = (hmap[i + w]! - hmap[i - w]!) * 0.5 * dep;
        const s = (-gx * lx - gy * ly + lz) / Math.sqrt(gx * gx + gy * gy + 1);
        const q = s - lz;
        if (q > 0) hi[i] = Math.min(1, q / Math.max(1e-3, 1 - lz)) * region;
        else sh[i] = Math.min(1, -q / Math.max(1e-3, lz)) * region;
      }
    }
    return [hi, sh];
  };

  switch (b.style) {
    case 'inner':
      return { inner: shade(depth, false), outer: null };
    case 'outer':
      return { inner: null, outer: shade(depth, true) };
    default:
      return { inner: shade(depth, false), outer: shade(b.style === 'pillow' ? -depth : depth, true) };
  }
}

/**
 * Render a layer's style.
 *
 * `pixels` is the layer's final look (mask applied, live stroke included),
 * `scale` the layer's placement scale: style sizes are document pixels, so
 * they are divided by it to work in the layer's own grid. A frame larger than
 * `maxPixels` is rendered at reduced resolution, which is what keeps a slider
 * drag on a big layer interactive. Returns null when the layer is empty, since
 * an effect of nothing is nothing.
 */
export function renderStyle(
  pixels: HTMLCanvasElement,
  style: LayerStyle,
  scale: number,
  maxPixels = Infinity,
): StyledLayer | null {
  const sw = pixels.width;
  const shh = pixels.height;
  const src = ctx2d(pixels).getImageData(0, 0, sw, shh).data;
  const bounds = contentBounds(src, sw, shh);
  if (!bounds) return null;

  // The frame in layer pixels, then the resolution it is rendered at.
  const pad = Math.ceil(reach(style) / Math.max(1e-3, scale)) + 3;
  const lx0 = bounds.x0 - pad;
  const ly0 = bounds.y0 - pad;
  const lw = bounds.x1 - bounds.x0 + pad * 2;
  const lh = bounds.y1 - bounds.y0 + pad * 2;
  const res = Math.max(1, Math.sqrt((lw * lh) / maxPixels));
  const g: Grid = { w: Math.ceil(lw / res), h: Math.ceil(lh / res) };
  // Frame pixels per document pixel.
  const k = 1 / (Math.max(1e-3, scale) * res);

  // The shape, framed: the layer's pixels cut to the frame (and scaled to it).
  const shape = newCanvas(g.w, g.h);
  {
    const x = ctx2d(shape);
    x.imageSmoothingQuality = 'high';
    x.drawImage(pixels, lx0, ly0, lw, lh, 0, 0, g.w, g.h);
  }
  const ox = lx0 / res;
  const oy = ly0 / res;

  let alphaCache: Float32Array | null = null;
  const alpha = (): Float32Array => {
    if (alphaCache) return alphaCache;
    const d = ctx2d(shape).getImageData(0, 0, g.w, g.h).data;
    const a = new Float32Array(g.w * g.h);
    for (let i = 0, j = 3; i < a.length; i++, j += 4) a[i] = d[j]! / 255;
    return (alphaCache = a);
  };
  let sdCache: Float32Array | null = null;
  const sd = (): Float32Array => (sdCache ??= signedDistance(alpha(), g));
  const sigma = (size: number): number => (size * k) / 3;

  const below: FxDraw[] = [];
  const inner: FxDraw[] = [];
  const above: FxDraw[] = [];

  // ---- under the layer: drop shadow, then outer glow over it
  const ds = style.dropShadow;
  if (ds.enabled) {
    const [dx, dy] = castOffset(ds.angle, ds.distance * k);
    const c = blurredCopy(shape, g, sigma(ds.size), dx, dy);
    spreadAlpha(c, ds.spread);
    tint(c, ds.color);
    // Layer knocks out drop shadow: none of it shows through the layer itself.
    composite(c, shape, 'destination-out');
    below.push({ canvas: c, blend: ds.blend, alpha: ds.opacity });
  }
  const og = style.outerGlow;
  if (og.enabled) {
    const c = blurredCopy(shape, g, sigma(og.size));
    spreadAlpha(c, og.spread);
    tint(c, og.color);
    below.push({ canvas: c, blend: og.blend, alpha: og.opacity });
  }

  // ---- interior effects, bottom first, each clipped to the shape
  const go = style.gradientOverlay;
  if (go.enabled) {
    const c = newCanvas(g.w, g.h);
    const x = ctx2d(c);
    const bw = (bounds.x1 - bounds.x0) / res;
    const bh = (bounds.y1 - bounds.y0) / res;
    const cx = pad / res + bw / 2;
    const cy = pad / res + bh / 2;
    const sc = Math.max(0.01, go.scale / 100);
    let grad: CanvasGradient;
    if (go.style === 'radial') {
      grad = x.createRadialGradient(cx, cy, 0, cx, cy, (Math.hypot(bw, bh) / 2) * sc);
    } else {
      const a = (go.angle * Math.PI) / 180;
      const ux = Math.cos(a);
      const uy = -Math.sin(a);
      const half = ((Math.abs(bw * ux) + Math.abs(bh * uy)) / 2) * sc;
      grad = x.createLinearGradient(cx - ux * half, cy - uy * half, cx + ux * half, cy + uy * half);
    }
    grad.addColorStop(0, go.reverse ? go.to : go.from);
    grad.addColorStop(1, go.reverse ? go.from : go.to);
    x.fillStyle = grad;
    x.fillRect(0, 0, g.w, g.h);
    composite(c, shape, 'destination-in');
    inner.push({ canvas: c, blend: go.blend, alpha: go.opacity });
  }

  const co = style.colorOverlay;
  if (co.enabled) {
    const c = newCanvas(g.w, g.h);
    const x = ctx2d(c);
    x.fillStyle = co.color;
    x.fillRect(0, 0, g.w, g.h);
    composite(c, shape, 'destination-in');
    inner.push({ canvas: c, blend: co.blend, alpha: co.opacity });
  }

  const ig = style.innerGlow;
  if (ig.enabled) {
    // The glow is the blurred outside, seen from within.
    const c = blurredCopy(hole(shape, g), g, sigma(ig.size));
    spreadAlpha(c, ig.spread);
    if (ig.source === 'center') {
      // The opposite: strongest where the outside reaches least.
      const inv = newCanvas(g.w, g.h);
      const x = ctx2d(inv);
      x.fillStyle = '#ffffff';
      x.fillRect(0, 0, g.w, g.h);
      composite(inv, c, 'destination-out');
      tint(inv, ig.color);
      composite(inv, shape, 'destination-in');
      inner.push({ canvas: inv, blend: ig.blend, alpha: ig.opacity });
    } else {
      tint(c, ig.color);
      composite(c, shape, 'destination-in');
      inner.push({ canvas: c, blend: ig.blend, alpha: ig.opacity });
    }
  }

  const is = style.innerShadow;
  if (is.enabled) {
    const [dx, dy] = castOffset(is.angle, is.distance * k);
    const c = blurredCopy(hole(shape, g, dx, dy), g, sigma(is.size));
    spreadAlpha(c, is.spread);
    tint(c, is.color);
    composite(c, shape, 'destination-in');
    inner.push({ canvas: c, blend: is.blend, alpha: is.opacity });
  }

  const st = style.stroke;
  if (st.enabled && st.size > 0) {
    const size = st.size * k;
    const dist = sd();
    const a = alpha();
    const m = new Float32Array(a.length);
    for (let i = 0; i < m.length; i++) {
      const s = dist[i]!;
      let v: number;
      // Outside: the ring plus the anti-aliased rim it sits under, never the
      // interior, so a layer at zero fill shows a ring rather than a fill.
      if (st.position === 'outside') v = s < -0.499 ? 0 : size - s;
      else if (st.position === 'inside') v = Math.min(size + s, a[i]!);
      else v = size / 2 - Math.abs(s) + 0.5;
      m[i] = v <= 0 ? 0 : v >= 1 ? 1 : v;
    }
    const c = paint(m, g, st.color);
    // Outside the shape the stroke is the backdrop of the layer's own edge,
    // which is what keeps the anti-aliased rim from showing a seam.
    inner.push({ canvas: c, blend: st.position === 'outside' ? 'destination-over' : st.blend, alpha: st.opacity });
  }

  const bv = style.bevel;
  if (bv.enabled) {
    const maps = bevelMaps(alpha(), g, bv, k, sd);
    if (maps.inner) {
      inner.push(
        { canvas: paint(maps.inner[0], g, bv.highlightColor), blend: bv.highlightBlend, alpha: bv.highlightOpacity },
        { canvas: paint(maps.inner[1], g, bv.shadowColor), blend: bv.shadowBlend, alpha: bv.shadowOpacity },
      );
    }
    if (maps.outer) {
      above.push(
        { canvas: paint(maps.outer[0], g, bv.highlightColor), blend: bv.highlightBlend, alpha: bv.highlightOpacity },
        { canvas: paint(maps.outer[1], g, bv.shadowColor), blend: bv.shadowBlend, alpha: bv.shadowOpacity },
      );
    }
  }

  return { ox, oy, width: g.w, height: g.h, res, below, inner, above };
}
