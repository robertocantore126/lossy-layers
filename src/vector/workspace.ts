/**
 * The vector document's editor: an SVG artboard with its own tools, panels
 * and history, shown in place of the raster workspace while a vector document
 * is open. The menu bar stays the app's; `App` routes the commands that make
 * sense here (files, undo, clipboard, select) to `command()`.
 *
 * What is on screen is the document's own SVG, so what you see is what the
 * saved file draws. Handles and boxes live in a second layer in screen
 * coordinates, so they keep their size at every zoom.
 */

import { askSaveChanges } from '../ui/askSaveChanges';
import { el, svgIcon } from '../ui/controls';
import { canWrite, pickSave, writeText } from '../io/fileAccess';
import {
  FONTS, IDENTITY, apply, blankDoc, corner, fromSvg, invert, mul, newId, pathData, placeBox, rotateAbout, scaleAbout,
  shapeMarkup, smoothPath, textBox, toPath, toSvg, translate, union,
  type Box, type ImageItem, type LineItem, type Mat, type PathItem, type PathNode, type Pt, type TextItem, type VItem, type VectorDoc,
} from './model';
import { asTextData, fontFamilyCss, layoutText, textProps, TEXT_LINE_HEIGHT } from './textLayout';
import { clipboardRuns, insertAtCaret, readEditor, runsToHtml } from '../tools/textRich';
import { runsEqual, runsFormatted, runsToPlain } from '../core/richText';
import type { TextRun } from '../core/types';
import './vector.css';

const NS = 'http://www.w3.org/2000/svg';

export interface VectorHost {
  status(text: string): void;
  /** Hand a flattened picture of the artboard to the raster side as a new pixel document. */
  rasterize(img: HTMLImageElement, width: number, height: number, name: string): void;
  /** Title or dirty state changed. */
  changed(): void;
}

type ToolId = 'select' | 'node' | 'pen' | 'pencil' | 'rect' | 'ellipse' | 'line' | 'text' | 'hand';

interface ToolDef { id: ToolId; label: string; key: string; icon: string }

const TOOLS: ToolDef[] = [
  { id: 'select', label: 'Selection', key: 'V', icon: '<path d="M4 2l9 6-4 1 2.5 5-1.8.9L7.2 10 4 13z" fill="currentColor"/>' },
  { id: 'node', label: 'Direct Selection (points)', key: 'A', icon: '<path d="M4 2l9 6-4 1 2.5 5-1.8.9L7.2 10 4 13z" fill="none" stroke="currentColor" stroke-width="1.2"/>' },
  { id: 'pen', label: 'Pen', key: 'P', icon: '<path d="M8 1.5l4.5 7-2.5 5h-4L3.5 8.5z" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="8" cy="8" r="1.2" fill="currentColor"/><path d="M6 13.5h4v1.5H6z" fill="currentColor"/>' },
  { id: 'pencil', label: 'Pencil (freehand)', key: 'N', icon: '<path d="M3 13l1-3.5 7-7 2.5 2.5-7 7z" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M3 13l2.2-.9-1.3-1.3z" fill="currentColor"/>' },
  { id: 'rect', label: 'Rectangle', key: 'M', icon: '<rect x="2.5" y="3.5" width="11" height="9" fill="none" stroke="currentColor" stroke-width="1.3"/>' },
  { id: 'ellipse', label: 'Ellipse', key: 'L', icon: '<ellipse cx="8" cy="8" rx="5.5" ry="4.5" fill="none" stroke="currentColor" stroke-width="1.3"/>' },
  { id: 'line', label: 'Line / Arrow', key: '\\', icon: '<path d="M3 13L13 3" stroke="currentColor" stroke-width="1.4"/><path d="M13 3l-1 4-3-3z" fill="currentColor"/>' },
  { id: 'text', label: 'Text', key: 'T', icon: '<path d="M3 3h10v2.5h-1.3L11.3 4.3H8.7V12l1.6.5V13H5.7v-.5l1.6-.5V4.3H4.7L4.3 5.5H3z" fill="currentColor"/>' },
  { id: 'hand', label: 'Hand (or hold Space)', key: 'H', icon: '<path d="M5 8V4.2a.9.9 0 011.8 0V7.5V3.2a.9.9 0 011.8 0v4.3V3.8a.9.9 0 011.8 0v4.5-2a.9.9 0 011.8 0V10c0 2.5-1.6 4-4 4-1.8 0-2.8-.8-3.7-2L3.2 9.6a.9.9 0 011.4-1.1z" fill="none" stroke="currentColor" stroke-width="1.1"/>' },
];

interface Style {
  fill: string | null;
  stroke: string | null;
  strokeWidth: number;
  opacity: number;
}

interface TextStyle { size: number; font: string; bold: boolean; italic: boolean; align: 'left' | 'center' | 'right'; lineHeight: number; letterSpacing: number }

/** A point-text paste wider than this becomes a wrapping box (as the pixel tool). */
const AUTO_WRAP = { min: 240, max: 540 };

interface Snapshot { doc: VectorDoc; selection: string[]; state: number }

type Gesture =
  | { kind: 'move'; start: Pt; orig: VItem[]; ids: Set<string>; dup: boolean; moved: boolean }
  | { kind: 'scale'; handle: number; box: Box; orig: VItem[]; ids: Set<string> }
  | { kind: 'rotate'; centre: Pt; a0: number; orig: VItem[]; ids: Set<string> }
  | { kind: 'marquee'; start: Pt; now: Pt; add: boolean; base: Set<string> }
  | { kind: 'pan'; sx: number; sy: number; px: number; py: number }
  | { kind: 'draw'; tool: 'rect' | 'ellipse' | 'line'; start: Pt; now: Pt }
  | { kind: 'pencil'; points: Pt[] }
  | { kind: 'textbox'; start: Pt; now: Pt }
  | { kind: 'wrap'; handle: number; orig: TextItem; startLocal: Pt; w0: number }
  | { kind: 'pen-drag'; node: PathNode }
  | { kind: 'node'; id: string; sub: number; idx: number; part: 'anchor' | 'in' | 'out'; orig: VItem; startLocal: Pt; alt: boolean; moved: boolean };

/** Handle order: nw, n, ne, e, se, s, sw, w. */
const HANDLE_POS: readonly [number, number][] = [[0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1], [0.5, 1], [0, 1], [0, 0.5]];

function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function readDataUrl(file: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error ?? new Error('read failed'));
    r.readAsDataURL(file);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = () => rej(new Error('The picture could not be decoded.'));
    i.src = src;
  });
}

const kindName = (it: VItem): string => ({ path: 'Path', rect: 'Rectangle', ellipse: 'Ellipse', line: 'Line', text: 'Text', image: 'Image', raw: 'Imported' }[it.kind]);

export class VectorWorkspace {
  readonly root = el('div', 'vec-root');
  active = false;
  doc: VectorDoc = blankDoc(1080, 1080, '#ffffff');
  name = 'Untitled';
  handle: FileSystemFileHandle | null = null;

  private selection = new Set<string>();
  private tool: ToolId = 'select';
  /** What new shapes and paths get; the last style edit made with no text selected. */
  private shapeStyle: Style = { fill: '#ffffff', stroke: '#000000', strokeWidth: 2, opacity: 1 };
  /** What new text gets: its colour is the fill. */
  private textDefaults: Style = { fill: '#000000', stroke: null, strokeWidth: 0, opacity: 1 };

  /** The style the options bar shows: the selection's, else what the current tool would draw with. */
  private get style(): Style {
    const one = this.selected().find((i) => i.kind !== 'raw' && i.kind !== 'image');
    if (one) return { fill: one.fill, stroke: one.stroke, strokeWidth: one.strokeWidth, opacity: one.opacity };
    return this.tool === 'text' ? this.textDefaults : this.shapeStyle;
  }
  private textStyle: TextStyle = { size: 20, font: 'DejaVu Sans', bold: false, italic: false, align: 'left', lineHeight: TEXT_LINE_HEIGHT, letterSpacing: 0 };
  private arrows = { start: false, end: true };
  private cornerRadius = 0;
  private smoothing = 2;

  // history
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private state = 0;
  private stateSeq = 0;
  private savedState = 0;
  private pending: Snapshot | null = null;

  // view
  private z = 1;
  private px = 0;
  private py = 0;
  private spaceDown = false;
  private gesture: Gesture | null = null;
  private hover: Pt | null = null;
  private pen: { nodes: PathNode[] } | null = null;
  private nodeSel = new Set<string>();
  private editor: { div: HTMLDivElement; id: string; created: boolean; boxWidth: number | null } | null = null;
  private clip: VItem[] = [];
  private pasteCount = 0;
  private bboxCache = new WeakMap<VItem, Box>();
  private rendered = new Map<string, { item: VItem; g: SVGGElement }>();

  // DOM
  private optBar = el('div', 'optbar-host');
  private optLabel = el('span', 'opt-tool');
  private toolButtons = new Map<ToolId, HTMLButtonElement>();
  private host = el('div', 'vec-canvas');
  private svg = document.createElementNS(NS, 'svg');
  private cam = document.createElementNS(NS, 'g');
  private board = document.createElementNS(NS, 'rect');
  private itemsLayer = document.createElementNS(NS, 'g');
  private temp = document.createElementNS(NS, 'g');
  private ui = document.createElementNS(NS, 'g');
  private docTab = el('div', 'doctab', 'Untitled');
  private zoomTag = el('span', 'mono vec-zoom', '100%');
  private posTag = el('span', 'mono vec-pos', '');
  private statusEl = el('span', 'status-msg', '');
  private props = el('div', 'stack vec-props');
  private objects = el('div', 'vec-objects scroll');
  private boardBox = el('div', 'stack');

  constructor(private hostApp: VectorHost) {
    this.build();
    new ResizeObserver(() => {
      if (!this.active) return;
      if (this.needsFit) this.fit();
      else this.drawUi();
    }).observe(this.host);
    document.addEventListener('keyup', (e) => this.onKeyUp(e));
  }

  /** Set by open(): the first time the canvas has a size, fit the artboard into it. */
  private needsFit = false;

  // ------------------------------------------------------------------ public

  get dirty(): boolean { return this.state !== this.savedState; }

  /** Open a document here and show the editor. */
  open(doc: VectorDoc, name: string, handle: FileSystemFileHandle | null): void {
    this.doc = doc;
    this.name = name;
    this.handle = handle;
    this.selection.clear();
    this.nodeSel.clear();
    this.undoStack = [];
    this.redoStack = [];
    this.pending = null;
    this.state = ++this.stateSeq;
    this.savedState = this.state;
    this.rendered.forEach((r) => r.g.remove());
    this.rendered.clear();
    this.statusEl.textContent = '';
    this.active = true;
    this.root.hidden = false;
    this.setTool('select');
    this.needsFit = true;
    this.render();
    requestAnimationFrame(() => { this.fit(); this.render(); });
  }

  close(): void {
    this.finishPen();
    this.closeEditor();
    this.active = false;
    this.root.hidden = true;
  }

  /** Ask to save a dirty document. True when it is fine to throw it away. */
  async settleUnsaved(): Promise<boolean> {
    this.closeEditor();
    this.finishPen();
    if (!this.dirty) return true;
    const choice = await askSaveChanges(this.name);
    if (choice === 'cancel') return false;
    if (choice === 'discard') return true;
    return this.save(false);
  }

  get title(): string { return `${this.name}${this.dirty ? '*' : ''}`; }

  /**
   * The app's commands, as they apply here. True when handled; the caller
   * tells the person the rest is for pixel documents.
   */
  command(id: string): boolean {
    this.closeEditor();
    switch (id) {
      case 'edit.undo': this.undo(); return true;
      case 'edit.redo': this.redo(); return true;
      case 'edit.copy': this.copy(); return true;
      case 'edit.cut': this.copy(); this.deleteSelection('Cut'); return true;
      case 'edit.paste': this.pasteInternal(false); return true;
      case 'edit.pasteSpecial.pasteInPlace': this.pasteInternal(true); return true;
      case 'edit.clear': this.deleteSelection('Delete'); return true;
      case 'select.all': this.selectAll(); return true;
      case 'select.deselect': this.setSelection([]); return true;
      case 'file.saveProject': void this.save(false); return true;
      case 'file.saveProjectAs': void this.save(true); return true;
      case 'file.export':
      case 'file.exportClean': void this.exportPng(); return true;
      default: return false;
    }
  }

  /** The command ids `command()` takes, for the menu to grey the others. */
  static readonly COMMANDS = new Set([
    'file.new', 'file.open', 'file.saveProject', 'file.saveProjectAs', 'file.export', 'file.exportClean',
    'edit.undo', 'edit.redo', 'edit.copy', 'edit.cut', 'edit.paste', 'edit.pasteSpecial.pasteInPlace', 'edit.clear',
    'select.all', 'select.deselect',
  ]);

  /** Keys while the editor is showing. True when used. */
  onKey(e: KeyboardEvent): boolean {
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key;
    if (k === ' ' && !mod) {
      this.spaceDown = true;
      this.host.classList.add('vec-pan-ready');
      return true;
    }
    if (mod) {
      if (k === '0') { this.fit(); return true; }
      if (k === '1') { this.zoomAt(1, null); return true; }
      if (k === '=' || k === '+') { this.zoomAt(this.z * 1.25, null); return true; }
      if (k === '-') { this.zoomAt(this.z / 1.25, null); return true; }
      if (e.code === 'BracketRight') { this.arrange(e.shiftKey ? 'front' : 'forward'); return true; }
      if (e.code === 'BracketLeft') { this.arrange(e.shiftKey ? 'back' : 'backward'); return true; }
      if (e.code === 'KeyJ') { this.duplicate(); return true; }
      if (e.code === 'KeyA' && !e.shiftKey) { this.selectAll(); return true; }
      if (e.code === 'KeyD' && !e.shiftKey) { this.setSelection([]); return true; }
      return false;
    }
    if (e.altKey) return false;
    if (k === 'Escape') {
      if (this.pen) this.finishPen();
      else if (this.nodeSel.size) { this.nodeSel.clear(); this.drawUi(); }
      else this.setSelection([]);
      return true;
    }
    if (k === 'F2') {
      const one = this.single();
      if (one?.kind === 'text') { this.editText(one, false); return true; }
      return false;
    }
    if (k === 'Enter') {
      if (this.pen) { this.finishPen(); return true; }
      const one = this.single();
      if (one?.kind === 'text') { this.editText(one, false); return true; }
      return false;
    }
    if (k === 'Delete' || k === 'Backspace') {
      if (this.pen) {
        this.pen.nodes.pop();
        if (!this.pen.nodes.length) this.pen = null;
        this.drawTemp();
        this.drawUi();
      } else if (this.tool === 'node' && this.nodeSel.size) this.deleteNodes();
      else this.deleteSelection('Delete');
      return true;
    }
    if (k.startsWith('Arrow')) {
      const d = e.shiftKey ? 10 : 1;
      const dx = k === 'ArrowLeft' ? -d : k === 'ArrowRight' ? d : 0;
      const dy = k === 'ArrowUp' ? -d : k === 'ArrowDown' ? d : 0;
      this.nudge(dx, dy);
      return true;
    }
    const t = e.code === 'Backslash' || e.code === 'IntlBackslash' ? TOOLS.find((x) => x.id === 'line') : TOOLS.find((x) => x.key.toLowerCase() === k.toLowerCase());
    if (t) { this.setTool(t.id); return true; }
    return false;
  }

  onKeyUp(e: KeyboardEvent): void {
    if (e.key === ' ') {
      this.spaceDown = false;
      this.host.classList.remove('vec-pan-ready');
    }
  }

  /** A paste event while the editor shows: pictures, SVG markup, or our own clipboard. */
  async onPaste(e: ClipboardEvent): Promise<void> {
    const files = Array.from(e.clipboardData?.files ?? []);
    const images = files.filter((f) => f.type.startsWith('image/'));
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (images.length) {
      e.preventDefault();
      await this.placeFiles(images);
      return;
    }
    if (/^\s*(<\?xml|<svg)/i.test(text)) {
      e.preventDefault();
      this.importSvgText(text, 'Pasted SVG');
      return;
    }
    if (this.clip.length) {
      e.preventDefault();
      this.pasteInternal(false);
      return;
    }
    if (text.trim() && e.clipboardData) {
      e.preventDefault();
      const runs = clipboardRuns(e.clipboardData);
      if (!runs.length) return;
      const p = this.viewCentre();
      let t = this.newText(p.x, p.y, null, runs);
      // Long pastes wrap, as in the pixel tool.
      if (layoutText(t).width > AUTO_WRAP.max) t = { ...t, boxWidth: Math.max(AUTO_WRAP.min, Math.min(AUTO_WRAP.max, Math.round(this.doc.width - p.x - 32))) };
      this.addItems([t], 'Paste Text');
    }
  }

  /** Pictures (or SVG files) placed on the artboard as items. */
  async placeFiles(files: readonly Blob[]): Promise<void> {
    const added: VItem[] = [];
    let at = this.viewCentre();
    for (const f of files) {
      const name = (f as File).name ?? 'Image';
      try {
        if (/svg/.test(f.type) || /\.svg$/i.test(name)) {
          this.importSvgText(await f.text(), name);
          continue;
        }
        const href = await readDataUrl(f);
        const img = await loadImage(href);
        let w = img.naturalWidth, h = img.naturalHeight;
        const fit = Math.min(1, (this.doc.width * 0.9) / w, (this.doc.height * 0.9) / h);
        w *= fit; h *= fit;
        added.push({
          id: newId(), name: name.replace(/\.[^.]+$/, '') || 'Image', kind: 'image', m: IDENTITY,
          x: at.x - w / 2, y: at.y - h / 2, w, h, href, fill: null, stroke: null, strokeWidth: 0, opacity: 1,
        } satisfies ImageItem);
        at = { x: at.x + 20, y: at.y + 20 };
      } catch {
        this.say(`${name} could not be placed.`);
      }
    }
    if (added.length) this.addItems(added, 'Place Image');
  }

  // --------------------------------------------------------------- building

  private build(): void {
    this.root.hidden = true;

    // options bar
    const optionsBar = el('div', 'optionsbar vec-options');
    optionsBar.append(this.optLabel, this.optBar);

    // tool strip
    const strip = el('aside', 'panel toolstrip vec-strip');
    strip.setAttribute('aria-label', 'Vector tools');
    const grid = el('div', 'tool-grid vec-tool-grid');
    for (const t of TOOLS) {
      const b = el('button', 'tool');
      b.type = 'button';
      b.title = `${t.label} (${t.key})`;
      b.setAttribute('aria-label', t.label);
      b.innerHTML = `<span class="tool-face">${svgIcon(t.icon, 16)}</span>`;
      b.addEventListener('click', () => this.setTool(t.id));
      this.toolButtons.set(t.id, b);
      grid.appendChild(b);
    }
    strip.appendChild(grid);

    // stage
    const stage = el('section', 'stage');
    const docbar = el('div', 'docbar');
    const zoomBtn = (label: string, run: () => void): HTMLButtonElement => {
      const b = el('button', 'btn ghost', label);
      b.type = 'button';
      b.addEventListener('click', run);
      return b;
    };
    const kindTag = el('span', 'vec-kind', 'SVG');
    kindTag.title = 'A vector document: saved as an .svg file';
    const rasterBtn = zoomBtn('To Pixels', () => { void this.toPixels(); });
    rasterBtn.title = 'Flatten the artboard into a new pixel document (asks to save this one first)';
    docbar.append(this.docTab, kindTag, el('div', 'grow'),
      zoomBtn('Fit', () => this.fit()), zoomBtn('50%', () => this.zoomAt(0.5, null)),
      zoomBtn('100%', () => this.zoomAt(1, null)), zoomBtn('200%', () => this.zoomAt(2, null)), rasterBtn);

    this.svg.classList.add('vec-svg');
    const defs = document.createElementNS(NS, 'defs');
    defs.innerHTML = '<pattern id="vec-checker" width="16" height="16" patternUnits="userSpaceOnUse"><rect width="16" height="16" fill="#ffffff"/><rect width="8" height="8" fill="#d6d6d6"/><rect x="8" y="8" width="8" height="8" fill="#d6d6d6"/></pattern>';
    this.board.classList.add('vec-board');
    this.itemsLayer.classList.add('vec-items');
    this.temp.classList.add('vec-temp');
    this.ui.classList.add('vec-ui');
    this.cam.append(this.board, this.itemsLayer, this.temp);
    this.svg.append(defs, this.cam, this.ui);
    this.host.appendChild(this.svg);
    this.host.tabIndex = -1;

    const statusbar = el('div', 'statusbar');
    statusbar.append(this.zoomTag, this.posTag, this.statusEl);
    stage.append(docbar, this.host, statusbar);

    // side panel
    const side = el('aside', 'panel side vec-side');
    const propsHead = el('div', 'vec-head', 'Properties');
    const boardHead = el('div', 'vec-head', 'Artboard');
    const objHead = el('div', 'vec-head', 'Objects');
    const objFoot = el('div', 'vec-obj-foot');
    for (const [label, title, run] of [
      ['▲', 'Bring Forward (Ctrl+])', () => this.arrange('forward')],
      ['▼', 'Send Backward (Ctrl+[)', () => this.arrange('backward')],
      ['⧉', 'Duplicate (Ctrl+J)', () => this.duplicate()],
      ['🗑', 'Delete (Delete)', () => this.deleteSelection('Delete')],
    ] as const) {
      const b = el('button', 'btn ghost', label);
      b.type = 'button';
      b.title = title;
      b.addEventListener('click', run);
      objFoot.appendChild(b);
    }
    side.append(propsHead, this.props, boardHead, this.boardBox, objHead, this.objects, objFoot);

    const gridEl = el('main', 'grid vec-grid');
    gridEl.append(strip, stage, side);
    this.root.append(optionsBar, gridEl);

    this.installPointer();
  }

  // ------------------------------------------------------------------ camera

  private fit(): void {
    const r = this.host.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return;
    this.needsFit = false;
    this.z = Math.max(0.01, Math.min((r.width - 60) / this.doc.width, (r.height - 60) / this.doc.height, 8));
    this.px = (r.width - this.doc.width * this.z) / 2;
    this.py = (r.height - this.doc.height * this.z) / 2;
    this.applyCam();
  }

  private zoomAt(z: number, at: { x: number; y: number } | null): void {
    const r = this.host.getBoundingClientRect();
    const sx = at ? at.x : r.width / 2, sy = at ? at.y : r.height / 2;
    const dx = (sx - this.px) / this.z, dy = (sy - this.py) / this.z;
    this.z = Math.max(0.01, Math.min(64, z));
    this.px = sx - dx * this.z;
    this.py = sy - dy * this.z;
    this.applyCam();
  }

  private applyCam(): void {
    this.cam.setAttribute('transform', `translate(${this.px} ${this.py}) scale(${this.z})`);
    this.zoomTag.textContent = `${Math.round(this.z * 1000) / 10}%`;
    this.syncTitle();
    this.drawTemp();
    this.drawUi();
    if (this.editor) this.placeEditor();
  }

  /** Client pixels to document units. */
  private toDoc(ev: { clientX: number; clientY: number }): Pt {
    const r = this.svg.getBoundingClientRect();
    return { x: (ev.clientX - r.left - this.px) / this.z, y: (ev.clientY - r.top - this.py) / this.z };
  }

  private toScreen(p: Pt): Pt { return { x: p.x * this.z + this.px, y: p.y * this.z + this.py }; }

  private viewCentre(): Pt {
    const r = this.host.getBoundingClientRect();
    const c = { x: (r.width / 2 - this.px) / this.z, y: (r.height / 2 - this.py) / this.z };
    const inside = c.x > 0 && c.y > 0 && c.x < this.doc.width && c.y < this.doc.height;
    return inside ? c : { x: this.doc.width / 2, y: this.doc.height / 2 };
  }

  // ------------------------------------------------------------------ render

  private render(): void {
    const d = this.doc;
    this.board.setAttribute('width', String(d.width));
    this.board.setAttribute('height', String(d.height));
    this.board.setAttribute('fill', d.background ?? 'url(#vec-checker)');
    const seen = new Set<string>();
    for (const it of d.items) {
      seen.add(it.id);
      let r = this.rendered.get(it.id);
      if (!r || r.item !== it) {
        const g = r?.g ?? document.createElementNS(NS, 'g');
        g.setAttribute('data-id', it.id);
        g.setAttribute('data-kind', it.kind);
        if (it.m === IDENTITY || it.m.every((v, i) => v === IDENTITY[i])) g.removeAttribute('transform');
        else g.setAttribute('transform', `matrix(${it.m.join(' ')})`);
        g.innerHTML = `<g class="vec-shape">${shapeMarkup(it)}</g>${this.hitMarkup(it)}`;
        g.style.display = it.hidden ? 'none' : '';
        g.classList.toggle('vec-locked', !!it.locked);
        r = { item: it, g };
        this.rendered.set(it.id, r);
      }
      this.itemsLayer.appendChild(r.g);
    }
    for (const [id, r] of this.rendered) if (!seen.has(id)) { r.g.remove(); this.rendered.delete(id); }
    for (const id of [...this.selection]) if (!seen.has(id)) this.selection.delete(id);
    this.drawUi();
    this.renderPanels();
    this.syncTitle();
  }

  /** A wide invisible stroke over thin shapes, so they can be clicked at any zoom. */
  private hitMarkup(it: VItem): string {
    const a = 'class="vec-hit" fill="none" stroke="transparent" stroke-width="12" vector-effect="non-scaling-stroke"';
    switch (it.kind) {
      case 'path': return `<path d="${pathData(it.paths)}" ${a}/>`;
      case 'rect': return `<rect x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" rx="${it.r}" ${a}/>`;
      case 'ellipse': return `<ellipse cx="${it.cx}" cy="${it.cy}" rx="${it.rx}" ry="${it.ry}" ${a}/>`;
      case 'line': return `<line x1="${it.x1}" y1="${it.y1}" x2="${it.x2}" y2="${it.y2}" ${a}/>`;
      // A text box is picked anywhere inside it, not only on its letters.
      case 'text': { const b = textBox(it); return `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" class="vec-hit" fill="transparent" stroke="none"/>`; }
      default: return '';
    }
  }

  private bbox(it: VItem): Box {
    const cached = this.bboxCache.get(it);
    if (cached) return cached;
    if (it.kind === 'text') {
      const out = placeBox(it.m, textBox(it));
      this.bboxCache.set(it, out);
      return out;
    }
    const g = this.rendered.get(it.id)?.g.querySelector('.vec-shape') as SVGGraphicsElement | null;
    let local: Box = { x: 0, y: 0, w: 0, h: 0 };
    try {
      if (g) { const b = g.getBBox(); local = { x: b.x, y: b.y, w: b.width, h: b.height }; }
    } catch { /* not rendered */ }
    const out = placeBox(it.m, local);
    if (g && (local.w || local.h)) this.bboxCache.set(it, out);
    return out;
  }

  private selected(): VItem[] { return this.doc.items.filter((i) => this.selection.has(i.id)); }

  private single(): VItem | null {
    const s = this.selected();
    return s.length === 1 ? s[0]! : null;
  }

  private selBox(): Box | null { return union(this.selected().filter((i) => !i.hidden).map((i) => this.bbox(i))); }

  private svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, parent: SVGElement): SVGElementTagNameMap[K] {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    parent.appendChild(e);
    return e;
  }

  /** Boxes, handles and anchors, in screen pixels. */
  private drawUi(): void {
    this.ui.replaceChildren();
    const ui = this.ui;
    const g = this.gesture;
    if (g?.kind === 'marquee') {
      const a = this.toScreen(g.start), b = this.toScreen(g.now);
      this.svgEl('rect', { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y), class: 'vec-marquee' }, ui);
    }
    const sel = this.selected().filter((i) => !i.hidden);
    if (this.tool === 'node') {
      for (const it of sel) this.drawNodes(it);
    } else if (sel.length && this.tool !== 'pen' && this.tool !== 'pencil') {
      if (sel.length > 1) {
        for (const it of sel) {
          const b = this.bbox(it), a = this.toScreen(b);
          this.svgEl('rect', { x: a.x, y: a.y, width: b.w * this.z, height: b.h * this.z, class: 'vec-item-box' }, ui);
        }
      }
      const box = this.selBox();
      if (box) {
        const a = this.toScreen(box);
        this.svgEl('rect', { x: a.x, y: a.y, width: box.w * this.z, height: box.h * this.z, class: 'vec-sel-box' }, ui);
        if (this.handlesShown() && !sel.every((i) => i.locked)) {
          for (const [fx, fy] of HANDLE_POS) {
            this.svgEl('rect', { x: a.x + fx * box.w * this.z - 4, y: a.y + fy * box.h * this.z - 4, width: 8, height: 8, class: 'vec-handle' }, ui);
          }
        }
      }
    }
    if (this.pen) {
      for (const [i, nd] of this.pen.nodes.entries()) {
        const s = this.toScreen(nd);
        this.svgEl('rect', { x: s.x - 3.5, y: s.y - 3.5, width: 7, height: 7, class: i === 0 ? 'vec-anchor first' : 'vec-anchor' }, ui);
      }
      const last = this.pen.nodes[this.pen.nodes.length - 1];
      if (last && (last.ox !== last.x || last.oy !== last.y)) this.drawHandle(last, { x: last.ox, y: last.oy }, { x: last.ix, y: last.iy });
    }
  }

  private drawHandle(anchor: Pt, ...hs: Pt[]): void {
    const a = this.toScreen(anchor);
    for (const h of hs) {
      const s = this.toScreen(h);
      if (Math.hypot(s.x - a.x, s.y - a.y) < 0.5) continue;
      this.svgEl('line', { x1: a.x, y1: a.y, x2: s.x, y2: s.y, class: 'vec-hline' }, this.ui);
      this.svgEl('circle', { cx: s.x, cy: s.y, r: 3.5, class: 'vec-hdot' }, this.ui);
    }
  }

  private drawNodes(it: VItem): void {
    const toS = (p: Pt): Pt => this.toScreen(apply(it.m, p));
    if (it.kind === 'line') {
      for (const [i, p] of [{ x: it.x1, y: it.y1 }, { x: it.x2, y: it.y2 }].entries()) {
        const s = toS(p);
        const on = this.nodeSel.has(`${it.id}:0:${i}`);
        this.svgEl('rect', { x: s.x - 3.5, y: s.y - 3.5, width: 7, height: 7, class: on ? 'vec-anchor on' : 'vec-anchor' }, this.ui);
      }
      return;
    }
    if (it.kind !== 'path') {
      const b = this.bbox(it), a = this.toScreen(b);
      this.svgEl('rect', { x: a.x, y: a.y, width: b.w * this.z, height: b.h * this.z, class: 'vec-item-box' }, this.ui);
      return;
    }
    const outline = this.svgEl('path', { d: pathData(it.paths), class: 'vec-outline' }, this.ui);
    outline.setAttribute('transform', `translate(${this.px} ${this.py}) scale(${this.z}) matrix(${it.m.join(' ')})`);
    for (const [si, sp] of it.paths.entries()) {
      for (const [ni, nd] of sp.nodes.entries()) {
        const on = this.nodeSel.has(`${it.id}:${si}:${ni}`);
        if (on) {
          const s = toS(nd);
          for (const h of [{ x: nd.ix, y: nd.iy }, { x: nd.ox, y: nd.oy }]) {
            const hs = toS(h);
            if (Math.hypot(hs.x - s.x, hs.y - s.y) < 0.5) continue;
            this.svgEl('line', { x1: s.x, y1: s.y, x2: hs.x, y2: hs.y, class: 'vec-hline' }, this.ui);
            this.svgEl('circle', { cx: hs.x, cy: hs.y, r: 3.5, class: 'vec-hdot' }, this.ui);
          }
        }
        const s = toS(nd);
        this.svgEl('rect', { x: s.x - 3.5, y: s.y - 3.5, width: 7, height: 7, class: on ? 'vec-anchor on' : 'vec-anchor' }, this.ui);
      }
    }
  }

  /** Previews in document space: the shape being drawn, the open pen path. */
  private drawTemp(): void {
    this.temp.replaceChildren();
    const g = this.gesture;
    const preview = (it: VItem): void => {
      const w = document.createElementNS(NS, 'g');
      w.innerHTML = shapeMarkup(it);
      this.temp.appendChild(w);
    };
    if (g?.kind === 'draw') {
      const it = this.shapeFrom(g.tool, g.start, g.now, false);
      if (it) preview(it);
    } else if (g?.kind === 'pencil' && g.points.length > 1) {
      const d = 'M' + g.points.map((p) => `${p.x} ${p.y}`).join('L');
      this.svgEl('path', { d, fill: 'none', stroke: this.shapeStyle.stroke ?? '#000', 'stroke-width': this.shapeStyle.strokeWidth, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, this.temp);
    }
    if (this.pen && this.pen.nodes.length) {
      const nodes = [...this.pen.nodes];
      if (this.hover && this.gesture?.kind !== 'pen-drag') nodes.push(corner(this.hover.x, this.hover.y));
      this.svgEl('path', { d: pathData([{ nodes, closed: false }]), fill: 'none', stroke: this.shapeStyle.stroke ?? '#378ef0', 'stroke-width': this.shapeStyle.strokeWidth || 1, 'stroke-linecap': 'round' }, this.temp);
      this.svgEl('path', { d: pathData([{ nodes, closed: false }]), class: 'vec-pen-guide' }, this.temp);
    }
  }

  private syncTitle(): void {
    this.docTab.textContent = `${this.title} @ ${this.zoomTag.textContent} (SVG)`;
    this.docTab.title = this.handle ? this.handle.name : 'Not saved to a file yet';
    if (this.active) document.title = `${this.title} - Lossy Layers`;
    this.hostApp.changed();
  }

  private say(text: string): void {
    this.statusEl.textContent = text;
    this.hostApp.status(text);
  }

  // ----------------------------------------------------------------- panels

  private renderPanels(): void {
    this.renderOptions();
    this.renderProps();
    this.renderBoard();
    this.renderObjects();
  }

  private colourControl(label: string, value: string | null, allowNone: boolean, onChange: (v: string | null, final: boolean) => void): HTMLElement {
    const wrap = el('label', 'vec-colour');
    wrap.append(el('span', 'sign', label));
    const input = el('input');
    input.type = 'color';
    input.value = value && /^#[0-9a-f]{6}$/i.test(value) ? value : value ? this.toHex(value) : '#000000';
    input.classList.toggle('vec-none', value === null);
    input.addEventListener('input', () => onChange(input.value, false));
    input.addEventListener('change', () => onChange(input.value, true));
    wrap.append(input);
    if (allowNone) {
      const none = el('button', `btn ghost vec-nonebtn${value === null ? ' on' : ''}`, '⌀');
      none.type = 'button';
      none.title = value === null ? `${label}: none (click to set)` : `No ${label.toLowerCase()}`;
      none.addEventListener('click', (ev) => { ev.preventDefault(); onChange(value === null ? input.value : null, true); });
      wrap.append(none);
    }
    return wrap;
  }

  private toHex(c: string): string {
    const cv = document.createElement('canvas').getContext('2d')!;
    cv.fillStyle = '#000000';
    cv.fillStyle = c;
    return /^#[0-9a-f]{6}$/i.test(cv.fillStyle) ? cv.fillStyle : '#000000';
  }

  private numberControl(label: string, value: number, opts: { min?: number; max?: number; step?: number; unit?: string }, onChange: (v: number) => void): HTMLElement {
    const wrap = el('label', 'vec-num');
    wrap.append(el('span', 'sign', label));
    const input = el('input');
    input.type = 'number';
    input.value = String(Math.round(value * 100) / 100);
    if (opts.min !== undefined) input.min = String(opts.min);
    if (opts.max !== undefined) input.max = String(opts.max);
    input.step = String(opts.step ?? 1);
    input.addEventListener('change', () => {
      const v = parseFloat(input.value);
      if (Number.isFinite(v)) onChange(Math.max(opts.min ?? -Infinity, Math.min(opts.max ?? Infinity, v)));
    });
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') input.blur(); });
    wrap.append(input);
    if (opts.unit) wrap.append(el('span', 'vec-unit', opts.unit));
    return wrap;
  }

  private check(label: string, on: boolean, onChange: (v: boolean) => void): HTMLElement {
    const wrap = el('label', 'check vec-check');
    const input = el('input');
    input.type = 'checkbox';
    input.checked = on;
    input.addEventListener('change', () => onChange(input.checked));
    wrap.append(input, el('span', undefined, label));
    return wrap;
  }

  /** A style edit: the current style, and every selected item that takes it. */
  private styleEdit = false;
  private editStyle(patch: Partial<Style>, final: boolean): void {
    const targets = this.selected().filter((i) => i.kind !== 'raw');
    // The edit also becomes the default for its kind: text colour for text, the rest for shapes.
    const textOnly = targets.length ? targets.every((i) => i.kind === 'text') : this.tool === 'text';
    Object.assign(textOnly ? this.textDefaults : this.shapeStyle, patch);
    if (targets.length && (this.tool === 'select' || this.tool === 'node' || this.tool === 'text' || this.tool === 'rect' || this.tool === 'ellipse' || this.tool === 'line')) {
      // A colour dragged in the picker is one step, however many inputs it sends.
      if (!this.styleEdit) { this.beginGesture(); this.styleEdit = true; }
      this.replace(targets.map((it) => {
        const next = { ...it, ...patch } as VItem;
        if (it.kind === 'image' && ('fill' in patch || 'stroke' in patch)) return { ...it, opacity: next.opacity } as VItem;
        if (it.kind === 'line' && 'fill' in patch) return { ...next, fill: null } as VItem;
        return next;
      }), true);
      if (final) { this.styleEdit = false; this.pending = null; }
    } else if (final) this.renderOptions();
  }

  private renderOptions(): void {
    if (this.root.contains(document.activeElement) && this.optBar.contains(document.activeElement) && document.activeElement instanceof HTMLInputElement && document.activeElement.type !== 'checkbox') return;
    const t = TOOLS.find((x) => x.id === this.tool)!;
    this.optLabel.textContent = t.label;
    const s = this.style;
    const parts: HTMLElement[] = [
      this.colourControl('Fill', s.fill, true, (v, f) => this.editStyle({ fill: v }, f)),
      this.colourControl('Stroke', s.stroke, true, (v, f) => this.editStyle({ stroke: v }, f)),
      this.numberControl('Width', s.strokeWidth, { min: 0, max: 500, step: 0.5, unit: 'px' }, (v) => this.editStyle({ strokeWidth: v }, true)),
      this.numberControl('Opacity', Math.round(s.opacity * 100), { min: 0, max: 100, unit: '%' }, (v) => this.editStyle({ opacity: v / 100 }, true)),
    ];
    if (this.tool === 'rect' || this.single()?.kind === 'rect') {
      const one = this.single();
      const r = one?.kind === 'rect' ? one.r : this.cornerRadius;
      parts.push(this.numberControl('Corners', r, { min: 0, max: 5000 }, (v) => {
        this.cornerRadius = v;
        const items = this.selected().filter((i) => i.kind === 'rect');
        if (items.length) this.replace(items.map((i) => ({ ...i, r: v })), false, 'Corner Radius');
      }));
    }
    const textSel = this.selected().filter((i): i is TextItem => i.kind === 'text');
    if (this.tool === 'text' || textSel.length) {
      const ts = textSel[0] ?? this.textStyle;
      const sel = el('select', 'vec-select');
      for (const f of FONTS) { const o = el('option', undefined, f); o.value = f; sel.append(o); }
      if (!FONTS.includes(ts.font)) { const o = el('option', undefined, ts.font); o.value = ts.font; sel.append(o); }
      sel.value = ts.font;
      const applyText = (patch: Partial<TextStyle>): void => {
        Object.assign(this.textStyle, patch);
        if (textSel.length) this.replace(textSel.map((i) => ({ ...i, ...patch })), false, 'Text Style');
        if (this.editor) this.placeEditor();
      };
      sel.addEventListener('change', () => applyText({ font: sel.value }));
      parts.push(sel, this.numberControl('Size', ts.size, { min: 1, max: 2000 }, (v) => applyText({ size: v })),
        this.check('Bold', ts.bold, (v) => applyText({ bold: v })), this.check('Italic', ts.italic, (v) => applyText({ italic: v })));
      const tp = textSel[0] ? textProps(textSel[0]) : this.textStyle;
      const align = el('select', 'vec-select');
      align.title = 'Alignment';
      for (const [v, l] of [['left', 'Left'], ['center', 'Centre'], ['right', 'Right']] as const) { const o = el('option', undefined, l); o.value = v; align.append(o); }
      align.value = tp.align;
      align.addEventListener('change', () => applyText({ align: align.value as TextStyle['align'] }));
      parts.push(align,
        this.numberControl('Line', tp.lineHeight, { min: 0.8, max: 3, step: 0.05 }, (v) => applyText({ lineHeight: v })),
        this.numberControl('Spacing', tp.letterSpacing, { min: -5, max: 40, step: 0.5, unit: 'px' }, (v) => applyText({ letterSpacing: v })));
    }
    const lineSel = this.selected().filter((i): i is LineItem => i.kind === 'line');
    if (this.tool === 'line' || lineSel.length) {
      const ls = lineSel[0] ? { start: lineSel[0].arrowStart, end: lineSel[0].arrowEnd } : this.arrows;
      const applyArrow = (start: boolean, end: boolean): void => {
        this.arrows = { start, end };
        if (lineSel.length) this.replace(lineSel.map((i) => ({ ...i, arrowStart: start, arrowEnd: end })), false, 'Arrowheads');
      };
      parts.push(this.check('Arrow start', ls.start, (v) => applyArrow(v, ls.end)), this.check('Arrow end', ls.end, (v) => applyArrow(ls.start, v)));
    }
    if (this.tool === 'pencil') {
      parts.push(this.numberControl('Smoothing', this.smoothing, { min: 0, max: 20, step: 0.5, unit: 'px' }, (v) => { this.smoothing = v; }));
    }
    if (this.tool === 'pen') parts.push(el('span', 'vec-hint', 'Click for corners, drag for curves. Click the first point to close; Enter or Esc to finish.'));
    if (this.tool === 'node') parts.push(el('span', 'vec-hint', 'Drag points and handles. Alt+click a point: corner ↔ smooth. Delete removes points.'));
    this.optBar.replaceChildren(...parts);
  }

  private renderProps(): void {
    if (this.props.contains(document.activeElement)) return;
    const sel = this.selected();
    const box = this.selBox();
    const parts: HTMLElement[] = [];
    if (!sel.length || !box) {
      parts.push(el('p', 'hint', 'Nothing selected. Draw with the tools on the left, or drop pictures and SVG files here.'));
    } else {
      const one = sel.length === 1 ? sel[0]! : null;
      parts.push(el('div', 'vec-sel-name', one ? `${kindName(one)} · ${one.name}` : `${sel.length} objects`));
      const rowA = el('div', 'vec-row');
      const setBox = (patch: Partial<Box>): void => {
        const nb = { ...box, ...patch };
        const sx = box.w ? nb.w / box.w : 1, sy = box.h ? nb.h / box.h : 1;
        const m = mul(translate(nb.x - box.x, nb.y - box.y), scaleAbout(sx, sy, box.x, box.y));
        this.replace(sel.map((i) => ({ ...i, m: mul(m, i.m) })), false, 'Transform');
      };
      rowA.append(
        this.numberControl('X', box.x, { step: 1 }, (v) => setBox({ x: v })),
        this.numberControl('Y', box.y, { step: 1 }, (v) => setBox({ y: v })),
      );
      const rowB = el('div', 'vec-row');
      rowB.append(
        this.numberControl('W', box.w, { min: 0.01, step: 1 }, (v) => setBox({ w: v })),
        this.numberControl('H', box.h, { min: 0.01, step: 1 }, (v) => setBox({ h: v })),
      );
      parts.push(rowA, rowB);
      const acts = el('div', 'vec-row wrap');
      const act = (label: string, run: () => void, title?: string): void => {
        const b = el('button', 'btn', label);
        b.type = 'button';
        if (title) b.title = title;
        b.addEventListener('click', run);
        acts.append(b);
      };
      const around = (m: (cx: number, cy: number) => Mat, label: string): void => {
        const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
        this.replace(sel.map((i) => ({ ...i, m: mul(m(cx, cy), i.m) })), false, label);
      };
      act('Flip H', () => around((cx, cy) => scaleAbout(-1, 1, cx, cy), 'Flip Horizontal'));
      act('Flip V', () => around((cx, cy) => scaleAbout(1, -1, cx, cy), 'Flip Vertical'));
      act('⟲ 90°', () => around((cx, cy) => rotateAbout(-Math.PI / 2, cx, cy), 'Rotate'));
      act('⟳ 90°', () => around((cx, cy) => rotateAbout(Math.PI / 2, cx, cy), 'Rotate'));
      act('Front', () => this.arrange('front'), 'Bring to Front (Ctrl+Shift+])');
      act('Back', () => this.arrange('back'), 'Send to Back (Ctrl+Shift+[)');
      if (sel.some((i) => i.kind === 'rect' || i.kind === 'ellipse' || i.kind === 'line')) {
        act('Convert to Path', () => this.convertToPaths(), 'Make rectangles, ellipses and lines editable point by point');
      }
      if (sel.some((i) => i.m.some((v, k) => Math.abs(v - IDENTITY[k]!) > 1e-9))) {
        act('Reset Transform', () => this.replace(sel.map((i) => ({ ...i, m: IDENTITY })), false, 'Reset Transform'));
      }
      if (one?.kind === 'text') act('Edit Text', () => this.editText(one, false), 'Enter, or double-click the text');
      parts.push(acts);
    }
    this.props.replaceChildren(...parts);
  }

  private renderBoard(): void {
    if (this.boardBox.contains(document.activeElement)) return;
    const d = this.doc;
    const size = el('div', 'vec-row');
    const setDoc = (patch: Partial<VectorDoc>, label: string): void => {
      this.beginGesture();
      this.changed(label);
      this.doc = { ...this.doc, ...patch };
      this.render();
    };
    size.append(
      this.numberControl('W', d.width, { min: 1, max: 100000 }, (v) => setDoc({ width: Math.round(v) }, 'Artboard Size')),
      this.numberControl('H', d.height, { min: 1, max: 100000 }, (v) => setDoc({ height: Math.round(v) }, 'Artboard Size')),
    );
    const bg = el('div', 'vec-row');
    bg.append(
      this.colourControl('Background', d.background, false, (v, final) => { if (final) setDoc({ background: v }, 'Background'); }),
      this.check('Transparent', d.background === null, (v) => setDoc({ background: v ? null : '#ffffff' }, 'Background')),
    );
    const fitBtn = el('button', 'btn', 'Fit to Content');
    fitBtn.type = 'button';
    fitBtn.title = 'Resize the artboard around every object';
    fitBtn.addEventListener('click', () => {
      const all = union(this.doc.items.filter((i) => !i.hidden).map((i) => this.bbox(i)));
      if (!all) return;
      const pad = 0;
      const dx = -all.x + pad, dy = -all.y + pad;
      this.beginGesture();
      this.changed('Fit Artboard');
      this.doc = { ...this.doc, width: Math.ceil(all.w + 2 * pad), height: Math.ceil(all.h + 2 * pad), items: this.doc.items.map((i) => ({ ...i, m: mul(translate(dx, dy), i.m) })) };
      this.render();
      this.fit();
    });
    const fitRow = el('div', 'vec-row');
    fitRow.append(fitBtn);
    this.boardBox.replaceChildren(size, bg, fitRow);
  }

  private renderObjects(): void {
    if (this.objects.contains(document.activeElement) && document.activeElement instanceof HTMLInputElement) return;
    const rows: HTMLElement[] = [];
    const items = [...this.doc.items].reverse();
    for (const it of items) {
      const row = el('div', `vec-obj${this.selection.has(it.id) ? ' on' : ''}${it.hidden ? ' off' : ''}`);
      const eye = el('button', 'vec-obj-btn', it.hidden ? '·' : '👁');
      eye.type = 'button';
      eye.title = it.hidden ? 'Show' : 'Hide';
      eye.addEventListener('click', (ev) => { ev.stopPropagation(); this.replace([{ ...it, hidden: !it.hidden || undefined }], false, it.hidden ? 'Show' : 'Hide'); });
      const lock = el('button', 'vec-obj-btn', it.locked ? '🔒' : '·');
      lock.type = 'button';
      lock.title = it.locked ? 'Unlock' : 'Lock';
      lock.addEventListener('click', (ev) => { ev.stopPropagation(); this.replace([{ ...it, locked: !it.locked || undefined }], false, it.locked ? 'Unlock' : 'Lock'); });
      const name = el('span', 'vec-obj-name', it.name);
      name.title = `${kindName(it)}. Double-click to rename.`;
      const kind = el('span', 'vec-obj-kind', kindName(it));
      row.append(eye, lock, name, kind);
      row.addEventListener('click', (ev) => {
        if (ev.shiftKey || ev.ctrlKey || ev.metaKey) {
          const next = new Set(this.selection);
          if (next.has(it.id)) next.delete(it.id); else next.add(it.id);
          this.setSelection([...next]);
        } else this.setSelection([it.id]);
      });
      name.addEventListener('dblclick', (ev) => {
        ev.stopPropagation();
        const input = el('input', 'vec-rename');
        input.value = it.name;
        name.replaceWith(input);
        input.focus();
        input.select();
        let done = false;
        const finish = (keep: boolean): void => {
          if (done) return;
          done = true;
          const v = input.value.trim();
          input.blur();
          const cur = this.doc.items.find((x) => x.id === it.id);
          if (keep && v && cur && v !== cur.name) this.replace([{ ...cur, name: v }], false, 'Rename');
          else this.renderObjects();
        };
        input.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key === 'Enter') finish(true);
          else if (e.key === 'Escape') finish(false);
        });
        input.addEventListener('blur', () => finish(true));
      });
      rows.push(row);
    }
    if (!rows.length) rows.push(el('p', 'hint', 'No objects yet.'));
    this.objects.replaceChildren(...rows);
  }

  private setTool(id: ToolId): void {
    if (this.tool === id && this.active) return;
    this.finishPen();
    this.closeEditor();
    this.tool = id;
    this.nodeSel.clear();
    for (const [k, b] of this.toolButtons) b.setAttribute('aria-pressed', k === id ? 'true' : 'false');
    this.host.dataset['tool'] = id;
    this.drawUi();
    this.drawTemp();
    this.renderOptions();
  }

  // ----------------------------------------------------------------- history

  private snapshot(): Snapshot { return { doc: this.doc, selection: [...this.selection], state: this.state }; }

  /** Remember the state before a gesture; it becomes an undo step only if the gesture changes something. */
  private beginGesture(): void { this.pending = this.snapshot(); }

  private changed(_label?: string): void {
    const base = this.pending ?? this.snapshot();
    this.undoStack.push(base);
    if (this.undoStack.length > 300) this.undoStack.shift();
    this.redoStack = [];
    this.pending = null;
    this.state = ++this.stateSeq;
  }

  private restore(s: Snapshot): void {
    this.doc = s.doc;
    this.selection = new Set(s.selection);
    this.state = s.state;
    this.nodeSel.clear();
    this.render();
  }

  private undo(): void {
    if (this.pen) { this.pen.nodes.pop(); if (!this.pen.nodes.length) this.pen = null; this.drawTemp(); this.drawUi(); return; }
    const s = this.undoStack.pop();
    if (!s) { this.say('Nothing to undo.'); return; }
    this.redoStack.push(this.snapshot());
    this.restore(s);
  }

  private redo(): void {
    const s = this.redoStack.pop();
    if (!s) { this.say('Nothing to redo.'); return; }
    this.undoStack.push(this.snapshot());
    this.restore(s);
  }

  /**
   * Swap changed items in, by id. `live` = part of a gesture already begun
   * (only its first change makes the undo step).
   */
  private replace(next: VItem[], live: boolean, label?: string): void {
    if (!live) this.beginGesture();
    if (this.pending || !live) this.changed(label);
    const byId = new Map(next.map((i) => [i.id, i]));
    this.doc = { ...this.doc, items: this.doc.items.map((i) => byId.get(i.id) ?? i) };
    this.render();
  }

  private addItems(items: VItem[], label: string): void {
    this.beginGesture();
    this.changed(label);
    this.doc = { ...this.doc, items: [...this.doc.items, ...items] };
    this.selection = new Set(items.map((i) => i.id));
    this.nodeSel.clear();
    this.render();
    this.say(`${label}: ${items.length === 1 ? items[0]!.name : `${items.length} objects`}.`);
  }

  private setSelection(ids: string[]): void {
    this.selection = new Set(ids);
    this.nodeSel.clear();
    const one = this.single();
    if (one && one.kind !== 'raw' && one.kind !== 'image') {
      if (one.kind === 'text') this.textStyle = { size: one.size, font: one.font, bold: one.bold, italic: one.italic, ...textProps(one) };
    }
    this.drawUi();
    this.renderPanels();
  }

  private selectAll(): void {
    this.setSelection(this.doc.items.filter((i) => !i.hidden && !i.locked).map((i) => i.id));
  }

  private deleteSelection(label: string): void {
    const ids = new Set(this.selected().filter((i) => !i.locked).map((i) => i.id));
    if (!ids.size) return;
    this.beginGesture();
    this.changed(label);
    this.doc = { ...this.doc, items: this.doc.items.filter((i) => !ids.has(i.id)) };
    this.selection.clear();
    this.render();
  }

  private nudge(dx: number, dy: number): void {
    const sel = this.selected().filter((i) => !i.locked);
    if (!sel.length) return;
    this.replace(sel.map((i) => ({ ...i, m: mul(translate(dx, dy), i.m) })), false, 'Nudge');
  }

  private arrange(where: 'front' | 'back' | 'forward' | 'backward'): void {
    const items = [...this.doc.items];
    const sel = items.filter((i) => this.selection.has(i.id));
    if (!sel.length) return;
    let next: VItem[];
    if (where === 'front') next = [...items.filter((i) => !this.selection.has(i.id)), ...sel];
    else if (where === 'back') next = [...sel, ...items.filter((i) => !this.selection.has(i.id))];
    else {
      next = items;
      const idx = items.map((i, k) => (this.selection.has(i.id) ? k : -1)).filter((k) => k >= 0);
      if (where === 'forward') {
        for (const k of idx.reverse()) if (k + 1 < next.length && !this.selection.has(next[k + 1]!.id)) [next[k], next[k + 1]] = [next[k + 1]!, next[k]!];
      } else {
        for (const k of idx) if (k > 0 && !this.selection.has(next[k - 1]!.id)) [next[k], next[k - 1]] = [next[k - 1]!, next[k]!];
      }
    }
    if (next.every((v, k) => v === this.doc.items[k])) return;
    this.beginGesture();
    this.changed('Arrange');
    this.doc = { ...this.doc, items: next };
    this.render();
  }

  private cloneItems(items: readonly VItem[], dx: number, dy: number): VItem[] {
    return items.map((i) => {
      const c = JSON.parse(JSON.stringify(i)) as VItem;
      return { ...c, id: newId(), name: /copy$/.test(i.name) ? i.name : `${i.name} copy`, m: mul(translate(dx, dy), i.m), locked: undefined };
    });
  }

  private duplicate(): void {
    const sel = this.selected();
    if (!sel.length) return;
    this.addItems(this.cloneItems(sel, 10, 10), 'Duplicate');
  }

  private copy(): void {
    const sel = this.selected();
    if (!sel.length) { this.say('Select something to copy.'); return; }
    this.clip = sel;
    this.pasteCount = 0;
    this.say(`Copied ${sel.length === 1 ? sel[0]!.name : `${sel.length} objects`}.`);
  }

  private pasteInternal(inPlace: boolean): void {
    if (!this.clip.length) { this.say('Nothing to paste.'); return; }
    this.pasteCount++;
    const d = inPlace ? 0 : 10 * this.pasteCount;
    this.addItems(this.cloneItems(this.clip, d, d), 'Paste');
  }

  private importSvgText(text: string, name: string): void {
    try {
      const doc = fromSvg(text, name);
      if (!doc.items.length) { this.say(`${name} has nothing this editor can place.`); return; }
      const c = this.viewCentre();
      const dx = c.x - doc.width / 2, dy = c.y - doc.height / 2;
      this.addItems(doc.items.map((i) => ({ ...i, id: newId(), m: mul(translate(dx, dy), i.m) })), `Place ${name}`);
    } catch (e) {
      this.say(e instanceof Error ? e.message : String(e));
    }
  }

  private convertToPaths(): void {
    const next = this.selected()
      .filter((i) => i.kind === 'rect' || i.kind === 'ellipse' || i.kind === 'line')
      .map((i) => toPath(i))
      .filter((x): x is PathItem => !!x);
    if (!next.length) return;
    this.replace(next, false, 'Convert to Path');
    this.say(`Converted ${next.length === 1 ? 'one object' : `${next.length} objects`} to editable paths.`);
  }

  // ------------------------------------------------------------- node edits

  private deleteNodes(): void {
    const byItem = new Map<string, Set<string>>();
    for (const key of this.nodeSel) {
      const [id] = key.split(':');
      // Only points of what is selected now: never an object the person moved on from.
      if (!this.selection.has(id!)) continue;
      if (!byItem.has(id!)) byItem.set(id!, new Set());
      byItem.get(id!)!.add(key);
    }
    if (!byItem.size) { this.nodeSel.clear(); this.deleteSelection('Delete'); return; }
    const changedItems: VItem[] = [];
    const removed = new Set<string>();
    for (const [id, keys] of byItem) {
      const it = this.doc.items.find((i) => i.id === id);
      if (!it || it.kind !== 'path') continue;
      const paths = it.paths
        .map((sp, si) => ({ ...sp, nodes: sp.nodes.filter((_, ni) => !keys.has(`${id}:${si}:${ni}`)) }))
        .filter((sp) => sp.nodes.length > 1);
      if (!paths.length) removed.add(id);
      else changedItems.push({ ...it, paths });
    }
    // A line's two ends are not removable points: deleting them deletes the line.
    for (const id of byItem.keys()) if (this.doc.items.find((i) => i.id === id)?.kind === 'line') removed.add(id);
    if (!changedItems.length && !removed.size) return;
    this.beginGesture();
    this.changed('Delete Points');
    const byId = new Map(changedItems.map((i) => [i.id, i]));
    this.doc = { ...this.doc, items: this.doc.items.filter((i) => !removed.has(i.id)).map((i) => byId.get(i.id) ?? i) };
    this.nodeSel.clear();
    this.render();
  }

  /** Under the pointer, in screen pixels: an anchor or handle of a selected path or line. */
  private nodeAt(sx: number, sy: number): { id: string; sub: number; idx: number; part: 'anchor' | 'in' | 'out' } | null {
    const near = (p: Pt): boolean => Math.hypot(p.x - sx, p.y - sy) <= 6;
    for (const it of this.selected().reverse()) {
      if (it.locked || it.hidden) continue;
      const toS = (p: Pt): Pt => this.toScreen(apply(it.m, p));
      if (it.kind === 'line') {
        if (near(toS({ x: it.x1, y: it.y1 }))) return { id: it.id, sub: 0, idx: 0, part: 'anchor' };
        if (near(toS({ x: it.x2, y: it.y2 }))) return { id: it.id, sub: 0, idx: 1, part: 'anchor' };
        continue;
      }
      if (it.kind !== 'path') continue;
      for (const [si, sp] of it.paths.entries()) {
        for (const [ni, nd] of sp.nodes.entries()) {
          if (this.nodeSel.has(`${it.id}:${si}:${ni}`)) {
            if ((nd.ox !== nd.x || nd.oy !== nd.y) && near(toS({ x: nd.ox, y: nd.oy }))) return { id: it.id, sub: si, idx: ni, part: 'out' };
            if ((nd.ix !== nd.x || nd.iy !== nd.y) && near(toS({ x: nd.ix, y: nd.iy }))) return { id: it.id, sub: si, idx: ni, part: 'in' };
          }
        }
        for (const [ni, nd] of sp.nodes.entries()) if (near(toS(nd))) return { id: it.id, sub: si, idx: ni, part: 'anchor' };
      }
    }
    return null;
  }

  private toggleSmooth(id: string, sub: number, idx: number): void {
    const it = this.doc.items.find((i) => i.id === id);
    if (!it || it.kind !== 'path') return;
    const sp = it.paths[sub]!;
    const nodes = sp.nodes.map((n) => ({ ...n }));
    const nd = nodes[idx]!;
    const isCornerNode = nd.ix === nd.x && nd.iy === nd.y && nd.ox === nd.x && nd.oy === nd.y;
    if (isCornerNode) {
      const prev = nodes[(idx - 1 + nodes.length) % nodes.length]!, next = nodes[(idx + 1) % nodes.length]!;
      const tx = (next.x - prev.x) / 6, ty = (next.y - prev.y) / 6;
      nd.ix = nd.x - tx; nd.iy = nd.y - ty; nd.ox = nd.x + tx; nd.oy = nd.y + ty;
    } else {
      nd.ix = nd.x; nd.iy = nd.y; nd.ox = nd.x; nd.oy = nd.y;
    }
    const paths = it.paths.map((p, k) => (k === sub ? { ...p, nodes } : p));
    this.replace([{ ...it, paths }], false, isCornerNode ? 'Smooth Point' : 'Corner Point');
  }

  // ------------------------------------------------------------------- shapes

  private shapeFrom(tool: 'rect' | 'ellipse' | 'line', a: Pt, b: Pt, shift: boolean, alt = false): VItem | null {
    const s = this.shapeStyle;
    const base = { id: newId(), m: IDENTITY, fill: s.fill, stroke: s.stroke, strokeWidth: s.strokeWidth, opacity: s.opacity };
    if (tool === 'line') {
      let x2 = b.x, y2 = b.y;
      if (shift) {
        const ang = Math.round(Math.atan2(b.y - a.y, b.x - a.x) / (Math.PI / 4)) * (Math.PI / 4);
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        x2 = a.x + Math.cos(ang) * len; y2 = a.y + Math.sin(ang) * len;
      }
      return { ...base, fill: null, stroke: s.stroke ?? '#000000', strokeWidth: s.strokeWidth || 1, name: this.nextName(this.arrows.end || this.arrows.start ? 'Arrow' : 'Line'), kind: 'line', x1: a.x, y1: a.y, x2, y2, arrowStart: this.arrows.start, arrowEnd: this.arrows.end };
    }
    let w = b.x - a.x, h = b.y - a.y;
    if (shift) { const m = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w || 1) * m; h = Math.sign(h || 1) * m; }
    let x = Math.min(a.x, a.x + w), y = Math.min(a.y, a.y + h);
    const aw = Math.abs(w), ah = Math.abs(h);
    if (alt) { x = a.x - aw; y = a.y - ah; }
    const W = alt ? aw * 2 : aw, H = alt ? ah * 2 : ah;
    if (tool === 'rect') return { ...base, name: this.nextName('Rectangle'), kind: 'rect', x, y, w: W, h: H, r: this.cornerRadius };
    return { ...base, name: this.nextName('Ellipse'), kind: 'ellipse', cx: x + W / 2, cy: y + H / 2, rx: W / 2, ry: H / 2 };
  }

  private nextName(kind: string): string {
    let n = 1;
    const names = new Set(this.doc.items.map((i) => i.name));
    while (names.has(`${kind} ${n}`)) n++;
    return `${kind} ${n}`;
  }

  private newText(x: number, y: number, boxWidth: number | null, runs: TextRun[] = []): TextItem {
    const t = this.textStyle;
    const item: TextItem = {
      id: newId(), name: this.nextName('Text'), kind: 'text', m: IDENTITY, x, y, text: runsToPlain(runs),
      size: t.size, font: t.font, bold: t.bold, italic: t.italic, align: t.align, lineHeight: t.lineHeight, letterSpacing: t.letterSpacing, boxWidth,
      fill: this.textDefaults.fill ?? '#000000', stroke: this.textDefaults.stroke, strokeWidth: this.textDefaults.strokeWidth, opacity: this.textDefaults.opacity,
    };
    if (runsFormatted(runs)) item.runs = runs;
    return item;
  }

  /** A new empty text, selected and being typed into; one "New Text" step once something is typed. */
  private startText(x: number, y: number, boxWidth: number | null): void {
    const t = this.newText(x, y, boxWidth);
    this.beginGesture();
    this.changed('New Text');
    this.doc = { ...this.doc, items: [...this.doc.items, t] };
    this.selection = new Set([t.id]);
    this.render();
    this.editText(t, true);
    this.pending = null;
  }

  /**
   * A press on a handle of one selected text: the sides and corners change the
   * width it wraps at (point text becomes a box); Shift on a corner, and the top
   * and bottom handles, scale it like any shape. True when it started.
   */
  private startWrap(handle: number, ev: PointerEvent, p: Pt): boolean {
    const one = this.single();
    const [fx, fy] = HANDLE_POS[handle]!;
    if (one?.kind !== 'text' || one.locked || fx === 0.5 || (ev.shiftKey && fy !== 0.5)) return false;
    this.gesture = { kind: 'wrap', handle, orig: one, startLocal: apply(invert(one.m), p), w0: layoutText(one).width };
    return true;
  }

  private finishPen(): void {
    const pen = this.pen;
    this.pen = null;
    this.drawTemp();
    this.drawUi();
    if (!pen || pen.nodes.length < 2) return;
    this.addPath(pen.nodes, false);
  }

  private addPath(nodes: PathNode[], closed: boolean): void {
    const s = this.shapeStyle;
    const item: PathItem = {
      id: newId(), name: this.nextName('Path'), kind: 'path', m: IDENTITY, paths: [{ nodes, closed }],
      fill: closed ? s.fill : null, stroke: s.stroke ?? (closed ? null : '#000000'), strokeWidth: s.strokeWidth || 1, opacity: s.opacity,
    };
    this.addItems([item], closed ? 'Closed Path' : 'Path');
  }

  // ------------------------------------------------------------------- text

  /**
   * Type into a text: the pixel tool's editor (formatted runs in a
   * contenteditable), laid over the item with the item's own transform, so it
   * wraps, aligns and scales exactly where the text will be drawn.
   */
  private editText(it: TextItem, created: boolean): void {
    this.closeEditor();
    const div = el('div', 'vec-text-editor');
    div.contentEditable = 'true';
    div.spellcheck = false;
    div.innerHTML = runsToHtml(it.runs?.length ? it.runs : [{ text: it.text }]);
    this.host.appendChild(div);
    const ed = { div, id: it.id, created, boxWidth: textProps(it).boxWidth };
    this.editor = ed;
    this.beginGesture();
    const g = this.rendered.get(it.id)?.g;
    if (g) g.style.visibility = 'hidden';
    this.placeEditor();
    this.drawUi();
    div.addEventListener('input', () => this.placeEditor());
    div.addEventListener('paste', (e) => {
      e.stopPropagation();
      if (!e.clipboardData) return;
      const runs = clipboardRuns(e.clipboardData);
      if (!runs.length) return;
      e.preventDefault();
      insertAtCaret(div, runs);
      // A long paste into point text wraps it, as in the pixel tool.
      if (ed.boxWidth === null) {
        const cur = this.doc.items.find((i) => i.id === ed.id);
        const room = cur?.kind === 'text' ? Math.round(this.doc.width - cur.x - 32) : AUTO_WRAP.max;
        if (div.scrollWidth / this.editorScale() > AUTO_WRAP.max) ed.boxWidth = Math.max(AUTO_WRAP.min, Math.min(AUTO_WRAP.max, room));
      }
      this.placeEditor();
    });
    div.addEventListener('keydown', (e) => {
      // Everything typed here is text, not an app shortcut.
      e.stopPropagation();
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); this.closeEditor(); return; }
      // Ctrl+B/I/U format the selection, as in every text editor.
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (k === 'b' || k === 'i' || k === 'u')) {
        e.preventDefault();
        document.execCommand(({ b: 'bold', i: 'italic', u: 'underline' } as Record<string, string>)[k]!);
      }
    });
    div.addEventListener('blur', () => {
      // Focus moving to the options bar (font, size) keeps the editor open.
      requestAnimationFrame(() => {
        if (this.editor?.div !== div) return;
        const a = document.activeElement;
        if (a && this.optBar.contains(a)) return;
        if (a !== div) this.closeEditor();
      });
    });
    // Focused now, not next frame: keys typed straight after the click would
    // otherwise reach the canvas and pick tools.
    const focus = (): void => {
      div.focus({ preventScroll: true });
      // Reopened text is selected whole, ready to replace; new text gets a caret.
      const range = document.createRange();
      range.selectNodeContents(div);
      if (created) range.collapse(false);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    };
    focus();
    requestAnimationFrame(() => { if (this.editor?.div === div && document.activeElement !== div) focus(); });
  }

  /** Screen pixels per unit of the edited item's own space. */
  private editorScale(): number {
    const it = this.editor ? this.doc.items.find((i) => i.id === this.editor!.id) : null;
    const m = it?.m ?? IDENTITY;
    return (Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1) * this.z;
  }

  private placeEditor(): void {
    const ed = this.editor;
    if (!ed) return;
    const it = this.doc.items.find((i) => i.id === ed.id);
    if (!it || it.kind !== 'text') return;
    const p = textProps(it);
    const div = ed.div, st = div.style;
    const z = this.z, m = it.m;
    // The item's matrix and the view, so a rotated or scaled text is edited in place.
    st.transform = `matrix(${m[0] * z}, ${m[1] * z}, ${m[2] * z}, ${m[3] * z}, ${m[4] * z + this.px}, ${m[5] * z + this.py}) translate(${it.x}px, ${it.y}px)`;
    st.fontFamily = fontFamilyCss(it.font);
    st.fontSize = `${it.size}px`;
    st.fontWeight = it.bold ? 'bold' : 'normal';
    st.fontStyle = it.italic ? 'italic' : 'normal';
    st.lineHeight = String(p.lineHeight);
    st.letterSpacing = `${p.letterSpacing}px`;
    st.textAlign = p.align;
    st.color = it.fill ?? '#000000';
    st.setProperty('--vec-ed-line', `${1 / this.editorScale()}px`);
    if (ed.boxWidth !== null) {
      st.width = `${ed.boxWidth}px`;
      st.whiteSpace = 'pre-wrap';
    } else {
      st.width = 'max-content';
      st.whiteSpace = 'pre';
    }
    div.classList.toggle('boxed', ed.boxWidth !== null);
  }

  private closeEditor(): void {
    const ed = this.editor;
    if (!ed) return;
    this.editor = null;
    const it = this.doc.items.find((i) => i.id === ed.id);
    const read = it?.kind === 'text' ? readEditor(ed.div, asTextData(it)) : null;
    ed.div.remove();
    const g = this.rendered.get(ed.id)?.g;
    if (g) g.style.visibility = '';
    if (!it || it.kind !== 'text' || !read) { this.drawUi(); return; }
    let runs: TextRun[] = read.runs ?? [{ text: read.content }];
    // Trailing blank lines and spaces are not kept.
    while (runs.length) {
      const last = runs[runs.length - 1]!;
      const t = last.text.replace(/\s+$/, '');
      if (t) { runs = [...runs.slice(0, -1), { ...last, text: t }]; break; }
      runs = runs.slice(0, -1);
    }
    const text = runsToPlain(runs);
    if (!text.trim()) {
      if (ed.created) {
        // A new text box left empty is not a step: take back the one that made it.
        this.pending = null;
        const made = this.undoStack.pop();
        if (made) this.restore(made);
        else { this.doc = { ...this.doc, items: this.doc.items.filter((i) => i.id !== it.id) }; this.render(); }
      } else {
        this.changed('Delete Text');
        this.doc = { ...this.doc, items: this.doc.items.filter((i) => i.id !== it.id) };
        this.selection.delete(it.id);
        this.render();
      }
      return;
    }
    const formatted = runsFormatted(runs) ? runs : undefined;
    if (text === it.text && runsEqual(formatted, it.runs) && ed.boxWidth === textProps(it).boxWidth) { this.pending = null; this.render(); return; }
    // A new box already has its step ("New Text"); the typing belongs to it.
    if (!ed.created) this.changed('Edit Text');
    else this.pending = null;
    const next: TextItem = { ...it, text, boxWidth: ed.boxWidth };
    if (formatted) next.runs = formatted; else delete next.runs;
    this.doc = { ...this.doc, items: this.doc.items.map((i) => (i.id === it.id ? next : i)) };
    // The box stays selected once typed, as in the pixel tool.
    this.selection = new Set([it.id]);
    this.render();
  }

  // ----------------------------------------------------------------- pointer

  private installPointer(): void {
    const svg = this.svg;
    this.host.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      const r = this.host.getBoundingClientRect();
      if (ev.ctrlKey || ev.metaKey) {
        this.zoomAt(this.z * Math.exp(-ev.deltaY * 0.0015), { x: ev.clientX - r.left, y: ev.clientY - r.top });
      } else {
        this.px -= ev.shiftKey ? ev.deltaY : ev.deltaX;
        this.py -= ev.shiftKey ? 0 : ev.deltaY;
        this.applyCam();
      }
    }, { passive: false });

    svg.addEventListener('pointerdown', (ev) => this.down(ev));
    svg.addEventListener('pointermove', (ev) => this.move(ev));
    svg.addEventListener('pointerup', (ev) => this.up(ev));
    svg.addEventListener('pointercancel', (ev) => this.up(ev));
    svg.addEventListener('dblclick', (ev) => this.dblclick(ev));
    svg.addEventListener('pointerleave', () => { this.hover = null; this.posTag.textContent = ''; if (this.pen) this.drawTemp(); });
    window.addEventListener('blur', () => { this.spaceDown = false; this.host.classList.remove('vec-pan-ready'); });
  }

  private itemAt(ev: Event): VItem | null {
    const t = ev.target instanceof Element ? ev.target.closest('[data-id]') : null;
    const id = t?.getAttribute('data-id');
    const it = id ? this.doc.items.find((i) => i.id === id) : null;
    return it && !it.locked && !it.hidden ? it : null;
  }

  /** Selection handles: with the Selection tool, and with the Text tool on a selected text. */
  private handlesShown(): boolean {
    if (this.tool === 'select') return true;
    const one = this.single();
    return this.tool === 'text' && !this.editor && one?.kind === 'text' && !one.locked;
  }

  /** Which selection handle (or the rotation zone just outside a corner) is under a screen point. */
  private handleAt(sx: number, sy: number): { kind: 'scale'; handle: number } | { kind: 'rotate' } | null {
    if (!this.handlesShown()) return null;
    const sel = this.selected();
    if (!sel.length || sel.every((i) => i.locked)) return null;
    const box = this.selBox();
    if (!box) return null;
    const a = this.toScreen(box);
    const w = box.w * this.z, h = box.h * this.z;
    for (const [k, [fx, fy]] of HANDLE_POS.entries()) {
      if (Math.abs(sx - (a.x + fx * w)) <= 6 && Math.abs(sy - (a.y + fy * h)) <= 6) return { kind: 'scale', handle: k };
    }
    const outside = sx < a.x || sx > a.x + w || sy < a.y || sy > a.y + h;
    if (outside) {
      for (const [fx, fy] of [[0, 0], [1, 0], [1, 1], [0, 1]] as const) {
        if (Math.hypot(sx - (a.x + fx * w), sy - (a.y + fy * h)) <= 22) return { kind: 'rotate' };
      }
    }
    return null;
  }

  private down(ev: PointerEvent): void {
    if (this.editor) {
      this.closeEditor();
      // With the Text tool, the click that ends typing does only that.
      if (this.tool === 'text' && ev.button === 0) return;
    }
    const r = this.svg.getBoundingClientRect();
    const sx = ev.clientX - r.left, sy = ev.clientY - r.top;
    const p = this.toDoc(ev);
    this.host.focus({ preventScroll: true });
    if (ev.button === 1 || (ev.button === 0 && (this.spaceDown || this.tool === 'hand'))) {
      ev.preventDefault();
      this.gesture = { kind: 'pan', sx: ev.clientX, sy: ev.clientY, px: this.px, py: this.py };
      this.svg.setPointerCapture(ev.pointerId);
      this.host.classList.add('vec-panning');
      return;
    }
    if (ev.button !== 0) return;
    this.svg.setPointerCapture(ev.pointerId);

    switch (this.tool) {
      case 'select': {
        const h = this.handleAt(sx, sy);
        const sel = this.selected().filter((i) => !i.locked);
        if (h?.kind === 'scale') {
          this.beginGesture();
          if (this.startWrap(h.handle, ev, p)) return;
          this.gesture = { kind: 'scale', handle: h.handle, box: this.selBox()!, orig: sel, ids: new Set(sel.map((i) => i.id)) };
          return;
        }
        if (h?.kind === 'rotate') {
          const b = this.selBox()!;
          const c = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
          this.beginGesture();
          this.gesture = { kind: 'rotate', centre: c, a0: Math.atan2(p.y - c.y, p.x - c.x), orig: sel, ids: new Set(sel.map((i) => i.id)) };
          return;
        }
        const hit = this.itemAt(ev);
        if (hit) {
          if (ev.shiftKey) {
            const next = new Set(this.selection);
            if (next.has(hit.id)) { next.delete(hit.id); this.setSelection([...next]); return; }
            next.add(hit.id);
            this.setSelection([...next]);
          } else if (!this.selection.has(hit.id)) this.setSelection([hit.id]);
          const moving = this.selected().filter((i) => !i.locked);
          this.beginGesture();
          this.gesture = { kind: 'move', start: p, orig: moving, ids: new Set(moving.map((i) => i.id)), dup: ev.altKey, moved: false };
          return;
        }
        const base = ev.shiftKey ? new Set(this.selection) : new Set<string>();
        if (!ev.shiftKey && this.selection.size) this.setSelection([]);
        this.gesture = { kind: 'marquee', start: p, now: p, add: ev.shiftKey, base };
        return;
      }
      case 'node': {
        const at = this.nodeAt(sx, sy);
        if (at) {
          const key = `${at.id}:${at.sub}:${at.idx}`;
          if (at.part === 'anchor' && ev.altKey) { this.toggleSmooth(at.id, at.sub, at.idx); return; }
          if (at.part === 'anchor') {
            if (ev.shiftKey) { if (this.nodeSel.has(key)) this.nodeSel.delete(key); else this.nodeSel.add(key); }
            else if (!this.nodeSel.has(key)) { this.nodeSel.clear(); this.nodeSel.add(key); }
          }
          const it = this.doc.items.find((i) => i.id === at.id)!;
          this.beginGesture();
          this.gesture = { kind: 'node', ...at, orig: it, startLocal: apply(invert(it.m), p), alt: ev.altKey, moved: false };
          this.drawUi();
          return;
        }
        const hit = this.itemAt(ev);
        if (hit) {
          if (!this.selection.has(hit.id) || !ev.shiftKey) this.setSelection(ev.shiftKey ? [...this.selection, hit.id] : [hit.id]);
          if (hit.kind === 'rect' || hit.kind === 'ellipse') this.say('Rectangles and ellipses have no points: Convert to Path (in Properties) to edit them point by point.');
          else if (hit.kind === 'text' || hit.kind === 'image' || hit.kind === 'raw') this.say(`${kindName(hit)} has no points to edit.`);
          return;
        }
        this.nodeSel.clear();
        this.setSelection([]);
        return;
      }
      case 'pen': {
        if (this.pen && this.pen.nodes.length >= 2) {
          const first = this.toScreen(this.pen.nodes[0]!);
          if (Math.hypot(first.x - sx, first.y - sy) <= 7) {
            const nodes = this.pen.nodes;
            this.pen = null;
            this.drawTemp();
            this.drawUi();
            this.addPath(nodes, true);
            return;
          }
        }
        if (!this.pen) this.pen = { nodes: [] };
        const prev = this.pen.nodes[this.pen.nodes.length - 1];
        // The second press of a double-click (which finishes the path) adds no point.
        if (prev && Math.hypot(this.toScreen(prev).x - sx, this.toScreen(prev).y - sy) <= 3) return;
        const node = corner(p.x, p.y);
        this.pen.nodes.push(node);
        this.gesture = { kind: 'pen-drag', node };
        this.drawTemp();
        this.drawUi();
        return;
      }
      case 'pencil':
        this.gesture = { kind: 'pencil', points: [p] };
        return;
      case 'rect':
      case 'ellipse':
      case 'line':
        this.gesture = { kind: 'draw', tool: this.tool, start: p, now: p };
        return;
      case 'text': {
        // No mousedown focus change after this: it would take focus from the editor.
        ev.preventDefault();
        // The selected box's handles: sides and corners re-wrap it, Shift+corner scales its letters.
        const h = this.handleAt(sx, sy);
        if (h) {
          const sel = this.selected().filter((i) => !i.locked);
          this.beginGesture();
          if (h.kind === 'scale') {
            if (this.startWrap(h.handle, ev, p)) return;
            this.gesture = { kind: 'scale', handle: h.handle, box: this.selBox()!, orig: sel, ids: new Set(sel.map((i) => i.id)) };
          } else {
            const b = this.selBox()!;
            const c = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
            this.gesture = { kind: 'rotate', centre: c, a0: Math.atan2(p.y - c.y, p.x - c.x), orig: sel, ids: new Set(sel.map((i) => i.id)) };
          }
          return;
        }
        const hit = this.itemAt(ev);
        if (hit?.kind === 'text') { this.setSelection([hit.id]); this.editText(hit, false); return; }
        // A click starts point text; a drag draws a box the text wraps in.
        this.gesture = { kind: 'textbox', start: p, now: p };
        return;
      }
    }
  }

  private move(ev: PointerEvent): void {
    const p = this.toDoc(ev);
    this.hover = p;
    this.posTag.textContent = `${Math.round(p.x)}, ${Math.round(p.y)}`;
    const g = this.gesture;
    if (!g) {
      if (this.pen) this.drawTemp();
      if (this.handlesShown()) {
        const r = this.svg.getBoundingClientRect();
        const h = this.handleAt(ev.clientX - r.left, ev.clientY - r.top);
        this.host.dataset['hover'] = h?.kind === 'rotate' ? 'rotate' : h?.kind === 'scale' ? (h.handle % 4 === 0 ? 'nwse' : h.handle % 4 === 2 ? 'nesw' : h.handle % 4 === 1 ? 'ns' : 'ew') : '';
      }
      return;
    }
    switch (g.kind) {
      case 'pan':
        this.px = g.px + ev.clientX - g.sx;
        this.py = g.py + ev.clientY - g.sy;
        this.applyCam();
        return;
      case 'move': {
        let dx = p.x - g.start.x, dy = p.y - g.start.y;
        if (!g.moved && Math.hypot(dx, dy) * this.z < 2) return;
        if (ev.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
        if (!g.moved) {
          g.moved = true;
          if (g.dup) {
            // Alt-drag leaves the originals where they were and moves copies.
            const copies = this.cloneItems(g.orig, 0, 0);
            this.changed('Duplicate');
            this.doc = { ...this.doc, items: [...this.doc.items, ...copies] };
            g.orig = copies;
            g.ids = new Set(copies.map((i) => i.id));
            this.selection = new Set(g.ids);
          }
        }
        const t = translate(dx, dy);
        this.replace(g.orig.map((i) => ({ ...i, m: mul(t, i.m) })), true);
        return;
      }
      case 'scale': {
        const b = g.box;
        const [fx, fy] = HANDLE_POS[g.handle]!;
        const ax = fx === 0.5 ? null : b.x + (1 - fx) * b.w, ay = fy === 0.5 ? null : b.y + (1 - fy) * b.h;
        const ox = ev.altKey ? b.x + b.w / 2 : ax, oy = ev.altKey ? b.y + b.h / 2 : ay;
        const edgeX = b.x + fx * b.w, edgeY = b.y + fy * b.h;
        let sx = ox === null ? 1 : (p.x - ox) / ((edgeX - ox) || 1e-9);
        let sy = oy === null ? 1 : (p.y - oy) / ((edgeY - oy) || 1e-9);
        const cornerHandle = fx !== 0.5 && fy !== 0.5;
        if (ev.shiftKey && cornerHandle) { const s = Math.max(Math.abs(sx), Math.abs(sy)); sx = Math.sign(sx || 1) * s; sy = Math.sign(sy || 1) * s; }
        if (Math.abs(sx) < 1e-3) sx = 1e-3;
        if (Math.abs(sy) < 1e-3) sy = 1e-3;
        const m = scaleAbout(sx, sy, ox ?? 0, oy ?? 0);
        this.replace(g.orig.map((i) => ({ ...i, m: mul(m, i.m) })), true);
        return;
      }
      case 'rotate': {
        let a = Math.atan2(p.y - g.centre.y, p.x - g.centre.x) - g.a0;
        if (ev.shiftKey) a = Math.round(a / (Math.PI / 12)) * (Math.PI / 12);
        const m = rotateAbout(a, g.centre.x, g.centre.y);
        this.replace(g.orig.map((i) => ({ ...i, m: mul(m, i.m) })), true);
        this.say(`Rotate ${Math.round((a * 180) / Math.PI)}°`);
        return;
      }
      case 'marquee': {
        g.now = p;
        const x0 = Math.min(g.start.x, p.x), y0 = Math.min(g.start.y, p.y), x1 = Math.max(g.start.x, p.x), y1 = Math.max(g.start.y, p.y);
        const hits = this.doc.items.filter((i) => {
          if (i.hidden || i.locked) return false;
          const b = this.bbox(i);
          return b.x <= x1 && b.x + b.w >= x0 && b.y <= y1 && b.y + b.h >= y0;
        });
        this.selection = new Set([...g.base, ...hits.map((i) => i.id)]);
        this.drawUi();
        return;
      }
      case 'draw':
        g.now = p;
        this.drawTempShape(ev);
        return;
      case 'textbox': {
        g.now = p;
        this.temp.replaceChildren();
        if (Math.hypot(p.x - g.start.x, p.y - g.start.y) * this.z >= 3) {
          this.svgEl('rect', { x: Math.min(g.start.x, p.x), y: Math.min(g.start.y, p.y), width: Math.abs(p.x - g.start.x), height: Math.abs(p.y - g.start.y), class: 'vec-text-draft' }, this.temp);
        }
        return;
      }
      case 'wrap': {
        const it = g.orig;
        const local = apply(invert(it.m), p);
        const dx = local.x - g.startLocal.x;
        const left = HANDLE_POS[g.handle]![0] === 0;
        const w = Math.max(20, Math.round(left ? g.w0 - dx : g.w0 + dx));
        this.replace([{ ...it, boxWidth: w, x: left ? it.x + (g.w0 - w) : it.x }], true);
        this.say(`Width ${w} px`);
        return;
      }
      case 'pencil': {
        const last = g.points[g.points.length - 1]!;
        if (Math.hypot(p.x - last.x, p.y - last.y) * this.z >= 1) g.points.push(p);
        this.drawTemp();
        return;
      }
      case 'pen-drag': {
        const nd = g.node;
        nd.ox = p.x; nd.oy = p.y;
        nd.ix = 2 * nd.x - p.x; nd.iy = 2 * nd.y - p.y;
        this.drawTemp();
        this.drawUi();
        return;
      }
      case 'node': {
        const it = g.orig;
        const local = apply(invert(it.m), p);
        const dx = local.x - g.startLocal.x, dy = local.y - g.startLocal.y;
        if (!g.moved && Math.hypot(dx, dy) * this.z < 1) return;
        g.moved = true;
        if (it.kind === 'line') {
          const next = g.idx === 0 ? { ...it, x1: it.x1 + dx, y1: it.y1 + dy } : { ...it, x2: it.x2 + dx, y2: it.y2 + dy };
          this.replace([next], true);
          return;
        }
        if (it.kind !== 'path') return;
        const sp = it.paths[g.sub]!;
        let nodes: PathNode[];
        if (g.part === 'anchor') {
          const moving = new Set<number>();
          for (const [ni] of sp.nodes.entries()) if (this.nodeSel.has(`${it.id}:${g.sub}:${ni}`)) moving.add(ni);
          moving.add(g.idx);
          nodes = sp.nodes.map((n, ni) => (moving.has(ni) ? { x: n.x + dx, y: n.y + dy, ix: n.ix + dx, iy: n.iy + dy, ox: n.ox + dx, oy: n.oy + dy } : n));
        } else {
          const n = sp.nodes[g.idx]!;
          const hx = (g.part === 'out' ? n.ox : n.ix) + dx, hy = (g.part === 'out' ? n.oy : n.iy) + dy;
          const other = g.part === 'out' ? { x: n.ix, y: n.iy } : { x: n.ox, y: n.oy };
          const v1x = (g.part === 'out' ? n.ox : n.ix) - n.x, v1y = (g.part === 'out' ? n.oy : n.iy) - n.y;
          const v2x = other.x - n.x, v2y = other.y - n.y;
          const len2 = Math.hypot(v2x, v2y);
          // Smooth = the two handles were in line: keep them so, at the other's own length.
          const smooth = !ev.altKey && len2 > 1e-6 && Math.abs(v1x * v2y - v1y * v2x) < 1e-3 * Math.max(1, Math.hypot(v1x, v1y) * len2) && v1x * v2x + v1y * v2y < 0;
          let ox2 = other.x, oy2 = other.y;
          if (smooth) {
            const l = Math.hypot(hx - n.x, hy - n.y) || 1e-9;
            ox2 = n.x - ((hx - n.x) / l) * len2; oy2 = n.y - ((hy - n.y) / l) * len2;
          }
          const nn: PathNode = g.part === 'out' ? { ...n, ox: hx, oy: hy, ix: ox2, iy: oy2 } : { ...n, ix: hx, iy: hy, ox: ox2, oy: oy2 };
          nodes = sp.nodes.map((x, ni) => (ni === g.idx ? nn : x));
        }
        const paths = it.paths.map((s, k) => (k === g.sub ? { ...s, nodes } : s));
        this.replace([{ ...it, paths }], true);
        return;
      }
    }
  }

  private drawTempShape(ev: PointerEvent): void {
    const g = this.gesture;
    if (g?.kind !== 'draw') return;
    this.temp.replaceChildren();
    const it = this.shapeFrom(g.tool, g.start, g.now, ev.shiftKey, ev.altKey);
    if (it) {
      const w = document.createElementNS(NS, 'g');
      w.innerHTML = shapeMarkup(it);
      this.temp.appendChild(w);
    }
  }

  private up(ev: PointerEvent): void {
    const g = this.gesture;
    this.gesture = null;
    this.host.classList.remove('vec-panning');
    if (this.svg.hasPointerCapture(ev.pointerId)) this.svg.releasePointerCapture(ev.pointerId);
    if (!g) return;
    switch (g.kind) {
      case 'move':
      case 'scale':
      case 'rotate':
      case 'node':
      case 'wrap':
        this.pending = null;
        this.renderPanels();
        this.drawUi();
        return;
      case 'marquee':
        this.setSelection([...this.selection]);
        return;
      case 'draw': {
        const p = this.toDoc(ev);
        const tiny = Math.hypot(p.x - g.start.x, p.y - g.start.y) * this.z < 3;
        this.temp.replaceChildren();
        if (tiny) {
          if (g.tool === 'line') return;
          // A click makes a 100 px shape centred on it.
          const a = { x: g.start.x - 50, y: g.start.y - 50 }, b = { x: g.start.x + 50, y: g.start.y + 50 };
          const it = this.shapeFrom(g.tool, a, b, false);
          if (it) this.addItems([it], kindName(it));
          return;
        }
        const it = this.shapeFrom(g.tool, g.start, p, ev.shiftKey, ev.altKey);
        if (it) this.addItems([it], kindName(it));
        return;
      }
      case 'pencil': {
        this.temp.replaceChildren();
        if (g.points.length < 2) return;
        const nodes = smoothPath(g.points, Math.max(0.05, this.smoothing / this.z));
        const first = g.points[0]!, last = g.points[g.points.length - 1]!;
        const closed = g.points.length > 8 && Math.hypot(first.x - last.x, first.y - last.y) * this.z < 8;
        if (closed && nodes.length > 2) nodes.pop();
        this.addPath(nodes, closed);
        return;
      }
      case 'pen-drag':
        this.drawTemp();
        this.drawUi();
        return;
      case 'textbox': {
        this.temp.replaceChildren();
        const p = this.toDoc(ev);
        const dragged = Math.hypot(p.x - g.start.x, p.y - g.start.y) * this.z >= 3;
        const lineH = this.textStyle.size * this.textStyle.lineHeight;
        if (dragged) {
          const w = Math.max(40, Math.round(Math.abs(p.x - g.start.x)));
          this.startText(Math.min(g.start.x, p.x), Math.min(g.start.y, p.y), w);
        } else {
          // Point text: its first line centred on the click.
          this.startText(g.start.x, g.start.y - lineH / 2, null);
        }
        return;
      }
      case 'pan':
        return;
    }
  }

  private dblclick(ev: MouseEvent): void {
    if (this.tool === 'pen') { this.finishPen(); return; }
    const hit = this.itemAt(ev);
    if (!hit) {
      // As on a pixel document: a double-click on empty canvas starts text there.
      if (this.tool === 'select' && !this.editor) {
        const p = this.toDoc(ev);
        this.startText(p.x, p.y - (this.textStyle.size * this.textStyle.lineHeight) / 2, null);
      }
      return;
    }
    if (hit.kind === 'text') { this.setSelection([hit.id]); this.editText(hit, false); return; }
    if ((hit.kind === 'path' || hit.kind === 'line') && this.tool === 'select') {
      this.setTool('node');
      this.setSelection([hit.id]);
      this.say('Editing points. Press V to go back to the Selection tool.');
    }
  }

  // ------------------------------------------------------------------- files

  /** Save as SVG: to the file it came from, or wherever the picker says. */
  async save(as: boolean): Promise<boolean> {
    this.closeEditor();
    this.finishPen();
    let handle = as ? null : this.handle;
    if (handle && !await canWrite(handle)) handle = null;
    const text = toSvg(this.doc);
    const state = this.state;
    try {
      if (!handle) {
        const picked = await pickSave(`${this.name}.svg`, 'svg');
        if (picked === null) return false;
        if (picked === 'unsupported') {
          download(new Blob([text], { type: 'image/svg+xml' }), `${this.name}.svg`);
          this.say(`Downloaded ${this.name}.svg.`);
          return false;
        }
        handle = picked;
      }
      await writeText(handle, text);
      this.handle = handle;
      this.name = handle.name.replace(/\.svg$/i, '') || this.name;
      this.savedState = state;
      this.syncTitle();
      this.say(`Saved ${handle.name}.`);
      return true;
    } catch (e) {
      this.say(`Save failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /** The artboard as a picture, through the browser's own SVG renderer. */
  private async picture(scale = 1): Promise<HTMLCanvasElement> {
    const svgText = toSvg(this.doc, { metadata: false });
    const url = URL.createObjectURL(new Blob([svgText], { type: 'image/svg+xml' }));
    try {
      const img = await loadImage(url);
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(this.doc.width * scale));
      c.height = Math.max(1, Math.round(this.doc.height * scale));
      const ctx = c.getContext('2d')!;
      ctx.drawImage(img, 0, 0, c.width, c.height);
      return c;
    } finally { URL.revokeObjectURL(url); }
  }

  async exportPng(): Promise<void> {
    this.closeEditor();
    try {
      const c = await this.picture(1);
      const data = c.toDataURL('image/png');
      const blob = await (await fetch(data)).blob();
      download(blob, `${this.name}.png`);
      this.say(`Exported ${this.name}.png (${c.width} × ${c.height}).`);
    } catch (e) {
      this.say(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async toPixels(): Promise<void> {
    this.closeEditor();
    this.finishPen();
    const c = await this.picture(1);
    const img = await loadImage(c.toDataURL('image/png'));
    if (!await this.settleUnsaved()) return;
    this.hostApp.rasterize(img, this.doc.width, this.doc.height, this.name);
  }
}

/** A vector document from an .svg file's text; throws with a sentence when it is not one. */
export function readSvgDocument(text: string, name: string): VectorDoc {
  return fromSvg(text, name);
}
