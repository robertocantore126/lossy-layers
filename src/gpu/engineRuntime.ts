import {GPUCompositor,gpuUnsupported,gpuRefusals,knownTileBox} from './compositor';
import {attachSurface,snapshotLayer} from '../core/tiles/layer';
import {TiledSurface,TILE,rgba,type Tile} from '../core/tiles/surface';
import {bitmapOfRaw,ensureHot} from '../core/tiles/residency';
import {newCanvas,ctx2d} from '../core/canvas';
import {intersect,rect,type Rect} from '../core/rect';
import {draggedDoc} from '../core/layerDrag';
import {styleIsActive} from '../effects/style';
import type {Affine} from '../core/transform';
import {flag,saveFlags} from '../core/flags';
import {registerBuiltinFilters} from '../filters/builtin';
import {getFilter} from '../filters/registry';
import type {DocState,Layer} from '../core/types';
import type {EngineRequest,EngineReply} from './engineClient';
import type {RawTileSource} from './storeUpload';

export interface EngineRuntimeOptions {
  rawTile?: RawTileSource;
  /** Release the runtime's retained store handle when its scene drops a tile. */
  releaseTile?: (tile: Tile) => void;
}
const plain=(id:number,width:number,height:number,extra:Partial<Tile>):Tile=>({id,width,height,pins:0,secondChance:true,...extra});
/** Pause between asking the adapter for a device again, after a loss. */
const REVIVE_MS=1500;
/**
 * Ids of the tiles a live stroke makes. Shared by every runtime in the worker:
 * the GPU compositor's alpha boxes are keyed by tile id for the whole worker,
 * so a restarted runtime counting from -1 again would read another tile's box.
 */
let strokeTileId=-1;
/** A job named a tile, surface or layer this runtime does not hold. */
class Desync extends Error {}
let filtersReady=false;
function ensureFilters():void {
  if(filtersReady)return;
  // Several engine sessions share this module and registry in the store
  // worker. A host may also have registered the same builtins before us.
  if(!getFilter('levels'))registerBuiltinFilters();
  filtersReady=true;
}

/** GPU scene independent of message transport; legacy and store workers can host it. */
export class EngineRuntime {
  private tiles=new Map<number,Tile>();
  private surfaces=new Map<number,TiledSurface>();
  private styles=new Map<number,Layer['styles']>();
  private scene=new Map<number,{layer:Layer;pixels:number|null;mask:number|null;recipeSource:number|null;styleId:number}>();
  /** The order of the last staged scene, to tell a pure move from a list change. */
  private order:number[]=[];
  /** O(1) id -> index lookup into `this.order` for delta scene patching. */
  private orderIndex=new Map<number,number>();
  /** Persistent SharedArrayBuffer for zero-copy live brush coverage from main thread. */
  private strokeSab:SharedArrayBuffer|null=null;
  private gpu:GPUCompositor;
  private doc:DocState|null=null;
  private lost=false;
  /** Earliest time the next device request may run; job.lose sets it too. */
  private retryAt=0;
  reviveAttempts=0;
  /**
   * One canvas per tile size, for building stroke tiles. Each is drawn and
   * snapshotted in one synchronous step, so concurrent tiles cannot mix, and a
   * context no longer has to be created per tile per frame.
   */
  private strokeCanvases=new Map<string,HTMLCanvasElement>();
  private strokeCanvas(w:number,h:number):HTMLCanvasElement {
    const key=w+'x'+h;let canvas=this.strokeCanvases.get(key);
    if(!canvas)this.strokeCanvases.set(key,canvas=newCanvas(w,h));
    return canvas;
  }
  private strokeTiles=new Set<Tile>();
  /** How many surface slots use each tile, and the tile ids each surface counted. */
  private tileRefs=new Map<number,number>();
  private surfaceRefs=new Map<number,number[]>();
  /** Tiles that have no user yet, or lost their last one: the next sweep releases them. */
  private unreferenced=new Set<number>();
  private strokeSurface:{layerId:number;target:'pixels'|'mask';base:TiledSurface;surface:TiledSurface}|null=null;
  private dragSession:{serial:number;ids:number[];matrix:Affine}|null=null;
  /** The drag whose layers cannot be shown as one kept picture: they are drawn in place instead. */
  private refusedDrag=0;
  /** Tiles without pixels yet, and where each is used: surface id and index. */
  private missing=new Map<number,[number,number][]>();
  private directOutput=false;
  private lastTransformBox:EngineRequest['transformBox']=null;
  private overlayStats={overlayTiles:0,overlayPixels:0};
  private queue:Promise<unknown>=Promise.resolve();
  private disposed=false;
  constructor(private options:EngineRuntimeOptions={}) {
    ensureFilters();
    this.gpu=new GPUCompositor(undefined,options.rawTile,()=>{this.markLost();});
    // Every layer here comes from a message and is replaced, never edited.
    this.gpu.stableLayers=true;
  }
  /** The job the host no longer wants exact: a gesture has started behind it. */
  private hurried=0;
  /** Latest view epoch seen by handle() (3.6): older queued/running jobs cancel immediately. */
  private latestEpoch=0;
  handle(job:EngineRequest):Promise<EngineReply> {
    if(job.viewEpoch&&job.viewEpoch>this.latestEpoch)this.latestEpoch=job.viewEpoch;
    // Not queued: it is about the job being drawn now.
    if(job.hurry){this.hurried=job.hurry;return Promise.resolve({id:job.id});}
    const work=this.queue.then(()=>{if(this.disposed)throw new Error('GPU runtime disposed');return this.run(job);});
    this.queue=work.catch(()=>{});return work;
  }
  private markLost():void {this.lost=true;this.retryAt=performance.now()+REVIVE_MS;}
  /** Ask for a device again, at most once per REVIVE_MS. */
  private async revive():Promise<boolean>{
    const now=performance.now();
    if(now<this.retryAt)return false;
    this.retryAt=now+REVIVE_MS;this.reviveAttempts++;
    if(!await this.gpu.revive())return false;
    this.lost=false;return true;
  }
  private release(tile:Tile):void {tile.hot?.close();if(this.tiles.get(tile.id)===tile)this.missing.delete(tile.id);this.options.releaseTile?.(tile);}
  /** Missing tiles that have pixels now: every layer using them is drawn again there. */
  private arrived(tiles:Tile[]):void {
    const areas=new Map<number,Rect[]>();
    for(const tile of tiles){
      for(const [id,index] of this.missing.get(tile.id)??[]){
        const s=this.surfaces.get(id);if(s?.tiles.get(index)!==tile)continue;
        const area=rect(index%s.cols*TILE,Math.floor(index/s.cols)*TILE,tile.width,tile.height),list=areas.get(id);
        if(list)list.push(area);else areas.set(id,[area]);
      }
      this.missing.delete(tile.id);
    }
    if(areas.size)for(const e of this.scene.values()){
      const list=[e.pixels,e.mask,e.recipeSource].flatMap(id=>id===null?[]:areas.get(id)??[]);
      if(list.length)this.gpu.tilesArrived(e.layer,list);
    }
  }
  private clearStroke():void {
    for(const tile of this.strokeTiles)this.release(tile);
    this.strokeTiles.clear();this.strokeSurface=null;
  }
  private holdTiles(surface:number,ids:number[]):void {
    for(const id of ids)this.tileRefs.set(id,(this.tileRefs.get(id)??0)+1);
    this.dropTiles(surface);
    this.surfaceRefs.set(surface,ids);
  }
  private dropTiles(surface:number):void {
    for(const id of this.surfaceRefs.get(surface)??[]){
      const left=this.tileRefs.get(id)!-1;
      if(left>0)this.tileRefs.set(id,left);else {this.tileRefs.delete(id);this.unreferenced.add(id);}
    }
    this.surfaceRefs.delete(surface);
  }
  /** Debug (revCheck): the counts must say what walking every surface says. */
  private checkRefs():void {
    const whole=new Set<number>();for(const s of this.surfaces.values())for(const t of s.tiles.values())whole.add(t.id);
    for(const id of whole)if(!this.tileRefs.has(id))throw new Error(`revCheck: tile ${id} is in a surface but has no count`);
    for(const id of this.tileRefs.keys())if(!whole.has(id))throw new Error(`revCheck: tile ${id} is counted but in no surface`);
  }
  /** Overlay CPU blending only asks for the source tiles it actually edits. */
  private async readable(tile:Tile):Promise<void> {
    if(tile.hot)return;
    const raw=this.options.rawTile?await this.options.rawTile(tile):undefined;
    if(!raw){await ensureHot(tile,false);return;}
    tile.hot=await bitmapOfRaw(raw,tile.width,tile.height);
  }
  /** Tiles under an overlay whose pixels have not reached this side yet: right after a stroke lands, the next one starts on them. */
  private overlayWaits(base:TiledSurface,o:NonNullable<EngineRequest['overlay']>):number[]{
    const area=o.bounds&&o.bitmap&&this.missing.size?intersect(o.bounds,rect(0,0,base.width,base.height)):null;
    return area?base.entries(area).filter(([,t])=>t.missing).map(([,t])=>t.id):[];
  }
  private async stroked(base:TiledSurface,o:NonNullable<EngineRequest['overlay']>):Promise<TiledSurface|null>{
    const target=o.target,prior=this.strokeSurface;
    if(o.reset||!prior||prior.layerId!==o.layerId||prior.target!==target||prior.base!==base)this.clearStroke();
    let active=this.strokeSurface;
    if(!active){
      // Only a whole overlay may start a surface. With reset:false the bitmap
      // holds just the area dirty since the last send, so a surface started
      // from it silently loses everything drawn before, with no error.
      if(!o.reset){o.bitmap?.close();return null;}
      // A reset with no bitmap at all (a shape or a rectangle dragged before
      // its first pixels) starts from a copy of the base: the frame shows the
      // layer as it is. Asking for the overlay to be sent again answered the
      // same question forever, and the stroke stayed empty.
      const surface=new TiledSurface(base.width,base.height,base.fill);surface.tiles=new Map(base.tiles);surface.tilesVersion=base.tilesVersion;
      active={layerId:o.layerId,target,base,surface};this.strokeSurface=active;
    }
    const out=active.surface;
    this.overlayStats={overlayTiles:0,overlayPixels:0};
    const area=o.bounds&&o.bitmap?intersect(o.bounds,rect(0,0,base.width,base.height)):null;
    if(!area){o.bitmap?.close();return out;}
    const ox=(o.originX??0)+o.cropX,oy=(o.originY??0)+o.cropY,work:Promise<void>[]=[];
    for(let y=Math.floor(area.y/TILE);y<Math.ceil((area.y+area.h)/TILE);y++)for(let x=Math.floor(area.x/TILE);x<Math.ceil((area.x+area.w)/TILE);x++){
      const index=y*base.cols+x,tx=x*TILE,ty=y*TILE,w=Math.min(TILE,base.width-tx),h=Math.min(TILE,base.height-ty),old=base.tiles.get(index),local=intersect(area,rect(tx,ty,w,h))!;
      work.push((async()=>{
        const current=out.tiles.get(index);if(current&&current!==old)await this.readable(current);if(old)await this.readable(old);
        const canvas=this.strokeCanvas(w,h),c=ctx2d(canvas);
        c.clearRect(0,0,w,h);
        if(current?.hot)c.drawImage(current.hot,0,0);else if(old?.hot)c.drawImage(old.hot,0,0);else if(base.fill){c.fillStyle=rgba(base.fill);c.fillRect(0,0,w,h);}
        c.save();c.beginPath();c.rect(local.x-tx,local.y-ty,local.w,local.h);c.clip();c.globalCompositeOperation='copy';
        if(old?.hot)c.drawImage(old.hot,0,0);else {c.clearRect(local.x-tx,local.y-ty,local.w,local.h);if(base.fill){c.fillStyle=rgba(base.fill);c.fillRect(local.x-tx,local.y-ty,local.w,local.h);}}
        c.globalCompositeOperation=o.mode;c.globalAlpha=o.alpha;c.drawImage(o.bitmap!,ox-tx,oy-ty);c.restore();
        // What the stroke may have reached, in place of reading it back: a
        // layer with effects rescanned every touched tile on every frame (up
        // to 93 ms a frame in a trace), for a box that only matters until the
        // stroke lands and its real pixels are measured.
        const had=current&&current!==old?current.alphaBox:old?knownTileBox(old):base.fill>>>24?{x0:0,y0:0,x1:w,y1:h}:null;
        const known=had===undefined?{x0:0,y0:0,x1:w,y1:h}:had,x0=Math.floor(local.x-tx),y0=Math.floor(local.y-ty),x1=Math.ceil(local.x+local.w-tx),y1=Math.ceil(local.y+local.h-ty);
        const alphaBox=known?{x0:Math.min(known.x0,x0),y0:Math.min(known.y0,y0),x1:Math.max(known.x1,x1),y1:Math.max(known.y1,y1)}:{x0,y0,x1,y1};
        const tile=plain(strokeTileId--,w,h,{hot:await createImageBitmap(canvas),alphaBox});
        // The tile it replaces gives up its atlas page, so a stroke rewrites
        // the same pages instead of taking a new one per tile per frame.
        if(current&&current!==old){await this.gpu.replacePage(current,tile);this.strokeTiles.delete(current);this.release(current);}
        out.tiles.set(index,tile);this.strokeTiles.add(tile);this.overlayStats.overlayTiles++;this.overlayStats.overlayPixels+=local.w*local.h;
      })());
    }
    await Promise.all(work);o.bitmap?.close();out.tilesVersion++;return out;
  }
  /** Read a tile's pixels back from the store, as a bitmap for an upload. */
  private storeLoad(tile: Tile): () => Promise<ImageBitmap> {
    return async () => {
      const raw = await this.options.rawTile!(tile);
      if (!raw) throw new Error(`Engine cannot read store tile ${tile.wasmId}`);
      return bitmapOfRaw(raw, tile.width, tile.height);
    };
  }
  private async run(job:EngineRequest):Promise<EngineReply>{
    const start=performance.now();
    if(job.lose){this.gpu.destroyDevice();this.markLost();return {id:job.id,lost:true};}
    try{
      // A lost device is not the end of the session: if the adapter is still
      // there, a new one comes up and this job draws on it.
      if(this.lost&&!await this.revive())return {id:job.id,lost:true};
      // No adapter (WebGPU present as an API but nothing behind it): every
      // frame came back "deferred (validation)" and the view stayed on its
      // matte forever. Said once, as a refusal, the host composes on the CPU.
      if(!job.lose&&!await this.gpu.initialize()){
        if(this.gpu.adapterFound){this.markLost();return {id:job.id,lost:true};}
        return {id:job.id,unsupported:'webgpu-unavailable'};
      }
      if(job.warm){this.gpu.warmCanvases();return {id:job.id};}
      if(job.directCanvas){this.gpu.setOutputCanvas(job.directCanvas);this.directOutput=true;}
      if(job.strokeSab){this.strokeSab=job.strokeSab;}
      if(job.flags)saveFlags({...job.flags,gpuGraph:true,styleWorkers:false,layerMips:false});
      // A tile the host held as a bitmap or missing placeholder is now ready:
      // same id, same pixels, uploaded from the store/solid/bitmap.
      if(job.swaps?.length){
        const swapped:Tile[]=[],filled:Tile[]=[];
        for(const s of job.swaps){
          const tile=this.tiles.get(s.id);
          // Dropped meanwhile, or in the store already: the handle just taken goes back.
          if(!tile||tile.wasmId!==undefined){
            s.bitmap?.close();
            if(s.storeId!==undefined)this.options.releaseTile?.(plain(s.id,s.width,s.height,{wasmId:s.storeId}));
            continue;
          }
          if(s.storeId!==undefined&&this.options.rawTile){tile.wasmId=s.storeId;tile.load=this.storeLoad(tile);}
          else if(s.solid!==undefined)tile.solid=s.solid;
          else if(s.bitmap){tile.hot?.close();tile.hot=s.bitmap;}
          else continue;
          if(s.box!==undefined)tile.alphaBox=s.box;
          if(tile.missing){tile.missing=false;filled.push(tile);}else swapped.push(tile);
        }
        this.arrived(filled);
        await Promise.all(swapped.map(t=>this.gpu.refreshPage(t)));
        for(const tile of swapped)if(tile.wasmId!==undefined&&tile.hot){tile.hot.close();tile.hot=undefined;}
      }
      if(job.tiles?.length){
        const swapped:Tile[]=[];
        const fresh=job.tiles.map(t=>{
          if(t.state==='missing'){
            const tile=plain(t.id,t.width,t.height,{missing:true});
            const old=this.tiles.get(t.id);if(old)this.release(old);this.tiles.set(t.id,tile);this.unreferenced.add(t.id);
            return tile;
          }
          if(t.storeId!==undefined&&!this.options.rawTile)throw new Error('GPU runtime has no store tile source');
          const tile=plain(t.id,t.width,t.height,{
            ...(t.bitmap?{hot:t.bitmap}:t.storeId!==undefined?{wasmId:t.storeId}:{solid:t.solid}),
            ...(t.opaque||(t.solid!==undefined&&(t.solid>>>24)===255)?{opaque:true}:{}),
            ...(t.box!==undefined?{alphaBox:t.box}:{}),
          });
          if(t.storeId!==undefined)tile.load=this.storeLoad(tile);
          const old=this.tiles.get(t.id);if(old)this.release(old);this.tiles.set(t.id,tile);this.unreferenced.add(t.id);
          // A bitmap tile's store-backed copy: its GPU page comes from the store from now on.
          if(old&&old.wasmId===undefined&&tile.wasmId!==undefined)swapped.push(tile);
          return tile;
        });
        await Promise.all(swapped.map(t=>this.gpu.refreshPage(t)));
        // Store, solid, and missing inputs never need eager OffscreenCanvas/createImageBitmap allocation.
        await Promise.all(fresh.filter(t=>!t.missing&&!t.hot&&t.wasmId===undefined&&t.solid===undefined).map(t=>ensureHot(t,false)));
      }
      for(const s of job.surfaces??[]){
        const surface=new TiledSurface(s.width,s.height,s.fill);
        for(const [index,id]of s.tiles){const tile=this.tiles.get(id);if(!tile)throw new Desync(`Engine lacks tile ${id}`);surface.tiles.set(index,tile);if(tile.missing){const at=this.missing.get(id);if(at)at.push([s.id,index]);else this.missing.set(id,[[s.id,index]]);}}
        surface.tilesVersion++;this.surfaces.set(s.id,surface);this.holdTiles(s.id,s.tiles.map(e=>e[1]));
      }
      if(job.doc&&(job.order||job.orderUnchanged)){
        const order=job.order??this.order;
        if(job.orderUnchanged&&(!this.doc||order.length===0))throw new Desync('Engine lacks prior order for delta update');
        // The sweep below (layers, surfaces, tiles and styles nobody uses any
        // more) walks every tile of the scene. Something can only have become
        // unused when a layer left, or one arrived with other surfaces or
        // another style, or new surfaces replaced old ones: a layer that only
        // moved needs no sweep (flag incrementalScene).
        let sweep=!flag('incrementalScene')||!!job.surfaces?.length||order.length!==this.order.length;
        if(!sweep&&job.order)for(let i=0;i<order.length;i++)if(order[i]!==this.order[i]){sweep=true;break;}
        for(const item of job.layers??[]){
          const prior=this.scene.get(item.meta.id);
          const recipeSource=item.recipe?.source??null;
          if(!prior||prior.pixels!==item.pixels||prior.mask!==item.mask||prior.recipeSource!==recipeSource||prior.styleId!==item.styleId)sweep=true;
          let style=item.meta.styles;if(style&&item.styleId){const prior=this.styles.get(item.styleId);if(prior)style=prior;else this.styles.set(item.styleId,style);}
          const body=item.pixels===null?new TiledSurface(1,1):this.surfaces.get(item.pixels),mask=item.mask===null?undefined:this.surfaces.get(item.mask);
          if(!body||item.mask!==null&&!mask)throw new Desync(`Engine lacks a surface of layer ${item.meta.id}`);
          // Surfaces are shared between layers and scenes: only a new recipe is
          // written, and one whose tiles have all arrived is never read.
          const source=item.recipe&&this.surfaces.get(item.recipe.source);
          if(source)body.gpuRecipe={source,nodes:item.recipe!.nodes};
          const layer=attachSurface({...item.meta,styles:style,canvas:body.identity,mask:mask?.identity??null,maskEnabled:item.meta.maskEnabled!==false} as Layer,body,mask);
          this.scene.set(item.meta.id,{layer,pixels:item.pixels,mask:item.mask,recipeSource,styleId:item.styleId});
        }
        let layers:Layer[];
        if(sweep){
          const wanted=new Set(order);for(const id of this.scene.keys())if(!wanted.has(id))this.scene.delete(id);
          const liveSurfaces=new Set<number>();layers=order.map(id=>{const e=this.scene.get(id);if(!e)throw new Desync(`Engine scene lacks layer ${id}`);if(e.pixels!==null)liveSurfaces.add(e.pixels);if(e.mask!==null)liveSurfaces.add(e.mask);if(e.recipeSource!==null)liveSurfaces.add(e.recipeSource);return e.layer;});
          for(const id of this.surfaces.keys())if(!liveSurfaces.has(id)){this.surfaces.delete(id);this.dropTiles(id);}
          // Only tiles that lost their last surface can have become unused:
          // walking every tile of the scene here was the cost of each commit.
          for(const id of this.unreferenced){if(this.tileRefs.has(id))continue;const t=this.tiles.get(id);if(t){this.release(t);this.tiles.delete(id);}}
          this.unreferenced.clear();
          if(flag('revCheck'))this.checkRefs();
          const liveStyles=new Set<number>();for(const e of this.scene.values())liveStyles.add(e.styleId);
          for(const id of this.styles.keys())if(!liveStyles.has(id))this.styles.delete(id);
        }else if(this.doc&&this.doc.layers.length===order.length&&this.orderIndex.size===order.length){
          // Delta patch: copy the existing pointer array and replace only the changed layer slots in O(changed).
          layers=this.doc.layers.slice();
          for(const item of job.layers??[]){
            const at=this.orderIndex.get(item.meta.id);
            if(at===undefined)throw new Desync(`Engine orderIndex lacks layer ${item.meta.id}`);
            layers[at]=this.scene.get(item.meta.id)!.layer;
          }
        }else{
          layers=order.map(id=>{const e=this.scene.get(id);if(!e)throw new Desync(`Engine scene lacks layer ${id}`);return e.layer;});
        }
        if(job.order&&(!job.orderUnchanged||this.orderIndex.size!==order.length)){
          this.order=order;
          this.orderIndex.clear();
          for(let i=0;i<order.length;i++)this.orderIndex.set(order[i]!,i);
        }
        this.doc={...job.doc,layers} as DocState;
      }
      if(job.drag===null)this.dragSession=null;
      else if(job.drag){
        const ids=job.drag.ids??(this.dragSession?.serial===job.drag.serial?this.dragSession.ids:[]);
        this.dragSession={serial:job.drag.serial,ids,matrix:job.drag.matrix};
      }
      if('recipePreview' in job){this.gpu.setRecipePreview(job.recipePreview??null);}
      if('transformBox' in job){this.lastTransformBox=job.transformBox??null;this.gpu.setTransformBox(this.lastTransformBox);}
      if(!job.view)return {id:job.id};
      if(!this.doc)throw new Error('Engine scene is missing');
      // N4: Low-priority idle pre-warm of Under/Moved/Over sections for the selected layers.
      if(job.warmSelectionIds?.length){
        if(job.viewEpoch&&job.viewEpoch<this.latestEpoch)return {id:job.id,abandoned:true};
        this.gpu.mayMiss=this.missing.size>0;
        this.gpu.interrupted=()=>!!job.viewEpoch&&job.viewEpoch<this.latestEpoch;
        this.gpu.frameBudgetMs=flag('frameBudget')?12:0;
        this.gpu.backgroundWarm=true;
        this.gpu.setMatrixDrag(null);
        this.gpu.setDrag({serial:-1,ids:job.warmSelectionIds,matrix:[1,0,0,1,0,0]});
        this.gpu.draft=false;
        try{await this.gpu.render(this.doc,job.view,false,false);}finally{this.gpu.backgroundWarm=false;this.gpu.setDrag(null);}
        return {id:job.id};
      }
      // N14.1: Low-priority idle pre-render of a 1-tile ring around the viewport into ViewTilePool.
      if(job.warmViewRing){
        if(job.viewEpoch&&job.viewEpoch<this.latestEpoch)return {id:job.id,abandoned:true};
        this.gpu.mayMiss=this.missing.size>0;
        this.gpu.interrupted=()=>!!job.viewEpoch&&job.viewEpoch<this.latestEpoch;
        this.gpu.frameBudgetMs=flag('frameBudget')?12:0;
        this.gpu.backgroundWarm=true;
        this.gpu.setMatrixDrag(null);
        this.gpu.setDrag(null);
        this.gpu.draft=false;
        try{await this.gpu.render(this.doc,job.view,false,false);}finally{this.gpu.backgroundWarm=false;}
        return {id:job.id};
      }
      if(!job.overlay){this.clearStroke();this.gpu.clearStrokeCoverage();}
      this.overlayStats={overlayTiles:0,overlayPixels:0};
      let shown=this.doc;
      if(job.overlay){
        const o=job.overlay,entry=this.scene.get(o.layerId),layer=entry?.layer,base=layer&&(o.target==='mask'?layer.maskSurface:layer.surface);
        if(flag('strokeShader')&&o.colorWord!==undefined&&!o.bitmap&&layer&&base){
          // Only the area drawn since the last send came, and what it adds to is gone.
          if(!o.reset&&!this.gpu.hasStroke(o.layerId))return {id:job.id,overlayResend:true};
          this.clearStroke();
          const sabBytes=o.coverageSabOffset!==undefined&&o.coverageSabLen&&this.strokeSab
            ? new Uint8Array(this.strokeSab,o.coverageSabOffset,o.coverageSabLen)
            : o.coverageBytes ? new Uint8Array(o.coverageBytes) : undefined;
          this.gpu.setLiveStroke({
            layerId: o.layerId,
            width: o.width,
            height: o.height,
            colorWord: o.colorWord,
            opacity: o.alpha,
            erase: o.mode === 'destination-out',
            reset: o.reset,
            ...(sabBytes ? {
              dx: o.coverageX ?? 0,
              dy: o.coverageY ?? 0,
              dw: o.coverageW ?? 0,
              dh: o.coverageH ?? 0,
              bytes: sabBytes,
            } : {}),
          });
          if(o.coverageW&&o.coverageH)this.overlayStats={overlayTiles:1,overlayPixels:o.coverageW*o.coverageH};
        }else if(layer&&base){
          this.gpu.clearStrokeCoverage();
          // Not readable yet: the host sends the pixels, then the whole overlay
          // again. Reading them here failed the frame and turned the engine off.
          const waits=this.overlayWaits(base,o);
          if(waits.length){o.bitmap?.close();this.clearStroke();return {id:job.id,overlayResend:true,waitingTiles:waits};}
          const surface=await this.stroked(base,o);
          if(!surface){this.clearStroke();return {id:job.id,overlayResend:true};}
          const copy=attachSurface(snapshotLayer(layer),o.target==='mask'?layer.surface:surface,o.target==='mask'?surface:layer.maskSurface);
          shown={...this.doc,layers:this.doc.layers.map(l=>l===layer?copy:l)};
        }else {o.bitmap?.close();this.clearStroke();this.gpu.clearStrokeCoverage();}
      }
      if(this.lost)return {id:job.id,lost:true};
      // 3.6: If a newer view epoch already superseded this job before rendering started, cancel immediately.
      if(job.viewEpoch&&job.viewEpoch<this.latestEpoch)return {id:job.id,abandoned:true};
      this.gpu.mayMiss=this.missing.size>0;
      this.gpu.interrupted=()=>this.hurried===job.id||(!!job.viewEpoch&&job.viewEpoch<this.latestEpoch);
      // 3.1: Per-frame time budget (8ms moving, 12ms still) when frameBudget is enabled.
      this.gpu.frameBudgetMs=flag('frameBudget')&&!job.noBudget?(job.draft?8:12):0;
      this.gpu.pointerDoc=job.pointerDoc??null;
      this.gpu.sharpenFromPointer=job.sharpenFromPointer===true;
      const useDirect=this.directOutput&&job.direct==='show';
      this.gpu.seedDirect=this.directOutput&&job.direct==='seed';this.gpu.directSeeded=false;
      if(this.directOutput)this.gpu.useInternalOutput(!useDirect);
      if(job.readBitmap)this.gpu.setTransformBox(null);
      const present=(doc:DocState)=>useDirect
        ? this.gpu.present(doc,job.view!,()=>({} as unknown as ImageBitmap))
        : this.gpu.present(doc,job.view!,()=>(this.gpu.canvas as unknown as OffscreenCanvas).transferToImageBitmap());
      const failed=()=>this.gpu.lastFailure!==''&&this.gpu.lastFailure!=='budget';if(!this.lost)this.gpu.lastFailure='';let bitmap:ImageBitmap|null=null;
      const drag=this.dragSession;
      if(drag){
        const m=drag.matrix,det=m[0]*m[3]-m[1]*m[2];
        // 4.2 & 4.5: SectionCache supports pure shifts as well as scaling and rotation
        // (including styled layers during the gesture; lighting recomputes on release).
        if(Math.abs(det)>1e-6&&flag('sectionCache')&&shown===this.doc&&this.refusedDrag!==drag.serial){
          this.gpu.setMatrixDrag(null);
          this.gpu.setDrag(drag);
          // The kept pictures last the whole drag, so they are made exact.
          this.gpu.draft=false;
          bitmap=await present(shown);
          if(!bitmap&&this.gpu.sectionRefused)this.refusedDrag=drag.serial;
        }
        if(!bitmap&&!this.lost&&!failed()){
          const idSet=new Set(drag.ids);
          // 4.1: Shared GPU drag matrix for top-level plain leaves avoids cloning thousands
          // of Layer objects and invalidating the display list on every pointer move.
          let canGpuMatrix=flag('gpuDragMatrix')&&flag('gpuRectCore')&&Math.abs(det)>1e-6&&shown===this.doc&&idSet.size>0;
          if(canGpuMatrix){
            for(let i=0;i<shown.layers.length;i++){
              const l=shown.layers[i]!;
              if(!idSet.has(l.id))continue;
              const next=shown.layers[i+1];
              if(l.parent!=null||l.kind==='group'||l.kind==='adjustment'||l.clip||next?.clip||styleIsActive(l.styles)){
                canGpuMatrix=false;break;
              }
            }
          }
          if(canGpuMatrix){
            this.gpu.setCarried(null);
            this.gpu.setMatrixDrag({ids:idSet,matrix:m});
          }else{
            this.gpu.setMatrixDrag(null);
            this.gpu.setCarried(drag,shown);
            shown=draggedDoc(shown,idSet,m);
          }
        }
      }else{this.gpu.setCarried(null);this.gpu.setMatrixDrag(null);}
      if(!bitmap&&!this.lost&&!(drag&&failed())){
        this.gpu.setDrag(null);
        this.gpu.draft=job.draft===true;
        bitmap=await present(shown);
      }
      this.gpu.seedDirect=false;
      if(job.readBitmap)this.gpu.setTransformBox(this.lastTransformBox??null);
      if(bitmap)return {id:job.id,...(useDirect?{direct:true,width:this.gpu.canvas.width,height:this.gpu.canvas.height}:{bitmap,...(this.gpu.directSeeded?{seeded:true}:{})}),view:job.view,draft:this.gpu.drafted,renderMs:performance.now()-start,stats:{...this.gpu.lastStats,...this.overlayStats},memory:this.gpu.memoryStats,...(this.gpu.lastWaitingTiles.length?{waitingTiles:this.gpu.lastWaitingTiles}:{})};
      if(this.lost)return {id:job.id,lost:true};
      const reason=gpuUnsupported(shown,false);if(reason){const by=gpuRefusals(shown,false,4);return {id:job.id,unsupported:reason,unsupportedBy:by};}
      // Refused for this frame: the host shows its own frame and asks again.
      const failure=this.gpu.lastFailure;
      if(failure==='abandoned')return {id:job.id,abandoned:true,renderMs:performance.now()-start,stats:{...this.gpu.lastStats,...this.overlayStats},memory:this.gpu.memoryStats};
      if(failure==='lost'){this.markLost();return {id:job.id,lost:true};}
      return {id:job.id,deferred:(failure||'validation')+(this.gpu.lastError?': '+this.gpu.lastError:'')};
    }catch(error){for(const t of job.tiles??[])t.bitmap?.close();job.overlay?.bitmap?.close();return this.lost?{id:job.id,lost:true}:error instanceof Desync?{id:job.id,desync:error.message}:{id:job.id,error:String(error)};}
  }
  async dispose():Promise<void>{
    this.disposed=true;await this.queue;
    this.clearStroke();
    for(const t of this.tiles.values())this.release(t);this.tiles.clear();this.surfaces.clear();this.tileRefs.clear();this.surfaceRefs.clear();this.unreferenced.clear();this.missing.clear();this.styles.clear();this.scene.clear();this.order=[];this.orderIndex.clear();this.strokeSab=null;this.doc=null;this.gpu.dispose();
  }
}
