import type { StrokeSample } from '../core/brush';
import { ctx2d, newCanvas } from '../core/canvas';
import type { SelectionOp } from '../core/selection';
import type { PointerMods } from '../core/types';
import type { SegmentPoint, SegmentResult } from '../segment/types';
import { checkbox, el, hint, slider } from '../ui/controls';
import { commitSelection, opButtons, opFor } from './selectionKit';
import type { SelectionGuide, Tool, ToolContext } from './types';

/*
 * Photoshop's W group, minus Object Selection (select.ts): Quick Selection,
 * which here asks Segment Anything about the strokes you paint, and the Magic
 * Wand, which floods by colour.
 */

/** The pixels a selection tool looks at: the whole picture, or the active layer alone. */
function sampleSource(ctx: ToolContext, allLayers: boolean): HTMLCanvasElement | null {
  if (allLayers) return ctx.composite();
  const l = ctx.store.activeLayer();
  if (!l) return null;
  const doc = ctx.store.doc;
  const out = newCanvas(doc.width, doc.height);
  ctx2d(out).drawImage(ctx.store.maskedPixels(l), l.x, l.y, l.canvas.width * l.scale, l.canvas.height * l.scale);
  return out;
}

// --------------------------------------------------------------- magic wand

class MagicWandTool implements Tool {
  readonly id = 'magic-wand';
  readonly label = 'Magic Wand';
  readonly icon = '<path d="M4 20 15 9"/><path d="M15 4v2M19 8h2M18 5l1.5-1.5M12 5l-1-1M18 11l1 1"/><path d="m13.5 7.5 3 3"/>';
  readonly hint = 'Click a colour to select it. Shift adds, Alt subtracts, Shift+Alt intersects.';
  readonly shortcut = 'w';
  readonly group = 'wand';
  private op: SelectionOp = 'replace';
  private tolerance = 32;
  private contiguous = true;
  private antiAlias = true;
  private allLayers = false;

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.appendChild(el('p', 'sign', this.label));
    host.appendChild(opButtons(this.op, (op) => { this.op = op; ctx.refreshOptions(); }));
    host.appendChild(slider({
      label: 'Tolerance', min: 0, max: 255, value: this.tolerance,
      onInput: (n) => { this.tolerance = n; },
    }));
    host.appendChild(checkbox('Anti-alias', this.antiAlias, (v) => { this.antiAlias = v; }));
    host.appendChild(checkbox('Contiguous', this.contiguous, (v) => { this.contiguous = v; }));
    host.appendChild(checkbox('Sample All Layers', this.allLayers, (v) => { this.allLayers = v; }));
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    const src = sampleSource(ctx, this.allLayers);
    if (!src) return;
    const mask = floodMask(src, Math.floor(p.x), Math.floor(p.y), this.tolerance, this.contiguous);
    if (!mask) return;
    if (this.antiAlias) {
      // Half a pixel of blur is what Photoshop's anti-alias amounts to on a flood.
      const soft = newCanvas(mask.width, mask.height);
      const c = ctx2d(soft);
      c.filter = 'blur(0.5px)';
      c.drawImage(mask, 0, 0);
      commitSelection(ctx, soft, opFor(mods, this.op));
    } else {
      commitSelection(ctx, mask, opFor(mods, this.op));
    }
  }

  onPointerMove(): void {}
  onPointerUp(): void {}
}

/**
 * Pixels within `tol` of the one at (x, y) on every channel, alpha included:
 * connected to it when `contiguous`, anywhere otherwise.
 */
export function floodMask(src: HTMLCanvasElement, x: number, y: number, tol: number, contiguous: boolean): HTMLCanvasElement | null {
  const w = src.width;
  const h = src.height;
  if (x < 0 || y < 0 || x >= w || y >= h) return null;
  const d = ctx2d(src).getImageData(0, 0, w, h).data;
  const o = (y * w + x) * 4;
  const r = d[o]!;
  const g = d[o + 1]!;
  const b = d[o + 2]!;
  const a = d[o + 3]!;
  const near = (i: number): boolean => {
    const j = i * 4;
    return Math.abs(d[j]! - r) <= tol && Math.abs(d[j + 1]! - g) <= tol && Math.abs(d[j + 2]! - b) <= tol && Math.abs(d[j + 3]! - a) <= tol;
  };
  const sel = new Uint8Array(w * h);
  if (contiguous) {
    // Scanline flood: each span is filled whole, and only its ends push work.
    const stack = [y * w + x];
    while (stack.length) {
      const i = stack.pop()!;
      if (sel[i] || !near(i)) continue;
      const row = Math.floor(i / w) * w;
      let lx = i;
      while (lx > row && !sel[lx - 1] && near(lx - 1)) lx--;
      let rx = i;
      while (rx < row + w - 1 && !sel[rx + 1] && near(rx + 1)) rx++;
      for (let k = lx; k <= rx; k++) {
        sel[k] = 1;
        if (k - w >= 0 && !sel[k - w]) stack.push(k - w);
        if (k + w < w * h && !sel[k + w]) stack.push(k + w);
      }
    }
  } else {
    for (let i = 0; i < sel.length; i++) if (near(i)) sel[i] = 1;
  }
  const out = newCanvas(w, h);
  const c = ctx2d(out);
  const img = c.createImageData(w, h);
  for (let i = 0; i < sel.length; i++) {
    if (!sel[i]) continue;
    const j = i * 4;
    img.data[j] = 255;
    img.data[j + 1] = 255;
    img.data[j + 2] = 255;
    img.data[j + 3] = 255;
  }
  c.putImageData(img, 0, 0);
  return out;
}

// ---------------------------------------------------------- quick selection

/**
 * Quick Selection: paint over what you want and the selection grows to it.
 *
 * Photoshop grows by colour and edges; here the stroke is a prompt for
 * Segment Anything, so painting across an object selects the object rather
 * than a patch of similar colour. As in Photoshop the tool switches itself to
 * Add after the first stroke, so stroke after stroke builds one selection,
 * and Alt-painting takes away.
 */
class QuickSelectionTool implements Tool {
  readonly id = 'quick-selection';
  readonly label = 'Quick Selection';
  readonly icon = '<path d="M5 19c2-1 3-3 5-6l5-7 3 2-5 7c-2 3-4 4-8 4z"/><path d="M14 4c3-1 6 1 6 4" stroke-dasharray="2 2"/>';
  readonly hint = 'Paint over what you want. Strokes add (Alt-paint subtracts); [ and ] resize the brush.';
  readonly shortcut = 'w';
  readonly group = 'wand';
  private op: SelectionOp = 'replace';
  private size = 30;
  private stroke: { points: SegmentPoint[]; op: SelectionOp; last: StrokeSample } | null = null;
  private preview: SelectionGuide['preview'] = null;
  private busy = false;
  private again = false;
  private generation = 0;
  private note = '';

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.appendChild(el('p', 'sign', this.label));
    host.appendChild(opButtons(this.op, (op) => { this.op = op; ctx.refreshOptions(); }));
    host.appendChild(slider({
      label: 'Size', min: 2, max: 300, value: this.size, unit: ' px',
      onInput: (n) => { this.size = n; },
    }));
    if (this.note) host.appendChild(hint(this.note));
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (e.key === 'Escape' && (this.stroke || this.finishing || this.busy)) {
      this.onCancel(ctx);
      return true;
    }
    if (e.key !== '[' && e.key !== ']') return false;
    this.size = Math.max(2, Math.min(300, this.size + (e.key === '[' ? -5 : 5)));
    ctx.refreshOptions();
    return true;
  }

  onCancel(ctx: ToolContext): void {
    this.generation++;
    this.stroke = null;
    this.finishing = null;
    this.again = false;
    this.preview = null;
    ctx.requestOverlay();
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    // After the first stroke a plain stroke adds, which is Photoshop's own rule.
    this.onCancel(ctx);
    const fallback = this.op === 'replace' && !ctx.store.selection.empty ? 'add' : this.op;
    this.stroke = { points: [{ x: p.x, y: p.y, label: 1 }], op: opFor(mods, fallback), last: p };
    this.ask(ctx);
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    const s = this.stroke;
    if (!s) return;
    if (Math.hypot(p.x - s.last.x, p.y - s.last.y) < Math.max(4, this.size / 2)) return;
    s.last = p;
    s.points.push({ x: p.x, y: p.y, label: 1 });
    this.ask(ctx);
  }

  onPointerUp(_p: StrokeSample, ctx: ToolContext): void {
    const s = this.stroke;
    if (!s) return;
    // The final answer is asked for once the last in-flight one is back.
    this.finishing = s;
    this.stroke = null;
    this.ask(ctx);
  }

  private finishing: { points: SegmentPoint[]; op: SelectionOp } | null = null;

  /** At most a dozen points, spread along the stroke: SAM does better with fewer, well placed. */
  private prompt(points: SegmentPoint[]): SegmentPoint[] {
    if (points.length <= 12) return points;
    const out: SegmentPoint[] = [];
    for (let i = 0; i < 12; i++) out.push(points[Math.round((i / 11) * (points.length - 1))]!);
    return out;
  }

  /** The candidate that covers the most of the stroke; the model's score breaks ties. */
  private pick(res: SegmentResult, points: SegmentPoint[], docW: number, docH: number): number {
    let best = res.best;
    let bestHits = -1;
    for (let k = 0; k < res.masks.length; k++) {
      const m = res.masks[k]!;
      const d = ctx2d(m.canvas).getImageData(0, 0, m.width, m.height).data;
      let hits = 0;
      for (const p of points) {
        const x = Math.min(m.width - 1, Math.floor((p.x / docW) * m.width));
        const y = Math.min(m.height - 1, Math.floor((p.y / docH) * m.height));
        if (d[(y * m.width + x) * 4 + 3]! >= 128) hits++;
      }
      if (hits > bestHits || (hits === bestHits && res.scores[k]! > res.scores[best]!)) {
        bestHits = hits;
        best = k;
      }
    }
    return best;
  }

  private ask(ctx: ToolContext): void {
    if (this.busy) {
      this.again = true;
      return;
    }
    const finishing = this.finishing;
    const s = finishing ?? this.stroke;
    if (!s) return;
    this.busy = true;
    const points = this.prompt(s.points);
    const doc = ctx.store.doc;
    const generation = this.generation;
    const version = ctx.store.selection.version;
    void ctx.segmenter
      .segment(ctx.composite(), ctx.store.revision(), { points, box: null, restrict: null })
      .then((res) => {
        if (generation !== this.generation || doc !== ctx.store.doc || version !== ctx.store.selection.version) return;
        const i = this.pick(res, points, doc.width, doc.height);
        const m = res.masks[i]!;
        if (finishing) {
          this.finishing = null;
          this.preview = null;
          commitSelection(ctx, m.canvas, s.op);
        } else {
          this.preview = { canvas: m.canvas, width: m.width, height: m.height, key: res.revision };
          ctx.requestOverlay();
        }
        this.note = '';
      })
      .catch((e: unknown) => {
        if (generation !== this.generation) return;
        this.finishing = null;
        this.note = e instanceof Error ? e.message : String(e);
        ctx.refreshOptions();
      })
      .finally(() => {
        this.busy = false;
        if (this.again || this.finishing) {
          this.again = false;
          this.ask(ctx);
        }
      });
  }

  guide(): SelectionGuide | null {
    const s = this.stroke ?? this.finishing;
    if (!s && !this.preview) return null;
    return {
      shape: null,
      preview: this.preview,
      points: s ? s.points.map((p) => ({ x: p.x, y: p.y, positive: s.op !== 'subtract' })) : null,
    };
  }
}

export const magicWandTool = new MagicWandTool();
export const quickSelectionTool = new QuickSelectionTool();
