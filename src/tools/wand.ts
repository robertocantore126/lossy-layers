import { scaleXOf, scaleYOf } from '../core/transform';
import { floodAsync } from './pixels';
import { Compositor } from '../core/compositor';
import { flag } from '../core/flags';
import { TiledSurface } from '../core/tiles/surface';
import { featherMaskTiles, floodTiles, maskSurface } from './floodTiles';
export { floodMask } from './flood';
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
async function sampleSource(ctx: ToolContext, allLayers: boolean): Promise<HTMLCanvasElement | null> {
  if (allLayers) return ctx.compositeAsync ? ctx.compositeAsync() : ctx.composite();
  const l = ctx.store.activeLayer();
  if (!l) return null;
  const doc = ctx.store.doc;
  const out = newCanvas(doc.width, doc.height);
  ctx2d(out).drawImage(ctx.store.maskedPixels(l), l.x, l.y, l.canvas.width * scaleXOf(l), l.canvas.height * scaleYOf(l));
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
  private generation = 0;
  private running: AbortController | null = null;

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

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void { void this.select(p, ctx, mods); }
  onCancel(): void { this.generation++; this.running?.abort(); this.running = null; }
  onKey(e: KeyboardEvent): boolean { if (e.key !== 'Escape') return false; this.onCancel(); return true; }
  private async select(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): Promise<void> {
    // A flood over a huge layer keeps the tiles coming; a second click drops
    // the first instead of leaving it to finish unseen.
    this.running?.abort();
    const running = new AbortController();
    this.running = running;
    const generation = ++this.generation, doc = ctx.store.doc, revision = ctx.store.revision(), version = ctx.store.selection.version;
    const op = opFor(mods, this.op), tolerance = this.tolerance, contiguous = this.contiguous, antiAlias = this.antiAlias;
    const current = (): boolean => generation === this.generation && doc === ctx.store.doc && revision === ctx.store.revision() && version === ctx.store.selection.version;
    ctx.status?.('Computing selection...');
    try {
      // A layer no canvas can hold floods its tiles; the all-layers sample of a
      // document that size is the compositor's own tiled surface, so neither
      // path flattens the document.
      const layerTiles = this.allLayers ? null : (ctx.store.activeLayer()?.surface ?? null);
      const beyond = Math.max(doc.width, doc.height, layerTiles?.width ?? 0, layerTiles?.height ?? 0) > 16384;
      const tiles = beyond || flag('tileFlood');
      const src: TiledSurface | HTMLCanvasElement | null = layerTiles && tiles
        ? layerTiles
        : this.allLayers && tiles
          ? await new Compositor().compositeSurface(doc)
          : await sampleSource(ctx, this.allLayers);
      if (!src || !current()) return;
      if (src instanceof TiledSurface) {
        const mask = await floodTiles(src, Math.floor(p.x), Math.floor(p.y), tolerance, contiguous, running.signal);
        if (!mask || !current()) return;
        const surface = antiAlias ? await featherMaskTiles(mask, 0.5) : await maskSurface(mask);
        if (!current()) return;
        commitSelection(ctx, surface, op);
      } else {
        const mask = await floodAsync(src, Math.floor(p.x), Math.floor(p.y), tolerance, contiguous);
        if (!mask || !current()) return;
        if (antiAlias) {
          const soft = newCanvas(mask.width, mask.height), c = ctx2d(soft);
          c.filter = 'blur(0.5px)'; c.drawImage(mask, 0, 0); commitSelection(ctx, soft, op);
        } else commitSelection(ctx, mask, op);
      }
      ctx.status?.('Selection ready.');
    } catch (e) { if (current()) ctx.status?.(String(e)); }
  }

  onPointerMove(): void {}
  onPointerUp(): void {}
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
    const version = ctx.store.selection.version, revision = ctx.store.revision();
    ctx.status?.('Computing selection...');
    void (ctx.compositeAsync ? ctx.compositeAsync() : Promise.resolve(ctx.composite()))
      .then(source => {
        if (generation !== this.generation || doc !== ctx.store.doc || revision !== ctx.store.revision()) throw new Error('Selection cancelled.');
        return ctx.segmenter.segment(source, revision, { points, box: null, restrict: null });
      })
      .then((res) => {
        if (generation !== this.generation || doc !== ctx.store.doc || revision !== ctx.store.revision() || version !== ctx.store.selection.version) return;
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
