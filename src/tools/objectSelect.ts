import type { StrokeSample } from '../core/brush';
import { ctx2d, formatBytes, newCanvas } from '../core/canvas';
import type { SelectionOp } from '../core/selection';
import type { PointerMods, Size } from '../core/types';
import { colourObjects, outlineContrast, toLab } from '../segment/colourObjects';
import { refineMask } from '../segment/refine';
import { SEGMENT_MODELS, type SegmentModel, type SegmentResult } from '../segment/types';
import { button, checkbox, chipRow, el, hint, row } from '../ui/controls';
import { commitSelection, opButtons, opFor } from './selectionKit';
import type { SelectionGuide, Tool, ToolContext } from './types';

/*
 * Object Selection, as Photoshop's works.
 *
 * - Object Finder on: hovering highlights the object under the pointer, a
 *   click selects it.
 * - Drag a rectangle (or a lasso, in Lasso mode) round an object to select it,
 *   as PhotoCraft does: the subject model (BiRefNet) reads the area round the
 *   shape close up, and what stands out there, cut to the shape, is the
 *   object (see `objectInBox`). SAM is the fallback when nothing stands out.
 * - Shift adds, Alt subtracts (Alt-drag round a part to take it away),
 *   Shift+Alt intersects; otherwise the options bar's mode applies.
 * - Select Subject reads the whole picture with the saliency model.
 */

type Mode = 'rectangle' | 'lasso';

/** Below this many screen pixels a press is a click, not a drag. */
const CLICK_PX = 4;
/** Hover decodes are skipped for moves shorter than this, in document pixels. */
const HOVER_STEP = 6;

/** Coverage at or above this is inside an object. */
const SOLID = 128;

/** The area round a box is segmented by colour at most this many pixels on its long side. */
const COLOUR_SIDE = 400;
/** The edge refinement's cell for colour objects, in their pixels (reach ≈ 1.5 cells). */
const COLOUR_CELLS = 2.5;
/** How much sharper the colour objects' outline must be than SAM's for them to win. */
const COLOUR_EDGE = 1.15;

/** The share of the picture's subject a box must hold to be answered with the whole subject. */
const WHOLE_SHARE = 0.6;

/** How far past the drawn shape SAM's answer may run, as a share of the shape's size each way. */
const SPILL = 0.5;

/**
 * The shape somebody drew, as a document-sized mask: a box, or a closed lasso.
 *
 * It is both the question — which objects are these? — and the answer of last
 * resort, when no object can be found under it at all.
 */
function drawnRegion(
  box: [number, number, number, number],
  lasso: readonly number[] | null,
  w: number,
  h: number,
): HTMLCanvasElement {
  const out = newCanvas(w, h);
  const c = ctx2d(out);
  c.fillStyle = '#ffffff';
  if (lasso) {
    c.beginPath();
    c.moveTo(lasso[0]!, lasso[1]!);
    for (let i = 2; i < lasso.length - 1; i += 2) c.lineTo(lasso[i]!, lasso[i + 1]!);
    c.closePath();
    // Even-odd, the same rule a lasso selection is filled by: a lasso can cross
    // itself, and the overlap is what people expect to be left out.
    c.fill('evenodd');
    return out;
  }
  const [x0, y0, x1, y1] = box;
  c.fillRect(x0, y0, x1 - x0, y1 - y0);
  return out;
}

interface Rect { x: number; y: number; width: number; height: number }

/**
 * What the models look at: `canvas` is the document's `rect`, at its size.
 *
 * Sampling one layer gives the models that layer's pixels only, cut to the
 * part of the document it covers. Handing them the layer on a document-sized
 * canvas instead put it on a sea of transparent black, and the saliency model
 * — asked what stands out — answered with the layer's own rectangle.
 */
interface Source { canvas: HTMLCanvasElement; identity: string; rect: Rect }

const isWhole = (r: Rect, doc: Size): boolean => r.x === 0 && r.y === 0 && r.width === doc.width && r.height === doc.height;

/** A mask covering `rect`, at any resolution, put in its place on a document-sized canvas. */
function placed(mask: HTMLCanvasElement, rect: Rect, doc: Size): HTMLCanvasElement {
  // Only a mask that is already the document's size can be passed through:
  // SAM answers at its own resolution even about the whole document, and
  // everything downstream reads masks in document pixels. Passing a 1024-wide
  // answer through on a 2548-wide document put the selection, shrunk, in the
  // top-left corner.
  if (isWhole(rect, doc) && mask.width === doc.width && mask.height === doc.height) return mask;
  const out = newCanvas(doc.width, doc.height);
  const c = ctx2d(out);
  c.imageSmoothingQuality = 'high';
  c.drawImage(mask, rect.x, rect.y, rect.width, rect.height);
  return out;
}

/** `source` cut to `region`, both document-sized. */
function restrictTo(source: HTMLCanvasElement, region: HTMLCanvasElement, doc: Size): HTMLCanvasElement {
  const out = newCanvas(doc.width, doc.height);
  const c = ctx2d(out);
  c.imageSmoothingQuality = 'high';
  c.drawImage(source, 0, 0, doc.width, doc.height);
  c.globalCompositeOperation = 'destination-in';
  c.drawImage(region, 0, 0);
  return out;
}

class ObjectSelectionTool implements Tool {
  readonly id = 'object-selection';
  readonly label = 'Object Selection';
  readonly icon = '<rect x="4" y="4" width="16" height="16" rx="1" stroke-dasharray="2.5 2"/><path d="M9 16c-1-3 0-7 3-8 3 0 4 3 3 6-1 2-4 3-6 2z" fill="currentColor" fill-opacity=".35"/>';
  readonly shortcut = 'w';
  readonly group = 'wand';
  private op: SelectionOp = 'replace';
  private mode: Mode = 'rectangle';
  private finder = true;
  private allLayers = false;
  private hardEdge = false;
  private refineEdge = true;
  /**
   * Which model answers a box or lasso. SAM by default: on an illustration
   * measured against Photoshop (hair clips, a bow, a box held in a hand) SAM
   * matched it at 0.66–0.94 and PhotoCraft's subject-model method at
   * 0.15–0.77, since in a crop of hair everything is foreground to it.
   */
  private boxMethod: 'sam' | 'photocraft' = 'sam';
  private drag: { start: StrokeSample; cur: StrokeSample; points: number[]; op: SelectionOp } | null = null;
  private hover: { x: number; y: number; result: SegmentResult; mask: HTMLCanvasElement } | null = null;
  /**
   * What stands out in the picture, held until the picture changes.
   *
   * A salient run is most of a second, and every rectangle and lasso drag asks
   * the same question about the same pixels, so it is asked once per revision
   * of the picture. Nothing is cached across an edit: `identity` is built from
   * the revision, which every write to pixels changes.
   */
  private subject: { key: string; mask: HTMLCanvasElement } | null = null;
  private preview: SelectionGuide['preview'] = null;
  private decoding = false;
  private queued: { x: number; y: number } | null = null;
  /** Bumped when the hover is dropped, so a late answer is not shown. */
  private hoverGen = 0;
  private working = false;
  private workGen = 0;
  private note = '';

  get hint(): string {
    return this.finder
      ? 'Hover to find an object, click to select it — or drag round one. Shift adds, Alt subtracts, Shift+Alt intersects.'
      : 'Drag round an object to select it. Shift adds, Alt subtracts, Shift+Alt intersects.';
  }

  /** For the tool strip's flyout entries. */
  setMode(m: Mode): void {
    this.mode = m;
  }

  // -------------------------------------------------------------- options

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.appendChild(el('p', 'sign', this.label));
    host.appendChild(opButtons(this.op, (op) => { this.op = op; ctx.refreshOptions(); }));
    host.appendChild(chipRow<Mode>('Mode', [
      { label: 'Rectangle', value: 'rectangle' },
      { label: 'Lasso', value: 'lasso' },
    ], (m) => m === this.mode, (m) => { this.mode = m; ctx.refreshOptions(); }));
    host.appendChild(checkbox('Object Finder', this.finder, (v) => {
      this.finder = v;
      if (v) void this.warm(ctx);
      else this.dropHover(ctx);
      ctx.refreshOptions();
    }));
    host.appendChild(checkbox('Sample All Layers', this.allLayers, (v) => {
      this.allLayers = v;
      this.dropHover(ctx);
    }));
    host.appendChild(checkbox('Hard Edge', this.hardEdge, (v) => { this.hardEdge = v; }));
    host.appendChild(checkbox('Refine Edge', this.refineEdge, (v) => { this.refineEdge = v; }));
    host.appendChild(chipRow<'sam' | 'photocraft'>('Box', [
      { label: 'SAM', value: 'sam' },
      { label: 'PhotoCraft', value: 'photocraft' },
    ], (m) => m === this.boxMethod, (m) => { this.boxMethod = m; ctx.refreshOptions(); }));
    host.appendChild(row(
      button('Select Subject', () => void this.selectSubject(ctx), 'chip accent', 'Select the main subject of the picture'),
    ));
    host.appendChild(this.modelRow(ctx));
    if (this.working) host.appendChild(hint('Working…'));
    if (this.note) host.appendChild(hint(this.note));
  }

  private modelRow(ctx: ToolContext): HTMLElement {
    const s = ctx.segmenter;
    const wrap = el('div', 'field');
    wrap.appendChild(chipRow<SegmentModel>('Model', (['precise', 'accurate', 'fast'] as const).map((m) => ({
      label: `${SEGMENT_MODELS[m].label} · ${SEGMENT_MODELS[m].size}`,
      value: m,
    })), (m) => s.model === m, (m) => {
      this.dropHover(ctx);
      s.setModel(m);
      ctx.refreshOptions();
    }));
    const p = s.progress;
    const text = s.status === 'ready' ? `Ready on ${s.device}.`
      : s.status === 'loading' ? (p ? `Downloading — ${formatBytes(p.loaded)} of ${formatBytes(p.total)}, cached after this.` : 'Loading the model…')
        : s.status === 'encoding' ? 'Reading the image…'
          : s.status === 'error' ? (s.error ?? 'The model could not be loaded.')
            : 'Loads on first use.';
    wrap.appendChild(hint(text));
    return wrap;
  }

  onActivate(ctx: ToolContext): void {
    if (this.finder) void this.warm(ctx);
  }

  // ------------------------------------------------------------- sources

  /** What the models look at, and the key it is cached under. */
  private async source(ctx: ToolContext): Promise<Source | null> {
    const doc = ctx.store.doc;
    if (this.allLayers) {
      const identity = ctx.store.revision(), gen = this.workGen, hoverGen = this.hoverGen;
      ctx.status?.('Computing composite...');
      try {
        const canvas = ctx.compositeAsync ? await ctx.compositeAsync() : ctx.composite();
        if (doc !== ctx.store.doc || identity !== ctx.store.revision() || gen !== this.workGen || hoverGen !== this.hoverGen) return null;
        return { canvas, identity, rect: { x: 0, y: 0, width: doc.width, height: doc.height } };
      } catch (e) { if (gen === this.workGen) ctx.status?.(String(e)); return null; }
    }
    const l = ctx.store.activeLayer();
    if (!l) return null;
    const x0 = Math.max(0, Math.floor(l.x));
    const y0 = Math.max(0, Math.floor(l.y));
    const x1 = Math.min(doc.width, Math.ceil(l.x + l.canvas.width * l.scale));
    const y1 = Math.min(doc.height, Math.ceil(l.y + l.canvas.height * l.scale));
    if (x1 - x0 < 4 || y1 - y0 < 4) return null;
    const rect = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    const out = newCanvas(rect.width, rect.height);
    ctx2d(out).drawImage(ctx.store.maskedPixels(l), l.x - x0, l.y - y0, l.canvas.width * l.scale, l.canvas.height * l.scale);
    return { canvas: out, identity: `${ctx.store.revision()}#layer${l.id}@${x0},${y0}`, rect };
  }

  /**
   * `mask` with its edge moved onto the picture's (see `refineMask`).
   *
   * `grid` is how many cells the model's answer has across the longer side of
   * what it was shown: 256 for SAM, 1024 for the subject model.
   */
  private refined(ctx: ToolContext, src: Source, mask: HTMLCanvasElement, grid: number): HTMLCanvasElement {
    if (!this.refineEdge) return mask;
    const cell = Math.max(1, Math.max(src.rect.width, src.rect.height) / grid);
    return refineMask(mask, src.canvas, src.rect, ctx.store.doc, cell, grid === 256);
  }

  /**
   * `src` cut down to `reach`, for SAM to read close up.
   *
   * SAM sees what it is given at 1024 pixels, so on a large picture a ribbon
   * or a pair of hair clips is a few dozen of its pixels, and at that size the
   * clip, the hair under it and its shadow are one blob. Cut to the drawn box
   * and its margin, the same ribbon fills SAM's view, as Photoshop works on
   * the region round the box; the edge refinement runs at that finer grain
   * too. Not worth it when the crop is most of the picture anyway.
   */
  private closeUp(src: Source, reach: [number, number, number, number]): Source {
    const c = this.crop(src, reach);
    const r = src.rect;
    if (c.rect.width < 8 || c.rect.height < 8 || c.rect.width * c.rect.height > r.width * r.height * 0.5) return src;
    return c;
  }

  /** `src` cut to `reach` (document coordinates), clamped to what `src` covers. */
  private crop(src: Source, reach: [number, number, number, number]): Source {
    const r = src.rect;
    const x0 = Math.max(r.x, Math.floor(reach[0]));
    const y0 = Math.max(r.y, Math.floor(reach[1]));
    const x1 = Math.max(x0 + 1, Math.min(r.x + r.width, Math.ceil(reach[2])));
    const y1 = Math.max(y0 + 1, Math.min(r.y + r.height, Math.ceil(reach[3])));
    const rect = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    const canvas = newCanvas(rect.width, rect.height);
    ctx2d(canvas).drawImage(src.canvas, x0 - r.x, y0 - r.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
    return { canvas, identity: `${src.identity}#crop${x0},${y0},${rect.width}x${rect.height}`, rect };
  }

  /**
   * PhotoCraft's Object Selection for a box or lasso: what stands out in the
   * area round the shape, read close up, cut to the shape.
   *
   * The area is the shape's bounds and a fifth of their long side (32 pixels
   * at least) of context round them, read by the subject model at up to its
   * full 1024 pixels — so a pair of hair clips fifteen pixels across fills
   * the model's view instead of being a speck in a whole picture shrunk to
   * 1024. What stands out there is the answer, cut to the shape with a little
   * tolerance (3 % of its long side, 4 pixels at least) so a shape drawn a
   * bit tight does not slice the object. Null when nothing stands out, which
   * is SAM's turn.
   */
  private async objectInBox(
    ctx: ToolContext,
    src: Source,
    box: [number, number, number, number],
    lasso: readonly number[] | null,
  ): Promise<HTMLCanvasElement | null> {
    const long = Math.max(box[2] - box[0], box[3] - box[1]);
    const margin = Math.max(long * 0.2, 32);
    const area = this.crop(src, [box[0] - margin, box[1] - margin, box[2] + margin, box[3] + margin]);
    const near = await ctx.segmenter.salient(area.canvas);
    const { x, y, width: w, height: h } = area.rect;
    const tol = Math.max(long * 0.03, 4);

    const keep = newCanvas(w, h);
    const k = ctx2d(keep);
    k.fillStyle = '#fff';
    k.strokeStyle = '#fff';
    if (lasso) {
      k.beginPath();
      k.moveTo(lasso[0]! - x, lasso[1]! - y);
      for (let i = 2; i < lasso.length - 1; i += 2) k.lineTo(lasso[i]! - x, lasso[i + 1]! - y);
      k.closePath();
      k.fill('evenodd');
      k.lineWidth = tol * 2;
      k.lineJoin = 'round';
      k.stroke();
    } else {
      k.fillRect(box[0] - tol - x, box[1] - tol - y, box[2] - box[0] + 2 * tol, box[3] - box[1] + 2 * tol);
    }

    const cut = newCanvas(w, h);
    const c = ctx2d(cut);
    c.drawImage(near, 0, 0, w, h);
    c.globalCompositeOperation = 'destination-in';
    c.drawImage(keep, 0, 0);
    const px = c.getImageData(0, 0, w, h).data;
    let any = false;
    for (let i = 3; i < px.length; i += 4) if (px[i]! >= SOLID) { any = true; break; }
    if (!any) return null;
    return this.refined(ctx, area, placed(cut, area.rect, ctx.store.doc), 1024);
  }

  /**
   * SAM's answer to a box, kept off the background when the box is on the subject.
   *
   * Measured against Photoshop on the same boxes, Photoshop never answers with
   * background: a box round a hand is the hand, not the hand and the pillow
   * under it. SAM often is — its answer to that box ran on into the pillow, and
   * to a box over a girl's upper body it took the bed in the box too. So when
   * the box sits on the picture's subject (the subject model's answer covers a
   * good share of it), SAM's answer is cut to the subject: SAM says which part,
   * the subject model says where the figure ends. On the hand that took the
   * overlap with Photoshop's answer from 0.41 to 0.71, and it cost nothing on
   * the others. Which of SAM's three answers to take is SAM's own score:
   * scoring them by how well they cover the box was tried, and did worse.
   */
  private keepOffBackground(
    mask: HTMLCanvasElement,
    box: [number, number, number, number],
    subject: HTMLCanvasElement,
    doc: Size,
  ): HTMLCanvasElement {
    const bx0 = Math.max(0, Math.round(box[0])), by0 = Math.max(0, Math.round(box[1]));
    const bw = Math.max(1, Math.round(box[2]) - bx0), bh = Math.max(1, Math.round(box[3]) - by0);
    const inBox = ctx2d(subject).getImageData(bx0, by0, bw, bh).data;
    let on = 0;
    for (let i = 3; i < inBox.length; i += 4) if (inBox[i]! >= SOLID) on++;
    if (on / (bw * bh) <= 0.3) return mask;
    const out = newCanvas(doc.width, doc.height);
    const c = ctx2d(out);
    c.drawImage(mask, 0, 0);
    c.globalCompositeOperation = 'destination-in';
    c.drawImage(subject, 0, 0);
    return out;
  }

  /**
   * The objects inside the box found by colour, when they beat SAM's answer.
   *
   * They win when they lie inside SAM's answer (at least half of them) and
   * their outline is clearly sharper than its outline (by COLOUR_EDGE): SAM
   * took a distinct object together with what surrounds it, and the colour
   * regions are the object alone. On a pair of hair clips with a few pixels
   * of slack round them that took the overlap with the clips from 0.04–0.66
   * to 0.86–0.90; on a bow, a box held in a hand, a head, a skirt, a hand and
   * whole figures the rule kept SAM's answer, which was the better one.
   */
  private preferColour(
    ctx: ToolContext,
    src: Source,
    box: [number, number, number, number],
    sam: HTMLCanvasElement,
  ): HTMLCanvasElement | null {
    const doc = ctx.store.doc;
    const long = Math.max(box[2] - box[0], box[3] - box[1]);
    const pad = Math.max(16, Math.round(long * 0.2));
    const area = this.crop(src, [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad]);
    const { x, y, width: cw, height: ch } = area.rect;
    const k = Math.min(1, COLOUR_SIDE / Math.max(cw, ch));
    const w = Math.max(1, Math.round(cw * k));
    const h = Math.max(1, Math.round(ch * k));
    const small = newCanvas(w, h);
    const g = ctx2d(small);
    g.imageSmoothingQuality = 'high';
    g.drawImage(area.canvas, 0, 0, w, h);
    const px = g.getImageData(0, 0, w, h).data;
    const lab = toLab(px, w * h);
    const objects = colourObjects(px, w, h, [(box[0] - x) * k, (box[1] - y) * k, (box[2] - x) * k, (box[3] - y) * k], lab);

    const s = newCanvas(w, h);
    const sg = ctx2d(s);
    sg.imageSmoothingQuality = 'high';
    sg.drawImage(sam, x, y, cw, ch, 0, 0, w, h);
    const samPx = sg.getImageData(0, 0, w, h).data;
    let count = 0, inSam = 0;
    for (let i = 0; i < w * h; i++) {
      if (!objects[i]) continue;
      count++;
      if (samPx[i * 4 + 3]! >= SOLID) inSam++;
    }
    if (!count || inSam / count < 0.5) return null;
    if (outlineContrast(lab, w, h, objects) <= outlineContrast(lab, w, h, samPx, 4, 3) * COLOUR_EDGE) return null;

    const m = newCanvas(w, h);
    const mc = ctx2d(m);
    const img = mc.createImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      img.data[i * 4] = 255; img.data[i * 4 + 1] = 255; img.data[i * 4 + 2] = 255;
      img.data[i * 4 + 3] = objects[i]!;
    }
    mc.putImageData(img, 0, 0);
    // The regions are whole pixels, a staircase where Photoshop's edge is
    // smooth; the filter's reach is widened to COLOUR_CELLS of them so it can
    // round the steps off onto the picture's own edge (closest to Photoshop's
    // mask of the clips: mean alpha error 3.1 against 4.4 at the default).
    return this.refined(ctx, area, placed(m, area.rect, doc), Math.max(w, h) / COLOUR_CELLS);
  }

  /** SAM, asked in document coordinates, answering with a document-sized mask. */
  private async ask(
    ctx: ToolContext,
    src: Source,
    points: { x: number; y: number; label: 0 | 1 }[],
    box: [number, number, number, number] | null,
  ): Promise<{ result: SegmentResult; mask: HTMLCanvasElement }> {
    const { x, y } = src.rect;
    const result = await ctx.segmenter.segment(src.canvas, src.identity, {
      points: points.map((p) => ({ ...p, x: p.x - x, y: p.y - y })),
      box: box && [box[0] - x, box[1] - y, box[2] - x, box[3] - y],
      restrict: null,
    });
    return { result, mask: placed(result.masks[result.best]!.canvas, src.rect, ctx.store.doc) };
  }

  /** Read the picture ahead of the first hover, as switching the finder on does in Photoshop. */
  private async warm(ctx: ToolContext): Promise<void> {
    const src = await this.source(ctx);
    if (!src) return;
    try {
      await ctx.segmenter.warm(src.canvas, src.identity);
    } catch (e) {
      this.note = e instanceof Error ? e.message : String(e);
    }
    ctx.refreshOptions();
  }

  // -------------------------------------------------------------- pointer

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    this.onCancel(ctx);
    this.note = '';
    this.drag = { start: p, cur: p, points: [p.x, p.y], op: opFor(mods, this.op) };
    ctx.requestOverlay();
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    const d = this.drag;
    if (!d) return;
    d.cur = p;
    if (this.mode === 'lasso') {
      const n = d.points.length;
      if (Math.hypot(p.x - d.points[n - 2]!, p.y - d.points[n - 1]!) >= 3) d.points.push(p.x, p.y);
    }
    ctx.requestOverlay();
  }

  onPointerUp(p: StrokeSample, ctx: ToolContext): void {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    d.cur = p;
    const moved = Math.hypot(p.x - d.start.x, p.y - d.start.y) * ctx.docScale();
    if (moved < CLICK_PX) {
      void this.clickSelect(ctx, p.x, p.y, d.op);
      return;
    }
    if (this.mode === 'lasso') d.points.push(p.x, p.y);
    void this.regionSelect(ctx, d);
  }

  onPointerHover(p: StrokeSample, ctx: ToolContext): void {
    if (!this.finder || this.drag || this.working) return;
    // A hover never starts a download; the finder toggle and the tool do.
    if (!ctx.segmenter.ready) return;
    if (this.decoding) {
      this.queued = { x: p.x, y: p.y };
      return;
    }
    if (this.hover && Math.hypot(p.x - this.hover.x, p.y - this.hover.y) < HOVER_STEP) return;
    void this.hoverAt(ctx, p.x, p.y);
  }

  onPointerLeave(ctx: ToolContext): void {
    this.dropHover(ctx);
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (e.key === 'Escape' && (this.preview || this.drag || this.working)) {
      this.onCancel(ctx);
      return true;
    }
    return false;
  }

  onCancel(ctx: ToolContext): void {
    this.workGen++;
    this.drag = null;
    this.working = false;
    this.dropHover(ctx);
  }

  private dropHover(ctx: ToolContext): void {
    this.hoverGen++;
    this.queued = null;
    this.hover = null;
    if (this.preview) {
      this.preview = null;
      ctx.requestOverlay();
    }
  }

  // ---------------------------------------------------------------- work

  private async hoverAt(ctx: ToolContext, x: number, y: number): Promise<void> {
    this.decoding = true;
    const gen = this.hoverGen;
    try {
      const src = await this.source(ctx);
      if (!src || gen !== this.hoverGen) return;
      const { result, mask } = await this.ask(ctx, src, [{ x, y, label: 1 }], null);
      if (gen !== this.hoverGen) return;
      this.hover = { x, y, result, mask };
      this.preview = { canvas: mask, width: mask.width, height: mask.height, key: result.revision };
      ctx.requestOverlay();
    } catch (e) {
      this.note = e instanceof Error ? e.message : String(e);
      ctx.refreshOptions();
    } finally {
      this.decoding = false;
      const next = this.queued;
      this.queued = null;
      if (next && gen === this.hoverGen) void this.hoverAt(ctx, next.x, next.y);
    }
  }

  /** A click: the highlighted object if there is one here, otherwise ask now. */
  private async clickSelect(ctx: ToolContext, x: number, y: number, op: SelectionOp): Promise<void> {
    const h = this.hover;
    const src = await this.source(ctx);
    if (!src) return;
    let mask: HTMLCanvasElement | null = null;
    if (h && Math.hypot(h.x - x, h.y - y) < HOVER_STEP * 2) {
      mask = h.mask;
    } else {
      await this.busy(ctx, async (isCurrent) => {
        const r = await this.ask(ctx, src, [{ x, y, label: 1 }], null);
        if (isCurrent()) mask = r.mask;
      });
    }
    if (!mask) return;
    commitSelection(ctx, this.refined(ctx, src, mask, 256), op, { hardEdge: this.hardEdge });
    this.dropHover(ctx);
  }

  /** A rectangle or lasso: the object inside it. */
  private async regionSelect(ctx: ToolContext, d: NonNullable<ObjectSelectionTool['drag']>): Promise<void> {
    const src = await this.source(ctx);
    if (!src) return;
    const doc = ctx.store.doc;
    const lasso = this.mode === 'lasso' && d.points.length >= 6 ? d.points : null;
    let x0: number;
    let y0: number;
    let x1: number;
    let y1: number;
    if (lasso) {
      x0 = Infinity; y0 = Infinity; x1 = -Infinity; y1 = -Infinity;
      for (let i = 0; i < lasso.length; i += 2) {
        x0 = Math.min(x0, lasso[i]!); x1 = Math.max(x1, lasso[i]!);
        y0 = Math.min(y0, lasso[i + 1]!); y1 = Math.max(y1, lasso[i + 1]!);
      }
    } else {
      x0 = Math.min(d.start.x, d.cur.x); x1 = Math.max(d.start.x, d.cur.x);
      y0 = Math.min(d.start.y, d.cur.y); y1 = Math.max(d.start.y, d.cur.y);
    }
    x0 = Math.max(src.rect.x, x0); y0 = Math.max(src.rect.y, y0);
    x1 = Math.min(src.rect.x + src.rect.width, x1); y1 = Math.min(src.rect.y + src.rect.height, y1);
    if (x1 - x0 < 4 || y1 - y0 < 4) return;

    await this.busy(ctx, async (isCurrent) => {
      const box: [number, number, number, number] = [x0, y0, x1, y1];
      let mask = this.boxMethod === 'photocraft'
        ? await this.objectInBox(ctx, src, box, lasso)
        : await this.wholeSubject(ctx, src, box);
      if (!isCurrent()) return;
      if (!mask) {
        // SAM — the default, or the PhotoCraft method found nothing standing
        // out round the shape. It takes the box as guidance and answers with the region's
        // own outline, which may run a little past the box; it is cut only
        // where it runs far beyond, which is SAM having found something else.
        const bw = x1 - x0;
        const bh = y1 - y0;
        const reach: [number, number, number, number] = [x0 - bw * SPILL, y0 - bh * SPILL, x1 + bw * SPILL, y1 + bh * SPILL];
        const near = this.closeUp(src, reach);
        const r = await this.ask(ctx, near, [], box);
        if (!isCurrent()) return;
        const part = this.keepOffBackground(r.mask, box, await this.pictureMask(ctx, src), doc);
        mask = restrictTo(this.refined(ctx, near, part, 256), drawnRegion(reach, null, doc.width, doc.height), doc);
        mask = this.preferColour(ctx, src, box, mask) ?? mask;
      }
      if (isCurrent()) commitSelection(ctx, mask, d.op, { hardEdge: this.hardEdge });
    });
  }

  /**
   * The picture's subject, when the box is drawn round most of it.
   *
   * SAM cannot answer a box the size of a figure — asked about a box round a
   * whole girl it returned a scrap — while the subject model reads exactly
   * that. So a box that holds at least WHOLE_SHARE of the subject, and is at
   * least a quarter subject itself, is answered with the subject, cut to the
   * box and SPILL of margin. Anything smaller is a part, and SAM's question.
   */
  private async wholeSubject(
    ctx: ToolContext,
    src: Source,
    box: [number, number, number, number],
  ): Promise<HTMLCanvasElement | null> {
    const doc = ctx.store.doc;
    const subject = await this.pictureMask(ctx, src);
    const all = ctx2d(subject).getImageData(0, 0, doc.width, doc.height).data;
    const bx0 = Math.max(0, Math.floor(box[0])), by0 = Math.max(0, Math.floor(box[1]));
    const bx1 = Math.min(doc.width, Math.ceil(box[2])), by1 = Math.min(doc.height, Math.ceil(box[3]));
    let total = 0, inside = 0;
    for (let y = 0; y < doc.height; y++) {
      for (let x = 0; x < doc.width; x++) {
        if (all[(y * doc.width + x) * 4 + 3]! < SOLID) continue;
        total++;
        if (x >= bx0 && x < bx1 && y >= by0 && y < by1) inside++;
      }
    }
    const boxArea = Math.max(1, (bx1 - bx0) * (by1 - by0));
    if (!total || inside / total < WHOLE_SHARE || inside / boxArea < 0.25) return null;
    const bw = box[2] - box[0];
    const bh = box[3] - box[1];
    const reach: [number, number, number, number] = [box[0] - bw * SPILL, box[1] - bh * SPILL, box[2] + bw * SPILL, box[3] + bh * SPILL];
    return this.refined(ctx, src, restrictTo(subject, drawnRegion(reach, null, doc.width, doc.height), doc), 1024);
  }

  /** What stands out in the picture, computed once per revision of it. */
  private async pictureMask(ctx: ToolContext, src: Source): Promise<HTMLCanvasElement> {
    const hit = this.subject;
    if (hit && hit.key === src.identity) return hit.mask;
    const mask = placed(await ctx.segmenter.salient(src.canvas), src.rect, ctx.store.doc);
    this.subject = { key: src.identity, mask };
    return mask;
  }

  /** Select Subject: what stands out in the whole picture. */
  async selectSubject(ctx: ToolContext, op: SelectionOp = 'replace'): Promise<void> {
    const src = await this.source(ctx);
    if (!src) return;
    await this.busy(ctx, async (isCurrent) => {
      const mask = await this.pictureMask(ctx, src);
      if (isCurrent()) commitSelection(ctx, this.refined(ctx, src, mask, 1024), op, { hardEdge: this.hardEdge });
    });
  }

  private async busy(ctx: ToolContext, fn: (isCurrent: () => boolean) => Promise<void>): Promise<void> {
    const gen = ++this.workGen;
    const doc = ctx.store.doc;
    const version = ctx.store.selection.version;
    const revision = ctx.store.revision();
    const isCurrent = (): boolean => gen === this.workGen && ctx.store.doc === doc &&
      ctx.store.selection.version === version && ctx.store.revision() === revision;
    this.working = true;
    ctx.status?.('Computing selection...');
    this.note = '';
    ctx.refreshOptions();
    try {
      await fn(isCurrent);
    } catch (e) {
      if (gen === this.workGen) this.note = e instanceof Error ? e.message : String(e);
    } finally {
      if (gen === this.workGen) {
        this.working = false;
        ctx.refreshOptions();
        ctx.requestOverlay();
      }
    }
  }

  guide(): SelectionGuide | null {
    const d = this.drag;
    if (d) {
      const shape = this.mode === 'lasso'
        ? { kind: 'polygon' as const, points: d.points }
        : {
          kind: 'rect' as const,
          x: Math.min(d.start.x, d.cur.x), y: Math.min(d.start.y, d.cur.y),
          width: Math.abs(d.cur.x - d.start.x), height: Math.abs(d.cur.y - d.start.y),
        };
      return { shape, preview: null };
    }
    return this.preview ? { shape: null, preview: this.preview } : null;
  }
}

export const objectSelectionTool = new ObjectSelectionTool();

/** Select › Subject, for the menu: the same as the tool's button. */
export function selectSubject(ctx: ToolContext): Promise<void> {
  return objectSelectionTool.selectSubject(ctx);
}
