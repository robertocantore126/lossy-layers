import { fromPasteRuns, normalizeRuns, runsFormatted, runsToPlain } from '../core/richText';
import type { TextData, TextRun } from '../core/types';
import { htmlToRuns, plainTextToRuns, sanitizeHtml } from './textPaste';

/**
 * The on-canvas text editor's DOM, both ways: runs become paragraphs of
 * styled spans (a paragraph per line, as Chrome's contenteditable makes them
 * on Enter), and what the person typed, pasted or formatted is read back into
 * runs. Only differences from the layer's own font are written on spans, in
 * ems, so the options bar can still change the size of the whole text.
 */

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function spanHtml(run: TextRun): string {
  const css: string[] = [];
  if (run.bold !== undefined) css.push(`font-weight:${run.bold ? 700 : 400}`);
  if (run.italic !== undefined) css.push(`font-style:${run.italic ? 'italic' : 'normal'}`);
  if (run.underline) css.push('text-decoration:underline');
  if (run.color) css.push(`color:${run.color}`);
  if (run.size !== undefined && run.size !== 1) css.push(`font-size:${run.size}em`);
  const text = escapeHtml(run.text);
  return css.length ? `<span style="${css.join(';')}">${text}</span>` : text;
}

/** Runs as editor HTML: one <div> per paragraph, bullets and gaps as data attributes. */
export function runsToHtml(runs: readonly TextRun[]): string {
  const paragraphs: { html: string; list: number; gap: boolean }[] = [{ html: '', list: 0, gap: false }];
  for (const run of runs) {
    run.text.split('\n').forEach((part, i) => {
      if (i > 0) paragraphs.push({ html: '', list: 0, gap: false });
      const p = paragraphs[paragraphs.length - 1]!;
      if (!p.html && i === 0) { if (run.listIndent) p.list = run.listIndent; if (run.paraGap) p.gap = true; }
      if (part) p.html += spanHtml({ ...run, text: part });
    });
  }
  return paragraphs.map((p) => `<div${p.list ? ` data-list="${p.list}"` : ''}${p.gap ? ' data-gap="1"' : ''}>${p.html || '<br>'}</div>`).join('');
}

/** Pasted runs inline, for insertHTML at the caret (paragraph breaks as <br>, bullets as their own divs). */
export function pasteHtml(runs: readonly TextRun[]): string {
  return runs.some((r) => r.listIndent || r.paraGap) ? runsToHtml(runs) : runs.map((r) => r.text.split('\n').map((t) => spanHtml({ ...r, text: t })).join('<br>')).join('');
}

/** Clipboard to runs, by R-node's rules: HTML when the source sent it, else lines and list markers. */
export function clipboardRuns(dt: DataTransfer): TextRun[] {
  const html = dt.getData('text/html');
  const runs = fromPasteRuns(html ? htmlToRuns(sanitizeHtml(html)) : plainTextToRuns(dt.getData('text/plain')));
  // A list's last item ends in a line break; at the end of a paste it is only an empty line.
  const last = runs[runs.length - 1];
  if (last) { last.text = last.text.replace(/\n+$/, ''); if (!last.text) runs.pop(); }
  return runs;
}

/**
 * Put pasted runs where the caret is, replacing the selection, and leave the
 * caret after them. An empty editor takes them as its whole content, one
 * paragraph per line; otherwise they go in where the caret is.
 */
export function insertAtCaret(root: HTMLElement, runs: readonly TextRun[]): void {
  const sel = window.getSelection();
  const inside = !!sel && sel.rangeCount > 0 && root.contains(sel.getRangeAt(0).commonAncestorContainer);
  const range = inside ? sel!.getRangeAt(0) : document.createRange();
  if (!inside) { range.selectNodeContents(root); range.collapse(false); }
  range.deleteContents();
  let end: Node | null;
  if (!root.textContent) {
    root.innerHTML = runsToHtml(runs);
    end = root.lastChild;
  } else {
    const frag = range.createContextualFragment(pasteHtml(runs));
    end = frag.lastChild;
    range.insertNode(frag);
  }
  if (!end || !sel) return;
  const after = document.createRange();
  after.selectNodeContents(end);
  after.collapse(false);
  sel.removeAllRanges();
  sel.addRange(after);
}

const toHex = (css: string): string | null => {
  const m = css.match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/);
  if (!m) return null;
  return '#' + [m[1], m[2], m[3]].map((v) => Math.min(255, +v!).toString(16).padStart(2, '0')).join('');
};

const BLOCK = new Set(['DIV', 'P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'UL', 'OL']);

/**
 * The editor's content as runs, formats read from the computed style of each
 * text node against the editor's own: what Ctrl+B, a pasted span or Chrome's
 * own markup made bold is bold, whatever element it came as.
 */
export function domToRuns(root: HTMLElement, data: TextData): TextRun[] {
  const base = getComputedStyle(root);
  const baseColor = toHex(base.color) ?? data.color.toLowerCase();
  const baseSize = parseFloat(base.fontSize) || data.size;
  const runs: TextRun[] = [];
  let started = false, pendingBreak = false, paraList = 0, paraGap = false;
  const newParagraph = (el: HTMLElement | null): void => {
    if (started) pendingBreak = true;
    paraList = el ? Math.max(0, Math.min(8, parseInt(el.dataset['list'] ?? '0', 10) || 0)) : 0;
    paraGap = !!el && el.dataset['gap'] === '1';
  };
  const emit = (text: string, from: Element): void => {
    const cs = getComputedStyle(from);
    const run: TextRun = { text };
    // Only where it differs from the layer's own: a bold layer can hold a normal word.
    const bold = (parseInt(cs.fontWeight, 10) || 400) >= 600, italic = cs.fontStyle === 'italic';
    if (bold !== (data.weight === 'bold')) run.bold = bold;
    if (italic !== data.italic) run.italic = italic;
    for (let e: Element | null = from; e && e !== root; e = e.parentElement) {
      if (getComputedStyle(e).textDecorationLine.includes('underline')) { run.underline = true; break; }
    }
    const color = toHex(cs.color);
    if (color && color !== baseColor) run.color = color;
    const size = (parseFloat(cs.fontSize) || baseSize) / baseSize;
    if (Math.abs(size - 1) > 0.02) run.size = Math.round(size * 100) / 100;
    if (pendingBreak) { runs.push({ text: '\n' }); pendingBreak = false; }
    if (paraList) { run.listIndent = paraList; paraList = 0; }
    if (paraGap) { run.paraGap = true; paraGap = false; }
    runs.push(run);
    started = true;
  };
  const walk = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = (child.textContent ?? '').replace(/ /g, ' ');
        if (text) emit(text, child.parentElement ?? root);
      } else if (child instanceof HTMLElement) {
        if (child.tagName === 'BR') {
          // A <br> alone in its paragraph only holds the empty line open.
          if (child.parentElement !== root && child.parentElement?.childNodes.length === 1) continue;
          if (pendingBreak) runs.push({ text: '\n' });
          pendingBreak = true; started = true;
          continue;
        }
        if (BLOCK.has(child.tagName)) {
          newParagraph(child);
          // An empty paragraph is an empty line.
          if (!child.textContent) { if (pendingBreak) runs.push({ text: '\n' }); pendingBreak = true; started = true; continue; }
          walk(child);
          continue;
        }
        walk(child);
      }
    }
  };
  walk(root);
  return normalizeRuns(runs);
}

/** The draft's text from the editor: runs only when something is formatted. */
export function readEditor(root: HTMLElement, data: TextData): { content: string; runs: TextRun[] | undefined } {
  const runs = domToRuns(root, data);
  return { content: runsToPlain(runs), runs: runsFormatted(runs) ? runs : undefined };
}
