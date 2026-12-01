import Typr, { type TyprFont } from '../vendor/typr/typr';

/**
 * Text drawn from font files, as Photopea draws it: Typr.js (Photopea's own
 * font engine) reads the file, gives each glyph's outline, and the outline is
 * filled with every glyph's origin on a whole pixel of the output. Measured
 * against Photopea's text, that is the closest of the ways tried (see
 * scripts/gpu-zz-photopea.html): stems land on whole pixels, as there, where
 * the browser's own text spreads them over two.
 *
 * Families without a file here are drawn by the browser, as before.
 */

/** Photopea's default text font, shipped with the app (Bitstream Vera licence). */
export const DEFAULT_FONT = 'DejaVu Sans';
/** Device font sizes up to this limit use native TrueType-hinted rendering when a WebFont face is loaded. */
export const HINTED_TEXT_MAX_PX = 22;

const GENERIC_FAMILIES = new Set(['sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'system-ui']);

const files = new Map<string, TyprFont>();
const loadedFamily = new WeakMap<TyprFont, string>();
let version = 0;
const listeners = new Set<() => void>();

/** Changes whenever a font file arrives: text drawn before it may have used a stand-in font. */
export function fontsVersion(): number { return version; }
export function onFontsChanged(fn: () => void): () => void { listeners.add(fn); return () => listeners.delete(fn); }

export function typrFont(family: string): TyprFont | null {
  return files.get(family.trim().replace(/^['"]|['"]$/g, '').toLowerCase()) ?? null;
}

export function typrHintedFamily(font: TyprFont): string | null {
  return loadedFamily.get(font) ?? null;
}

/** Register a font file under a family: drawn with Typr, and shown by the editor (FontFace) under the same name. */
export async function registerFontFile(family: string, buffer: ArrayBuffer): Promise<void> {
  const font = Typr.parse(buffer)[0];
  if (!font?.head) throw new Error(`Not a font file: ${family}`);
  files.set(family.toLowerCase(), font);
  try {
    if (typeof FontFace !== 'undefined' && typeof document !== 'undefined') {
      const face = new FontFace(family, buffer.slice(0));
      await face.load();
      document.fonts.add(face);
      loadedFamily.set(font, family);
    }
  } catch { /* The editor falls back to a system font; the layer is still drawn from the file. */ }
  version++;
  for (const fn of listeners) fn();
}


const shapes = new Map<TyprFont, Map<string, { g: number; ax: number; dx: number; dy: number }[]>>();
function shapeOf(font: TyprFont, text: string): { g: number; ax: number; dx: number; dy: number }[] {
  let byText = shapes.get(font);
  if (!byText) shapes.set(font, byText = new Map());
  let s = byText.get(text);
  if (!s) {
    s = Typr.U.shape(font, text, { ltr: true }).map((it) => ({ g: it.g, ax: it.ax, dx: it.dx, dy: it.dy }));
    if (byText.size > 4000) byText.clear();
    byText.set(text, s);
  }
  return s;
}

/** Advance width of `text` at `size` px, letter spacing between glyphs as the browser path adds it. */
export function typrMeasure(font: TyprFont, text: string, size: number, letterSpacing = 0): number {
  if (!text) return 0;
  const k = size / font.head.unitsPerEm, shape = shapeOf(font, text);
  let w = 0;
  for (const it of shape) w += it.ax * k;
  return w + letterSpacing * Math.max(0, shape.length - 1);
}

/** Ascent above the baseline, in px at `size`. */
export function typrAscent(font: TyprFont, size: number): number {
  return font.hhea.ascender / font.head.unitsPerEm * size;
}

const paths = new Map<TyprFont, Map<number, ReturnType<typeof Typr.U.glyphToPath>>>();
function pathOf(font: TyprFont, g: number): ReturnType<typeof Typr.U.glyphToPath> {
  let byGlyph = paths.get(font);
  if (!byGlyph) paths.set(font, byGlyph = new Map());
  let p = byGlyph.get(g);
  if (!p) byGlyph.set(g, p = Typr.U.glyphToPath(font, g));
  return p;
}

const xHeights = new WeakMap<TyprFont, number>();
function xHeightOf(font: TyprFont): number {
  const cached = xHeights.get(font);
  if (cached !== undefined) return cached;
  const os2 = font['OS/2']?.sxHeight;
  let xh = typeof os2 === 'number' && Number.isFinite(os2) && os2 > 0 ? os2 : 0;
  if (!xh) {
    const g = Typr.U.codeToGlyph(font, 120);
    if (g > 0) {
      const crds = pathOf(font, g).crds;
      for (let i = 1; i < crds.length; i += 2) {
        const y = crds[i]!;
        if (y > xh) xh = y;
      }
    }
  }
  xHeights.set(font, xh);
  return xh;
}

const minXs = new WeakMap<TyprFont, Map<number, number | null>>();
function glyphMinX(font: TyprFont, g: number): number | null {
  let byGlyph = minXs.get(font);
  if (!byGlyph) minXs.set(font, byGlyph = new Map());
  if (byGlyph.has(g)) return byGlyph.get(g)!;
  const crds = pathOf(font, g).crds;
  let minX: number | null = null;
  for (let i = 0; i < crds.length; i += 2) {
    const x = crds[i]!;
    if (minX === null || x < minX) minX = x;
  }
  byGlyph.set(g, minX);
  return minX;
}

/**
 * Fill `text` with its baseline at (x, y) in the context's current space
 * (scale and translation only). Glyph origins are put on whole device pixels.
 * `bold` and `italic` are Photoshop's faux styles: a stroke round the outline,
 * a 12-degree slant.
 */
export function typrDraw(c: CanvasRenderingContext2D, font: TyprFont, text: string, x: number, y: number, size: number, letterSpacing: number, style: { bold?: boolean; italic?: boolean } = {}): void {
  if (!text) return;
  const m = c.getTransform(), sx = m.a, sy = m.d;
  const devX = m.a * x + m.e, devY = m.d * y + m.f, devSizeX = size * sx, devSizeY = size * sy;
  const upem = font.head.unitsPerEm, k = devSizeX / upem;
  let ky = devSizeY / upem;
  const small = devSizeY <= 24;
  if (small) {
    const xh = xHeightOf(font);
    if (xh > 0 && xh * ky >= 3) ky = Math.round(xh * ky) / xh;
  }
  c.save();
  c.setTransform(1, 0, 0, 1, 0, 0);
  const pathTarget: Path2D | CanvasRenderingContext2D = small && style.bold ? new Path2D() : c;
  if (!(pathTarget instanceof Path2D)) c.beginPath();
  let pen = devX;
  const base = Math.round(devY);
  for (const it of shapeOf(font, text)) {
    const path = pathOf(font, it.g);
    const minX = small && !style.italic ? glyphMinX(font, it.g) : null;
    const gx = minX !== null ? Math.round(pen + (it.dx + minX) * k) - minX * k : Math.round(pen + it.dx * k);
    const gy = base - Math.round(it.dy * ky);
    const crds = path.crds, cmds = path.cmds;
    // The outline in device pixels: y up in the font, slanted for faux italic.
    const slant = style.italic ? 0.2126 : 0;
    const X = (i: number): number => gx + (crds[i]! + slant * crds[i + 1]!) * k, Y = (i: number): number => gy - crds[i + 1]! * ky;
    for (let j = 0, ci = 0; j < cmds.length; j++) {
      const cmd = cmds[j];
      if (cmd === 'M') { pathTarget.moveTo(X(ci), Y(ci)); ci += 2; }
      else if (cmd === 'L') { pathTarget.lineTo(X(ci), Y(ci)); ci += 2; }
      else if (cmd === 'Q') { pathTarget.quadraticCurveTo(X(ci), Y(ci), X(ci + 2), Y(ci + 2)); ci += 4; }
      else if (cmd === 'C') { pathTarget.bezierCurveTo(X(ci), Y(ci), X(ci + 2), Y(ci + 2), X(ci + 4), Y(ci + 4)); ci += 6; }
      else if (cmd === 'Z') pathTarget.closePath();
    }
    pen += it.ax * k + letterSpacing * sx;
  }
  if (pathTarget instanceof Path2D) {
    c.fill(pathTarget, 'nonzero');
    const dx = Math.max(0.25, Math.min(0.85, devSizeX * 0.048));
    c.translate(dx, 0);
    c.fill(pathTarget, 'nonzero');
  } else {
    c.fill('nonzero');
    if (style.bold) { c.lineJoin = 'round'; c.lineWidth = devSizeY * 0.04; c.strokeStyle = c.fillStyle; c.stroke(); }
  }
  c.restore();
}

const alphaLuts = new Map<number, Uint8Array>();

/**
 * Tighten linear coverage into a gentle S-curve for small rendered text,
 * matching Photoshop/Photopea's Sharp AA without shifting stroke weight or color.
 */
export function sharpenTextAlpha(c: CanvasRenderingContext2D, width: number, height: number, devSize: number): void {
  if (devSize >= 28 || width <= 0 || height <= 0 || width * height > 262_144) return;
  const strength = 0.30 * Math.min(1, Math.max(0, (28 - devSize) / 14));
  if (strength <= 0.01) return;
  const key = Math.round(strength * 100);
  let lut = alphaLuts.get(key);
  if (!lut) {
    lut = new Uint8Array(256);
    const s = key / 100;
    for (let i = 0; i < 256; i++) {
      const a = i / 255;
      const smooth = a * a * (3 - 2 * a);
      lut[i] = Math.max(0, Math.min(255, Math.round((a + s * (smooth - a)) * 255)));
    }
    alphaLuts.set(key, lut);
  }
  const img = c.getImageData(0, 0, width, height);
  const d = img.data;
  for (let i = 3; i < d.length; i += 4) {
    const a = d[i]!;
    if (a > 0 && a < 255) d[i] = lut[a]!;
  }
  c.putImageData(img, 0, 0);
}

function cssFamilyOf(family: string): string {
  const clean = family.trim() || 'sans-serif';
  if (GENERIC_FAMILIES.has(clean) || /^['"].*['"]$/.test(clean)) return clean;
  return `"${clean.replace(/"/g, '\\"')}"`;
}

/**
 * Draw small text at identity transform using the browser's TrueType-hinted rasterizer
 * with snapped device-pixel origins, matching the inline DOM editor's crispness.
 */
export function drawHintedText(
  c: CanvasRenderingContext2D,
  family: string,
  text: string,
  x: number,
  y: number,
  size: number,
  letterSpacing: number,
  style: { bold?: boolean; italic?: boolean } = {},
  opts: { syntheticBold?: boolean; baseline?: CanvasTextBaseline } = {},
): void {
  if (!text) return;
  const m = c.getTransform(), sx = m.a, sy = m.d;
  const devX = m.a * x + m.e, devY = m.d * y + m.f, devSize = size * sy;
  const rx = Math.round(devX), ry = Math.round(devY);
  c.save();
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.textBaseline = opts.baseline ?? 'alphabetic';
  c.textAlign = 'left';
  const lsCtx = c as CanvasRenderingContext2D & { letterSpacing?: string };
  const hasLS = typeof lsCtx.letterSpacing === 'string';
  if (hasLS) lsCtx.letterSpacing = `${letterSpacing * sx}px`;
  const cssFam = cssFamilyOf(family);
  const drawAt = (px: number): void => {
    if (letterSpacing === 0 || hasLS || text.length <= 1) {
      c.fillText(text, px, ry);
      return;
    }
    let cx = px;
    for (const ch of Array.from(text)) {
      c.fillText(ch, cx, ry);
      cx += c.measureText(ch).width + letterSpacing * sx;
    }
  };
  if (opts.syntheticBold && style.bold) {
    // Keep normal weight so DirectWrite preserves TrueType bytecode hinting, then double-strike horizontally.
    c.font = `${style.italic ? 'italic ' : ''}${devSize}px ${cssFam}`;
    drawAt(rx);
    drawAt(rx + Math.max(0.5, Math.min(0.95, devSize * 0.055)));
  } else {
    c.font = `${style.italic ? 'italic ' : ''}${style.bold ? 'bold ' : 'normal '}${devSize}px ${cssFam}`;
    drawAt(rx);
  }
  c.restore();
}
