import {ctx2d,resizeCanvas,contentBounds,contentRef} from './canvas';
import {snapshotLayer,rasterRef,maskRef} from './tiles/layer';
import {layerMeta,docMeta,type LayerMeta,type DocMeta} from '../io/project';
import {flag,flagNumber,flagRegistry} from './flags';
import {intersect,rect,roundOut,type Rect} from './rect';
import {tracer,Track} from './trace';
import type {DocState,Layer,StrokeOverlay} from './types';
export interface SurfaceMessage {id:number;width:number;height:number;area:Rect|null;bitmap?:ImageBitmap}
export interface LayerMessage {meta:LayerMeta;styleId:number;pixels:number|null;mask:number|null}
export interface OverlayMessage {layerId:number;target:'pixels'|'mask';alpha:number;mode:GlobalCompositeOperation;originX?:number;originY?:number;width:number;height:number;bitmap:ImageBitmap;bounds:Rect|null}
export interface ViewRequest {id:number;view:{rect:Rect;scale:number};doc?:DocMeta;layers?:LayerMessage[];surfaces?:SurfaceMessage[];flags?:Record<string,boolean|number>;overlay?:OverlayMessage|null;trace?:boolean;band?:boolean}
export interface ViewReply {id:number;bitmap?:ImageBitmap;renderMs?:number;error?:string;work?:unknown}
let factory:(()=>Worker)|null=null;
export function setViewWorkerFactory(value:()=>Worker):void{factory=value;}
export function viewWorkerAvailable():boolean{return !!factory;}
const same=(a:unknown[]|null,b:unknown[])=>!!a&&a.length===b.length&&a.every((v,i)=>v===b[i]);
const objects=new WeakMap<object,number>();let serial=0;
function objectId(o:object|undefined):number{if(!o)return 0;let id=objects.get(o);if(!id){id=++serial;objects.set(o,id)}return id;}
// Unlike nested setTimeout(0), scheduler.yield does not impose a 4 ms delay
// for every small batch in a document with thousands of layers.
const yieldToInput=()=>{const scheduler=(globalThis as unknown as {scheduler?:{yield():Promise<void>}}).scheduler;return scheduler?scheduler.yield():new Promise<void>(resolve=>setTimeout(resolve,0));};
/** One serialized worker scene; camera changes reuse its immutable pixel surfaces. */
export class ViewWorkerClient {
  private worker:Worker|null=null;private busy=false;private next=0;private generation=0;
  private sent=new Set<number>();private sourceKey:unknown[]|null=null;
  private surfaceIds=new Map<string,number>();private surfaceSerial=0;
  private sourceRevision=0;
  private prepared=new Map<number,SurfaceMessage>();
  private wanted:{doc:DocState;key:unknown[];view:{rect:Rect;scale:number};overlay:StrokeOverlay|null;overlayKey:unknown[]}|null=null;
  private last:{bitmap:ImageBitmap;view:{rect:Rect;scale:number};key:unknown[];doc:DocState}|null=null;
  private preview:HTMLCanvasElement|undefined;
  private previewDoc:DocState|null=null;
  private reject:((error:Error)=>void)|null=null;
  private completeKey:unknown[]|null=null;
  available=true;
  get hasFrame():boolean{return this.last!==null;}
  constructor(private ready:()=>void,private band=false){}
  /** Serialized caller: full-resolution compression cells, never screen proxies. */
  async readRegion(doc:DocState,key:unknown[],area:Rect,target:HTMLCanvasElement,overlay:StrokeOverlay|null=null):Promise<HTMLCanvasElement>{
    if(!factory||!this.available)throw new Error('Region worker unavailable');
    const generation=this.generation;
    this.draw(doc,key,{rect:area,scale:1},target,overlay);
    const requested=this.key(this.wanted!);
    while(!same(this.completeKey,requested)){
      if(!this.available||generation!==this.generation)throw new Error('Region render cancelled or unavailable');
      await new Promise<void>(resolve=>setTimeout(resolve,10));
    }
    this.draw(doc,key,{rect:area,scale:1},target,overlay);return target;
  }
  private key(wanted:NonNullable<ViewWorkerClient['wanted']>):unknown[]{return [...wanted.key,wanted.view.rect.x,wanted.view.rect.y,wanted.view.rect.w,wanted.view.rect.h,wanted.view.scale,...wanted.overlayKey];}
  draw(doc:DocState,key:unknown[],view:{rect:Rect;scale:number},target:HTMLCanvasElement,overlay:StrokeOverlay|null=null):void{
    if(!same(this.wanted?.key??null,key))this.sourceRevision++;
    // At overview zoom the complete image is small. Retain it in document
    // coordinates so a pan only translates pixels instead of rebuilding every
    // group and effect in a differently cropped worker scene.
    const width=Math.ceil(doc.width*view.scale),height=Math.ceil(doc.height*view.scale);
    const whole=!this.band&&doc.layers.length>=1024&&width<=8192&&height<=8192&&width*height<=2_000_000;
    const renderView={rect:whole?rect(0,0,doc.width,doc.height):{...view.rect},scale:view.scale};
    this.wanted={doc,key,view:renderView,overlay:overlay?{...overlay,takeDirty:undefined}:null,overlayKey:overlay?[contentRef(overlay.buffer).id,overlay.layerId,overlay.target,overlay.alpha,overlay.mode,overlay.originX,overlay.originY]:[null]};
    if(this.previewDoc!==doc){this.previewDoc=doc;this.preview=doc.preview;}
    resizeCanvas(target,Math.ceil(view.rect.w*view.scale),Math.ceil(view.rect.h*view.scale));
    const c=ctx2d(target);c.clearRect(0,0,target.width,target.height);c.fillStyle=doc.matte;c.fillRect(0,0,target.width,target.height);
    if(this.preview)c.drawImage(this.preview,view.rect.x*this.preview.width/doc.width,view.rect.y*this.preview.height/doc.height,view.rect.w*this.preview.width/doc.width,view.rect.h*this.preview.height/doc.height,0,0,target.width,target.height);
    if(this.last&&(this.last.doc===doc||same(this.last.key,key))){c.drawImage(this.last.bitmap,(this.last.view.rect.x-view.rect.x)*view.scale,(this.last.view.rect.y-view.rect.y)*view.scale,this.last.bitmap.width*view.scale/this.last.view.scale,this.last.bitmap.height*view.scale/this.last.view.scale);if(same(this.last.key,key))doc.preview=undefined;}
    if(!same(this.completeKey,this.key(this.wanted)))void this.pump();
  }
  purge():void{const wasBusy=this.busy;this.generation++;this.reject?.(new DOMException('View cancelled','AbortError'));this.reject=null;this.worker?.terminate();this.worker=null;this.busy=false;this.last?.bitmap.close();this.last=null;this.sent.clear();for(const s of this.prepared.values())s.bitmap?.close();this.prepared.clear();this.sourceKey=null;this.completeKey=null;this.wanted=null;this.preview=undefined;this.previewDoc=null;if(wasBusy)!this.band&&globalThis.dispatchEvent(new CustomEvent('lossy-view-progress',{detail:{pending:false}}));}
  private async snapshot(doc:DocState,generation:number):Promise<{doc:DocMeta;layers:LayerMessage[];surfaces:SurfaceMessage[];ids:Set<number>}>{
    const copy={...doc,layers:doc.layers.map(snapshotLayer)},metadata=docMeta(copy),layers:LayerMessage[]=[],surfaces:SurfaceMessage[]=[],ids=new Set<number>();
    const revision=this.sourceRevision;
    const check=()=>{if(generation!==this.generation||!this.wanted||revision!==this.sourceRevision)throw new DOMException('Scene superseded','AbortError');};
    let count=0;
    const surface=async(l:Layer,mask:boolean):Promise<number|null>=>{
      const tiled=mask?l.maskSurface:l.surface;
      const ref=mask?maskRef(l):rasterRef(l);if(!ref)return null;
      const identity=tiled?`${tiled.width}:${tiled.height}:${tiled.fill}:${[...tiled.tiles].map(([index,tile])=>`${index}:${tile.id}`).join(',')}`:`canvas:${contentRef(ref).id}`;
      let id=this.surfaceIds.get(identity);if(!id){id=++this.surfaceSerial;this.surfaceIds.set(identity,id)}
      if(ids.has(id))return id;ids.add(id);if(this.sent.has(id))return id;
      const cached=this.prepared.get(id);if(cached){surfaces.push(cached);return id;}
      const width=tiled?.width??ref.width,height=tiled?.height??ref.height,bounds=tiled?tiled.bounds():contentBounds(ref),area=bounds&&intersect(roundOut(bounds),rect(0,0,width,height));
      if(tiled&&area){await tiled.ready(area);check();}
      const canvas=area?(tiled?tiled.materialize(area):ref):null;
      const bitmap=canvas?await createImageBitmap(canvas,...(tiled?[0,0,area!.w,area!.h]:[area!.x,area!.y,area!.w,area!.h]) as [number,number,number,number]):undefined;
      try{check()}catch(error){bitmap?.close();throw error;}
      const message={id,width,height,area,bitmap};this.prepared.set(id,message);surfaces.push(message);return id;
    };
    for(const l of copy.layers){
      check();
      if(count%64===0){
        const decoding:Promise<void>[]=[];
        for(const next of copy.layers.slice(count,count+64))for(const mask of [false,true]){
          if(!mask&&next.kind==='group')continue;
          const tiled=mask?next.maskSurface:next.surface;if(!tiled)continue;
          const identity=`${tiled.width}:${tiled.height}:${tiled.fill}:${[...tiled.tiles].map(([index,tile])=>`${index}:${tile.id}`).join(',')}`,id=this.surfaceIds.get(identity);
          if(id!==undefined&&(this.sent.has(id)||this.prepared.has(id)))continue;
          const bounds=tiled.bounds();if(bounds)decoding.push(tiled.ready(bounds));
        }
        await Promise.all(decoding);check();
      }
      layers.push({meta:layerMeta(l),styleId:objectId(l.styles??undefined),pixels:l.kind==='group'?null:await surface(l,false),mask:await surface(l,true)});if(++count%16===0)await yieldToInput();
    }
    check();
    // Keep immutable assets across superseded scene metadata, but release
    // assets no longer referenced by the latest complete scene.
    for(const [id,s]of this.prepared)if(!ids.has(id)){s.bitmap?.close();this.prepared.delete(id);}
    return{doc:metadata,layers,surfaces,ids};
  }
  private async pump():Promise<void>{
    if(this.busy||!this.wanted||!this.available||!factory)return;this.busy=true;
    const wanted=this.wanted,generation=this.generation;let staging:Awaited<ReturnType<ViewWorkerClient['snapshot']>>|undefined;
    !this.band&&globalThis.dispatchEvent(new CustomEvent('lossy-view-progress',{detail:{pending:true}}));
    try{
      // A short live stroke often commits before an expensive background
      // render could finish. Coalesce it with that commit instead of queueing
      // two complete compositions before its final pixels can be presented.
      if(wanted.overlay&&!same(this.sourceKey,wanted.key)){await new Promise<void>(resolve=>setTimeout(resolve,80));if(generation!==this.generation||!this.wanted||!same(wanted.key,this.wanted.key))return;}
      if(!same(this.sourceKey,wanted.key)){const end=tracer.begin('view snapshot','render-worker',{layers:wanted.doc.layers.length},Track.encode);try{staging=await this.snapshot(wanted.doc,generation)}finally{end()}}
      if(generation!==this.generation||!this.wanted||!same(wanted.key,this.wanted.key))return;
      const current=this.wanted,view=current.view,id=++this.next,job:ViewRequest={id,view,trace:tracer.enabled,band:this.band};
      if(current.overlay){const o=current.overlay;job.overlay={layerId:o.layerId,target:o.target??'pixels',alpha:o.alpha,mode:o.mode,originX:o.originX,originY:o.originY,width:o.buffer.width,height:o.buffer.height,bounds:o.bounds?o.bounds():rect(o.originX??0,o.originY??0,o.buffer.width,o.buffer.height),bitmap:await createImageBitmap(o.buffer)};}
      if(staging){Object.assign(job,{doc:staging.doc,layers:staging.layers,surfaces:staging.surfaces,flags:Object.fromEntries(Object.keys(flagRegistry).map(name=>[name,typeof flagRegistry[name]!.default==='number'?flagNumber(name,Number(flagRegistry[name]!.default)):flag(name)]))});}
      const worker=this.worker??=factory();
      const end=tracer.begin(this.band?'compression region worker':'view worker','render-worker',{layers:current.doc.layers.length,rect:view.rect},Track.encode);
      const reply=await new Promise<ViewReply>((resolve,reject)=>{
        this.reject=reject;
        worker.onmessage=(event:MessageEvent<ViewReply>)=>event.data.error?reject(new Error(event.data.error)):resolve(event.data);
        worker.onerror=event=>{event.preventDefault();reject(new Error(event.message))};
        worker.onmessageerror=()=>reject(new Error('Cannot decode view worker response'));
        worker.postMessage(job,[...(staging?.surfaces??[]).flatMap(s=>s.bitmap?[s.bitmap]:[]),...(job.overlay?[job.overlay.bitmap]:[])]);
        for(const s of staging?.surfaces??[])this.prepared.delete(s.id);
      }).then(reply=>{end({renderMs:reply.renderMs,work:reply.work});return reply},error=>{end({error:String(error)});throw error}).finally(()=>{if(generation===this.generation)this.reject=null;});
      if(generation!==this.generation){reply.bitmap?.close();return;}
      if(staging){this.sent=staging.ids;this.sourceKey=wanted.key;}
      if(reply.bitmap&&this.wanted&&same(wanted.key,this.wanted.key)){this.last?.bitmap.close();this.last={bitmap:reply.bitmap,view,key:wanted.key,doc:current.doc};this.completeKey=this.key(current);current.doc.preview=undefined;this.ready();}else reply.bitmap?.close();
    }catch(error){if(generation===this.generation&&!(error instanceof DOMException&&error.name==='AbortError')){this.available=false;globalThis.dispatchEvent(new CustomEvent('lossy-perf-warning',{detail:`View worker failed: ${String(error)}`}));this.ready();}}
    finally{if(generation===this.generation){this.busy=false;if(this.available&&this.wanted&&!same(this.completeKey,this.key(this.wanted)))void this.pump();else !this.band&&globalThis.dispatchEvent(new CustomEvent('lossy-view-progress',{detail:{pending:false}}));}}
  }
}
