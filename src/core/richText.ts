import { ctx2d, newCanvas, newReadableCanvas } from './canvas';
import type { TextData, TextRun } from './types';
import { drawShapeContainer } from './diagramShapes';
import { drawHintedText, HINTED_TEXT_MAX_PX, sharpenTextAlpha, typrDraw, typrFont, typrHintedFamily, typrMeasure } from './fontEngine';
import { shapeLayoutMetrics } from './text';

/**
 * Formatted text for text layers: runs of characters that share a format
 * (bold, italic, underline, colour, size), with paragraphs split on "\n",
 * bullet items and a paragraph gap, the shape R-node uses for its topics.
 *
 * A layer whose text has no formatting keeps `runs` absent and is drawn by the
 * plain path in text.ts, byte for byte as before; runs are drawn here.
 */

/** R-node's run as its paste sanitizer emits it: size in px, not a multiplier. */
export interface PasteRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  color?: string;
  fontSize?: number;
  paraGap?: boolean;
  listIndent?: number;
}

/** The body size R-node's pasted px sizes are measured against (the browser's default). */
const PASTE_BASE_PX = 16;
/** A bullet item's indent per level, in ems of the layer's size. */
const BULLET_EM = 1.3;
/** Extra space above a paragraph that follows a block boundary, in ems. */
const PARA_GAP_EM = 0.45;
const MAX_RUN_SIZE = 8;

function sameFormat(a: { bold?: boolean; italic?: boolean; underline?: boolean; color?: string; paraGap?: boolean; listIndent?: number }, b: typeof a, sizeA?: number, sizeB?: number): boolean {
  return (a.bold ?? null) === (b.bold ?? null) && (a.italic ?? null) === (b.italic ?? null)
    && (a.underline ?? false) === (b.underline ?? false) && (a.color ?? null) === (b.color ?? null)
    && (sizeA ?? null) === (sizeB ?? null) && (a.paraGap ?? false) === (b.paraGap ?? false)
    && (a.listIndent ?? null) === (b.listIndent ?? null);
}

/** R-node's normalizeRuns: drop empty runs, merge neighbours of one format. */
export function normalizePasteRuns(runs: PasteRun[]): PasteRun[] {
  const out: PasteRun[] = [];
  for (const run of runs) {
    if (!run || run.text.length === 0) continue;
    const prev = out[out.length - 1];
    if (prev && sameFormat(prev, run, prev.fontSize, run.fontSize)) prev.text += run.text;
    else out.push({ ...run });
  }
  return out;
}

/** Drop empty runs and merge neighbours of one format. */
export function normalizeRuns(runs: readonly TextRun[]): TextRun[] {
  const out: TextRun[] = [];
  for (const run of runs) {
    if (!run || !run.text) continue;
    const prev = out[out.length - 1];
    // A run that starts a list item or a gapped paragraph keeps its own start.
    if (prev && !run.listIndent && !run.paraGap && sameFormat({ ...prev, listIndent: undefined, paraGap: undefined }, run, prev.size, run.size)) prev.text += run.text;
    else out.push({ ...run });
  }
  return out;
}

/** Pasted runs in Lossy's form: sizes become multiples of the layer's size. */
export function fromPasteRuns(runs: readonly PasteRun[]): TextRun[] {
  const sizes = runs.filter((r) => r.text.trim().length > 0 && r.fontSize).map((r) => r.fontSize!);
  const hasUnstyledBody = runs.some((r) => r.text.trim().length > 0 && !r.fontSize);
  const basePx = !hasUnstyledBody && sizes.length > 0 ? Math.max(PASTE_BASE_PX, Math.min(...sizes)) : PASTE_BASE_PX;
  return normalizeRuns(runs.map((r) => {
    const out: TextRun = { text: r.text };
    if (r.bold) out.bold = true;
    if (r.italic) out.italic = true;
    if (r.underline) out.underline = true;
    if (r.color) out.color = r.color;
    if (r.fontSize) {
      const ratio = Math.max(0.65, Math.min(2.4, Math.round((r.fontSize / basePx) * 100) / 100));
      if (Math.abs(ratio - 1) > 0.02) out.size = ratio;
    }
    if (r.paraGap) out.paraGap = true;
    if (r.listIndent) out.listIndent = r.listIndent;
    return out;
  }));
}

export function runsToPlain(runs: readonly TextRun[]): string {
  return runs.map((r) => r.text).join('');
}

/** True when the runs carry anything plain text cannot (a format, a bullet, a gap). */
export function runsFormatted(runs: readonly TextRun[] | undefined): boolean {
  return !!runs && runs.some((r) => r.bold !== undefined || r.italic !== undefined || r.underline || r.color || (r.size !== undefined && r.size !== 1) || r.paraGap || r.listIndent);
}

/** Validated runs from a file, or null when any run is malformed. */
export function normalizeRunsData(raw: unknown): TextRun[] | null {
  if (!Array.isArray(raw)) return null;
  const out: TextRun[] = [];
  for (const r of raw) {
    if (typeof r !== 'object' || r === null || typeof (r as TextRun).text !== 'string') return null;
    const x = r as TextRun, run: TextRun = { text: x.text };
    if (typeof x.bold === 'boolean') run.bold = x.bold;
    if (typeof x.italic === 'boolean') run.italic = x.italic;
    if (x.underline === true) run.underline = true;
    if (typeof x.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(x.color)) run.color = x.color;
    if (typeof x.size === 'number' && Number.isFinite(x.size) && x.size > 0 && x.size <= MAX_RUN_SIZE) run.size = x.size;
    if (x.paraGap === true) run.paraGap = true;
    if (typeof x.listIndent === 'number' && Number.isInteger(x.listIndent) && x.listIndent >= 1 && x.listIndent <= 8) run.listIndent = x.listIndent;
    out.push(run);
  }
  return out;
}

export function runsEqual(a: readonly TextRun[] | undefined, b: readonly TextRun[] | undefined): boolean {
  if (!a || !b) return !a && !b;
  // Field by field: the same runs read back from a file list their keys in
  // another order, which JSON.stringify counted as a change.
  return a.length === b.length && a.every((r, i) => r.text === b[i]!.text && sameFormat(r, b[i]!, r.size, b[i]!.size));
}

function familyOf(font: string): string {
  const clean = font.trim() || 'sans-serif';
  if (['sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'system-ui'].includes(clean) || /^['"].*['"]$/.test(clean)) return clean;
  return `"${clean.replace(/"/g, '\\"')}"`;
}

/** The canvas font of one run on a layer. */
export function runFont(data: TextData, run: TextRun): string {
  const size = data.size * (run.size ?? 1);
  const italic = run.italic ?? data.italic, weight = run.bold === undefined ? data.weight : run.bold ? 'bold' : 'normal';
  return `${italic ? 'italic ' : ''}${weight} ${size}px ${familyOf(data.font)}`;
}

interface Piece { text: string; run: TextRun; width: number; font: string; px: number }
interface Line { pieces: Piece[]; width: number; px: number; indent: number; bullet: boolean; gap: number }

/** Lay out runs: paragraphs on "\n", greedy word wrap across runs inside the box. */
function layout(c: CanvasRenderingContext2D, data: TextData, runs: readonly TextRun[]): Line[] {
  const tf = typrFont(data.font);
  const measure = (text: string, font: string): number => {
    // With a font file every run is measured from it, at its own size.
    if (tf) return typrMeasure(tf, text, parseFloat(font.replace(/^(italic )?(bold|normal) /, '')) || data.size, data.letterSpacing);
    c.font = font;
    return c.measureText(text).width;
  };
  // Paragraphs: each run split on its newlines.
  const paragraphs: { pieces: { text: string; run: TextRun }[]; listIndent: number; gap: boolean }[] = [{ pieces: [], listIndent: 0, gap: false }];
  for (const run of runs) {
    const parts = run.text.split('\n');
    parts.forEach((part, i) => {
      if (i > 0) paragraphs.push({ pieces: [], listIndent: 0, gap: false });
      const p = paragraphs[paragraphs.length - 1]!;
      if (!p.pieces.length) {
        if (run.listIndent && i === 0) p.listIndent = run.listIndent;
        if (run.paraGap && i === 0) p.gap = true;
      }
      if (part) p.pieces.push({ text: part, run });
    });
  }
  const lines: Line[] = [];
  const base = data.size;
  for (const para of paragraphs) {
    const indent = para.listIndent * BULLET_EM * base;
    const limit = data.boxWidth === null ? Infinity : Math.max(1, data.boxWidth - indent);
    let line: Line = { pieces: [], width: 0, px: 0, indent, bullet: para.listIndent > 0, gap: para.gap ? PARA_GAP_EM * base : 0 };
    const pushLine = (): void => {
      if (!line.px) line.px = base;
      lines.push(line);
      line = { pieces: [], width: 0, px: 0, indent, bullet: false, gap: 0 };
    };
    const add = (text: string, run: TextRun): void => {
      const font = runFont(data, run), width = measure(text, font), px = base * (run.size ?? 1);
      line.pieces.push({ text, run, width, font, px });
      line.width += width;
      line.px = Math.max(line.px, px);
    };
    for (const { text, run } of para.pieces) {
      const font = runFont(data, run);
      for (const token of text.split(/(\s+)/).filter((t) => t.length > 0)) {
        const w = measure(token, font);
        if (line.width + w <= limit || (!line.pieces.length && /^\s+$/.test(token))) { add(token, run); continue; }
        if (/^\s+$/.test(token)) { pushLine(); continue; }
        if (line.pieces.length) pushLine();
        if (w <= limit) { add(token, run); continue; }
        // A word longer than the box breaks between characters.
        let chunk = '';
        for (const ch of Array.from(token)) {
          if (chunk && measure(chunk + ch, font) > limit) { add(chunk, run); pushLine(); chunk = ch; }
          else chunk += ch;
        }
        if (chunk) add(chunk, run);
      }
    }
    // Trailing spaces do not count toward alignment.
    const last = line.pieces[line.pieces.length - 1];
    if (last && /^\s+$/.test(last.text) && line.pieces.length > 1) { line.width -= last.width; line.pieces.pop(); }
    pushLine();
  }
  return lines;
}

export interface RichRendered {
  canvas: HTMLCanvasElement;
  pad: number;
  textWidth: number;
  textHeight: number;
}

/**
 * Draw runs at `scale` into a canvas with `pad` around the text, as the plain
 * path does: the layout is measured at scale 1, so a view drawn at another
 * scale wraps exactly as the file does.
 */
export function renderRuns(data: TextData, runs: readonly TextRun[], pad: number, scale: number, maxSide: number, maxPixels: number, shift: { x: number; y: number } | null = null, scaleY = scale, maxHeight?: number): RichRendered & { clipped: boolean; overflowed: boolean } {
  const c0 = ctx2d(newCanvas(1, 1));
  if ('letterSpacing' in c0) (c0 as unknown as { letterSpacing: string }).letterSpacing = `${data.letterSpacing}px`;
  const shape = data.shape;
  const effectiveData = shape ? { ...data, boxWidth: shapeLayoutMetrics(shape, 0).innerW } : data;
  const lines = layout(c0, effectiveData, runs);
  const widest = Math.max(1, ...lines.map((l) => l.indent + l.width));
  const hasContent = data.content.trim().length > 0;
  let measuredH = 0;
  if (hasContent) {
    for (const l of lines) measuredH += l.gap + l.px * data.lineHeight;
    measuredH = Math.max(1, Math.ceil(measuredH));
  }
  const metrics = shape ? shapeLayoutMetrics(shape, measuredH) : null;
  const effectivePad = metrics ? metrics.strokeMargin : pad;
  const textWidth = metrics
    ? metrics.innerW
    : (data.boxWidth !== null ? Math.max(1, Math.ceil(data.boxWidth)) : Math.ceil(widest));
  const textHeight = Math.max(1, measuredH);
  const effectiveBoxH = !metrics && data.boxHeight != null ? Math.max(Math.round(data.boxHeight), textHeight) : textHeight;
  const wantW = metrics ? metrics.outerW + effectivePad * 2 : textWidth + effectivePad * 2;
  const wantH = metrics ? metrics.outerH + effectivePad * 2 : effectiveBoxH + effectivePad * 2;
  const hardMaxH = Math.min(maxSide, Math.floor(maxPixels / Math.min(maxSide, wantW)));
  const maxPageH = maxHeight !== undefined ? Math.max(1, Math.floor(maxHeight)) : Infinity;
  // Measured against the page, never cut by it (see renderTextToCanvas).
  const width = Math.min(maxSide, wantW), height = Math.min(hardMaxH, wantH);
  const canvas = newReadableCanvas(Math.max(1, Math.ceil(width * scale) + (shift ? 1 : 0)), Math.max(1, Math.ceil(height * scaleY) + (shift ? 1 : 0)));
  const c = ctx2d(canvas);
  if (shift) c.translate(shift.x, shift.y);
  if (scale !== 1 || scaleY !== 1) c.scale(scale, scaleY);
  if (shape && metrics) {
    drawShapeContainer(c, shape, effectivePad, effectivePad, metrics.outerW, metrics.outerH);
  }
  if (!hasContent && shape) {
    return { canvas, pad: effectivePad, textWidth, textHeight: Math.max(1, metrics!.outerH), clipped: width < wantW || hardMaxH < wantH, overflowed: maxHeight !== undefined && wantH > maxPageH };
  }
  if ('letterSpacing' in c) (c as unknown as { letterSpacing: string }).letterSpacing = `${data.letterSpacing}px`;
  c.textBaseline = 'alphabetic';
  c.textAlign = 'left';
  const tf = typrFont(data.font);
  const uniform = Math.abs(scale - scaleY) <= 1e-3;
  const hintedFamily = tf && uniform ? typrHintedFamily(tf) : null;
  let usedTypr = false;
  const drawSegment = (text: string, posX: number, baseline: number, pxSize: number, ls: number, st: { bold: boolean; italic: boolean }): void => {
    if (tf) {
      if (hintedFamily && pxSize * scaleY <= HINTED_TEXT_MAX_PX) {
        drawHintedText(c, hintedFamily, text, posX, baseline, pxSize, ls, st, { syntheticBold: true });
      } else {
        typrDraw(c, tf, text, posX, baseline, pxSize, ls, st);
        usedTypr = true;
      }
    } else if (uniform) {
      drawHintedText(c, data.font, text, posX, baseline, pxSize, ls, st);
    } else {
      c.fillText(text, posX, baseline);
    }
  };
  const ascR = tf ? tf.hhea.ascender / tf.head.unitsPerEm : 0.8, descR = tf ? -tf.hhea.descender / tf.head.unitsPerEm : 0.2;
  const originX = metrics ? metrics.textOriginX : effectivePad;
  let y = metrics ? metrics.textOriginY : effectivePad + Math.max(0, (effectiveBoxH - textHeight) / 2);
  for (const line of lines) {
    y += line.gap;
    const lineH = line.px * data.lineHeight;
    // CSS's rule (half the leading above ascent + descent), so the editor and the layer agree.
    const baseline = y + (lineH - (ascR + descR) * line.px) / 2 + ascR * line.px;
    const room = textWidth - line.indent;
    let x = originX + line.indent + (data.align === 'center' ? (room - line.width) / 2 : data.align === 'right' ? room - line.width : 0);
    const style = (run: TextRun): { bold: boolean; italic: boolean } => ({ bold: run.bold ?? data.weight === 'bold', italic: run.italic ?? data.italic });
    if (line.bullet) {
      const first = line.pieces[0]?.run ?? { text: '' };
      c.font = runFont(data, first);
      c.fillStyle = first.color ?? data.color;
      drawSegment('•', originX + line.indent - BULLET_EM * data.size * 0.7, baseline, data.size * (first.size ?? 1), 0, style(first));
    }
    for (const p of line.pieces) {
      c.font = p.font;
      c.fillStyle = p.run.color ?? data.color;
      drawSegment(p.text, x, baseline, p.px, data.letterSpacing, style(p.run));
      if (p.run.underline) {
        const m = c.getTransform();
        const ux = Math.round(m.a * x + m.e);
        const ux2 = Math.round(m.a * (x + p.width) + m.e);
        const uy = Math.round(m.d * (baseline + p.px * 0.1) + m.f);
        const uh = Math.max(1, Math.round(p.px * m.d / 15));
        c.save(); c.setTransform(1, 0, 0, 1, 0, 0);
        c.fillRect(ux, uy, Math.max(1, ux2 - ux), uh);
        c.restore();
      }
      x += p.width;
    }
    y += lineH;
  }
  if (usedTypr) sharpenTextAlpha(c, canvas.width, canvas.height, data.size * Math.min(scale, scaleY));
  return { canvas, pad: effectivePad, textWidth, textHeight, clipped: width < wantW || hardMaxH < wantH, overflowed: maxHeight !== undefined && wantH > maxPageH };
}
