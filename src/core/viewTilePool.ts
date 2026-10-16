import {tileBudget} from './budget';
import {flagNumber} from './flags';
import {rasterRef,maskRef} from './tiles/layer';
import type {DocState} from './types';
import type {TileView} from './tilePyramid';

export interface ViewTileLane {render(doc:DocState,key:unknown[],view:TileView):Promise<ImageBitmap>;purge():void}
interface Lane {client:ViewTileLane;busy:boolean;retired:boolean;jobs:number}

/** Each lane owns one persistent incremental scene. Failed lanes are retired,
 * and their tile is retried on a survivor rather than invalidating the view. */
export class ViewTilePool {
  private lanes:Lane[]=[];private waiting:(()=>void)[]=[];private closed=false;private generation=0;
  private limit=1;private failures=0;private estimatedBytes=0;
  constructor(private create:()=>ViewTileLane){}
  configure(doc:DocState):number{
    // The worker reconstructs readable canvases at the source dimensions,
    // even when the upload only carries nonempty pixels. Budget those full
    // surfaces, not the compressed/occupied upload size.
    let bytes=0;const seen=new Set<object>();
    for(const l of doc.layers)for(const [source,surface]of [[l.kind==='group'?null:rasterRef(l),l.surface],[maskRef(l),l.maskSurface]] as const){
      if(source&&!seen.has(source)){seen.add(source);bytes+=(surface?.width??source.width)*(surface?.height??source.height)*4;}
    }
    this.estimatedBytes=bytes*2+tileBudget()/4+16*1048576;
    const hardware=Math.max(1,(navigator.hardwareConcurrency||4)-2),requested=flagNumber('viewWorkers',0),budget=Math.max(1,Math.floor(tileBudget()/this.estimatedBytes));
    this.limit=Math.max(1,Math.min(4,hardware,budget,requested>0?Math.floor(requested):4));
    // A prior failure is evidence that adding another replica is unsafe.
    if(this.failures)this.limit=Math.max(1,this.limit-this.failures);
    for(const lane of this.lanes.slice(this.limit)){lane.retired=true;if(!lane.busy)this.remove(lane);}
    return this.limit;
  }
  private remove(lane:Lane):void{lane.client.purge();const i=this.lanes.indexOf(lane);if(i>=0)this.lanes.splice(i,1);}
  private wake():void{for(const wake of this.waiting.splice(0))wake();}
  private async acquire():Promise<Lane>{
    for(;;){
      if(this.closed)throw new DOMException('Tile pool closed','AbortError');
      const free=this.lanes.find(l=>!l.busy&&!l.retired);if(free){free.busy=true;return free;}
      if(this.lanes.filter(l=>!l.retired).length<this.limit){const lane={client:this.create(),busy:true,retired:false,jobs:0};this.lanes.push(lane);return lane;}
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
  stats():Record<string,unknown>{return {poolWorkers:this.lanes.length,poolLimit:this.limit,poolFailures:this.failures,estimatedWorkerBytes:this.estimatedBytes,estimatedPoolBytes:this.estimatedBytes*this.lanes.length,workerJobs:this.lanes.map(l=>l.jobs)};}
  purge():void{this.closed=true;this.generation++;for(const lane of this.lanes)lane.client.purge();this.lanes=[];this.wake();}
}
