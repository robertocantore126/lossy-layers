import { copyCanvas, ctx2d, newCanvas } from '../core/canvas';
import { blurMask, type MaskSource, type SelectionOp, type SelectionSnapshot } from '../core/selection';
import { tiledSelection } from '../core/selectionTiles';
import { TiledSurface } from '../core/tiles/surface';
import type { PointerMods, Size } from '../core/types';
import { el } from '../ui/controls';
import type { ToolContext } from './types';

/*
 * What every selection tool shares, so they behave as one family the way
 * Photoshop's do:
 *
 * - Shift adds, Alt subtracts, Shift+Alt intersects, read when the gesture
 *   starts; with no key, the operation chosen in the options bar applies.
 * - The options bar starts with the same four buttons in every tool.
 * - Feather is applied at commit, and one gesture is one step of undo.
 */

/** The operation a gesture performs: its keys first, the options bar otherwise. */
export function opFor(mods: PointerMods | undefined, fallback: SelectionOp): SelectionOp {
  if (mods?.shift && mods.alt) return 'intersect';
  if (mods?.shift) return 'add';
  if (mods?.alt) return 'subtract';
  return fallback;
}

const OP_ICONS: Record<SelectionOp, string> = {
  replace: '<rect x="5" y="5" width="14" height="14" rx="1"/>',
  add: '<rect x="3" y="3" width="11" height="11" rx="1"/><rect x="10" y="10" width="11" height="11" rx="1" fill="currentColor" fill-opacity=".35"/>',
  subtract: '<rect x="3" y="3" width="11" height="11" rx="1" fill="currentColor" fill-opacity=".35"/><rect x="10" y="10" width="11" height="11" rx="1"/>',
  intersect: '<rect x="3" y="3" width="11" height="11" rx="1"/><rect x="10" y="10" width="11" height="11" rx="1"/><rect x="10" y="10" width="4" height="4" fill="currentColor"/>',
};

const OP_TITLES: Record<SelectionOp, string> = {
  replace: 'New selection',
  add: 'Add to selection (Shift)',
  subtract: 'Subtract from selection (Alt)',
  intersect: 'Intersect with selection (Shift+Alt)',
};

/** Photoshop's four selection-mode buttons, as one segmented control. */
export function opButtons(current: SelectionOp, onPick: (op: SelectionOp) => void): HTMLElement {
  const wrap = el('div', 'seg sel-ops');
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', 'Selection mode');
  for (const op of ['replace', 'add', 'subtract', 'intersect'] as const) {
    const b = el('button');
    b.type = 'button';
    b.title = OP_TITLES[op];
    b.setAttribute('aria-label', OP_TITLES[op]);
    b.setAttribute('aria-pressed', op === current ? 'true' : 'false');
    b.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5">${OP_ICONS[op]}</svg>`;
    b.addEventListener('click', () => onPick(op));
    wrap.appendChild(b);
  }
  return wrap;
}

/**
 * Fold a document-sized mask into the selection as one history step.
 * `feather` blurs it first; `hardEdge` thresholds it to a crisp edge.
 * A tiled mask is one a flood produced tile by tile: it goes in as it is.
 */
export function commitSelection(
  ctx: ToolContext,
  mask: MaskSource | TiledSurface,
  op: SelectionOp,
  opts: { feather?: number; hardEdge?: boolean } = {},
): void {
  ctx.history.push();
  fold(ctx, mask, op, opts);
}

/**
 * Put `mask` in the place of the answer a gesture already committed, inside
 * that answer's history step: the selection goes back to `before` (what it was
 * ahead of the gesture) and `mask` is folded in with the gesture's own op, so
 * an Add or a Subtract is not applied on top of the answer it replaces.
 */
export function replaceCommitted(
  ctx: ToolContext,
  before: SelectionSnapshot,
  mask: MaskSource | TiledSurface,
  op: SelectionOp,
  opts: { feather?: number; hardEdge?: boolean } = {},
): void {
  ctx.store.selection.restore(before);
  fold(ctx, mask, op, opts);
}

/**
 * A tiled mask on a document whose selection is one canvas, as that canvas.
 *
 * The AI and flood tools hand their answers over as tiles. Folded in as
 * tiles, the selection went into tiled mode on an ordinary document, and
 * every command then took the tiled road a marquee selection never takes:
 * Copy read only tiled layers and refused the rest, and others answered
 * "not available yet above 16384 px". A selection follows the same rules
 * whichever tool made it, so below that size it becomes a canvas here.
 * Null when it stays tiles: a tiled document, or tiles not readable yet.
 */
function asCanvas(mask: MaskSource | TiledSurface, doc: Size): HTMLCanvasElement | null {
  if (!(mask instanceof TiledSurface) || tiledSelection(doc) || Math.max(mask.width, mask.height) > 16384) return null;
  for (const t of mask.tiles.values()) if (t.pending || (!t.hot && t.solid === undefined)) return null;
  return copyCanvas(mask.materialize());
}

function fold(
  ctx: ToolContext,
  mask: MaskSource | TiledSurface,
  op: SelectionOp,
  opts: { feather?: number; hardEdge?: boolean },
): void {
  mask = asCanvas(mask, ctx.store.doc) ?? mask;
  if (!(mask instanceof HTMLCanvasElement) || tiledSelection(ctx.store.doc)) {
    // Tiled mode: the selection rasterizes, thresholds and feathers per tile.
    ctx.store.setSelection(mask, op, opts);
  } else {
    let m = mask;
    if (opts.hardEdge) m = threshold(m, ctx.store.doc);
    if (opts.feather && opts.feather > 0) m = blurMask(m, opts.feather, ctx.store.doc);
    ctx.store.setSelection(m, op);
  }
  ctx.refreshOptions();
  ctx.requestOverlay();
}

/** Photoshop's plain click with a marquee: drop the selection. */
export function deselect(ctx: ToolContext): void {
  if (ctx.store.selection.empty) return;
  ctx.history.push();
  ctx.store.clearSelection();
  ctx.refreshOptions();
  ctx.requestOverlay();
}

/** All-or-nothing coverage at half: Object Selection's Hard Edge. */
export function threshold(mask: HTMLCanvasElement, doc: Size): HTMLCanvasElement {
  const out = newCanvas(doc.width, doc.height);
  const c = ctx2d(out);
  c.drawImage(mask, 0, 0, doc.width, doc.height);
  const img = c.getImageData(0, 0, doc.width, doc.height);
  const d = img.data;
  for (let i = 3; i < d.length; i += 4) d[i] = d[i]! >= 128 ? 255 : 0;
  c.putImageData(img, 0, 0);
  return out;
}

/** An ellipse inscribed in a rectangle, as a document mask. */
export function maskFromEllipse(x: number, y: number, w: number, h: number, doc: Size, antiAlias = true): MaskSource {
  if (tiledSelection(doc)) return { kind: 'ellipse', x, y, width: w, height: h, antiAlias };
  const out = newCanvas(doc.width, doc.height);
  const c = ctx2d(out);
  c.imageSmoothingEnabled = antiAlias;
  c.fillStyle = '#ffffff';
  c.beginPath();
  c.ellipse(x + w / 2, y + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, Math.PI * 2);
  c.fill();
  return antiAlias ? out : threshold(out, doc);
}

/** The same ellipse as a polygon, for the marching ants while it is dragged. */
export function ellipsePoints(x: number, y: number, w: number, h: number): number[] {
  const pts: number[] = [];
  const n = 72;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push(x + w / 2 + Math.cos(a) * w / 2, y + h / 2 + Math.sin(a) * h / 2);
  }
  return pts;
}

/**
 * A drag rectangle with Photoshop's modifiers applied mid-drag: Shift makes it
 * a square (unless Shift started the gesture as Add), Alt draws it from the
 * centre outward.
 */
export function dragRect(
  start: { x: number; y: number },
  cur: { x: number; y: number },
  mods: PointerMods | undefined,
  shiftAtStart: boolean,
  altAtStart: boolean,
): { x: number; y: number; width: number; height: number } {
  let dx = cur.x - start.x;
  let dy = cur.y - start.y;
  if (mods?.shift && !shiftAtStart) {
    const s = Math.max(Math.abs(dx), Math.abs(dy));
    dx = Math.sign(dx || 1) * s;
    dy = Math.sign(dy || 1) * s;
  }
  if (mods?.alt && !altAtStart) {
    return { x: start.x - Math.abs(dx), y: start.y - Math.abs(dy), width: Math.abs(dx) * 2, height: Math.abs(dy) * 2 };
  }
  return {
    x: Math.min(start.x, start.x + dx),
    y: Math.min(start.y, start.y + dy),
    width: Math.abs(dx),
    height: Math.abs(dy),
  };
}
