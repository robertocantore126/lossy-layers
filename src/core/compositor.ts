import { boundsOf, uprightBox, drawPlaced, docToLayer, layerToDoc, matrixOf, maxScaleOf, placementOf, regionToLayer, rotationOf, scaleXOf, scaleYOf } from './transform';
import { GPUCompositor } from '../gpu/compositor';
import { rasterRef, maskRef, snapshotLayer } from './tiles/layer';
import { tileReadyRevision, notifyTiles, TiledSurface } from './tiles/surface';
import { mipFor, mipVersion } from './mips';
import { glAdjust } from './glAdjust';
import { fxBudget, tileBudget } from './budget';
import { canvasBytes } from './memory';
import { flag, flagNumber } from './flags';
import { trackCanvas } from './memory';
import type { DocState, Layer, StrokeOverlay } from './types';
import { changeBetween, contentBounds, contentRef, ctx2d, docCanvas, newCanvas, newReadableCanvas, resizeCanvas, markEmpty, markDirty, type ContentRef } from './canvas';
import { admitsEngine, admitsWorker, type ViewFrame, type ViewRoute } from './admission';
import { assembleBody, bodySize, exactBounds, renderStyle, styleBandExact, styleReach, styleUsesBox, type Bounds, type FxDraw, type StyledLayer } from '../effects/render';
import { contains, intersect, intersects, rect, roundOut, union, type Rect } from './rect';
import { DEFAULT_LIGHT, scaleStyle, styleIsActive, styleItems, styleScaleOf, type GlobalLight, type LayerStyle } from '../effects/style';
import { breathe } from './tiles/ops';
import { childrenIndex, childrenOf, groupMasked, isShown } from './layerTree';
import { getFilter } from '../filters/registry';
import { tracer } from './trace';
import { reportRedraw } from './redraws';
import {AsyncStyleCache} from '../effects/asyncStyle';
import {ViewWorkerClient,viewWorkerAvailable} from './viewWorker';
import {GPUEngineClient,engineWorkerAvailable} from '../gpu/engineClient';
import type {EngineTransformBox} from '../gpu/transformOverlay';
import type { Tile } from './tiles/surface';
import { ensureHot, pinTile, warmTileReaders } from './tiles/residency';
import {currentDragSession,draggedDoc,noteEngineFrame} from './layerDrag';
import {layerKey,layerKeyAt,type LayerIds} from './layerKey';
import {docToken,layerRev,refreshRevisions,revisionSerials} from './revisions';
import {gpuRefusals} from '../gpu/compositor';
import {buildPlan, isPixelLayer, type Plan} from './compositorPlan';
import { renderTextToCanvas } from './text';
import { fontsVersion } from './fontEngine';
import { arrowsRenderKey, renderArrowsLayerCanvas } from './arrows';

const ARROWS_LAYER_ID = -999999;
import type { TextData } from './types';

/**
 * Within this of 100% the layer's own raster is drawn. The scale is otherwise
 * used exactly: rounded (to share stand-ins between nearby zooms) its texels
 * stopped lining up with screen pixels and the text went soft again.
 */
const CRISP_EPSILON = 1 / 512;
/** A stand-in never exceeds this many pixels: past it, the layer's own raster is drawn. */
const CRISP_MAX_PIXELS = 16 * 1024 * 1024;
/** The last stand-in per text object: re-made when the text, the scale or the sub-pixel shift changes. */
const crispCache = new WeakMap<TextData, { scaleX: number; scaleY: number; fx: number; fy: number; fonts: number; canvas: HTMLCanvasElement }>();
/** Sub-pixel shifts are kept to sixteenths: finer than that changes nothing on screen. */
const CRISP_SUBPIXEL = 16;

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
  if (a === b) return true;
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function structuralLayers(key: readonly unknown[]): Map<number, unknown[]> {
  const layers = new Map<number, unknown[]>();
  // After the header dirtyRegion() puts first: width, height, matte, untargeted.
  for (let i = 4; i < key.length;) {
    // Must match the `layerKey` dirtyRegion() builds for each kind.
    const length = key[i + 1] === 'group' || key[i + 1] === 'adjustment' ? 18 : 4;
    layers.set(key[i] as number, key.slice(i, i + length));
    i += length;
  }
  return layers;
}

/**
 * The layer as a filter preview shows it. A downscaled preview (`scale` < 1)
 * stands in as a plain canvas layer drawn enlarged; it is built from property
 * descriptors because spreading a tiled layer would run its `canvas` getter
 * and materialize the whole layer.
 */
function previewLayer(layer: Layer, pv: { canvas: HTMLCanvasElement; scale?: number; scaleX?: number; scaleY?: number; replace?: boolean; dropSurface?: boolean }): Layer {
  const scX = pv.scaleX ?? pv.scale ?? 1;
  const scY = pv.scaleY ?? pv.scale ?? 1;
  const scaled = scX !== 1 || scY !== 1;
  return Object.defineProperties(snapshotLayer(layer), {
    canvas: { value: pv.canvas, configurable: true, enumerable: true, writable: true },
    // A picture that replaces the layer outright (a warp, with its own size
    // and place): the tiles are the pixels from before, and drawing them at
    // the preview's place showed the unwarped layer shifted.
    ...(pv.replace ? {
      surface: { value: undefined, configurable: true, enumerable: true, writable: true },
      maskSurface: { value: undefined, configurable: true, enumerable: true, writable: true },
      mask: { value: null, configurable: true, enumerable: true, writable: true },
    } : {}),
    // A downscaled preview (or an explicitly dropped surface) stands in for
    // the tiles; a full-size one keeps them, as the spread this replaced did.
    ...(!pv.replace && (scaled || pv.dropSurface) ? {
      surface: { value: undefined, configurable: true, enumerable: true, writable: true },
    } : {}),
    ...(scaled ? {
      scaleX: { value: scaleXOf(layer) / scX, configurable: true, enumerable: true, writable: true },
      scaleY: { value: scaleYOf(layer) / scY, configurable: true, enumerable: true, writable: true },
    } : {}),
  });
}

/** A pixel layer as one frame drew it, for finding what the next frame must redraw. */
interface Snap {
  tiles: Map<number, number> | null;
  tileCols: number;
  /** The same for the mask's tiles. */
  maskTiles: Map<number, number> | null;
  maskCols: number;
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
  scaleX: number;
  scaleY: number;
  rotation: number;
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
const stylePatterned = (s: LayerStyle): boolean => s.effectsVisible && styleItems(s).some((e) => e.enabled && (e.kind === 'patternOverlay' || (e.kind === 'stroke' && e.paint.type === 'pattern')));
/**
 * Effect samples per view pixel (by area) when a settled zoomed-out frame
 * computes a style. At one sample, distance-based edges (strokes, bevels)
 * step and fine pattern fills alias into moiré; computing them finer and
 * letting the frame be drawn down averages them as the full-size picture
 * would. Patterns need the most: a dot screen at an eighth of its size has
 * nothing left to show but its average.
 */
const FX_OVERSAMPLE = 4;
const FX_OVERSAMPLE_PATTERN = 16;

/** Cache granularity. Small enough that a brush dab revalidates little. */
const TILE = 64;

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
/** Every effect computation in this thread, by any compositor: what a worker reports per job. */
let styleRenderCount=0;
export function styleRenderTotal():number{return styleRenderCount;}

export class Compositor {
  readonly output: HTMLCanvasElement = trackCanvas(typeof document==='undefined'?newReadableCanvas(1,1):newCanvas(1, 1), 'compositor');
  private pixelScratch: HTMLCanvasElement = trackCanvas(newReadableCanvas(1, 1), 'compositor');
  private maskScratch: HTMLCanvasElement = trackCanvas(newReadableCanvas(1, 1), 'compositor');
  private maskedScratch: HTMLCanvasElement = trackCanvas(newReadableCanvas(1, 1), 'compositor');
  private bodyScratch: HTMLCanvasElement = trackCanvas(newReadableCanvas(1, 1), 'compositor');
  private groupSourceLayers=new Map<number,Layer>();private groupSourceChildren=new Map<number,Layer[]>();
  private groupResults = new Map<string,{key:unknown[];planes:{canvas:HTMLCanvasElement;mips:HTMLCanvasElement[];x:number;y:number;w:number;h:number;alpha:number;blend:GlobalCompositeOperation|null}[];area:Rect;scale:number;bytes:number;used:number}>();
  private groupRenderer:Compositor|null=null;private groupResultBytes=0;private groupResultUse=0;private styleRenders=0;
  /**
   * A few results per layer, most recent first, one per scale. Tiles of
   * neighbouring pyramid levels interleave on one worker; a single slot per
   * layer made every level change recompute every effect under the tile.
   */
  private fx = new Map<number, FxEntry[]>();
  /** Set on a renderer that composes many partial documents (group results):
   * a layer missing from one of them is not gone, so its effects stay. */
  private keepAbsentFx = false;
  private fxUsed = new Map<number, number>();
  private frameNumber = 0;
  purgeFx(): void { this.regionGeneration++; this.groupRenderer?.purgeFx(); this.groupResults.clear();this.groupResultBytes=0;this.groupBounds.clear(); this.viewRenderer?.purgeFx();for(const cell of this.cells.values())if(cell!==this.viewRenderer)cell.purgeFx(); this.foregroundRenderer?.purgeFx(); this.workerView?.purge(); this.engine?.purge(); this.regionWorker?.purge(); this.workerScene=null;this.workerSceneSource=null;this.groupFxInputs.clear();this.previousGroupReach.clear(); this.asyncFx.purge(); this.fx.clear(); this.uprights.clear(); this.fxCost.clear(); this.fxUsed.clear(); this.drawnFrom = null; this.prevStructure = null; }
  private asyncStyles = false;
  private workerView:ViewWorkerClient|null=null;
  /** The GPU engine view (flag gpuEngine); null until first asked for. */
  engine:GPUEngineClient|null=null;
  engineActive=false;
  /** Shows or hides the engine's frame over the view canvas; set by the app. */
  onEngineFrame:((bitmap:ImageBitmap|null,view:{rect:Rect;scale:number}|null,size?:{w:number;h:number})=>void)|null=null;
  /** 8.1: Acquires/releases a direct OffscreenCanvas for the GPU engine worker. */
  acquireDirectEngineCanvas:(()=>OffscreenCanvas|null)|null=null;
  releaseDirectEngineCanvas:(()=>void)|null=null;
  wantsEngineBitmap:(()=>boolean)|null=null;
  private engineSupport:{key:unknown[];reason:string|null;by:{id:number;name:string;reason:string}[]}|null=null;
  /** The path the last interactive frame took, and the document it was chosen for. */
  private route:ViewRoute='sync';
  private routeDoc:DocState|null=null;
  /**
   * Why the last interactive frame did not go to the GPU engine (null: it
   * did), in words for the status bar: a refusal that only a trace used to
   * show, so a document could sit on the CPU for a session unnoticed.
   */
  engineWhy:string|null=null;
  /** The path the last interactive frame took, and why the engine did not take it. */
  viewRoute():{route:ViewRoute;why:string|null}{return {route:this.route,why:this.route==='engine'?null:this.engineWhy};}
  private engineClient():GPUEngineClient{
    return this.engine??=new GPUEngineClient(
      ()=>globalThis.dispatchEvent(new Event('lossy-view-ready')),
      (bitmap,view,size)=>{if(this.onEngineFrame&&(this.engineActive||!view))this.onEngineFrame(bitmap,view,size);else bitmap?.close();this.liftOnEngineFrame();},
      ()=>this.acquireDirectEngineCanvas?.()??null,
      ()=>this.releaseDirectEngineCanvas?.(),
      ()=>this.wantsEngineBitmap?.()??false,
    );
  }
  /** Start the GPU engine before a document needs it (app start). */
  warmEngine():void{if(flag('gpuEngine')&&engineWorkerAvailable()){this.engineClient().warm();warmTileReaders();}}
  /** Whether this frame goes to the GPU engine: large documents its shaders cover. */
  private engineFor(doc:DocState,key:unknown[],view:ViewFrame):GPUEngineClient|null{
    if(!flag('gpuEngine')){this.engineWhy='GPU engine off';return null;}
    if(!engineWorkerAvailable()){this.engineWhy='GPU engine unavailable here';return null;}
    if(!admitsEngine(doc,view)){this.engineWhy='document below the GPU engine size';return null;}
    // A frame still in flight when the view left the engine (a zoom from Fit
    // to 50% hands it to the worker) put the engine's canvas back over the
    // worker's view, with the picture from before the edit: the layer just
    // transformed vanished there until the next engine frame, possibly never.
    const engine=this.engineClient();
    if(!engine.available){this.engineWhy='GPU engine failed, retrying';return null;}
    // Refusing every frame: the CPU draws for a while (see GPUEngineClient.defer).
    const falling=engine.falling;if(falling){this.engineWhy=falling;return null;}
    if(!this.engineSupport||this.engineSupport.key.length!==key.length||this.engineSupport.key.some((v,i)=>v!==key[i])){const by=gpuRefusals(doc,false,4);this.engineSupport={key,reason:by[0]?.reason??null,by};}
    const why=this.engineSupport.reason??engine.unsupported;
    // Which layer: "GPU refused: pass-through-opacity" on a 4,000 layer
    // document sends the reader hunting. The engine's own refusal names it too.
    const by=this.engineSupport.by[0]??engine.unsupportedBy[0];
    this.engineWhy=why?(by?`GPU refused: ${why} (${by.name})`:`GPU refused: ${why}`):null;
    return why?null:engine;
  }
  private workerScene:DocState|null=null;
  private workerSceneSource:DocState|null=null;
  /**
   * Layers a gesture changes (a drag moving them, a stroke painting one),
   * drawn on this thread over a worker frame rendered once without them.
   *
   * Every pointer move otherwise asks the worker for the whole scene again,
   * so on a large document the layer follows the pointer at the speed of a
   * complete composition. While `active` the backdrop holds hidden copies
   * frozen at the start of the gesture, so its key does not change as the
   * layer moves or the stroke grows. Approximate: the lifted layers are
   * composed on their own over the backdrop; groups holding them and layers
   * above them are not applied. Nothing is lifted until the backdrop has
   * arrived (`ready`), so the old frame is never drawn under a second copy.
   * Once the gesture ends (`active` false) the last lifted picture stays
   * until the worker delivers the exact frame, then the lift is dropped.
   */
  private lift:{doc:DocState;active:boolean;ready:boolean;spans:{from?:number;to?:number}[];ids:Set<number>;hidden:Map<Layer,Layer>;draw:Layer[];roots:[Layer,Layer][];blend:GlobalCompositeOperation;shown:{rect:Rect;scale:number}|null}|null=null;
  private liftRenderer:Compositor|null=null;
  private liftTarget:HTMLCanvasElement|null=null;
  liftLayers(doc:DocState,layers:readonly Layer[]|null,overEngine=false):void{
    if(!layers){if(this.lift)this.lift.active=false;return;}
    // The route that composed the previous frame for this document is the one
    // that will take the next: lifting is only useful when that is the worker.
    // A fixed layer count both skipped 100 MP pictures with six layers (the
    // case admission.ts exists for) and built snapshots a synchronous frame
    // never reads.
    // The engine lifts too, when asked (`overEngine`): its graph moves a layer
    // cheaply, but a transform preview is new pixels on every pointer move,
    // and each frame of the engine waits on the GPU — 16 frames for 40 moves.
    // Lifted, the engine keeps one backdrop and the layer is drawn over it here.
    const engine=overEngine&&this.route==='engine'&&this.engineActive;
    if(this.routeDoc!==doc||this.pixelPreview||!engine&&(this.route!=='worker'||!flag('styleWorkers')||!viewWorkerAvailable())){this.dropLift();return;}
    const set=new Set<Layer>(layers),byId=new Map(doc.layers.map(l=>[l.id,l]));
    const up=(l:Layer)=>l.parent!=null?byId.get(l.parent):undefined;
    const inside=(l:Layer):boolean=>{for(let p=up(l);p;p=up(p))if(set.has(p))return true;return false;};
    for(const l of doc.layers)if(!set.has(l)&&inside(l))set.add(l);
    // The lifted picture is drawn over the whole backdrop, so a stroke on a
    // covered layer showed on top of what covers it and dropped back under it
    // on release (flicker). The few visible layers above that reach its area
    // are lifted with it: hidden from the backdrop and drawn after it, in
    // order. Past a handful, or with an adjustment above, nothing is lifted:
    // composing them here every frame would cost what the worker saves, and
    // an approximate lift showed the layer in other colours and shapes until
    // release (the adjustments above it were missing).
    {
      const reachOf=(l:Layer):Rect|null=>{const w=l.surface?.width??l.canvas.width,h=l.surface?.height??l.canvas.height,pad=styleIsActive(l.styles)?styleReach(l.styles!):0;return roundOut(boundsOf(placementOf(l),0,0,w,h),pad);};
      let area:Rect|null=null,top=-1;
      doc.layers.forEach((l,i)=>{if(!set.has(l)||l.kind==='group')return;top=Math.max(top,i);area=union(area,reachOf(l));});
      const above:Layer[]=[];let exact=!!area;
      for(let i=top+1;exact&&i<doc.layers.length;i++){
        const l=doc.layers[i]!;if(set.has(l)||l.kind==='group'||!isShown(doc,l)||l.opacity<=0)continue;
        if(l.kind==='adjustment'){exact=false;break;}
        if(intersects(reachOf(l)!,area!))above.push(l);
        if(above.length>24)exact=false;
      }
      if(area&&!exact){this.dropLift();return;}
      for(const l of above)set.add(l);
    }
    // A clipped layer takes its base along, so it stays clipped; a base takes
    // every layer clipped to it; a group carries its contents.
    let base=new Map<number|null,Layer>();
    for(const l of doc.layers){const key=l.parent??null;if(!l.clip)base.set(key,l);else if(set.has(l)){const b=base.get(key);if(b)set.add(b);}}
    base=new Map();
    for(const l of doc.layers){const key=l.parent??null;if(!l.clip)base.set(key,l);else{const b=base.get(key);if(b&&set.has(b))set.add(l);}}
    for(const l of doc.layers)if(!set.has(l)&&inside(l))set.add(l);
    const hidden=new Map<Layer,Layer>(),draw:Layer[]=[],roots:[Layer,Layer][]=[];
    const rootOf=(l:Layer):Layer=>{let r=l;for(let p=up(r);p&&set.has(p);p=up(p))r=p;return r;};
    for(const l of doc.layers){
      if(!set.has(l))continue;
      hidden.set(l,Object.assign(snapshotLayer(l),{visible:false}));
      // A lifted root draws without the groups holding it, unless one hides it.
      if(!isShown(doc,rootOf(l)))continue;
      if(inside(l)){draw.push(l);continue;}
      const copy=Object.assign(snapshotLayer(l),{parent:undefined});roots.push([l,copy]);draw.push(copy);
    }
    // The lifted roots are composed over transparency, outside the groups
    // holding them, and laid on the backdrop with one blend. Anything that
    // reads the backdrop on the way is lost, so then nothing is lifted: a
    // group that masks, fades, styles or isolates them under a blend; effects
    // or contents with their own blend modes; more than one root that blends.
    const reads=(l:Layer):boolean=>{
      for(let p=up(l);p;p=up(p))if(p.opacity<1||groupMasked(p)||styleIsActive(p.styles)||p.passThrough===false&&(p.blend!=='source-over'||l.blend!=='source-over'))return true;
      if(l.kind==='adjustment')return true;
      if(styleIsActive(l.styles)&&(l.blend!=='source-over'||styleItems(l.styles).some(fx=>fx.enabled&&Object.entries(fx).some(([k,v])=>k.toLowerCase().endsWith('blend')&&v!=='source-over'))))return true;
      return l.kind==='group'&&l.passThrough!==false&&!this.confinedGroup({...l,styles:null},doc,0);
    };
    if(roots.some(([l])=>reads(l))||roots.length>1&&roots.some(([l])=>l.blend!=='source-over')){this.dropLift();return;}
    let blend:GlobalCompositeOperation='source-over';
    if(roots.length===1){blend=roots[0]![0].blend;roots[0]![1].blend='source-over';}
    // Over the engine the lifted picture is a canvas stacked on its frame,
    // so it can only be laid on top, not blended with what is under it.
    if(engine&&(blend!=='source-over'||draw.some(l=>l.blend!=='source-over'))){this.dropLift();return;}
    const ids=new Set([...set].map(l=>l.id)),prior=this.lift;
    // Cells rendered while the same layers were out on an earlier click may
    // still be on screen: they lack them too, so their spans carry over.
    const spans=prior&&prior.doc===doc&&prior.ids.size===ids.size&&[...ids].every(id=>prior.ids.has(id))?prior.spans.filter(s=>s.from!==undefined):[];
    spans.push({});
    this.lift={doc,active:true,ready:false,spans,ids,hidden,draw,roots,blend,shown:null};
  }
  /** What the last engine frame was asked with, for the lift to follow its frames. */
  private liftFrameArgs:{doc:DocState;overlay:StrokeOverlay|null;view:{rect:Rect;scale:number}}|null=null;
  /**
   * In the same task as the engine's frame reaching the screen: the lifted
   * picture appears with the backdrop that lacks it, and leaves with the exact
   * frame that has it. Waiting for the next render left a frame or two with
   * the layer missing, and one with it drawn twice.
   */
  private liftOnEngineFrame():void{
    const lift=this.lift,a=this.liftFrameArgs,engine=this.engine;
    if(!lift||!a||lift.doc!==a.doc||!engine?.current)return;
    if(!lift.active){this.dropLift();return;}
    if(lift.ready)return;
    lift.ready=true;
    const front=this.renderLifted(a.doc,new Set(),a.overlay,a.view);
    if(front){this.liftShownOverEngine=true;this.onLiftFrame?.(front,a.view);}
  }
  /** Shows the lifted picture above the engine's frame, or hides it (null). */
  onLiftFrame:((picture:HTMLCanvasElement|null,view:{rect:Rect;scale:number}|null)=>void)|null=null;
  private liftShownOverEngine=false;
  /** The camera the worker last painted into its target, so a held frame is known to match the view. */
  private workerShown:{target:HTMLCanvasElement;rect:Rect;scale:number}|null=null;
  private liftScratch:HTMLCanvasElement|null=null;
  private dropLift():void{
    this.lift=null;
    if(this.liftShownOverEngine){this.liftShownOverEngine=false;this.onLiftFrame?.(null,null);}
  }
  /** The lifted layers drawn alone, over transparency, into the lift canvas. */
  private renderLifted(doc:DocState,foreground:Set<number>,overlay:StrokeOverlay|null,view:{rect:Rect;scale:number}):HTMLCanvasElement|null{
    const lift=this.lift!,front=this.liftTarget??=newCanvas(1,1);
    // After the gesture the layer may already hold the committed stroke or
    // still be committing it; the last picture drawn is the safe one.
    const s=lift.shown,same=!!s&&s.scale===view.scale&&s.rect.x===view.rect.x&&s.rect.y===view.rect.y&&s.rect.w===view.rect.w&&s.rect.h===view.rect.h;
    if(lift.active||!same){
      // A fresh copy each frame: a transform gives the layer new pixels on
      // every move, not only a new position.
      for(const pair of lift.roots){const [l,old]=pair,copy=Object.assign(snapshotLayer(l),{parent:undefined});copy.blend=old.blend;const at=lift.draw.indexOf(old);if(at>=0)lift.draw[at]=copy;pair[1]=copy;}
      // Lifted layers in the foreground are drawn there, exactly.
      const layers=lift.draw.filter(l=>!foreground.has(l.id));if(!layers.length)return null;
      const renderer=this.liftRenderer??=new Compositor(this.epoch,this.untargeted);
      renderer.compositeView({...doc,matte:'transparent',preview:undefined,layers},overlay&&lift.ids.has(overlay.layerId)&&!foreground.has(overlay.layerId)?overlay:null,view,front,false);
      lift.shown={rect:{...view.rect},scale:view.scale};
    }
    return front;
  }
  private drawLifted(doc:DocState,foreground:Set<number>,overlay:StrokeOverlay|null,view:{rect:Rect;scale:number},target:HTMLCanvasElement):void{
    const front=this.renderLifted(doc,foreground,overlay,view);if(!front)return;
    const c=ctx2d(target);c.save();c.globalCompositeOperation=this.lift!.blend;c.drawImage(front,0,0);c.restore();
  }
  /** State for a diagnostics report. */
  diagnostics():Record<string,unknown>{
    const v=this.viewRenderer;
    return {worker:this.workerView?.stats()??null,engine:this.engine?.stats()??null,
      lift:this.lift?{active:this.lift.active,ready:this.lift.ready,layers:this.lift.ids.size}:null,
      view:v?{displayScale:v.displayScale,fxDraft:v.fxDraft,unitCaches:v.unitCaches.size,unitBytes:v.unitBytes,fxEntries:v.fx.size,groupBounds:v.groupBounds.size}:null,
      groupResultBytes:this.groupResultBytes,groupResults:this.groupResults.size,styleRenders:this.styleRenders+(v?.styleRenders??0),fxEntries:this.fx.size,pixelPreview:!!this.pixelPreview};
  }
  /** The interactive view shows its exact frame, or renders on this thread. */
  viewSettled(doc:DocState):boolean{
    if(this.route==='engine')return !!this.engine?.current;
    // The path asked about is the one the last frame took, not a second guess
    // at it: a frame the worker composed is settled when the worker's own
    // tiling is, and every other path has nothing to wait for. A document the
    // route was not measured for counts as settled, since no worker frame is
    // on its way.
    if(this.route!=='worker'||this.routeDoc!==doc||!flag('styleWorkers')||!viewWorkerAvailable())return true;
    const w=this.workerView;return !!w&&(!w.available||(w.hasFrame&&w.current&&(w.stats().tilePyramid===true||w.idle)));
  }
  /** The document a view strip was cut from, and where: set by compositeView. */
  viewSource:{doc:DocState;x:number;y:number;scale:number}|null=null;
  private boundsRenderer:Compositor|null=null;
  private groupBounds=new Map<number,{key:unknown[];bounds:Bounds|null}>();
  /**
   * The bounds of a group's composed contents, in the coordinates of `buf`
   * (origin `origin`) of the current view strip.
   *
   * The full-resolution render finds them by scanning the group's buffer; a
   * strip holds only the visible part, so the same scan is done here once on
   * the source document, at full resolution, and kept while the group's
   * contents are unchanged.
   */
  private groupContentBox(view:{doc:DocState;x:number;y:number;scale:number},layer:Layer,origin:{x:number;y:number},reach:Rect|undefined):Bounds|undefined{
    const src=view.doc,group=src.layers.find(l=>l.id===layer.id);if(!group)return undefined;
    const inside=new Set<number>([group.id]);
    for(let grew=true;grew;){grew=false;for(const l of src.layers)if(l.parent!=null&&!inside.has(l.id)&&inside.has(l.parent)){inside.add(l.id);grew=true;}}
    const members=src.layers.filter(l=>l.id!==group.id&&inside.has(l.id));
    const key:unknown[]=[src.width,src.height,group.maskEnabled,maskRef(group)?contentRef(maskRef(group)!).id:0];
    for(const l of members)layerKey(key,l,this.contentBoxIds);
    let hit=this.groupBounds.get(group.id);
    if(!hit||!sameKey(hit.key,key)){
      // The group alone, unstyled and opaque: what its buffer holds before effects.
      const copy=Object.assign(snapshotLayer(group),{parent:undefined,styles:null,opacity:1,blend:'source-over' as const,passThrough:false,visible:true});
      const mini:DocState={...src,matte:'transparent',preview:undefined,layers:[...members,copy]};
      // Only where the group can reach: its reach, back in document pixels.
      const docRect=rect(0,0,src.width,src.height),k=view.scale;
      const area=reach?intersect(docRect,roundOut(rect(reach.x/k+view.x,reach.y/k+view.y,reach.w/k,reach.h/k),2)):docRect;
      let bounds:Bounds|null=null;
      if(area){
        const renderer=this.boundsRenderer??=new Compositor(()=>0),band=newReadableCanvas(1,1);
        renderer.compositeBand(mini,area,band);
        const data=ctx2d(band).getImageData(0,0,band.width,band.height).data,found=exactBounds(data,band.width,band.height);
        if(found)bounds={x0:found.x0+area.x,y0:found.y0+area.y,x1:found.x1+area.x,y1:found.y1+area.y};
      }
      hit={key,bounds};
      this.groupBounds.set(group.id,hit);
    }
    const b=hit.bounds;if(!b)return undefined;
    const k=view.scale;
    return {x0:(b.x0-view.x)*k-origin.x,y0:(b.y0-view.y)*k-origin.y,x1:(b.x1-view.x)*k-origin.x,y1:(b.y1-view.y)*k-origin.y};
  }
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
    for (const [id, list] of this.fx) {
      const canvases = new Set(list.flatMap(e => [...(e.result?.below ?? []), ...(e.result?.inner ?? []), ...(e.result?.above ?? [])]).map(f => f.canvas));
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
  /** `scale`: preview pixels per layer pixel, below 1 for a downscaled proxy of a tiled layer. */
  pixelPreview: { layerId: number; canvas: HTMLCanvasElement; scale?: number; replace?: boolean } | null = null;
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
  /** Tile id lists, reused while a surface's `tilesVersion` is unchanged. */
  private tileIdCache = new WeakMap<TiledSurface, { version: number; ids: Map<number, number> }>();
  /**
   * Each tile's id, negated while a commit has it pending: a tile that gets
   * its pixels changes only there, so the frame redraws that cell. A global
   * "some tile is ready" count in the frame's key used to redraw the whole
   * document after every stroke (~100 ms on a 39-layer document).
   */
  private tileIds(surface: TiledSurface): Map<number, number> {
    const hit = this.tileIdCache.get(surface), version = surface.tilesVersion * 1e6 + surface.readyVersion;
    if (hit && hit.version === version) return hit.ids;
    const ids = new Map<number, number>([...surface.tiles].map(([key, tile]) => [key, tile.pending ? -tile.id : tile.id] as const));
    this.tileIdCache.set(surface, { version, ids });
    return ids;
  }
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
  /** Per-unit renderings for the fresh range, keyed by the unit's base id. */
  private unitCaches = new Map<number, { cache: TileCache; bytes: number; used: number }>();
  private unitBytes = 0;
  private unitUsed = 0;
  private unitDirty = new Map<number, Rect>();
  private unitDirtyAll: Rect | null = null;
  /** The top-level unit holding the overlay layer, which must not be cached. */
  private overlayUnit = -1;
  /** Adjustment buffers that must stay off the GPU: their readers are 2D. */
  private cpuComposites = new WeakSet<HTMLCanvasElement>();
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
  /** What the last `composite` redrew, in its document's space (null: nothing). */
  lastRegion: Rect | null = null;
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
  /** How each cache here names a layer's pixels, mask and styles. */
  private readonly keyIds: LayerIds = { pixels: l => (l.solidFill && !l.surface ? `solid:${l.solidFill}` : idOf(rasterRef(l))), mask: l => idOf(maskRef(l)), styles: l => idOf(l.styles) };
  private readonly contentBoxIds: LayerIds = {
    pixels: l => (l.kind === 'group' ? 0 : contentRef(rasterRef(l)).id),
    mask: l => (maskRef(l) ? contentRef(maskRef(l)!).id : 0),
    styles: l => idOf(l.styles),
  };
  private readonly groupResultIds: LayerIds = {
    pixels: l => (l.kind === 'group' ? 0 : contentRef(rasterRef(l)).id),
    mask: l => (maskRef(l) ? contentRef(maskRef(l)!).id : 0),
    styles: l => idOf(l.styles),
  };
  /**
   * `signature` with every per-layer field replaced by one token (revFrames):
   * equal exactly when the signature would be, since the token's fields are a
   * superset of the signature's. Refreshes revisions as a side effect.
   */
  private frameKey(doc: DocState, slot: object = doc): unknown[] {
    const pv = this.pixelPreview, kept = this.tokenKept;
    // The token updateDocument just computed for this same document, in the
    // same synchronous frame (renderNow calls it, then the view): no layer is
    // written in between, so a second field walk would find the same answer.
    const token = kept && slot === doc && kept.doc === doc && kept.layers === doc.layers ? kept.token : docToken(doc, slot);
    this.tokenKept = null;
    return [doc.width, doc.height, doc.matte, this.epoch(), this.fxDraft, this.trackResidency ? tileReadyRevision() : 0,
      this.displayScale === null ? 0 : mipVersion(), pv ? pv.layerId : 0, idOf(pv?.canvas), token];
  }
  /** One preview's stand-in layer and scene, reused while the same picture is shown. */
  private previewKept: { canvas: HTMLCanvasElement; doc: DocState; layers: readonly Layer[]; source: Layer; x: number; y: number; scaleX: number; scaleY: number; rotation: number; scene: DocState } | null = null;
  /**
   * The document with the previewed layer replaced by the preview, as the GPU
   * engine reads it, or null when only the CPU path can draw it: a reduced
   * preview does not line up with a mask kept at full size.
   */
  private previewScene(doc: DocState, pv: NonNullable<Compositor['pixelPreview']>): DocState | null {
    const i = doc.layers.findIndex((l) => l.id === pv.layerId);
    if (i < 0) return doc;
    const source = doc.layers[i]!, k = this.previewKept;
    if (k && k.canvas === pv.canvas && k.doc === doc && k.layers === doc.layers && k.source === source && k.x === source.x && k.y === source.y && k.scaleX === source.scaleX && k.scaleY === source.scaleY && k.rotation === source.rotation) return k.scene;
    if (pv.scale !== undefined && pv.scale !== 1 && maskRef(source)) {
      if (!flag('mixedRoute')) return null;
      // Part 6.2 mixedRoute: draw masked filter preview on the GPU by scaling the
      // mask into the preview's own grid instead of falling back to the CPU route.
      const m = maskRef(source)!;
      const sm = newCanvas(pv.canvas.width, pv.canvas.height);
      const mc = ctx2d(sm);
      mc.imageSmoothingQuality = 'high';
      mc.drawImage(m, 0, 0, sm.width, sm.height);
      const stand = Object.defineProperty(previewLayer(source, pv), 'surface', { value: undefined, configurable: true, enumerable: true, writable: true });
      Object.defineProperty(stand, 'mask', { value: sm, configurable: true, enumerable: true, writable: true });
      Object.defineProperty(stand, 'maskSurface', { value: undefined, configurable: true, enumerable: true, writable: true });
      const layers = [...doc.layers]; layers[i] = stand;
      const scene = { ...doc, layers };
      this.previewKept = { canvas: pv.canvas, doc, layers: doc.layers, source, x: source.x, y: source.y, scaleX: source.scaleX, scaleY: source.scaleY, rotation: source.rotation, scene };
      return scene;
    }
    // A plain canvas layer: the engine cuts it into tiles of its own.
    const stand = Object.defineProperty(previewLayer(source, pv), 'surface', { value: undefined, configurable: true, enumerable: true, writable: true });
    const layers = [...doc.layers]; layers[i] = stand;
    const scene = { ...doc, layers };
    this.previewKept = { canvas: pv.canvas, doc, layers: doc.layers, source, x: source.x, y: source.y, scaleX: source.scaleX, scaleY: source.scaleY, rotation: source.rotation, scene };
    return scene;
  }
  /** Each text layer's stand-in, kept while the layer and the scale are unchanged, so the engine sees one object. */
  private sceneKept: DocState | null = null;
  /**
   * The scene made for this frame, or the last one when nothing in it differs.
   * Text and arrows make a new object around the same layers for every frame,
   * and the engine tells documents apart by object: it held each frame it
   * showed for out of date and drew the next one, without end.
   */
  private sameScene(scene: DocState, doc: DocState): DocState {
    if (scene === doc) return scene;
    const kept = this.sceneKept;
    if (kept && kept.layers.length === scene.layers.length && kept.layers.every((l, i) => l === scene.layers[i])) {
      const keys = Object.keys(scene) as (keyof DocState)[];
      if (keys.length === Object.keys(kept).length && keys.every((k) => k === 'layers' || k === 'preview' || kept[k] === scene[k])) return kept;
    }
    return this.sceneKept = scene;
  }
  private crispKept = new WeakMap<Layer, { key: string; stand: Layer }>();
  /**
   * The document with each plain text layer replaced by its text drawn at the
   * view's scale, so the GPU view shows text as sharp as Photoshop does at any
   * zoom: the document raster resampled to 92% or 170% was visibly soft.
   * The file, exports and every CPU path keep the document-size raster.
   * Layers with effects or masks keep their raster: both are sized to it.
   */
  private crispTimer: ReturnType<typeof setTimeout> | undefined;
  private crispQueue: { text: NonNullable<Layer['text']>; sx: number; sy: number; fx: number; fy: number; aligned: boolean }[] = [];
  /** The view the running timer waits for: a frame of the same view must not start its wait again. */
  private crispRestFor = '';
  private scheduleCrispRest(view: string): void {
    if (this.crispTimer !== undefined && view === this.crispRestFor) return;
    this.crispRestFor = view;
    if (this.crispTimer !== undefined) clearTimeout(this.crispTimer);
    this.crispTimer = setTimeout(() => {
      this.crispTimer = undefined;
      this.drainCrispQueue();
    }, 100);
  }
  private drainCrispQueue(): void {
    const start = performance.now();
    let rendered = 0;
    while (this.crispQueue.length) {
      const item = this.crispQueue.shift()!;
      const kept = crispCache.get(item.text);
      if (kept && kept.scaleX === item.sx && kept.scaleY === item.sy && kept.fx === item.fx && kept.fy === item.fy && kept.fonts === fontsVersion()) continue;
      crispCache.set(item.text, {
        scaleX: item.sx, scaleY: item.sy, fx: item.fx, fy: item.fy, fonts: fontsVersion(),
        canvas: renderTextToCanvas(item.text, item.sx, item.aligned ? { x: item.fx, y: item.fy } : null, item.sy).canvas,
      });
      rendered++;
      if (performance.now() - start >= 4) break;
    }
    if (rendered > 0) globalThis.dispatchEvent(new Event('lossy-view-ready'));
    if (this.crispQueue.length) requestAnimationFrame(() => this.drainCrispQueue());
  }
  private crispTextScene(doc: DocState, viewScale: number, skipId: number, viewRect?: Rect, fast = false): { scene: DocState; ids: number[] } | null {
    const origin = viewRect ? { x: viewRect.x, y: viewRect.y } : { x: 0, y: 0 };
    const lazy = flag('lazyCrispText');
    const margin = lazy && viewRect ? 128 / Math.max(0.01, viewScale) : 0;
    const expanded = lazy && viewRect ? { x: viewRect.x - margin, y: viewRect.y - margin, w: viewRect.w + 2 * margin, h: viewRect.h + 2 * margin } : null;
    let layers: Layer[] | null = null;
    const ids: number[] = [];
    const pending: { text: NonNullable<Layer['text']>; sx: number; sy: number; fx: number; fy: number; aligned: boolean }[] = [];
    const snapAxis = (v: number): { i: number; f: number } => {
      const r = Math.round(v * viewScale * CRISP_SUBPIXEL) / CRISP_SUBPIXEL;
      const i = Math.floor(r);
      return { i, f: r - i };
    };
    for (let i = 0; i < doc.layers.length; i++) {
      const l = doc.layers[i]!;
      if (!l.text || l.id === skipId || !l.visible || maskRef(l) || styleIsActive(l.styles)) continue;
      const raster = rasterRef(l);
      const sxLayer = scaleXOf(l), syLayer = scaleYOf(l);
      if (sxLayer <= 0 || syLayer <= 0 || viewScale <= 0) continue;
      if (expanded) {
        const b = boundsOf(placementOf(l), 0, 0, raster.width, raster.height);
        if (!intersect(b, expanded)) continue;
      }
      let sx = viewScale * sxLayer, sy = viewScale * syLayer;
      if (raster.width * raster.height * sx * sy > CRISP_MAX_PIXELS) {
        const cap = Math.sqrt(CRISP_MAX_PIXELS / Math.max(1, raster.width * raster.height * sx * sy));
        sx *= cap; sy *= cap;
      }
      // The stand-in's texels must fall on screen pixels: the view can start
      // mid-pixel (10.5 px at 170%), and nearest-texel sampling then flipped
      // between neighbours with float rounding, doubling some rows of the text
      // and dropping others. The fraction is drawn inside the canvas instead,
      // as vector text, and the canvas placed on whole pixels.
      const aligned = l.rotation === 0 && sx === viewScale * sxLayer && sy === viewScale * syLayer;
      const ax = aligned ? snapAxis(l.x - origin.x) : null;
      const ay = aligned ? snapAxis(l.y - origin.y) : null;
      const fx = ax ? ax.f : 0, fy = ay ? ay.f : 0;
      if (Math.abs(sx - 1) < CRISP_EPSILON && Math.abs(sy - 1) < CRISP_EPSILON && (!aligned || (fx === 0 && fy === 0))) continue;
      const standX = ax ? origin.x + ax.i / viewScale : l.x;
      const standY = ay ? origin.y + ay.i / viewScale : l.y;
      let kept = crispCache.get(l.text);
      const exact = !!kept && kept.scaleX === sx && kept.scaleY === sy && kept.fx === fx && kept.fy === fy && kept.fonts === fontsVersion();
      if (!exact) {
        if (lazy) {
          pending.push({ text: l.text, sx, sy, fx, fy, aligned });
          // During zoom/pan or while waiting for rest, show whatever cached crisp picture exists, scaled.
          if (!kept) continue;
        } else {
          kept = { scaleX: sx, scaleY: sy, fx, fy, fonts: fontsVersion(), canvas: renderTextToCanvas(l.text, sx, aligned ? { x: fx, y: fy } : null, sy).canvas };
          crispCache.set(l.text, kept);
        }
      }
      const useSx = kept!.scaleX, useSy = kept!.scaleY;
      const useX = exact ? standX : l.x, useY = exact ? standY : l.y;
      // Every field the stand-in copies from its layer, so a move, a fade or a
      // toggle makes a new one and an unchanged layer keeps the same object.
      const key = [idOf(kept!.canvas), useSx, useSy, useX, useY, l.x, l.y, l.scaleX, l.scaleY, l.rotation, l.opacity, l.visible, l.blend, l.parent, l.clip, l.name, idOf(raster)].join('|');
      let entry = this.crispKept.get(l);
      if (!entry || entry.key !== key) {
        const stand = previewLayer(l, { canvas: kept!.canvas, scaleX: useSx, scaleY: useSy, dropSurface: true });
        stand.x = useX; stand.y = useY;
        entry = { key, stand }; this.crispKept.set(l, entry);
      }
      layers ??= [...doc.layers];
      layers[i] = entry.stand;
      ids.push(idOf(kept!.canvas));
    }
    if (lazy) {
      const rest = `${viewScale},${origin.x},${origin.y}`;
      if (pending.length) {
        this.crispQueue = pending;
        this.scheduleCrispRest(rest);
      } else if (fast && this.crispTimer !== undefined) {
        this.scheduleCrispRest(rest);
      }
    }
    return layers ? { scene: { ...doc, layers }, ids } : null;
  }
  private arrowsKept: { key: string; layer: Layer } | null = null;
  /** Cached rasterized arrows pseudo-layer drawn above all document layers. */
  private arrowsLayerFor(doc: DocState, scale = 1): Layer | null {
    if (!doc.arrows?.length) return null;
    if (doc.layers.some((l) => l.id === ARROWS_LAYER_ID)) return null;
    const q = Math.min(2, Math.max(0.25, Math.round(scale * 4) / 4));
    const key = `${arrowsRenderKey(doc)}@${q}`;
    if (this.arrowsKept?.key === key) return this.arrowsKept.layer;
    const rendered = renderArrowsLayerCanvas(doc, q);
    if (!rendered) return null;
    const layer: Layer = {
      id: ARROWS_LAYER_ID,
      name: '__arrows__',
      canvas: rendered.canvas,
      mask: null,
      maskEnabled: false,
      x: rendered.x,
      y: rendered.y,
      scaleX: rendered.scaleX,
      scaleY: rendered.scaleY,
      rotation: 0,
      visible: true,
      opacity: 1,
      blend: 'source-over',
      kind: 'image',
      styles: null,
    };
    this.arrowsKept = { key, layer };
    return layer;
  }
  private withArrowsScene(doc: DocState, scale = 1): DocState {
    const layer = this.arrowsLayerFor(doc, scale);
    return layer ? { ...doc, layers: [...doc.layers, layer] } : doc;
  }
  /** Set by updateDocument for the view composed right after it in the same frame. */
  private tokenKept: { doc: DocState; layers: readonly Layer[]; token: unknown } | null = null;
  private signature(doc: DocState): unknown[] {
    const pv = this.pixelPreview, layers = doc.layers;
    // Built at its exact length: the key is one array of 9 + 18 per layer,
    // rebuilt on every interactive frame, and growing it from 9 with pushes
    // reallocated it a dozen times on a document with thousands of layers.
    const key: unknown[] = new Array(9 + layers.length * 18);
    key[0] = doc.width; key[1] = doc.height; key[2] = doc.matte; key[3] = this.epoch();
    key[4] = this.fxDraft; key[5] = this.trackResidency ? tileReadyRevision() : 0;
    key[6] = this.displayScale === null ? 0 : mipVersion(); key[7] = pv ? pv.layerId : 0; key[8] = idOf(pv?.canvas);
    for (let i = 0, j = 9; i < layers.length; i++) j = layerKeyAt(key, j, layers[i]!, this.keyIds);
    return key;
  }

  /**
   * `exact: false` (while dragging) lets the top run of plain layers be drawn
   * from its cache. That is the same picture up to a level of rounding, so the
   * next exact composite redraws whatever it touched, and a settled or
   * exported image never depends on which layer was selected.
   */
  composite(doc: DocState, overlay: StrokeOverlay | null, exact = true): HTMLCanvasElement {
    doc = this.withArrowsScene(doc, 1);
    this.frameNumber++;
    // Selecting a layer, rebuilding a panel, a tool asking for a refresh that
    // changed nothing: the output already shows this document.
    const key = this.signature(doc);
    if (
      !overlay && sameKey(this.drawnFrom, key) && this.output.width === doc.width && this.output.height === doc.height
      && !(exact && this.approx) && !this.undrawn
    ) {
      tracer.instant('composite skipped (unchanged)', 'render', { layers: doc.layers.length });
      return this.output;
    }
    this.light = doc.globalLight ?? DEFAULT_LIGHT;
    const end = tracer.begin('composite', 'render', { layers: doc.layers.length, stroke: Boolean(overlay), draft: this.fxDraft, exact });
    this.indexChildren(doc);
    const docRect = rect(0, 0, doc.width, doc.height);
    const plan = this.plan(doc, overlay);
    const fresh = this.dirtyRegion(doc, overlay, plan), held = this.undrawn;
    this.undrawn = null;
    // What updateDocument() saw change since this canvas was last drawn is
    // owed here too: the two share one record of the previous frame, so the
    // damage it consumed is not found again.
    const dirty = held ? { region: union(fresh.region, held.region), below: union(fresh.below, held.below), group: union(fresh.group, held.group), all: fresh.all || held.all } : fresh;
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
      this.unitCaches.clear();
      this.unitBytes = 0;
    } else {
      this.below.invalidate(dirty.below);
      this.group.invalidate(dirty.group);
      for (const [id, r] of this.unitDirty) this.unitCaches.get(id)?.cache.invalidate(r);
      if (this.unitDirtyAll) for (const e of this.unitCaches.values()) e.cache.invalidate(this.unitDirtyAll);
    }
    this.unitDirty.clear();
    this.unitDirtyAll = null;

    this.stats = { belowRebuilt: null, groupRebuilt: null, split: plan.split, top: plan.top };
    if (region) {
      this.draw(doc, overlay, region, plan, !exact);
      this.changed = union(this.changed, region);
      this.changedForView = union(this.changedForView, region);
      this.version++;
    }
    this.lastRegion = region;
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
    // With revisions the key is the frame header plus one token for all the
    // layers (refreshed here, so plan and dirtyRegion below need not again).
    const revs = flag('revFrames');
    // A token left from an earlier frame whose view never asked for it is stale.
    this.tokenKept = null;
    const key = revs ? this.frameKey(doc) : this.signature(doc);
    if (revs) {
      // Valid for this synchronous frame only: gone at the end of the task.
      const kept = { doc, layers: doc.layers, token: key[9] };
      this.tokenKept = kept;
      queueMicrotask(() => { if (this.tokenKept === kept) this.tokenKept = null; });
    }
    if (!overlay && sameKey(this.drawnFrom, key)) { this.trackResidency = true; return; }
    this.indexChildren(doc);
    if (revs) this.revRefreshed = doc.layers;
    const damage = this.dirtyRegion(doc, overlay ? { ...overlay, takeDirty: undefined } : null, this.plan(doc, overlay));
    if (damage.region) { this.changed = union(this.changed, damage.region); this.changedForView = union(this.changedForView, damage.region); this.version++; }
    if (damage.region || damage.all) {
      const u = this.undrawn;
      this.undrawn = u ? { region: union(u.region, damage.region), below: union(u.below, damage.below), group: union(u.group, damage.group), all: u.all || damage.all } : damage;
    }
    this.drawnFrom = overlay ? null : key; this.trackResidency = true;
  }

  /** Damage updateDocument() consumed that `output` has not been redrawn for (see composite). */
  private undrawn: { region: Rect | null; below: Rect | null; group: Rect | null; all: boolean } | null = null;
  private regionWorker:ViewWorkerClient|null=null;
  private regionQueue:Promise<unknown>=Promise.resolve();
  private regionGeneration=0;
  private boundedStyleBoxes = new Map<number,{key:unknown[];box:Bounds|null}>();
  /** Whether this layer's style may be rendered from a crop at all. */
  private bandEligible(l:Layer):boolean{
    if(!l.surface||rotationOf(l)!==0||!styleIsActive(l.styles)||!styleBandExact(l.styles!))return false;
    const {width:w,height:h}=l.surface;
    // A layer a canvas holds comfortably renders its style whole, once, and
    // every band reuses the cached result. From a crop, each band paid a
    // full-resolution style render of its own area plus a halo four reaches
    // wide: 56 compressed-preview cells cost 3.7 s for a 4.6 MP layer.
    return Math.max(w,h)>16384||(flag('boundedLayerStyles')&&w*h>flagNumber('boundedStyleMinMp',16)*1e6);
  }
  /** Styled tiled layers rendered from a crop; only styles whose crop gives the whole render's bytes. */
  private boundedStyle(l:Layer):boolean{
    if(!this.bandEligible(l))return false;
    // An overlay or a gradient stroke is painted over the layer's exact content
    // box, which the crop cannot know: `renderStyle` would read the crop's own
    // bounds and move the pattern. Until `prepareBoundedStyles` has scanned the
    // box, a document that can still render whole does so, exact.
    if(styleUsesBox(l.styles!)){
      const known=this.boundedStyleBoxes.get(l.id)?.box;
      if(!known&&Math.max(l.surface!.width,l.surface!.height)<=16384)return false;
    }
    return true;
  }
  private async prepareBoundedStyles(doc: DocState): Promise<void> {
    for (const layer of doc.layers) {
      const surface = layer.surface;
      if (!surface || !this.bandEligible(layer)) continue;
      const key = [surface.sceneIdentity(),layer.maskSurface?.sceneIdentity(),layer.maskEnabled,layer.maskSurface ? null : layer.mask];
      if (sameKey(this.boundedStyleBoxes.get(layer.id)?.key ?? null,key)) continue;
      let box:Bounds|null=null;
      if (surface.fill && !surface.tiles.size && (!layer.maskEnabled || (!layer.maskSurface && !layer.mask))) box={x0:0,y0:0,x1:surface.width,y1:surface.height};
      else for(let y=0;y<surface.height;y+=256)for(let x=0;x<surface.width;x+=256){
        const area=rect(x,y,Math.min(256,surface.width-x),Math.min(256,surface.height-y));
        if(box&&x>=box.x0&&y>=box.y0&&x+area.w<=box.x1&&y+area.h<=box.y1)continue;
        if(!surface.fill&&!surface.entries(area).length)continue;
        await breathe(); await surface.ready(area); const pixels=surface.materialize(area),p=ctx2d(pixels);
        if(layer.maskEnabled){
          if(layer.maskSurface){await layer.maskSurface.ready(area);p.globalCompositeOperation='destination-in';p.drawImage(layer.maskSurface.materialize(area),0,0);}
          else if(layer.mask){p.globalCompositeOperation='destination-in';p.drawImage(layer.mask,-x,-y);}
        }
        const b=exactBounds(p.getImageData(0,0,area.w,area.h).data,area.w,area.h);
        if(b)box=box?{x0:Math.min(box.x0,x+b.x0),y0:Math.min(box.y0,y+b.y0),x1:Math.max(box.x1,x+b.x1),y1:Math.max(box.y1,y+b.y1)}:{x0:x+b.x0,y0:y+b.y0,x1:x+b.x1,y1:y+b.y1};
      }
      this.boundedStyleBoxes.set(layer.id,{key,box});
    }
  }
  /** The tiles `compositeBand` reads for `area`: the area and a halo, or the whole layer for styles rendered whole. */
  /**
   * The tiles a band reads, loaded and held in memory until the returned
   * function is called. Only loaded, the first ones could be put away again to
   * make room for the last, and the band was drawn with holes in their place.
   */
  private async hold(doc:DocState,region:(layer:Layer,surface:TiledSurface)=>Rect|undefined):Promise<()=>void>{
    const releases:(()=>void)[]=[],release=():void=>{for(const r of releases.splice(0))r();};
    try{
      await Promise.all(doc.layers.flatMap(layer=>[layer.surface,layer.maskSurface].filter(s=>!!s).flatMap(surface=>
        surface!.entries(region(layer,surface!)??rect(0,0,surface!.width,surface!.height)).map(([,tile])=>{releases.push(pinTile(tile));return ensureHot(tile);}))));
    }catch(error){release();throw error;}
    return release;
  }
  private readyFor(doc:DocState,area:Rect):Promise<()=>void>{
    return this.hold(doc,(layer,surface)=>{
      const bounded=this.boundedStyle(layer);
      const pad=bounded?Math.ceil(4*styleReach(layer.styles!)/maxScaleOf(layer))+8:2;
      return !layer.styles||bounded?layerRegion(layer,surface,area,pad):undefined;
    });
  }
  private async compositeBandWork(doc:DocState,area:Rect,target:HTMLCanvasElement,overlay:StrokeOverlay|null):Promise<HTMLCanvasElement>{
    doc = this.withArrowsScene(doc, 1);
    await this.prepareBoundedStyles(doc);
    if(doc.layers.length>=1024&&flag('styleWorkers')&&viewWorkerAvailable()&&!doc.layers.some(l=>this.boundedStyle(l))){
      // readRegion keeps one wanted key: concurrent compression and tool reads
      // must not overwrite it while an earlier caller awaits its own bitmap.
      const generation=this.regionGeneration;
      const job=this.regionQueue.then(()=>{
        if(generation!==this.regionGeneration)throw new Error('Region render cancelled.');
        const worker=this.regionWorker??=new ViewWorkerClient(()=>{},true);
        return worker.readRegion(doc,this.signature(doc),area,target,overlay);
      });
      this.regionQueue=job.catch(()=>{});return job;
    }
    const release=await this.readyFor(doc,area);
    try{return this.compositeBand(doc,area,target,overlay);}finally{release();}
  }
  /** Exact region output, independent of the interactive prefix caches. */
  compositeBand(doc: DocState, area: Rect, target: HTMLCanvasElement, overlay: StrokeOverlay | null = null): HTMLCanvasElement {
    doc = this.withArrowsScene(doc, 1);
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

  /**
   * Async composites run one at a time per compositor.
   *
   * They walk the document, and their caches follow the frame they are drawing
   * (`boundedStyleBoxes`, `snaps`, the region generation). Two of them
   * interleaving at their awaits hand one caller's state to the other: the view
   * compositor is only ever asked once, but the shared service compositor can
   * be asked by Copy Merged while a tool's surface is still being composed.
   * Queueing them costs nothing: each one was awaited by its own caller anyway.
   */
  private asyncQueue:Promise<unknown>=Promise.resolve();
  private once<T>(work:()=>Promise<T>):Promise<T>{
    const run=this.asyncQueue.then(work,work);
    this.asyncQueue=run.catch(()=>{});
    return run;
  }
  async compositeBandAsync(doc:DocState,area:Rect,target:HTMLCanvasElement,overlay:StrokeOverlay|null=null):Promise<HTMLCanvasElement>{
    return this.once(()=>this.compositeBandWork(doc,area,target,overlay));
  }
  async compositeSurface(doc: DocState): Promise<TiledSurface> {
    return this.once(()=>this.compositeSurfaceWork(doc));
  }
  /**
   * N11: Return a TiledSurface synchronously and stream composed bands into it
   * (visible bands first if `priorityRect` is provided, rest in parallel workers).
   */
  compositeSurfaceProgressive(doc: DocState, priorityRect?: Rect | null): { surface: TiledSurface; ready: Promise<void> } {
    const result = new TiledSurface(doc.width, doc.height);
    const ready = this.once(() => this.compositeSurfaceWork(doc, result, priorityRect).then(() => undefined));
    return { surface: result, ready };
  }
  private async compositeSurfaceWork(doc: DocState, into?: TiledSurface, priorityRect?: Rect | null): Promise<TiledSurface> {
    doc = this.withArrowsScene(doc, 1);
    const result = into ?? new TiledSurface(doc.width,doc.height);
    let bounds: Rect|null=null;
    if(doc.matte!=='rgba(0,0,0,0)') bounds=rect(0,0,doc.width,doc.height);
    else for(const layer of doc.layers)if(layer.visible){
      if(!layer.surface&&layer.solidFill){bounds=rect(0,0,doc.width,doc.height);break;}
      const b=layer.surface?.bounds()??contentBounds(rasterRef(layer));if(b)bounds=union(bounds,roundOut(boundsOf(placementOf(layer),b.x,b.y,b.w,b.h),styleIsActive(layer.styles)?styleReach(layer.styles):0));
    }
    bounds=intersect(bounds,rect(0,0,doc.width,doc.height));if(!bounds)return result;
    const x0=Math.floor(bounds.x/256)*256,y0=Math.floor(bounds.y/256)*256;
    const bandW = into ? 1024 : 2048, bandH = into ? 1024 : 3840;
    const areas:Rect[]=[];
    for(let y=y0;y<bounds.y+bounds.h;y+=bandH)for(let x=x0;x<bounds.x+bounds.w;x+=bandW)areas.push(rect(x,y,Math.min(bandW,doc.width-x),Math.min(bandH,doc.height-y)));
    if(priorityRect && areas.length > 1){
      areas.sort((a,b)=>Number(!!intersect(b,priorityRect))-Number(!!intersect(a,priorityRect)));
    }
    await this.prepareBoundedStyles(doc);
    if(flag('parallelFlatten')&&viewWorkerAvailable()&&areas.length>1&&!doc.layers.some(l=>this.boundedStyle(l))){
      // M6: the bands are independent, so N region workers compose them at
      // once, each lane one band at a time (a lane keeps one wanted key).
      const asked=flagNumber('flattenWorkers',0),count=asked>0?asked:Math.min(4,Math.max(1,(navigator.hardwareConcurrency||2)-1));
      const lanes=Array.from({length:Math.max(1,Math.min(areas.length,count))},()=>new ViewWorkerClient(()=>{},true));
      const key=this.signature(doc);let next=0;
      try{
        await Promise.all(lanes.map(async lane=>{
          for(let i=next++;i<areas.length;i=next++){
            const area=areas[i]!,band=await lane.readRegion(doc,key,area,newCanvas(area.w,area.h));
            await result.commit(band,{x:area.x,y:area.y},area);
          }
        }));
      }finally{for(const lane of lanes)lane.purge();}
      return result;
    }
    for(const area of areas){
      const release=await this.readyFor(doc,area);let band:HTMLCanvasElement;
      try{band=this.compositeBand(doc,area,newCanvas(area.w,area.h));}finally{release();}
      await result.commit(band,{x:area.x,y:area.y},area);
    }
    return result;
  }

  compositeBanded(doc: DocState): HTMLCanvasElement {
    // A whole-document buffer, so it may refuse a document no canvas can hold;
    // the refusal names the operation instead of arriving later from `ctx2d`.
    const target = docCanvas(doc.width, doc.height, 'Flatten'), band = newCanvas(1, 1), c = ctx2d(target);
    const height = Math.max(1, Math.min(1024, Math.floor(8_000_000 / doc.width)));
    for (let y = 0; y < doc.height; y += height) {
      this.compositeBand(doc, rect(0, y, doc.width, Math.min(height, doc.height - y)), band); c.drawImage(band, 0, y);
    }
    return target;
  }
  /** The document the engine was last asked to draw. */
  private engineDoc: DocState | null = null;
  /**
   * The picture stored in a project file, shown while the file opens.
   *
   * The engine draws it from the store. `thumbnail` alone sees only the tiles
   * in memory: of a large document it kept a few layers on an empty page, and
   * the file opened on that. Without the engine the tiles are read first, and
   * a document with too many of them gets no picture rather than a false one.
   */
  async projectPicture(doc: DocState, side = 256): Promise<HTMLCanvasElement | null> {
    if (this.engineActive && this.engineDoc === doc) { const made = await this.engine?.picture(side); if (made) return made; }
    const cold: Tile[] = [];
    for (const l of doc.layers) for (const s of [l.surface, l.maskSurface]) if (s) for (const t of s.tiles.values()) if (t.solid === undefined && !t.hot) { if (cold.length >= 512) return null; cold.push(t); }
    try { await Promise.all(cold.map(t => ensureHot(t))); } catch { return null; }
    // On the CPU a preview for the screen would hold up the save.
    return this.thumbnail(doc, Math.min(side, 256));
  }
  thumbnail(doc: DocState, side = 256): HTMLCanvasElement {
    const k = Math.min(1, side / Math.max(doc.width, doc.height)), result = newCanvas(doc.width * k, doc.height * k);
    return this.compositeView(doc, null, { rect: rect(0, 0, doc.width, doc.height), scale: k }, result, false);
  }
  /** Feed scanlines in bounded RGBA bands, splitting widths above canvas limits. */
  private bandGPU: GPUCompositor | null = null;
  /**
   * One band of the document as pixels.
   *
   * `strict` is for a file rather than a preview: a band the GPU refused is not
   * filled in from the CPU behind the caller's back, or the exported picture is
   * half one renderer and half the other, at exactly the scales where the two
   * disagree most. Off, the GPU is an optimisation and the CPU catches what it
   * declines.
   */
  async readBand(doc: DocState, area: Rect, strict = false): Promise<Uint8Array<ArrayBuffer>> {
    doc = this.withArrowsScene(doc, 1);
    const release = await this.hold(doc, (layer, surface) => styleIsActive(layer.styles) ? undefined : layerRegion(layer, surface, area, 2));
    try { return await this.readHeldBand(doc, area, strict); } finally { release(); }
  }
  private async readHeldBand(doc: DocState, area: Rect, strict: boolean): Promise<Uint8Array<ArrayBuffer>> {
    // `strict` skips the size heuristic: a file is worth an engine frame even
    // for a small document, where a preview is not.
    const fits = Math.max(area.w, area.h) <= 16384;
    if (flag('gpuCompose') && fits && (strict || area.w * area.h >= 512 * 512)) {
      const gpu = this.bandGPU ??= new GPUCompositor();
      if (await gpu.render(doc, { rect: area, scale: 1 })) return gpu.readPixels(undefined, true);
      if (strict) throw new Error(`The GPU engine did not draw the export band (${gpu.lastError || gpu.lastFailure || 'refused'}); with engineExport on the export is the engine's, so a document its shaders do not cover is refused instead of half composed by the CPU.`);
    } else if (strict) throw new Error('This band is larger than any texture the engine can hold (16384 px a side); engineExport cannot export it.');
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
  /**
   * How many views keep a renderer of their own (0: one renderer follows the
   * view). A view worker renders pyramid cells in turn; each cell is the
   * document shifted to its own origin, so one shared renderer saw every layer
   * move whenever the cell changed and rebuilt its caches from nothing: a drag
   * over two to four cells recomposed all 4096 layers of each, every move.
   */
  cellRenderers = 0;
  private cells = new Map<string, Compositor>();
  private cellRenderer(view: { rect: Rect; scale: number }): Compositor {
    if (this.cellRenderers <= 0) return this.viewRenderer ??= new Compositor(this.epoch, this.untargeted);
    const r = view.rect, key = `${r.x},${r.y},${r.w},${r.h},${view.scale}`;
    let renderer = this.cells.get(key);
    if (renderer) this.cells.delete(key);
    else {
      renderer = new Compositor(this.epoch, this.untargeted);
      while (this.cells.size >= this.cellRenderers) { const [k, old] = this.cells.entries().next().value!; this.cells.delete(k); old.purgeFx(); }
    }
    this.cells.set(key, renderer);
    return this.viewRenderer = renderer;
  }
  compositeView(doc: DocState, overlay: StrokeOverlay | null, view: { rect: Rect; scale: number }, target: HTMLCanvasElement, interactive = true, fast = false, transformBox: EngineTransformBox | null = null): HTMLCanvasElement {
    const end = tracer.begin('compositeView', 'render', { rect: view.rect, scale: view.scale });
    // A pixel preview (warp, filters) is drawn on this path only: the GPU
    // frame left on screen would hide it under the picture from before.
    // The engine draws it as the layer it stands in for. Composing the whole
    // stack here instead cost 2-3 s a frame at 4,096 layers.
    const pv=interactive?this.pixelPreview:null;let shown=pv?this.previewScene(doc,pv):doc;
    const arrowsLayer=this.arrowsLayerFor(doc,view.scale);
    if(pv&&!shown&&this.engineActive){this.engineActive=false;this.onEngineFrame?.(null,null);this.dropLift();}
    if(interactive&&shown){
      this.route='sync';this.routeDoc=doc;
      // The engine's key has no tile residency: its worker holds every tile.
      if(!flag('gpuEngine'))this.engineWhy='GPU engine off';
      // With revisions the engine's key is the frame header and one token:
      // the token already covers every surface's tilesVersion.
      const revs=flag('revFrames');
      const residency=this.trackResidency;this.trackResidency=false;const key=flag('gpuEngine')?(revs?this.frameKey(doc):this.signature(doc)):null;this.trackResidency=residency;
      if(key){key.push(doc.globalLight?.angle,doc.globalLight?.altitude);if(arrowsLayer)key.push('ar',idOf(arrowsLayer.canvas),arrowsLayer.x,arrowsLayer.y,arrowsLayer.scaleX,arrowsLayer.scaleY);if(!revs)for(const l of doc.layers)for(const surface of [l.surface,l.maskSurface])key.push(surface?.tilesVersion??0);}
      // Text at screen resolution: its stand-ins change with the zoom, which
      // the document key does not see, so their ids go into the key.
      const crisp=key&&flag('crispText')?this.crispTextScene(shown,view.scale,pv?.layerId??-1,view.rect,fast):null;
      if(crisp)key!.push('crisp',...crisp.ids);
      if(crisp)shown=crisp.scene;
      if(arrowsLayer)shown={...shown,layers:[...shown.layers,arrowsLayer]};
      const engine=key&&this.engineFor(shown,key,view);
      if(engine){
        if(!this.engineActive)engine.targetReplaced();
        this.engineActive=true;this.route='engine';noteEngineFrame(true);
        const lift=this.lift?.doc===doc?this.lift:null;if(!lift)this.dropLift();
        // While lifted, the engine composes the document without those layers,
        // once; they are drawn over its frame here, on every move.
        let scene=shown,sceneKey=key!,sceneOverlay=overlay;
        if(lift?.active){
          const baseLayers=doc.layers.map(l=>lift.hidden.get(l)??l);
          scene={...doc,layers:arrowsLayer?[...baseLayers,arrowsLayer]:baseLayers};
          const residency=this.trackResidency;this.trackResidency=false;sceneKey=revs?this.frameKey(scene,lift):this.signature(scene);this.trackResidency=residency;
          sceneKey.push(doc.globalLight?.angle,doc.globalLight?.altitude);if(revs&&arrowsLayer)sceneKey.push('ar',idOf(arrowsLayer.canvas),arrowsLayer.x,arrowsLayer.y,arrowsLayer.scaleX,arrowsLayer.scaleY);if(!revs)for(const l of scene.layers)for(const surface of [l.surface,l.maskSurface])sceneKey.push(surface?.tilesVersion??0);
          if(overlay&&lift.ids.has(overlay.layerId))sceneOverlay=null;
        }
        this.liftFrameArgs=lift?{doc,overlay,view:{rect:{...view.rect},scale:view.scale}}:null;
        this.engineDoc=doc;engine.draw(this.sameScene(scene,doc),sceneKey,view,target,sceneOverlay,fast,transformBox);if(engine.current)doc.preview=undefined;
        if(lift){
          if(lift.active&&engine.current)lift.ready=true;
          // Done: the exact frame is in, or nothing lifted was ever shown.
          if(!lift.active&&(engine.current||!lift.ready))this.dropLift();
          else if(lift.ready){const front=this.renderLifted(doc,new Set(),overlay,view);if(front){this.liftShownOverEngine=true;this.onLiftFrame?.(front,view);}}
        }
        end({engine:true});return target;
      }
      if(this.engineActive){this.engineActive=false;this.onEngineFrame?.(null,null);this.dropLift();}
    }
    if(interactive){
      noteEngineFrame(false);
      // A drag begun while the engine was drawing, and the engine is gone.
      const drag=currentDragSession();if(drag?.dirty)doc=draggedDoc(doc,drag.ids,drag.matrix);
    }
    if(interactive&&!this.pixelPreview&&admitsWorker(doc,view)&&flag('styleWorkers')&&viewWorkerAvailable()){
      const worker=this.workerView??=new ViewWorkerClient(()=>globalThis.dispatchEvent(new Event('lossy-view-ready')));
      if(worker.available){
        this.route='worker';
        // A normal top-level paint layer can be composed over the unchanged
        // background immediately. Painting must not wait for thousands of
        // unrelated groups, styles and adjustments to render again.
        let split=doc.layers.length;
        while(split>0&&doc.layers.length-split<16){const l=doc.layers[split-1]!;if(l.parent!=null||!isPixelLayer(l)||l.clip||maskRef(l)||styleIsActive(l.styles))break;if(l.blend!=='source-over'){if(split===doc.layers.length)split--;break;}split--;}
        const foreground=doc.layers.slice(split),ids=new Set(foreground.map(l=>l.id));
        if(this.workerSceneSource!==doc){this.workerSceneSource=doc;this.workerScene={...doc};}
        const lift=this.lift?.doc===doc?this.lift:null;if(!lift)this.lift=null;
        const below=doc.layers.slice(0,split);
        const scene=this.workerScene!;Object.assign(scene,doc,{layers:lift?.active?below.map(l=>lift.hidden.get(l)??l):below});
        const residency=this.trackResidency;this.trackResidency=false;const key=this.signature(scene);this.trackResidency=residency;
        // Targeted writes in the foreground do not invalidate the backdrop.
        key[3]=this.untargeted();
        key.push(doc.globalLight?.angle,doc.globalLight?.altitude);
        for(const l of scene.layers){key.push(contentRef(rasterRef(l)).id,maskRef(l)?contentRef(maskRef(l)!).id:0);for(const surface of [l.surface,l.maskSurface])key.push(surface?.tilesVersion??0);}
        // A lifted layer's stroke is drawn with the lift, also while it settles
        // after release: handed to the worker, the overlay switched it off the
        // tile pyramid onto the whole-view path, and the lift was dropped with
        // the layer still missing from the cells (it vanished on each click).
        // The tile pyramid shows cells from several scenes at once: those
        // already rendered without the lifted layers, and older ones that still
        // hold them. Waiting for the whole view before drawing the lift showed
        // the first kind bare (the layer vanished for ~200 ms on each click).
        // The lift goes exactly over the cells rendered while it was out of the
        // scene, onto the pyramid's own canvas at the level's scale: drawn at
        // the view's scale instead, it was resampled differently from the
        // cells around it and shifted as they turned over (it wobbled).
        const spansNow=():{from?:number;to?:number}[]=>{
          const rev=worker.sceneRevision;if(!lift||rev===null)return [];
          const open=lift.spans.at(-1)!;
          // An earlier span still open ends where this one begins.
          if(lift.active&&open.from===undefined){open.from=rev;for(const s of lift.spans)if(s!==open)s.to??=rev;}
          else if(!lift.active&&open.from!==undefined)open.to??=rev;
          return lift.spans.filter(s=>s.from!==undefined);
        };
        const under=lift?(c:CanvasRenderingContext2D,scale:number,ox:number,oy:number,w:number,h:number)=>{
          const cells=spansNow().flatMap(s=>worker.renderedIn(scene,s.from!,s.to??Infinity,view));if(!cells.length)return;
          const front=this.renderLifted(doc,ids,overlay,{rect:{x:ox/scale,y:oy/scale,w:w/scale,h:h/scale},scale});if(!front)return;
          c.save();c.beginPath();for(const r of cells)c.rect(r.x*scale-ox,r.y*scale-oy,r.w*scale,r.h*scale);c.clip();
          c.globalCompositeOperation=lift.blend;c.drawImage(front,0,0);c.restore();
        }:undefined;
        // A lifted layer's stroke is drawn with the lift, also while it settles
        // after release: handed to the worker, the overlay switched it off the
        // tile pyramid onto the whole-view path, and the lift was dropped with
        // the layer still missing from the cells.
        const workerOverlay=overlay&&(ids.has(overlay.layerId)||lift?.ids.has(overlay.layerId))?null:overlay;
        // While the cells the lift empties are rendered again, the screen keeps
        // the last whole frame, and turns to the new cells and the lift in one
        // frame once they are all in. Shown cell by cell, a soft eraser's mark
        // appeared in rectangles as each cell turned over (it wobbled).
        const shown=this.workerShown,unchanged=!!shown&&shown.target===target&&shown.scale===view.scale&&shown.rect.x===view.rect.x&&shown.rect.y===view.rect.y&&shown.rect.w===view.rect.w&&shown.rect.h===view.rect.h;
        if(lift?.active&&!lift.ready&&unchanged){
          worker.draw(scene,key,view,this.liftScratch??=newCanvas(1,1),workerOverlay,fast,under);
          // Off the pyramid there are no cells to hold for: the old rule below applies.
          if(worker.sceneRevision!==null){if(!worker.current){end({worker:true,held:true});return target;}lift.ready=true;}
        }
        worker.draw(scene,key,view,target,workerOverlay,fast,under);
        this.workerShown={target,rect:{...view.rect},scale:view.scale};
        if(worker.hasFrame){if(worker.current)doc.preview=undefined;
          if(lift&&worker.sceneRevision!==null){
            const settling=!!overlay&&lift.ids.has(overlay.layerId);
            if(!lift.active&&!settling&&(worker.current||!spansNow().length))this.lift=null;
          }else if(lift){
            if(lift.active&&worker.current)lift.ready=true;
            // Done: the exact frame is in, or nothing lifted was ever shown.
            if(!lift.active&&(worker.current||!lift.ready))this.lift=null;
            else if(lift.ready)this.drawLifted(doc,ids,overlay,view,target);
          }
          if(foreground.length){
          const renderer=this.foregroundRenderer??=new Compositor(this.epoch,this.untargeted),front=this.foregroundTarget??=newCanvas(1,1);
          // A single non-normal layer must blend against the actual backdrop,
          // not against transparency inside the foreground scratch canvas.
          const blend=foreground.length===1?foreground[0]!.blend:'source-over';
          const layers=blend==='source-over'?foreground:foreground.map(l=>Object.assign(snapshotLayer(l),{blend:'source-over' as const}));
          renderer.compositeView({...doc,arrows:undefined,matte:'transparent',preview:undefined,layers},overlay&&ids.has(overlay.layerId)?overlay:null,view,front,false);
          const c=ctx2d(target);c.save();c.globalCompositeOperation=blend;c.drawImage(front,0,0);c.restore();
        }
        if(arrowsLayer){
          const c=ctx2d(target);c.save();
          c.drawImage(arrowsLayer.canvas,(arrowsLayer.x-view.rect.x)*view.scale,(arrowsLayer.y-view.rect.y)*view.scale,arrowsLayer.canvas.width*scaleXOf(arrowsLayer)*view.scale,arrowsLayer.canvas.height*scaleYOf(arrowsLayer)*view.scale);
          c.restore();
        }}
        end({worker:true,foregroundLayers:foreground.length});return target;
      }
    }
    if (doc.preview) {
      const pending: Promise<void>[] = [];
      for(const layer of doc.layers) if(layer.visible) for(const surface of [layer.surface,layer.maskSurface]) if(surface){
        const r=layerRegion(layer,surface,view.rect,2);
        if(surface.entries(r).some(([,t])=>t.pending||(!t.hot&&t.solid===undefined))) pending.push(surface.ready(r));
      }
      if(pending.length){resizeCanvas(target,Math.ceil(view.rect.w*view.scale),Math.ceil(view.rect.h*view.scale));const c=ctx2d(target),x=doc.preview.width/doc.width,y=doc.preview.height/doc.height;c.drawImage(doc.preview,view.rect.x*x,view.rect.y*y,view.rect.w*x,view.rect.h*y,0,0,target.width,target.height);void Promise.all(pending).then(notifyTiles).catch(()=>{});end();return target;}
      doc.preview=undefined;
    }
    const cpuDoc = arrowsLayer ? { ...doc, layers: [...doc.layers, arrowsLayer] } : doc;
    const renderer = this.cellRenderer(view);
    renderer.groupSourceLayers.clear();renderer.groupSourceChildren.clear();
    for(const l of cpuDoc.layers){renderer.groupSourceLayers.set(l.id,l);if(l.parent!=null){let children=renderer.groupSourceChildren.get(l.parent);if(!children)renderer.groupSourceChildren.set(l.parent,children=[]);children.push(l);}}
    renderer.displayScale = view.scale;
    renderer.asyncStyles = interactive && cpuDoc.layers.length >= 256 && flag('styleWorkers') && renderer.asyncFx.available;
    if (renderer.displayMipRevision !== mipVersion()) {
      renderer.displayMipRevision = mipVersion(); renderer.drawnFrom = null; renderer.prevStructure = null;
    }
    renderer.pixelPreview = this.pixelPreview; renderer.fxDraft = view.scale < 1 || this.fxDraft;
    const key = [...this.signature(cpuDoc), mipVersion(),renderer.asyncRevision, fast ? 1 : 0], previous = this.viewFrame, r = view.rect, scale = view.scale;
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
      const transformed: DocState = { ...cpuDoc, arrows: undefined, width: strip.w, height: strip.h,
        layers: cpuDoc.layers.map(l => Object.assign(snapshotLayer(l), { x: (l.x - originX) * scale, y: (l.y - originY) * scale, scaleX: scaleXOf(l) * scale, scaleY: scaleYOf(l) * scale, styles: scaleStyle(l.styles, scale) ?? null })) };
      const live = overlay ? { ...overlay, takeDirty: overlay.bounds ? () => overlay.bounds!() : undefined } : null;
      renderer.viewSource = { doc, x: originX, y: originY, scale };
      const pixels = renderer.composite(transformed, live, !fast);
      c.clearRect(strip.x, strip.y, strip.w, strip.h); c.drawImage(pixels, strip.x, strip.y);
      // The strip's own redraw, back in document space, for the redraw overlay.
      const done = renderer.lastRegion;
      if (interactive && done) reportRedraw(rect(originX + done.x / scale, originY + done.y / scale, done.w / scale, done.h / scale), 'sync');
    }
    this.viewFrame = overlay ? null : { key, rect: { ...r }, scale, target };
    end(); return target;
  }

  // ------------------------------------------------------------ caching plan

  /** The last plan, kept while order, structure, focus and header are the same. */
  private planKept: { layers: readonly Layer[]; struct: number; nonPixel: number; focus: number | null; untargeted: number; w: number; h: number; matte: string; order: number[]; plan: Plan } | null = null;
  /** The layer list `plan` just refreshed revisions for, so `dirtyRegion` need not again. */
  private revRefreshed: readonly Layer[] | null = null;
  /**
   * Which top-level unit holds the focus (the stroke's layer, or else the
   * active one), and which run of units at the top is plain enough to be
   * flattened. A unit is a top-level item with the layers clipped to it.
   */
  private plan(doc: DocState, overlay: StrokeOverlay | null): Plan {
    if (!flag('revFrames')) { this.planKept = null; return this.buildPlan(doc, overlay); }
    if (this.revRefreshed !== doc.layers) refreshRevisions(doc.layers);
    this.revRefreshed = doc.layers;
    const s = revisionSerials(), focus = overlay ? overlay.layerId : doc.activeId, untargeted = this.untargeted(), k = this.planKept;
    if (k && k.layers === doc.layers && k.struct === s.struct && k.nonPixel === s.nonPixel && k.focus === focus && k.untargeted === untargeted && k.w === doc.width && k.h === doc.height && k.matte === doc.matte && k.order.length === doc.layers.length) {
      let same = true;
      for (let i = 0; i < doc.layers.length; i++) if (k.order[i] !== doc.layers[i]!.id) { same = false; break; }
      if (same) return k.plan;
    }
    const plan = this.buildPlan(doc, overlay);
    this.planKept = { layers: doc.layers, struct: s.struct, nonPixel: s.nonPixel, focus, untargeted, w: doc.width, h: doc.height, matte: doc.matte, order: doc.layers.map((l) => l.id), plan };
    return plan;
  }
  /** The plan, built by `compositorPlan.ts` from the indexes this frame already has. */
  private buildPlan(doc: DocState, overlay: StrokeOverlay | null): Plan {
    return buildPlan(doc, overlay, {
      children: (parent) => this.children(doc, parent),
      layerIndex: this.layerIndex(doc),
      untargeted: this.untargeted,
    });
  }

  // ------------------------------------------------------------ dirty regions

  /** Kept damage snapshots, by layer id, valid while the layer object and its revision hold. */
  private snapCache = new Map<number, { layer: Layer; rev: number; snap: Snap }>();
  private snapNonPixel = -1;
  private snapLayers: readonly Layer[] | null = null;
  /** The structure key of the last rebuild, reused while no layer changed structurally. */
  private structureKept: { layers: readonly Layer[]; struct: number; nonPixel: number; count: number; header: unknown[]; structure: unknown[]; styledGroup: boolean } | null = null;

  /** What `dirtyRegion` compares for one pixel layer. */
  private makeSnap(l: Layer, byId: Map<number, Layer>, pv: Compositor['pixelPreview']): Snap {
    let pad = 2 + Math.ceil(maxScaleOf(l));
    if (styleIsActive(l.styles)) pad += Math.ceil(styleReach(l.styles) + 3 * maxScaleOf(l));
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
    let area = !l.surface && l.solidFill ? rect(0, 0, 32768, 32768) : contentBounds(rasterRef(l));
    if (preview) area = union(area, rect(0, 0, preview.width / (pv!.scale ?? 1), preview.height / (pv!.scale ?? 1)));
    const shown = l.visible && l.opacity > 0;
    // Where the content's own origin sits: cropping moved it by (dx, dy) layer pixels.
    const frameOrigin = layerToDoc(placementOf(l), -pixels.dx, -pixels.dy);
    return {
      tiles: l.surface ? this.tileIds(l.surface) : null, tileCols: l.surface?.cols ?? 0,
      maskTiles: l.maskSurface ? this.tileIds(l.maskSurface) : null, maskCols: l.maskSurface?.cols ?? 0,
      pixels, mask: maskRef(l) ? contentRef(maskRef(l)!) : null, maskEnabled: l.maskEnabled,
      preview: preview ? contentRef(preview) : null,
      fx: frameOrigin.x, fy: frameOrigin.y,
      x: l.x, y: l.y, scaleX: scaleXOf(l), scaleY: scaleYOf(l), rotation: rotationOf(l), visible: l.visible, opacity: l.opacity, blend: l.blend,
      styles: l.styles, pad,
      reach: shown && area
        ? roundOut(boundsOf(placementOf(l), area.x, area.y, area.w, area.h), pad)
        : null,
    };
  }

  /** revCheck: a reused snapshot must equal the one built from scratch. */
  private checkSnap(l: Layer, kept: Snap, fresh: Snap): void {
    const r = (x: Rect | null) => x ? `${x.x},${x.y},${x.w},${x.h}` : 'null';
    const diff: string[] = [];
    for (const k of ['tileCols', 'maskCols', 'maskEnabled', 'fx', 'fy', 'x', 'y', 'scaleX', 'scaleY', 'rotation', 'visible', 'opacity', 'blend', 'styles', 'pad', 'tiles', 'maskTiles'] as const) if (kept[k] !== fresh[k]) diff.push(k);
    if (kept.pixels.id !== fresh.pixels.id || kept.pixels.dx !== fresh.pixels.dx || kept.pixels.dy !== fresh.pixels.dy) diff.push('pixels');
    if ((kept.mask?.id ?? 0) !== (fresh.mask?.id ?? 0)) diff.push('mask');
    if (r(kept.reach) !== r(fresh.reach)) diff.push('reach');
    if (diff.length) console.error('revCheck: kept damage snapshot is stale', l.id, l.name, diff.join(','));
  }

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
    const byId = this.layerIndex(doc);
    const pv = this.pixelPreview;

    // With revisions, a layer whose fields did not change keeps the snapshot
    // (and the structure key) of the frame before: the walk below then costs a
    // comparison per layer instead of bounds, placements and reaches for all.
    const revs = flag('revFrames'), check = revs && flag('revCheck');
    if (revs && this.revRefreshed !== doc.layers) refreshRevisions(doc.layers);
    this.revRefreshed = null;
    const serials = revs ? revisionSerials() : null;
    // A styled group pads its members' reach: any group or adjustment edit
    // invalidates every kept snapshot.
    // Kept for one layer list only: a partial document of the same layers (a
    // cell, a group render) has other ancestors, so other pads.
    if (serials && (serials.nonPixel !== this.snapNonPixel || this.snapLayers !== doc.layers || this.snapCache.size > 2 * doc.layers.length + 64)) { this.snapCache.clear(); this.snapNonPixel = serials.nonPixel; this.snapLayers = doc.layers; }

    // Everything structural, compared as one key, independent of order.
    const order: number[] = [];
    for (const l of doc.layers) order.push(l.id);
    const header = [doc.width, doc.height, doc.matte, this.untargeted()];
    const kept = this.structureKept;
    let structure: unknown[], styledGroup: boolean, bases: Map<number, number>;
    if (serials && kept && kept.layers === doc.layers && kept.struct === serials.struct && kept.nonPixel === serials.nonPixel && kept.count === order.length && sameKey(kept.header, header)) {
      structure = kept.structure; styledGroup = kept.styledGroup;
      bases = this.prevStructure === kept.structure && sameIds(this.prevOrder, 0, order, 0, order.length) ? this.prevBases : clipBases(doc);
    } else {
      structure = [...header];
      styledGroup = false;
      const sorted = [...doc.layers].sort((a, b) => a.id - b.id);
      for (const l of sorted) {
        const layerKey: unknown[] = [l.id, l.kind, l.parent ?? null, l.clip === true];
        if (!isPixelLayer(l)) {
          if (l.kind === 'group' && styleIsActive(l.styles)) styledGroup = true;
          layerKey.push(
            l.visible, l.opacity, l.blend, l.passThrough !== false, idOf(l.styles),
            l.adjustment ? JSON.stringify(l.adjustment) : null,
            maskRef(l) ? contentRef(maskRef(l)!).id : 0, l.maskEnabled, l.kind==='group'?0:contentRef(rasterRef(l)).id,
            // A group's origin places its mask.
            l.x, l.y, l.scaleX, l.scaleY, l.rotation,
          );
        }
        structure.push(...layerKey);
      }
      bases = clipBases(doc);
      this.structureKept = serials ? { layers: doc.layers, struct: serials.struct, nonPixel: serials.nonPixel, count: order.length, header, structure, styledGroup } : null;
    }

    // Snapshot every pixel layer.
    const snaps = new Map<number, Snap>();
    for (const l of doc.layers) {
      if (!isPixelLayer(l)) continue;
      if (serials && !(pv && pv.layerId === l.id)) {
        const hit = this.snapCache.get(l.id);
        if (hit && hit.layer === l && hit.rev === layerRev(l)) {
          // Read once above: flag() per layer was 4096 lookups a frame.
          if (check) this.checkSnap(l, hit.snap, this.makeSnap(l, byId, pv));
          snaps.set(l.id, hit.snap);
          continue;
        }
      }
      const snap = this.makeSnap(l, byId, pv);
      snaps.set(l.id, snap);
      if (serials && !(pv && pv.layerId === l.id)) this.snapCache.set(l.id, { layer: l, rev: layerRev(l), snap });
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
      // Unit caches hold each unit's own rendering; only the unit whose
      // content changed needs its tiles dropped.
      const base = u < 0 ? undefined : plan.bases[u];
      if (base === undefined) this.unitDirtyAll = union(this.unitDirtyAll, r);
      else this.unitDirty.set(base, union(this.unitDirty.get(base) ?? null, r)!);
    };
    const everything = { region: all, below: all, group: all, all: true };

    // The live stroke: what it laid down since the last frame.
    const mapped = (s: Snap, r: Rect, ox: number, oy: number): Rect =>
      roundOut(boundsOf({ x: ox, y: oy, scaleX: s.scaleX, scaleY: s.scaleY, rotation: s.rotation }, r.x, r.y, r.w, r.h), s.pad);
    // The mask's own origin: its crop offset, carried through the layer's plane.
    const maskOrigin = (s: Snap, mask: ContentRef): [number, number] => {
      const o = layerToDoc({ x: s.x, y: s.y, scaleX: s.scaleX, scaleY: s.scaleY, rotation: s.rotation }, -mask.dx, -mask.dy);
      return [o.x, o.y];
    };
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
      const headerUnchanged = !!prevStructure && sameKey(prevStructure.slice(0, 4), structure.slice(0, 4));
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
      // The same snapshot object: the layer's revision did not move.
      if (a === b) continue;
      if (!a.reach && !b.reach) continue;
      const both = union(a.reach, b.reach);
      if (
        a.fx !== b.fx || a.fy !== b.fy || a.scaleX !== b.scaleX || a.scaleY !== b.scaleY || a.rotation !== b.rotation || a.visible !== b.visible || a.opacity !== b.opacity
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
          // A shared map means no tile changed since the last frame; walking
          // every layer's tile list here was the per-frame cost that made
          // thousand-layer documents feel slow.
          if (a.tiles !== b.tiles) {
            const keys = new Set([...a.tiles.keys(), ...b.tiles.keys()]);
            for (const key of keys) if (a.tiles.get(key) !== b.tiles.get(key)) add(mapped(b, rect(key % b.tileCols * 256, Math.floor(key / b.tileCols) * 256, 256, 256), b.fx, b.fy), id);
          }
        } else add(both, id);
        continue;
      }
      // The same content, but a tile a commit left pending has its pixels now.
      if (px === null && a.tiles && b.tiles && a.tiles !== b.tiles && a.tileCols === b.tileCols) {
        for (const key of new Set([...a.tiles.keys(), ...b.tiles.keys()])) if (a.tiles.get(key) !== b.tiles.get(key)) add(mapped(b, rect(key % b.tileCols * 256, Math.floor(key / b.tileCols) * 256, 256, 256), b.fx, b.fy), id);
      }
      if (px) add(mapped(b, px, b.fx, b.fy), id);
      if (a.mask && b.mask) {
        const mk = changeBetween(a.mask, b.mask);
        if (mk === undefined) { add(both, id); continue; }
        // A mask only shows or hides the layer's own pixels.
        if (mk) add(intersect(mapped(b, mk, ...maskOrigin(b, b.mask)), both), id);
        else if (mk === null && a.maskTiles && b.maskTiles && a.maskTiles !== b.maskTiles && a.maskCols === b.maskCols) {
          for (const key of new Set([...a.maskTiles.keys(), ...b.maskTiles.keys()])) if (a.maskTiles.get(key) !== b.maskTiles.get(key)) add(intersect(mapped(b, rect(key % b.maskCols * 256, Math.floor(key / b.maskCols) * 256, 256, 256), ...maskOrigin(b, b.mask)), both), id);
        }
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
    this.indexedDoc = doc; this.childIndex = childrenIndex(doc.layers); this.reachBounds.clear();this.indexedLayers.clear();
    this.groupStyleKeys.clear();this.asyncFx.retain(new Set(doc.layers.map(l=>l.id)));
    for (const l of doc.layers) {
      this.indexedLayers.set(l.id,l);
    }
  }
  private children(doc: DocState, parent: number | null): Layer[] {
    return this.indexedDoc === doc ? this.childIndex.get(parent) ?? [] : childrenOf(doc, parent);
  }
  /** The layer index `indexChildren` just built, or a fresh one for an unindexed doc. */
  private layerIndex(doc: DocState): Map<number, Layer> {
    return this.indexedDoc === doc ? this.indexedLayers : new Map(doc.layers.map((l) => [l.id, l] as const));
  }
  private stylePixelKey(l:Layer):unknown[]{
    const key:unknown[]=[l.id,l.scaleX,l.scaleY,l.rotation,l.maskEnabled,idOf(l.styles),this.epoch(),l.kind==='group'?0:contentRef(rasterRef(l)).id,maskRef(l)?contentRef(maskRef(l)!).id:0];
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
      let local = l.surface ? l.surface.bounds() : l.solidFill ? rect(0, 0, 32768, 32768) : contentBounds(rasterRef(l));
      if (l.kind === 'adjustment') {
        if (!l.maskEnabled || !maskRef(l)) area = undefined;
        else {
          const mask = l.maskSurface ? l.maskSurface.bounds() : contentBounds(l.mask!);
          local = intersect(local, mask);
          if(overlay?.layerId===l.id&&overlay.target==='mask')local=l.surface?l.surface.bounds():contentBounds(rasterRef(l));
        }
      }
      if (area !== undefined && local) area = boundsOf(placementOf(l),local.x,local.y,local.w,local.h);
      if (area !== undefined && overlay?.layerId === l.id && overlay.target === 'pixels') {
        area = union(area,boundsOf(placementOf(l),overlay.originX??0,overlay.originY??0,overlay.buffer.width,overlay.buffer.height));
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
    this.overlayUnit = overlay ? plan.unit.get(overlay.layerId) ?? -1 : -1;
    const c = ctx2d(this.output);
    c.save();
    c.imageSmoothingQuality = 'high';
    c.beginPath();
    c.rect(region.x, region.y, region.w, region.h);
    c.clip();
    if (plan.split > 0) {
      // Everything under the focus, as drawing it would leave the output.
      this.stats.belowRebuilt = this.below.ensure(region, (area) => {
        const b = ctx2d(this.below.canvas);
        b.save();
        b.imageSmoothingQuality = 'high';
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
    // would be held for the rest of the session. Gather the live ids once
    // instead of scanning the whole stack for every cached effect.
    if (this.fx.size && !this.keepAbsentFx) {
      const live = new Set<number>();
      for (const l of doc.layers) if (styleIsActive(l.styles)) live.add(l.id);
      for (const cache of [this.fx, this.uprights] as Map<number, unknown>[]) for (const id of cache.keys()) if (!live.has(id)) cache.delete(id);
    }
    // Kept per layer id with nothing else removing them, so deleted layers'
    // boxes piled up. Only past one entry per layer, so no frame pays for this.
    if (this.boundedStyleBoxes.size > doc.layers.length && !this.keepAbsentFx) {
      const present = new Set(doc.layers.map(l => l.id));
      for (const id of this.boundedStyleBoxes.keys()) if (!present.has(id)) this.boundedStyleBoxes.delete(id);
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

  private buffer(doc: DocState, depth: number, slot: number, full = false, regional = false): HTMLCanvasElement {
    const i = depth * 4 + slot;
    let b = this.buffers[i];
    if (!b) { b = trackCanvas(typeof document==='undefined'?newReadableCanvas(1,1):newCanvas(1, 1), 'compositor'); this.buffers[i] = b; }
    const r = this.region ?? rect(0, 0, doc.width, doc.height);
    const small = regional || (flag('regionBuffers') && !full);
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
    g.imageSmoothingQuality = 'high';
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
  /**
   * Photoshop's crossfade for a pass-through group below full opacity:
   * backdrop × (1 − k) + (backdrop with the children drawn on it) × k.
   *
   * Only over the region being drawn, mapped through the target's transform:
   * outside it the children drew nothing. It reads the target back twice, so
   * it costs what a readback costs; only translucent or masked pass-through
   * groups pay. `mask` cuts an opaque context in the target's coordinates to
   * the group's mask: k is then the opacity times the mask at each pixel.
   */
  private crossfade(c: CanvasRenderingContext2D, k: number, draw: () => void, mask?: (m: CanvasRenderingContext2D) => void): void {
    const canvas = c.canvas as HTMLCanvasElement, t = c.getTransform();
    let box = rect(0, 0, canvas.width, canvas.height);
    if (this.region) {
      const r = this.region, xs: number[] = [], ys: number[] = [];
      for (const [x, y] of [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]] as const) { const p = t.transformPoint({ x, y }); xs.push(p.x); ys.push(p.y); }
      const x0 = Math.floor(Math.min(...xs)) - 1, y0 = Math.floor(Math.min(...ys)) - 1;
      const hit = intersect(box, rect(x0, y0, Math.ceil(Math.max(...xs)) + 1 - x0, Math.ceil(Math.max(...ys)) + 1 - y0));
      if (!hit) { draw(); return; }
      box = hit;
    }
    // One rounding, as the unit cache's single blit has: two canvas draws
    // (copy at 1 − k, then lighter at k) round twice and land 2 levels off.
    // The mix is premultiplied, and a pixel the children did not change is
    // left exactly as it was.
    const before = c.getImageData(box.x, box.y, box.w, box.h).data;
    draw();
    let cover: Uint8ClampedArray | null = null;
    if (mask) {
      const m = ctx2d(newReadableCanvas(box.w, box.h));
      m.fillRect(0, 0, box.w, box.h);
      m.setTransform(t.a, t.b, t.c, t.d, t.e - box.x, t.f - box.y);
      mask(m);
      cover = m.getImageData(0, 0, box.w, box.h).data;
    }
    const image = c.getImageData(box.x, box.y, box.w, box.h), after = image.data;
    let changed = false;
    for (let i = 0; i < after.length; i += 4) {
      const ba = before[i + 3]!, ca = after[i + 3]!;
      if (before[i] === after[i] && before[i + 1] === after[i + 1] && before[i + 2] === after[i + 2] && ba === ca) continue;
      changed = true;
      const amount = cover ? k * cover[i + 3]! / 255 : k, a = ba + (ca - ba) * amount;
      if (a <= 0) { after[i] = after[i + 1] = after[i + 2] = after[i + 3] = 0; continue; }
      for (let j = 0; j < 3; j++) after[i + j] = Math.round((before[i + j]! * ba + (after[i + j]! * ca - before[i + j]! * ba) * amount) / a);
      after[i + 3] = Math.round(a);
    }
    if (changed) c.putImageData(image, box.x, box.y);
  }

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
      const candidates = l.clip ? [] : clipped.filter((k) => k.visible && k.opacity > 0);
      // Followers are picked against the region being drawn when the body
      // runs: a unit cache widens it to whole tiles, and a follower that only
      // reaches the padding must still be drawn there or the tile is cached
      // without it.
      //
      // `cached` means the target is the unit's own cache, not the output: the
      // unit's opacity and blend belong to the blit that follows, so that they
      // meet the backdrop in one step exactly as the uncached path does. What
      // goes into the cache is the unit's content at full strength.
      const body = (target: CanvasRenderingContext2D, cached = false): void => {
        const shown = candidates.filter((k) => this.reaches(k, overlay));
        if (l.kind === 'adjustment') {
          this.drawAdjustment(target, doc, l, overlay, shown, depth + 1);
          return;
        }
        // A cached clipped unit always takes the clipping buffer, so every
        // tile bakes the same way whatever followers reach it.
        if (!shown.length && !(cached && candidates.length)) {
          this.drawItem(target, doc, cached ? Object.assign(snapshotLayer(l), { opacity: 1, blend: 'source-over' as const }) : l, overlay, depth);
          return;
        }
        const parentRegion = this.region, reach = this.layerReach(l, overlay);
        const unitRegion = reach === undefined ? parentRegion : intersect(parentRegion, reach && roundOut(reach, 2));
        if (!unitRegion) return;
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
        target.save();
        target.globalAlpha = cached ? 1 : l.opacity;
        target.globalCompositeOperation = cached ? 'source-over' : l.blend;
        this.drawBuffer(target, buf);
        target.restore();
        } finally { this.region = parentRegion; }
      };
      if (parent === null && this.cacheableUnit(l, doc, unit, candidates.length > 0)) this.drawUnitCached(c, doc, l, body, candidates.length > 0);
      else body(c);
    }
  }

  /**
   * Whether this top-level unit renders the same whatever is under it, and so
   * can be drawn into its own canvas once and blitted back with its blend.
   * A unit's own blend is fine (it bakes as the source and re-applies at the
   * blit); what breaks is content that reads the backdrop: an adjustment, a
   * non-normal layer inline in a pass-through group, a styled group's effects.
   */
  private cacheableUnit(l: Layer, doc: DocState, unit: number, clipped: boolean): boolean {
    if (this.displayScale === null || this.pixelPreview || this.asyncStyles || !this.region) return false;
    if (this.overlayUnit === unit) return false;
    if (l.kind === 'adjustment') return false;
    // A Pass Through group ignores its blend when drawn inline but not through
    // a clipping buffer, so which one a tile took would change its pixels.
    if (clipped && l.kind === 'group' && l.passThrough !== false) return false;
    // Without a clipping buffer, effects draw with their own blend modes
    // against the backdrop and cannot be flattened into one source.
    if (!clipped && styleIsActive(l.styles)) return false;
    if (l.kind !== 'group') return true;
    return this.confinedGroup(l, doc, 0);
  }

  private confinedGroup(l: Layer, doc: DocState, depth: number): boolean {
    if (depth > 24) return false;
    if (styleIsActive(l.styles)) return false;
    // Isolation cuts the contents off the backdrop. A mask or a lowered opacity
    // does not: they mix what the contents made of it back with the backdrop.
    if (l.passThrough === false) return true;
    for (const child of this.children(doc, l.id)) {
      if (child.clip || !child.visible || child.opacity <= 0) continue;
      if (child.kind === 'adjustment') return false;
      if (styleIsActive(child.styles)) return false;
      if (child.kind === 'group') { if (!this.confinedGroup(child, doc, depth + 1)) return false; continue; }
      if (child.blend !== 'source-over') return false;
    }
    return true;
  }

  /**
   * Draw a unit through its cache, rebuilding only its invalid tiles.
   *
   * The cache holds the unit's own content, at full strength: its opacity and
   * blend are applied once, here, against the real backdrop. Baking them into
   * the cache instead would round the unit down to 8-bit premultiplied pixels
   * twice — once inside the cache, once when it is blitted — where the
   * uncached path rounds once, which moved a translucent group by one level in
   * a channel on the CPU rasterizer. See `drawUnits`'s `body`.
   */
  private drawUnitCached(c: CanvasRenderingContext2D, doc: DocState, l: Layer, body: (target: CanvasRenderingContext2D, cached: boolean) => void, clipped: boolean): void {
    const region = this.region!;
    let entry = this.unitCaches.get(l.id);
    if (!entry) {
      entry = { cache: new TileCache(), bytes: 0, used: 0 };
      this.unitCaches.set(l.id, entry);
    }
    entry.used = ++this.unitUsed;
    entry.cache.prepare(doc.width, doc.height, [doc.width, doc.height]);
    const bytes = entry.cache.canvas.width * entry.cache.canvas.height * 4;
    this.unitBytes += bytes - entry.bytes;
    entry.bytes = bytes;
    this.evictUnitCaches();
    entry.cache.ensure(region, (area) => {
      const g = ctx2d(entry!.cache.canvas);
      g.save();
      g.imageSmoothingQuality = 'high';
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';
      g.beginPath();
      g.rect(area.x, area.y, area.w, area.h);
      g.clip();
      g.clearRect(area.x, area.y, area.w, area.h);
      const outer = this.region;
      this.region = area;
      try { body(g, true); } finally { this.region = outer; }
      g.restore();
    });
    c.save();
    // The same mode `drawItem` would composite this unit with, applied here
    // instead of inside the cache.
    c.globalAlpha = l.opacity;
    c.globalCompositeOperation = !clipped && l.kind === 'group' && l.passThrough !== false ? 'source-over' : l.blend;
    c.drawImage(entry.cache.canvas, 0, 0);
    c.restore();
  }

  private evictUnitCaches(): void {
    const budget = 96 << 20;
    while (this.unitBytes > budget && this.unitCaches.size > 1) {
      let oldest: number | null = null, used = Infinity;
      for (const [id, e] of this.unitCaches) if (e.used < used) { used = e.used; oldest = id; }
      if (oldest === null) break;
      this.unitBytes -= this.unitCaches.get(oldest)!.bytes;
      this.unitCaches.delete(oldest);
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
      const area = intersect(rect(0, 0, l.maskSurface.width, l.maskSurface.height), rect((r.x - l.x) / scaleXOf(l), (r.y - l.y) / scaleYOf(l), r.w / scaleXOf(l), r.h / scaleYOf(l)));
      if (area) l.maskSurface.draw(m, area, l.x + area.x * scaleXOf(l) - r.x, l.y + area.y * scaleYOf(l) - r.y, scaleXOf(l), scaleYOf(l));
    } else if (l.mask) m.drawImage(l.mask, l.x - r.x, l.y - r.y, l.mask.width * scaleXOf(l), l.mask.height * scaleYOf(l));
    const active = overlay?.layerId === l.id ? overlay : null;
    if (active?.target === 'mask') {
      m.save(); m.globalAlpha = active.alpha; m.globalCompositeOperation = active.mode;
      m.drawImage(active.buffer, l.x + (active.originX ?? 0) * scaleXOf(l) - r.x, l.y + (active.originY ?? 0) * scaleYOf(l) - r.y, active.buffer.width * scaleXOf(l), active.buffer.height * scaleYOf(l));
      m.restore();
    }
    g.save(); g.globalCompositeOperation = 'destination-in'; g.drawImage(mask, r.x, r.y); g.restore();
  }

  /**
   * A layer whose plane is turned, drawn through its own matrix.
   *
   * Every other path here solves for a document rectangle and an axis-aligned
   * scale, which a turned layer has neither of. This one keeps the pixels in
   * the layer's own grid and turns the context instead, so the result is exact
   * at any angle. A turned layer with effects goes through `upright` instead.
   *
   * Only the layer pixels the region being drawn can reach are laid out, and
   * at the density they are shown at: drawing the whole layer at full size
   * cost a layer-sized canvas per frame, however little of it was in view.
   */
  private turnedPlane = trackCanvas(newReadableCanvas(1, 1), 'compositor');
  private turnedMask = trackCanvas(newReadableCanvas(1, 1), 'compositor');
  private drawTurned(c: CanvasRenderingContext2D, l: Layer, active: StrokeOverlay | null): void {
    const width = l.surface?.width ?? l.canvas.width, height = l.surface?.height ?? l.canvas.height;
    const place = placementOf(l);
    // Two pixels of halo: the bilinear filter reads one past the edge it draws.
    const box = this.region ? regionToLayer(place, width, height, this.region, 2) : rect(0, 0, width, height);
    if (!box) return;
    // Pixels laid out per layer pixel: what this output shows of the layer (a
    // view's scale is already folded into the layer's, see compositeView), and
    // never above full size.
    // Magnitudes: a flipped axis is negative, and density cannot be.
    const k = Math.min(1, Math.max(Math.abs(scaleXOf(l)), Math.abs(scaleYOf(l))));
    const pw = Math.max(1, Math.ceil(box.w * k)), ph = Math.max(1, Math.ceil(box.h * k));
    const layOut = (g: CanvasRenderingContext2D): void => { g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, pw, ph); g.setTransform(k, 0, 0, k, -box.x * k, -box.y * k); g.imageSmoothingQuality = 'high'; };
    const plane = this.turnedPlane; resizeCanvas(plane, pw, ph);
    const p = ctx2d(plane); layOut(p);
    if (l.surface) l.surface.draw(p, box, box.x, box.y, 1);
    else p.drawImage(l.canvas, 0, 0);
    if (active?.target === 'pixels') {
      p.save(); p.globalAlpha = active.alpha; p.globalCompositeOperation = active.mode;
      p.drawImage(active.buffer, active.originX ?? 0, active.originY ?? 0, active.buffer.width, active.buffer.height);
      p.restore();
    }
    if (l.maskEnabled && (l.maskSurface || l.mask)) {
      const mask = this.turnedMask; resizeCanvas(mask, pw, ph);
      const mc = ctx2d(mask); layOut(mc);
      if (l.maskSurface) l.maskSurface.draw(mc, box, box.x, box.y, 1);
      else mc.drawImage(l.mask!, 0, 0, width, height);
      if (active?.target === 'mask') {
        mc.save(); mc.globalAlpha = active.alpha; mc.globalCompositeOperation = active.mode;
        mc.drawImage(active.buffer, active.originX ?? 0, active.originY ?? 0, active.buffer.width, active.buffer.height);
        mc.restore();
      }
      p.save(); p.setTransform(1, 0, 0, 1, 0, 0); p.globalCompositeOperation = 'destination-in';
      p.drawImage(mask, 0, 0); p.restore();
    }
    const m = matrixOf(place);
    c.save();
    c.globalAlpha = l.opacity;
    c.globalCompositeOperation = l.blend;
    c.imageSmoothingQuality = 'high';
    c.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
    c.translate(box.x, box.y); c.scale(1 / k, 1 / k);
    c.drawImage(plane, 0, 0);
    c.restore();
  }

  /** One layer or group into `c`, with its own opacity and blend. */
  private drawItem(c: CanvasRenderingContext2D, doc: DocState, layer: Layer, overlay: StrokeOverlay | null, depth: number): void {
    if (layer.kind === 'adjustment') {
      this.drawAdjustment(c, doc, layer, overlay);
      return;
    }
    if (layer.kind === 'group') {
      this.drawGroupItem(c, doc, layer, overlay, depth);
      return;
    }
    const pv = this.pixelPreview;
    const l = pv && pv.layerId === layer.id ? previewLayer(layer, pv) : layer;
    const active = overlay && overlay.layerId === l.id ? overlay : null;
    // A turned plane has no document rectangle and no single scale. A flipped
    // one (a negative scale, which the Transform tool makes when a side is
    // dragged past the opposite one) has a document rectangle of negative
    // width: the axis-aligned paths below intersect it with the layer and get
    // nothing, so the layer vanished. The matrix draws both exactly. A styled
    // flip keeps its own path, which places its effects with signed scales.
    if (rotationOf(l) !== 0 && styleIsActive(l.styles)) { this.drawStyled(c, l, this.resolve(l, active, doc), !!active); return; }
    if (rotationOf(l) !== 0 || (!styleIsActive(l.styles) && (scaleXOf(l) < 0 || scaleYOf(l) < 0))) { this.drawTurned(c, l, active); return; }
    if(l.surface&&this.region&&!active&&this.boundedStyle(l)){
      const pad=Math.ceil(4*styleReach(l.styles!)/maxScaleOf(l))+8;
      const area=regionToLayer(placementOf(l),l.surface.width,l.surface.height,this.region,pad);
      if(!area)return;
      const pixels=l.surface.materialize(area),p=ctx2d(pixels);
      if(l.maskEnabled){if(l.maskSurface){p.globalCompositeOperation='destination-in';p.drawImage(l.maskSurface.materialize(area),0,0);}else if(l.mask){p.globalCompositeOperation='destination-in';p.drawImage(l.mask,-area.x,-area.y);}}
      const body=Object.defineProperties(snapshotLayer(l),{canvas:{configurable:true,writable:true,value:pixels},mask:{configurable:true,writable:true,value:null}});
      body.surface=undefined;body.maskSurface=undefined;body.x=l.x+area.x*scaleXOf(l);body.y=l.y+area.y*scaleYOf(l);
      const b=this.boundedStyleBoxes.get(l.id)?.box;
      const box=b?{x0:b.x0-area.x,y0:b.y0-area.y,x1:b.x1-area.x,y1:b.y1-area.y}:undefined;
      // A cropped style render obeys the same cap as every other zoomed-out
      // frame: uncapped, each damaged frame paid a full-resolution distance/blur
      // map per styled layer, which is a second per frame in the compressed view.
      const capPad=styleReach(l.styles!)+3;
      const capScreen=this.displayScale!==null&&this.displayScale<1?Math.max(64,(pixels.width*scaleXOf(l)+2*capPad)*(pixels.height*scaleYOf(l)+2*capPad)):null;
      const capLimit=capScreen===null?Infinity:this.fxDraft?Math.min(DRAFT_FX_PIXELS,capScreen):capScreen*(stylePatterned(l.styles!)?FX_OVERSAMPLE_PATTERN:FX_OVERSAMPLE);
      const styled=renderStyle(pixels,l.styles!,maxScaleOf(l),capLimit,this.light,box);
      this.drawStyleResult(c,body,pixels,styled);return;
    }
    if (l.surface && !maskRef(l) && !active && !styleIsActive(l.styles) && !(pv && pv.layerId === l.id)) {
      const whole = rect(0, 0, l.surface.width, l.surface.height);
      const area = this.region ? intersect(whole, rect((this.region.x - l.x) / scaleXOf(l), (this.region.y - l.y) / scaleYOf(l), this.region.w / scaleXOf(l), this.region.h / scaleYOf(l))) : whole;
      if (area) { c.save(); c.globalAlpha = l.opacity; c.globalCompositeOperation = l.blend;
        l.surface.draw(c, area, l.x + area.x * scaleXOf(l), l.y + area.y * scaleYOf(l), scaleXOf(l), scaleYOf(l)); c.restore(); }
      return;
    }
    if (l.surface && !styleIsActive(l.styles) && (active || l.maskSurface)) {
      const viewport=this.region??rect(0,0,doc.width,doc.height),reach=this.layerReach(l,overlay);
      const r=reach===undefined?viewport:intersect(viewport,reach&&roundOut(reach,2));if(!r)return;
      const pixels = newReadableCanvas(r.w,r.h), p=ctx2d(pixels);
      const area = intersect(rect(0,0,l.surface.width,l.surface.height),rect((r.x-l.x)/scaleXOf(l),(r.y-l.y)/scaleYOf(l),r.w/scaleXOf(l),r.h/scaleYOf(l)));
      if(area) l.surface.draw(p,area,l.x+area.x*scaleXOf(l)-r.x,l.y+area.y*scaleYOf(l)-r.y,scaleXOf(l),scaleYOf(l));
      if(active?.target==='pixels'){p.save();p.globalAlpha=active.alpha;p.globalCompositeOperation=active.mode;p.drawImage(active.buffer,l.x+(active.originX??0)*scaleXOf(l)-r.x,l.y+(active.originY??0)*scaleYOf(l)-r.y,active.buffer.width*scaleXOf(l),active.buffer.height*scaleYOf(l));p.restore();}
      if(l.maskSurface && (l.maskEnabled||active?.target==='mask')){
        const mask=newReadableCanvas(r.w,r.h),m=ctx2d(mask);if(area)l.maskSurface.draw(m,area,l.x+area.x*scaleXOf(l)-r.x,l.y+area.y*scaleYOf(l)-r.y,scaleXOf(l),scaleYOf(l));
        if(active?.target==='mask'){m.save();m.globalAlpha=active.alpha;m.globalCompositeOperation=active.mode;m.drawImage(active.buffer,l.x+(active.originX??0)*scaleXOf(l)-r.x,l.y+(active.originY??0)*scaleYOf(l)-r.y,active.buffer.width*scaleXOf(l),active.buffer.height*scaleYOf(l));m.restore();}
        p.globalCompositeOperation='destination-in';p.drawImage(mask,0,0);
      }
      c.save();c.globalAlpha=l.opacity;c.globalCompositeOperation=l.blend;c.drawImage(pixels,r.x,r.y);c.restore();return;
    }
    if (!l.surface && l.solidFill && l.x === 0 && l.y === 0 && scaleXOf(l) === 1 && scaleYOf(l) === 1 && !maskRef(l) && !active && !styleIsActive(l.styles) && !(pv && pv.layerId === l.id)) {
      const r = this.region ?? rect(0, 0, doc.width, doc.height);
      c.save();
      c.globalAlpha = l.opacity;
      c.globalCompositeOperation = l.blend;
      c.fillStyle = l.solidFill;
      c.fillRect(r.x, r.y, r.w, r.h);
      c.restore();
      return;
    }
    const source = this.resolve(l, active, doc);
    if (styleIsActive(l.styles)) {
      this.drawStyled(c, l, source, active !== null);
      return;
    }
    c.save();
    c.globalAlpha = l.opacity;
    c.globalCompositeOperation = l.blend;
    const origin = this.resolvedOrigin.get(source) ?? { x: 0, y: 0 };
    const mip = this.displayScale !== null && flag('layerMips') && source === l.canvas && !active ? mipFor(source, maxScaleOf(l)) : { image: source };
    c.drawImage(mip.image, l.x + origin.x * scaleXOf(l), l.y + origin.y * scaleYOf(l), source.width * scaleXOf(l), source.height * scaleYOf(l));
    c.restore();
  }

  /** Cache the complete silhouette in document coordinates, never a camera crop.
   * Effects keep their separate blend operations: flattening a multiply shadow
   * against transparency would change its interaction with the real backdrop. */
  private drawGroupResult(c:CanvasRenderingContext2D,layer:Layer):boolean{
    const view=this.viewSource!,src=view.doc,root=this.groupSourceLayers.get(layer.id);if(!root?.styles)return false;
    const members:Layer[]=[],inside=new Set<number>([root.id]);
    const collect=(id:number,depth=0)=>{if(depth>64)return;for(const child of this.groupSourceChildren.get(id)??[]){if(inside.has(child.id))continue;inside.add(child.id);members.push(child);if(child.kind==='group')collect(child.id,depth+1);}};collect(root.id);
    const light=src.globalLight??DEFAULT_LIGHT;
    const key:unknown[]=[src.width,src.height,light.angle,light.altitude,idOf(root.styles),root.x,root.y,root.scaleX,root.scaleY,root.rotation,root.frame?.x,root.frame?.y,root.frame?.w,root.frame?.h,root.maskEnabled,maskRef(root)?contentRef(maskRef(root)!).id:0];
    // Frames after the shared fields: a layer's frame is only this cache's
    // concern, and the handoff's rule is that a variant appends in coda.
    for(const l of members){layerKey(key,l,this.groupResultIds);key.push(l.frame?.x,l.frame?.y,l.frame?.w,l.frame?.h);for(const surface of [l.surface,l.maskSurface])key.push(surface?.sceneIdentity());}
    // One result per power-of-two resolution at or above the view scale, not
    // only at document resolution: editing a member rebuilds the group, and
    // at overview zoom a full-resolution rebuild composed 16-25 times the
    // pixels shown, seconds per edit on a large group. Crops and zooms within
    // one step still share a result.
    const step=Math.min(1,Math.pow(2,Math.ceil(Math.log2(view.scale)-1e-9))),slot=`${root.id}@${step}`;
    let hit=this.groupResults.get(slot);
    if(!hit||!sameKey(hit.key,key)){
      const copy=Object.assign(snapshotLayer(root),{parent:undefined,clip:false,styles:null,opacity:1,blend:'source-over' as const,passThrough:false,visible:true});
      // One renderer for every rebuild: the members keep their effect results
      // across rebuilds, so moving one child recomputes that child's effects,
      // not those of every styled layer in the group.
      const mini:DocState={...src,matte:'transparent',preview:undefined,layers:[...members,copy]},renderer=this.groupRenderer??=(()=>{const r=new Compositor(()=>0);r.keepAbsentFx=true;return r;})();
      renderer.indexChildren(mini);const reach=renderer.layerReach(copy,null),area=reach===undefined?rect(0,0,src.width,src.height):intersect(rect(0,0,src.width,src.height),reach&&roundOut(reach,2));
      if(!area)return true;
      // Account for the body, effect planes and mip chains before allocating.
      const budget=tileBudget()/4,pad=styleReach(root.styles)+3;
      let scale=step;while(scale>step/4&&(area.w+2*pad)*(area.h+2*pad)*scale*scale*48>budget)scale/=2;
      if((area.w+2*pad)*(area.h+2*pad)*scale*scale*48>budget||area.w*scale>16384||area.h*scale>16384)return false;
      const pixels=newReadableCanvas(1,1);
      if(scale===1)renderer.compositeBand(mini,area,pixels);
      else renderer.compositeView(mini,null,{rect:area,scale},pixels,false);
      const styles=scaleStyle(root.styles,scale)!;
      this.styleRenders++;styleRenderCount++;const styled=renderStyle(pixels,styles,1,Infinity,light);
      const planes:NonNullable<typeof hit>['planes']=[];
      if(styled){
        const x=styled.ox*styled.res,y=styled.oy*styled.res,w=styled.width*styled.res,h=styled.height*styled.res;
        const plane=(f:FxDraw)=>({canvas:f.canvas,mips:[],x,y,w,h,alpha:f.alpha,blend:f.blend});
        planes.push(...styled.below.map(plane));
        if(styled.inner.length){const size=bodySize(styled),body=newReadableCanvas(size.w,size.h);assembleBody(body,pixels,styled,styles.fillOpacity);planes.push({canvas:body,mips:[],x,y,w:size.w,h:size.h,alpha:1,blend:null});}
        else planes.push({canvas:pixels,mips:[],x:0,y:0,w:pixels.width,h:pixels.height,alpha:styles.fillOpacity,blend:null});
        planes.push(...styled.above.map(plane));
      }
      // A chain of half-size reductions avoids the single-step 1:8 resample
      // that loses thin silhouettes. The assembled body is reused as well.
      let bytes=0;for(const plane of planes){trackCanvas(plane.canvas,'fx');bytes+=canvasBytes(plane.canvas);let image=plane.canvas;
        while(image.width>1||image.height>1){const mip=newReadableCanvas(Math.max(1,Math.ceil(image.width/2)),Math.max(1,Math.ceil(image.height/2))),g=ctx2d(mip);g.imageSmoothingQuality='high';g.drawImage(image,0,0,mip.width,mip.height);plane.mips.push(mip);trackCanvas(mip,'fx');bytes+=canvasBytes(mip);image=mip;}}

      if(hit){this.groupResultBytes-=hit.bytes;this.groupResults.delete(slot);}
      while(this.groupResultBytes+bytes>budget&&this.groupResults.size){let oldest:string|null=null,used=Infinity;for(const [id,e]of this.groupResults)if(e.used<used){used=e.used;oldest=id;}this.groupResultBytes-=this.groupResults.get(oldest!)!.bytes;this.groupResults.delete(oldest!);}
      if(bytes>budget)return false;
      hit={key,planes,area,scale,bytes,used:++this.groupResultUse};this.groupResults.set(slot,hit);this.groupResultBytes+=bytes;
    }
    hit.used=++this.groupResultUse;
    const k=view.scale/hit.scale,x=(hit.area.x-view.x)*view.scale,y=(hit.area.y-view.y)*view.scale;
    const level=Math.max(0,Math.floor(-Math.log2(k)));
    for(const plane of hit.planes){const image=level?plane.mips[Math.min(level,plane.mips.length)-1]??plane.canvas:plane.canvas;
      c.save();c.imageSmoothingQuality='high';c.globalAlpha=layer.opacity*plane.alpha;c.globalCompositeOperation=plane.blend??layer.blend;c.drawImage(image,x+plane.x*k,y+plane.y*k,plane.w*k,plane.h*k);c.restore();}
    return true;
  }

  /** A group into `c`: pass-through inline, or isolated through its own buffer. */
  private drawGroupItem(c: CanvasRenderingContext2D, doc: DocState, layer: Layer, overlay: StrokeOverlay | null, depth: number): void {
    const parentRegion=this.region,reach=this.layerReach(layer,overlay);
    if(parentRegion&&reach!==undefined){const clipped=intersect(parentRegion,reach&&roundOut(reach,2));if(!clipped)return;this.region=clipped;}
    try {
    if(this.viewSource&&!overlay&&!this.pixelPreview&&flag('groupFxCache')&&styleIsActive(layer.styles)&&this.drawGroupResult(c,layer))return;
    const styled = styleIsActive(layer.styles), masked = groupMasked(layer);
    // The destination remains clipped to damage; effect input must retain
    // the complete group silhouette, including pixels outside that damage.
    // A view strip is a crop of the document: the body reaches past it by the
    // effects' size (a shadow cast in from just outside), up to the document.
    const view=styled?this.viewSource:null,whole=view?rect(-view.x*view.scale,-view.y*view.scale,view.doc.width*view.scale,view.doc.height*view.scale):rect(0,0,doc.width,doc.height);
    const within=view?intersect(whole,roundOut(rect(0,0,doc.width,doc.height),Math.ceil(styleReach(layer.styles!)+3))):whole;
    if(styled)this.region=reach===undefined?within:intersect(within!,reach&&roundOut(reach,2));
    if(styled&&!this.region)return;
    // Pass Through: the contents blend straight into what is below, exactly
    // as if the group were not there. Below full opacity it is Photoshop's
    // crossfade: the children compose over the backdrop at their own opacity,
    // and the result is mixed back with the backdrop by the group's. (Not the
    // opacity multiplied into each child: overlapping children would show
    // through each other, and an adjustment inside would ignore it.) For an
    // isolated group the crossfade is the same as laying its buffer down at
    // its opacity, which is what the path below does.
    if (layer.passThrough !== false && !styled) {
      // A mask is that same mix, by its own amount at each pixel: an adjustment
      // inside reaches what is below the group, through the group's mask.
      const draw = (): void => this.drawChildren(c, doc, layer.id, overlay, depth + 1);
      if (layer.opacity >= 1 && !masked) draw();
      else this.crossfade(c, layer.opacity, draw, masked ? (m) => this.applyGroupMask(m, doc, layer, overlay) : undefined);
      return;
    }
    const buf = this.buffer(doc, depth, 3, styled && !view, !!view);
    this.drawChildren(ctx2d(buf), doc, layer.id, overlay, depth + 1);
    // A group mask hides the whole group's contents.
    if (masked) this.applyGroupMask(ctx2d(buf), doc, layer, overlay);
    if (styled) {
      // The assembled scratch canvas is reused by different groups. Its
      // identity alone cannot name its pixels. Compare the complete subtree
      // before reusing effects; unchanged groups need not recompute all FX
      // whenever a different layer is painted or a layer is added.
      const r=this.region,origin=this.bufferOrigins.get(buf)??{x:0,y:0};
      // Cut by the strip, the body's own pixels no longer span the group:
      // fills laid over its bounds take them from the whole group instead.
      const cut=reach===undefined||(reach!==null&&!contains(this.region!,intersect(whole,reach)??reach));
      const content=view&&cut&&styleUsesBox(layer.styles!)?this.groupContentBox(view,layer,origin,reach??undefined):undefined;
      const inputs:unknown[]=[doc.width,doc.height,r?.x,r?.y,r?.w,r?.h,origin.x,origin.y,content?.x0,content?.y0,content?.x1,content?.y1,this.displayScale,this.light.angle,this.light.altitude,...this.styleInputKey(layer),...this.groupStyleKey(layer.id)];
      if(overlay){let id:number|null=overlay.layerId;for(let n=0;id!==null&&n<64;n++){if(id===layer.id){inputs.push(contentRef(overlay.buffer).id,overlay.layerId,overlay.target,overlay.alpha,overlay.mode,overlay.originX,overlay.originY);break;}id=this.indexedLayers.get(id)?.parent??null;}}
      if(!sameKey(this.groupFxInputs.get(layer.id)??null,inputs))this.fx.delete(layer.id);
      this.groupFxInputs.set(layer.id,inputs);
      const known = reach === undefined ? rect(0,0,buf.width,buf.height) : reach === null ? null : intersect(rect(reach.x-origin.x,reach.y-origin.y,reach.w,reach.h), this.region ? rect(this.region.x-origin.x,this.region.y-origin.y,this.region.w,this.region.h) : rect(0,0,doc.width,doc.height));
      markEmpty(buf); if (known) markDirty(buf, known);
      // Spreading a tiled group invokes its mask getter and allocates the
      // full document raster. This temporary styled body needs no source mask.
      const body = Object.defineProperties(snapshotLayer(layer), {
        canvas: { configurable: true, writable: true, value: buf },
        mask: { configurable: true, writable: true, value: null },
      });
      body.x = origin.x; body.y = origin.y; body.scaleX = 1; body.scaleY = 1; body.rotation = 0;
      this.drawStyled(c, Object.assign(body, { opacity: layer.opacity }), buf, false, content);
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
    const area = intersect(roundOut(rect((R.x-l.x)/scaleXOf(l), (R.y-l.y)/scaleYOf(l), R.w/scaleXOf(l), R.h/scaleYOf(l)), 2), rect(0,0,width,height));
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
    ctx2d(result).drawImage(pixels,l.x+area.x*scaleXOf(l)-R.x,l.y+area.y*scaleYOf(l)-R.y,area.w*scaleXOf(l),area.h*scaleYOf(l));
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
    if (flag('glAdjust') && l.blend === 'source-over' && !clipped.length && overlay?.layerId !== l.id && !this.cpuComposites.has(c.canvas as HTMLCanvasElement)) {
      const source = newReadableCanvas(R.w, R.h);
      ctx2d(source).drawImage(c.canvas, origin.x - R.x, origin.y - R.y);
      let mask: HTMLCanvasElement | null = null;
      if (maskRef(l) && l.maskEnabled && (l.surface || l.maskSurface)) {
        mask = this.tiledAdjustmentCoverage(l, R, null);
      } else if (l.mask && l.maskEnabled) {
        mask = newReadableCanvas(R.w, R.h); const m = ctx2d(mask);
        m.drawImage(l.canvas, l.x - R.x, l.y - R.y, l.canvas.width * scaleXOf(l), l.canvas.height * scaleYOf(l));
        m.globalCompositeOperation = 'destination-in';
        m.drawImage(l.mask, l.x - R.x, l.y - R.y, l.mask.width * scaleXOf(l), l.mask.height * scaleYOf(l));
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
      // Children adjust this buffer, which the 2D blend below reads back;
      // routing them through the GPU would force a round trip per child.
      this.cpuComposites.add(adjusted);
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
      const m = newReadableCanvas(R.w, R.h);
      const mc = ctx2d(m);
      mc.translate(-R.x, -R.y);
      if (!active && l.mask && !l.solidFill && rotationOf(l) === 0 && scaleXOf(l) === 1 && scaleYOf(l) === 1 && Number.isInteger(l.x) && Number.isInteger(l.y)) {
        // Unscaled, on the pixel grid, no stroke: the body cut by the mask,
        // built for the region only. The same two 1:1 draws `resolve` makes,
        // without first doing them over the whole layer every frame.
        mc.drawImage(l.canvas, l.x, l.y);
        mc.globalCompositeOperation = 'destination-in';
        mc.drawImage(l.mask, l.x, l.y);
      } else {
        const resolved = this.resolve(l, active, doc);
        // resolve multiplies the mask by layer pixels; the virtual body is opaque.
        const origin = this.resolvedOrigin.get(resolved) ?? { x: 0, y: 0 };
        mc.drawImage(resolved, l.x + origin.x * scaleXOf(l), l.y + origin.y * scaleYOf(l), resolved.width * scaleXOf(l), resolved.height * scaleYOf(l));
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
  drawStyled(c: CanvasRenderingContext2D, l: Layer, pixels: HTMLCanvasElement, live: boolean, contentBox?: Bounds): void {
    if (rotationOf(l) !== 0) {
      const up = this.upright(l, pixels, live);
      if (up) this.drawStyleResult(c, up.layer, up.pixels, this.styled(up.layer, up.pixels, live, up.box));
      return;
    }
    let styled:StyledLayer|null;
    if(this.asyncStyles&&this.asyncFx.available&&l.styles){
      const r=this.region,key=[...this.stylePixelKey(l),this.light.angle,this.light.altitude,live?this.frameNumber:0];
      if(l.kind==='group')key.push(...this.styleInputKey(this.indexedLayers.get(l.id)??l),this.indexedDoc?.width,this.indexedDoc?.height,r?.x,r?.y,r?.w,r?.h,...this.groupStyleKey(l.id));
      const pad=styleReach(l.styles)+3,limit=this.fxDraft?Math.max(64,Math.min(DRAFT_FX_PIXELS,(pixels.width*scaleXOf(l)+2*pad)*(pixels.height*scaleYOf(l)+2*pad))):Infinity;
      const result=this.asyncFx.get(l.id,key,pixels,l.styles,maxScaleOf(l),limit,this.light);
      // Pending: the last finished effects, stretched to the pixels the layer
      // has now, like a transform preview. Bare only when there are none yet.
      const stale=result.pending?result.stale:null;
      if(stale){const kx=pixels.width/stale.w,ky=pixels.height/stale.h,r=stale.result;this.drawStyleResult(c,l,pixels,{...r,ox:r.ox*kx,oy:r.oy*ky,width:r.width*kx,height:r.height*ky});return;}
      if(result.pending){c.save();c.globalAlpha=l.opacity*l.styles.fillOpacity;c.globalCompositeOperation=l.blend;c.drawImage(pixels,l.x,l.y,pixels.width*scaleXOf(l),pixels.height*scaleYOf(l));c.restore();return;}
      styled=result.result;
    }else styled = this.styled(l, pixels, live, contentBox);
    this.drawStyleResult(c,l,pixels,styled);
  }

  private drawStyleResult(c:CanvasRenderingContext2D,l:Layer,pixels:HTMLCanvasElement,styled:StyledLayer|null):void{
    if (!styled || !l.styles) return;
    // The effects are computed on the layer's own grid: back out with its
    // scale on each axis, as the body is, so a stretched layer and its
    // effects stay one picture (the GPU engine places them the same way).
    const s = scaleXOf(l) * styled.res, sY = scaleYOf(l) * styled.res;
    const X = l.x + styled.ox * s;
    const Y = l.y + styled.oy * sY;
    const draw = (fx: FxDraw, W: number, H: number): void => {
      c.save();
      c.globalAlpha = l.opacity * fx.alpha;
      c.globalCompositeOperation = fx.blend;
      c.drawImage(fx.canvas, X, Y, W, H);
      c.restore();
    };
    const W = styled.width * s;
    const H = styled.height * sY;
    for (const fx of styled.below) draw(fx, W, H);
    // The body is always full resolution, whatever the effects were drawn at.
    const body = bodySize(styled);
    if (!styled.inner.length) {
      // No interior effects: the body is the pixels at fill opacity, drawn
      // straight, without assembling a copy first.
      c.save(); c.globalAlpha = l.opacity * l.styles.fillOpacity; c.globalCompositeOperation = l.blend;
      c.drawImage(pixels, l.x, l.y, pixels.width * scaleXOf(l), pixels.height * scaleYOf(l)); c.restore();
      for (const fx of styled.above) draw(fx, W, H);
      return;
    }
    const reduced = this.displayScale !== null && this.displayScale < 1 && styled.res > 1;
    // One scratch for every styled layer: grown, never shrunk, since
    // reallocating it per layer cost as much as assembling the bodies.
    const bw = reduced ? styled.width : body.w, bh = reduced ? styled.height : body.h, b = this.bodyScratch;
    if (b.width < bw || b.height < bh) resizeCanvas(b, Math.max(b.width, bw), Math.max(b.height, bh));
    assembleBody(b, pixels, styled, l.styles.fillOpacity, reduced ? 1/styled.res : 1, bw, bh);
    c.save(); c.globalAlpha = l.opacity; c.globalCompositeOperation = l.blend;
    c.drawImage(b, 0, 0, bw, bh, X, Y, body.w * scaleXOf(l), body.h * scaleYOf(l)); c.restore();
    for (const fx of styled.above) draw(fx, W, H);
  }

  /** The layer's styled frame, computed or cached, without drawing it. */
  peek(l: Layer, pixels: HTMLCanvasElement, contentBox?: Bounds): StyledLayer | null {
    return styleIsActive(l.styles) ? this.styled(l, pixels, false, contentBox) : null;
  }

  private uprights = new Map<number, { key: unknown[]; pixels: HTMLCanvasElement; box: Bounds; at: Rect }>();
  /**
   * A turned layer as an upright one: its resolved `pixels` turned onto
   * document pixels, at the place they are seen. Effects computed on it follow
   * the document's light, and cost nothing again while the layer only moves.
   */
  upright(l: Layer, pixels: HTMLCanvasElement, live = false): { layer: Layer; pixels: HTMLCanvasElement; box: Bounds } | null {
    const key = this.stylePixelKey(l);
    let kept = live ? undefined : this.uprights.get(l.id);
    if (!kept || !sameKey(kept.key, key)) {
      const known = exactBounds(ctx2d(pixels).getImageData(0, 0, pixels.width, pixels.height).data, pixels.width, pixels.height);
      if (!known) return null;
      const at = uprightBox(l, known);
      const turned = trackCanvas(newCanvas(at.w, at.h), 'compositor'), t = ctx2d(turned);
      t.imageSmoothingQuality = 'high';
      drawPlaced(t, { ...placementOf(l), x: -at.x, y: -at.y }, pixels);
      kept = { key, pixels: turned, box: { x0: 0, y0: 0, x1: at.w, y1: at.h }, at };
      if (!live) {
        this.uprights.delete(l.id); this.uprights.set(l.id, kept);
        while (this.uprights.size > 64) this.uprights.delete(this.uprights.keys().next().value!);
      }
    }
    const layer = Object.defineProperties(snapshotLayer(l), {
      canvas: { configurable: true, writable: true, value: kept.pixels }, mask: { configurable: true, writable: true, value: null },
    });
    layer.surface = undefined; layer.maskSurface = undefined;
    layer.x = l.x + kept.at.x; layer.y = l.y + kept.at.y; layer.scaleX = 1; layer.scaleY = 1; layer.rotation = 0;
    return { layer, pixels: kept.pixels, box: kept.box };
  }

  private styled(l: Layer, pixels: HTMLCanvasElement, live: boolean, contentBox?: Bounds): StyledLayer | null {
    this.fxUsed.set(l.id, this.frameNumber);
    const epoch = this.epoch();
    const light = this.light;
    const draft = live || this.fxDraft;
    // A view scaled the layer and its style lengths by the same factor, and
    // effects are computed on the layer's own pixel grid: unless a zoomed-out
    // view caps them to screen size, the result is the same at every zoom.
    // Keyed on the unscaled pair, one result serves every zoom level instead
    // of every wheel step recomputing every effect. (A group's body is drawn
    // at view resolution, so its effects do depend on the zoom.)
    const origin = l.kind !== 'group' && (this.displayScale === null || this.displayScale >= 1) ? styleScaleOf(l.styles!) : undefined;
    const styles = origin ? origin.base : l.styles!, scale = origin ? maxScaleOf(l) / origin.k : maxScaleOf(l);
    const list = this.fx.get(l.id) ?? [], e = list.find(x => x.styles === styles && Math.abs(x.scale - scale) <= 1e-9 * scale);
    const same = e !== undefined && e.styles === styles && Math.abs(e.scale - scale) <= 1e-9 * scale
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
      ? Math.max(64, (pixels.width*scaleXOf(l)+2*pad)*(pixels.height*scaleYOf(l)+2*pad)) : Infinity;
    // Zoomed out, a settled frame is still one effect sample per view pixel:
    // exact for what is shown, and final. Only a draft also trades size for time.
    let limit = draft ? Math.min(adaptive, screen) : screen * (stylePatterned(l.styles!) ? FX_OVERSAMPLE_PATTERN : FX_OVERSAMPLE);
    // Zoomed in, a group's body is magnified view pixels: its effects need no
    // more detail than the document has, which is what the full-size picture
    // shows enlarged. Without the cap they cost the zoom squared, again at
    // every zoom step.
    if (l.kind === 'group' && this.displayScale !== null && this.displayScale > 1) {
      const known = contentBounds(pixels);
      if (known) limit = Math.min(limit, Math.max(4096, ((known.w + 2 * pad) * (known.h + 2 * pad)) / (this.displayScale * this.displayScale)));
    }
    const t = performance.now();
    this.styleRenders++; styleRenderCount++;
    const result = renderStyle(pixels, styles, scale, limit, light, contentBox);
    if (result) for (const fx of [...result.below, ...result.inner, ...result.above]) trackCanvas(fx.canvas, 'fx');
    const ms = performance.now() - t;
    const work = result ? result.width * result.height : 0;
    if (work > 0) {
      const per = ms / work;
      this.fxCost.set(l.id, cost === undefined ? per : cost * 0.6 + per * 0.4);
    }
    if (e) list.splice(list.indexOf(e), 1);
    if (list.length >= 4) list.pop();
    this.fx.set(l.id, list);
    list.unshift({
      canvas: l.canvas,
      mask: l.mask,
      maskEnabled: l.maskEnabled,
      styles,
      scale,
      light,
      epoch,
      live,
      final: !live && (!draft || result === null || result.res <= 1),
      // A zoomed-out result is final for this view scale only; `scale` keys it.
      result,
      ms,
    });
    return result;
  }

  private resolvedOrigin = new WeakMap<HTMLCanvasElement, { x: number; y: number }>();

  private resolveRegion(l: Layer, overlay: StrokeOverlay | null): HTMLCanvasElement | null {
    if (!this.region || styleIsActive(l.styles) || !flag('resolveRegion')) return null;
    const r = intersect(roundOut(rect((this.region.x - l.x) / scaleXOf(l) - 2, (this.region.y - l.y) / scaleYOf(l) - 2,
      this.region.w / scaleXOf(l) + 4, this.region.h / scaleYOf(l) + 4)), rect(0, 0, l.canvas.width, l.canvas.height));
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
    markDirty(this.pixelScratch);
    this.resolvedOrigin.set(this.pixelScratch, r);
    return this.pixelScratch;
  }

  /** The layer's final pixels: its own, plus any live stroke, minus its mask. */
  private resolve(l: Layer, overlay: StrokeOverlay | null, doc?: DocState): HTMLCanvasElement {
    const regional = !l.surface && !l.solidFill && (overlay || (l.mask && l.maskEnabled)) && this.resolveRegion(l, overlay);
    if (regional) return regional;
    this.resolvedOrigin.delete(this.pixelScratch);
    this.resolvedOrigin.delete(this.maskedScratch);
    if (l.surface && !styleIsActive(l.styles)) {
      const full = rect(0,0,l.surface.width,l.surface.height);
      const area = this.region ? intersect(full, roundOut(rect((this.region.x-l.x)/scaleXOf(l),(this.region.y-l.y)/scaleYOf(l),this.region.w/scaleXOf(l),this.region.h/scaleYOf(l)),2)) : full;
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

    if (!overlay && !hasMask && !l.solidFill) return l.canvas;

    // Start from the layer's pixels, adding a live pixel stroke if there is one.
    let pixels: HTMLCanvasElement = l.canvas;
    if (!l.surface && l.solidFill) {
      const w = Math.max(1, doc?.width ?? this.viewSource?.doc.width ?? l.canvas.width);
      const h = Math.max(1, doc?.height ?? this.viewSource?.doc.height ?? l.canvas.height);
      resizeCanvas(this.pixelScratch, w, h);
      const p = ctx2d(this.pixelScratch);
      p.clearRect(0, 0, w, h);
      p.fillStyle = l.solidFill;
      p.fillRect(0, 0, w, h);
      if (paintingPixels) {
        p.save();
        p.globalAlpha = overlay!.alpha;
        p.globalCompositeOperation = overlay!.mode;
        p.drawImage(overlay!.buffer, overlay!.originX ?? 0, overlay!.originY ?? 0);
        p.restore();
      }
      markDirty(this.pixelScratch);
      pixels = this.pixelScratch;
    } else if (paintingPixels) {
      resizeCanvas(this.pixelScratch, Math.max(l.canvas.width, overlay!.buffer.width), Math.max(l.canvas.height, overlay!.buffer.height));
      const p = ctx2d(this.pixelScratch);
      p.clearRect(0, 0, this.pixelScratch.width, this.pixelScratch.height);
      p.drawImage(l.canvas, 0, 0);
      p.save();
      p.globalAlpha = overlay!.alpha;
      p.globalCompositeOperation = overlay!.mode;
      p.drawImage(overlay!.buffer, overlay!.originX ?? 0, overlay!.originY ?? 0);
      p.restore();
      // Shared scratches: their recorded bounds must describe this layer.
      markDirty(this.pixelScratch);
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
      markDirty(this.maskScratch);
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
    markDirty(this.maskedScratch, contentBounds(pixels));
    return this.maskedScratch;
  }
}

/**
 * The layer pixels a document area reaches, padded by `pad`. A turned plane is
 * mapped back through its matrix: dividing by the axes alone gives the box the
 * layer would cover unturned, and the tiles the turn swings in stay cold.
 */
function layerRegion(l: Layer, surface: TiledSurface, area: Rect, pad: number): Rect {
  if (rotationOf(l) !== 0 || scaleXOf(l) < 0 || scaleYOf(l) < 0) return regionToLayer(placementOf(l), surface.width, surface.height, area, pad) ?? rect(0, 0, 0, 0);
  return rect((area.x - l.x) / scaleXOf(l) - pad, (area.y - l.y) / scaleYOf(l) - pad, area.w / scaleXOf(l) + 2 * pad, area.h / scaleYOf(l) + 2 * pad);
}

/** Document space to a layer's own pixel space. */
export function toLayerSpace(p: { x: number; y: number }, l: Layer): { x: number; y: number } {
  return docToLayer(placementOf(l), p.x, p.y) ?? { x: p.x - l.x, y: p.y - l.y };
}
