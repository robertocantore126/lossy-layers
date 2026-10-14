import {ctx2d,resizeCanvas,contentBounds,contentRef} from './canvas';
import {snapshotLayer,prepareLayers,rasterRef,maskRef} from './tiles/layer';
import {layerMeta,docMeta,type LayerMeta,type DocMeta} from '../io/project';
import {flag,flagNumber,flagRegistry} from './flags';
import {intersect,rect,roundOut,type Rect} from './rect';
import {tracer,Track} from './trace';
import type {DocState,Layer,StrokeOverlay} from './types';
export interface SurfaceMessage {id:number;width:number;height:number;area:Rect|null;bitmap?:ImageBitmap}
export interface LayerMessage {meta:LayerMeta;styleId:number;pixels:number|null;mask:number|null}
export interface OverlayMessage {layerId:number;target:'pixels'|'mask';alpha:number;mode:GlobalCompositeOperation;originX?:number;originY?:number;width:number;height:number;bitmap:ImageBitmap}
export interface ViewRequest {id:number;view:{rect:Rect;scale:number};doc?:DocMeta;layers?:LayerMessage[];surfaces?:SurfaceMessage[];flags?:Record<string,boolean|number>;overlay?:OverlayMessage|null}
export interface ViewReply {id:number;bitmap?:ImageBitmap;renderMs?:number;error?:string}
let factory:(()=>Worker)|null=null;
export function setViewWorkerFactory(value:()=>Worker):void{factory=value;}
export function viewWorkerAvailable():boolean{return !!factory;}
const same=(a:unknown[]|null,b:unknown[])=>!!a&&a.length===b.length&&a.every((v,i)=>v===b[i]);
const objects=new WeakMap<object,number>();let serial=0;
function objectId(o:object|undefined):number{if(!o)return 0;let id=objects.get(o);if(!id){id=++serial;objects.set(o,id)}return id;}
/** One serialized worker scene; camera changes reuse its immutable pixel surfaces. */
export class ViewWorkerClient {
  private worker:Worker|null=null;private busy=false;private next=0;private generation=0;
  private sent=new Set<number>();private sourceKey:unknown[]|null=null;
  private surfaceIds=new Map<string,number>();private surfaceSerial=0;
  private wanted:{doc:DocState;key:unknown[];view:{rect:Rect;scale:number};overlay:StrokeOverlay|null;overlayKey:unknown[]}|null=null;
  private last:{bitmap:ImageBitmap;view:{rect:Rect;scale:number};key:unknown[];doc:DocState}|null=null;
  private preview:HTMLCanvasElement|undefined;
  private previewDoc:DocState|null=null;
  private reject:((error:Error)=>void)|null=null;
  private completeKey:unknown[]|null=null;
  available=true;
  constructor(private ready:()=>void){}
  private key(wanted:NonNullable<ViewWorkerClient['wanted']>):unknown[]{return [...wanted.key,wanted.view.rect.x,wanted.view.rect.y,wanted.view.rect.w,wanted.view.rect.h,wanted.view.scale,...wanted.overlayKey];}
  draw(doc:DocState,key:unknown[],view:{rect:Rect;scale:number},target:HTMLCanvasElement,overlay:StrokeOverlay|null=null):void{
    this.wanted={doc,key,view:{rect:{...view.rect},scale:view.scale},overlay:overlay?{...overlay,takeDirty:undefined}:null,overlayKey:overlay?[contentRef(overlay.buffer).id,overlay.layerId,overlay.target,overlay.alpha,overlay.mode,overlay.originX,overlay.originY]:[null]};
    if(this.previewDoc!==doc){this.previewDoc=doc;this.preview=doc.preview;}
    resizeCanvas(target,Math.ceil(view.rect.w*view.scale),Math.ceil(view.rect.h*view.scale));
    const c=ctx2d(target);c.clearRect(0,0,target.width,target.height);c.fillStyle=doc.matte;c.fillRect(0,0,target.width,target.height);
    if(this.preview)c.drawImage(this.preview,view.rect.x*this.preview.width/doc.width,view.rect.y*this.preview.height/doc.height,view.rect.w*this.preview.width/doc.width,view.rect.h*this.preview.height/doc.height,0,0,target.width,target.height);
    if(this.last&&(this.last.doc===doc||same(this.last.key,key))){c.drawImage(this.last.bitmap,(this.last.view.rect.x-view.rect.x)*view.scale,(this.last.view.rect.y-view.rect.y)*view.scale,this.last.view.rect.w*view.scale,this.last.view.rect.h*view.scale);if(same(this.last.key,key))doc.preview=undefined;}
    if(!same(this.completeKey,this.key(this.wanted)))void this.pump();
  }
  purge():void{const wasBusy=this.busy;this.generation++;this.reject?.(new DOMException('View cancelled','AbortError'));this.reject=null;this.worker?.terminate();this.worker=null;this.busy=false;this.last?.bitmap.close();this.last=null;this.sent.clear();this.sourceKey=null;this.completeKey=null;this.wanted=null;this.preview=undefined;this.previewDoc=null;if(wasBusy)globalThis.dispatchEvent(new CustomEvent('lossy-view-progress',{detail:{pending:false}}));}
  private async snapshot(doc:DocState):Promise<{doc:DocMeta;layers:LayerMessage[];surfaces:SurfaceMessage[];ids:Set<number>}>{
    const copy={...doc,layers:doc.layers.map(snapshotLayer)},metadata=docMeta(copy),layers:LayerMessage[]=[],surfaces:SurfaceMessage[]=[],ids=new Set<number>();
    for(let offset=0;offset<copy.layers.length;offset+=64){await prepareLayers(copy.layers.slice(offset,offset+64));await new Promise<void>(r=>setTimeout(r,0));}
    let count=0;
    const surface=async(l:Layer,mask:boolean):Promise<number|null>=>{
      const tiled=mask?l.maskSurface:l.surface;
      const ref=mask?maskRef(l):rasterRef(l);if(!ref)return null;
      const identity=tiled?`${tiled.width}:${tiled.height}:${tiled.fill}:${[...tiled.tiles].map(([index,tile])=>`${index}:${tile.id}`).join(',')}`:`canvas:${contentRef(ref).id}`;
      let id=this.surfaceIds.get(identity);if(!id){id=++this.surfaceSerial;this.surfaceIds.set(identity,id)}
      if(ids.has(id))return id;ids.add(id);if(this.sent.has(id))return id;
      const width=tiled?.width??ref.width,height=tiled?.height??ref.height,bounds=tiled?tiled.bounds():contentBounds(ref),area=bounds&&intersect(roundOut(bounds),rect(0,0,width,height));
      const canvas=area?(tiled?tiled.materialize(area):ref):null;
      const bitmap=canvas?await createImageBitmap(canvas,...(tiled?[0,0,area!.w,area!.h]:[area!.x,area!.y,area!.w,area!.h]) as [number,number,number,number]):undefined;
      surfaces.push({id,width,height,area,bitmap});return id;
    };
    try{for(const l of copy.layers){layers.push({meta:layerMeta(l),styleId:objectId(l.styles??undefined),pixels:l.kind==='group'?null:await surface(l,false),mask:await surface(l,true)});if(++count%16===0)await new Promise<void>(r=>setTimeout(r,0));}}
    catch(error){for(const s of surfaces)s.bitmap?.close();throw error;}
    return{doc:metadata,layers,surfaces,ids};
  }
  private async pump():Promise<void>{
    if(this.busy||!this.wanted||!this.available||!factory)return;this.busy=true;
    const wanted=this.wanted,generation=this.generation;let staging:Awaited<ReturnType<ViewWorkerClient['snapshot']>>|undefined;
    globalThis.dispatchEvent(new CustomEvent('lossy-view-progress',{detail:{pending:true}}));
    try{
      if(!same(this.sourceKey,wanted.key)){const end=tracer.begin('view snapshot','render-worker',{layers:wanted.doc.layers.length},Track.encode);try{staging=await this.snapshot(wanted.doc)}finally{end()}}
      if(generation!==this.generation||!this.wanted||!same(wanted.key,this.wanted.key)){for(const s of staging?.surfaces??[])s.bitmap?.close();return;}
      const current=this.wanted,view=current.view,id=++this.next,job:ViewRequest={id,view};
      if(current.overlay){const o=current.overlay;job.overlay={layerId:o.layerId,target:o.target??'pixels',alpha:o.alpha,mode:o.mode,originX:o.originX,originY:o.originY,width:o.buffer.width,height:o.buffer.height,bitmap:await createImageBitmap(o.buffer)};}
      if(staging){Object.assign(job,{doc:staging.doc,layers:staging.layers,surfaces:staging.surfaces,flags:Object.fromEntries(Object.keys(flagRegistry).map(name=>[name,typeof flagRegistry[name]!.default==='number'?flagNumber(name,Number(flagRegistry[name]!.default)):flag(name)]))});}
      const worker=this.worker??=factory();
      const end=tracer.begin('view worker','render-worker',{layers:current.doc.layers.length,rect:view.rect},Track.encode);
      const reply=await new Promise<ViewReply>((resolve,reject)=>{
        this.reject=reject;
        worker.onmessage=(event:MessageEvent<ViewReply>)=>event.data.error?reject(new Error(event.data.error)):resolve(event.data);
        worker.onerror=event=>{event.preventDefault();reject(new Error(event.message))};
        worker.onmessageerror=()=>reject(new Error('Cannot decode view worker response'));
        worker.postMessage(job,[...(staging?.surfaces??[]).flatMap(s=>s.bitmap?[s.bitmap]:[]),...(job.overlay?[job.overlay.bitmap]:[])]);
      }).then(reply=>{end({renderMs:reply.renderMs});return reply},error=>{end({error:String(error)});throw error}).finally(()=>{if(generation===this.generation)this.reject=null;});
      if(generation!==this.generation){reply.bitmap?.close();return;}
      if(staging){this.sent=staging.ids;this.sourceKey=wanted.key;}
      if(reply.bitmap&&this.wanted&&same(wanted.key,this.wanted.key)){this.last?.bitmap.close();this.last={bitmap:reply.bitmap,view,key:wanted.key,doc:current.doc};this.completeKey=this.key(current);current.doc.preview=undefined;this.ready();}else reply.bitmap?.close();
    }catch(error){if(generation===this.generation){this.available=false;globalThis.dispatchEvent(new CustomEvent('lossy-perf-warning',{detail:`View worker failed: ${String(error)}`}));this.ready();}}
    finally{if(generation===this.generation){this.busy=false;if(this.available&&this.wanted&&!same(this.completeKey,this.key(this.wanted)))void this.pump();else globalThis.dispatchEvent(new CustomEvent('lossy-view-progress',{detail:{pending:false}}));}}
  }
}
