import {ctx2d,resizeCanvas,contentRef,newCanvas} from '../core/canvas';
import {layerMeta,docMeta,type DocMeta} from '../io/project';
import {allFlags,flag} from '../core/flags';
import {intersect,rect,union,type Rect} from '../core/rect';
import {tracer,Track} from '../core/trace';
import {reportRedraw} from '../core/redraws';
import {TiledSurface,type Tile} from '../core/tiles/surface';
import {ensureHot,pinTile,ensureWasmTile,ensureWasmTilesBatch} from '../core/tiles/residency';
import {wasmTier} from '../core/tiles/wasmTier';
import type {AlphaBox} from '../core/tiles/alphaBox';
import {warmBudget} from '../core/budget';
import {sameLayer,type LayerMessage,type SentLayer} from '../core/viewWorker';
import {layerRev,refreshRevisions,revisionsFresh} from '../core/revisions';
import {currentDragSession} from '../core/layerDrag';
import {currentLiveRecipePreview,type LiveRecipePreview,type RecipeNode} from './recipes';
import type {EngineTransformBox} from './transformOverlay';
import {layerById} from '../core/layerIndex';
import {canUseSharedTileSlab} from '../core/tiles/sharedSlab';
import {drawsDirectly} from '../core/layerTree';
import {maxScaleOf,placementOf,regionToLayer} from '../core/transform';
import {levelForScale} from './pages';
import {resolutionStep} from './graph';
import type {DocState,Layer,StrokeOverlay} from '../core/types';
type View={rect:Rect;scale:number};
/** A tile the engine does not hold yet: a copy of its bitmap, solid colour, store handle, or missing placeholder. */
export interface EngineTile {id:number;width:number;height:number;state?:'ready'|'missing';bitmap?:ImageBitmap;solid?:number;storeId?:number;opaque?:boolean;
  /** The exact box of its pixels, when known (Tile.alphaBox): unsent, the engine read every tile back to find it. */
  box?:AlphaBox|null}
/** A surface by its tile ids; the engine already holds most of them. */
export interface EngineSurface {id:number;width:number;height:number;fill:number;tiles:[number,number][]}
/** A live stroke: either a cropped RGBA bitmap or 1-byte coverage bytes for GPU StrokeShader (Part 8.3). */
export interface EngineOverlay {layerId:number;target:'pixels'|'mask';alpha:number;mode:GlobalCompositeOperation;originX?:number;originY?:number;width:number;height:number;cropX:number;cropY:number;bitmap?:ImageBitmap;coverageBytes?:ArrayBuffer;coverageSabOffset?:number;coverageSabLen?:number;coverageX?:number;coverageY?:number;coverageW?:number;coverageH?:number;colorWord?:number;bounds:Rect|null;reset:boolean}
export interface EngineSwap {id:number;width:number;height:number;storeId?:number;solid?:number;bitmap?:ImageBitmap;opaque?:boolean;box?:AlphaBox|null}
/**
 * Whether a view at `scale` can read a layer's tiles whole rather than reduced:
 * its groups are drawn at the step above it, and the grid of a styled layer is
 * a little finer than that step (the room it leaves around the layer).
 */
const drawnWhole=(scale:number,layerScale:number,styled=false):boolean=>levelForScale(resolutionStep(scale)*layerScale*(styled?1.2:1))===0;
/** Tiles whose pixels are sent along: what the store holds unpacked (a quarter of its budget), no more. */
const wholeRoomNow=():number=>Math.floor(warmBudget()*.25*.9/(256*256*4));
export interface EngineDrag {serial:number;ids?:number[];matrix:[number,number,number,number,number,number]}
export interface EngineRequest {id:number;view?:View;doc?:DocMeta;order?:number[];orderUnchanged?:boolean;layers?:LayerMessage[];surfaces?:EngineSurface[];tiles?:EngineTile[];flags?:Record<string,boolean|number>;overlay?:EngineOverlay|null;strokeSab?:SharedArrayBuffer;drag?:EngineDrag|null;recipePreview?:{layerId:number;node:RecipeNode}|null;draft?:boolean;lose?:boolean;
  /** Tiles the engine already holds as bitmaps or missing placeholders, now readable. */
  swaps?:EngineSwap[];
  /** Nothing to draw: get the device and its shaders ready. */
  warm?:true;
  /** Not a job of its own: end the exact frame with this id early, a gesture is waiting. */
  hurry?:number;
  /** Monotonic view epoch counter (3.6): supersedes older in-flight/queued jobs. */
  viewEpoch?:number;
  /** Optional pointer position in document coordinates for tile settling priority (3.2). */
  pointerDoc?:{x:number;y:number}|null;
  /** Item 27: True when settling a pure camera/zoom change (unchanged scene) so tiles can sharpen progressively from pointerDoc outwards. */
  sharpenFromPointer?:boolean;
  /** Disable frame time budget on this job to guarantee settled-frame termination (N0.5). */
  noBudget?:boolean;
  /** N4: Low-priority idle pre-warm of Under/Moved/Over sections for these selected layer IDs. */
  warmSelectionIds?:number[];
  /** N14.1: Low-priority idle pre-render of a 1-tile ring around the viewport (no bitmap returned). */
  warmViewRing?:boolean;
  /** 8.1: Direct OffscreenCanvas transferred to the worker when gpuDirectCanvas is enabled. */
  directCanvas?:OffscreenCanvas;
  /** Where the frame goes besides or instead of a bitmap: 'seed' to both, 'show' to the transferred canvas alone. */
  direct?:'seed'|'show';
  /** 8.3: Transform bounding box drawn in the same WebGPU submit as the layers. */
  transformBox?:EngineTransformBox|null;
  /** Render to internal offscreen canvas and return an ImageBitmap (used by picture() thumbnail). */
  readBitmap?:boolean}
export interface EngineReply {id:number;bitmap?:ImageBitmap;/** Presented by the worker itself: no bitmap. */direct?:boolean;/** The worker's own canvas holds this frame too. */seeded?:boolean;width?:number;height?:number;view?:View;draft?:boolean;renderMs?:number;stats?:Record<string,number>;memory?:Record<string,number>;  error?:string;lost?:boolean;unsupported?:string;
  /** Missing tile IDs that prevented some screen cells from updating (Part 3). */
  waitingTiles?:number[];
  /** The job named something the engine does not hold. */
  desync?:string;
  /** The layers behind `unsupported`, each the root of the subtree involved. */
  unsupportedBy?:{id:number;name:string;reason:string}[];
  /** The device refused this frame (memory, validation). Not an engine failure. */
  deferred?:string;
  /** The frame was interrupted or hit its time budget (0.1); finished nodes were kept and the host keeps showing the previous frame. */
  abandoned?:boolean;
  /** The stroke's surface was rebuilt in the engine: send the whole overlay again. */
  overlayResend?:boolean}
/** How long the view stays on the CPU after a lost device, before asking again. */
export const GPU_REVIVE_MS=1500;
let factory:(()=>Worker)|null=null;
export function setEngineWorkerFactory(value:()=>Worker):void{factory=value;}
export function engineWorkerAvailable():boolean{return !!factory&&typeof navigator!=='undefined'&&!!navigator.gpu;}
const sameView=(a:View,b:View):boolean=>a.scale===b.scale&&a.rect.x===b.rect.x&&a.rect.y===b.rect.y&&a.rect.w===b.rect.w&&a.rect.h===b.rect.h;
const same=(a:unknown[]|null|undefined,b:unknown[])=>!!a&&a.length===b.length&&a.every((v,i)=>v===b[i]);
/**
 * Which tiles the engine holds, counted by the surfaces that use them.
 *
 * Rebuilding this as a set meant visiting every tile of the document for each
 * staging, on every frame of a drag. A staging now records only what it changes,
 * on top of the state it was built from, so a prediction that is dropped leaves
 * that state alone. `commit` folds the changes in once the engine has taken them.
 */
class TileRefs {
  private counts=new Map<number,number>();
  constructor(private parent:TileRefs|null=null){}
  private count(id:number):number{return (this.counts.get(id)??0)+(this.parent?.count(id)??0);}
  has(id:number):boolean{return this.count(id)>0;}
  shift(list:readonly number[],by:1|-1):void{for(const id of list)this.counts.set(id,(this.counts.get(id)??0)+by);}
  commit():void{
    const parent=this.parent;if(!parent)return;parent.commit();
    for(const [id,by] of this.counts){const n=(parent.counts.get(id)??0)+by;if(n>0)parent.counts.set(id,n);else parent.counts.delete(id);}
    this.counts=parent.counts;this.parent=null;
  }
  /** Every held id. Walks the whole document: diagnostics and revCheck only. */
  ids():Set<number>{
    const out=this.parent?this.parent.ids():new Set<number>();
    for(const id of this.counts.keys())if(this.has(id))out.add(id);else out.delete(id);
    return out;
  }
  get size():number{return this.parent?this.ids().size:this.counts.size;}
}
/**
 * What the engine is known to hold: the layers, surfaces and tiles of the last
 * staging it took, and how this client names surfaces.
 *
 * A staging is built from one of these and returns the next one, so a staging
 * can be prepared while the previous frame is still rendering (flag
 * enginePipeline) without touching what the engine actually holds: a prediction
 * that is dropped or fails leaves the committed state alone.
 */
interface EngineState {
  order: number[];
  layers: Map<number, SentLayer>;
  surfaces: Set<number>;
  tiles: TileRefs;
  surfaceIds: Map<string, number>;
  surfaceTiles: Map<number, number[]>;
  serial: number;
}
const contains=(a:Rect,b:Rect)=>b.x>=a.x-1e-6&&b.y>=a.y-1e-6&&b.x+b.w<=a.x+a.w+1e-6&&b.y+b.h<=a.y+a.h+1e-6;
const objects=new WeakMap<object,number>();let serial=0;
let engineSession=0;
function objectId(o:object|undefined|null):number{if(!o)return 0;let id=objects.get(o);if(!id){id=++serial;objects.set(o,id);}return id;}
const yieldToInput=()=>{const scheduler=(globalThis as unknown as {scheduler?:{yield():Promise<void>}}).scheduler;return scheduler?scheduler.yield():new Promise<void>(resolve=>setTimeout(resolve,0));};
// Layers kept as a canvas (tiles off) get a tiled copy per content version.
const fromCanvas=new WeakMap<HTMLCanvasElement,{id:number;surface:TiledSurface}>();
function tiledOf(l:Layer,mask:boolean):TiledSurface|undefined{
  const tiled=mask?l.maskSurface:l.surface;if(tiled)return tiled;
  const canvas=mask?l.mask:l.canvas;if(!canvas)return;
  const id=contentRef(canvas).id,hit=fromCanvas.get(canvas);if(hit?.id===id)return hit.surface;
  const surface=TiledSurface.fromCanvas(canvas);fromCanvas.set(canvas,{id,surface});return surface;
}
/**
 * The view composed by the GPU render graph in a worker. The worker owns the
 * device, the scene and the graph; frames come back as GPU-backed bitmaps of
 * the WebGPU OffscreenCanvas, shown without reading pixels back.
 *
 * Only the latest request matters: one job is in flight, and the next takes
 * whatever is wanted when it ends. A camera move inside the last frame, which
 * is rendered with a margin, is only a CSS move of that frame.
 */
export class GPUEngineClient {
  available=true;
  /** Why the current scene stays on the CPU, or null. */
  unsupported:string|null=null;
  /** The layers behind that refusal, so the view can name one. */
  unsupportedBy:{id:number;name:string;reason:string}[]=[];
  /** When a frame showing a new document state (not only a camera move) was presented. */
  changePresentedAt=0;
  private worker:Worker|null=null;private busy=false;private next=0;private generation=0;private viewEpoch=0;private budgetSliceStreak=0;private warmTimer:number|undefined;private ringTimer:number|undefined;private zoomTimer:number|undefined;
  /** True while a GPU engine frame is currently in flight. */
  get isBusy():boolean{return this.busy;}
  private transport:'worker'|'store'|null=null;
  private readonly storeSession=++engineSession;
  /** `drag`, `recipe`: as they were when the frame was asked for, so a job never mixes them with another state of the document. */
  private wanted:{doc:DocState;key:unknown[];view:View;overlay:StrokeOverlay|null;overlayKey:unknown[];fast:boolean;drag:EngineDrag|null;dragKey:string;recipe:LiveRecipePreview|null;transformBox:EngineTransformBox|null;transformKey:string}|null=null;
  /** `draft`: a gesture frame that kept an approximate group box; a settled view renders again. */
  /** `waiting`: parts of it wait for tiles; it is drawn again when some arrive. */
  private shown:{doc:DocState;view:View;key:unknown[];overlayKey:unknown[];draft:boolean;waiting:boolean;dragKey:string;recipe:number;transformKey:string}|null=null;
  private sourceKey:unknown[]|null=null;
  private sentOrder:number[]=[];private sentLayers=new Map<number,SentLayer>();private sentSurfaces=new Set<number>();private sentTiles=new TileRefs();
  private surfaceIds=new Map<string,number>();private surfaceSerial=0;private surfaceTiles=new Map<number,number[]>();
  /** Persistent SharedArrayBuffer staging for zero-copy live brush coverage (Main -> Worker). */
  private strokeSab:SharedArrayBuffer|null=null;private strokeSabSent=false;
  /** Deferred progress indicator timer so fast interactive frames (<80ms) emit zero DOM status churn. */
  private progressTimer:number|undefined;private progressShown=false;
  /** A staging prepared while the frame before it rendered (flag enginePipeline). */
  private ahead:{generation:number;doc:DocState;key:unknown[];staged:Awaited<ReturnType<GPUEngineClient['snapshot']>>;base:EngineState}|null=null;
  private preparing:Promise<void>|null=null;
  /** The scene being staged ahead, and whether the frame pipeline has moved past it. */
  private preparingKey:unknown[]|null=null;private preparingStale=false;
  /** The flags object the engine last received; the same object means nothing changed. */
  private flagsSent:Record<string,boolean|number>|null=null;
  private backdrop:HTMLCanvasElement|null=null;private backdropDoc:DocState|null=null;
  /** Bumped by every change to the backdrop picture. */
  private backdropSerial=0;
  /** The scene the whole backdrop shows. After an edit seen from close by, the rest of it is still the old picture. */
  private backdropKey:unknown[]|null=null;private backdropTimer:ReturnType<typeof setTimeout>|undefined;
  /** What the target canvas was last painted from: the same inputs paint the same picture. */
  private backdropPainted:unknown[]|null=null;
  private counts={jobs:0,sceneJobs:0,deltaOrderJobs:0,sabStrokeDabs:0,layersSent:0,surfacesSent:0,tilesSent:0,bitmapTilesSent:0,frames:0,overlayResends:0,renderMs:0};
  private storeStaging:number|null=null;private storeRefresh=false;private resetStore=false;private storePromoted=new Set<Tile>();
  /** Tiles to hand to the engine's store on the next job, without re-sending them. */
  private pendingSwaps=new Map<number,Tile>();
  /** Tiles the engine was told have no pixels yet. */
  private sentMissing=new Map<number,Tile>();
  private missingQueue:Tile[]=[];
  private missingById=new Map<number,Tile>();
  private missingLoading:number|null=null;
  private lastStats:Record<string,unknown>={};
  private overlaySentKey:unknown[]|null=null;
  /** The document whose frames are on screen, and the one still standing behind its stored preview. */
  private presentedDoc:DocState|null=null;
  private held:{doc:DocState;key:unknown[];since:number}|null=null;
  /**
   * Whether a frame of a document not shown yet stays off screen: tiles or
   * effects are missing from it. Its stored preview shows meanwhile, or, in a
   * file without one, the empty page under the loading card. An edit, a gesture
   * or a minute end the wait.
   */
  private holdBack(w:NonNullable<GPUEngineClient['wanted']>,unfinished:boolean):boolean{
    if(!unfinished||this.presentedDoc===w.doc||w.fast||w.drag||w.overlay)return false;
    if(this.held?.doc!==w.doc){this.held={doc:w.doc,key:w.key,since:performance.now()};return true;}
    return same(this.held.key,w.key)&&performance.now()-this.held.since<60_000;
  }
  private dragSentSerial=0;
  private recipeSentSerial=0;
  private transformSentKey='';
  /** The last jobs, for diagnostics: when sent, how long, what they rebuilt. */
  private log:Record<string,unknown>[]=[];
  private directCanvasSent=false;
  /** The view whose pixels the worker's own canvas holds, when a frame of this gesture was sent to it. */
  private directView:{doc:DocState;view:View}|null=null;
  constructor(
    private ready:()=>void,
    private onFrame:(bitmap:ImageBitmap|null,view:View|null,size?:{w:number;h:number})=>void,
    private acquireDirectCanvas?:()=>OffscreenCanvas|null,
    private releaseDirectCanvas?:()=>void,
    private wantsBitmap?:()=>boolean,
  ){}
  get idle():boolean{return !this.busy;}
  get hasFrame():boolean{return this.shown!==null;}
  /** The frame on screen covers the view asked for and shows its document. */
  get current():boolean{const w=this.wanted;return !!w&&this.covers(w)&&!this.shown!.waiting;}
  private covers(w:NonNullable<GPUEngineClient['wanted']>):boolean{const s=this.shown;return !!s&&s.doc===w.doc&&!(s.draft&&!w.fast)&&s.dragKey===w.dragKey&&s.recipe===(w.recipe?.serial??0)&&s.transformKey===w.transformKey&&same(s.key,w.key)&&same(s.overlayKey,w.overlayKey)&&s.view.scale===w.view.scale&&contains(s.view.rect,w.view.rect);}
  /** Strokes the engine can lay over the layer from coverage alone, decided once per stroke. */
  private direct=new WeakMap<object,boolean>();
  private coverageOf(doc:DocState,o:StrokeOverlay):NonNullable<StrokeOverlay['coverage']>|null{
    const cov=o.coverage;if(!cov||!flag('strokeShader'))return null;
    let ok=this.direct.get(cov.token);
    if(ok===undefined){
      const l=layerById(doc.layers,o.layerId);
      // Anything that shapes the layer after its pixels (a mask, effects, a
      // clip, a turned or flipped plane) needs the stroke in the pixels.
      ok=!!l&&drawsDirectly(doc,l)&&!(l.maskEnabled&&(l.maskSurface||l.mask))&&!l.rotation&&(l.scaleX??1)>0&&(l.scaleY??1)>0
        &&cov.width<=8192&&cov.height<=8192&&cov.width*cov.height<=64_000_000;
      this.direct.set(cov.token,ok);
    }
    return ok?cov:null;
  }
  /** N4: Pre-warm Under/Moved/Over sections 150ms after selection settles while engine is idle. */
  scheduleWarmSelection(ids:readonly number[]):void{
    clearTimeout(this.warmTimer);this.warmTimer=undefined;
    if(!flag('warmSelectedSections')||!flag('sectionCache')||!ids.length||!this.available)return;
    const snap=[...ids],gen=this.generation;
    this.warmTimer=setTimeout(()=>{
      this.warmTimer=undefined;
      if(gen!==this.generation||this.busy||!this.shown||!this.wanted||this.wanted.fast||this.wanted.drag||!this.current)return;
      const id=++this.next,job:EngineRequest={id,view:this.shown.view,viewEpoch:this.viewEpoch,warmSelectionIds:snap};
      if(this.transport==='store')void wasmTier().then(t=>t.engine(job,[],this.storeSession)).catch(()=>{});
      else this.worker?.postMessage(job);
    },150) as unknown as number;
  }
  /** True while settling a pure zoom change (scene unchanged), allowing progressive pointer-outward tile sharpening. */
  private cameraSharpening = false;
  /** Last pointer position in document coordinates, forwarded to the engine for pointer-outward sharpening and zoom prewarm. */
  private pointerDoc: { x: number; y: number } | null = null;
  setPointerDoc(p: { x: number; y: number } | null): void {
    this.pointerDoc = p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: p.x, y: p.y } : null;
  }
  /** N14.1: In idle time, pre-render one 256px ring of view tiles outside the viewport so pans have no gaps. */
  private scheduleViewTileRing():void{
    clearTimeout(this.ringTimer);this.ringTimer=undefined;
    if(!flag('viewTileRing')||!flag('viewTiles')||!this.available)return;
    const gen=this.generation;
    this.ringTimer=setTimeout(()=>{
      this.ringTimer=undefined;
      if(gen!==this.generation||this.busy||!this.shown||!this.wanted||this.wanted.fast||this.wanted.drag||this.wanted.overlay||!this.current)return;
      const r=this.shown.view.rect,k=this.shown.view.scale,doc=this.shown.doc,pad=256/Math.max(1e-4,k);
      const x0=Math.max(0,r.x-pad),y0=Math.max(0,r.y-pad),x1=Math.min(doc.width,r.x+r.w+pad),y1=Math.min(doc.height,r.y+r.h+pad);
      if(x0===r.x&&y0===r.y&&x1===r.x+r.w&&y1===r.y+r.h)return;
      const id=++this.next,job:EngineRequest={id,view:{rect:rect(x0,y0,x1-x0,y1-y0),scale:k},viewEpoch:this.viewEpoch,warmViewRing:true,...(this.pointerDoc?{pointerDoc:this.pointerDoc}:{})};
      if(this.transport==='store')void wasmTier().then(t=>t.engine(job,[],this.storeSession)).catch(()=>{});
      else this.worker?.postMessage(job);
    },120) as unknown as number;
  }
  /** 3.5 / Item 28: In idle time (350 ms), pre-warm the next zoom step in backgroundWarm mode, anchored on the pointer when inside the view. */
  private scheduleNextZoomPrewarm():void{
    clearTimeout(this.zoomTimer);this.zoomTimer=undefined;
    if(!flag('prewarmNextZoom')||!flag('viewTiles')||!this.available)return;
    const gen=this.generation;
    this.zoomTimer=setTimeout(()=>{
      this.zoomTimer=undefined;
      if(gen!==this.generation||this.busy||!this.shown||!this.wanted||this.wanted.fast||this.wanted.drag||this.wanted.overlay||!this.current)return;
      const r=this.shown.view.rect,k=this.shown.view.scale,doc=this.shown.doc;
      // Prefer one step closer to 100% when zoomed out; otherwise one step out.
      const nextScale=k<0.95?Math.min(1,k*2):k>0.25?k/2:0;
      if(nextScale<=0||Math.abs(nextScale-k)<1e-3)return;
      const p=this.pointerDoc;
      const insidePointer=p&&p.x>=r.x&&p.x<=r.x+r.w&&p.y>=r.y&&p.y<=r.y+r.h;
      const cx=insidePointer?p.x:r.x+r.w/2,cy=insidePointer?p.y:r.y+r.h/2;
      const nw=Math.min(doc.width,r.w*(k/nextScale)),nh=Math.min(doc.height,r.h*(k/nextScale));
      const x0=Math.max(0,Math.min(doc.width-nw,cx-nw/2)),y0=Math.max(0,Math.min(doc.height-nh,cy-nh/2));
      if(nw<=0||nh<=0)return;
      const id=++this.next,job:EngineRequest={id,view:{rect:rect(x0,y0,nw,nh),scale:nextScale},viewEpoch:this.viewEpoch,warmViewRing:true,...(this.pointerDoc?{pointerDoc:this.pointerDoc}:{})};
      if(this.transport==='store')void wasmTier().then(t=>t.engine(job,[],this.storeSession)).catch(()=>{});
      else this.worker?.postMessage(job);
    },350) as unknown as number;
  }
  /** Get the GPU ready while nothing is open: its shaders take longer to build than most files take to load. */
  warm():void{
    this.transport??=flag('wasmGpuEngine')&&flag('wasmStore')?'store':'worker';
    if(this.transport==='store')void wasmTier().then(t=>t.engine({id:0,warm:true},[],this.storeSession)).catch(()=>{});
  }
  /** Ask for a frame; `target` gets the backdrop the frame is laid over. */
  draw(doc:DocState,key:unknown[],view:View,target:HTMLCanvasElement,overlay:StrokeOverlay|null,fast=false,transformBox:EngineTransformBox|null=null):void{
    const transport=flag('wasmGpuEngine')&&flag('wasmStore')?'store':'worker';
    if(this.transport&&this.transport!==transport)this.purge();
    this.transport=transport;
    // With coverage the picture of the stroke is never asked for: making it is what this saves.
    const cov=overlay&&this.coverageOf(doc,overlay);
    const overlayKey=overlay?[cov?objectId(cov.token):contentRef(overlay.buffer).id,overlay.version?.(),overlay.layerId,overlay.target,overlay.alpha,overlay.mode,overlay.originX,overlay.originY]:[null];
    const session=flag('layerDrag')?currentDragSession():null,drag:EngineDrag|null=session?.dirty?{serial:session.serial,ids:[...session.idList],matrix:[...session.matrix]}:null;
    const tb=transformBox&&flag('gpuTransformBox')?transformBox:null;
    const transformKey=tb?`${tb.cx},${tb.cy},${tb.width},${tb.height},${tb.angle},${tb.activeHandle},${tb.dpr}`:'';
    this.wanted={doc,key,view:{rect:{...view.rect},scale:view.scale},overlay,overlayKey,fast,drag,dragKey:drag?`${drag.serial}:${drag.matrix.join()}`:'',recipe:flag('gpuRecipes')?currentLiveRecipePreview():null,transformBox:tb,transformKey};
    resizeCanvas(target,Math.ceil(view.rect.w*view.scale),Math.ceil(view.rect.h*view.scale));
    // A stroke or a drag asks for a frame on every move with the camera still:
    // the backdrop only needs painting when one of these has changed.
    {
      const paint=[target,doc,target.width,target.height,view.rect.x,view.rect.y,view.scale,doc.matte,doc.preview,this.backdropSerial];
      if(!same(this.backdropPainted,paint)){
        this.backdropPainted=paint;
        const c=ctx2d(target);c.clearRect(0,0,target.width,target.height);c.fillStyle=doc.matte;c.fillRect(0,0,target.width,target.height);c.imageSmoothingQuality='high';
        // Outside the last frame (a pan past its margin, a zoom out): the
        // document as earlier frames showed it, or the project thumbnail.
        if(this.backdropDoc===doc&&this.backdrop){const b=this.backdrop;c.drawImage(b,-view.rect.x*view.scale,-view.rect.y*view.scale,doc.width*view.scale,doc.height*view.scale);}
        else if(doc.preview){const p=doc.preview;c.drawImage(p,view.rect.x*p.width/doc.width,view.rect.y*p.height/doc.height,view.rect.w*p.width/doc.width,view.rect.h*p.height/doc.height,0,0,target.width,target.height);}
      }
    }
    if(!this.covers(this.wanted)){
      clearTimeout(this.warmTimer);this.warmTimer=undefined;clearTimeout(this.ringTimer);this.ringTimer=undefined;clearTimeout(this.backdropTimer);this.backdropTimer=undefined;clearTimeout(this.zoomTimer);this.zoomTimer=undefined;this.viewEpoch++;this.budgetSliceStreak=0;
      const sameScene=!!this.shown&&this.shown.doc===doc&&same(this.shown.key,key)&&same(this.shown.overlayKey,overlayKey)&&!drag;
      if(!sameScene)this.cameraSharpening=false;
      else if(this.shown!.view.scale!==view.scale)this.cameraSharpening=true;
      const cameraMoved=!!this.shown&&(this.shown.view.scale!==view.scale||this.shown.view.rect.x!==view.rect.x||this.shown.view.rect.y!==view.rect.y);
      if(fast||cameraMoved)this.hurryUp();
      void this.pump();
    }
  }
  /** The frame being drawn, while it is an exact one. */
  private exactJob=0;
  /**
   * A gesture has started while a settled frame is still being drawn: after a
   * transform of thousands of layers that takes seconds, and the layers under
   * the pointer stood still until it was done. The engine ends it with the
   * pictures it has; the exact frame is asked for again after the gesture.
   */
  private hurryUp():void{
    const id=this.exactJob;if(!id)return;this.exactJob=0;
    if(this.transport==='store')void wasmTier().then(t=>t.engine({id:0,hurry:id},[],this.storeSession)).catch(()=>{});
    else this.worker?.postMessage({id:0,hurry:id});
  }
  /** Another renderer has drawn on the target canvas: the next draw paints it again. */
  targetReplaced():void{this.backdropPainted=null;}
  /** Test hook: lose the worker's GPU device as a driver reset would. */
  loseDevice():void{if(this.transport==='store')void wasmTier().then(t=>t.engine({id:0,lose:true},[],this.storeSession)).catch(()=>{});else this.worker?.postMessage({id:0,lose:true} satisfies EngineRequest);}
  stats():Record<string,unknown>{return {engine:true,transport:this.transport,available:this.available,unsupported:this.unsupported,busy:this.busy,current:this.current,recoveries:this.recoveries,lastDeferred:this.lastDeferred,unsupportedBy:this.unsupportedBy,ahead:!!this.ahead,preparing:this.preparing!==null,...this.counts,shown:this.shown?{rect:this.shown.view.rect,scale:this.shown.view.scale}:null,sentLayers:this.sentLayers.size,sentSurfaces:this.sentSurfaces.size,sentTiles:this.sentTiles.size,last:this.lastStats,percentiles:this.percentiles(),log:this.log.slice(-24)};}
  private percentiles():Record<string,{p50:number;p95:number}>{
    const fields=['renderMs','prepareBoxesMs','tileSceneMs','supportsMs','graphSceneMs','drawLoopMs','submitWaitMs','bitmapMs','nodeRenderMs','gpuFrameMs','gpuDrawMs'];
    const result:Record<string,{p50:number;p95:number}>={};
    for(const field of fields){
      const samples=this.log.map(entry=>entry[field]).filter((value):value is number=>typeof value==='number'&&Number.isFinite(value)).sort((a,b)=>a-b);
      if(samples.length){const at=(p:number)=>samples[Math.ceil(samples.length*p)-1]!;result[field]={p50:Math.round(at(.5)*100)/100,p95:Math.round(at(.95)*100)/100};}
    }
    return result;
  }
  purge():void{
    if(this.transport==='store')void wasmTier().then(t=>t.engineReset(this.storeSession)).catch(()=>{});
    this.transport=null;this.resetStore=false;this.storeRefresh=false;this.storePromoted.clear();this.pendingSwaps.clear();this.stageQueue=[];this.missingQueue=[];this.missingById.clear();this.missingLoading=null;this.sentMissing.clear();this.dragSentSerial=0;this.recipeSentSerial=0;this.transformSentKey='';this.cooldownUntil=0;
    // A staging prepared ahead belongs to this session's engine: it is dropped
    // with it, and the next session stages from nothing.
    this.ahead=null;
    clearTimeout(this.cooldownTimer);this.cooldownTimer=undefined;clearTimeout(this.warmTimer);this.warmTimer=undefined;clearTimeout(this.ringTimer);this.ringTimer=undefined;clearTimeout(this.backdropTimer);this.backdropTimer=undefined;clearTimeout(this.zoomTimer);this.zoomTimer=undefined;clearTimeout(this.progressTimer);this.progressTimer=undefined;if(this.progressShown){this.progressShown=false;globalThis.dispatchEvent(new CustomEvent('lossy-view-progress',{detail:{pending:false}}));}
    this.generation++;this.worker?.terminate();this.worker=null;this.busy=false;this.wanted=null;this.shown=null;this.sourceKey=null;this.overlaySentKey=null;
    this.sentOrder=[];this.sentLayers.clear();this.sentSurfaces.clear();this.sentTiles=new TileRefs();this.surfaceIds.clear();this.surfaceTiles.clear();this.flagsSent=null;this.backdrop=null;this.backdropDoc=null;this.backdropPainted=null;this.backdropKey=null;this.presentedDoc=null;this.held=null;this.strokeSabSent=false;
    this.directView=null;if(this.directCanvasSent){this.directCanvasSent=false;this.releaseDirectCanvas?.();}
    this.onFrame(null,null);
  }
  /**
   * Leave the GPU path for now. A lost device is recoverable in WebGPU while
   * an adapter is still there, so after GPU_REVIVE_MS the client asks again and
   * the next draw() stages the scene from scratch on the new device.
   */
  /** Losses since the last frame: each waits longer than the one before, up to 24 s. */
  private losses=0;
  private lost(message:string):void{
    this.available=false;this.purge();this.warn(message);globalThis.dispatchEvent(new Event('lossy-gpu-lost'));this.ready();
    clearTimeout(this.reviveTimer);
    this.reviveTimer=setTimeout(()=>{this.reviveTimer=undefined;this.available=true;this.cooldownUntil=0;this.ready();},GPU_REVIVE_MS*2**Math.min(4,this.losses++)) as unknown as number;
  }
  /**
   * One frame the device would not draw (memory it refused, a rejected
   * command). The next attempt waits a moment, so a scene that keeps failing
   * cannot spin on the engine every frame.
   *
   * Nothing on the engine route draws on the CPU, so a scene the device
   * refused every time left the view on its matte for good. After three
   * refusals in a row with no frame between them the view goes back to the
   * CPU (`falling`) for a while that doubles each time, up to 30 s, and then
   * asks the engine again; a frame that arrives ends it.
   */
  private defer(message:string,kind:string):void{
    this.lastDeferred=kind;this.recoveries++;this.cooldownUntil=performance.now()+250;this.warn(message);
    if(++this.deferStreak>=3)this.fallbackUntil=performance.now()+Math.min(30000,1000*2**(this.deferStreak-3));
    this.ready();
  }
  /** Refusals since the last frame, and until when the view stays on the CPU because of them. */
  private deferStreak=0;
  private fallbackUntil=0;
  /** Why the view should not ask the engine right now, or null. */
  get falling():string|null{return performance.now()<this.fallbackUntil?`GPU engine refused ${this.deferStreak} frames in a row (${this.lastDeferred})`:null;}
  /** One warning per distinct message: a per-frame failure must not flood the log. */
  private warn(message:string):void{
    if(this.warned.has(message))return;this.warned.add(message);globalThis.dispatchEvent(new CustomEvent('lossy-perf-warning',{detail:message}));
  }
  /**
   * One timer for the cooldown: after a refused frame, ask again when it ends.
   * The `finally` of pump() cannot do it, because it runs while the cooldown
   * still holds, returns at once, and nothing else asks again: the view then
   * stayed on the frame it showed before the refusal until the user touched
   * something. Cancelled by `purge`.
   */
  private retryAfterCooldown():void{
    const w=this.wanted;
    if(this.cooldownTimer!==undefined||!w||this.covers(w))return;
    const wait=Math.max(1,Math.ceil(this.cooldownUntil-performance.now())+1);
    this.cooldownTimer=setTimeout(()=>{this.cooldownTimer=undefined;void this.pump();},wait) as unknown as number;
  }
  private reviveTimer:number|undefined;
  private cooldownUntil=0;
  private cooldownTimer:number|undefined;
  /** Frames the device refused since the client started; each one retried later. */
  recoveries=0;
  lastDeferred='';
  private warned=new Set<string>();
  /**
   * The scene as of now, with only what the engine lacks: layers that differ
   * from the last staged scene, surfaces it has not seen, and tiles it does
   * not hold. Metadata is read in one synchronous pass, so the snapshot is
   * consistent even though tiles load afterwards: tiles never change, a
   * write makes new ones.
   */
  /**
   * Promote in bounded background batches. Frames never wait for it: tiles
   * not promoted yet go as bitmaps, and the promoted copies replace them in
   * place afterwards (refreshStoreScene). Tiles arriving while a run is in
   * flight join its queue, or they would stay bitmaps for good.
   */
  private stageQueue:Tile[]=[];
  private stageStore(tiles:Tile[],generation:number):void{
    // A gesture's preview tiles are replaced within the same drag: promoting
    // them would read every one back for pixels nobody keeps.
    for(const t of tiles)if(t.wasmId===undefined&&!t.transient)this.stageQueue.push(t);
    if(this.storeStaging===generation||!this.stageQueue.length)return;
    this.storeStaging=generation;
    void (async()=>{
      const promoted:Tile[]=[];
      try{
        while(this.stageQueue.length&&generation===this.generation){
          const batch=this.stageQueue.splice(0,4).filter(t=>t.wasmId===undefined);
          const ids=await Promise.all(batch.map(ensureWasmTile));
          ids.forEach((id,k)=>{if(id!==undefined)promoted.push(batch[k]!);});
          await yieldToInput();
        }
      }catch(error){console.warn('GPU store staging keeps bitmap fallback',error);}
      finally{
        if(this.storeStaging===generation)this.storeStaging=null;
        if(promoted.length&&generation===this.generation){for(const tile of promoted)this.storePromoted.add(tile);this.storeRefresh=true;if(!this.busy){this.refreshStoreScene();void this.pump();}}
      }
    })();
  }
  private refreshStoreScene():void{
    if(!this.storeRefresh)return;this.storeRefresh=false;
    // Replace bitmap tiles with their store-backed copies as a *swap*: the
    // engine re-uploads each page from the store under the tile's own id, and
    // the bitmap can go. Re-sending the tile (through its surface and layer)
    // cleared the staged scene and made half of a stroke's tiles travel twice:
    // once as bitmaps, once from the store.
    const promoted=this.storePromoted;this.storePromoted=new Set<Tile>();
    for(const tile of promoted)if(tile.wasmId!==undefined&&this.sentTiles.has(tile.id))this.pendingSwaps.set(tile.id,tile);
    // The frame on screen was drawn from the bitmap that is about to go: show
    // the swapped pages (same pixels, but the engine has to re-read them). Not
    // during a gesture: the swap waits until the view is idle (see pump).
    if(this.pendingSwaps.size&&this.shown&&!this.wanted?.fast)this.shown.key=[];
  }
  /** Tiles a frame waits for go to the front of the queue. */
  private hurry(ids:readonly number[],generation:number):void{
    // Waited for, yet neither being read nor about to be sent: read it again.
    const lost=ids.flatMap(id=>{const t=this.sentMissing.get(id);return t&&!this.missingById.has(id)&&!this.pendingSwaps.has(id)?[t]:[];});
    if(lost.length)this.loadMissing(lost,generation,true);
    void wasmTier().then(t=>t.prioritizeDeferred([...ids],1)).catch(()=>{});
    const waitSet=new Set(ids),front:Tile[]=[],rest:Tile[]=[];
    for(const t of this.missingQueue)(waitSet.has(t.id)?front:rest).push(t);
    if(front.length)this.missingQueue=[...front,...rest];
  }
  /** Until those tiles can be sent, or a moment at most: asking again at once would only be refused again. */
  private async arrival(ids:readonly number[]):Promise<void>{
    for(const end=performance.now()+250;performance.now()<end&&ids.some(id=>!this.pendingSwaps.has(id));)await new Promise(r=>setTimeout(r,4));
  }
  /** Load missing tiles in one coalesced queue (visible/waiting first) and schedule one frame per batch. */
  private loadMissing(tiles:Tile[],generation:number,priority=false):void{
    const fresh:Tile[]=[];
    for(const t of tiles){
      if(this.missingById.has(t.id))continue;
      this.missingById.set(t.id,t);
      fresh.push(t);
    }
    if(priority)this.missingQueue.unshift(...fresh);
    else this.missingQueue.push(...fresh);
    if(this.missingLoading===generation||!this.missingQueue.length)return;
    this.missingLoading=generation;
    void (async()=>{
      const toStore=this.transport==='store',direct=toStore&&flag('decodeToStore');
      try{
        await yieldToInput();
        while(this.missingQueue.length&&generation===this.generation){
          // Let the first frame of a newly opened document render uncontested on the
          // shared tile-store worker instead of starving it behind dozens of putBatch calls.
          while(!this.shown&&this.busy&&generation===this.generation)await new Promise(r=>setTimeout(r,20));
          if(generation!==this.generation)return;
          const batch=this.missingQueue.splice(0,direct?256:12),releases=batch.map(pinTile);
          let loaded=false;
          try{
            const scale=this.wanted?.view.scale??this.shown?.view.scale??1,whole=drawnWhole(scale,1);
            if(direct)await ensureWasmTilesBatch(batch,()=>whole);
            // One tile that cannot be read must not take the others with it.
            await Promise.all(batch.map(async t=>{try{
              if(t.pending)await t.pending;
              if(t.solid!==undefined)return;
              if(direct&&!t.hot&&t.wasmId===undefined&&!t.transient)await ensureWasmTile(t);
              if(!(toStore&&t.wasmId!==undefined))await ensureHot(t,false);
            }catch(error){console.warn(`GPU tile ${t.id} did not load`,error);}}));
            if(generation!==this.generation)return;
            for(const t of batch){
              // Its staging may still be on the way: pump() keeps the tile until then.
              if(toStore&&t.wasmId!==undefined||t.solid!==undefined||t.hot){this.pendingSwaps.set(t.id,t);loaded=true;}
            }
          }finally{for(const r of releases)r();for(const t of batch)this.missingById.delete(t.id);}
          if(loaded&&generation===this.generation){
            if(this.shown?.waiting)this.shown.key=[];
            if(!this.busy)void this.pump();
          }
          if(this.missingQueue.length)await yieldToInput();
        }
      }catch(error){console.warn('GPU background tile load failed',error);}
      finally{
        if(this.missingLoading===generation)this.missingLoading=null;
        if(this.pendingSwaps.size&&!this.busy&&generation===this.generation)void this.pump();
      }
    })();
  }
  /** The pixels of a tile to hand over, as they are kept now: a bitmap may have been closed since it was queued. */
  private swapOf(t:Tile):EngineSwap|null{
    const base={id:t.id,width:t.width,height:t.height,...(t.opaque?{opaque:true}:{}),...(t.alphaBox!==undefined?{box:t.alphaBox}:{})};
    return this.transport==='store'&&t.wasmId!==undefined?{...base,storeId:t.wasmId}:t.solid!==undefined?{...base,solid:t.solid}:t.hot?{...base,bitmap:t.hot}:null;
  }
  /** What can be handed over now: only tiles the engine holds. In front of a gesture's frame, only those it has no pixels for. */
  private swapsNow(gesture:boolean):EngineSwap[]{
    const out:EngineSwap[]=[];
    for(const [id,t] of this.pendingSwaps){
      if(!this.sentTiles.has(id)||gesture&&!this.sentMissing.has(id))continue;
      const swap=this.swapOf(t);
      if(swap)out.push(swap);else{this.pendingSwaps.delete(id);if(this.sentMissing.has(id))this.loadMissing([t],this.generation,true);}
    }
    return out;
  }
  private swapped(swaps:readonly EngineSwap[]):void{for(const s of swaps){this.pendingSwaps.delete(s.id);this.sentMissing.delete(s.id);}}
  private get swappable():boolean{for(const id of this.pendingSwaps.keys())if(this.sentTiles.has(id))return true;return false;}
  private async snapshot(doc:DocState,generation:number,base:EngineState,token?:number,view?:View){
    const order:number[]=[],layers:LayerMessage[]=[],surfaces:EngineSurface[]=[],fresh=new Map<number,Tile>(),visibleIds=new Set<number>(),wholeIds=new Set<number>(),ids=new Set<number>(),items=new Map<number,SentLayer>(),identities=new Map<string,number>(),sent=new Map<number,number[]>();
    const narrow=flag('narrowReads')&&!!view,wholeRoom=wholeRoomNow();
    const margin=view?Math.max(128,Math.ceil(64/Math.max(0.01,view.scale))):0;
    const viewDoc=view?{x:view.rect.x-margin,y:view.rect.y-margin,w:view.rect.w+2*margin,h:view.rect.h+2*margin}:null;
    let serial=base.serial;
    const registerSurface=(tiled:TiledSurface,l:Layer):number=>{
      const identity=tiled.sceneIdentity();let id=base.surfaceIds.get(identity)??identities.get(identity);
      if(!id){id=++serial;}identities.set(identity,id);
      if(ids.has(id))return id;ids.add(id);if(base.surfaces.has(id))return id;
      const list:[number,number][]=[];for(const [index,tile]of tiled.tiles){list.push([index,tile.id]);if(!base.tiles.has(tile.id))fresh.set(tile.id,tile);}
      if(narrow&&viewDoc&&l.visible&&l.opacity>0){
        const area=regionToLayer(placementOf(l),tiled.width,tiled.height,viewDoc,1);
        const whole=view&&drawnWhole(view.scale,maxScaleOf(l),!!l.styles);
        if(area)for(const [,tile]of tiled.entries(area)){visibleIds.add(tile.id);if(whole&&wholeIds.size<wholeRoom)wholeIds.add(tile.id);}
      }
      surfaces.push({id,width:tiled.width,height:tiled.height,fill:tiled.fill,tiles:list});sent.set(id,list.map(e=>e[1]));
      return id;
    };
    const surface=(l:Layer,mask:boolean):number|null=>{
      if(mask&&!(l.maskSurface||l.mask))return null;
      const tiled=tiledOf(l,mask);if(!tiled)return null;
      return registerSurface(tiled,l);
    };
    // revFrames: a layer whose object and revision are the ones already sent
    // is the same message; only its surfaces are registered again (they are
    // live in this staging). Everything else is built and compared as before.
    // The view computed this token from the same layer list in the same frame:
    // its walk already wrote the revisions a second one would find.
    const revs=flag('revFrames');if(revs&&!(token!==undefined&&revisionsFresh(doc.layers,token)))refreshRevisions(doc.layers);
    for(const l of doc.layers){
      const prior=base.layers.get(l.id);
      if(revs&&prior&&prior.layer===l&&prior.rev===layerRev(l)){
        order.push(l.id);items.set(l.id,prior);
        const p=prior.msg.pixels,m=prior.msg.mask,rc=prior.msg.recipe;
        if(p!==null){ids.add(p);if(prior.pi!==undefined)identities.set(prior.pi,p);}
        if(m!==null){ids.add(m);if(prior.mi!==undefined)identities.set(prior.mi,m);}
        if(rc)ids.add(rc.source);
        continue;
      }
      const meta=layerMeta(l),styleId=objectId(l.styles);
      const bodySurf=l.kind==='group'?null:tiledOf(l,false);
      let recipe:LayerMessage['recipe'];
      if(flag('gpuRecipes')&&bodySurf?.gpuRecipe){
        let hasPending=false;
        for(const t of bodySurf.tiles.values()){if(!t.hot&&t.wasmId===undefined&&t.solid===undefined){hasPending=true;break;}}
        if(hasPending){
          const srcId=registerSurface(bodySurf.gpuRecipe.source,l);
          recipe={source:srcId,nodes:bodySurf.gpuRecipe.nodes};
        }
      }
      const msg:LayerMessage={meta,styleId,pixels:bodySurf?registerSurface(bodySurf,l):null,mask:surface(l,true),...(recipe?{recipe}:{})};
      const item:SentLayer={msg,adjust:l.kind==='adjustment'?JSON.stringify(l.adjustment):''};
      if(revs){item.layer=l;item.rev=layerRev(l);if(msg.pixels!==null)item.pi=tiledOf(l,false)?.sceneIdentity();if(msg.mask!==null)item.mi=tiledOf(l,true)?.sceneIdentity();}
      order.push(l.id);items.set(l.id,item);if(!prior||!sameLayer(prior,item))layers.push(msg);
    }
    const metadata=docMeta(doc),tiles:EngineTile[]=[],list=[...fresh.values()],toStore=this.transport==='store';
    const direct=toStore&&flag('decodeToStore');
    const readyTiles:Tile[]=[],awaitList:Tile[]=[],priorityMissing:Tile[]=[],deferredList:Tile[]=[];
    const readiness=flag('tileReadiness');
    const nonBlocking=readiness&&this.shown?.doc===doc;
    // A document not shown yet stays back until its picture is whole (holdBack):
    // drawing it with some of its tiles would only be work thrown away.
    const firstFrameCap=readiness&&this.presentedDoc===doc?512:Infinity;
    if(narrow){
      for(const t of list){
        const atHand=!t.pending&&(t.solid!==undefined||(toStore&&t.wasmId!==undefined)||!!t.hot);
        if(atHand){
          readyTiles.push(t);
          const op={...(t.opaque?{opaque:true}:{}),...(t.alphaBox!==undefined?{box:t.alphaBox}:{})};
          if(toStore&&t.wasmId!==undefined)tiles.push({id:t.id,width:t.width,height:t.height,state:'ready',storeId:t.wasmId,...op});
          else if(t.solid!==undefined)tiles.push({id:t.id,width:t.width,height:t.height,state:'ready',solid:t.solid,...op});
          else if(t.hot)tiles.push({id:t.id,width:t.width,height:t.height,state:'ready',bitmap:t.hot,...op});
        }else if(visibleIds.has(t.id)){
          if(nonBlocking||awaitList.length>=firstFrameCap){
            priorityMissing.push(t);
            tiles.push({id:t.id,width:t.width,height:t.height,state:'missing'});
          }else{
            awaitList.push(t);
          }
        }else{
          deferredList.push(t);
          tiles.push({id:t.id,width:t.width,height:t.height,state:'missing'});
        }
      }
    }else{
      awaitList.push(...list);
    }
    if(toStore)this.stageStore(direct?[...readyTiles,...awaitList].filter(t=>t.hot):[...readyTiles,...awaitList],generation);
    // Three batches on the way at a time: with one, the decoders stood still
    // while the last tiles of it were stored. More would only hold more pixels.
    // Meanwhile the engine gets ready: opening a document drops the one before with its device.
    if(!this.shown&&awaitList.length)this.warm();
    const BATCH=256,coming:Promise<void>[]=[];
    for(let i=0;i<awaitList.length;i+=BATCH){
      if(direct)for(let k=0;k<3&&i+k*BATCH<awaitList.length;k++)coming[i/BATCH+k]??=ensureWasmTilesBatch(awaitList.slice(i+k*BATCH,i+(k+1)*BATCH),t=>wholeIds.has(t.id)).catch(()=>{/* one by one below */});
      const batch=awaitList.slice(i,i+BATCH),releases=batch.map(pinTile);
      try{
        if(direct)await coming[i/BATCH];
        await Promise.all(batch.map(async t=>{
          if(t.pending)await t.pending;
          if(t.solid!==undefined)return;
          // Pixels that only exist compressed (a project just opened) go
          // straight into the store, and the engine reads them there. A bitmap
          // would be made, copied to the engine and then promoted anyway.
          if(direct&&!t.hot&&t.wasmId===undefined&&!t.transient)await ensureWasmTile(t);
          if(!(toStore&&t.wasmId!==undefined))await ensureHot(t,false);
        }));
        if(generation!==this.generation)throw new DOMException('Engine purged','AbortError');
        // A clone, not a transfer: the main thread keeps its tile.
        for(const t of batch){
          readyTiles.push(t);
          const op={...(t.opaque?{opaque:true}:{}),...(t.alphaBox!==undefined?{box:t.alphaBox}:{})};
          if(this.transport==='store'&&t.wasmId!==undefined)tiles.push({id:t.id,width:t.width,height:t.height,state:'ready',storeId:t.wasmId,...op});
          else if(t.solid!==undefined)tiles.push({id:t.id,width:t.width,height:t.height,state:'ready',solid:t.solid,...op});
          else if(t.hot)tiles.push({id:t.id,width:t.width,height:t.height,state:'ready',bitmap:t.hot,...op});
          else throw new Error(`Tile ${t.id} did not load`);
        }
      }finally{for(const release of releases)release();}
      if(i+BATCH<awaitList.length)await yieldToInput();
    }
    if(priorityMissing.length)this.loadMissing(priorityMissing,generation,true);
    if(deferredList.length)this.loadMissing(deferredList,generation,false);
    // Keep tile objects (and therefore their finalized store handles) alive
    // until the worker has retained the scene's own references.
    //
    // The state this staging leaves behind: the surfaces in the document, the
    // tiles they read, and the names they keep. Built here so a staged scene
    // can be handed over as soon as the frame before it is answered.
    //
    // A staging that changed no surface (every frame of a drag) leaves all of
    // this as it was. One that did only pays for the surfaces it replaced.
    let surfaceTiles=base.surfaceTiles,tilesSent=base.tiles;
    const gone=[...base.surfaceTiles.keys()].filter(id=>!ids.has(id));
    if(sent.size||gone.length){
      surfaceTiles=new Map();tilesSent=new TileRefs(base.tiles);
      for(const id of ids){const list=sent.get(id)??base.surfaceTiles.get(id);if(list)surfaceTiles.set(id,list);}
      for(const [id,list] of sent){tilesSent.shift(list,1);const old=base.surfaceTiles.get(id);if(old)tilesSent.shift(old,-1);}
      for(const id of gone)tilesSent.shift(base.surfaceTiles.get(id)!,-1);
    }
    if(flag('revCheck')){
      const whole=new Set<number>();for(const list of surfaceTiles.values())for(const t of list)whole.add(t);
      const held=tilesSent.ids();
      if(held.size!==whole.size||[...whole].some(t=>!held.has(t)))throw new Error(`revCheck: tile counts disagree with the surfaces (${held.size} held, ${whole.size} in use)`);
    }
    const kept=new Map<string,number>();for(const [identity,id]of identities)if(ids.has(id))kept.set(identity,id);
    const orderUnchanged=base.order.length>0&&base.order.length===order.length&&order.every((id,idx)=>base.order[idx]===id);
    return {doc:metadata,order,orderUnchanged,layers,surfaces,tiles,ids,items,identities:kept,sourceTiles:readyTiles,missingTiles:[...priorityMissing,...deferredList],
      next:{order,layers:items,surfaces:ids,tiles:tilesSent,surfaceIds:kept,surfaceTiles,serial} as EngineState};
  }
  /** What the engine holds now: the state the last confirmed staging left. */
  private committedState():EngineState{
    return {order:this.sentOrder,layers:this.sentLayers,surfaces:this.sentSurfaces,tiles:this.sentTiles,surfaceIds:this.surfaceIds,surfaceTiles:this.surfaceTiles,serial:this.surfaceSerial};
  }
  /** Adopt the state a staging leaves behind, once the engine has taken it. */
  private commitState(next:EngineState):void{
    next.tiles.commit();
    this.sentOrder=next.order;this.sentLayers=next.layers;this.sentSurfaces=next.surfaces;this.sentTiles=next.tiles;
    this.surfaceIds=next.surfaceIds;this.surfaceTiles=next.surfaceTiles;this.surfaceSerial=next.serial;
  }
  /**
   * Prepare the staging of the scene asked for now while a frame renders.
   *
   * `base` is the state the engine will hold once the staging in flight lands,
   * not what it holds yet, so this is safe only because the engine answers one
   * job at a time: the next job is sent after the reply, from that state.
   *
   * Only the staging is prepared. The job, its overlay bitmap and its message
   * are built when the reply arrives, so the overlay is cut from the stroke
   * buffer as it is then, not as it was when the prediction was made. A
   * prediction that no longer matches the wanted scene -- or whose base never
   * landed, because the frame it waited on failed -- is dropped, and pump()
   * stages the scene itself, as it did before.
   */
  private prepareAhead(base:EngineState,generation:number,sentKey:unknown[]):void{
    if(!flag('enginePipeline')||this.preparing||!this.available)return;
    const wanted=this.wanted;
    // Only a scene that differs from the one in flight is worth staging: a
    // gesture often asks for the frame it already has.
    if(!wanted||this.covers(wanted)||same(sentKey,wanted.key))return;
    const doc=wanted.doc,key=wanted.key;
    const end=tracer.begin('engine snapshot (ahead)','render-worker',{layers:doc.layers.length},Track.encode);
    this.preparingKey=key;this.preparingStale=false;
    this.preparing=this.snapshot(doc,generation,base,typeof key[9]==='number'?key[9] as number:undefined,this.renderView(wanted)).then(staged=>{
      if(generation!==this.generation||this.preparingStale)return;
      // Newest wins, and never a staging for a scene that has moved on.
      if(this.wanted&&this.wanted.doc===doc&&same(this.wanted.key,key))this.ahead={generation,doc,key,staged,base:staged.next};
    }).catch(error=>{
      if(generation===this.generation)this.warn('GPU snapshot ahead failed: '+String(error));
    }).finally(()=>{end();this.preparing=null;});
  }
  private async pump():Promise<void>{
    if(this.busy||!this.wanted||!this.available||this.transport!=='store'&&!factory)return;
    if(performance.now()<this.cooldownUntil){this.retryAfterCooldown();return;}
    const frame=!this.covers(this.wanted);
    // Nothing to show but a store handle to hand over: a message, not a frame.
    if(!frame&&!this.swappable)return;
    this.busy=true;const generation=this.generation;
    if(this.progressTimer===undefined&&!this.progressShown){
      this.progressTimer=setTimeout(()=>{this.progressTimer=undefined;if(this.busy&&generation===this.generation){this.progressShown=true;globalThis.dispatchEvent(new CustomEvent('lossy-view-progress',{detail:{pending:true}}));}},80) as unknown as number;
    }
    try{
      // No frame waits for promotion: after a stroke's commit the next frame
      // waited ~200 ms for its tiles to reach the store. Whatever promotion
      // finished meanwhile is swapped in now.
      this.refreshStoreScene();
      if(this.resetStore&&this.transport==='store'){this.resetStore=false;await(await wasmTier()).engineReset(this.storeSession);if(generation!==this.generation||!this.wanted)return;}
      // Handing a tile over re-uploads its page: never in front of a gesture's frame.
      const swaps=this.swapsNow(frame&&this.wanted.fast);
      if(!frame){
        if(!swaps.length)return;
        const id=++this.next,reply=await (this.transport==='store'?(await wasmTier()).engine({id,swaps},[],this.storeSession):new Promise<EngineReply>((resolve,reject)=>{
          const worker=this.worker??=factory!();
          worker.onmessage=(event:MessageEvent<EngineReply>)=>{if(event.data.id===id)resolve(event.data);};
          worker.onerror=event=>{event.preventDefault();reject(new Error(event.message));};
          worker.onmessageerror=()=>reject(new Error('Cannot decode engine response'));
          worker.postMessage({id,swaps});
        }));
        if(generation!==this.generation)return;
        this.swapped(swaps);
        if(reply.lost)this.lost('GPU device lost: the view stays on the CPU for a moment.');
        else if(reply.error)this.warn('GPU engine could not swap store tiles: '+reply.error);
        return;
      }
      let wanted=this.wanted,staging:Awaited<ReturnType<GPUEngineClient['snapshot']>>|undefined,stagedKey:unknown[]|undefined,base:EngineState|undefined;
      if(!same(this.sourceKey,wanted.key)){
        // A staging prepared while the last frame rendered is used when it is
        // for this scene; otherwise the snapshot is taken here.
        // A staging for a scene nobody wants any more cannot help this frame,
        // so the frame does not wait for it. It no longer describes what the
        // engine will hold once this frame lands, so it must not be adopted.
        if(flag('enginePipeline')&&this.preparing){if(same(this.preparingKey,wanted.key))await this.preparing.catch(()=>{});else this.preparingStale=true;}
        const ahead=flag('enginePipeline')?this.ahead:null;if(ahead)this.ahead=null;
        if(ahead&&ahead.generation===generation&&ahead.doc===wanted.doc&&same(ahead.key,wanted.key)){staging=ahead.staged;stagedKey=ahead.key;base=ahead.base;}
        else{const end=tracer.begin('engine snapshot','render-worker',{layers:wanted.doc.layers.length},Track.encode);try{stagedKey=wanted.key;staging=await this.snapshot(wanted.doc,generation,this.committedState(),typeof wanted.key[9]==='number'?wanted.key[9] as number:undefined,this.renderView(wanted));base=staging.next;}finally{end();}}
      }
      if(generation!==this.generation)return;
      // The camera may have moved while tiles loaded; the scene is the one staged.
      // If the document changed meanwhile, a drag that ended with it still
      // belongs to the scene staged here: without it the layers would jump back.
      if(staging){const now=this.wanted!,at=same(now.key,stagedKey!)?now:wanted;wanted={...now,key:stagedKey!,doc:wanted.doc,drag:at.drag,dragKey:at.dragKey,recipe:at.recipe};}else wanted=this.wanted!;
      // A new zoom level would build every node it shows: its first frame is
      // a draft from the levels already built, then the exact one.
      const fresh=!this.shown||this.shown.view.scale!==wanted.view.scale;
      // Nor is it drawn in slices: nobody would see them.
      const first=this.presentedDoc!==wanted.doc&&!wanted.fast&&!wanted.drag&&!wanted.overlay;
      const noBudget=first||!wanted.fast&&this.budgetSliceStreak>=60;
      const sharpenFromPointer=flag('pointerSharpen')&&this.cameraSharpening&&!wanted.fast&&!fresh&&!first&&!wanted.drag&&!wanted.overlay;
      const view=this.renderView(wanted),id=++this.next,job:EngineRequest={id,view,draft:wanted.fast||fresh&&!first,viewEpoch:this.viewEpoch,...(this.pointerDoc?{pointerDoc:this.pointerDoc}:{}),...(sharpenFromPointer?{sharpenFromPointer:true}:{}),...(noBudget?{noBudget:true}:{}),...(swaps.length?{swaps}:{})};
      const drag=wanted.drag,recipePrev=wanted.recipe,recipeSerial=recipePrev?.serial??0;
      if(drag){
        const sendIds=this.dragSentSerial!==drag.serial;
        job.drag={serial:drag.serial,...(sendIds?{ids:drag.ids}:{}),matrix:drag.matrix};
        this.dragSentSerial=drag.serial;
      }else if(this.dragSentSerial!==0){
        job.drag=null;
        this.dragSentSerial=0;
      }
      if(recipePrev){
        if(this.recipeSentSerial!==recipePrev.serial){
          job.recipePreview={layerId:recipePrev.layerId,node:recipePrev.node};
          this.recipeSentSerial=recipePrev.serial;
        }
      }else if(this.recipeSentSerial!==0){
        job.recipePreview=null;
        this.recipeSentSerial=0;
      }
      if(wanted.transformKey!==this.transformSentKey){
        job.transformBox=wanted.transformBox;
        this.transformSentKey=wanted.transformKey;
      }
      if(staging){
        const flags=allFlags();
        Object.assign(job,{doc:staging.doc,...(staging.orderUnchanged?{orderUnchanged:true}:{order:staging.order}),layers:staging.layers,surfaces:staging.surfaces,tiles:staging.tiles},flags===this.flagsSent?{}:{flags});
        this.flagsSent=flags;
        this.counts.sceneJobs++;if(staging.orderUnchanged)this.counts.deltaOrderJobs++;this.counts.layersSent+=staging.layers.length;this.counts.surfacesSent+=staging.surfaces.length;this.counts.tilesSent+=staging.tiles.length;this.counts.bitmapTilesSent+=staging.tiles.filter(t=>t.bitmap).length;
      }
      const o=wanted.overlay;
      if(o){
        const cov=this.coverageOf(wanted.doc,o);
        if(cov){
          const whole=rect(0,0,cov.width,cov.height),key=[o.layerId,o.target??'pixels',objectId(cov.token),cov.width,cov.height,cov.colorWord,o.alpha,o.mode],continuing=same(this.overlaySentKey,key);
          const dirty=o.takeDirty?.()??null,touched=o.bounds?.()??null,area=touched?intersect(continuing?dirty:dirty?union(touched,dirty):touched,whole):null;
          let overlay:EngineRequest['overlay']={layerId:o.layerId,target:o.target??'pixels',alpha:o.alpha,mode:o.mode,width:cov.width,height:cov.height,cropX:0,cropY:0,colorWord:cov.colorWord,bounds:area,reset:!continuing};
          if(area&&area.w>=1&&area.h>=1){
            const cx=Math.max(0,Math.floor(area.x)),cy=Math.max(0,Math.floor(area.y)),cw=Math.min(cov.width-cx,Math.ceil(area.x+area.w)-cx),ch=Math.min(cov.height-cy,Math.ceil(area.y+area.h)-cy);
            if(cw>0&&ch>0){
              const bytes=cov.readMask(rect(cx,cy,cw,ch));
              if(canUseSharedTileSlab()&&bytes.byteLength<=16*1024*1024){
                if(!this.strokeSab||this.strokeSab.byteLength<bytes.byteLength){
                  const cap=Math.max(1024*1024,1<<Math.ceil(Math.log2(bytes.byteLength)));
                  this.strokeSab=new SharedArrayBuffer(cap);
                  this.strokeSabSent=false;
                }
                new Uint8Array(this.strokeSab,0,bytes.byteLength).set(bytes);
                if(!this.strokeSabSent){job.strokeSab=this.strokeSab;this.strokeSabSent=true;}
                overlay={...overlay,coverageX:cx,coverageY:cy,coverageW:cw,coverageH:ch,coverageSabOffset:0,coverageSabLen:bytes.byteLength};
                this.counts.sabStrokeDabs++;
              }else{
                const buf=bytes.byteOffset===0&&bytes.byteLength===bytes.buffer.byteLength?bytes.buffer as ArrayBuffer:bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength) as ArrayBuffer;
                overlay={...overlay,coverageX:cx,coverageY:cy,coverageW:cw,coverageH:ch,coverageBytes:buf};
              }
            }
          }
          job.overlay=overlay;this.overlaySentKey=key;
        }else{
          const whole=rect(o.originX??0,o.originY??0,o.buffer.width,o.buffer.height),key=[o.layerId,o.target??'pixels',objectId(o.buffer),o.originX??0,o.originY??0,o.alpha,o.mode],continuing=same(this.overlaySentKey,key);
          const dirty=o.takeDirty?.()??null,touched=o.bounds?.()??whole,area=intersect(continuing?dirty:dirty?union(touched,dirty):touched,whole);
          let overlay:EngineRequest['overlay']={layerId:o.layerId,target:o.target??'pixels',alpha:o.alpha,mode:o.mode,originX:o.originX,originY:o.originY,width:o.buffer.width,height:o.buffer.height,cropX:0,cropY:0,bounds:null,reset:!continuing};
          if(area&&area.w>=1&&area.h>=1){const cx=Math.floor(area.x-whole.x),cy=Math.floor(area.y-whole.y),cw=Math.min(o.buffer.width-cx,Math.ceil(area.x+area.w-whole.x)-cx),ch=Math.min(o.buffer.height-cy,Math.ceil(area.y+area.h-whole.y)-cy);
            overlay={...overlay,cropX:cx,cropY:cy,bounds:area,bitmap:await createImageBitmap(o.buffer,cx,cy,cw,ch)};}
          job.overlay=overlay;this.overlaySentKey=key;
        }
      }else this.overlaySentKey=null;
      this.counts.jobs++;const sentAt=performance.now();this.exactJob=job.draft?0:id;
      const end=tracer.begin('engine render','render-worker',{rect:view.rect,scale:view.scale},Track.encode);
      const transfer:Transferable[]=job.overlay?.bitmap?[job.overlay.bitmap]:job.overlay?.coverageBytes?[job.overlay.coverageBytes]:[];
      const wantBitmap=!!this.wantsBitmap?.();
      // The worker's canvas changes on its own clock, the page's boxes on another: a
      // frame of another view presented there showed at the size and place of the last
      // one until the page caught up. So it only carries a gesture over a still
      // camera. The first such frame comes both ways, the bitmap over the canvas
      // that is getting its pixels; the next ones go straight to it.
      const gesture=wanted.fast&&!!job.draft&&!wantBitmap&&flag('gpuDirectCanvas')&&!flag('traceScreen')&&this.shown?.doc===wanted.doc&&sameView(this.shown.view,view);
      if(gesture&&!this.directCanvasSent&&this.acquireDirectCanvas){
        const directCanvas=this.acquireDirectCanvas();
        if(directCanvas){job.directCanvas=directCanvas;transfer.push(directCanvas);this.directCanvasSent=true;}
      }
      if(gesture&&this.directCanvasSent)job.direct=this.directView&&this.directView.doc===wanted.doc&&sameView(this.directView.view,view)?'show':'seed';
      const request=this.transport==='store'?(await wasmTier()).engine(job,transfer,this.storeSession):new Promise<EngineReply>((resolve,reject)=>{
        const worker=this.worker??=factory!();
        worker.onmessage=(event:MessageEvent<EngineReply>)=>{if(event.data.id===id)resolve(event.data);};
        worker.onerror=event=>{event.preventDefault();reject(new Error(event.message));};
        worker.onmessageerror=()=>reject(new Error('Cannot decode engine response'));
        worker.postMessage(job,transfer);
      });
      // While this frame renders, stage the next one: the snapshot (layer
      // metadata, tile reads) was serial with the render, and on a drag both
      // missed the frame that had just become free.
      if(base)this.prepareAhead(base,generation,stagedKey!);
      const reply=await request.then(reply=>{end({renderMs:reply.renderMs,draft:reply.draft,...reply.stats});return reply},error=>{end({error:String(error)});throw error});
      if(generation!==this.generation){reply.bitmap?.close();return;}
      if(reply.lost){this.lost('GPU device lost: the view stays on the CPU for a moment.');return;}
      // What this client believes the engine holds is wrong. Retrying would
      // send the same message forever: start again from an empty engine.
      if(reply.desync){this.warn('GPU engine state was out of step and has been rebuilt: '+reply.desync);this.purge();this.ready();return;}
      if(reply.error)throw new Error(reply.error);
      const stroke=wanted.overlay,priorStroke=stroke?this.sentLayers.get(stroke.layerId):undefined;
      if(staging){this.sourceKey=stagedKey!;this.commitState(base!);
        // These tiles just travelled in this staging: nothing to swap.
        for(const t of staging.sourceTiles){this.pendingSwaps.delete(t.id);this.sentMissing.delete(t.id);}
        for(const t of staging.missingTiles)this.sentMissing.set(t.id,t);
        for(const id of this.sentMissing.keys())if(!this.sentTiles.has(id))this.sentMissing.delete(id);
        // A surface re-sent here is a new object in the engine, so the stroke's
        // base changed under it: its next step must carry the whole overlay,
        // not only the area drawn since the last one.
        if(stroke&&priorStroke){const resent=new Set(staging.surfaces.map(s=>s.id)),now=staging.items.get(stroke.layerId);
          if(now&&((priorStroke.msg.pixels!==null&&priorStroke.msg.pixels===now.msg.pixels&&resent.has(now.msg.pixels))||(priorStroke.msg.mask!==null&&priorStroke.msg.mask===now.msg.mask&&resent.has(now.msg.mask)))){this.overlaySentKey=null;this.counts.overlayResends++;if(this.shown)this.shown.overlayKey=[];}}
      }
      if(reply.overlayResend){if(reply.waitingTiles?.length){this.hurry(reply.waitingTiles,generation);await this.arrival(reply.waitingTiles);}this.overlaySentKey=null;this.counts.overlayResends++;if(this.shown)this.shown.overlayKey=[];return;}
      if(reply.abandoned){this.swapped(swaps);return;}
      // The area drawn since the last send went with a frame that never came.
      if(reply.deferred||reply.unsupported)this.overlaySentKey=null;
      if(reply.deferred){this.defer(`GPU engine deferred the frame (${reply.deferred})`,'deferred');return;}
      // A GPU that has drawn is not missing: its memory was full, and the device could not be made again yet.
      // Taken for "no GPU" it left the document on the CPU for good, minutes a picture with thousands of layers.
      if(reply.unsupported==='webgpu-unavailable'&&this.counts.frames>0){this.lost('The GPU device could not be made again yet: trying again shortly.');return;}
      if(reply.unsupported){reply.bitmap?.close();this.unsupported=reply.unsupported;this.unsupportedBy=reply.unsupportedBy??[];this.ready();return;}
      this.unsupported=null;this.unsupportedBy=[];this.losses=0;
      this.swapped(swaps);
      if(reply.waitingTiles?.length)this.hurry(reply.waitingTiles,generation);
      if(reply.bitmap||reply.direct){
        if(this.wanted&&this.wanted.doc!==wanted.doc){reply.bitmap?.close();return;}
        if(reply.draft&&!wanted.fast)this.budgetSliceStreak++;else this.budgetSliceStreak=0;
        this.deferStreak=0;this.fallbackUntil=0;
        this.counts.frames++;this.counts.renderMs+=reply.renderMs??0;this.lastStats={renderMs:reply.renderMs,...reply.stats,memory:reply.memory};
        const s=reply.stats??{};this.log.push({at:Math.round(sentAt),ms:Math.round(performance.now()-sentAt),renderMs:reply.renderMs??0,prepareBoxesMs:s.prepareBoxesMs,tileSceneMs:s.tileSceneMs,tileSceneCacheHit:s.tileSceneCacheHit,supportsMs:s.supportsMs,graphSceneMs:s.graphSceneMs,drawLoopMs:s.drawLoopMs,submitWaitMs:s.submitWaitMs,bitmapMs:s.bitmapMs,nodeRenderMs:s.nodeRenderMs,gpuFrameMs:s.gpuFrameMs,gpuDrawMs:s.gpuDrawMs,gpuCopyMs:s.gpuCopyMs,scene:!!staging,layers:staging?.layers.length??0,tiles:staging?.tiles.length??0,fast:wanted.fast,draft:reply.draft===true,overlay:!!o,nodes:s.recomputedNodes,passes:(s.renderPasses??0)+(s.computePasses??0),rebuiltPx:s.recomputedPixels,rebuilt:(s as Record<string,unknown>).nodes,refused:s.nodesRefused,prefixHits:s.prefixHits,prefixBuilt:s.prefixBuilt,leafMoves:s.leafMoves,leafPatches:s.leafPatches,measureMs:s.measureMs===undefined?undefined:Math.round(s.measureMs),measureNodes:s.measureNodes,measureLegacy:s.measureLegacy,measureDerived:s.measureDerived,measureRenders:s.measureRenders,px:Math.round(view.rect.w*view.scale)+'x'+Math.round(view.rect.h*view.scale)});if(this.log.length>64)this.log.shift();
        if(!this.shown||!same(this.shown.key,wanted.key)||!same(this.shown.overlayKey,wanted.overlayKey))this.changePresentedAt=performance.now();
        // What the GPU itself spent on this frame (flag gpuTimestamps), on the
        // same timeline as the spans that say when the edit left the UI.
        if(typeof s.gpuFrameMs==='number'&&s.gpuFrameMs>0)tracer.at('GPU frame','gpu',sentAt,s.gpuFrameMs,{drawMs:s.gpuDrawMs,copyMs:s.gpuCopyMs,renderMs:reply.renderMs,scene:!!staging,overlay:!!o},Track.encode);
        // The backdrop only shows outside the frame, once the camera has moved:
        // a gesture with the camera still leaves it to the settled frame.
        const before=this.shown?.doc===wanted.doc?this.shown.view:undefined,stillCamera=wanted.fast&&!!before&&before.scale===view.scale&&before.rect.x===view.rect.x&&before.rect.y===view.rect.y&&before.rect.w===view.rect.w&&before.rect.h===view.rect.h;
        this.shown={doc:wanted.doc,view,key:wanted.key,overlayKey:wanted.overlayKey,draft:reply.draft===true,waiting:(reply.waitingTiles?.length??0)>0,dragKey:wanted.dragKey,recipe:recipeSerial,transformKey:wanted.transformKey};
        // The last document's picture goes too, so the preview or the empty page is what shows.
        if(reply.bitmap&&this.holdBack(wanted,reply.draft===true||(reply.waitingTiles?.length??0)>0)){reply.bitmap.close();this.onFrame(null,null);this.ready();return;}
        this.presentedDoc=wanted.doc;this.held=null;
        if(!reply.direct)this.directView=reply.seeded?{doc:wanted.doc,view}:null;
        if(reply.bitmap&&(!stillCamera||this.backdropDoc!==wanted.doc)){const end=tracer.begin('engine backdrop','render',{w:reply.bitmap.width,h:reply.bitmap.height});try{this.paintBackdrop(wanted.doc,reply.bitmap,view);}finally{end();}}
        {const end=tracer.begin('engine present','render');try{this.onFrame(reply.bitmap??null,view,reply.direct||reply.seeded?{w:reply.width??Math.max(1,Math.ceil(view.rect.w*view.scale)),h:reply.height??Math.max(1,Math.ceil(view.rect.h*view.scale))}:undefined);}finally{end();}}
        // N1: When a trace is recording, notify Diagnostics with the exact matrix this drag frame was drawn for.
        if(tracer.enabled&&flag('dragFrameCheck')&&wanted.drag){
          globalThis.dispatchEvent(new CustomEvent('lossy-drag-frame',{detail:{serial:wanted.drag.serial,ids:wanted.drag.ids,matrix:[...wanted.drag.matrix],view:{rect:{...view.rect},scale:view.scale},doc:wanted.doc,at:performance.now()}}));
        }
        // What this frame redrew: its damage when the kept frame was reused, else the whole view.
        if(s.partial===1){if((s.damageW??0)>0&&(s.damageH??0)>0)reportRedraw({x:s.damageX!,y:s.damageY!,w:s.damageW!,h:s.damageH!},'engine');}
        else reportRedraw(view.rect,'engine');
        if(!reply.draft&&!wanted.fast&&!wanted.drag&&!o&&!(reply.waitingTiles?.length)){this.cameraSharpening=false;this.scheduleViewTileRing();this.scheduleNextZoomPrewarm();
          const r=view.rect,d=wanted.doc;if(r.x<=0&&r.y<=0&&r.x+r.w>=d.width&&r.y+r.h>=d.height)this.backdropKey=wanted.key;else this.scheduleBackdrop();}
        this.ready();
      }
    }catch(error){if(generation===this.generation&&!(error instanceof DOMException&&error.name==='AbortError')){/** The staging in flight did not land: a prediction built on it is void. */this.ahead=null;this.overlaySentKey=null;this.defer(`GPU engine failed: ${String(error)}`,'error');}}
    finally{if(generation===this.generation){this.busy=false;this.exactJob=0;this.refreshStoreScene();if(!this.ahead&&!this.preparing)for(const id of this.pendingSwaps.keys())if(!this.sentTiles.has(id))this.pendingSwaps.delete(id);if(this.available&&this.wanted&&(!this.covers(this.wanted)||this.swappable)&&!this.unsupported)void this.pump();else{clearTimeout(this.progressTimer);this.progressTimer=undefined;if(this.progressShown){this.progressShown=false;globalThis.dispatchEvent(new CustomEvent('lossy-view-progress',{detail:{pending:false}}));}}}}
  }
  /**
   * The camera rect, plus a margin when only the camera moved: a pan then
   * stays inside the frame for a while. Edits render the bare view, since
   * every pixel of margin costs again on the next pointer move.
   */
  private renderView(w:NonNullable<GPUEngineClient['wanted']>):View{
    const r=w.view.rect,s=this.shown;
    if(!s||w.drag||!same(s.key,w.key)||!same(s.overlayKey,w.overlayKey))return {rect:{...r},scale:w.view.scale};
    // Nor right after a zoom of a large document: every effect in view is made again at the new
    // size, and the margin nearly doubled the wait for the part on screen.
    if(w.doc.layers.length>500&&(s.view.scale!==w.view.scale||s.draft))return {rect:{...r},scale:w.view.scale};
    // The margin in whole view pixels, so the frame's origin lies on the view's
    // pixel grid. A quarter of the view (e.g. 18.75 doc px at scale 2) put it
    // half a pixel off: a pan inside the margin then showed the picture shifted
    // by half a pixel, every sharp edge wrong until the next exact frame. At the
    // document's top or left edge the margin shrinks by whole pixels too.
    const k=w.view.scale;
    const padPxX=flag('viewTiles')?Math.min(256,Math.round(r.w*.25*k)):Math.round(r.w*.25*k);
    const padPxY=flag('viewTiles')?Math.min(256,Math.round(r.h*.25*k)):Math.round(r.h*.25*k);
    const left=Math.min(padPxX,Math.floor(r.x*k))/k,top=Math.min(padPxY,Math.floor(r.y*k))/k;
    const x0=r.x-Math.max(0,left),y0=r.y-Math.max(0,top),x1=Math.min(w.doc.width,r.x+r.w+padPxX/k),y1=Math.min(w.doc.height,r.y+r.h+padPxY/k);
    return {rect:{x:x0,y:y0,w:x1-x0,h:y1-y0},scale:k};
  }
  /**
   * The whole document in at most `side` pixels, drawn by the engine from the
   * scene it holds; null when it cannot (busy with a gesture, off, or tiles
   * that do not arrive). The frame on screen is left alone.
   */
  async picture(side:number,timeout=10_000,idle=false):Promise<HTMLCanvasElement|null>{
    const until=performance.now()+timeout,generation=this.generation;
    const settled=()=>!this.busy&&!!this.wanted&&this.covers(this.wanted)&&!this.wanted.overlay&&!this.wanted.drag&&same(this.sourceKey,this.wanted.key);
    while(!settled()){
      if(idle||!this.available||!this.wanted||this.unsupported||performance.now()>until)return null;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    if(!this.available||this.transport!=='store'||generation!==this.generation)return null;
    const doc=this.wanted!.doc,k=Math.min(1,side/Math.max(doc.width,doc.height));
    this.busy=true;
    try{
      while(performance.now()<until){
        if(idle&&!this.covers(this.wanted!))return null;
        const id=++this.next;if(idle)this.exactJob=id;// A gesture ends it early.
        const swaps=this.swapsNow(false),reply=await(await wasmTier()).engine({id,view:{rect:rect(0,0,doc.width,doc.height),scale:k},draft:false,readBitmap:true,...(swaps.length?{swaps}:{})},[],this.storeSession);
        if(generation!==this.generation||reply.lost||reply.error||reply.desync||reply.deferred||reply.unsupported||!reply.bitmap){reply.bitmap?.close();return null;}
        this.swapped(swaps);
        // A picture with holes, or with effects still owed, is not the document.
        if(reply.waitingTiles?.length){reply.bitmap.close();this.hurry(reply.waitingTiles,generation);await this.arrival(reply.waitingTiles);continue;}
        if(reply.draft){reply.bitmap.close();continue;}
        const out=newCanvas(Math.max(1,Math.round(doc.width*k)),Math.max(1,Math.round(doc.height*k)));
        ctx2d(out).drawImage(reply.bitmap,0,0,out.width,out.height);reply.bitmap.close();return out;
      }
      return null;
    }catch(error){this.warn('GPU engine could not draw the project preview: '+String(error));return null;}
    finally{if(generation===this.generation){this.busy=false;if(idle)this.exactJob=0;if(this.available&&this.wanted&&!this.covers(this.wanted))void this.pump();}}
  }
  /**
   * After an edit, draw the part of the backdrop that is out of view again. Zooming
   * out uncovered it, and the layers just moved were back at their old place there.
   */
  private scheduleBackdrop(tries=0):void{
    clearTimeout(this.backdropTimer);this.backdropTimer=undefined;
    const w=this.wanted;if(!w||this.backdropKey&&same(this.backdropKey,w.key))return;
    this.backdropTimer=setTimeout(async()=>{
      this.backdropTimer=undefined;const doc=w.doc,key=w.key,whole=await this.picture(1024,5000,true);
      if(this.backdropDoc!==doc||!this.backdrop||!this.wanted||!same(this.wanted.key,key)||this.backdropTimer!==undefined)return;
      // The engine was at something else. A new frame asks again by itself; the same one would not.
      if(!whole){if(tries<20&&this.wanted===w)this.scheduleBackdrop(tries+1);return;}
      ctx2d(this.backdrop).drawImage(whole,0,0,this.backdrop.width,this.backdrop.height);this.backdropKey=key;this.backdropSerial++;
    },150);
  }
  /** Lay each frame into a small whole-document picture shown outside the frame. */
  private paintBackdrop(doc:DocState,bitmap:ImageBitmap,view:View):void{
    const k=Math.min(1,1024/Math.max(doc.width,doc.height));
    const bw=Math.ceil(doc.width*k),bh=Math.ceil(doc.height*k);
    if(!this.backdrop||this.backdropDoc!==doc||this.backdrop.width!==bw||this.backdrop.height!==bh){
      this.backdrop=newCanvas(bw,bh);
      const bc=ctx2d(this.backdrop);
      bc.fillStyle=doc.matte;bc.fillRect(0,0,bw,bh);
      if(doc.preview)bc.drawImage(doc.preview,0,0,bw,bh);
    }
    this.backdropDoc=doc;this.backdropSerial++;
    ctx2d(this.backdrop).drawImage(bitmap,view.rect.x*k,view.rect.y*k,bitmap.width/view.scale*k,bitmap.height/view.scale*k);
  }
}
