import { ctx2d, newCanvas, newReadableCanvas } from './canvas';
import type { Store } from './store';
import { layerToDoc, placementOf } from './transform';
import type { Layer, TextAlign, TextData } from './types';
import { normalizeRunsData, renderRuns, runsEqual, runsFormatted } from './richText';
import { DEFAULT_FONT, drawHintedText, HINTED_TEXT_MAX_PX, sharpenTextAlpha, typrDraw, typrFont, typrHintedFamily, typrMeasure } from './fontEngine';
import type { TyprFont } from '../vendor/typr/typr';

export const MAX_TEXT_CHARS = 20_000;
export const MAX_TEXT_LINES = 512;
export const MAX_TEXT_SIDE = 16384;
export const MAX_TEXT_PIXELS = 8 * 1024 * 1024;

const GENERIC_FAMILIES = new Set(['sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'system-ui']);

export const DEFAULT_TEXT: TextData = {
  content: '',
  font: DEFAULT_FONT,
  size: 48,
  weight: 'normal',
  italic: false,
  color: '#ffffff',
  align: 'left',
  lineHeight: 1.25,
  letterSpacing: 0,
  boxWidth: null,
};

export function textPadding(size: number): number {
  return Math.max(4, Math.ceil(size * 0.3));
}

export function fontCssFamily(font: string): string {
  const clean = font.trim() || 'sans-serif';
  if (GENERIC_FAMILIES.has(clean) || /^['"].*['"]$/.test(clean)) return clean;
  return `"${clean.replace(/"/g, '\\"')}"`;
}

export function buildCanvasFont(data: Pick<TextData, 'font' | 'size' | 'weight' | 'italic'>): string {
  return `${data.italic ? 'italic ' : ''}${data.weight} ${data.size}px ${fontCssFamily(data.font)}`;
}

export function normalizeTextData(raw: unknown): TextData | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Partial<TextData>;
  if (typeof r.content !== 'string' || typeof r.font !== 'string' || typeof r.color !== 'string') return null;
  if (typeof r.size !== 'number' || !Number.isFinite(r.size) || r.size <= 0 || r.size > 4000) return null;
  const weight = r.weight === 'bold' ? 'bold' : r.weight === 'normal' ? 'normal' : null;
  if (!weight) return null;
  if (typeof r.italic !== 'boolean') return null;
  const align: TextAlign | null = r.align === 'left' || r.align === 'center' || r.align === 'right' ? r.align : null;
  if (!align) return null;
  if (typeof r.lineHeight !== 'number' || !Number.isFinite(r.lineHeight) || r.lineHeight <= 0 || r.lineHeight > 10) return null;
  if (typeof r.letterSpacing !== 'number' || !Number.isFinite(r.letterSpacing) || r.letterSpacing < -100 || r.letterSpacing > 500) return null;
  if (r.boxWidth !== null && (typeof r.boxWidth !== 'number' || !Number.isFinite(r.boxWidth) || r.boxWidth <= 0 || r.boxWidth > MAX_TEXT_SIDE)) {
    return null;
  }
  const runs = r.runs === undefined ? undefined : normalizeRunsData(r.runs);
  if (runs === null) return null;
  return {
    content: r.content,
    font: r.font,
    size: r.size,
    weight,
    italic: r.italic,
    color: r.color,
    align,
    lineHeight: r.lineHeight,
    letterSpacing: r.letterSpacing,
    boxWidth: r.boxWidth,
    ...(runs && runs.length ? { runs } : {}),
  };
}

export function equalTextData(a: TextData, b: TextData): boolean {
  return a.content === b.content
    && a.font === b.font
    && a.size === b.size
    && a.weight === b.weight
    && a.italic === b.italic
    && a.color === b.color
    && a.align === b.align
    && a.lineHeight === b.lineHeight
    && a.letterSpacing === b.letterSpacing
    && a.boxWidth === b.boxWidth
    && runsEqual(a.runs, b.runs);
}

export function measureLineWidth(ctx: CanvasRenderingContext2D, text: string, letterSpacing: number): number {
  if (!text) return 0;
  if (letterSpacing === 0 || text.length <= 1) return ctx.measureText(text).width;
  const chars = Array.from(text);
  let width = 0;
  for (let i = 0; i < chars.length; i++) {
    width += ctx.measureText(chars[i]!).width;
    if (i < chars.length - 1) width += letterSpacing;
  }
  return Math.max(0, width);
}

function drawLineText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, letterSpacing: number): void {
  if (!text) return;
  if (letterSpacing === 0 || text.length <= 1) {
    ctx.fillText(text, x, y);
    return;
  }
  let cx = x;
  for (const ch of Array.from(text)) {
    ctx.fillText(ch, cx, y);
    cx += ctx.measureText(ch).width + letterSpacing;
  }
}

export function wrapParagraphs(
  ctx: CanvasRenderingContext2D,
  content: string,
  boxWidth: number | null,
  letterSpacing: number,
): string[] {
  const paragraphs = content.slice(0, MAX_TEXT_CHARS).split(/\r?\n/);
  if (boxWidth === null) return paragraphs.slice(0, MAX_TEXT_LINES);
  const maxW = Math.max(1, boxWidth);
  const out: string[] = [];

  for (const para of paragraphs) {
    if (out.length >= MAX_TEXT_LINES) break;
    if (!para.length) {
      out.push('');
      continue;
    }
    const tokens = para.split(/(\s+)/).filter((t) => t.length > 0);
    let current = '';
    for (const token of tokens) {
      if (out.length >= MAX_TEXT_LINES) break;
      const candidate = current + token;
      if (!current && /^\s+$/.test(token)) {
        // Keep leading indentation only at the start of a paragraph.
        current = token;
        continue;
      }
      if (measureLineWidth(ctx, candidate, letterSpacing) <= maxW) {
        current = candidate;
        continue;
      }
      if (current.trimEnd().length > 0) {
        out.push(current.trimEnd());
        current = '';
        if (/^\s+$/.test(token)) continue;
      }
      if (measureLineWidth(ctx, token, letterSpacing) <= maxW) {
        current = token;
      } else {
        // Break an overlong word character by character.
        let chunk = '';
        for (const ch of Array.from(token)) {
          const nextChunk = chunk + ch;
          if (chunk && measureLineWidth(ctx, nextChunk, letterSpacing) > maxW) {
            out.push(chunk);
            chunk = ch;
            if (out.length >= MAX_TEXT_LINES) break;
          } else {
            chunk = nextChunk;
          }
        }
        current = chunk;
      }
    }
    if (out.length < MAX_TEXT_LINES && (current.length > 0 || para.length === 0)) {
      out.push(current);
    }
  }
  return out.length ? out.slice(0, MAX_TEXT_LINES) : [''];
}

export interface RenderedText {
  canvas: HTMLCanvasElement;
  pad: number;
  textWidth: number;
  textHeight: number;
  lineHeightPx: number;
  lines: string[];
  clipped: boolean;
}

/**
 * `scale` draws the same layout (same lines, same positions, measured at
 * document size) into a canvas `scale` times larger or smaller: the view's
 * stand-in, so text is drawn at screen resolution as Photoshop and Photopea
 * draw it, instead of the document raster being resampled. Line breaks are
 * decided at scale 1, so the view never wraps differently from the file.
 */
export function renderTextToCanvas(data: TextData, scale = 1, shift: { x: number; y: number } | null = null, scaleY = scale): RenderedText {
  if (runsFormatted(data.runs)) {
    const pad = textPadding(data.size);
    const r = renderRuns(data, data.runs!, pad, scale, MAX_TEXT_SIDE, MAX_TEXT_PIXELS, shift, scaleY);
    return { canvas: r.canvas, pad, textWidth: r.textWidth, textHeight: r.textHeight, lineHeightPx: data.size * data.lineHeight, lines: data.content.split(/\r?\n/), clipped: r.clipped };
  }
  // A family with a font file is measured and drawn from it (Typr, as
  // Photopea); any other by the browser.
  const tf = typrFont(data.font);
  const measure = tf ? typrMeasureContext(tf, data.size) : ctx2d(newCanvas(1, 1));
  const font = buildCanvasFont(data);
  measure.font = font;

  const rawParagraphs = data.content.split(/\r?\n/);
  const lines = wrapParagraphs(measure, data.content, data.boxWidth, data.letterSpacing);
  const pad = textPadding(data.size);
  const lineHeightPx = Math.max(1, data.size * data.lineHeight);
  const widths = lines.map((line) => measureLineWidth(measure, line, data.letterSpacing));
  const maxMeasured = Math.max(0, ...widths);
  const textWidth = data.boxWidth !== null ? Math.max(1, Math.ceil(data.boxWidth)) : Math.max(1, Math.ceil(maxMeasured));
  const wantedWidth = Math.max(1, textWidth + pad * 2);
  const width = Math.min(MAX_TEXT_SIDE, wantedWidth);
  const textHeight = Math.max(1, Math.ceil(lines.length * lineHeightPx));
  const wantedHeight = Math.max(1, textHeight + pad * 2);
  const height = Math.min(MAX_TEXT_SIDE, Math.floor(MAX_TEXT_PIXELS / width), wantedHeight);

  const clipped = data.content.length > MAX_TEXT_CHARS
    || rawParagraphs.length > MAX_TEXT_LINES
    || lines.length >= MAX_TEXT_LINES
    || width < wantedWidth
    || height < wantedHeight;

  // `shift` (output pixels, under 1) moves the text inside its canvas so the
  // canvas itself can sit on whole screen pixels: see crispTextScene.
  const canvas = newReadableCanvas(Math.max(1, Math.ceil(width * scale) + (shift ? 1 : 0)), Math.max(1, Math.ceil(height * scaleY) + (shift ? 1 : 0)));
  const c = ctx2d(canvas);
  if (shift) c.translate(shift.x, shift.y);
  if (scale !== 1 || scaleY !== 1) c.scale(scale, scaleY);
  c.font = font;
  c.fillStyle = data.color;
  c.textBaseline = 'top';
  c.textAlign = 'left';

  const uniform = Math.abs(scale - scaleY) <= 1e-3;
  const hintedFamily = tf && uniform && data.size * scaleY <= HINTED_TEXT_MAX_PX ? typrHintedFamily(tf) : null;
  let usedTypr = false;
  const verticalPad = Math.max(0, (lineHeightPx - data.size) / 2);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineW = widths[i] ?? 0;
    const x = data.align === 'center'
      ? pad + (textWidth - lineW) / 2
      : data.align === 'right'
        ? pad + (textWidth - lineW)
        : pad;
    if (tf) {
      // The baseline where CSS puts it, so the editor and the layer agree:
      // half the leading above the font's own ascent + descent.
      const asc = tf.hhea.ascender / tf.head.unitsPerEm * data.size, desc = -tf.hhea.descender / tf.head.unitsPerEm * data.size;
      const baseline = pad + i * lineHeightPx + (lineHeightPx - asc - desc) / 2 + asc;
      if (hintedFamily) {
        drawHintedText(c, hintedFamily, line, x, baseline, data.size, data.letterSpacing, { bold: data.weight === 'bold', italic: data.italic }, { syntheticBold: true });
      } else {
        typrDraw(c, tf, line, x, baseline, data.size, data.letterSpacing, { bold: data.weight === 'bold', italic: data.italic });
        usedTypr = true;
      }
      continue;
    }
    const y = pad + i * lineHeightPx + verticalPad;
    if (uniform) {
      drawHintedText(c, data.font, line, x, y, data.size, data.letterSpacing, { bold: data.weight === 'bold', italic: data.italic }, { baseline: 'top' });
    } else {
      drawLineText(c, line, x, y, data.letterSpacing);
    }
  }
  if (usedTypr) sharpenTextAlpha(c, canvas.width, canvas.height, data.size * Math.min(scale, scaleY));

  return { canvas, pad, textWidth, textHeight, lineHeightPx, lines, clipped };
}

/** A context stand-in whose measureText reads the font file, for the shared wrapping code. */
function typrMeasureContext(font: TyprFont, size: number): CanvasRenderingContext2D {
  return { font: '', measureText: (t: string) => ({ width: typrMeasure(font, t, size) }) } as unknown as CanvasRenderingContext2D;
}

export function textLayerName(content: string): string {
  const first = content.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? '';
  return (first || 'Text').slice(0, 30);
}

/**
 * Re-render an editable text layer in place (assigning a fresh CoW canvas),
 * keeping its text origin `anchor` stationary on the page.
 */
export function rerenderTextLayer(
  store: Store,
  layer: Layer,
  next: TextData,
  anchor?: { x: number; y: number },
): { clipped: boolean } {
  const oldPad = layer.text ? textPadding(layer.text.size) : textPadding(next.size);
  const place = placementOf(layer);
  const effectiveAnchor = anchor ?? layerToDoc(place, oldPad, oldPad);

  const rendered = renderTextToCanvas(next);
  const prevName = layer.text ? textLayerName(layer.text.content) : null;
  layer.text = { ...next };
  layer.canvas = rendered.canvas;
  layer.frame = undefined;

  const shift = layerToDoc({ ...place, x: 0, y: 0 }, rendered.pad, rendered.pad);
  layer.x = effectiveAnchor.x - shift.x;
  layer.y = effectiveAnchor.y - shift.y;

  if (!layer.name || layer.name === prevName || /^Text\b/i.test(layer.name)) {
    layer.name = textLayerName(next.content);
  }
  store.touchPixels(layer.canvas);
  return { clipped: rendered.clipped };
}
