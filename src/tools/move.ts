import { boundsOf, docToLayer, layerToDoc, placementOf, scaleXOf, scaleYOf } from '../core/transform';
import { bakeTextScale } from '../core/text';
import { rasterRef, maskRef } from '../core/tiles/layer';
import { TILE, type TiledSurface } from '../core/tiles/surface';
import { flag } from '../core/flags';
import { layerIndexOf } from '../core/layerIndex';
import { cancelLayerDrag, commitLayerDrag, startLayerDrag, updateLayerDragShift, type LayerDragSession } from '../core/layerDrag';
import { engineWorkerAvailable } from '../gpu/engineClient';
import type { StrokeSample } from '../core/brush';
import { contentBounds, ctx2d } from '../core/canvas';
import { intersect, rect, type Rect } from '../core/rect';
import type { Layer, Point, PointerMods } from '../core/types';
import { button, checkbox, hint, row, selectField, sign, slider } from '../ui/controls';
import { ancestorsOf, descendantsOf, isLocked } from '../core/layerTree';
import { transformTool } from './transform';
import type { SelectionGuide, Tool, ToolContext } from './types';

/*
 * The Move tool, with PhotoCraft's (and Photoshop's) rules:
 *
 * - Auto-Select (on by default): a press on the canvas makes the topmost
 *   visible layer with a pixel under the pointer the active one, and the drag
 *   moves it; a text box counts by its whole box, not only its ink. Ctrl
 *   always picks (Rob's rule), with Auto-Select on or off.
 * - A press on empty canvas, or on locked layers only (they are invisible to
 *   picking): a click deselects every layer, a drag draws a rubber band that
 *   selects every layer lying wholly inside it (Shift adds to the selection),
 *   as R-node's freeform canvas. A click without a drag on a layer of a
 *   multi-selection narrows the selection to it.
 * - Show Transform Controls (on by default): the active layer's transform box
 *   is always drawn, and its handles work straight away — corners and edges
 *   resize, the knob or a drag outside the box rotates — so moving and
 *   transforming are one tool. Once a handle has been dragged the transform is
 *   pending: a drag inside the box moves the box, Enter, a double-click or a
 *   click outside applies it, Escape cancels it.
 * - Shift locks a move to its dominant axis; Alt held when the drag starts
 *   duplicates the layer once the pointer moves and the drag moves the copy.
 * - Arrow keys nudge by 1 px (Shift: 10 px); Alt duplicates first.
 * - Right-click lists the layers under the pointer, to pick one.
 * - A layer with any effective lock is invisible to canvas picking: a click passes through
 *   it, and it can only be picked in the Layers panel. Lock Position keeps a
 *   layer from moving; a group moves with everything in it.
 *
 * Moving a layer changes only its placement, never its pixels.
 */

/** Screen pixels the pointer must travel before an Alt-press duplicates (an Alt-click alone does not). */
const DUPLICATE_PX = 2;
/** Extra screen pixels the other axis must lead by before a Shift-locked move changes axis. */
const AXIS_HYSTERESIS = 6;

/** The topmost visible layer with a pixel at `p` (document coordinates), or null. */
export function layerAt(ctx: ToolContext, p: Point): Layer | null {
  return layersAt(ctx, p)[0] ?? null;
}

/** Whether `l` has a pixel at `p` (document coordinates), its mask counted. */
function covers(l: Layer, p: Point): boolean {
  const local = docToLayer(placementOf(l), p.x, p.y);
  if (!local) return false;
  const x = Math.floor(local.x), y = Math.floor(local.y);
  if (x < 0 || y < 0 || x >= rasterRef(l).width || y >= rasterRef(l).height) return false;
  // A text box is picked anywhere inside its box, not only on the letters.
  if (l.text) return true;
  if (ctx2d(l.surface ? l.surface.materialize({x,y,w:1,h:1}) : l.canvas).getImageData(l.surface?0:x,l.surface?0:y,1,1).data[3]! < 8) return false;
  if (maskRef(l) && l.maskEnabled && ctx2d(l.maskSurface ? l.maskSurface.materialize({x,y,w:1,h:1}) : l.mask!).getImageData(l.maskSurface?0:x,l.maskSurface?0:y,1,1).data[3]! < 8) return false;
  return true;
}

/**
 * Every layer the canvas shows at `p`, topmost first: shown (itself and its
 * groups visible), not a group, not under any effective lock (only picked in
 * the Layers panel), and for a clipped layer only where its base shows too.
 */
export function layersAt(ctx: ToolContext, p: Point): Layer[] {
  const out: Layer[] = [];
  const { pickable, bases, state } = pickRules(ctx);
  for (const l of pickable) {
    if (!covers(l, p)) continue;
    const base = bases.get(l.id);
    if (base && (!state(base).visible || base.opacity <= 0 || (base.kind !== 'group' && !covers(base, p)))) continue;
    out.push(l);
  }
  // Stack order, not array order: a group's contents need not sit next to it
  // in the array, so sort by what the canvas actually draws on top.
  const order = drawOrder(ctx);
  return out.sort((a, b) => order.get(b.id)! - order.get(a.id)!);
}

/** Cached tight alpha bounds per surface identity (Part 8.6 point 9). */
const surfaceAlphaBoxCache = new WeakMap<TiledSurface, { version: number; box: Rect | null }>();

function tightSurfaceBounds(surface: TiledSurface): Rect | null {
  const hit = surfaceAlphaBoxCache.get(surface);
  if (hit && hit.version === surface.tilesVersion) return hit.box;
  if (surface.fill >>> 24) {
    const full = rect(0, 0, surface.width, surface.height);
    surfaceAlphaBoxCache.set(surface, { version: surface.tilesVersion, box: full });
    return full;
  }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [index, tile] of surface.tiles) {
    const tx = (index % surface.cols) * TILE, ty = Math.floor(index / surface.cols) * TILE;
    if (tile.solid !== undefined) {
      if ((tile.solid >>> 24) === 0) continue;
      x0 = Math.min(x0, tx); y0 = Math.min(y0, ty);
      x1 = Math.max(x1, tx + tile.width); y1 = Math.max(y1, ty + tile.height);
      continue;
    }
    const b = tile.alphaBox !== undefined ? tile.alphaBox : tile.outerBox;
    if (b === null) continue;
    if (b) {
      x0 = Math.min(x0, tx + b.x0); y0 = Math.min(y0, ty + b.y0);
      x1 = Math.max(x1, tx + b.x1); y1 = Math.max(y1, ty + b.y1);
    } else {
      x0 = Math.min(x0, tx); y0 = Math.min(y0, ty);
      x1 = Math.max(x1, tx + tile.width); y1 = Math.max(y1, ty + tile.height);
    }
  }
  const box = x0 < x1 && y0 < y1 ? rect(x0, y0, x1 - x0, y1 - y0) : null;
  surfaceAlphaBoxCache.set(surface, { version: surface.tilesVersion, box });
  return box;
}

/**
 * Visible-pixel bounds of `l` in layer space, cut by enabled mask when the mask
 * hides its outside (Part 8.6 point 5).
 */
function layerVisibleLocalBox(l: Layer): Rect | null {
  let local = l.text
    ? rect(0, 0, rasterRef(l).width, rasterRef(l).height)
    : (l.surface ? tightSurfaceBounds(l.surface) : contentBounds(rasterRef(l)));
  if (!local) return null;
  if (l.maskEnabled && (l.maskSurface || l.mask)) {
    const mb = l.maskSurface ? tightSurfaceBounds(l.maskSurface) : contentBounds(l.mask!);
    if (!mb) return null;
    local = intersect(local, mb);
  }
  return local;
}

/** Test whether all 4 transformed corners of `local` lie inside `r` (handles rotated layers). */
function boxCompletelyInside(l: Layer, local: Rect, r: Rect): boolean {
  const pl = placementOf(l);
  const corners = [
    layerToDoc(pl, local.x, local.y),
    layerToDoc(pl, local.x + local.w, local.y),
    layerToDoc(pl, local.x, local.y + local.h),
    layerToDoc(pl, local.x + local.w, local.y + local.h),
  ];
  const rx1 = r.x + r.w, ry1 = r.y + r.h;
  return corners.every(c => c.x >= r.x && c.y >= r.y && c.x <= rx1 && c.y <= ry1);
}

/**
 * Every pickable layer matching marquee `r` (document coordinates):
 * - `whole === true` (Alt+drag): layers completely inside `r`.
 * - `whole === false` (plain drag from empty canvas): layers `r` touches.
 */
export function layersIn(ctx: ToolContext, r: Rect, whole = true): Layer[] {
  const { pickable } = pickRules(ctx);
  const useMarquee = flag('layerMarquee');
  return pickable.filter((l) => {
    // Part 8.6 point 4: exclude unmasked solid fill layers from marquee picking.
    if (useMarquee && l.solidFill && !l.surface && !(maskRef(l) && l.maskEnabled)) return false;
    const local = useMarquee
      ? layerVisibleLocalBox(l)
      : (l.text ? rect(0, 0, rasterRef(l).width, rasterRef(l).height) : (l.surface ? l.surface.bounds() : contentBounds(rasterRef(l))));
    if (!local) return false;
    const b = boundsOf(placementOf(l), local.x, local.y, local.w, local.h);
    if (!intersect(b, r)) return false;
    if (!whole) return true;
    return useMarquee ? boxCompletelyInside(l, local, r) : (b.x >= r.x && b.y >= r.y && b.x + b.w <= r.x + r.w && b.y + b.h <= r.y + r.h);
  });
}

/** The layers canvas picking may land on (shown, not a group, not locked), with each clipped layer's base. */
function pickRules(ctx: ToolContext): { pickable: Layer[]; bases: Map<number, Layer>; state: (l: Layer) => { visible: boolean; opaque: boolean; locked: boolean } } {
  const doc = ctx.store.doc;
  const layers = doc.layers;
  if (flag('layerDrag')) {
    const idx = layerIndexOf(doc);
    const bases = new Map<number, Layer>();
    for (const [id, b] of idx.clipBase) if (b) bases.set(id, b);
    const state = (l: Layer) => {
      const s = idx.inherited.get(l.id);
      return s
        ? { visible: s.shown, opaque: s.opaque, locked: s.lockAll || s.lockPixels || s.lockPosition || s.lockTransparency }
        : { visible: l.visible, opaque: l.opacity > 0, locked: Boolean(l.lockAll || l.lockPixels || l.lockPosition || l.lockTransparency) };
    };
    const pickable: Layer[] = [];
    for (let i = layers.length - 1; i >= 0; i--) {
      const l = layers[i]!;
      if (l.kind === 'group' || l.kind === 'adjustment') continue;
      const st = state(l);
      if (!st.visible || !st.opaque || st.locked) continue;
      pickable.push(l);
    }
    return { pickable, bases, state };
  }
  // Build once per pick: scanning the entire stack for every ancestor and
  // every lock kind made a click quadratic in the number of layers.
  const byId=new Map(layers.map(l=>[l.id,l]));
  const bases=new Map<number,Layer>(),lastBase=new Map<number|null,Layer>();
  for(const l of layers){const parent=l.parent??null;if(!l.clip)lastBase.set(parent,l);else{const base=lastBase.get(parent);if(base)bases.set(l.id,base);}}
  const inherited=new Map<number,{visible:boolean;opaque:boolean;locked:boolean}>();
  const state=(l:Layer)=>{
    let value=inherited.get(l.id);if(value)return value;
    value={visible:l.visible,opaque:l.opacity>0,locked:Boolean(l.lockAll||l.lockPixels||l.lockPosition||l.lockTransparency)};
    let parent=l.parent??null;
    for(let depth=0;parent!==null&&depth<64;depth++){
      const g=byId.get(parent);if(!g)break;
      value.visible&&=g.visible;value.opaque&&=g.opacity>0;value.locked||=Boolean(g.lockAll||g.lockPosition);parent=g.parent??null;
    }
    inherited.set(l.id,value);return value;
  };
  const pickable: Layer[] = [];
  for (let i = layers.length - 1; i >= 0; i--) {
    const l = layers[i]!;
    if (l.kind === 'group' || l.kind === 'adjustment') continue;
    const inheritedState=state(l);
    if(!inheritedState.visible||!inheritedState.opaque||inheritedState.locked)continue;
    pickable.push(l);
  }
  return { pickable, bases, state };
}

/** Each layer's place in drawing order (higher is drawn later, on top). */
function drawOrder(ctx: ToolContext): Map<number, number> {
  const doc = ctx.store.doc;
  const order = new Map<number, number>();
  const children=new Map<number|null,Layer[]>();
  for(const l of doc.layers){const parent=l.parent??null;let siblings=children.get(parent);if(!siblings)children.set(parent,siblings=[]);siblings.push(l);}
  let n = 0;
  const walk = (pid: number | null, depth: number): void => {
    if (depth > 64) return;
    for (const l of children.get(pid)??[]) {
      order.set(l.id, n++);
      if (l.kind === 'group') walk(l.id, depth + 1);
    }
  };
  walk(null, 0);
  return order;
}

/** The layers a move carries, with where each started: a layer, or everything inside a group. */
type Carried = { layer: Layer; ox: number; oy: number }[];

/**
 * Everything a move drags: the layer, or every selected layer when it is part of
 * a multi-selection, with all their contents. Groups come along too: a group's
 * origin is where its mask sits.
 */
function carriedBy(ctx: ToolContext, l: Layer): Carried {
  const roots = ctx.store.isSelected(l.id) ? ctx.store.selectedLayers() : [l];
  const ls = new Set<Layer>();
  for (const r of roots) {
    ls.add(r);
    if (r.kind === 'group') for (const k of descendantsOf(ctx.store.doc, r.id)) ls.add(k);
    // A clipping base moves its chain with it, or the mask slides off its pixels.
    else for (const k of ctx.store.clipChainAbove(r)) ls.add(k);
  }
  // Other selected layers that are position-locked stay put, as in Photoshop.
  return [...ls].filter((k) => k === l || !isLocked(ctx.store.doc, k, 'position')).map((k) => ({ layer: k, ox: k.x, oy: k.y }));
}

type Grab =
  | { kind: 'transform' }
  | { kind: 'band'; start: Point; current: Point; moved: boolean; add: boolean; whole: boolean }
  | { kind: 'move'; layer: Layer; originalId: number; carried: Carried; start: Point; alt: boolean; duplicated: boolean; axis: 'x' | 'y' | null; moved: boolean; copies: number[]; selection: number[]; narrowTo?: number; session?: LayerDragSession };

class MoveTool implements Tool {
  readonly id = 'move';
  readonly label = 'Move';
  readonly icon =
    '<path d="M12 3v18M3 12h18M12 3l-3 3m3-3l3 3M12 21l-3-3m3 3l3-3M3 12l3-3m-3 3l3 3M21 12l-3-3m3 3l-3 3"/>';
  readonly shortcut = 'v';
  readonly group = 'move';

  autoSelect = true;
  /** Auto-Select target: the layer under the pointer, or its top-level group. */
  autoSelectGroup = false;
  showTransform = true;
  private grab: Grab | null = null;

  get hint(): string {
    return flag('layerMarquee')
      ? 'Drag to move; click a layer on the canvas to pick it (Ctrl always picks). Drag empty canvas to select layers the box touches; Alt+drag from anywhere to select only layers completely inside the box (Shift adds). Handles resize and rotate. Shift locks the axis, arrows nudge (Alt+arrow duplicates). Right-click lists layers under the pointer.'
      : 'Drag to move; click a layer on the canvas to pick it (Ctrl always picks). Click empty canvas to deselect, drag on it to select every layer wholly inside the box. Handles resize and rotate. Shift locks the axis, Alt-drag duplicates, arrows nudge. Right-click lists the layers under the pointer.';
  }

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.appendChild(sign('Move'));
    host.appendChild(checkbox('Auto-Select', this.autoSelect, (v) => { this.autoSelect = v; }));
    host.appendChild(selectField('Select', [{ value: 'Layer', label: 'Layer' }, { value: 'Group', label: 'Group' }], this.autoSelectGroup ? 'Group' : 'Layer', (v) => { this.autoSelectGroup = v === 'Group'; }));
    host.appendChild(checkbox('Show Transform Controls', this.showTransform, (v) => {
      this.showTransform = v;
      if (!v) transformTool.commitPending(ctx);
      else transformTool.sync(ctx);
      ctx.requestOverlay();
    }));
    const layer = ctx.store.activeLayer();
    if (!layer) {
      host.appendChild(hint('Add an image first.'));
      return;
    }
    if (this.showTransform && transformTool.pending) {
      host.appendChild(row(
        button('Apply', () => { transformTool.commitPending(ctx); ctx.refreshOptions(); }),
        button('Cancel', () => { transformTool.onCancel(ctx); transformTool.sync(ctx); ctx.refreshOptions(); }),
      ));
      return;
    }

    const blocked = ctx.store.lockReason(layer, 'position');
    if (blocked) { host.appendChild(hint(blocked)); return; }
    if (layer.kind === 'group') { host.appendChild(hint('Drag or use arrow keys to move the group contents.')); return; }
    const scaleBefore = [scaleXOf(layer), scaleYOf(layer)] as const;

    host.appendChild(
      slider({
        label: 'Scale', min: 5, max: 400, value: Math.round(scaleXOf(layer) * 100), unit: '%',
        onInput: (n) => {
          const l = ctx.store.activeLayer();
          if (!l || l.kind === 'group' || ctx.store.lockReason(l, 'position')) return;
          l.scaleX = l.scaleY = n / 100;
          transformTool.sync(ctx);
          ctx.requestRender(true);
        },
        onCommit: (n) => {
          const l = ctx.store.activeLayer();
          if (!l || l.kind === 'group' || ctx.store.lockReason(l, 'position')) return;
          l.scaleX = scaleBefore[0]; l.scaleY = scaleBefore[1];
          ctx.history.push('Scale');
          l.scaleX = l.scaleY = n / 100;
          if (l.text && scaleBefore[0] > 0 && scaleBefore[1] > 0) {
            bakeTextScale(l, scaleBefore[0], scaleBefore[1], ctx.store, 'center');
          }
          transformTool.sync(ctx);
          ctx.store.emit();
          ctx.requestRender(false);
        },
      }),
    );

    const edit = (fn: (l: Layer) => void): void => {
      const l = ctx.store.activeLayer();
      if (!l || l.kind === 'group' || ctx.store.lockReason(l, 'position')) return;
      ctx.history.push('Place Layer');
      fn(l);
      transformTool.sync(ctx);
      ctx.refreshOptions();
      ctx.store.emit();
      ctx.requestRender(false);
    };
    host.appendChild(
      row(
        button('Fit to canvas', () => edit((l) => {
          const sx = scaleXOf(l), sy = scaleYOf(l);
          ctx.store.fitToCanvas(l);
          if (l.text && sx > 0 && sy > 0 && l.scaleX > 0 && l.scaleY > 0) {
            bakeTextScale(l, sx, sy, ctx.store, 'center');
          }
        })),
        button('Centre', () => edit((l) => ctx.store.centre(l))),
        button('Reset', () => edit((l) => { l.scaleX = 1; l.scaleY = 1; l.rotation = 0; l.x = 0; l.y = 0; })),
      ),
    );
  }

  /** The top-level group holding the layer under the pointer, else that layer. */
  private groupAt(ctx: ToolContext, p: Point): Layer | null {
    const hit = layerAt(ctx, p);
    if (!hit) return null;
    const groups = ancestorsOf(ctx.store.doc, hit);
    return groups[groups.length - 1] ?? hit;
  }

  onActivate(ctx: ToolContext): void {
    if (this.showTransform) transformTool.sync(ctx);
  }

  private lastHoverAt = 0;
  private lastHoverCursor = 'default';
  cursor(p: StrokeSample, ctx: ToolContext): string | null {
    if (this.grab) return this.grab.kind === 'band' ? 'crosshair' : 'move';
    if (this.showTransform) {
      transformTool.sync(ctx);
      const hit = transformTool.hit(p, ctx);
      if ((hit !== null && hit >= 0) || transformTool.pending) return transformTool.cursorAt(p, ctx);
      if (hit === -1 && ctx.store.activeLayer()) return 'move';
    }
    if (flag('layerDrag')) {
      const now = performance.now();
      if (now - this.lastHoverAt < 16) return this.lastHoverCursor;
      this.lastHoverAt = now;
      this.lastHoverCursor = layerAt(ctx, p) ? 'move' : 'default';
      return this.lastHoverCursor;
    }
    if (layerAt(ctx, p)) return 'move';
    return 'default';
  }

  guide(): SelectionGuide | null {
    const g = this.grab;
    if (g?.kind === 'band' && g.moved) {
      const r = this.bandRect(g);
      return { shape: { kind: 'rect', x: r.x, y: r.y, width: r.w, height: r.h }, preview: null };
    }
    return this.showTransform ? transformTool.guide() : null;
  }

  private bandRect(g: { start: Point; current: Point }): Rect {
    const x = Math.min(g.start.x, g.current.x), y = Math.min(g.start.y, g.current.y);
    return rect(x, y, Math.abs(g.current.x - g.start.x), Math.abs(g.current.y - g.start.y));
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    // Ctrl+click picks the layer under the pointer, whatever is active and
    // whatever its handles cover (Rob's rule); a pending box is applied first.
    if (mods?.ctrl && transformTool.pending) transformTool.commitPending(ctx);
    let boxHit: number | null = null;
    let narrowTo: number | undefined;
    if (this.showTransform) {
      transformTool.sync(ctx);
      const hit = transformTool.hit(p, ctx);
      boxHit = hit;
      // Handles always transform (Ctrl stretches instead of reflowing text);
      // with a transform pending, so does the rest of the box unless Ctrl-picking.
      if ((hit !== null && hit >= 0) || (transformTool.pending && !mods?.ctrl)) {
        transformTool.onPointerDown(p, ctx, mods);
        this.grab = { kind: 'transform' };
        return;
      }
    }

    // Part 8.6 layerMarquee: Alt+drag (or Ctrl+Alt+drag) from anywhere starts
    // an enclose-only selection box (`whole: true`), before any picking.
    if (flag('layerMarquee') && mods?.alt) {
      this.grab = { kind: 'band', start: p, current: p, moved: false, add: Boolean(mods?.shift), whole: true };
      return;
    }

    if (this.autoSelect || mods?.ctrl) {
      const under = this.autoSelectGroup ? this.groupAt(ctx, p) : layerAt(ctx, p);
      // Nothing pickable here (empty canvas or locked layers only) and not
      // inside the active layer's box: a click deselects, a drag is a band.
      if (!under && !(boxHit === -1 && ctx.store.activeLayer())) {
        this.grab = { kind: 'band', start: p, current: p, moved: false, add: Boolean(mods?.shift), whole: !flag('layerMarquee') };
        return;
      }
      // A layer already in a multi-selection keeps the set, so the drag moves
      // them all; a click without a drag then narrows it to that layer (R-node).
      if (under && ctx.store.isSelected(under.id) && ctx.store.selectedLayers().length > 1) narrowTo = under.id;
      if (under && under.id !== ctx.store.doc.activeId && !ctx.store.isSelected(under.id)) {
        ctx.store.select(under.id);
        if (this.showTransform) transformTool.sync(ctx);
        ctx.refreshOptions();
        ctx.requestOverlay();
      }
    }

    const layer = ctx.store.activeLayer();
    if (!layer) return;
    const why = ctx.store.lockReason(layer, 'position');
    if (why) { ctx.status?.(why); return; }
    this.grab = {
      kind: 'move', layer, originalId: layer.id, carried: carriedBy(ctx, layer), start: p,
      alt: !flag('layerMarquee') && Boolean(mods?.alt), duplicated: false, axis: null, moved: false,
      copies: [], selection: ctx.store.layerTargets().map((l) => l.id), narrowTo,
    };
    // Alt-drag moves a copy made on the first move, so lifting waits for it.
    if (!this.grab.alt) ctx.liftLayers?.(this.grab.carried.map((k) => k.layer));
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    const g = this.grab;
    if (!g) return;
    if (g.kind === 'transform') {
      transformTool.onPointerMove(p, ctx, mods);
      return;
    }
    if (g.kind === 'band') {
      g.current = p;
      if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) * ctx.docScale() >= 3) g.moved = true;
      if (g.moved) ctx.requestOverlay();
      return;
    }
    let dx = p.x - g.start.x;
    let dy = p.y - g.start.y;
    const screen = ctx.docScale();
    if (!g.moved && Math.hypot(dx, dy) * screen < DUPLICATE_PX) return;
    const first = !g.moved;
    g.moved = true;
    // The undo step is taken when the drag really starts: a press that only
    // selected a layer paid a whole-document snapshot for nothing, and was
    // rolled back on release. The state pushed is still the one before the
    // move, since nothing has been written yet. Once per drag, not per pointer
    // move: a step each pushed everything else out of the undo list.
    if (first) {
      if (flag('layerDrag') && flag('sectionCache') && engineWorkerAvailable() && g.carried.length >= 1 && !g.alt) {
        g.session = startLayerDrag(g.carried.map(k => k.layer));
      } else {
        ctx.history.push('Move');
      }
    }
    if (g.alt && !g.duplicated) {
      // The copy lands above the original and is what the drag moves, as one
      // undo step with the move (the history step was just pushed).
      // The whole selection, not just the active layer: Alt-drag on a set
      // duplicates the set and moves the copies.
      const copies = ctx.store.duplicateSelected();
      const copy = copies[copies.length - 1];
      if (copy) { g.layer = copy; g.carried = carriedBy(ctx, copy); g.copies = copies.map((c) => c.id); }
      g.duplicated = true;
      ctx.liftLayers?.(g.carried.map((k) => k.layer));
    }
    if (mods?.shift) {
      // The dominant axis, kept until the other one clearly leads.
      const ax = Math.abs(dx), ay = Math.abs(dy), lead = AXIS_HYSTERESIS / screen;
      if (g.axis === null) g.axis = ax >= ay ? 'x' : 'y';
      else if (g.axis === 'x' && ay > ax + lead) g.axis = 'y';
      else if (g.axis === 'y' && ax > ay + lead) g.axis = 'x';
      if (g.axis === 'x') dy = 0; else dx = 0;
    } else {
      g.axis = null;
    }
    if (g.session) {
      updateLayerDragShift(g.session, dx, dy);
      ctx.requestRender(true);
      return;
    }
    // Part 8.5 point 7: round the shift ONCE and add to every start position so the set stays rigid.
    const rdx = flag('layerDrag') ? Math.round(dx) : dx;
    const rdy = flag('layerDrag') ? Math.round(dy) : dy;
    for (const k of g.carried) {
      k.layer.x = flag('layerDrag') ? k.ox + rdx : Math.round(k.ox + dx);
      k.layer.y = flag('layerDrag') ? k.oy + rdy : Math.round(k.oy + dy);
    }
    // Part 8.5: avoid rebuilding transform box on every pointer move for multi-layer drags.
    if (this.showTransform && (!flag('layerDrag') || g.carried.length <= 1)) transformTool.sync(ctx);
    ctx.requestRender(true);
    ctx.requestOverlay();
  }

  onPointerUp(p: StrokeSample, ctx: ToolContext): void {
    const g = this.grab;
    this.grab = null;
    if (!g) return;
    if (g.kind === 'transform') {
      transformTool.onPointerUp(p, ctx);
      ctx.refreshOptions();
      return;
    }
    if (g.kind === 'band') {
      g.current = p;
      if (!g.moved) {
        // Part 8.6 point 2: Alt+click without a drag changes nothing.
        if (!g.add && !(flag('layerMarquee') && g.whole)) ctx.store.deselectLayers();
      } else {
        const r = this.bandRect(g);
        let hits = layersIn(ctx, r, g.whole);
        if (this.autoSelectGroup) {
          if (flag('layerMarquee') && g.whole) {
            // Part 8.6 point 6: a group is taken by an Alt box ONLY if EVERY pickable layer in it is completely inside.
            const hitSet = new Set(hits.map((l) => l.id));
            const { pickable } = pickRules(ctx);
            const groups = new Map<number, Layer[]>();
            const topLevel: Layer[] = [];
            for (const l of pickable) {
              const top = ancestorsOf(ctx.store.doc, l).at(-1);
              if (top) {
                let list = groups.get(top.id);
                if (!list) groups.set(top.id, list = []);
                list.push(l);
              } else if (hitSet.has(l.id)) {
                topLevel.push(l);
              }
            }
            const byId = layerIndexOf(ctx.store.doc).byId;
            for (const [gid, members] of groups) {
              if (members.length && members.every(m => hitSet.has(m.id))) {
                const groupLayer = byId.get(gid);
                if (groupLayer) topLevel.push(groupLayer);
              }
            }
            hits = topLevel;
          } else {
            hits = [...new Set(hits.map((l) => ancestorsOf(ctx.store.doc, l).at(-1) ?? l))];
          }
        }
        // Part 8.6 point 3: if nothing is completely inside an Alt box, keep selection and show status.
        if (flag('layerMarquee') && g.whole && hits.length === 0) {
          ctx.status?.('No layer is completely inside the box');
          ctx.requestOverlay();
          return;
        }
        const ids = new Set(hits.map((l) => l.id));
        if (g.add) for (const l of ctx.store.selectedLayers()) ids.add(l.id);
        ctx.store.selectLayers(ids);
      }
      if (this.showTransform) transformTool.sync(ctx);
      ctx.refreshOptions();
      ctx.requestOverlay();
      return;
    }
    if (g.session) {
      if (g.session.dirty) {
        ctx.history.push('Move');
        const changed = commitLayerDrag(g.session);
        ctx.liftLayers?.(null);
        if (this.showTransform) transformTool.sync(ctx);
        ctx.store.emit(undefined, changed);
        ctx.requestRender(false);
        ctx.refreshOptions();
        return;
      }
      cancelLayerDrag(g.session);
    }
    if (!g.moved && g.narrowTo !== undefined && ctx.store.layerById(g.narrowTo)) ctx.store.select(g.narrowTo);
    ctx.liftLayers?.(null);
    if (this.showTransform) transformTool.sync(ctx);
    ctx.store.emit();
    ctx.requestRender(false);
    ctx.refreshOptions();
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (this.showTransform && transformTool.pending) {
      // Enter, Escape and the arrows belong to the pending transform.
      const claimed = transformTool.onKey(e, ctx);
      if (claimed) ctx.refreshOptions();
      return claimed;
    }
    if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && ctx.store.selection.empty && ctx.store.layerTargets().length) {
      ctx.store.deselectLayers();
      if (this.showTransform) transformTool.sync(ctx);
      ctx.refreshOptions();
      ctx.requestOverlay();
      return true;
    }
    const arrows: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const a = arrows[e.key];
    if (!a || e.ctrlKey || e.metaKey) return false;
    let layer = ctx.store.activeLayer();
    if (!layer) return false;
    const why = ctx.store.lockReason(layer, 'position');
    if (why) { ctx.status?.(why); return true; }
    // A held arrow key is one gesture: one undo step for the whole nudge.
    ctx.history.push('Nudge', 'nudge');
    if (e.altKey) {
      const copies = ctx.store.duplicateSelected();
      layer = copies[copies.length - 1] ?? layer;
    }
    const n = e.shiftKey ? 10 : 1;
    for (const k of carriedBy(ctx, layer)) {
      k.layer.x += a[0] * n;
      k.layer.y += a[1] * n;
    }
    if (this.showTransform) transformTool.sync(ctx);
    ctx.store.emit();
    ctx.requestRender(false);
    return true;
  }

  onCancel(ctx: ToolContext): void {
    const g = this.grab;
    this.grab = null;
    if (g?.kind === 'band') { ctx.requestOverlay(); return; }
    if (g?.kind === 'move' && g.session) {
      cancelLayerDrag(g.session);
      ctx.liftLayers?.(null);
      ctx.requestRender(false);
      transformTool.onCancel(ctx);
      return;
    }
    if (g?.kind === 'move') ctx.liftLayers?.(null);
    if (g?.kind === 'move' && g.moved) {
      if (g.duplicated) {
        // Drop every copy the drag made, and give the selection back as it was.
        // A copied group brought its contents: they go with it.
        const ids = new Set(g.copies);
        for (const id of g.copies) for (const k of descendantsOf(ctx.store.doc, id)) ids.add(k.id);
        ctx.store.doc.layers = ctx.store.doc.layers.filter((k) => !ids.has(k.id));
        ctx.store.select(g.originalId);
        for (const id of g.selection) if (id !== g.originalId) ctx.store.toggleSelected(id);
      } else for (const k of g.carried) { k.layer.x = k.ox; k.layer.y = k.oy; }
      ctx.store.emit();
      ctx.requestRender(false);
    }
    transformTool.onCancel(ctx);
  }

  /** Right-click: the layers under the pointer, to make one active. */
  contextLayers(p: Point, ctx: ToolContext): Layer[] {
    return layersAt(ctx, p);
  }
}

export const moveTool = new MoveTool();
