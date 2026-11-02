import { boundsOf, placementOf } from './transform';
import {tileBudget,fxBudget,memoryBudgetMb} from './budget';
import {flagNumber} from './flags';
import {rasterRef,maskRef} from './tiles/layer';
import {contentBounds,contentRef} from './canvas';
import {styleReach} from '../effects/render';
import {intersect,union,roundOut,rect,type Rect} from './rect';
import {styleIsActive} from '../effects/style';
import type {DocState,Layer} from './types';
import type {TileView} from './tilePyramid';

export interface ViewTileLane {render(doc:DocState,key:unknown[],view:TileView):Promise<ImageBitmap>;purge():void;resize(memMb:number):void}
interface Lane {client:ViewTileLane;busy:boolean;retired:boolean;jobs:number;memMb:number}

/** Each lane owns one persistent incremental scene. Failed lanes are retired,
 * and their tile is retried on a survivor rather than invalidating the view. */
export class ViewTilePool {
  private lanes:Lane[]=[];private waiting:(()=>void)[]=[];private closed=false;private generation=0;private started=false;
  private limit=1;private failures=0;private estimatedBytes=0;private sceneBytes=0;private rasterBytes=0;private workerMemMb=0;private groupBudgetMinimum=0;private configured:unknown[]|null=null;
  constructor(private create:(memMb:number)=>ViewTileLane){}
  configure(doc:DocState,key?:unknown[]):number{
    // The scene key by reference: the view client interns it, so an unchanged
    // scene is the same array (spreading its per-layer entries cost ~1 ms a frame).
    const signature=key?[doc,key,flagNumber('memMb',0),flagNumber('fxMb',0),flagNumber('viewWorkers',0),this.failures]:null;
    if(signature&&this.configured&&signature.length===this.configured.length&&signature.every((v,i)=>v===this.configured![i]))return this.limit;
    // Each immutable worker asset retains its uploaded occupied rectangle.
    // Styled leaves additionally retain full rasters through the FX cache.
    let bytes=0,raster=0;const seen=new Set<string>(),full=new Set<string>();
    for(const l of doc.layers)for(const [source,surface]of [[l.kind==='group'?null:rasterRef(l),l.surface],[maskRef(l),l.maskSurface]] as const){
      if(!source)continue;
      const width=surface?.width??source.width,height=surface?.height??source.height;
      const identity=surface?surface.sceneIdentity():`canvas:${contentRef(source).id}`;
      if(!seen.has(identity)){
        seen.add(identity);const b=surface?surface.bounds():contentBounds(source);
        if(b){const x0=Math.max(0,Math.floor(b.x)),y0=Math.max(0,Math.floor(b.y));
          const x1=Math.min(width,Math.ceil(b.x+b.w)),y1=Math.min(height,Math.ceil(b.y+b.h));
          bytes+=Math.max(0,x1-x0)*Math.max(0,y1-y0)*4;}
      }
      if(l.kind!=='group'&&styleIsActive(l.styles)&&!full.has(identity)){full.add(identity);raster+=width*height*4;}
    }
    this.sceneBytes=bytes;this.rasterBytes=raster;
    const budget=tileBudget(),serialGroupBudget=budget/4,children=new Map<number,Layer[]>(),bounds=new Map<number,Rect|null|undefined>();
    for(const l of doc.layers)if(l.parent!=null){let list=children.get(l.parent);if(!list)children.set(l.parent,list=[]);list.push(l);}
    const reach=(l:Layer,depth=0):Rect|null|undefined=>{
      if(bounds.has(l.id))return bounds.get(l.id);if(depth>64)return undefined;
      if(!l.visible||l.opacity<=0)return null;let b:Rect|null|undefined=null;
      if(l.kind==='group')for(const child of children.get(l.id)??[]){const r=reach(child,depth+1);if(r===undefined){b=undefined;break;}b=union(b,r);}
      else{let local=l.surface?l.surface.bounds():contentBounds(rasterRef(l));
        if(l.kind==='adjustment'){if(!l.maskEnabled||!maskRef(l))b=undefined;else local=intersect(local,l.maskSurface?l.maskSurface.bounds():contentBounds(maskRef(l)!));}
        if(b!==undefined&&local)b=boundsOf(placementOf(l),local.x,local.y,local.w,local.h);}
      if(b&&styleIsActive(l.styles))b=roundOut(b,Math.ceil(styleReach(l.styles!)+3));bounds.set(l.id,b);return b;
    };
    // Match the canonical group's cache scale before partitioning caches.
    // Reducing the budget may evict groups sooner, but may not lower resolution.
    let groupMinimum=0;
    for(const l of doc.layers)if(l.kind==='group'&&styleIsActive(l.styles)){
      let b:Rect|null|undefined=null;for(const child of children.get(l.id)??[]){const r=reach(child);if(r===undefined){b=undefined;break;}b=union(b,r);}
      const area=b===undefined?rect(0,0,doc.width,doc.height):intersect(rect(0,0,doc.width,doc.height),b&&roundOut(b,2));if(!area)continue;
      const pad=styleReach(l.styles!)+3,required=(area.w+2*pad)*(area.h+2*pad)*48;
      let scale=1;while(scale>.25&&required*scale*scale>serialGroupBudget)scale/=2;
      const minimum=required*scale*scale;if(minimum<=serialGroupBudget)groupMinimum=Math.max(groupMinimum,minimum);
    }
    this.groupBudgetMinimum=groupMinimum;
    const hardware=Math.max(1,(navigator.hardwareConcurrency||4)-2),requested=flagNumber('viewWorkers',0);
    let count=Math.max(1,Math.min(4,hardware,requested>0?Math.floor(requested):4));
    if(this.failures)count=Math.max(1,count-this.failures);
    // Every lane holds the whole scene. One added mid-session starts cold: a
    // full upload (~500 MB at 4096 layers) and every effect recomputed (4 s),
    // while the limit flapped 1 -> 2 -> 1 as painting moved the scene bytes.
    // Once a lane exists the count may fall, never rise; a new document gets
    // a new pool.
    if(this.started)count=Math.min(count,this.limit);
    const fixed=bytes+raster+16*1048576,mb=1048576,mainMem=memoryBudgetMb();
    let perMem=mainMem;
    for(;;){
      perMem=Math.min(mainMem/count,(budget/count-fixed)/(.275*mb));
      perMem=Math.floor(perMem/16)*16;
      if(perMem>=16&&perMem*.125*mb>=groupMinimum)break;
      if(count===1){perMem=mainMem;break;}count--;
    }
    this.limit=count;this.workerMemMb=perMem;
    this.estimatedBytes=fixed+perMem*mb*.125+Math.min(fxBudget(),perMem*mb*.15);
    this.configured=signature;
    // The share follows the scene's own bytes, so it moves a 16 MB step for
    // every few MB painted. Retiring a lane for that threw away its scene and
    // re-sent every surface (~500 MB) to a cold worker; it takes the new
    // budget with its next job instead.
    for(const lane of this.lanes)if(lane.memMb!==this.workerMemMb){lane.memMb=this.workerMemMb;lane.client.resize(this.workerMemMb);}
    for(const lane of this.lanes.slice(this.limit)){lane.retired=true;if(!lane.busy)this.remove(lane);}
    return this.limit;
  }
  private remove(lane:Lane):void{lane.client.purge();const i=this.lanes.indexOf(lane);if(i>=0)this.lanes.splice(i,1);}
  private wake():void{for(const wake of this.waiting.splice(0))wake();}
  private async acquire():Promise<Lane>{
    for(;;){
      if(this.closed)throw new DOMException('Tile pool closed','AbortError');
      const free=this.lanes.find(l=>!l.busy&&!l.retired);if(free){free.busy=true;return free;}
      if(this.lanes.some(l=>l.retired&&l.busy)){await new Promise<void>(resolve=>this.waiting.push(resolve));continue;}
      if(this.lanes.filter(l=>!l.retired).length<this.limit){this.started=true;const lane={client:this.create(this.workerMemMb),busy:true,retired:false,jobs:0,memMb:this.workerMemMb};this.lanes.push(lane);return lane;}
      await new Promise<void>(resolve=>this.waiting.push(resolve));
    }
  }
  async render(doc:DocState,key:unknown[],view:TileView):Promise<ImageBitmap>{
    const generation=this.generation;
    for(let attempt=0;attempt<4;attempt++){
      const lane=await this.acquire();
      try{
        const bitmap=await lane.client.render(doc,key,view);lane.jobs++;
        if(generation!==this.generation){bitmap.close();throw new DOMException('Tile pool cancelled','AbortError');}
        return bitmap;
      }catch(error){
        if(this.closed||generation!==this.generation)throw error;
        this.failures++;this.limit=Math.max(1,this.limit-1);lane.retired=true;this.remove(lane);
        if(attempt===3)throw error;
      }finally{lane.busy=false;if(lane.retired&&this.lanes.includes(lane))this.remove(lane);this.wake();}
    }
    throw new Error('No tile worker survived');
  }
  stats():Record<string,unknown>{return {poolWorkers:this.lanes.length,poolLimit:this.limit,poolFailures:this.failures,estimatedWorkerBytes:this.estimatedBytes,estimatedSceneBytes:this.sceneBytes,estimatedRasterBytes:this.rasterBytes,workerMemoryBudgetMb:this.workerMemMb,groupCacheMinimumBytes:this.groupBudgetMinimum,estimatedPoolBytes:this.estimatedBytes*this.lanes.length,workerJobs:this.lanes.map(l=>l.jobs)};}
  purge():void{this.closed=true;this.generation++;for(const lane of this.lanes)lane.client.purge();this.lanes=[];this.wake();}
}
