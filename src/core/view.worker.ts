import {Compositor} from './compositor';
import {newReadableCanvas,ctx2d,markEmpty,markDirty} from './canvas';
import {registerBuiltinFilters} from '../filters/builtin';
import {saveFlags} from './flags';
import {tracer} from './trace';
import type {DocState,Layer,StrokeOverlay} from './types';
import type {ViewRequest,ViewReply} from './viewWorker';
registerBuiltinFilters();
declare function postMessage(message:ViewReply,transfer?:Transferable[]):void;
const pixels=new Map<number,HTMLCanvasElement>(),styles=new Map<number,Layer['styles']>(),scene=new Map<number,{layer:Layer;pixels:number|null;mask:number|null}>();
let doc:DocState|null=null;const compositor=new Compositor(()=>0),target=newReadableCanvas(1,1);
addEventListener('message',async(event:MessageEvent<ViewRequest>)=>{
  const job=event.data,start=performance.now();
  try{
    // This worker already composes at display resolution. Building full-source
    // mipmaps for each newly uploaded paint canvas delays edits and invalidates
    // the entire view when one layer's asynchronous mip completes.
    if(job.flags)saveFlags({...job.flags,styleWorkers:false,layerMips:false});
    if(job.doc&&job.order){
      for(const surface of job.surfaces??[]){const canvas=newReadableCanvas(surface.width,surface.height);markEmpty(canvas);if(surface.area&&surface.bitmap){ctx2d(canvas).drawImage(surface.bitmap,surface.area.x,surface.area.y);markDirty(canvas,surface.area);surface.bitmap.close()}pixels.set(surface.id,canvas);}
      // Only changed layers arrive; the others keep their objects from the
      // previous scene, so per-layer caches here stay valid across a drag.
      for(const item of job.layers??[]){
        let style=item.meta.styles;if(style&&item.styleId){const prior=styles.get(item.styleId);if(prior)style=prior;else styles.set(item.styleId,style)}
        const layer={...item.meta,styles:style,canvas:item.pixels===null?newReadableCanvas(1,1):pixels.get(item.pixels)!,mask:item.mask===null?null:pixels.get(item.mask)!,maskEnabled:item.meta.maskEnabled!==false} as Layer;
        scene.set(item.meta.id,{layer,pixels:item.pixels,mask:item.mask});
      }
      const live=new Set<number>(),wanted=new Set(job.order);
      for(const id of scene.keys())if(!wanted.has(id))scene.delete(id);
      const layers=job.order.map(id=>{const entry=scene.get(id);if(!entry)throw new Error(`Worker scene lacks layer ${id}`);if(entry.pixels!==null)live.add(entry.pixels);if(entry.mask!==null)live.add(entry.mask);return entry.layer;});
      for(const id of pixels.keys())if(!live.has(id))pixels.delete(id);
      doc={...job.doc,layers};
    }
    if(!doc)throw new Error('Worker scene is missing');
    let overlay:StrokeOverlay|null=null;
    if(job.overlay){const o=job.overlay,buffer=newReadableCanvas(o.width,o.height);ctx2d(buffer).drawImage(o.bitmap,0,0);o.bitmap.close();overlay={layerId:o.layerId,target:o.target,alpha:o.alpha,mode:o.mode,originX:o.originX,originY:o.originY,buffer,bounds:()=>o.bounds};}
    if(job.trace){tracer.clear();tracer.start();}
    if(job.band)compositor.compositeBand(doc,job.view.rect,target,overlay);
    else compositor.compositeView(doc,overlay,job.view,target,false,job.fast===true);
    const work=job.trace?tracer.toJSON().traceEvents.filter(e=>e.ph==='X').map(e=>({name:e.name,ms:(e.dur??0)/1000,...e.args})):undefined;
    if(job.trace)tracer.stop();
    const bitmap=await createImageBitmap(target);
    postMessage({id:job.id,bitmap,renderMs:performance.now()-start,work},[bitmap]);
  }catch(error){for(const surface of job.surfaces??[])surface.bitmap?.close();postMessage({id:job.id,error:String(error)})}
});
