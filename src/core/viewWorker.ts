import {ctx2d,resizeCanvas,contentBounds,contentRef} from './canvas';
import {rasterRef,maskRef} from './tiles/layer';
import {reportRedraw} from './redraws';
import {ensureHot,pinTile,ensureWasmTile} from './tiles/residency';
import {wasmTier} from './tiles/wasmTier';
import type {Tile} from './tiles/surface';
import {layerMeta,docMeta,type LayerMeta,type DocMeta} from '../io/project';
import {flag,flagNumber,flagRegistry} from './flags';
import {intersect,rect,roundOut,type Rect} from './rect';
import {tracer,Track,type WorkerTiming} from './trace';
import {TilePyramid,type PresentationHook,type TileView} from './tilePyramid';
import {ViewTilePool} from './viewTilePool';
import {GPUCompositor} from '../gpu/compositor';
import {newReadableCanvas} from './canvas';
import type {DocState,Layer,StrokeOverlay} from './types';
export interface SurfaceTileMessage {id:number;index:number;width:number;height:number;solid?:number}
export interface ViewStoreTile {id:number;storeId:number;width:number;height:number}
export interface ViewTileBitmap {id:number;bitmap:ImageBitmap}
export interface SurfaceMessage {id:number;width:number;height:number;area:Rect|null;bitmap?:ImageBitmap;tileGrid?:boolean;tiles?:SurfaceTileMessage[];fill?:number}
export interface LayerMessage {meta:LayerMeta;styleId:number;pixels:number|null;mask:number|null;recipe?:{source:number;nodes:unknown[]}}
export interface OverlayMessage {layerId:number;target:'pixels'|'mask';alpha:number;mode:GlobalCompositeOperation;originX?:number;originY?:number;width:number;height:number;bitmap:ImageBitmap;bounds:Rect|null}
/** `order` lists the whole scene bottom first; `layers` only the entries that changed since the last staged scene. */
export interface ViewRequest {id:number;view:{rect:Rect;scale:number};doc?:DocMeta;order?:number[];layers?:LayerMessage[];surfaces?:SurfaceMessage[];tileBitmaps?:ViewTileBitmap[];storeTiles?:ViewStoreTile[];storePort?:MessagePort;flags?:Record<string,boolean|number>;overlay?:OverlayMessage|null;trace?:boolean;band?:boolean;fast?:boolean}
export interface ViewReply {id:number;bitmap?:ImageBitmap;renderMs?:number;error?:string;work?:unknown;styleRenders?:number;workerSpans?:WorkerTiming[]}
/** Effect computations reported by every view worker of this page, for diagnostics and gates. */
let workerStyleRenders=0;
let factory:(()=>Worker)|null=null;
export function setViewWorkerFactory(value:()=>Worker):void{factory=value;}
export function viewWorkerAvailable():boolean{return !!factory;}
/** `layer`/`rev` (revFrames): the object and revision it was built from, so an
 * unchanged layer is reused without building its message again; `pi`/`mi`
 * are its surfaces' scene identities, which the reuse must still register. */
export interface SentLayer {msg:LayerMessage;adjust:string;layer?:Layer;rev?:number;pi?:string;mi?:string}
// Styles are immutable and compared by identity (styleId), adjustments by
// value: their settings object may be edited in place.
export function sameLayer(a:SentLayer,b:SentLayer):boolean{
  const x=a.msg,y=b.msg;if(x.pixels!==y.pixels||x.mask!==y.mask||x.styleId!==y.styleId||a.adjust!==b.adjust||(x.recipe?.source??0)!==(y.recipe?.source??0)||(x.recipe?.nodes.length??0)!==(y.recipe?.nodes.length??0)||!!y.recipe&&y.recipe.nodes.some((n,i)=>n!==x.recipe!.nodes[i]))return false;
  const p=x.meta as unknown as Record<string,unknown>,q=y.meta as unknown as Record<string,unknown>,keys=Object.keys(q);
  if(Object.keys(p).length!==keys.length)return false;
  for(const k of keys){if(k==='styles'||k==='adjustment')continue;const u=p[k],v=q[k];
    if(k==='frame'){const f=u as Rect|undefined,g=v as Rect|undefined;if(!f||!g||f.x!==g.x||f.y!==g.y||f.w!==g.w||f.h!==g.h)return false;}
    else if(u!==v)return false;}
  return true;
}
const CAMERA_SETTLE_MS=250;
/** The smallest step of a sqrt(2) ladder from 1 that is not below `scale`. */
function ladder(scale:number):number{let level=1;while(level/Math.SQRT2>=scale*(1-1e-9))level/=Math.SQRT2;return level;}
const same=(a:unknown[]|null,b:unknown[])=>a===b||!!a&&a.length===b.length&&a.every((v,i)=>v===b[i]);
const objects=new WeakMap<object,number>();let serial=0;
function objectId(o:object|undefined):number{if(!o)return 0;let id=objects.get(o);if(!id){id=++serial;objects.set(o,id)}return id;}
// Unlike nested setTimeout(0), scheduler.yield does not impose a 4 ms delay
// for every small batch in a document with thousands of layers.
const yieldToInput=()=>{const scheduler=(globalThis as unknown as {scheduler?:{yield():Promise<void>}}).scheduler;return scheduler?scheduler.yield():new Promise<void>(resolve=>setTimeout(resolve,0));};
/** One serialized worker scene; camera changes reuse its immutable pixel surfaces. */
export class ViewWorkerClient {
  private pyramid:TilePyramid|null=null;private tilePool:ViewTilePool|null=null;private tileGpu:GPUCompositor|null=null;private tileGpuRendered=0;private pyramidActive=false;
  private worker:Worker|null=null;private closeStorePort:(()=>void)|null=null;private busy=false;private next=0;private generation=0;
  private sent=new Set<number>();private sourceKey:unknown[]|null=null;
  private surfaceIds=new Map<string,number>();private surfaceSerial=0;
  private sourceRevision=0;
  private prepared=new Map<number,SurfaceMessage>();
  private preparedStoreTiles=new Map<number,{upload:ViewStoreTile;source:Tile}>();
  private sentTiles=new Set<number>();private preparedTiles=new Map<number,ImageBitmap>();
  private wanted:{doc:DocState;key:unknown[];view:{rect:Rect;scale:number};overlay:StrokeOverlay|null;overlayKey:unknown[];fast:boolean}|null=null;
  private last:{bitmap:ImageBitmap;view:{rect:Rect;scale:number};key:unknown[];doc:DocState}|null=null;
  private preview:HTMLCanvasElement|undefined;
  private previewDoc:DocState|null=null;
  private reject:((error:Error)=>void)|null=null;
  private completeKey:unknown[]|null=null;
  /**
   * Whole-document frames kept per render scale, with the request each one
   * answers. Zooming back to a scale already rendered shows it at once, and
   * the sharpest one stands in under a cropped view while its frame renders,
   * instead of the project thumbnail.
   */
  private levels=new Map<number,{bitmap:ImageBitmap;complete:unknown[];used:number}>();private levelUse=0;
  /**
   * Set when a stroke leaves the tile pyramid for the whole-frame path: the
   * pyramid's picture is then the newest one, and the kept levels and `last`
   * may be several edits older. Drawn over it they showed the document as it
   * was before those edits until the first stroke frame arrived (flicker on
   * every brush and eraser stroke). Cleared by the next frame this path keeps.
   */
  private pyramidNewer=false;
  /**
   * When the camera last moved with the document unchanged. A wheel zoom
   * passes through several scales in a second; a job cannot be stopped once
   * sent, so starting one for each would leave the worker composing a scale
   * already left behind (seconds, for a whole new level) while the one asked
   * for waits. Camera-only jobs start once the view has held still.
   */
  private cameraMoved=0;private camera:{rect:Rect;scale:number}|null=null;private settleTimer:ReturnType<typeof setTimeout>|null=null;
  available=true;
  get hasFrame():boolean{return this.pyramidActive?!!this.pyramid?.hasFrame:this.last!==null||!!this.pyramid?.hasFrame;}
  get idle():boolean{return this.pyramidActive?!!this.pyramid?.idle:!this.busy;}
  /** The frame last drawn is the one asked for, not an older one standing in. */
  /** The tile pyramid's scene revision, or null while frames come from the whole-view path. */
  get sceneRevision():number|null{return this.pyramidActive&&this.pyramid?this.pyramid.sceneRevision:null;}
  /** Document areas on screen rendered for a scene revision in [from, to) (see TilePyramid.renderedIn). */
  renderedIn(doc:DocState,from:number,to:number,view:{rect:Rect;scale:number}):Rect[]{return this.pyramidActive&&this.pyramid?this.pyramid.renderedIn(doc,from,to,view):[];}
  get current():boolean{return this.pyramidActive?!!this.pyramid?.current:!!this.wanted&&same(this.completeKey,this.key(this.wanted));}
  constructor(private ready:()=>void,private band=false,private tile=false,private workerMemMb?:number){}
  /** A pool lane's memory share changed; the worker reads it from the flags of its next job. */
  private flagsStale=false;
  resize(memMb:number):void{if(memMb!==this.workerMemMb){this.workerMemMb=memMb;this.flagsStale=true;}}
  /** A pool lane keeps its incremental scene, but never retains full-document levels. */
  async readTile(doc:DocState,key:unknown[],view:TileView,target:HTMLCanvasElement):Promise<HTMLCanvasElement>{
    if(!factory||!this.available)throw new Error('Tile worker unavailable');
    const generation=this.generation;this.draw(doc,key,view,target);const requested=this.key(this.wanted!);
    while(!same(this.completeKey,requested)){
      if(!this.available||generation!==this.generation)throw new Error('Tile render cancelled or unavailable');
      await this.settled();
    }
    this.draw(doc,key,view,target);return target;
  }
  /** Serialized caller: full-resolution compression cells, never screen proxies. */
  async readRegion(doc:DocState,key:unknown[],area:Rect,target:HTMLCanvasElement,overlay:StrokeOverlay|null=null):Promise<HTMLCanvasElement>{
    if(!factory||!this.available)throw new Error('Region worker unavailable');
    const generation=this.generation;
    this.draw(doc,key,{rect:area,scale:1},target,overlay);
    const requested=this.key(this.wanted!);
    while(!same(this.completeKey,requested)){
      if(!this.available||generation!==this.generation)throw new Error('Region render cancelled or unavailable');
      await this.settled();
    }
    this.draw(doc,key,{rect:area,scale:1},target,overlay);return target;
  }
  /**
   * Resolves when a job ends. Polling on a timer woke the main thread ~250
   * times a second per tile in flight, each comparing a key with an entry for
   * every layer. The timeout only guards against a job that never settles.
   */
  private waiters:(()=>void)[]=[];
  private settled():Promise<void>{return new Promise<void>(resolve=>{const timer=setTimeout(done,250);function done(){clearTimeout(timer);resolve();}this.waiters.push(done);});}
  private wake():void{for(const done of this.waiters.splice(0))done();}
  /**
   * The scene key goes in by reference: it has an entry for every layer, and
   * copying and comparing it element by element several times a frame was a
   * fifth of the main thread on a 4096-layer document. `draw` interns it, so
   * an unchanged scene is the same array and compares by identity.
   */
  private key(wanted:NonNullable<ViewWorkerClient['wanted']>):unknown[]{return [wanted.key,wanted.view.rect.x,wanted.view.rect.y,wanted.view.rect.w,wanted.view.rect.h,wanted.view.scale,...wanted.overlayKey,wanted.fast?1:0];}
  draw(doc:DocState,key:unknown[],view:{rect:Rect;scale:number},target:HTMLCanvasElement,overlay:StrokeOverlay|null=null,fast=false,over?:PresentationHook):void{
    // One full comparison per call, instead of one in every check below.
    const prior=this.wanted?.key;if(prior&&prior!==key&&same(prior,key))key=prior;
    // Tiles are exact, so a fast frame needs no approximation of its own.
    // Leaving the pyramid for one started the full-frame path: a second
    // worker scene, cold, composing whole documents beside the tile lanes.
    this.pyramidActive=!this.band&&!this.tile&&flag('tilePyramid')&&!overlay;
    if(this.pyramidActive){
      const pool=this.tilePool??=new ViewTilePool(memMb=>{
        const lane=new ViewWorkerClient(()=>{},false,true,memMb),target=newReadableCanvas(1,1);
        return {render:async(doc,key,view)=>{await lane.readTile(doc,key,view,target);return createImageBitmap(target)},purge:()=>lane.purge(),resize:memMb=>lane.resize(memMb)};
      });
      const count=pool.configure(doc,key),pyramid=this.pyramid??=new TilePyramid(async(doc,key,view)=>{
        if(flag('gpuCompose')){const gpu=this.tileGpu??=new GPUCompositor();const bitmap=await gpu.renderTile(doc,view);if(bitmap){this.tileGpuRendered++;return bitmap;}}
        return pool.render(doc,key,view);
      },this.ready,count);
      pyramid.setConcurrency(count);
      if(pyramid.available){pyramid.draw(doc,key,view,target,fast,over);this.pyramidNewer=true;return;}
      // CPU synchronous composition in the caller remains the final fallback.
      this.available=false;this.ready();return;
    }
    if(!same(this.wanted?.key??null,key))this.sourceRevision++;
    // At overview zoom the complete image is small. Retain it in document
    // coordinates so a pan only translates pixels instead of rebuilding every
    // group and effect in a differently cropped worker scene.
    // The whole image renders at the next level of a sqrt(2) ladder at or above
    // the view scale and is drawn scaled down: zooming within one level is a
    // resample, not a new composition of every layer.
    const fits=(scale:number,limit:number)=>{const w=Math.ceil(doc.width*scale),h=Math.ceil(doc.height*scale);return w<=8192&&h<=8192&&w*h<=limit;};
    const level=view.scale<1?ladder(view.scale):view.scale;
    const overview=!this.band&&!this.tile&&doc.layers.length>=1024;
    const scale=overview&&fits(level,4_500_000)?level:view.scale,whole=overview&&(scale!==view.scale||fits(view.scale,2_000_000));
    const renderView={rect:whole?rect(0,0,doc.width,doc.height):{...view.rect},scale};
    // The camera as asked, not as rendered: a whole-image level stays the
    // same across several wheel steps that are still a moving camera.
    const seen=this.camera;this.camera={rect:{...view.rect},scale:view.scale};
    if(seen&&this.wanted&&same(this.wanted.key,key)&&(seen.scale!==view.scale||seen.rect.x!==view.rect.x||seen.rect.y!==view.rect.y||seen.rect.w!==view.rect.w||seen.rect.h!==view.rect.h))this.cameraMoved=performance.now();
    this.wanted={doc,key,view:renderView,overlay:overlay?{...overlay,takeDirty:undefined}:null,overlayKey:overlay?[contentRef(overlay.buffer).id,overlay.version?.(),overlay.layerId,overlay.target,overlay.alpha,overlay.mode,overlay.originX,overlay.originY]:[null],fast};
    if(this.previewDoc!==doc){this.previewDoc=doc;this.preview=doc.preview;}
    resizeCanvas(target,Math.ceil(view.rect.w*view.scale),Math.ceil(view.rect.h*view.scale));
    const c=ctx2d(target);c.clearRect(0,0,target.width,target.height);c.fillStyle=doc.matte;c.fillRect(0,0,target.width,target.height);
    c.imageSmoothingQuality='high';
    const want=this.key(this.wanted);
    this.reuseLevel();
    if(this.pyramid?.hasFrame)this.pyramid.drawCached(doc,view,target);
    if(this.preview&&!this.pyramid?.hasFrame)c.drawImage(this.preview,view.rect.x*this.preview.width/doc.width,view.rect.y*this.preview.height/doc.height,view.rect.w*this.preview.width/doc.width,view.rect.h*this.preview.height/doc.height,0,0,target.width,target.height);
    // Under a frame that does not cover the view, the sharpest whole image.
    if(!(whole&&this.last&&same(this.completeKey,want))){let best:ImageBitmap|null=null;for(const kept of this.levels.values())if((!this.pyramidNewer||same(kept.complete,want))&&(!best||kept.bitmap.width>best.width))best=kept.bitmap;
      if(best&&best!==this.last?.bitmap)c.drawImage(best,-view.rect.x*view.scale,-view.rect.y*view.scale,doc.width*view.scale,doc.height*view.scale);}
    if(this.last&&(this.last.doc===doc||same(this.last.key,key))&&(!this.pyramidNewer||same(this.last.key,key))){c.drawImage(this.last.bitmap,(this.last.view.rect.x-view.rect.x)*view.scale,(this.last.view.rect.y-view.rect.y)*view.scale,this.last.bitmap.width*view.scale/this.last.view.scale,this.last.bitmap.height*view.scale/this.last.view.scale);if(same(this.last.key,key))doc.preview=undefined;}
    if(!same(this.completeKey,want))void this.pump();
  }
  /** State for a diagnostics report: what is shown, what is wanted, what is kept. */
  stats():Record<string,unknown>{
    if(this.pyramidActive&&this.pyramid)return {available:this.available,styleRenders:workerStyleRenders,...this.pyramid.stats(),...this.tilePool?.stats(),gpuTilesRendered:this.tileGpuRendered,gpuLastError:this.tileGpu?.lastError??null};
    return {available:this.available,styleRenders:workerStyleRenders,busy:this.busy,current:this.current,jobs:this.next,
      wanted:this.wanted?{rect:this.wanted.view.rect,scale:this.wanted.view.scale,fast:this.wanted.fast,overlay:!!this.wanted.overlay}:null,
      shown:this.last?{rect:this.last.view.rect,scale:this.last.view.scale,width:this.last.bitmap.width,height:this.last.bitmap.height}:null,
      levels:[...this.levels.keys()],sentLayers:this.sentLayers.size,surfaces:this.sent.size};
  }
  /** Show a kept level that answers the current request; true if one did. */
  private reuseLevel():boolean{
    const wanted=this.wanted;if(!wanted)return false;const want=this.key(wanted);
    if(same(this.completeKey,want))return false;
    for(const kept of this.levels.values())if(same(kept.complete,want)){
      this.last={bitmap:kept.bitmap,view:wanted.view,key:wanted.key,doc:wanted.doc};this.completeKey=want;wanted.doc.preview=undefined;return true;}
    return false;
  }
  /** Replace the frame shown, keeping whole-document frames as levels. */
  private keep(frame:NonNullable<ViewWorkerClient['last']>,complete:unknown[],doc:DocState):void{
    const old=this.last;this.last=frame;this.pyramidNewer=false;
    if(!this.tile&&!this.band)reportRedraw(frame.view.rect,'worker');
    if(!this.tile&&frame.view.rect.x===0&&frame.view.rect.y===0&&frame.view.rect.w===doc.width&&frame.view.rect.h===doc.height){
      const prior=this.levels.get(frame.view.scale);if(prior&&prior.bitmap!==frame.bitmap)prior.bitmap.close();
      this.levels.set(frame.view.scale,{bitmap:frame.bitmap,complete,used:++this.levelUse});
      while(this.levels.size>3){let oldest:number|null=null,used=Infinity;for(const [s,e]of this.levels)if(e.used<used){used=e.used;oldest=s;}
        const gone=this.levels.get(oldest!)!;this.levels.delete(oldest!);if(gone.bitmap!==this.last.bitmap)gone.bitmap.close();}
    }
    if(old&&old.bitmap!==frame.bitmap&&![...this.levels.values()].some(e=>e.bitmap===old.bitmap))old.bitmap.close();
  }
  purge():void{this.preparedStoreTiles.clear();this.sentTiles.clear();for(const bitmap of this.preparedTiles.values())bitmap.close();this.preparedTiles.clear();this.pyramid?.purge();this.pyramid=null;this.tilePool?.purge();this.tilePool=null;this.tileGpu?.dispose();this.tileGpu=null;this.tileGpuRendered=0;this.pyramidActive=false;if(this.settleTimer){clearTimeout(this.settleTimer);this.settleTimer=null;}const wasBusy=this.busy;this.generation++;this.reject?.(new DOMException('View cancelled','AbortError'));this.reject=null;this.closeStorePort?.();this.closeStorePort=null;this.worker?.terminate();this.worker=null;this.busy=false;if(this.last&&![...this.levels.values()].some(e=>e.bitmap===this.last!.bitmap))this.last.bitmap.close();this.last=null;for(const e of this.levels.values())e.bitmap.close();this.levels.clear();this.sent.clear();this.sentLayers.clear();for(const s of this.prepared.values())s.bitmap?.close();this.prepared.clear();this.sourceKey=null;this.completeKey=null;this.wanted=null;this.preview=undefined;this.previewDoc=null;this.wake();if(wasBusy)!this.band&&!this.tile&&globalThis.dispatchEvent(new CustomEvent('lossy-view-progress',{detail:{pending:false}}));}
  /**
   * The scene the worker holds, by layer id, as of the last completed job.
   *
   * A drag changes one layer's position, but a complete snapshot serialized
   * and re-staged all of them: tens of milliseconds of main-thread work and a
   * worker scene of new objects for every pointer move on a large document.
   * Only layers that differ from this map are sent; the worker keeps the rest.
   */
  private sentLayers=new Map<number,SentLayer>();
  private async snapshot(doc:DocState,generation:number):Promise<{doc:DocMeta;order:number[];layers:LayerMessage[];surfaces:SurfaceMessage[];tileBitmaps:ViewTileBitmap[];storeTiles:ViewStoreTile[];sourceTiles:Tile[];tileIds:Set<number>;ids:Set<number>;items:Map<number,SentLayer>}>{
    const metadata=docMeta(doc),order:number[]=[],layers:LayerMessage[]=[],surfaces:SurfaceMessage[]=[],ids=new Set<number>(),items=new Map<number,SentLayer>();
    const revision=this.sourceRevision;
    const check=()=>{if(generation!==this.generation||!this.wanted||revision!==this.sourceRevision)throw new DOMException('Scene superseded','AbortError');};
    const uploads:{id:number;tiled:Layer['surface'];ref:HTMLCanvasElement}[]=[];
    const tileIds=new Set<number>(),captures=new Map<number,Promise<void>>();
    const captureTile=(tile:Tile):Promise<void>=>{
      const known=captures.get(tile.id);if(known)return known;
      const work=(async()=>{
        const release=pinTile(tile);
        try{
          if(tile.pending)await tile.pending;check();
          if(tile.solid!==undefined)return;
          tileIds.add(tile.id);
          if(this.sentTiles.has(tile.id)||this.preparedTiles.has(tile.id)||this.preparedStoreTiles.has(tile.id))return;
          if(flag('wasmStore')){
            const storeId=await ensureWasmTile(tile);check();
            if(storeId!==undefined){this.preparedStoreTiles.set(tile.id,{upload:{id:tile.id,storeId,width:tile.width,height:tile.height},source:tile});return;}
          }
          await ensureHot(tile,false);check();
          const bitmap=await createImageBitmap(tile.hot!);
          try{check();}catch(error){bitmap.close();throw error;}
          this.preparedTiles.set(tile.id,bitmap);
        }finally{release();}
      })();captures.set(tile.id,work);return work;
    };
    // Synchronous: unchanged layers cost a metadata comparison, no awaits.
    const surface=(l:Layer,mask:boolean):number|null=>{
      const tiled=mask?l.maskSurface:l.surface;
      const ref=mask?maskRef(l):rasterRef(l);if(!ref)return null;
      const identity=tiled?`tiles:${tiled.sceneIdentity()}`:`canvas:${contentRef(ref).id}`;
      if(tiled)for(const tile of tiled.tiles.values())if(tile.solid===undefined)tileIds.add(tile.id);
      let id=this.surfaceIds.get(identity);if(!id){id=++this.surfaceSerial;this.surfaceIds.set(identity,id)}
      if(ids.has(id))return id;ids.add(id);if(this.sent.has(id))return id;
      const cached=this.prepared.get(id);if(cached)surfaces.push(cached);else uploads.push({id,tiled,ref});
      return id;
    };
    for(const l of doc.layers){
      const meta=layerMeta(l),styleId=objectId(l.styles??undefined);
      const msg:LayerMessage={meta,styleId,pixels:l.kind==='group'?null:surface(l,false),mask:surface(l,true)};
      const item={msg,adjust:l.kind==='adjustment'?JSON.stringify(l.adjustment):''},prior=this.sentLayers.get(l.id);
      order.push(l.id);items.set(l.id,item);
      if(!prior||!sameLayer(prior,item))layers.push(msg);
    }
    for(let i=0;i<uploads.length;i+=64){
      const batch=uploads.slice(i,i+64);
      check();
      // Bound captures in flight: serial awaits cost one browser round trip
      // per asset, while unbounded captures retain too much staging memory.
      for(let start=0;start<batch.length;start+=4){
      const captured=await Promise.allSettled(batch.slice(start,start+4).map(async({id,tiled,ref})=>{
        const width=tiled?.width??ref.width,height=tiled?.height??ref.height,bounds=tiled?tiled.bounds():contentBounds(ref),area=bounds&&intersect(roundOut(bounds),rect(0,0,width,height));
        if(tiled){
          const entries=[...tiled.tiles],tiles:SurfaceTileMessage[]=[];
          for(let index=0;index<entries.length;index++){
            const [position,tile]=entries[index]!;
            await captureTile(tile);
            tiles.push({id:tile.id,index:position,width:tile.width,height:tile.height,solid:tile.solid});
            if(index%32===31){await yieldToInput();check();}
          }
          const message:SurfaceMessage={id,width,height,area,tiles,fill:tiled.fill};this.prepared.set(id,message);surfaces.push(message);return;
        }
        const canvas=area?ref:null;
        const bitmap=canvas?await createImageBitmap(canvas,...(tiled?[0,0,area!.w,area!.h]:[area!.x,area!.y,area!.w,area!.h]) as [number,number,number,number]):undefined;
        try{check()}catch(error){bitmap?.close();throw error;}
        const message={id,width,height,area,bitmap,tileGrid:!!tiled};this.prepared.set(id,message);surfaces.push(message);
      }));
      const failed=captured.find(r=>r.status==='rejected');if(failed?.status==='rejected')throw failed.reason;
      }
      await yieldToInput();
    }
    check();
    // Keep immutable assets across superseded scene metadata, but release
    // assets no longer referenced by the latest complete scene.
    for(const [id,s]of this.prepared)if(!ids.has(id)){s.bitmap?.close();this.prepared.delete(id);}
    for(const [id,bitmap]of this.preparedTiles)if(!tileIds.has(id)){bitmap.close();this.preparedTiles.delete(id);}
    for(const id of this.preparedStoreTiles.keys())if(!tileIds.has(id))this.preparedStoreTiles.delete(id);
    const stagedStore=[...this.preparedStoreTiles].filter(([id])=>tileIds.has(id)&&!this.sentTiles.has(id)).map(([,value])=>value);
    const storeTiles=stagedStore.map(value=>value.upload),sourceTiles=stagedStore.map(value=>value.source);
    const tileBitmaps=[...this.preparedTiles].filter(([id])=>tileIds.has(id)&&!this.sentTiles.has(id)).map(([id,bitmap])=>({id,bitmap}));
    return{doc:metadata,order,layers,surfaces,tileBitmaps,storeTiles,sourceTiles,tileIds,ids,items};
  }
  private async pump():Promise<void>{
    if(this.busy||!this.wanted||!this.available||!factory)return;
    const still=performance.now()-this.cameraMoved;
    if(!this.band&&!this.tile&&this.last&&still<CAMERA_SETTLE_MS){
      this.settleTimer??=setTimeout(()=>{this.settleTimer=null;void this.pump();},CAMERA_SETTLE_MS-still+1);
      return;
    }
    // A long job may end after the view went back to a level already kept.
    if(this.reuseLevel()){this.ready();!this.band&&!this.tile&&globalThis.dispatchEvent(new CustomEvent('lossy-view-progress',{detail:{pending:false}}));return;}
    this.busy=true;
    const wanted=this.wanted,generation=this.generation;let staging:Awaited<ReturnType<ViewWorkerClient['snapshot']>>|undefined;
    !this.band&&!this.tile&&globalThis.dispatchEvent(new CustomEvent('lossy-view-progress',{detail:{pending:true}}));
    try{
      // A short live stroke often commits before an expensive background
      // render could finish. Coalesce it with that commit instead of queueing
      // two complete compositions before its final pixels can be presented.
      if(wanted.overlay&&!same(this.sourceKey,wanted.key)){await new Promise<void>(resolve=>setTimeout(resolve,80));if(generation!==this.generation||!this.wanted||!same(wanted.key,this.wanted.key))return;}
      if(!same(this.sourceKey,wanted.key)){const end=tracer.begin('view snapshot','render-worker',{layers:wanted.doc.layers.length},Track.encode);try{staging=await this.snapshot(wanted.doc,generation)}finally{end()}}
      if(generation!==this.generation||!this.wanted||!same(wanted.key,this.wanted.key))return;
      const current=this.wanted,view=current.view,id=++this.next,job:ViewRequest={id,view,trace:tracer.enabled,band:this.band,fast:current.fast};
      if(current.overlay){const o=current.overlay;job.overlay={layerId:o.layerId,target:o.target??'pixels',alpha:o.alpha,mode:o.mode,originX:o.originX,originY:o.originY,width:o.buffer.width,height:o.buffer.height,bounds:o.bounds?o.bounds():rect(o.originX??0,o.originY??0,o.buffer.width,o.buffer.height),bitmap:await createImageBitmap(o.buffer)};}
      if(staging||this.flagsStale){
        this.flagsStale=false;const flags=Object.fromEntries(Object.keys(flagRegistry).map(name=>[name,typeof flagRegistry[name]!.default==='number'?flagNumber(name,Number(flagRegistry[name]!.default)):flag(name)]));
        if(this.workerMemMb!==undefined){flags.memMb=this.workerMemMb;flags.fxMb=Math.min(flagNumber('fxMb',this.workerMemMb*.15),this.workerMemMb*.15);}
        job.flags=flags;if(staging)Object.assign(job,{doc:staging.doc,order:staging.order,layers:staging.layers,surfaces:staging.surfaces,tileBitmaps:staging.tileBitmaps,storeTiles:staging.storeTiles});
      }
      if(!this.closeStorePort&&flag('wasmStore')){
        const connection=await(await wasmTier()).readPort();
        if(generation!==this.generation){connection.close();return;}
        this.closeStorePort=connection.close;job.storePort=connection.port;
      }
      if(generation!==this.generation)return;
      const worker=this.worker??=factory();
      const end=tracer.begin(this.band?'compression region worker':'view worker','render-worker',{layers:current.doc.layers.length,rect:view.rect},Track.encode);
      const reply=await new Promise<ViewReply>((resolve,reject)=>{
        this.reject=reject;
        worker.onmessage=(event:MessageEvent<ViewReply>)=>event.data.error?reject(new Error(event.data.error)):resolve(event.data);
        worker.onerror=event=>{event.preventDefault();reject(new Error(event.message))};
        worker.onmessageerror=()=>reject(new Error('Cannot decode view worker response'));
        worker.postMessage(job,[...(job.storePort?[job.storePort]:[]),...(staging?.surfaces??[]).flatMap(s=>s.bitmap?[s.bitmap]:[]),...(staging?.tileBitmaps??[]).map(t=>t.bitmap),...(job.overlay?[job.overlay.bitmap]:[])]);
        for(const s of staging?.surfaces??[])this.prepared.delete(s.id);
        for(const tile of staging?.tileBitmaps??[])this.preparedTiles.delete(tile.id);
        for(const tile of staging?.storeTiles??[])this.preparedStoreTiles.delete(tile.id);
      }).then(reply=>{
        workerStyleRenders+=reply.styleRenders??0;
        for(const span of reply.workerSpans??[])tracer.remoteSpan(span.worker??'View worker',span);
        end({renderMs:reply.renderMs,work:reply.work,styleRenders:reply.styleRenders});
        return reply
      },error=>{end({error:String(error)});throw error}).finally(()=>{if(generation===this.generation)this.reject=null;});
      if(generation!==this.generation){reply.bitmap?.close();return;}
      if(staging){this.sent=staging.ids;this.sentTiles=staging.tileIds;this.sentLayers=staging.items;this.sourceKey=wanted.key;}
      if(reply.bitmap&&this.wanted&&same(wanted.key,this.wanted.key)){this.completeKey=this.key(current);this.keep({bitmap:reply.bitmap,view,key:wanted.key,doc:current.doc},this.completeKey,current.doc);current.doc.preview=undefined;this.ready();}else reply.bitmap?.close();
    }catch(error){if(generation===this.generation&&!(error instanceof DOMException&&error.name==='AbortError')){this.available=false;globalThis.dispatchEvent(new CustomEvent('lossy-perf-warning',{detail:`View worker failed: ${String(error)}`}));this.ready();}}
    finally{this.wake();if(generation===this.generation){this.busy=false;if(this.available&&this.wanted&&!same(this.completeKey,this.key(this.wanted)))void this.pump();else !this.band&&!this.tile&&globalThis.dispatchEvent(new CustomEvent('lossy-view-progress',{detail:{pending:false}}));}}
  }
}
