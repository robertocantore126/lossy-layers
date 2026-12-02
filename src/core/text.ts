import { ctx2d, newCanvas, newReadableCanvas } from './canvas';
import type { Store } from './store';
import { rasterRef } from './tiles/layer';
import { layerToDoc, placementOf } from './transform';
import type { Layer, TextAlign, TextData, TextShapeData } from './types';
import { drawShapeContainer, isTextShapeKind, SHAPE_LABELS, shapeInnerInsets } from './diagramShapes';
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
  size: 20,
  weight: 'normal',
  italic: false,
  color: '#000000',
  align: 'left',
  lineHeight: 1.25,
  letterSpacing: 0,
  boxWidth: null,
};

export function textPadding(size: number): number {
  return Math.max(4, Math.ceil(size * 0.3));
}

export function textLayerPad(data: Pick<TextData, 'size' | 'shape'>): number {
  if (data.shape) return Math.ceil(Math.max(2, data.shape.strokeWidth) + 2);
  return textPadding(data.size);
}

export interface ShapeLayoutMetrics {
  strokeMargin: number;
  outerW: number;
  outerH: number;
  padX: number;
  padY: number;
  innerW: number;
  textOriginX: number;
  textOriginY: number;
}

export function shapeInnerWidth(shape: Pick<TextShapeData, 'kind' | 'width' | 'height'>): number {
  const outerW = Math.max(40, Math.round(shape.width));
  const outerH = Math.max(32, Math.round(shape.height));
  const { padX } = shapeInnerInsets(shape.kind, outerW, outerH);
  return Math.max(24, outerW - padX * 2);
}

export function shapeLayoutMetrics(shape: TextShapeData, measuredTextHeight: number): ShapeLayoutMetrics {
  const strokeMargin = Math.ceil(Math.max(2, shape.strokeWidth) + 2);
  const outerW = Math.max(40, Math.round(shape.width));
  const baseH = Math.max(32, Math.round(shape.height));
  const { padX, padY, bottomBias = 0 } = shapeInnerInsets(shape.kind, outerW, baseH);
  const innerW = Math.max(24, outerW - padX * 2);
  const outerH = Math.max(baseH, Math.ceil(measuredTextHeight + padY * 2));
  const slackY = Math.max(0, outerH - padY * 2 - measuredTextHeight);
  const rawY = padY + slackY * (0.5 + bottomBias);
  const clampedY = Math.max(padY, Math.min(outerH - padY - measuredTextHeight, rawY));
  return {
    strokeMargin,
    outerW,
    outerH,
    padX,
    padY,
    innerW,
    textOriginX: strokeMargin + padX,
    textOriginY: strokeMargin + clampedY,
  };
}

export function fontCssFamily(font: string): string {
  const clean = font.trim() || 'sans-serif';
  if (GENERIC_FAMILIES.has(clean) || /^['"].*['"]$/.test(clean)) return clean;
  return `"${clean.replace(/"/g, '\\"')}"`;
}

export function buildCanvasFont(data: Pick<TextData, 'font' | 'size' | 'weight' | 'italic'>): string {
  return `${data.italic ? 'italic ' : ''}${data.weight} ${data.size}px ${fontCssFamily(data.font)}`;
}

function normalizeShapeData(raw: unknown): TextShapeData | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const s = raw as Partial<TextShapeData>;
  if (!isTextShapeKind(s.kind)) return null;
  if (typeof s.width !== 'number' || !Number.isFinite(s.width) || s.width < 16 || s.width > MAX_TEXT_SIDE) return null;
  if (typeof s.height !== 'number' || !Number.isFinite(s.height) || s.height < 16 || s.height > MAX_TEXT_SIDE) return null;
  if (typeof s.fill !== 'string' || typeof s.stroke !== 'string') return null;
  const sw = s.strokeWidth ?? 2;
  if (typeof sw !== 'number' || !Number.isFinite(sw) || sw < 0 || sw > 100) return null;
  return {
    kind: s.kind,
    width: Math.round(s.width),
    height: Math.round(s.height),
    fill: s.fill,
    stroke: s.stroke,
    strokeWidth: sw,
  };
}

export function equalShapeData(a: TextShapeData | undefined, b: TextShapeData | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.kind === b.kind
    && a.width === b.width
    && a.height === b.height
    && a.fill === b.fill
    && a.stroke === b.stroke
    && a.strokeWidth === b.strokeWidth;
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
  if (r.boxHeight !== undefined && r.boxHeight !== null && (typeof r.boxHeight !== 'number' || !Number.isFinite(r.boxHeight) || r.boxHeight <= 0 || r.boxHeight > MAX_TEXT_SIDE)) {
    return null;
  }
  const runs = r.runs === undefined ? undefined : normalizeRunsData(r.runs);
  if (runs === null) return null;
  const shape = r.shape === undefined ? undefined : normalizeShapeData(r.shape);
  if (shape === null) return null;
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
    ...(r.boxHeight !== undefined && r.boxHeight !== null ? { boxHeight: Math.round(r.boxHeight) } : {}),
    ...(runs && runs.length ? { runs } : {}),
    ...(shape ? { shape } : {}),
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
    && (a.boxHeight ?? null) === (b.boxHeight ?? null)
    && runsEqual(a.runs, b.runs)
    && equalShapeData(a.shape, b.shape);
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
  overflowed: boolean;
}

/**
 * `scale` draws the same layout (same lines, same positions, measured at
 * document size) into a canvas `scale` times larger or smaller: the view's
 * stand-in, so text is drawn at screen resolution as Photoshop and Photopea
 * draw it, instead of the document raster being resampled. Line breaks are
 * decided at scale 1, so the view never wraps differently from the file.
 */
export function renderTextToCanvas(data: TextData, scale = 1, shift: { x: number; y: number } | null = null, scaleY = scale, maxHeight?: number): RenderedText {
  const shape = data.shape;
  if (runsFormatted(data.runs)) {
    const pad = textLayerPad(data);
    const r = renderRuns(data, data.runs!, pad, scale, MAX_TEXT_SIDE, MAX_TEXT_PIXELS, shift, scaleY, maxHeight);
    return { canvas: r.canvas, pad: r.pad, textWidth: r.textWidth, textHeight: r.textHeight, lineHeightPx: data.size * data.lineHeight, lines: data.content.split(/\r?\n/), clipped: r.clipped, overflowed: r.overflowed };
  }
  // A family with a font file is measured and drawn from it (Typr, as
  // Photopea); any other by the browser.
  const tf = typrFont(data.font);
  const measure = tf ? typrMeasureContext(tf, data.size) : ctx2d(newCanvas(1, 1));
  const font = buildCanvasFont(data);
  measure.font = font;

  const rawParagraphs = data.content.split(/\r?\n/);
  const wrapWidth = shape ? shapeInnerWidth(shape) : data.boxWidth;
  const lines = wrapParagraphs(measure, data.content, wrapWidth, data.letterSpacing);
  const lineHeightPx = Math.max(1, data.size * data.lineHeight);
  const widths = lines.map((line) => measureLineWidth(measure, line, data.letterSpacing));
  const maxMeasured = Math.max(0, ...widths);
  const hasContent = data.content.trim().length > 0;
  const textHeight = hasContent ? Math.max(1, Math.ceil(lines.length * lineHeightPx)) : 0;

  const metrics = shape ? shapeLayoutMetrics(shape, textHeight) : null;
  const pad = metrics ? metrics.strokeMargin : textPadding(data.size);
  const textWidth = metrics
    ? metrics.innerW
    : (data.boxWidth !== null ? Math.max(1, Math.ceil(data.boxWidth)) : Math.max(1, Math.ceil(maxMeasured)));
  const wantedWidth = metrics ? metrics.outerW + pad * 2 : Math.max(1, textWidth + pad * 2);
  const width = Math.min(MAX_TEXT_SIDE, wantedWidth);
  const effectiveBoxH = !metrics && data.boxHeight != null ? Math.max(Math.round(data.boxHeight), Math.max(1, textHeight)) : Math.max(1, textHeight);
  const wantedHeight = metrics ? metrics.outerH + pad * 2 : Math.max(1, effectiveBoxH + pad * 2);
  const hardMaxHeight = Math.min(MAX_TEXT_SIDE, Math.floor(MAX_TEXT_PIXELS / width));
  const pageMaxHeight = maxHeight !== undefined ? Math.max(1, Math.floor(maxHeight)) : Infinity;
  // The page edge does not cut the raster: the composite already ends at the
  // page, and text kept whole shows the rest when the box is moved up, on
  // every path that draws it (move, transform, the crisp view).
  const height = Math.min(hardMaxHeight, wantedHeight);
  const overflowed = maxHeight !== undefined && wantedHeight > pageMaxHeight;

  const clipped = data.content.length > MAX_TEXT_CHARS
    || rawParagraphs.length > MAX_TEXT_LINES
    || lines.length >= MAX_TEXT_LINES
    || width < wantedWidth
    || hardMaxHeight < wantedHeight;

  // `shift` (output pixels, under 1) moves the text inside its canvas so the
  // canvas itself can sit on whole screen pixels: see crispTextScene.
  const canvas = newReadableCanvas(Math.max(1, Math.ceil(width * scale) + (shift ? 1 : 0)), Math.max(1, Math.ceil(height * scaleY) + (shift ? 1 : 0)));
  const c = ctx2d(canvas);
  if (shift) c.translate(shift.x, shift.y);
  if (scale !== 1 || scaleY !== 1) c.scale(scale, scaleY);

  if (shape && metrics) {
    drawShapeContainer(c, shape, pad, pad, metrics.outerW, metrics.outerH);
  }
  if (!hasContent && shape) {
    return { canvas, pad, textWidth, textHeight: Math.max(1, metrics!.outerH), lineHeightPx, lines: [''], clipped, overflowed };
  }

  c.font = font;
  c.fillStyle = data.color;
  c.textBaseline = 'top';
  c.textAlign = 'left';

  const originX = metrics ? metrics.textOriginX : pad;
  const originY = metrics ? metrics.textOriginY : pad + Math.max(0, (effectiveBoxH - Math.max(1, textHeight)) / 2);
  const uniform = Math.abs(scale - scaleY) <= 1e-3;
  const hintedFamily = tf && uniform && data.size * scaleY <= HINTED_TEXT_MAX_PX ? typrHintedFamily(tf) : null;
  let usedTypr = false;
  const verticalPad = Math.max(0, (lineHeightPx - data.size) / 2);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineW = widths[i] ?? 0;
    const x = data.align === 'center'
      ? originX + (textWidth - lineW) / 2
      : data.align === 'right'
        ? originX + (textWidth - lineW)
        : originX;
    if (tf) {
      // The baseline where CSS puts it, so the editor and the layer agree:
      // half the leading above the font's own ascent + descent.
      const asc = tf.hhea.ascender / tf.head.unitsPerEm * data.size, desc = -tf.hhea.descender / tf.head.unitsPerEm * data.size;
      const baseline = originY + i * lineHeightPx + (lineHeightPx - asc - desc) / 2 + asc;
      if (hintedFamily) {
        drawHintedText(c, hintedFamily, line, x, baseline, data.size, data.letterSpacing, { bold: data.weight === 'bold', italic: data.italic }, { syntheticBold: true });
      } else {
        typrDraw(c, tf, line, x, baseline, data.size, data.letterSpacing, { bold: data.weight === 'bold', italic: data.italic });
        usedTypr = true;
      }
      continue;
    }
    const y = originY + i * lineHeightPx + verticalPad;
    if (uniform) {
      drawHintedText(c, data.font, line, x, y, data.size, data.letterSpacing, { bold: data.weight === 'bold', italic: data.italic }, { baseline: 'top' });
    } else {
      drawLineText(c, line, x, y, data.letterSpacing);
    }
  }
  if (usedTypr) sharpenTextAlpha(c, canvas.width, canvas.height, data.size * Math.min(scale, scaleY));

  return { canvas, pad, textWidth, textHeight: Math.max(1, textHeight), lineHeightPx, lines, clipped, overflowed };
}

/** A context stand-in whose measureText reads the font file, for the shared wrapping code. */
function typrMeasureContext(font: TyprFont, size: number): CanvasRenderingContext2D {
  return { font: '', measureText: (t: string) => ({ width: typrMeasure(font, t, size) }) } as unknown as CanvasRenderingContext2D;
}

export function textLayerName(content: string, shape?: TextShapeData): string {
  const first = content.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? '';
  if (first) return first.slice(0, 30);
  if (shape) return SHAPE_LABELS[shape.kind];
  return 'Text';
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
  maxHeight?: number,
): { clipped: boolean; overflowed: boolean } {
  const oldPad = layer.text ? textLayerPad(layer.text) : textLayerPad(next);
  const place = placementOf(layer);
  const effectiveAnchor = anchor ?? layerToDoc(place, oldPad, oldPad);

  const rendered = renderTextToCanvas(next, 1, null, 1, maxHeight);
  const prevName = layer.text ? textLayerName(layer.text.content, layer.text.shape) : null;
  const prevDefaultShape = layer.text?.shape ? SHAPE_LABELS[layer.text.shape.kind] : null;
  layer.text = { ...next };
  layer.canvas = rendered.canvas;
  layer.frame = undefined;

  const shift = layerToDoc({ ...place, x: 0, y: 0 }, rendered.pad, rendered.pad);
  layer.x = effectiveAnchor.x - shift.x;
  layer.y = effectiveAnchor.y - shift.y;

  if (!layer.name || layer.name === prevName || layer.name === prevDefaultShape || /^Text\b/i.test(layer.name)) {
    layer.name = textLayerName(next.content, next.shape);
  }
  store.touchPixels(layer.canvas);
  return { clipped: rendered.clipped, overflowed: rendered.overflowed };
}

/**
 * Bake positive vertical layer scaling (or non-uniform shape resizing) into
 * `layer.text` so glyphs and vector shape containers stay crisp at the new
 * size while preserving flips, as in Photopea, Photoshop and R-node.
 */
export function bakeTextScale(
  l: Layer,
  oldScaleX: number,
  oldScaleY: number,
  store: Store,
  anchorMode: 'center' | 'topLeft' = 'center',
): boolean {
  const t = l.text;
  if (!t || !l.scaleX || !l.scaleY || !oldScaleX || !oldScaleY) return false;
  if (Math.abs(l.scaleX - oldScaleX) < 1e-4 && Math.abs(l.scaleY - oldScaleY) < 1e-4) return false;

  const absSX = Math.abs(l.scaleX);
  const absSY = Math.abs(l.scaleY);

  if (t.shape) {
    if (Math.abs(absSX - 1) < 1e-4 && Math.abs(absSY - 1) < 1e-4) return false;
    const oldPlace = placementOf(l);
    const oldRef = rasterRef(l);
    const oldPad = textLayerPad(t);
    const oldCenter = layerToDoc(oldPlace, oldRef.width / 2, oldRef.height / 2);
    const oldAnchor = layerToDoc(oldPlace, oldPad, oldPad);

    const nextShape: TextShapeData = {
      ...t.shape,
      width: Math.max(40, Math.min(MAX_TEXT_SIDE, Math.round(t.shape.width * absSX))),
      height: Math.max(32, Math.min(MAX_TEXT_SIDE, Math.round(t.shape.height * absSY))),
    };
    const nextText: TextData = {
      ...t,
      boxWidth: shapeInnerWidth(nextShape),
      shape: nextShape,
    };
    const rendered = renderTextToCanvas(nextText);
    l.text = nextText;
    l.canvas = rendered.canvas;
    l.frame = undefined;
    l.scaleX = Math.sign(l.scaleX) || 1;
    l.scaleY = Math.sign(l.scaleY) || 1;
    if (anchorMode === 'topLeft') {
      const shift = layerToDoc({ ...placementOf(l), x: 0, y: 0 }, rendered.pad, rendered.pad);
      l.x = Math.round(oldAnchor.x - shift.x);
      l.y = Math.round(oldAnchor.y - shift.y);
    } else {
      const centerShift = layerToDoc({ ...placementOf(l), x: 0, y: 0 }, rendered.canvas.width / 2, rendered.canvas.height / 2);
      l.x = Math.round(oldCenter.x - centerShift.x);
      l.y = Math.round(oldCenter.y - centerShift.y);
    }
    store.touchPixels(l.canvas);
    return true;
  }

  if (Math.abs(absSY - 1) < 1e-4) return false;

  const nextSize = Math.max(4, Math.min(2000, Math.round(t.size * absSY * 10) / 10));
  const baked = nextSize / t.size;
  if (Math.abs(baked - 1) < 1e-4) return false;

  const oldPlace = placementOf(l);
  const oldRef = rasterRef(l);
  const oldPad = textLayerPad(t);
  const oldCenter = layerToDoc(oldPlace, oldRef.width / 2, oldRef.height / 2);
  const oldAnchor = layerToDoc(oldPlace, oldPad, oldPad);

  // Scale boxWidth and letterSpacing by `baked` (the vertical font-size factor),
  // never by factorX, so wrapping line breaks never reflow unexpectedly.
  const nextBoxWidth = t.boxWidth !== null ? Math.max(1, Math.round(t.boxWidth * baked * 10) / 10) : null;
  const nextLetterSpacing = Math.round(t.letterSpacing * baked * 10) / 10;

  let nextScaleX = l.scaleX / baked;
  const nextScaleY = l.scaleY / baked;
  if (Math.sign(nextScaleX) === Math.sign(nextScaleY) && Math.abs(nextScaleX - nextScaleY) < 1e-3) {
    nextScaleX = nextScaleY;
  }

  const nextText: TextData = {
    ...t,
    size: nextSize,
    boxWidth: nextBoxWidth,
    letterSpacing: nextLetterSpacing,
  };

  const rendered = renderTextToCanvas(nextText);
  l.text = nextText;
  l.canvas = rendered.canvas;
  l.frame = undefined;
  l.scaleX = nextScaleX;
  l.scaleY = nextScaleY;

  if (anchorMode === 'topLeft') {
    const shift = layerToDoc({ ...placementOf(l), x: 0, y: 0 }, rendered.pad, rendered.pad);
    l.x = Math.round(oldAnchor.x - shift.x);
    l.y = Math.round(oldAnchor.y - shift.y);
  } else {
    const centerShift = layerToDoc({ ...placementOf(l), x: 0, y: 0 }, rendered.canvas.width / 2, rendered.canvas.height / 2);
    l.x = Math.round(oldCenter.x - centerShift.x);
    l.y = Math.round(oldCenter.y - centerShift.y);
  }
  store.touchPixels(l.canvas);
  return true;
}
