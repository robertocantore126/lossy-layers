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

const files = new Map<string, TyprFont>();
let version = 0;
const listeners = new Set<() => void>();

/** Changes whenever a font file arrives: text drawn before it may have used a stand-in font. */
export function fontsVersion(): number { return version; }
export function onFontsChanged(fn: () => void): () => void { listeners.add(fn); return () => listeners.delete(fn); }

export function typrFont(family: string): TyprFont | null {
  return files.get(family.trim().replace(/^['"]|['"]$/g, '').toLowerCase()) ?? null;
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

/**
 * Fill `text` with its baseline at (x, y) in the context's current space
 * (scale and translation only). Glyph origins are put on whole device pixels.
 * `bold` and `italic` are Photoshop's faux styles: a stroke round the outline,
 * a 12-degree slant.
 */
export function typrDraw(c: CanvasRenderingContext2D, font: TyprFont, text: string, x: number, y: number, size: number, letterSpacing: number, style: { bold?: boolean; italic?: boolean } = {}): void {
  if (!text) return;
  const m = c.getTransform(), sx = m.a, sy = m.d;
  const devX = m.a * x + m.e, devY = m.d * y + m.f, devSize = size * sx;
  const upem = font.head.unitsPerEm, k = devSize / upem, ky = size * sy / upem;
  c.save();
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.beginPath();
  let pen = devX;
  const base = Math.round(devY);
  for (const it of shapeOf(font, text)) {
    const path = pathOf(font, it.g), gx = Math.round(pen + it.dx * k), gy = base - Math.round(it.dy * ky);
    const crds = path.crds, cmds = path.cmds;
    // The outline in device pixels: y up in the font, slanted for faux italic.
    const slant = style.italic ? 0.2126 : 0;
    const X = (i: number): number => gx + (crds[i]! + slant * crds[i + 1]!) * k, Y = (i: number): number => gy - crds[i + 1]! * ky;
    for (let j = 0, ci = 0; j < cmds.length; j++) {
      const cmd = cmds[j];
      if (cmd === 'M') { c.moveTo(X(ci), Y(ci)); ci += 2; }
      else if (cmd === 'L') { c.lineTo(X(ci), Y(ci)); ci += 2; }
      else if (cmd === 'Q') { c.quadraticCurveTo(X(ci), Y(ci), X(ci + 2), Y(ci + 2)); ci += 4; }
      else if (cmd === 'C') { c.bezierCurveTo(X(ci), Y(ci), X(ci + 2), Y(ci + 2), X(ci + 4), Y(ci + 4)); ci += 6; }
      else if (cmd === 'Z') c.closePath();
    }
    pen += it.ax * k + letterSpacing * sx;
  }
  c.fill('nonzero');
  if (style.bold) { c.lineJoin = 'round'; c.lineWidth = Math.max(0.5, devSize * 0.045); c.strokeStyle = c.fillStyle; c.stroke(); }
  c.restore();
}
