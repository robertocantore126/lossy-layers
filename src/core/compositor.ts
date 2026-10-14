import { GPUCompositor } from '../gpu/compositor';
import { rasterRef, maskRef, snapshotLayer } from './tiles/layer';
import { tileReadyRevision, notifyTiles, TiledSurface } from './tiles/surface';
import { mipFor, mipVersion } from './mips';
import { glAdjust } from './glAdjust';
import { fxBudget } from './budget';
import { canvasBytes } from './memory';
import { flag } from './flags';
import { trackCanvas } from './memory';
import type { DocState, Layer, StrokeOverlay } from './types';
import { changeBetween, contentBounds, contentRef, ctx2d, newCanvas, newReadableCanvas, resizeCanvas, markEmpty, markDirty, type ContentRef } from './canvas';
import { assembleBody, bodySize, renderStyle, styleReach, type FxDraw, type StyledLayer } from '../effects/render';
import { intersect, intersects, rect, roundOut, union, type Rect } from './rect';
import { DEFAULT_LIGHT, styleIsActive, type GlobalLight } from '../effects/style';
import { childrenOf, groupMasked } from './layerTree';
import { getFilter } from '../filters/registry';
import { tracer } from './trace';
import {AsyncStyleCache} from '../effects/asyncStyle';
import {ViewWorkerClient,viewWorkerAvailable} from './viewWorker';

/** Stable ids for objects compared by identity in the frame signature. */
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;
function idOf(o: object | null | undefined): number {
  if (!o) return 0;
  let id = objectIds.get(o);
  if (id === undefined) { id = nextObjectId++; objectIds.set(o, id); }
  return id;
}

function sameKey(a: readonly unknown[] | null, b: readonly unknown[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function structuralLayers(key: readonly unknown[]): Map<number, unknown[]> {
  const layers = new Map<number, unknown[]>();
  for (let i = 5; i < key.length;) {
    const length = key[i + 1] === 'group' || key[i + 1] === 'adjustment' ? 16 : 4;
    layers.set(key[i] as number, key.slice(i, i + length));
    i += length;
  }
  return layers;
}

/** A layer that draws its own pixels, as opposed to a group or an adjustment. */
function isPixelLayer(l: Layer): boolean {
  return l.kind !== 'group' && l.kind !== 'adjustment';
}

/** Cache granularity. Small enough that a brush dab revalidates little. */
const TILE = 64;

/** A pixel layer as one frame drew it, for finding what the next frame must redraw. */
interface Snap {
  tiles: Map<number, number> | null;
  tileCols: number;
  /** The layer's pixels, and its mask, as content identities (see `ContentRef`). */
  pixels: ContentRef;
  mask: ContentRef | null;
  maskEnabled: boolean;
  /** A filter preview standing in for the pixels, if any. */
  preview: ContentRef | null;
  /** Where the pixels' reference frame sits in the document. Cropping moves the layer, not this. */
  fx: number;
  fy: number;
  /** The layer's own placement, which its mask shares. */
  x: number;
  y: number;
  scale: number;
  visible: boolean;
  opacity: number;
  blend: string;
  styles: unknown;
  /** Document pixels a change to this layer can affect, effects included. */
  pad: number;
  /** The document area the layer can paint, or null if it paints nothing. */
  reach: Rect | null;
}

/** Where each clipped layer clips to, by id, for telling whether a reorder moved any of that. */
function clipBases(doc: DocState): Map<number, number> {
  const out = new Map<number, number>();
  const lastBase = new Map<number | null, number>();
  for (const l of doc.layers) {
    const p = l.parent ?? null;
    if (!l.clip) lastBase.set(p, l.id);
    else out.set(l.id, lastBase.get(p) ?? 0);
  }
  return out;
}

function sameIds(a: readonly number[], ai: number, b: readonly number[], bi: number, n: number): boolean {
  for (let k = 0; k < n; k++) if (a[ai + k] !== b[bi + k]) return false;
  return true;
}

function orderHasSingleLayerChange(previous: readonly number[], current: readonly number[], id: number, added: boolean): boolean {
  const shorter = added ? previous : current;
  const longer = added ? current : previous;
  if (longer.length !== shorter.length + 1) return false;
  let i = 0, j = 0, skipped = false;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) { i++; j++; }
    else if (!skipped && longer[j] === id) { skipped = true; j++; }
    else return false;
  }
  if (!skipped && j === longer.length - 1 && longer[j] === id) { skipped = true; j++; }
  return skipped && i === shorter.length && j === longer.length;
}

/**
 * A document-sized canvas whose content is trusted tile by tile.
 *
 * Invalidation only clears flags. Pixels are re-rendered when, and where, a
 * frame actually needs them, so a cache whose layers changed all over the
 * document costs nothing until something looks at that part of it.
 */
class TileCache {
  readonly canvas = trackCanvas(newReadableCanvas(1, 1), 'compositor');
  private w = 0;
  private h = 0;
  private cols = 0;
  private rows = 0;
  private valid = new Uint8Array(0);
  private key: unknown[] | null = null;

  /** Size the cache and name what it holds; a different name starts it over. */
  prepare(w: number, h: number, key: unknown[]): void {
    if (w !== this.w || h !== this.h) {
      resizeCanvas(this.canvas, w, h);
      this.w = w;
      this.h = h;
      this.cols = Math.ceil(w / TILE);
      this.rows = Math.ceil(h / TILE);
      this.valid = new Uint8Array(this.cols * this.rows);
      this.key = null;
    }
    if (!sameKey(this.key, key)) {
      this.valid.fill(0);
      this.key = key;
    }
  }

  /** Forget everything, so a cache nobody is keeping current is never trusted. */
  reset(): void {
    this.valid.fill(0);
  }

  private range(r: Rect): [number, number, number, number] | null {
    const c0 = Math.max(0, Math.floor(r.x / TILE));
    const r0 = Math.max(0, Math.floor(r.y / TILE));
    const c1 = Math.min(this.cols - 1, Math.ceil((r.x + r.w) / TILE) - 1);
    const r1 = Math.min(this.rows - 1, Math.ceil((r.y + r.h) / TILE) - 1);
    return c0 <= c1 && r0 <= r1 ? [c0, r0, c1, r1] : null;
  }

  invalidate(r: Rect | null): void {
    const t = r && this.range(r);
    if (!t) return;
    for (let y = t[1]; y <= t[3]; y++) this.valid.fill(0, y * this.cols + t[0], y * this.cols + t[2] + 1);
  }

  /**
   * Make `r` trustworthy, re-rendering the invalid tiles it touches in one
   * pass over their bounding box. Returns the area re-rendered, or null if it
   * was all valid.
   */
  ensure(r: Rect, render: (area: Rect) => void): Rect | null {
    const t = this.range(r);
    if (!t) return null;
    let minC = Infinity;
    let minR = Infinity;
    let maxC = -1;
    let maxR = -1;
    for (let y = t[1]; y <= t[3]; y++) {
      for (let x = t[0]; x <= t[2]; x++) {
        if (this.valid[y * this.cols + x]) continue;
        if (x < minC) minC = x;
        if (x > maxC) maxC = x;
        if (y < minR) minR = y;
        if (y > maxR) maxR = y;
      }
    }
    if (maxC < 0) return null;
    const area = intersect(
      rect(minC * TILE, minR * TILE, (maxC + 1 - minC) * TILE, (maxR + 1 - minR) * TILE),
      rect(0, 0, this.w, this.h),
    )!;
    render(area);
    for (let y = minR; y <= maxR; y++) this.valid.fill(1, y * this.cols + minC, y * this.cols + maxC + 1);
    return area;
  }
}

/**
 * A layer's rendered style, with everything it was computed from.
 *
 * Effects cost distance transforms and blurs over the layer's whole shape, so
 * they are worth keeping across frames: moving another layer, scrubbing the
 * crunch settings or panning must not recompute them. Every input is compared
 * by identity, which copy-on-write makes exact, plus the store's pixel epoch
 * for the writes that keep their canvas (a stroke committing into the surface
 * it detached at pointer-down).
 */
interface FxEntry {
  canvas: HTMLCanvasElement;
  mask: HTMLCanvasElement | null;
  maskEnabled: boolean;
  styles: unknown;
  scale: number;
  light: GlobalLight;
  epoch: number;
  /** Computed from a live stroke: never reused as such. */
  live: boolean;
  /** Full resolution, so a settled frame may use it; a reduced draft may only stand in for another draft. */
  final: boolean;
  result: StyledLayer | null;
  ms: number;
}

/**
 * Above this, a style is not recomputed on every frame of a live stroke: the
 * stroke is shown through the effects as they were when it started, and the
 * real ones arrive when it is committed.
 */
const LIVE_FX_BUDGET_MS = 24;

/**
 * Frame size, in pixels, above which a draft is rendered at reduced
 * resolution. Effects are smooth by nature, so a draft at about a megapixel
 * reads the same while a slider moves, at a fraction of the cost.
 */
const DRAFT_FX_PIXELS = 1_000_000;

/**
 * What a draft may cost. A frame size that last took longer than this is cut
 * down in proportion next time, so a style that is slow on a big layer (a
 * stroke or a bevel needs an exact distance transform) still follows a drag.
 * The settled frame renders it at full resolution.
 */
const DRAFT_FX_TARGET_MS = 12;
const MIN_DRAFT_FX_PIXELS = 40_000;

/**
 * How this frame splits the top level of the stack for caching: `split` is
 * where the unit holding the focus starts (everything under it is the
 * `below` cache), and from `top` up runs the plain layers the `group` cache
 * can hold. `unit` maps each layer to the index of the top-level unit it
 * belongs to.
 */
interface Plan {
  split: number;
  top: number;
  count: number;
  unit: Map<number, number>;
  belowKey: unknown[];
  groupKey: unknown[];
}

/**
 * Flattens the layer stack into one canvas.
 *
 * Two things happen per layer. A mask, if present and enabled, is applied as
 * a `destination-in` so the layer shows only where the mask is opaque. A
 * stroke in progress is drawn over whichever surface it targets, through
 * scratch canvases, so neither the layer's pixels nor its mask are touched
 * until the pointer lifts and the tool commits.
 *
 * Built to stay fast at a thousand layers, which takes three things:
 *
 * - **Dirty regions.** Each frame compares the stack with the last one it
 *   drew and repaints only the area that differs. Canvases carry content ids
 *   and bounds (`core/canvas.ts`), so a copy-on-write detach or a crop is no
 *   change at all, and an in-place write costs only where it landed.
 * - **Caches around the focus.** Edits land on one layer. Every top-level
 *   item below the one holding it, matte included, is kept flattened, tile by
 *   tile; that is exactly what drawing them would leave on the output, so
 *   using it changes no pixel. While dragging, the run of plain `source-over`
 *   layers at the top is kept flattened too: the same picture up to a level of
 *   rounding, so the next exact frame redraws whatever it touched.
 * - **Culling.** A layer is only drawn where its content reaches, so layers
 *   away from the change, and empty layers anywhere, cost nothing.
 */
export class Compositor {
  readonly output: HTMLCanvasElement = trackCanvas(typeof document==='undefined'?newReadableCanvas(1,1):newCanvas(1, 1), 'compositor');
  private pixelScratch: HTMLCanvasElement = trackCanvas(newReadableCanvas(1, 1), 'compositor');
  private maskScratch: HTMLCanvasElement = trackCanvas(newReadableCanvas(1, 1), 'compositor');
  private maskedScratch: HTMLCanvasElement = trackCanvas(newReadableCanvas(1, 1), 'compositor');
  private bodyScratch: HTMLCanvasElement = trackCanvas(newReadableCanvas(1, 1), 'compositor');
  private fx = new Map<number, FxEntry>();
  private fxUsed = new Map<number, number>();
  private frameNumber = 0;
  purgeFx(): void { this.viewRenderer?.purgeFx(); this.foregroundRenderer?.purgeFx(); this.workerView?.purge(); this.regionWorker?.purge(); this.workerScene=null;this.workerSceneSource=null;this.groupFxInputs.clear();this.previousGroupReach.clear(); this.asyncFx.purge(); this.fx.clear(); this.fxCost.clear(); this.fxUsed.clear(); this.drawnFrom = null; this.prevStructure = null; }
  private asyncStyles = false;
  private workerView:ViewWorkerClient|null=null;
  private workerScene:DocState|null=null;
  private workerSceneSource:DocState|null=null;
  private foregroundRenderer:Compositor|null=null;
  private foregroundTarget:HTMLCanvasElement|null=null;
  private asyncRevision = 0;
  private asyncFx = new AsyncStyleCache(()=>{
    this.asyncRevision++;this.drawnFrom=null;this.prevStructure=null;
    globalThis.dispatchEvent(new CustomEvent('lossy-style-ready',{detail:{pending:this.asyncFx.pending}}));
  });
  private groupStyleKeys = new Map<number,unknown[]>();
  private groupFxInputs = new Map<number,unknown[]>();
  private previousGroupReach = new Map<number,Rect|null|undefined>();
  private trimFx(): void {
    if (!flag('fxBudget')) return;
    const sizes = new Map<number, number>();
    let bytes = 0;
    for (const [id, e] of this.fx) {
      const canvases = new Set([...(e.result?.below ?? []), ...(e.result?.inner ?? []), ...(e.result?.above ?? [])].map(f => f.canvas));
      let n = 0; for (const c of canvases) n += canvasBytes(c);
      sizes.set(id, n); bytes += n;
    }
    for (const [id, used] of [...this.fxUsed].sort((a, b) => a[1] - b[1])) {
      if (bytes <= fxBudget()) break;
      if (used === this.frameNumber) continue;
      bytes -= sizes.get(id) ?? 0; this.fx.delete(id); this.fxUsed.delete(id); this.fxCost.delete(id);
    }
  }
  /** Milliseconds per frame pixel each layer's style took, averaged: what sizes its drafts. */
  private fxCost = new Map<number, number>();
  /** Document-sized buffers for groups and clipping groups, by nesting depth and use. */
  private buffers: HTMLCanvasElement[] = [];
  /**
   * Pixels to show in place of one layer's own: a filter being previewed.
   * Lives here rather than in the document so nothing else can read it.
   */
  pixelPreview: { layerId: number; canvas: HTMLCanvasElement } | null = null;
  /**
   * Set for frames drawn mid-gesture (a slider drag, a stroke): effects that
   * have to be recomputed are rendered as drafts, and the next settled frame
   * replaces them.
   */
  fxDraft = false;
  /** The document's global light, for the effects that use it; set by each composite. */
  light: GlobalLight = DEFAULT_LIGHT;

  /**
   * Bumped whenever `output` is redrawn, so a caller can tell an unchanged
   * frame from a new one and skip showing or encoding it again.
   */
  version = 0;
  /** What `output` was last drawn from; null when that included a live stroke. */
  private drawnFrom: unknown[] | null = null;

  // ---- what the last frame drew, for working out what this one must redraw
  private prevStructure: unknown[] | null = null;
  private prevOrder: number[] = [];
  private prevBases = new Map<number, number>();
  private prevSnaps = new Map<number, Snap>();
  private prevOverlay: { buffer: HTMLCanvasElement; reach: Rect; layerId: number } | null = null;
  private prevDraft = false;
  /** This frame's snapshots, for culling while drawing. */
  private snaps = new Map<number, Snap>();
  /** The area being drawn; everything drawn is clipped to it. */
  private region: Rect | null = null;
  /** Buffers with a clip pushed this pass, popped when the pass is done. */
  private clippedBuffers = new Set<HTMLCanvasElement>();
  /** Everything redrawn since `takeChanged` was last called. */
  private changed: Rect | null = null;
  private changedForView: Rect | null = null;
  takeChangedForView(): Rect | null { const r = this.changedForView; this.changedForView = null; return r; }

  private below = new TileCache();
  private group = new TileCache();
  /** Where the output was last drawn through the grouped approximation. */
  private approx: Rect | null = null;
  /** What the last composite did, for the tracer. */
  private stats = { belowRebuilt: null as Rect | null, groupRebuilt: null as Rect | null, split: 0, top: 0 };

  /**
   * `epoch` reports writes that kept their canvas; see `Store.touchPixels`.
   * `untargeted` counts writes whose canvas was not named, which force a
   * full redraw since there is no telling what they touched.
   */
  constructor(
    private epoch: () => number = () => 0,
    private untargeted: () => number = () => 0,
  ) {}

  /**
   * The area of the output redrawn since the last call, or null if none.
   * A block encoder only needs to redo this much.
   */
  takeChanged(): Rect | null {
    const c = this.changed;
    this.changed = null;
    return c;
  }

  /**
   * Everything the composite is made of, compared by identity: the same idea
   * as `Store.revision`, computed from the document actually passed in (the
   * bench composites one of its own), plus what only the compositor knows —
   * a filter preview standing in for a layer, and whether effects are drafts.
   */
  private trackResidency = true;
  private signature(doc: DocState): unknown[] {
    const pv = this.pixelPreview;
    const key: unknown[] = [
      doc.width, doc.height, doc.matte, this.epoch(), this.fxDraft, this.trackResidency ? tileReadyRevision() : 0, this.displayScale === null ? 0 : mipVersion(),
      pv ? pv.layerId : 0, idOf(pv?.canvas),
    ];
    for (const l of doc.layers) {
      key.push(
        l.id, idOf(rasterRef(l)), idOf(maskRef(l)), l.maskEnabled, l.visible, l.opacity, l.blend,
        l.x, l.y, l.scale, idOf(l.styles), l.kind, l.parent ?? null, l.clip === true,
        l.passThrough !== false, l.adjustment ? JSON.stringify(l.adjustment) : null,
      );
    }
    return key;
  }

  /**
   * `exact: false` (while dragging) lets the top run of plain layers be drawn
   * from its cache. That is the same picture up to a level of rounding, so the
   * next exact composite redraws whatever it touched, and a settled or
   * exported image never depends on which layer was selected.
   */
  composite(doc: DocState, overlay: StrokeOverlay | null, exact = true): HTMLCanvasElement {
    this.frameNumber++;
    // Selecting a layer, rebuilding a panel, a tool asking for a refresh that
    // changed nothing: the output already shows this document.
    const key = this.signature(doc);
    if (
      !overlay && sameKey(this.drawnFrom, key) && this.output.width === doc.width && this.output.height === doc.height
      && !(exact && this.approx)
    ) {
      tracer.instant('composite skipped (unchanged)', 'render', { layers: doc.layers.length });
      return this.output;
    }
    this.light = doc.globalLight ?? DEFAULT_LIGHT;
    const end = tracer.begin('composite', 'render', { layers: doc.layers.length, stroke: Boolean(overlay), draft: this.fxDraft, exact });
    this.indexChildren(doc);
    const docRect = rect(0, 0, doc.width, doc.height);
    const plan = this.plan(doc, overlay);
    const dirty = this.dirtyRegion(doc, overlay, plan);
    let region = dirty.region;
    let resized = false;
    if (resizeCanvas(this.output, doc.width, doc.height)) {
      region = docRect;
      resized = true;
    }
    if (exact && this.approx) {
      region = union(region, this.approx);
      this.approx = null;
    }
    if (resized) this.approx = null;
    region = region && intersect(roundOut(region), docRect);

    // The caches follow every frame, used or not, so they are never stale.
    this.below.prepare(doc.width, doc.height, plan.belowKey);
    this.group.prepare(doc.width, doc.height, plan.groupKey);
    if (resized || dirty.all) {
      this.below.reset();
      this.group.reset();
    } else {
      this.below.invalidate(dirty.below);
      this.group.invalidate(dirty.group);
    }

    this.stats = { belowRebuilt: null, groupRebuilt: null, split: plan.split, top: plan.top };
    if (region) {
      this.draw(doc, overlay, region, plan, !exact);
      this.changed = union(this.changed, region);
      this.changedForView = union(this.changedForView, region);
      this.version++;
    }
    this.trimFx();
    this.drawnFrom = overlay ? null : key;
    end({
      region,
      regionPct: region ? Math.round((region.w * region.h * 1000) / (doc.width * doc.height)) / 10 : 0,
      ...this.stats,
    });
    return this.output;
  }

  /** Advance damage/version without allocating a document-sized output. */
  updateDocument(doc: DocState, overlay: StrokeOverlay | null): void {
    this.trackResidency = false;
    const key = this.signature(doc);
    if (!overlay && sameKey(this.drawnFrom, key)) { this.trackResidency = true; return; }
    this.indexChildren(doc);
    const damage = this.dirtyRegion(doc, overlay ? { ...overlay, takeDirty: undefined } : null, this.plan(doc, overlay));
    if (damage.region) { this.changed = union(this.changed, damage.region); this.changedForView = union(this.changedForView, damage.region); this.version++; }
    this.drawnFrom = overlay ? null : key; this.trackResidency = true;
  }

  private regionWorker:ViewWorkerClient|null=null;
  async compositeBandAsync(doc:DocState,area:Rect,target:HTMLCanvasElement,overlay:StrokeOverlay|null=null):Promise<HTMLCanvasElement>{
    if(doc.layers.length>=1024&&flag('styleWorkers')&&viewWorkerAvailable()){
      const worker=this.regionWorker??=new ViewWorkerClient(()=>{},true);
      return worker.readRegion(doc,this.signature(doc),area,target,overlay);
    }
    await Promise.all(doc.layers.flatMap(layer=>[layer.surface,layer.maskSurface].filter(s=>!!s).map(surface=>{
      const region=!layer.maskSurface&&!layer.styles?{x:(area.x-layer.x)/layer.scale-2,y:(area.y-layer.y)/layer.scale-2,w:area.w/layer.scale+4,h:area.h/layer.scale+4}:undefined;
      return surface!.ready(region);
    })));
    return this.compositeBand(doc,area,target,overlay);
  }
  /** Exact region output, independent of the interactive prefix caches. */
  compositeBand(doc: DocState, area: Rect, target: HTMLCanvasElement, overlay: StrokeOverlay | null = null): HTMLCanvasElement {
    this.indexChildren(doc);
    const r = roundOut(area);
    if (r.w > 16384 || r.h > 16384) throw new Error('Split a band into canvas-sized columns');
    resizeCanvas(target, r.w, r.h);
    this.bufferOrigins.set(target, { x: r.x, y: r.y });
    const c = ctx2d(target); c.save(); c.setTransform(1, 0, 0, 1, -r.x, -r.y);
    c.clearRect(r.x, r.y, r.w, r.h); c.fillStyle = doc.matte; c.fillRect(r.x, r.y, r.w, r.h);
    this.light = doc.globalLight ?? DEFAULT_LIGHT;
    const snaps = this.snaps; this.snaps = new Map();
    try { this.pass(r, () => this.drawUnits(c, doc, overlay, 0, Infinity)); }
    finally { this.snaps = snaps; c.restore(); }
    return target;
  }

  async compositeSurface(doc: DocState): Promise<TiledSurface> {
    const result = new TiledSurface(doc.width,doc.height);
    let bounds: Rect|null=null;
    if(doc.matte!=='rgba(0,0,0,0)') bounds=rect(0,0,doc.width,doc.height);
    else for(const layer of doc.layers)if(layer.visible){const b=layer.surface?.bounds()??contentBounds(rasterRef(layer));if(b)bounds=union(bounds,roundOut(rect(layer.x+b.x*layer.scale,layer.y+b.y*layer.scale,b.w*layer.scale,b.h*layer.scale),styleIsActive(layer.styles)?styleReach(layer.styles):0));}
    bounds=intersect(bounds,rect(0,0,doc.width,doc.height));if(!bounds)return result;
    const x0=Math.floor(bounds.x/256)*256,y0=Math.floor(bounds.y/256)*256;
    for(let y=y0;y<bounds.y+bounds.h;y+=3840)for(let x=x0;x<bounds.x+bounds.w;x+=2048){
      const area=rect(x,y,Math.min(2048,doc.width-x),Math.min(3840,doc.height-y));
      await Promise.all(doc.layers.flatMap(layer=>[layer.surface,layer.maskSurface].filter(s=>!!s).map(s=>s!.ready(styleIsActive(layer.styles)?undefined:rect((area.x-layer.x)/layer.scale-2,(area.y-layer.y)/layer.scale-2,area.w/layer.scale+4,area.h/layer.scale+4)))));
      const band=this.compositeBand(doc,area,newCanvas(area.w,area.h));await result.commit(band,{x,y},area);
    }
    return result;
  }

  compositeBanded(doc: DocState): HTMLCanvasElement {
    const target = newCanvas(doc.width, doc.height), band = newCanvas(1, 1), c = ctx2d(target);
    const height = Math.max(1, Math.min(1024, Math.floor(8_000_000 / doc.width)));
    for (let y = 0; y < doc.height; y += height) {
      this.compositeBand(doc, rect(0, y, doc.width, Math.min(height, doc.height - y)), band); c.drawImage(band, 0, y);
    }
    return target;
  }
  thumbnail(doc: DocState, side = 256): HTMLCanvasElement {
    const k = Math.min(1, side / Math.max(doc.width, doc.height)), result = newCanvas(doc.width * k, doc.height * k);
    return this.compositeView(doc, null, { rect: rect(0, 0, doc.width, doc.height), scale: k }, result, false);
  }
  histogram(doc: DocState): Uint32Array {
    const counts = new Uint32Array(4 * 256), band = newCanvas(1, 1);
    const height = Math.max(1, Math.min(1024, Math.floor(8_000_000 / doc.width)));
    for (let y = 0; y < doc.height; y += height) {
      this.compositeBand(doc, rect(0, y, doc.width, Math.min(height, doc.height - y)), band);
      const pixels = ctx2d(band).getImageData(0, 0, band.width, band.height).data;
      for (let i = 0; i < pixels.length; i++) counts[(i % 4) * 256 + pixels[i]!]!++;
    }
    return counts;
  }

  /** Feed scanlines in bounded RGBA bands, splitting widths above canvas limits. */
  private bandGPU: GPUCompositor | null = null;
  async readBand(doc: DocState, area: Rect): Promise<Uint8Array<ArrayBuffer>> {
    await Promise.all(doc.layers.flatMap(layer => [layer.surface, layer.maskSurface].filter(s => !!s).map(surface => surface!.ready(styleIsActive(layer.styles) ? undefined : rect((area.x-layer.x)/layer.scale-2,(area.y-layer.y)/layer.scale-2,area.w/layer.scale+4,area.h/layer.scale+4)))));
    if (flag('gpuCompose') && area.w * area.h >= 512 * 512 && Math.max(area.w, area.h) <= 16384) {
      const gpu = this.bandGPU ??= new GPUCompositor();
      if (await gpu.render(doc, { rect: area, scale: 1 })) return gpu.readPixels();
    }
    const out = new Uint8Array(area.w * area.h * 4), canvas = newCanvas(1, 1);
    for (let x = 0; x < area.w; x += 8192) {
      const width = Math.min(8192, area.w - x);
      this.compositeBand(doc, rect(area.x + x, area.y, width, area.h), canvas);
      const pixels = ctx2d(canvas).getImageData(0, 0, width, area.h).data;
      for (let y = 0; y < area.h; y++) out.set(pixels.subarray(y * width * 4, (y + 1) * width * 4), (y * area.w + x) * 4);
    }
    return out;
  }

  private displayScale: number | null = null;
  private displayMipRevision = -1;
  private viewRenderer: Compositor | null = null;
  private viewFrame: { key: unknown[]; rect: Rect; scale: number; target: HTMLCanvasElement } | null = null;
  compositeView(doc: DocState, overlay: StrokeOverlay | null, view: { rect: Rect; scale: number }, target: HTMLCanvasElement, interactive = true): HTMLCanvasElement {
    const end = tracer.begin('compositeView', 'render', { rect: view.rect, scale: view.scale });
    if(interactive&&!this.pixelPreview&&doc.layers.length>=1024&&flag('styleWorkers')&&viewWorkerAvailable()){
      const worker=this.workerView??=new ViewWorkerClient(()=>globalThis.dispatchEvent(new Event('lossy-view-ready')));
      if(worker.available){
        // A normal top-level paint layer can be composed over the unchanged
        // background immediately. Painting must not wait for thousands of
        // unrelated groups, styles and adjustments to render again.
        let split=doc.layers.length;
        while(split>0&&doc.layers.length-split<16){const l=doc.layers[split-1]!;if(l.parent!=null||!isPixelLayer(l)||l.clip||maskRef(l)||styleIsActive(l.styles))break;if(l.blend!=='source-over'){if(split===doc.layers.length)split--;break;}split--;}
        const foreground=doc.layers.slice(split),ids=new Set(foreground.map(l=>l.id));
        if(this.workerSceneSource!==doc){this.workerSceneSource=doc;this.workerScene={...doc};}
        const scene=this.workerScene!;Object.assign(scene,doc,{layers:doc.layers.slice(0,split)});
        const residency=this.trackResidency;this.trackResidency=false;const key=this.signature(scene);this.trackResidency=residency;
        // Targeted writes in the foreground do not invalidate the backdrop.
        key[3]=this.untargeted();
        key.push(doc.globalLight?.angle,doc.globalLight?.altitude);
        for(const l of scene.layers){key.push(contentRef(rasterRef(l)).id,maskRef(l)?contentRef(maskRef(l)!).id:0);for(const surface of [l.surface,l.maskSurface])for(const tile of surface?.tiles.values()??[])key.push(tile.id);}
        worker.draw(scene,key,view,target,overlay&&ids.has(overlay.layerId)?null:overlay);
        if(worker.hasFrame){doc.preview=undefined;if(foreground.length){
          const renderer=this.foregroundRenderer??=new Compositor(this.epoch,this.untargeted),front=this.foregroundTarget??=newCanvas(1,1);
          // A single non-normal layer must blend against the actual backdrop,
          // not against transparency inside the foreground scratch canvas.
          const blend=foreground.length===1?foreground[0]!.blend:'source-over';
          const layers=blend==='source-over'?foreground:foreground.map(l=>Object.assign(snapshotLayer(l),{blend:'source-over' as const}));
          renderer.compositeView({...doc,matte:'transparent',preview:undefined,layers},overlay&&ids.has(overlay.layerId)?overlay:null,view,front,false);
          const c=ctx2d(target);c.save();c.globalCompositeOperation=blend;c.drawImage(front,0,0);c.restore();
        }}
        end({worker:true,foregroundLayers:foreground.length});return target;
      }
    }
    if (doc.preview) {
      const pending: Promise<void>[] = [];
      for(const layer of doc.layers) if(layer.visible) for(const surface of [layer.surface,layer.maskSurface]) if(surface){
        const r=rect((view.rect.x-layer.x)/layer.scale-2,(view.rect.y-layer.y)/layer.scale-2,view.rect.w/layer.scale+4,view.rect.h/layer.scale+4);
        if(surface.entries(r).some(([,t])=>t.pending||(!t.hot&&t.solid===undefined))) pending.push(surface.ready(r));
      }
      if(pending.length){resizeCanvas(target,Math.ceil(view.rect.w*view.scale),Math.ceil(view.rect.h*view.scale));const c=ctx2d(target),x=doc.preview.width/doc.width,y=doc.preview.height/doc.height;c.drawImage(doc.preview,view.rect.x*x,view.rect.y*y,view.rect.w*x,view.rect.h*y,0,0,target.width,target.height);void Promise.all(pending).then(notifyTiles).catch(()=>{});end();return target;}
      doc.preview=undefined;
    }
    const renderer = this.viewRenderer ??= new Compositor(this.epoch, this.untargeted);
    renderer.displayScale = view.scale;
    renderer.asyncStyles = interactive && doc.layers.length >= 256 && flag('styleWorkers') && renderer.asyncFx.available;
    if (renderer.displayMipRevision !== mipVersion()) {
      renderer.displayMipRevision = mipVersion(); renderer.drawnFrom = null; renderer.prevStructure = null;
    }
    renderer.pixelPreview = this.pixelPreview; renderer.fxDraft = view.scale < 1 || this.fxDraft;
    const key = [...this.signature(doc), mipVersion(),renderer.asyncRevision], previous = this.viewFrame, r = view.rect, scale = view.scale;
    const resized = resizeCanvas(target, Math.ceil(r.w * scale), Math.ceil(r.h * scale));
    const c = ctx2d(target), strips: Rect[] = [];
    const dx = previous ? (previous.rect.x - r.x) * scale : 0;
    const dy = previous ? (previous.rect.y - r.y) * scale : 0;
    const pan = !resized && !overlay && previous?.target === target && previous.scale === scale && sameKey(previous.key, key)
      && Number.isInteger(dx) && Number.isInteger(dy) && Math.abs(dx) < target.width && Math.abs(dy) < target.height;
    if (pan) {
      c.save(); c.globalCompositeOperation = 'copy'; c.drawImage(target, dx, dy); c.restore();
      if (dx) strips.push(rect(dx > 0 ? 0 : target.width + dx, 0, Math.abs(dx), target.height));
      if (dy) strips.push(rect(0, dy > 0 ? 0 : target.height + dy, target.width, Math.abs(dy)));
    } else strips.push(rect(0, 0, target.width, target.height));
    for (const strip of strips) {
      const originX = r.x + strip.x / scale, originY = r.y + strip.y / scale;
      const transformed: DocState = { ...doc, width: strip.w, height: strip.h,
        layers: doc.layers.map(l => Object.assign(snapshotLayer(l), { x: (l.x - originX) * scale, y: (l.y - originY) * scale, scale: l.scale * scale })) };
      const live = overlay ? { ...overlay, takeDirty: overlay.bounds ? () => overlay.bounds!() : undefined } : null;
      const pixels = renderer.composite(transformed, live);
      c.clearRect(strip.x, strip.y, strip.w, strip.h); c.drawImage(pixels, strip.x, strip.y);
    }
    this.viewFrame = overlay ? null : { key, rect: { ...r }, scale, target };
    end(); return target;
  }

  // ------------------------------------------------------------ caching plan

  /**
   * Which top-level unit holds the focus (the stroke's layer, or else the
   * active one), and which run of units at the top is plain enough to be
   * flattened. A unit is a top-level item with the layers clipped to it.
   */
  private plan(doc: DocState, overlay: StrokeOverlay | null): Plan {
    const items = this.children(doc, null);
    const byId = new Map(doc.layers.map((l) => [l.id, l] as const));
    // Unit starts: everything but a clipped layer that has a base to clip to.
    const starts: number[] = [];
    const unitOfItem: number[] = [];
    let base = false;
    for (let i = 0; i < items.length; i++) {
      const l = items[i]!;
      if (!(l.clip && base)) starts.push(i);
      if (!l.clip) base = true;
      unitOfItem.push(starts.length - 1);
    }
    const unit = new Map<number, number>();
    const topOf = (l: Layer): Layer => {
      let t = l;
      for (let guard = 0; t.parent != null && guard < 64; guard++) {
        const g = byId.get(t.parent);
        if (!g) break;
        t = g;
      }
      return t;
    };
    const itemIndex = new Map(items.map((l, i) => [l.id, i] as const));
    for (const l of doc.layers) {
      const i = itemIndex.get(topOf(l).id);
      unit.set(l.id, i === undefined ? -1 : unitOfItem[i]!);
    }
    const count = starts.length;

    // Styled group inputs are assembled over their complete reach, independent
    // of the destination clip. They can therefore live in the backdrop cache.
    // Disabling the split for any styled group redraws the whole stack on each
    // stroke, even when all those groups are below the edited layer.
    const styledGroup = doc.layers.some((l) => l.kind === 'group' && styleIsActive(l.styles));
    const focusId = overlay ? overlay.layerId : doc.activeId;
    const focus = focusId === null ? -1 : (unit.get(focusId) ?? -1);
    let split = focus < 0 ? 0 : focus;

    // The plain run at the top: one layer per unit, drawn source-over.
    let top = count;
    if (!styledGroup) {
      let members = 0;
      for (let u = count - 1; u > split; u--) {
        const first = starts[u]!;
        const next = u + 1 < count ? starts[u + 1]! : items.length;
        const l = items[first]!;
        const plain = next === first + 1 && isPixelLayer(l) && !l.clip && l.blend === 'source-over' && !styleIsActive(l.styles);
        if (!plain) break;
        top = u;
        members++;
      }
      if (members < 2) top = count;
    }
    if (split > count) split = count;

    const ids = (from: number, to: number): number[] => {
      const out: number[] = [];
      for (const l of doc.layers) {
        const u = unit.get(l.id)!;
        if (u >= from && u < to) out.push(l.id);
      }
      return out;
    };
    const common = [doc.width, doc.height, doc.matte, this.untargeted(), this.trackResidency ? tileReadyRevision() : 0];
    return {
      split,
      top,
      count,
      unit,
      belowKey: [...common, split, ...ids(0, split)],
      groupKey: [...common, top, ...ids(top, count)],
    };
  }

  // ------------------------------------------------------------ dirty regions

  /**
   * The document area that differs from the last frame drawn, and the parts
   * of it that lie in each cache.
   *
   * A layer whose pixels, placement or blending changed redraws where it
   * could paint before and after, widened by its effects and its groups'
   * effects; an in-place write recorded by `markDirty` redraws only where it
   * landed. A stroke in progress redraws what it laid down since the last
   * frame. A layer moved to another place in its group redraws where it
   * reaches. Adding or removing one unclipped pixel layer under unchanged
   * groups also redraws only its reach; other structural changes redraw the
   * whole document.
   */
  private dirtyRegion(doc: DocState, overlay: StrokeOverlay | null, plan: Plan): {
    region: Rect | null; below: Rect | null; group: Rect | null; all: boolean;
  } {
    const all = rect(0, 0, doc.width, doc.height);
    const byId = new Map(doc.layers.map((l) => [l.id, l] as const));
    const pv = this.pixelPreview;

    // Everything structural, compared as one key, independent of order.
    const structure: unknown[] = [doc.width, doc.height, doc.matte, this.untargeted(), this.trackResidency ? tileReadyRevision() : 0];
    const order: number[] = [];
    const sorted = [...doc.layers].sort((a, b) => a.id - b.id);
    let styledGroup = false;
    for (const l of sorted) {
      const layerKey: unknown[] = [l.id, l.kind, l.parent ?? null, l.clip === true];
      if (!isPixelLayer(l)) {
        if (l.kind === 'group' && styleIsActive(l.styles)) styledGroup = true;
        layerKey.push(
          l.visible, l.opacity, l.blend, l.passThrough !== false, idOf(l.styles),
          l.adjustment ? JSON.stringify(l.adjustment) : null,
          maskRef(l) ? contentRef(maskRef(l)!).id : 0, l.maskEnabled, l.kind==='group'?0:contentRef(rasterRef(l)).id,
          // A group's origin places its mask.
          l.x, l.y, l.scale,
        );
      }
      structure.push(...layerKey);
    }
    for (const l of doc.layers) order.push(l.id);
    const bases = clipBases(doc);

    // Snapshot every pixel layer.
    const snaps = new Map<number, Snap>();
    for (const l of doc.layers) {
      if (!isPixelLayer(l)) continue;
      let pad = 2 + Math.ceil(l.scale);
      if (styleIsActive(l.styles)) pad += Math.ceil(styleReach(l.styles) + 3 * l.scale);
      // A styled group's effects follow its contents.
      for (let p = l.parent ?? null; p !== null;) {
        const g = byId.get(p);
        if (!g) break;
        if (styleIsActive(g.styles)) pad += Math.ceil(styleReach(g.styles) + 3);
        p = g.parent ?? null;
      }
      const pixels = contentRef(rasterRef(l));
      const preview = pv && pv.layerId === l.id ? pv.canvas : null;
      // Only where there are pixels; a filter preview may put them anywhere.
      let area = contentBounds(rasterRef(l));
      if (preview) area = union(area, rect(0, 0, preview.width, preview.height));
      const shown = l.visible && l.opacity > 0;
      snaps.set(l.id, {
        tiles: l.surface ? new Map([...l.surface.tiles].map(([key, tile]) => [key, tile.id])) : null, tileCols: l.surface?.cols ?? 0,
        pixels, mask: maskRef(l) ? contentRef(maskRef(l)!) : null, maskEnabled: l.maskEnabled,
        preview: preview ? contentRef(preview) : null,
        fx: l.x - pixels.dx * l.scale, fy: l.y - pixels.dy * l.scale,
        x: l.x, y: l.y, scale: l.scale, visible: l.visible, opacity: l.opacity, blend: l.blend,
        styles: l.styles, pad,
        reach: shown && area
          ? roundOut({ x: l.x + area.x * l.scale, y: l.y + area.y * l.scale, w: area.w * l.scale, h: area.h * l.scale }, pad)
          : null,
      });
    }

    const prevStructure = this.prevStructure;
    const prevOrder = this.prevOrder;
    const prevBases = this.prevBases;
    const prevSnaps = this.prevSnaps;
    const prevOverlay = this.prevOverlay;
    const prevDraft = this.prevDraft;
    const prevGroupReach=this.previousGroupReach;
    this.previousGroupReach=new Map(doc.layers.filter(l=>l.kind==='group'&&styleIsActive(l.styles)).map(l=>[l.id,this.layerReach(l,overlay)]));
    this.prevStructure = structure;
    this.prevOrder = order;
    this.prevBases = bases;
    this.prevSnaps = snaps;
    this.snaps = snaps;
    this.prevDraft = this.fxDraft;

    let dirty: Rect | null = null;
    let below: Rect | null = null;
    let group: Rect | null = null;
    // A change to one layer, and the caches holding it.
    const add = (r: Rect | null, id: number, parentOverride?: number | null): void => {
      if (!r) return;
      // A child's edit can change an ancestor's complete styled silhouette
      // (including gradients fitted to its bounds). Damage that whole group,
      // rather than the entire document or only a cropped child silhouette.
      let parent=parentOverride === undefined ? byId.get(id)?.parent ?? null : parentOverride;
      for(let depth=0;parent!==null&&depth<64;depth++){
        const g=byId.get(parent);if(!g)break;
        if(styleIsActive(g.styles)){
          const before=prevGroupReach.get(parent),after=this.previousGroupReach.get(parent);
          r=before===undefined||after===undefined?all:union(r,union(before,after))!;
        }
        parent=g.parent??null;
      }
      dirty = union(dirty, r);
      const u = plan.unit.get(id) ?? -1;
      if (u < 0 || u < plan.split) below = union(below, r);
      if (u < 0 || u >= plan.top) group = union(group, r);
    };
    const everything = { region: all, below: all, group: all, all: true };

    // The live stroke: what it laid down since the last frame.
    const mapped = (s: Snap, r: Rect, ox: number, oy: number): Rect =>
      roundOut({ x: ox + r.x * s.scale, y: oy + r.y * s.scale, w: r.w * s.scale, h: r.h * s.scale }, s.pad);
    const stroke = overlay ? snaps.get(overlay.layerId) : undefined;
    if (overlay && stroke) {
      const l = byId.get(overlay.layerId)!;
      const extent = rect(0, 0, Math.max(rasterRef(l).width, overlay.buffer.width), Math.max(rasterRef(l).height, overlay.buffer.height));
      // Everything the stroke has touched, when the tool keeps count.
      const touched = overlay.bounds ? overlay.bounds() : extent;
      const reach = touched ? mapped(stroke, touched, stroke.x, stroke.y) : null;
      const continuing = prevOverlay?.buffer === overlay.buffer;
      const fresh = overlay.takeDirty ? overlay.takeDirty() : extent;
      if (!continuing && prevOverlay) add(prevOverlay.reach, prevOverlay.layerId);
      // A stroke seen for the first time is drawn whole.
      const area = continuing ? fresh : union(touched, fresh);
      if (area) add(mapped(stroke, area, stroke.x, stroke.y), overlay.layerId);
      this.prevOverlay = reach ? { buffer: overlay.buffer, reach, layerId: overlay.layerId } : null;
    } else {
      if (prevOverlay) add(prevOverlay.reach, prevOverlay.layerId);
      this.prevOverlay = overlay ? { buffer: overlay.buffer, reach: all, layerId: overlay.layerId } : null;
      if (overlay) add(all, -1);
    }

    let structuralDelta: { id: number; added: boolean } | null = null;
    if (!prevStructure || !sameKey(prevStructure, structure)) {
      const headerUnchanged = !!prevStructure && sameKey(prevStructure.slice(0, 5), structure.slice(0, 5));
      const previousLayers = prevStructure ? structuralLayers(prevStructure) : new Map<number, unknown[]>();
      const currentLayers = structuralLayers(structure);
      let changedId: number | null = null;
      let added = false;
      let validDelta = headerUnchanged;
      if (validDelta) {
        for (const id of new Set([...previousLayers.keys(), ...currentLayers.keys()])) {
          const before = previousLayers.get(id);
          const after = currentLayers.get(id);
          if (before && after && sameKey(before, after)) continue;
          if (changedId !== null || Boolean(before) === Boolean(after)) {
            validDelta = false;
            break;
          }
          changedId = id;
          added = after !== undefined;
        }
      }
      const state = changedId === null ? undefined : currentLayers.get(changedId) ?? previousLayers.get(changedId);
      const parentId = state?.[2];
      const safeParent = parentId === null || (
        typeof parentId === 'number'
        && previousLayers.has(parentId)
        && currentLayers.has(parentId)
        && previousLayers.get(parentId)?.[1] === 'group'
        && currentLayers.get(parentId)?.[1] === 'group'
      );
      const simplePixel = !!state && state.length === 4 && safeParent && state[3] === false;
      const sameOrderWithoutDelta = changedId !== null && orderHasSingleLayerChange(prevOrder, order, changedId, added);
      const clipBasesUnchanged = [...bases].every(([id, base]) => id === changedId || prevBases.get(id) === base)
        && [...prevBases.keys()].every(id => id === changedId || bases.has(id));
      if (!validDelta || !simplePixel || !sameOrderWithoutDelta || !clipBasesUnchanged || changedId === null) return everything;
      structuralDelta = { id: changedId, added };
      add(
        added ? snaps.get(changedId)?.reach ?? null : prevSnaps.get(changedId)?.reach ?? null,
        changedId,
        added ? undefined : parentId as number | null,
      );
    }

    // Layers moved within the stack: when it is one pixel layer, moved among
    // its siblings without changing what any clipped layer clips to, only
    // where it reaches can look different.
    if (!structuralDelta && (prevOrder.length !== order.length || !sameIds(prevOrder, 0, order, 0, order.length))) {
      const moved = this.movedLayer(prevOrder, order);
      const m = moved === null ? undefined : byId.get(moved);
      if (!m || !isPixelLayer(m) || m.clip || [...bases].some(([k, v]) => prevBases.get(k) !== v)) return everything;
      add(union(prevSnaps.get(m.id)?.reach ?? null, snaps.get(m.id)?.reach ?? null), -1);
    }

    // Pixel layers that changed.
    for (const [id, b] of snaps) {
      const a = prevSnaps.get(id);
      if (!a) {
        if (structuralDelta?.added && structuralDelta.id === id) continue;
        return everything;
      }
      if (!a.reach && !b.reach) continue;
      const both = union(a.reach, b.reach);
      if (
        a.fx !== b.fx || a.fy !== b.fy || a.scale !== b.scale || a.visible !== b.visible || a.opacity !== b.opacity
        || a.blend !== b.blend || a.styles !== b.styles || a.pad !== b.pad || a.maskEnabled !== b.maskEnabled
        || (a.mask === null) !== (b.mask === null) || (a.mask !== null && (a.x !== b.x || a.y !== b.y))
        || (a.preview === null) !== (b.preview === null) || (a.preview !== null && a.preview.id !== b.preview!.id)
      ) {
        add(both, id);
        continue;
      }
      // Each surface's change is in its own reference frame.
      const px = changeBetween(a.pixels, b.pixels);
      if (px === undefined) {
        if (a.tiles && b.tiles && a.tileCols === b.tileCols) {
          const keys = new Set([...a.tiles.keys(), ...b.tiles.keys()]);
          for (const key of keys) if (a.tiles.get(key) !== b.tiles.get(key)) add(mapped(b, rect(key % b.tileCols * 256, Math.floor(key / b.tileCols) * 256, 256, 256), b.fx, b.fy), id);
        } else add(both, id);
        continue;
      }
      if (px) add(mapped(b, px, b.fx, b.fy), id);
      if (a.mask && b.mask) {
        const mk = changeBetween(a.mask, b.mask);
        if (mk === undefined) { add(both, id); continue; }
        // A mask only shows or hides the layer's own pixels.
        if (mk) add(intersect(mapped(b, mk, b.x - b.mask.dx * b.scale, b.y - b.mask.dy * b.scale), both), id);
      }
    }

    // Effects swapped between drafts and finished renders.
    if (prevDraft !== this.fxDraft) {
      if (styledGroup) return everything;
      for (const [id, s] of snaps) if (styleIsActive(s.styles as never)) add(s.reach, id);
    }
    return { region: dirty, below, group, all: false };
  }

  /** The one layer whose move turns `a` into `b`, or null if it takes more than one. */
  private movedLayer(a: readonly number[], b: readonly number[]): number | null {
    if (a.length !== b.length) return null;
    let lo = 0;
    while (lo < a.length && a[lo] === b[lo]) lo++;
    if (lo === a.length) return null;
    let hi = a.length - 1;
    while (a[hi] === b[hi]) hi--;
    const span = hi - lo;
    if (sameIds(a, lo + 1, b, lo, span) && b[hi] === a[lo]) return a[lo]!;
    if (sameIds(a, lo, b, lo + 1, span) && b[lo] === a[hi]) return a[hi]!;
    return null;
  }

  private indexedDoc: DocState | null = null;
  private childIndex = new Map<number | null, Layer[]>();
  private indexedLayers = new Map<number,Layer>();
  private reachBounds = new Map<number, Rect | null | undefined>();
  private indexChildren(doc: DocState): void {
    this.indexedDoc = doc; this.childIndex.clear(); this.reachBounds.clear();this.indexedLayers.clear();
    this.groupStyleKeys.clear();this.asyncFx.retain(new Set(doc.layers.map(l=>l.id)));
    for (const l of doc.layers) {
      this.indexedLayers.set(l.id,l);
      const parent = l.parent ?? null, children = this.childIndex.get(parent);
      if (children) children.push(l); else this.childIndex.set(parent, [l]);
    }
  }
  private children(doc: DocState, parent: number | null): Layer[] {
    return this.indexedDoc === doc ? this.childIndex.get(parent) ?? [] : childrenOf(doc, parent);
  }
  private stylePixelKey(l:Layer):unknown[]{
    const key:unknown[]=[l.id,l.scale,l.maskEnabled,idOf(l.styles),this.epoch(),l.kind==='group'?0:contentRef(rasterRef(l)).id,maskRef(l)?contentRef(maskRef(l)!).id:0];
    for(const surface of [l.surface,l.maskSurface])for(const tile of surface?.tiles.values()??[])key.push(tile.id,!!tile.hot||tile.solid!==undefined);
    return key;
  }
  private styleInputKey(l:Layer):unknown[]{return [...this.stylePixelKey(l),l.x,l.y,l.opacity,l.blend,l.visible];}
  private groupStyleKey(id:number,depth=0):unknown[]{
    const cached=this.groupStyleKeys.get(id);if(cached)return cached;
    const key:unknown[]=[];if(depth>64)return key;
    for(const child of this.childIndex.get(id)??[]){key.push(...this.styleInputKey(child),child.visible,child.opacity,child.blend,child.x,child.y,child.parent,child.clip,child.passThrough,this.asyncFx.token(child.id),child.adjustment?JSON.stringify(child.adjustment):null);if(child.kind==='group')key.push(...this.groupStyleKey(child.id,depth+1));}
    this.groupStyleKeys.set(id,key);return key;
  }
  /** Undefined means unbounded (for example an unmasked pass-through adjustment). */
  private layerReach(l: Layer, overlay: StrokeOverlay | null, depth = 0): Rect | null | undefined {
    if (this.reachBounds.has(l.id)) return this.reachBounds.get(l.id);
    if (depth > 64) return undefined;
    let area: Rect | null | undefined = null;
    if (!l.visible || l.opacity <= 0) return null;
    if (l.kind === 'group') {
      for (const child of this.childIndex.get(l.id) ?? []) {
        const r = this.layerReach(child, overlay, depth + 1);
        if (r === undefined) { area = undefined; break; }
        area = union(area, r);
      }
    } else {
      let local = l.surface ? l.surface.bounds() : contentBounds(rasterRef(l));
      if (l.kind === 'adjustment') {
        if (!l.maskEnabled || !maskRef(l)) area = undefined;
        else {
          const mask = l.maskSurface ? l.maskSurface.bounds() : contentBounds(l.mask!);
          local = intersect(local, mask);
          if(overlay?.layerId===l.id&&overlay.target==='mask')local=l.surface?l.surface.bounds():contentBounds(rasterRef(l));
        }
      }
      if (area !== undefined && local) area = rect(l.x+local.x*l.scale,l.y+local.y*l.scale,local.w*l.scale,local.h*l.scale);
      if (area !== undefined && overlay?.layerId === l.id && overlay.target === 'pixels') {
        area = union(area,rect(l.x+(overlay.originX??0)*l.scale,l.y+(overlay.originY??0)*l.scale,overlay.buffer.width*l.scale,overlay.buffer.height*l.scale));
      }
    }
    if (area && styleIsActive(l.styles)) area = roundOut(area, Math.ceil(styleReach(l.styles) + 3));
    this.reachBounds.set(l.id, area);
    return area;
  }

  /** Whether a layer can paint anywhere in the region being drawn. */
  private reaches(l: Layer, overlay: StrokeOverlay | null): boolean {
    if (!this.region) return true;
    if (overlay && overlay.layerId === l.id) return true;
    if (!isPixelLayer(l)) {
      const reach = this.layerReach(l, overlay);
      return reach === undefined || intersects(reach, this.region);
    }
    const s = this.snaps.get(l.id);
    if (s) return intersects(s.reach, this.region);
    const reach = this.layerReach(l, overlay);
    return reach === undefined || intersects(reach, this.region);
  }

  private draw(doc: DocState, overlay: StrokeOverlay | null, region: Rect, plan: Plan, fast: boolean): void {
    const c = ctx2d(this.output);
    c.save();
    c.imageSmoothingQuality = this.displayScale !== null && this.displayScale < 1 ? 'low' : 'high';
    c.beginPath();
    c.rect(region.x, region.y, region.w, region.h);
    c.clip();
    if (plan.split > 0) {
      // Everything under the focus, as drawing it would leave the output.
      this.stats.belowRebuilt = this.below.ensure(region, (area) => {
        const b = ctx2d(this.below.canvas);
        b.save();
        b.imageSmoothingQuality = this.displayScale !== null && this.displayScale < 1 ? 'low' : 'high';
        b.beginPath();
        b.rect(area.x, area.y, area.w, area.h);
        b.clip();
        this.pass(area, () => {
          b.clearRect(area.x, area.y, area.w, area.h);
          b.fillStyle = doc.matte;
          b.fillRect(area.x, area.y, area.w, area.h);
          this.drawUnits(b, doc, overlay, 0, plan.split);
        });
        b.restore();
      });
      c.save();
      c.globalCompositeOperation = 'copy';
      c.drawImage(this.below.canvas, 0, 0);
      c.restore();
    } else {
      c.clearRect(region.x, region.y, region.w, region.h);
      c.fillStyle = doc.matte;
      c.fillRect(region.x, region.y, region.w, region.h);
    }
    const grouped = fast && plan.top < plan.count;
    this.pass(region, () => this.drawUnits(c, doc, overlay, plan.split, grouped ? plan.top : plan.count));
    if (grouped) {
      this.stats.groupRebuilt = this.group.ensure(region, (area) => {
        const g = ctx2d(this.group.canvas);
        g.save();
        g.imageSmoothingQuality = 'high';
        g.beginPath();
        g.rect(area.x, area.y, area.w, area.h);
        g.clip();
        g.clearRect(area.x, area.y, area.w, area.h);
        this.pass(area, () => this.drawUnits(g, doc, overlay, plan.top, plan.count));
        g.restore();
      });
      c.drawImage(this.group.canvas, 0, 0);
      this.approx = union(this.approx, region);
    }
    c.restore();
    // Forget the effects of layers that are gone, or a deleted layer's maps
    // would be held for the rest of the session.
    if (this.fx.size) {
      for (const id of this.fx.keys()) {
        if (!doc.layers.some((l) => l.id === id && styleIsActive(l.styles))) this.fx.delete(id);
      }
    }
  }

  /** Draw with `area` as the region, popping the buffer clips pushed meanwhile. */
  private pass(area: Rect, fn: () => void): void {
    this.region = area;
    try {
      fn();
    } finally {
      for (const b of this.clippedBuffers) ctx2d(b).restore();
      this.clippedBuffers.clear();
      this.region = null;
    }
  }

  /**
   * A document-sized buffer, `slot` of `depth`, reused across frames: cleared
   * and clipped to the region being redrawn, since nothing outside it is read.
   */
  private bufferOrigins = new WeakMap<HTMLCanvasElement, { x: number; y: number }>();

  private drawBuffer(c: CanvasRenderingContext2D, b: HTMLCanvasElement): void {
    const o = this.bufferOrigins.get(b) ?? { x: 0, y: 0 };
    c.drawImage(b, o.x, o.y);
  }

  private buffer(doc: DocState, depth: number, slot: number, full = false): HTMLCanvasElement {
    const i = depth * 4 + slot;
    let b = this.buffers[i];
    if (!b) { b = trackCanvas(typeof document==='undefined'?newReadableCanvas(1,1):newCanvas(1, 1), 'compositor'); this.buffers[i] = b; }
    const r = this.region ?? rect(0, 0, doc.width, doc.height);
    const small = flag('regionBuffers') && !full;
    const ox = small ? Math.floor(r.x / 64) * 64 : 0;
    const oy = small ? Math.floor(r.y / 64) * 64 : 0;
    const w = small ? Math.ceil((r.x + r.w - ox) / 64) * 64 : doc.width;
    const h = small ? Math.ceil((r.y + r.h - oy) / 64) * 64 : doc.height;
    if (resizeCanvas(b, w, h)) this.clippedBuffers.delete(b);
    this.bufferOrigins.set(b, { x: ox, y: oy });
    const g = ctx2d(b);
    // Pop the clip a previous use pushed this pass, then push this one.
    if (this.clippedBuffers.has(b)) g.restore();
    g.save();
    this.clippedBuffers.add(b);
    g.setTransform(1, 0, 0, 1, -ox, -oy);
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
    g.imageSmoothingQuality = this.displayScale !== null && this.displayScale < 1 ? 'low' : 'high';
    // The aligned padding must be transparent when this buffer is copied
    // into a parent with a larger clip (or reused for another clipping unit).
    g.clearRect(ox, oy, w, h);
    g.beginPath();
    g.rect(r.x, r.y, r.w, r.h);
    g.clip();
    g.clearRect(r.x, r.y, r.w, r.h);
    return b;
  }

  /** Top-level units `from` to `to` (see `Plan`), bottom first. */
  private drawUnits(c: CanvasRenderingContext2D, doc: DocState, overlay: StrokeOverlay | null, from: number, to: number): void {
    this.drawChildren(c, doc, null, overlay, 0, from, to);
  }

  /**
   * The layers inside `parent` (null: the top level), bottom first; at the
   * top level, only units `from` to `to`.
   *
   * A layer with clipped layers above it is drawn together with them as a
   * clipping group: the base at full strength in a buffer, each clipped layer
   * cut to the base's shape and blended onto it, then the whole drawn with the
   * base's opacity and blend — Photoshop's clipping mask, with its clipped
   * layers blending as a group. A clipped layer with no unclipped layer under
   * it in its group has nothing to clip to and draws normally; one whose base
   * is hidden is hidden with it.
   */
  private drawChildren(
    c: CanvasRenderingContext2D, doc: DocState, parent: number | null, overlay: StrokeOverlay | null, depth: number,
    from = 0, to = Infinity,
  ): void {
    const items = this.children(doc, parent);
    let base = false;
    let unit = -1;
    for (let i = 0; i < items.length; i++) {
      const l = items[i]!;
      if (l.clip && base) continue;
      if (!l.clip) base = true;
      unit++;
      if (unit < from) continue;
      if (unit >= to) break;
      const clipped: Layer[] = [];
      for (let j = i + 1; j < items.length && items[j]!.clip; j++) clipped.push(items[j]!);
      if (!l.visible || l.opacity <= 0) continue;
      // Nothing of it in the region being redrawn: skip it, and anything
      // clipped to it, which can only show where it does.
      if (!this.reaches(l, overlay)) continue;
      const shown = l.clip ? [] : clipped.filter((k) => k.visible && k.opacity > 0 && this.reaches(k, overlay));
      if (l.kind === 'adjustment') {
        this.drawAdjustment(c, doc, l, overlay, shown, depth + 1);
        continue;
      }
      if (!shown.length) {
        this.drawItem(c, doc, l, overlay, depth);
        continue;
      }
      const parentRegion = this.region, reach = this.layerReach(l, overlay);
      const unitRegion = reach === undefined ? parentRegion : intersect(parentRegion, reach && roundOut(reach, 2));
      if (!unitRegion) continue;
      this.region = unitRegion;
      try {
      const buf = this.buffer(doc, depth, 0);
      const bc = ctx2d(buf);
      this.drawItem(bc, doc, Object.assign(snapshotLayer(l), { opacity: 1, blend: 'source-over' as const }), overlay, depth + 1);
      const shape = this.buffer(doc, depth, 1);
      this.drawBuffer(ctx2d(shape), buf);
      for (const k of shown) {
        if (k.kind === 'adjustment') {
          this.drawAdjustment(bc, doc, k, overlay);
          continue;
        }
        const tmp = this.buffer(doc, depth, 2);
        const tc = ctx2d(tmp);
        this.drawItem(tc, doc, Object.assign(snapshotLayer(k), { opacity: 1, blend: 'source-over' as const }), overlay, depth + 1);
        tc.globalCompositeOperation = 'destination-in';
        this.drawBuffer(tc, shape);
        tc.globalCompositeOperation = 'source-over';
        bc.save();
        bc.globalAlpha = k.opacity;
        bc.globalCompositeOperation = k.blend;
        this.drawBuffer(bc, tmp);
        bc.restore();
      }
      c.save();
      c.globalAlpha = l.opacity;
      c.globalCompositeOperation = l.blend;
      this.drawBuffer(c, buf);
      c.restore();
      } finally { this.region = parentRegion; }
    }
  }

  /**
   * Cut a group's buffer (drawn in document coordinates) to the group's mask,
   * including a stroke being painted on that mask. The mask is first gathered
   * into one region-sized canvas: `destination-in` per tile would erase
   * everything outside each tile.
   */
  private applyGroupMask(g: CanvasRenderingContext2D, doc: DocState, l: Layer, overlay: StrokeOverlay | null): void {
    let r = intersect(this.region ?? rect(0, 0, doc.width, doc.height), rect(0, 0, doc.width, doc.height));
    const reach=this.layerReach(l,overlay);if(reach!==undefined)r=intersect(r,reach&&roundOut(reach,2));
    if (!r) return;
    const mask = newReadableCanvas(r.w, r.h), m = ctx2d(mask);
    if (l.maskSurface) {
      const area = intersect(rect(0, 0, l.maskSurface.width, l.maskSurface.height), rect((r.x - l.x) / l.scale, (r.y - l.y) / l.scale, r.w / l.scale, r.h / l.scale));
      if (area) l.maskSurface.draw(m, area, l.x + area.x * l.scale - r.x, l.y + area.y * l.scale - r.y, l.scale);
    } else if (l.mask) m.drawImage(l.mask, l.x - r.x, l.y - r.y, l.mask.width * l.scale, l.mask.height * l.scale);
    const active = overlay?.layerId === l.id ? overlay : null;
    if (active?.target === 'mask') {
      m.save(); m.globalAlpha = active.alpha; m.globalCompositeOperation = active.mode;
      m.drawImage(active.buffer, l.x + (active.originX ?? 0) * l.scale - r.x, l.y + (active.originY ?? 0) * l.scale - r.y, active.buffer.width * l.scale, active.buffer.height * l.scale);
      m.restore();
    }
    g.save(); g.globalCompositeOperation = 'destination-in'; g.drawImage(mask, r.x, r.y); g.restore();
  }

  /** One layer or group into `c`, with its own opacity and blend. */
  private drawItem(c: CanvasRenderingContext2D, doc: DocState, layer: Layer, overlay: StrokeOverlay | null, depth: number): void {
    if (layer.kind === 'adjustment') {
      this.drawAdjustment(c, doc, layer, overlay);
      return;
    }
    if (layer.kind === 'group') {
      const parentRegion=this.region,reach=this.layerReach(layer,overlay);
      if(parentRegion&&reach!==undefined){const clipped=intersect(parentRegion,reach&&roundOut(reach,2));if(!clipped)return;this.region=clipped;}
      try {
      const styled = styleIsActive(layer.styles), masked = groupMasked(layer);
      // The destination remains clipped to damage; effect input must retain
      // the complete group silhouette, including pixels outside that damage.
      if(styled)this.region=reach===undefined?rect(0,0,doc.width,doc.height):intersect(rect(0,0,doc.width,doc.height),reach&&roundOut(reach,2));
      // Pass Through at full opacity: the contents blend straight into what is
      // below, exactly as if the group were not there, at no cost.
      if (layer.passThrough !== false && layer.opacity >= 1 && !styled && !masked) {
        this.drawChildren(c, doc, layer.id, overlay, depth + 1);
        return;
      }
      const buf = this.buffer(doc, depth, 3, styled);
      this.drawChildren(ctx2d(buf), doc, layer.id, overlay, depth + 1);
      // A group mask hides the whole group's contents. (A masked pass-through group is
      // drawn isolated: its contents blend with each other, then with what is below.)
      if (masked) this.applyGroupMask(ctx2d(buf), doc, layer, overlay);
      if (styled) {
        // The assembled scratch canvas is reused by different groups. Its
        // identity alone cannot name its pixels. Compare the complete subtree
        // before reusing effects; unchanged groups need not recompute all FX
        // whenever a different layer is painted or a layer is added.
        const r=this.region,inputs:unknown[]=[doc.width,doc.height,r?.x,r?.y,r?.w,r?.h,this.displayScale,this.light.angle,this.light.altitude,...this.styleInputKey(layer),...this.groupStyleKey(layer.id)];
        if(overlay){let id:number|null=overlay.layerId;for(let n=0;id!==null&&n<64;n++){if(id===layer.id){inputs.push(contentRef(overlay.buffer).id,overlay.layerId,overlay.target,overlay.alpha,overlay.mode,overlay.originX,overlay.originY);break;}id=this.indexedLayers.get(id)?.parent??null;}}
        if(!sameKey(this.groupFxInputs.get(layer.id)??null,inputs))this.fx.delete(layer.id);
        this.groupFxInputs.set(layer.id,inputs);
        const reach = this.layerReach(layer, overlay);
        const known = reach === undefined ? rect(0,0,buf.width,buf.height) : intersect(reach, this.region ?? rect(0,0,doc.width,doc.height));
        markEmpty(buf); if (known) markDirty(buf, known);
        // Spreading a tiled group invokes its mask getter and allocates the
        // full document raster. This temporary styled body needs no source mask.
        const body = Object.defineProperties(snapshotLayer(layer), {
          canvas: { configurable: true, writable: true, value: buf },
          mask: { configurable: true, writable: true, value: null },
        });
        body.x = body.y = 0; body.scale = 1;
        this.drawStyled(c, body, buf, false);
        return;
      }
      c.save();
      c.globalAlpha = layer.opacity;
      c.globalCompositeOperation = layer.passThrough !== false ? 'source-over' : layer.blend;
      this.drawBuffer(c, buf);
      c.restore();
      return;
      }finally{this.region=parentRegion;}
    }
    const pv = this.pixelPreview;
    const l = pv && pv.layerId === layer.id ? { ...layer, canvas: pv.canvas } : layer;
    const active = overlay && overlay.layerId === l.id ? overlay : null;
    if (l.surface && !maskRef(l) && !active && !styleIsActive(l.styles) && !(pv && pv.layerId === l.id)) {
      const whole = rect(0, 0, l.surface.width, l.surface.height);
      const area = this.region ? intersect(whole, rect((this.region.x - l.x) / l.scale, (this.region.y - l.y) / l.scale, this.region.w / l.scale, this.region.h / l.scale)) : whole;
      if (area) { c.save(); c.globalAlpha = l.opacity; c.globalCompositeOperation = l.blend;
        l.surface.draw(c, area, l.x + area.x * l.scale, l.y + area.y * l.scale, l.scale); c.restore(); }
      return;
    }
    if (l.surface && !styleIsActive(l.styles) && (active || l.maskSurface)) {
      const viewport=this.region??rect(0,0,doc.width,doc.height),reach=this.layerReach(l,overlay);
      const r=reach===undefined?viewport:intersect(viewport,reach&&roundOut(reach,2));if(!r)return;
      const pixels = newReadableCanvas(r.w,r.h), p=ctx2d(pixels);
      const area = intersect(rect(0,0,l.surface.width,l.surface.height),rect((r.x-l.x)/l.scale,(r.y-l.y)/l.scale,r.w/l.scale,r.h/l.scale));
      if(area) l.surface.draw(p,area,l.x+area.x*l.scale-r.x,l.y+area.y*l.scale-r.y,l.scale);
      if(active?.target==='pixels'){p.save();p.globalAlpha=active.alpha;p.globalCompositeOperation=active.mode;p.drawImage(active.buffer,l.x+(active.originX??0)*l.scale-r.x,l.y+(active.originY??0)*l.scale-r.y,active.buffer.width*l.scale,active.buffer.height*l.scale);p.restore();}
      if(l.maskSurface && (l.maskEnabled||active?.target==='mask')){
        const mask=newReadableCanvas(r.w,r.h),m=ctx2d(mask);if(area)l.maskSurface.draw(m,area,l.x+area.x*l.scale-r.x,l.y+area.y*l.scale-r.y,l.scale);
        if(active?.target==='mask'){m.save();m.globalAlpha=active.alpha;m.globalCompositeOperation=active.mode;m.drawImage(active.buffer,l.x+(active.originX??0)*l.scale-r.x,l.y+(active.originY??0)*l.scale-r.y,active.buffer.width*l.scale,active.buffer.height*l.scale);m.restore();}
        p.globalCompositeOperation='destination-in';p.drawImage(mask,0,0);
      }
      c.save();c.globalAlpha=l.opacity;c.globalCompositeOperation=l.blend;c.drawImage(pixels,r.x,r.y);c.restore();return;
    }
    const source = this.resolve(l, active);
    if (styleIsActive(l.styles)) {
      this.drawStyled(c, l, source, active !== null);
      return;
    }
    c.save();
    c.globalAlpha = l.opacity;
    c.globalCompositeOperation = l.blend;
    const origin = this.resolvedOrigin.get(source) ?? { x: 0, y: 0 };
    const mip = this.displayScale !== null && flag('layerMips') && source === l.canvas && !active ? mipFor(source, l.scale) : { image: source };
    c.drawImage(mip.image, l.x + origin.x * l.scale, l.y + origin.y * l.scale, source.width * l.scale, source.height * l.scale);
    c.restore();
  }

  /**
   * Transform the backdrop, interpolate RGB by opacity × mask, retain its alpha.
   *
   * Only over the region being redrawn: every adjustment is a per-pixel
   * colour operation, so a region of it is exactly that region of the whole,
   * and reading the whole document back from the GPU per adjustment layer
   * per frame was the single largest cost of having one.
   */
  private adjustmentPixels = trackCanvas(newReadableCanvas(1, 1), 'compositor');
  private adjustmentMask = trackCanvas(newReadableCanvas(1, 1), 'compositor');
  private adjustmentCoverage = trackCanvas(newReadableCanvas(1, 1), 'compositor');

  /** Resolve only the source pixels needed by the current adjustment region. */
  private tiledAdjustmentCoverage(l: Layer, R: Rect, overlay: StrokeOverlay | null): HTMLCanvasElement {
    const width = l.surface?.width ?? l.canvas.width, height = l.surface?.height ?? l.canvas.height;
    const area = intersect(roundOut(rect((R.x-l.x)/l.scale, (R.y-l.y)/l.scale, R.w/l.scale, R.h/l.scale), 2), rect(0,0,width,height));
    const result = this.adjustmentCoverage;
    resizeCanvas(result, R.w, R.h); ctx2d(result).clearRect(0,0,R.w,R.h);
    if (!area) return result;
    const pixels = this.adjustmentPixels, mask = this.adjustmentMask;
    resizeCanvas(pixels, area.w, area.h); resizeCanvas(mask, area.w, area.h);
    const p = ctx2d(pixels), m = ctx2d(mask);
    p.clearRect(0,0,area.w,area.h); m.clearRect(0,0,area.w,area.h);
    if (l.surface) l.surface.draw(p, area, 0, 0, 1);
    else p.drawImage(l.canvas, -area.x, -area.y);
    if (l.maskSurface) l.maskSurface.draw(m, area, 0, 0, 1);
    else if (l.mask) m.drawImage(l.mask, -area.x, -area.y);
    if (overlay) {
      m.save(); m.globalAlpha=overlay.alpha; m.globalCompositeOperation=overlay.mode;
      m.drawImage(overlay.buffer, (overlay.originX??0)-area.x, (overlay.originY??0)-area.y); m.restore();
    }
    p.save(); p.globalCompositeOperation='destination-in'; p.drawImage(mask,0,0); p.restore();
    ctx2d(result).drawImage(pixels,l.x+area.x*l.scale-R.x,l.y+area.y*l.scale-R.y,area.w*l.scale,area.h*l.scale);
    return result;
  }

  private drawAdjustment(c: CanvasRenderingContext2D, doc: DocState, l: Layer, overlay: StrokeOverlay | null, clipped: Layer[] = [], depth = 0): void {
    const a = l.adjustment;
    const f = a && getFilter(a.filterId);
    if (!f || !a) return;
    let R = intersect(this.region ?? rect(0, 0, doc.width, doc.height), rect(0, 0, doc.width, doc.height));
    // Colour adjustments are pointwise. Outside their body/mask coverage the
    // interpolation weight is zero, so reading/filtering that backdrop is wasted.
    const coverage = this.layerReach(l, overlay);
    if (f.halo?.(a.values) === 0 && coverage !== undefined && overlay?.layerId !== l.id) R = intersect(R, coverage && roundOut(coverage, 2));
    if (!R) return;
    const origin = this.bufferOrigins.get(c.canvas as HTMLCanvasElement) ?? { x: 0, y: 0 };
    if (flag('glAdjust') && l.blend === 'source-over' && !clipped.length && overlay?.layerId !== l.id) {
      const source = newCanvas(R.w, R.h);
      ctx2d(source).drawImage(c.canvas, origin.x - R.x, origin.y - R.y);
      let mask: HTMLCanvasElement | null = null;
      if (maskRef(l) && l.maskEnabled && (l.surface || l.maskSurface)) {
        mask = this.tiledAdjustmentCoverage(l, R, null);
      } else if (l.mask && l.maskEnabled) {
        mask = newCanvas(R.w, R.h); const m = ctx2d(mask);
        m.drawImage(l.canvas, l.x - R.x, l.y - R.y, l.canvas.width * l.scale, l.canvas.height * l.scale);
        m.globalCompositeOperation = 'destination-in';
        m.drawImage(l.mask, l.x - R.x, l.y - R.y, l.mask.width * l.scale, l.mask.height * l.scale);
      }
      const result = glAdjust(source, mask, l.opacity, a, f);
      if (result) {
        c.save(); c.beginPath(); c.rect(R.x, R.y, R.w, R.h); c.clip(); c.globalAlpha = 1;
        c.globalCompositeOperation = 'copy'; c.drawImage(result, R.x, R.y); c.restore(); return;
      }
    }
    const before = c.getImageData(R.x - origin.x, R.y - origin.y, R.w, R.h);
    const source = newReadableCanvas(R.w, R.h);
    ctx2d(source).putImageData(before, 0, 0);
    const adjusted = f.apply(source, a.values);
    this.bufferOrigins.set(adjusted, { x: R.x, y: R.y });
    if (clipped.length) {
      const ac = ctx2d(adjusted);
      ac.save();
      ac.translate(-R.x, -R.y);
      for (const k of clipped) this.drawItem(ac, doc, k, overlay, depth);
      ac.restore();
    }
    let rgb = ctx2d(adjusted).getImageData(0, 0, R.w, R.h);
    if (l.blend !== 'source-over') {
      // Blend opaque RGB, independently from the backdrop's coverage.
      const opaque = new ImageData(new Uint8ClampedArray(before.data), R.w, R.h);
      for (let i = 3; i < opaque.data.length; i += 4) { opaque.data[i] = 255; rgb.data[i] = 255; }
      ctx2d(source).putImageData(opaque, 0, 0);
      ctx2d(adjusted).putImageData(rgb, 0, 0);
      ctx2d(source).globalCompositeOperation = l.blend;
      ctx2d(source).drawImage(adjusted, 0, 0);
      rgb = ctx2d(source).getImageData(0, 0, R.w, R.h);
    }
    let mask: Uint8ClampedArray | null = null;
    const active = overlay?.layerId === l.id && overlay.target === 'mask' ? overlay : null;
    if ((maskRef(l) && l.maskEnabled) || active) {
      if (l.surface || l.maskSurface) {
        mask = ctx2d(this.tiledAdjustmentCoverage(l, R, active)).getImageData(0,0,R.w,R.h).data;
      } else {
      const m = newCanvas(R.w, R.h);
      const mc = ctx2d(m);
      mc.translate(-R.x, -R.y);
      if (!active && l.mask && l.scale === 1 && Number.isInteger(l.x) && Number.isInteger(l.y)) {
        // Unscaled, on the pixel grid, no stroke: the body cut by the mask,
        // built for the region only. The same two 1:1 draws `resolve` makes,
        // without first doing them over the whole layer every frame.
        mc.drawImage(l.canvas, l.x, l.y);
        mc.globalCompositeOperation = 'destination-in';
        mc.drawImage(l.mask, l.x, l.y);
      } else {
        const resolved = this.resolve(l, active);
        // resolve multiplies the mask by layer pixels; the virtual body is opaque.
        const origin = this.resolvedOrigin.get(resolved) ?? { x: 0, y: 0 };
        mc.drawImage(resolved, l.x + origin.x * l.scale, l.y + origin.y * l.scale, resolved.width * l.scale, resolved.height * l.scale);
      }
      mask = mc.getImageData(0, 0, R.w, R.h).data;
      }
    }
    for (let i = 0; i < before.data.length; i += 4) {
      const k = l.opacity * (mask ? mask[i + 3]! / 255 : 1);
      for (let ch = 0; ch < 3; ch++) before.data[i + ch] += (rgb.data[i + ch]! - before.data[i + ch]!) * k;
    }
    c.putImageData(before, R.x - origin.x, R.y - origin.y);
  }

  /**
   * Draw one layer with its style into `c`: the effects under it against the
   * backdrop, the body with the layer's blend and opacity, then whatever part
   * of an outer bevel lies outside the shape.
   *
   * `pixels` is the layer's resolved look (mask applied, live stroke in).
   */
  drawStyled(c: CanvasRenderingContext2D, l: Layer, pixels: HTMLCanvasElement, live: boolean): void {
    let styled:StyledLayer|null;
    if(this.asyncStyles&&this.asyncFx.available&&l.styles){
      const r=this.region,key=[...this.stylePixelKey(l),this.light.angle,this.light.altitude,live?this.frameNumber:0];
      if(l.kind==='group')key.push(...this.styleInputKey(this.indexedLayers.get(l.id)??l),this.indexedDoc?.width,this.indexedDoc?.height,r?.x,r?.y,r?.w,r?.h,...this.groupStyleKey(l.id));
      const pad=styleReach(l.styles)+3,limit=this.fxDraft?Math.max(64,Math.min(DRAFT_FX_PIXELS,(pixels.width*l.scale+2*pad)*(pixels.height*l.scale+2*pad))):Infinity;
      const result=this.asyncFx.get(l.id,key,pixels,l.styles,l.scale,limit,this.light);
      if(result.pending){c.save();c.globalAlpha=l.opacity*l.styles.fillOpacity;c.globalCompositeOperation=l.blend;c.drawImage(pixels,l.x,l.y,pixels.width*l.scale,pixels.height*l.scale);c.restore();return;}
      styled=result.result;
    }else styled = this.styled(l, pixels, live);
    if (!styled || !l.styles) return;
    const s = l.scale * styled.res;
    const X = l.x + styled.ox * s;
    const Y = l.y + styled.oy * s;
    const draw = (fx: FxDraw, W: number, H: number): void => {
      c.save();
      c.globalAlpha = l.opacity * fx.alpha;
      c.globalCompositeOperation = fx.blend;
      c.drawImage(fx.canvas, X, Y, W, H);
      c.restore();
    };
    const W = styled.width * s;
    const H = styled.height * s;
    for (const fx of styled.below) draw(fx, W, H);
    // The body is always full resolution, whatever the effects were drawn at.
    const body = bodySize(styled);
    const reduced = this.displayScale !== null && this.displayScale < 1 && styled.res > 1;
    resizeCanvas(this.bodyScratch, reduced ? styled.width : body.w, reduced ? styled.height : body.h);
    assembleBody(this.bodyScratch, pixels, styled, l.styles.fillOpacity, reduced ? 1/styled.res : 1);
    draw({ canvas: this.bodyScratch, blend: l.blend, alpha: 1 }, body.w * l.scale, body.h * l.scale);
    for (const fx of styled.above) draw(fx, W, H);
  }

  /** The layer's styled frame, computed or cached, without drawing it. */
  peek(l: Layer, pixels: HTMLCanvasElement): StyledLayer | null {
    return styleIsActive(l.styles) ? this.styled(l, pixels, false) : null;
  }

  private styled(l: Layer, pixels: HTMLCanvasElement, live: boolean): StyledLayer | null {
    this.fxUsed.set(l.id, this.frameNumber);
    const e = this.fx.get(l.id);
    const epoch = this.epoch();
    const light = this.light;
    const draft = live || this.fxDraft;
    const same = e !== undefined && e.styles === l.styles && e.scale === l.scale
      && e.light.angle === light.angle && e.light.altitude === light.altitude;
    const inputs = same && !e.live && e.canvas === l.canvas && e.mask === l.mask && e.maskEnabled === l.maskEnabled && e.epoch === epoch;
    // A final result serves anything; a draft serves the drafts after it
    // while nothing it was made from changes (another layer being dragged).
    if (!live && inputs && (e.final || draft)) return e.result;
    // Mid-stroke and too slow to keep up: show the stroke through the effects
    // computed before it.
    if (live && same && e.result && e.ms > LIVE_FX_BUDGET_MS) return e.result;

    // A draft gets the frame size its style can render in the target time,
    // from this layer's running cost per pixel (an average, so one quick
    // frame does not send the next one back to full size).
    const cost = this.fxCost.get(l.id);
    const adaptive = cost === undefined ? DRAFT_FX_PIXELS
      : Math.max(MIN_DRAFT_FX_PIXELS, Math.min(DRAFT_FX_PIXELS, DRAFT_FX_TARGET_MS / cost));
    // Zoomed-out previews need one effect sample per displayed pixel, rather
    // than a full source-resolution distance/blur map for each small layer.
    const pad = styleReach(l.styles!) + 3;
    const screen = this.displayScale !== null && this.displayScale < 1
      ? Math.max(64, (pixels.width*l.scale+2*pad)*(pixels.height*l.scale+2*pad)) : Infinity;
    const limit = draft ? Math.min(adaptive, screen) : Infinity;
    const t = performance.now();
    const result = renderStyle(pixels, l.styles!, l.scale, limit, light);
    if (result) for (const fx of [...result.below, ...result.inner, ...result.above]) trackCanvas(fx.canvas, 'fx');
    const ms = performance.now() - t;
    const work = result ? result.width * result.height : 0;
    if (work > 0) {
      const per = ms / work;
      this.fxCost.set(l.id, cost === undefined ? per : cost * 0.6 + per * 0.4);
    }
    this.fx.set(l.id, {
      canvas: l.canvas,
      mask: l.mask,
      maskEnabled: l.maskEnabled,
      styles: l.styles,
      scale: l.scale,
      light,
      epoch,
      live,
      final: !live && (!draft || result === null || result.res <= 1),
      result,
      ms,
    });
    return result;
  }

  private resolvedOrigin = new WeakMap<HTMLCanvasElement, { x: number; y: number }>();

  private resolveRegion(l: Layer, overlay: StrokeOverlay | null): HTMLCanvasElement | null {
    if (!this.region || styleIsActive(l.styles) || !flag('resolveRegion')) return null;
    const r = intersect(roundOut(rect((this.region.x - l.x) / l.scale - 2, (this.region.y - l.y) / l.scale - 2,
      this.region.w / l.scale + 4, this.region.h / l.scale + 4)), rect(0, 0, l.canvas.width, l.canvas.height));
    if (!r) return null;
    resizeCanvas(this.pixelScratch, r.w, r.h);
    const p = ctx2d(this.pixelScratch);
    p.save(); p.globalCompositeOperation = 'copy'; p.drawImage(l.canvas, -r.x, -r.y); p.restore();
    if (overlay?.target === 'pixels') {
      p.save(); p.globalAlpha = overlay.alpha; p.globalCompositeOperation = overlay.mode;
      p.drawImage(overlay.buffer, (overlay.originX ?? 0) - r.x, (overlay.originY ?? 0) - r.y); p.restore();
    }
    if (l.mask && (l.maskEnabled || overlay?.target === 'mask')) {
      resizeCanvas(this.maskScratch, r.w, r.h);
      const m = ctx2d(this.maskScratch);
      m.save(); m.globalCompositeOperation = 'copy'; m.drawImage(l.mask, -r.x, -r.y); m.restore();
      if (overlay?.target === 'mask') {
        m.save(); m.globalAlpha = overlay.alpha; m.globalCompositeOperation = overlay.mode;
        m.drawImage(overlay.buffer, (overlay.originX ?? 0) - r.x, (overlay.originY ?? 0) - r.y); m.restore();
      }
      p.save(); p.globalCompositeOperation = 'destination-in'; p.drawImage(this.maskScratch, 0, 0); p.restore();
    }
    this.resolvedOrigin.set(this.pixelScratch, r);
    return this.pixelScratch;
  }

  /** The layer's final pixels: its own, plus any live stroke, minus its mask. */
  private resolve(l: Layer, overlay: StrokeOverlay | null): HTMLCanvasElement {
    const regional = !l.surface && (overlay || (l.mask && l.maskEnabled)) && this.resolveRegion(l, overlay);
    if (regional) return regional;
    this.resolvedOrigin.delete(this.pixelScratch);
    this.resolvedOrigin.delete(this.maskedScratch);
    if (l.surface && !styleIsActive(l.styles)) {
      const full = rect(0,0,l.surface.width,l.surface.height);
      const area = this.region ? intersect(full, roundOut(rect((this.region.x-l.x)/l.scale,(this.region.y-l.y)/l.scale,this.region.w/l.scale,this.region.h/l.scale),2)) : full;
      if (area) {
        const pixels = l.surface.materialize(area), p = ctx2d(pixels);
        if (overlay?.target==='pixels') { p.save();p.globalAlpha=overlay.alpha;p.globalCompositeOperation=overlay.mode;p.drawImage(overlay.buffer,(overlay.originX??0)-area.x,(overlay.originY??0)-area.y);p.restore(); }
        if (l.maskSurface && (l.maskEnabled || overlay?.target==='mask')) {
          const mask = l.maskSurface.materialize(area), m=ctx2d(mask);
          if(overlay?.target==='mask'){m.save();m.globalAlpha=overlay.alpha;m.globalCompositeOperation=overlay.mode;m.drawImage(overlay.buffer,(overlay.originX??0)-area.x,(overlay.originY??0)-area.y);m.restore();}
          p.save();p.globalCompositeOperation='destination-in';p.drawImage(mask,0,0);p.restore();
        }
        this.resolvedOrigin.set(pixels,area);return pixels;
      }
    }
    const paintingPixels = overlay?.target === 'pixels';
    const paintingMask = overlay?.target === 'mask';
    const hasMask = Boolean(l.mask) && l.maskEnabled;

    if (!overlay && !hasMask) return l.canvas;

    // Start from the layer's pixels, adding a live pixel stroke if there is one.
    let pixels: HTMLCanvasElement = l.canvas;
    if (paintingPixels) {
      resizeCanvas(this.pixelScratch, Math.max(l.canvas.width, overlay!.buffer.width), Math.max(l.canvas.height, overlay!.buffer.height));
      const p = ctx2d(this.pixelScratch);
      p.clearRect(0, 0, this.pixelScratch.width, this.pixelScratch.height);
      p.drawImage(l.canvas, 0, 0);
      p.save();
      p.globalAlpha = overlay!.alpha;
      p.globalCompositeOperation = overlay!.mode;
      p.drawImage(overlay!.buffer, overlay!.originX ?? 0, overlay!.originY ?? 0);
      p.restore();
      pixels = this.pixelScratch;
    }

    if (!hasMask && !paintingMask) return pixels;

    // Then the mask, again including any live stroke aimed at it.
    let mask: HTMLCanvasElement | null = l.maskEnabled ? l.mask : null;
    if (paintingMask && l.mask) {
      resizeCanvas(this.maskScratch, Math.max(l.mask.width, overlay!.buffer.width), Math.max(l.mask.height, overlay!.buffer.height));
      const m = ctx2d(this.maskScratch);
      m.clearRect(0, 0, this.maskScratch.width, this.maskScratch.height);
      m.drawImage(l.mask, 0, 0);
      m.save();
      m.globalAlpha = overlay!.alpha;
      m.globalCompositeOperation = overlay!.mode;
      m.drawImage(overlay!.buffer, overlay!.originX ?? 0, overlay!.originY ?? 0);
      m.restore();
      mask = this.maskScratch;
    }
    if (!mask) return pixels;

    // `pixels` may already be pixelScratch, so the masked result needs a
    // surface of its own rather than compositing over the one we read from.
    // The caller draws it before resolving the next layer, so one reused
    // scratch is enough and saves a full allocation per masked layer per frame.
    resizeCanvas(this.maskedScratch, pixels.width, pixels.height);
    const o = ctx2d(this.maskedScratch);
    o.clearRect(0, 0, this.maskedScratch.width, this.maskedScratch.height);
    o.globalCompositeOperation = 'source-over';
    o.drawImage(pixels, 0, 0);
    o.globalCompositeOperation = 'destination-in';
    o.drawImage(mask, 0, 0);
    return this.maskedScratch;
  }
}

/** Document space to a layer's own pixel space. */
export function toLayerSpace(p: { x: number; y: number }, l: Layer): { x: number; y: number } {
  return { x: (p.x - l.x) / l.scale, y: (p.y - l.y) / l.scale };
}
