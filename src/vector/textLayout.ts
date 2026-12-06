/**
 * Text items laid out the way the pixel Text tool lays out a text layer:
 * paragraphs on "\n", formatted runs (bold, italic, underline, colour, size,
 * bullets, paragraph gaps), greedy word wrap inside a box when the item has a
 * width, alignment, line height and letter spacing. The result is written as
 * SVG <text> with one positioned <tspan> per line, so every viewer draws the
 * same lines this editor measured.
 */
import type { TextData, TextRun } from '../core/types';
import type { TextItem } from './model';
import { diagramShapePath, pathCmdsToSvg, shapeInnerInsets } from '../core/diagramShapes';

export const TEXT_LINE_HEIGHT = 1.25;
/** A bullet item's indent per level, in ems (as core/richText). */
const BULLET_EM = 1.3;
/** Extra space above a paragraph that follows a block boundary, in ems. */
const PARA_GAP_EM = 0.45;

export interface TextPiece { text: string; run: TextRun; width: number; px: number }
export interface TextLine { pieces: TextPiece[]; width: number; px: number; indent: number; bullet: boolean; gap: number; top: number; baseline: number; x: number }
export interface TextLayout {
  lines: TextLine[];
  width: number;
  height: number;
  textOffsetX: number;
  textOffsetY: number;
  innerWidth: number;
  contentHeight: number;
}

/** The fields every text item has, old files included. */
export function textProps(it: TextItem): { align: 'left' | 'center' | 'right'; lineHeight: number; letterSpacing: number; boxWidth: number | null } {
  return { align: it.align ?? 'left', lineHeight: it.lineHeight ?? TEXT_LINE_HEIGHT, letterSpacing: it.letterSpacing ?? 0, boxWidth: it.boxWidth ?? null };
}

/** The item's runs: its own, or its plain text as one run. */
export function itemRuns(it: TextItem): TextRun[] {
  return it.runs?.length ? it.runs : [{ text: it.text }];
}

/** The item as the pixel tool's TextData, for the shared editor code (runs to HTML and back). */
export function asTextData(it: TextItem): TextData {
  const p = textProps(it);
  return {
    content: it.text, font: it.font, size: it.size, weight: it.bold ? 'bold' : 'normal', italic: it.italic,
    color: it.fill ?? '#000000', align: p.align, lineHeight: p.lineHeight, letterSpacing: p.letterSpacing, boxWidth: p.boxWidth,
    ...(it.boxHeight !== undefined ? { boxHeight: it.boxHeight } : {}),
    ...(it.shape ? { shape: it.shape } : {}),
    ...(it.runs ? { runs: it.runs } : {}),
  };
}

export function fontFamilyCss(font: string): string {
  const f = font.trim() || 'sans-serif';
  if (['sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'system-ui'].includes(f)) return f;
  return `"${f.replace(/"/g, '')}", sans-serif`;
}

function runStyle(it: TextItem, run: TextRun): { bold: boolean; italic: boolean; px: number } {
  return { bold: run.bold ?? it.bold, italic: run.italic ?? it.italic, px: it.size * (run.size ?? 1) };
}

function canvasFont(it: TextItem, run: TextRun): string {
  const s = runStyle(it, run);
  return `${s.italic ? 'italic ' : ''}${s.bold ? 'bold' : 'normal'} ${s.px}px ${fontFamilyCss(it.font)}`;
}

let ctx: CanvasRenderingContext2D | null = null;
function measurer(): CanvasRenderingContext2D {
  if (!ctx) ctx = document.createElement('canvas').getContext('2d')!;
  return ctx;
}

/** Width of a string, letter spacing included (the browser adds it after every character). */
function measure(text: string, font: string, spacing: number): number {
  const c = measurer();
  c.font = font;
  return c.measureText(text).width + spacing * Array.from(text).length;
}

/** The font's ascent and descent at a size, as CSS places a line's text inside its line box. */
function vMetrics(font: string, px: number): { asc: number; desc: number } {
  const c = measurer();
  c.font = font;
  const m = c.measureText('Hg');
  const asc = m.fontBoundingBoxAscent, desc = m.fontBoundingBoxDescent;
  return Number.isFinite(asc) && Number.isFinite(desc) && asc + desc > 0 ? { asc, desc } : { asc: px * 0.8, desc: px * 0.2 };
}

const cache = new WeakMap<TextItem, TextLayout>();

export function layoutText(it: TextItem): TextLayout {
  const hit = cache.get(it);
  if (hit) return hit;
  const { align, lineHeight, letterSpacing, boxWidth: rawBoxWidth } = textProps(it);
  const insets = it.shape ? shapeInnerInsets(it.shape.kind, it.shape.width, it.shape.height) : null;
  const boxWidth = insets ? Math.max(24, it.shape!.width - insets.padX * 2) : rawBoxWidth;
  const base = it.size;
  const paragraphs: { pieces: { text: string; run: TextRun }[]; listIndent: number; gap: boolean }[] = [{ pieces: [], listIndent: 0, gap: false }];
  for (const run of itemRuns(it)) {
    run.text.split('\n').forEach((part, i) => {
      if (i > 0) paragraphs.push({ pieces: [], listIndent: 0, gap: false });
      const p = paragraphs[paragraphs.length - 1]!;
      if (!p.pieces.length && i === 0) {
        if (run.listIndent) p.listIndent = run.listIndent;
        if (run.paraGap) p.gap = true;
      }
      if (part) p.pieces.push({ text: part, run });
    });
  }
  const lines: TextLine[] = [];
  for (const para of paragraphs) {
    const indent = para.listIndent * BULLET_EM * base;
    const limit = boxWidth === null ? Infinity : Math.max(1, boxWidth - indent);
    const fresh = (bullet: boolean, gap: number): TextLine => ({ pieces: [], width: 0, px: 0, indent, bullet, gap, top: 0, baseline: 0, x: 0 });
    let line = fresh(para.listIndent > 0, para.gap ? PARA_GAP_EM * base : 0);
    const push = (): void => {
      // Trailing spaces hang past the line end, as in CSS: no width, no alignment.
      for (let last = line.pieces[line.pieces.length - 1]; last && /\s$/.test(last.text); last = line.pieces[line.pieces.length - 1]) {
        const trimmed = last.text.replace(/\s+$/, '');
        const w = trimmed ? measure(trimmed, canvasFont(it, last.run), letterSpacing) : 0;
        line.width -= last.width - w;
        if (!trimmed) { line.pieces.pop(); continue; }
        last.width = w;
        last.text = trimmed;
        break;
      }
      if (!line.px) line.px = base;
      lines.push(line);
      line = fresh(false, 0);
    };
    const add = (text: string, run: TextRun, width: number): void => {
      const px = runStyle(it, run).px;
      const prev = line.pieces[line.pieces.length - 1];
      // Words of one run on one line are one piece: fewer tspans, same picture.
      if (prev && prev.run === run) { prev.text += text; prev.width += width; }
      else line.pieces.push({ text, run, width, px });
      line.width += width;
      line.px = Math.max(line.px, px);
    };
    for (const { text, run } of para.pieces) {
      const font = canvasFont(it, run);
      for (const token of text.split(/(\s+)/).filter((t) => t.length > 0)) {
        const w = measure(token, font, letterSpacing);
        const space = /^\s+$/.test(token);
        if (line.width + w <= limit || (!line.pieces.length && space)) { add(token, run, w); continue; }
        if (space) { push(); continue; }
        if (line.pieces.length) push();
        if (w <= limit) { add(token, run, w); continue; }
        // A word longer than the box breaks between characters.
        let chunk = '';
        for (const ch of Array.from(token)) {
          if (chunk && measure(chunk + ch, font, letterSpacing) > limit) { add(chunk, run, measure(chunk, font, letterSpacing)); push(); chunk = ch; }
          else chunk += ch;
        }
        if (chunk) add(chunk, run, measure(chunk, font, letterSpacing));
      }
    }
    push();
  }
  const widest = Math.max(1, ...lines.map((l) => l.indent + l.width));
  const width = boxWidth ?? widest;
  let y = 0;
  for (const l of lines) {
    y += l.gap;
    const lineH = l.px * lineHeight;
    // The tallest run of the line sets its box; its text sits in it as CSS places it.
    const tall = l.pieces.reduce<TextPiece | null>((a, p) => (!a || p.px > a.px ? p : a), null);
    const { asc, desc } = vMetrics(canvasFont(it, tall?.run ?? { text: '' }), l.px);
    l.top = y;
    l.baseline = y + (lineH - (asc + desc)) / 2 + asc;
    const room = width - l.indent;
    l.x = l.indent + (align === 'center' ? (room - l.width) / 2 : align === 'right' ? room - l.width : 0);
    y += lineH;
  }
  const contentHeight = Math.max(base * lineHeight, y);
  const effW = it.shape ? it.shape.width : width;
  const effH = it.shape && insets
    ? Math.max(it.shape.height, Math.ceil(contentHeight + insets.padY * 2))
    : (it.boxHeight != null ? Math.max(contentHeight, it.boxHeight) : contentHeight);
  const textOffsetX = insets ? insets.padX : 0;
  const textOffsetY = insets
    ? insets.padY + Math.max(0, (effH - insets.padY * 2 - contentHeight) * (0.5 + (insets.bottomBias ?? 0)))
    : (it.boxHeight != null ? Math.max(0, (effH - contentHeight) / 2) : 0);
  const out: TextLayout = { lines, width: effW, height: effH, textOffsetX, textOffsetY, innerWidth: width, contentHeight };
  cache.set(it, out);
  return out;
}

const n = (v: number): string => String(Math.round(v * 1000) / 1000);
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The <text> element (or shape+text group): a tspan per piece, the first of each line placed at its start. */
export function textMarkup(it: TextItem, style: string): string {
  const { letterSpacing } = textProps(it);
  const L = layoutText(it);
  let body = '';
  for (const l of L.lines) {
    if (l.bullet) {
      const first = l.pieces[0]?.run ?? { text: '' };
      body += `<tspan x="${n(it.x + L.textOffsetX + l.indent - BULLET_EM * it.size * 0.7)}" y="${n(it.y + L.textOffsetY + l.baseline)}"${pieceAttrs(it, first)} letter-spacing="0">•</tspan>`;
    }
    l.pieces.forEach((p, i) => {
      const at = i === 0 ? ` x="${n(it.x + L.textOffsetX + l.x)}" y="${n(it.y + L.textOffsetY + l.baseline)}"` : '';
      body += `<tspan${at}${pieceAttrs(it, p.run)}>${esc(p.text)}</tspan>`;
    });
  }
  const fam = esc(fontFamilyCss(it.font).replace(/"/g, "'"));
  const textAttrs = `font-family="${fam}" font-size="${n(it.size)}"${it.bold ? ' font-weight="bold"' : ''}${it.italic ? ' font-style="italic"' : ''}${letterSpacing ? ` letter-spacing="${n(letterSpacing)}"` : ''} xml:space="preserve"`;
  if (!it.shape) {
    return `<text ${textAttrs} ${style}>${body}</text>`;
  }
  const { outline, detail } = diagramShapePath(it.shape.kind, it.x, it.y, L.width, L.height);
  const fill = it.shape.fill && it.shape.fill !== 'none' && it.shape.fill !== 'transparent' ? esc(it.shape.fill) : 'none';
  const sw = Number.isFinite(it.shape.strokeWidth) ? Math.max(0, it.shape.strokeWidth) : 2;
  const hasStroke = sw > 0 && it.shape.stroke && it.shape.stroke !== 'none' && it.shape.stroke !== 'transparent';
  const strokeAttrs = hasStroke
    ? ` stroke="${esc(it.shape.stroke)}" stroke-width="${n(sw)}" stroke-linecap="round" stroke-linejoin="round"`
    : ' stroke="none"';
  const detailPath = detail.length && hasStroke ? `<path d="${pathCmdsToSvg(detail)}" fill="none"${strokeAttrs}/>` : '';
  const textEl = it.text ? `<text ${textAttrs} fill="${esc(it.fill ?? '#1e293b')}" stroke="none">${body}</text>` : '';
  const op = it.opacity < 1 ? ` opacity="${n(it.opacity)}"` : '';
  return `<g${op}><path d="${pathCmdsToSvg(outline)}" fill="${fill}"${strokeAttrs}/>${detailPath}${textEl}</g>`;
}

function pieceAttrs(it: TextItem, run: TextRun): string {
  let a = '';
  if (run.bold !== undefined && run.bold !== it.bold) a += ` font-weight="${run.bold ? 'bold' : 'normal'}"`;
  if (run.italic !== undefined && run.italic !== it.italic) a += ` font-style="${run.italic ? 'italic' : 'normal'}"`;
  if (run.size !== undefined && run.size !== 1) a += ` font-size="${n(it.size * run.size)}"`;
  if (run.color) a += ` fill="${esc(run.color)}"`;
  if (run.underline) a += ' text-decoration="underline"';
  return a;
}
