import { contentBounds as knownBounds, ctx2d, hexToRgb, newReadableCanvas as newCanvas } from '../core/canvas';
import { blur, signedDistance, tent, type Grid } from './maps';
import { fillPattern } from './patterns';
import {
  contourOf, DEFAULT_LIGHT, liveEffects, sampleGradient,
  type BevelEmbossFx, type ContourId, type Effect, type FxPaint, type GlobalLight, type GradientDef,
  type GradientStyle, type LayerStyle,
} from './style';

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
 * at reduced resolution while something is being dragged.
 *
 * `below` goes under the layer against the backdrop (drop shadows, outer
 * glows). `inner` is drawn over the layer's own pixels to make the body,
 * which the layer's blend mode and opacity apply to. `above` is the part of
 * an outer bevel or emboss that lies outside the shape.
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
export function assembleBody(out: HTMLCanvasElement, pixels: HTMLCanvasElement, s: StyledLayer, fillOpacity: number, scale = 1, w = out.width, h = out.height): void {
  const c = ctx2d(out);
  c.save();
  // A shared scratch may be larger than this body: only its corner is used.
  c.clearRect(0, 0, w, h);
  c.beginPath(); c.rect(0, 0, w, h); c.clip();
  c.scale(scale, scale);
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
  // A style is replaced, never edited, so its reach is worked out once.
  let r = reaches.get(s);
  if (r === undefined) reaches.set(s, r = computeReach(s));
  return r;
}
const reaches = new WeakMap<LayerStyle, number>();
function computeReach(s: LayerStyle): number {
  let r = 0;
  for (const e of liveEffects(s)) {
    switch (e.kind) {
      case 'dropShadow': r = Math.max(r, e.distance + e.size); break;
      case 'innerShadow': r = Math.max(r, e.distance + e.size); break;
      case 'outerGlow': case 'innerGlow': r = Math.max(r, e.size); break;
      case 'satin': r = Math.max(r, e.distance + e.size); break;
      case 'stroke': if (e.position !== 'inside') r = Math.max(r, e.size); break;
      case 'bevelEmboss': r = Math.max(r, e.size + e.soften); break;
      default: break;
    }
  }
  // Interior effects blur the outside of the shape inward, and a blur reads
  // past the frame edge as empty, so the frame holds their reach as well.
  return r;
}

/**
 * How far from a pixel an effect of this style reads the shape to colour it,
 * in document pixels: a changed pixel changes effect pixels no further away
 * than this. Wider than styleReach(), which only says how far past the shape
 * a plane extends: an inner glow reaches nowhere outside and still reads its
 * whole size around every pixel. Rounding of radii is the caller's margin.
 * Overlays read nothing around a pixel: they are laid over the content box,
 * so they hold only while that box does (the caller's check).
 */
export function styleSpread(s: LayerStyle): number {
  let r = 0;
  for (const e of liveEffects(s)) {
    switch (e.kind) {
      // A Gaussian is cut at four sigma, and sigma is a third of the size.
      case 'dropShadow': case 'innerShadow': r = Math.max(r, e.distance + e.size * 4 / 3); break;
      case 'outerGlow': case 'innerGlow': r = Math.max(r, e.size * 4 / 3); break;
      case 'satin': r = Math.max(r, e.distance / 2 + e.size * 4 / 3); break;
      case 'stroke': r = Math.max(r, e.size); break;
      case 'bevelEmboss': r = Math.max(r, e.size * 1.25 + e.soften); break;
      default: break;
    }
  }
  return r;
}

/** The bounding box of everything not fully transparent, or null if nothing is. */
export type Bounds = { x0: number; y0: number; x1: number; y1: number };
export function exactBounds(a: Uint8ClampedArray, w: number, h: number): { x0: number; y0: number; x1: number; y1: number } | null {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const o = y * w * 4 + 3;
    let first = -1;
    for (let x = 0; x < w; x++) if (a[o + x * 4]! !== 0) { first = x; break; }
    if (first < 0) continue;
    let last = first;
    for (let x = w - 1; x > first; x--) if (a[o + x * 4]! !== 0) { last = x; break; }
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
    d[j] = r; d[j + 1] = gg; d[j + 2] = b;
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

/**
 * Per-pixel alpha work on a canvas: spread or choke (raise alpha so the soft
 * edge moves outward), then the contour curve. One read and one write.
 */
function shapeAlpha(c: HTMLCanvasElement, spreadPercent: number, contour: ContourId): void {
  const s = Math.min(0.99, Math.max(0, spreadPercent / 100));
  if (s <= 0 && contour === 'linear') return;
  const k = 1 / (1 - s);
  const f = contourOf(contour);
  const lut = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) lut[i] = Math.round(f(Math.min(1, (i / 255) * k)) * 255);
  const x = ctx2d(c);
  const img = x.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  for (let i = 3; i < d.length; i += 4) d[i] = lut[d[i]!]!;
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

/** Recolour in place through a gradient: the alpha picks the colour (opaque end = gradient start). */
function tintGradient(c: HTMLCanvasElement, gr: GradientDef): void {
  const lut = new Float32Array(256 * 4);
  for (let i = 0; i < 256; i++) lut.set(sampleGradient(gr, 1 - i / 255), i * 4);
  const x = ctx2d(c);
  const img = x.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3]!;
    if (!a) continue;
    const o = a * 4;
    d[i] = lut[o]!; d[i + 1] = lut[o + 1]!; d[i + 2] = lut[o + 2]!;
    d[i + 3] = (a * lut[o + 3]!) / 255;
  }
  x.putImageData(img, 0, 0);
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

/** The layer's content box in frame pixels, which gradients and patterns are laid over. */
interface Box { x: number; y: number; w: number; h: number }

function rgba(c: string, a: number): string {
  const [r, g, b] = hexToRgb(c);
  return `rgba(${r},${g},${b},${a})`;
}

/** A gradient laid over `box` in one of Photoshop's five styles. */
function gradientFill(g: Grid, def: GradientDef, style: GradientStyle, angleDeg: number, scalePct: number, reverse: boolean, box: Box): HTMLCanvasElement {
  const c = newCanvas(g.w, g.h);
  const x = ctx2d(c);
  const stops = reverse ? def.stops.map((s) => ({ ...s, at: 1 - s.at })).reverse() : def.stops;
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const sc = Math.max(0.01, scalePct / 100);
  const a = (angleDeg * Math.PI) / 180;
  const ux = Math.cos(a), uy = -Math.sin(a);
  const half = ((Math.abs(box.w * ux) + Math.abs(box.h * uy)) / 2) * sc;
  const addStops = (gr: CanvasGradient, map: (t: number) => number = (t) => t): void => {
    for (const s of stops) gr.addColorStop(Math.max(0, Math.min(1, map(s.at))), rgba(s.color, s.opacity));
  };
  if (style === 'linear' || style === 'reflected') {
    const gr = x.createLinearGradient(cx - ux * half, cy - uy * half, cx + ux * half, cy + uy * half);
    if (style === 'linear') addStops(gr);
    else { addStops(gr, (t) => 0.5 + t / 2); addStops(gr, (t) => 0.5 - t / 2); }
    x.fillStyle = gr;
    x.fillRect(0, 0, g.w, g.h);
  } else if (style === 'radial') {
    const gr = x.createRadialGradient(cx, cy, 0, cx, cy, (Math.hypot(box.w, box.h) / 2) * sc);
    addStops(gr);
    x.fillStyle = gr;
    x.fillRect(0, 0, g.w, g.h);
  } else if (style === 'angle') {
    const gr = x.createConicGradient(-a, cx, cy);
    addStops(gr);
    x.fillStyle = gr;
    x.fillRect(0, 0, g.w, g.h);
  } else {
    // Diamond: distance in the rotated L1 norm, through a 256-step table.
    const lut = new Float32Array(256 * 4);
    const ordered = { stops };
    for (let i = 0; i < 256; i++) lut.set(sampleGradient(ordered, i / 255), i * 4);
    const img = x.createImageData(g.w, g.h);
    const d = img.data;
    const r = Math.max(1, (Math.max(box.w, box.h) / 2) * sc);
    const ca = Math.cos(a), sa = Math.sin(a);
    for (let y = 0, j = 0; y < g.h; y++) {
      for (let xx = 0; xx < g.w; xx++, j += 4) {
        const dx = xx - cx, dy = y - cy;
        const t = Math.min(1, (Math.abs(dx * ca - dy * sa) + Math.abs(dx * sa + dy * ca)) / r);
        const o = Math.round(t * 255) * 4;
        d[j] = lut[o]!; d[j + 1] = lut[o + 1]!; d[j + 2] = lut[o + 2]!; d[j + 3] = lut[o + 3]!;
      }
    }
    x.putImageData(img, 0, 0);
  }
  return c;
}

/** A full-frame canvas of a stroke's paint. */
function paintFill(g: Grid, p: FxPaint, box: Box, k: number): HTMLCanvasElement {
  if (p.type === 'gradient') return gradientFill(g, p.gradient, p.style, p.angle, p.scale, p.reverse, box);
  const c = newCanvas(g.w, g.h);
  if (p.type === 'pattern') fillPattern(c, p.pattern, (p.scale / 100) * k, box.x, box.y);
  else { const x = ctx2d(c); x.fillStyle = p.color; x.fillRect(0, 0, g.w, g.h); }
  return c;
}

/**
 * Bevel highlight and shadow maps.
 *
 * The shape becomes a height field (blurred for Smooth, a ramp of the exact
 * edge distance for Chisel), its gradient becomes a surface normal, and the
 * normal is lit from the bevel's angle and altitude. Wherever the surface faces
 * the light more than flat ground does is highlight, less is shadow, which is
 * the construction the Photoshop dialog describes and the one PhotoCraft uses.
 * The gloss contour then reshapes both.
 *
 * This stays on float maps: an 8-bit height field terraces the shading.
 */
function bevelMaps(
  alpha: Float32Array,
  g: Grid,
  b: BevelEmbossFx,
  light: GlobalLight,
  k: number,
  sd: () => Float32Array,
): { inner: [Float32Array, Float32Array] | null; outer: [Float32Array, Float32Array] | null } {
  const size = Math.max(1, b.size * k);
  const emboss = b.style === 'emboss' || b.style === 'pillow';
  const width = emboss ? Math.ceil(size / 2) : size;
  const smooth = b.technique === 'smooth';
  const sign = b.direction === 'up' ? 1 : -1;
  const depth = (b.depth / 100) * (smooth ? width : size / 2) * sign;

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
      const ramp = size + 1;
      if (b.style === 'outer') {
        const top = (size + 2) / ramp;
        if (b.technique === 'chiselSoft') hmap[i] = dout > 0 ? 1 - Math.min(1, (dout + 0.5) / ramp) : top;
        else hmap[i] = dout > 0 ? Math.max(0, Math.min(top, (size + 1.5 - dout) / ramp)) : top;
      } else if (emboss) {
        const half = size / 2 + 0.5;
        hmap[i] = din > 0 ? 0.5 + 0.5 * Math.min(1, din / half) : 0.5 - 0.5 * Math.min(1, dout / half);
      } else if (b.technique === 'chiselSoft') {
        hmap[i] = din > 0 ? Math.max(0, Math.min((size + 2) / ramp, (din + 1.5) / ramp)) : 0;
      } else {
        hmap[i] = din > 0 ? Math.max(0, Math.min(1, (din + 0.5) / ramp)) : 0;
      }
    }
    if (b.technique === 'chiselSoft' && emboss) tent(hmap, g, Math.max(1, size / 4));
  }
  const bevelContour = contourOf(b.contour);
  for (let i = 0; i < hmap.length; i++) hmap[i] = bevelContour(Math.max(0, Math.min(1, hmap[i]!)));
  if (b.soften >= 1) blur(hmap, g, b.soften * k);

  const angle = b.useGlobalLight ? light.angle : b.angle;
  const altitude = b.useGlobalLight ? light.altitude : b.altitude;
  const a = (angle * Math.PI) / 180;
  const e = (Math.max(0, Math.min(90, altitude)) * Math.PI) / 180;
  const lx = Math.cos(a) * Math.cos(e);
  const ly = -Math.sin(a) * Math.cos(e);
  const lz = Math.sin(e);
  const gloss = contourOf(b.gloss);
  const { w, h } = g;
  const reachPast = emboss || (b.style === 'outer' && b.technique !== 'smooth');
  const onBevel = (i: number): boolean => hmap[i]! > 1e-5 || (reachPast &&
    (hmap[i - 1]! > 1e-5 || hmap[i + 1]! > 1e-5 || hmap[i - w]! > 1e-5 || hmap[i + w]! > 1e-5));

  const shade = (dep: number, outer: boolean): [Float32Array, Float32Array] => {
    const hi = new Float32Array(alpha.length);
    const sh = new Float32Array(alpha.length);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const region = outer ? (alpha[i]! < 0.999 && onBevel(i) ? 1 - alpha[i]! : 0) : alpha[i]!;
        if (region <= 0) continue;
        const gx = (hmap[i + 1]! - hmap[i - 1]!) * 0.5 * dep;
        const gy = (hmap[i + w]! - hmap[i - w]!) * 0.5 * dep;
        const s = (-gx * lx - gy * ly + lz) / Math.sqrt(gx * gx + gy * gy + 1);
        const k = gloss(s) - gloss(lz);
        if (k > 0) hi[i] = Math.max(0, Math.min(1, k / Math.max(1e-3, 1 - lz))) * region;
        else sh[i] = Math.max(0, Math.min(1, -k / Math.max(1e-3, lz))) * region;
      }
    }
    return [hi, sh];
  };

  switch (b.style) {
    case 'inner': return { inner: shade(depth, false), outer: null };
    case 'outer': return { inner: null, outer: shade(depth, true) };
    default: return { inner: shade(depth, false), outer: shade(b.style === 'pillow' ? -depth : depth, true) };
  }
}

/**
 * Render a layer's style.
 *
 * `pixels` is the layer's final look (mask applied, live stroke included),
 * `scale` the layer's placement scale: style sizes are document pixels, so
 * they are divided by it to work in the layer's own grid. A frame larger than
 * `maxPixels` is rendered at reduced resolution, which is what keeps a drag
 * on a big layer interactive. `light` is the document's global light, for
 * the effects that use it. Returns null when the layer is empty, since an
 * effect of nothing is nothing.
 */
/** Whether the style paints over the content box (gradient or pattern fills). */
export function styleUsesBox(style: LayerStyle): boolean {
  return liveEffects(style).some((e) => e.kind === 'gradientOverlay' || e.kind === 'patternOverlay'
    || (e.kind === 'stroke' && e.paint.type !== 'color'));
}

/**
 * Whether rendering the style from a crop of the layer gives the same bytes as
 * rendering it whole. Skia dithers linear, radial and conic gradients by device
 * position, and a crop moves the frame's origin: measured ±1 on opaque pixels,
 * up to 255 where low alpha amplifies it. The diamond style is computed here,
 * so it does not move.
 */
export function styleBandExact(style: LayerStyle): boolean {
  return !liveEffects(style).some((e) => (e.kind === 'gradientOverlay' && e.style !== 'diamond')
    || (e.kind === 'stroke' && e.paint.type === 'gradient' && e.paint.style !== 'diamond'));
}

export function renderStyle(
  pixels: HTMLCanvasElement,
  style: LayerStyle,
  scale: number,
  maxPixels = Infinity,
  light: GlobalLight = DEFAULT_LIGHT,
  contentBox?: { x0: number; y0: number; x1: number; y1: number },
): StyledLayer | null {
  const effects = liveEffects(style);
  // Only the part the canvas says can hold pixels is read back and scanned.
  const known = knownBounds(pixels);
  if (!known) return null;
  const src = ctx2d(pixels).getImageData(known.x, known.y, known.w, known.h).data;
  const found = exactBounds(src, known.w, known.h);
  if (!found) return null;
  const bounds = { x0: found.x0 + known.x, y0: found.y0 + known.y, x1: found.x1 + known.x, y1: found.y1 + known.y };

  // The frame in layer pixels, then the resolution it is rendered at.
  const pad = Math.ceil(styleReach(style) / Math.max(1e-3, scale)) + 3;
  const lx0 = bounds.x0 - pad;
  const ly0 = bounds.y0 - pad;
  const lw = bounds.x1 - bounds.x0 + pad * 2;
  const lh = bounds.y1 - bounds.y0 + pad * 2;
  const res = Math.max(1, Math.sqrt((lw * lh) / maxPixels));
  const g: Grid = { w: Math.ceil(lw / res), h: Math.ceil(lh / res) };
  // Frame pixels per document pixel.
  const k = 1 / (Math.max(1e-3, scale) * res);
  // Gradients and patterns span the content's own bounds. A caller holding
  // only part of the content (a cropped view of a group) passes the whole.
  const cb = contentBox ?? bounds;
  const box: Box = { x: (cb.x0 - lx0) / res, y: (cb.y0 - ly0) / res, w: (cb.x1 - cb.x0) / res, h: (cb.y1 - cb.y0) / res };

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
  /**
   * Falloffs from the exact edge distance, for the Precise glow technique:
   * outside, 1 at the edge fading to 0 at `size` out; inside, how far in a
   * pixel is, 0 at the edge rising to 1 at `size` in.
   */
  const precise = (outside: boolean, size: number): HTMLCanvasElement => {
    const dist = sd();
    const m = new Float32Array(dist.length);
    const s = Math.max(0.5, size * k);
    for (let i = 0; i < m.length; i++) {
      const d = dist[i]!;
      m[i] = outside ? (d <= 0 ? 1 : Math.max(0, 1 - d / s)) : (d >= 0 ? 0 : Math.min(1, -d / s));
    }
    return paint(m, g, '#ffffff');
  };

  const below: FxDraw[] = [];
  const inner: FxDraw[] = [];
  const above: FxDraw[] = [];
  const outsideStrokes: FxDraw[] = [];

  // Paint order: the dialog list read bottom up.
  for (const e of [...effects].reverse()) renderOne(e);

  function renderOne(e: Effect): void {
    switch (e.kind) {
      case 'dropShadow': {
        const ang = e.useGlobalLight ? light.angle : e.angle;
        const [dx, dy] = castOffset(ang, e.distance * k);
        const c = blurredCopy(shape, g, sigma(e.size), dx, dy);
        shapeAlpha(c, e.spread, e.contour);
        tint(c, e.color);
        if (e.knockout) composite(c, shape, 'destination-out');
        below.push({ canvas: c, blend: e.blend, alpha: e.opacity });
        return;
      }
      case 'outerGlow': {
        const c = e.technique === 'precise' ? precise(true, e.size) : blurredCopy(shape, g, sigma(e.size));
        shapeAlpha(c, e.spread, e.contour);
        if (e.fill === 'gradient') tintGradient(c, e.gradient); else tint(c, e.color);
        below.push({ canvas: c, blend: e.blend, alpha: e.opacity });
        return;
      }
      case 'patternOverlay': {
        const c = newCanvas(g.w, g.h);
        fillPattern(c, e.pattern, (e.scale / 100) * k, box.x, box.y);
        composite(c, shape, 'destination-in');
        inner.push({ canvas: c, blend: e.blend, alpha: e.opacity });
        return;
      }
      case 'gradientOverlay': {
        const c = gradientFill(g, e.gradient, e.style, e.angle, e.scale, e.reverse, box);
        composite(c, shape, 'destination-in');
        inner.push({ canvas: c, blend: e.blend, alpha: e.opacity });
        return;
      }
      case 'colorOverlay': {
        const c = newCanvas(g.w, g.h);
        const x = ctx2d(c);
        x.fillStyle = e.color;
        x.fillRect(0, 0, g.w, g.h);
        composite(c, shape, 'destination-in');
        inner.push({ canvas: c, blend: e.blend, alpha: e.opacity });
        return;
      }
      case 'satin': {
        // Two copies of the shape pushed apart along the angle and blurred;
        // where they disagree is the satin's sheen.
        const [dx, dy] = castOffset(e.angle, e.distance * k * 0.5);
        const a1 = blurredCopy(shape, g, sigma(e.size), dx, dy);
        const a2 = blurredCopy(shape, g, sigma(e.size), -dx, -dy);
        const d1 = ctx2d(a1).getImageData(0, 0, g.w, g.h).data;
        const d2 = ctx2d(a2).getImageData(0, 0, g.w, g.h).data;
        const f = contourOf(e.contour);
        const a = alpha();
        const m = new Float32Array(a.length);
        for (let i = 0, j = 3; i < m.length; i++, j += 4) {
          let v = f(Math.abs(d1[j]! - d2[j]!) / 255);
          if (e.invert) v = 1 - v;
          m[i] = v * a[i]!;
        }
        inner.push({ canvas: paint(m, g, e.color), blend: e.blend, alpha: e.opacity });
        return;
      }
      case 'innerGlow': {
        let c: HTMLCanvasElement;
        if (e.technique === 'precise') {
          c = precise(false, e.size);
          if (e.source === 'edge') {
            // Precise edge glow: strongest at the edge, gone `size` inside.
            const inv = newCanvas(g.w, g.h);
            const x = ctx2d(inv);
            x.fillStyle = '#ffffff';
            x.fillRect(0, 0, g.w, g.h);
            composite(inv, c, 'destination-out');
            c = inv;
          }
        } else {
          // The glow is the blurred outside, seen from within.
          c = blurredCopy(hole(shape, g), g, sigma(e.size));
          if (e.source === 'center') {
            const inv = newCanvas(g.w, g.h);
            const x = ctx2d(inv);
            x.fillStyle = '#ffffff';
            x.fillRect(0, 0, g.w, g.h);
            composite(inv, c, 'destination-out');
            c = inv;
          }
        }
        shapeAlpha(c, e.choke, e.contour);
        if (e.fill === 'gradient') tintGradient(c, e.gradient); else tint(c, e.color);
        composite(c, shape, 'destination-in');
        inner.push({ canvas: c, blend: e.blend, alpha: e.opacity });
        return;
      }
      case 'innerShadow': {
        const ang = e.useGlobalLight ? light.angle : e.angle;
        const [dx, dy] = castOffset(ang, e.distance * k);
        const c = blurredCopy(hole(shape, g, dx, dy), g, sigma(e.size));
        shapeAlpha(c, e.choke, e.contour);
        tint(c, e.color);
        composite(c, shape, 'destination-in');
        inner.push({ canvas: c, blend: e.blend, alpha: e.opacity });
        return;
      }
      case 'stroke': {
        if (e.size <= 0) return;
        const size = e.size * k;
        const dist = sd();
        const a = alpha();
        const m = new Float32Array(a.length);
        for (let i = 0; i < m.length; i++) {
          const s = dist[i]!;
          let v: number;
          // Outside: the ring plus the anti-aliased rim it sits under, never the
          // interior, so a layer at zero fill shows a ring rather than a fill.
          if (e.position === 'outside') v = s < -0.499 ? 0 : size - s;
          else if (e.position === 'inside') v = Math.min(size + s, a[i]!);
          else v = size / 2 - Math.abs(s) + 0.5;
          m[i] = v <= 0 ? 0 : v >= 1 ? 1 : v;
        }
        let c: HTMLCanvasElement;
        if (e.paint.type === 'color') c = paint(m, g, e.paint.color);
        else {
          c = paintFill(g, e.paint, box, k);
          composite(c, paint(m, g, '#ffffff'), 'destination-in');
        }
        // Outside the shape the stroke is the backdrop of the layer's own edge,
        // which is what keeps the anti-aliased rim from showing a seam.
        if (e.position === 'outside') outsideStrokes.unshift({ canvas: c, blend: 'destination-over', alpha: e.opacity });
        else inner.push({ canvas: c, blend: e.blend, alpha: e.opacity });
        return;
      }
      case 'bevelEmboss': {
        const maps = bevelMaps(alpha(), g, e, light, k, sd);
        if (maps.inner) {
          inner.push(
            { canvas: paint(maps.inner[0], g, e.highlightColor), blend: e.highlightBlend, alpha: e.highlightOpacity },
            { canvas: paint(maps.inner[1], g, e.shadowColor), blend: e.shadowBlend, alpha: e.shadowOpacity },
          );
        }
        if (maps.outer) {
          above.push(
            { canvas: paint(maps.outer[0], g, e.highlightColor), blend: e.highlightBlend, alpha: e.highlightOpacity },
            { canvas: paint(maps.outer[1], g, e.shadowColor), blend: e.shadowBlend, alpha: e.shadowOpacity },
          );
        }
        return;
      }
    }
  }

  // Outside strokes slide under the body one after another, so they go in
  // top-first: the upper stroke ends nearer the layer and covers the lower.
  inner.push(...outsideStrokes);
  return { ox, oy, width: g.w, height: g.h, res, below, inner, above };
}
