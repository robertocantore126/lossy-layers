import {Compositor} from './compositor';
import {newReadableCanvas,ctx2d,markEmpty,markDirty} from './canvas';
import {registerBuiltinFilters} from '../filters/builtin';
import {saveFlags} from './flags';
import type {DocState,Layer,StrokeOverlay} from './types';
import type {ViewRequest,ViewReply} from './viewWorker';
registerBuiltinFilters();
declare function postMessage(message:ViewReply,transfer?:Transferable[]):void;
const pixels=new Map<number,HTMLCanvasElement>(),styles=new Map<number,Layer['styles']>();
let doc:DocState|null=null;const compositor=new Compositor(()=>0),target=newReadableCanvas(1,1);
addEventListener('message',async(event:MessageEvent<ViewRequest>)=>{
  const job=event.data,start=performance.now();
  try{
    if(job.flags)saveFlags({...job.flags,styleWorkers:false});
    if(job.doc&&job.layers){
      for(const surface of job.surfaces??[]){const canvas=newReadableCanvas(surface.width,surface.height);markEmpty(canvas);if(surface.area&&surface.bitmap){ctx2d(canvas).drawImage(surface.bitmap,surface.area.x,surface.area.y);markDirty(canvas,surface.area);surface.bitmap.close()}pixels.set(surface.id,canvas);}
      const live=new Set<number>();
      const layers=job.layers.map(item=>{
        if(item.pixels!==null)live.add(item.pixels);if(item.mask!==null)live.add(item.mask);
        let style=item.meta.styles;if(style&&item.styleId){const prior=styles.get(item.styleId);if(prior)style=prior;else styles.set(item.styleId,style)}
        return{...item.meta,styles:style,canvas:item.pixels===null?newReadableCanvas(1,1):pixels.get(item.pixels)!,mask:item.mask===null?null:pixels.get(item.mask)!,maskEnabled:item.meta.maskEnabled!==false} as Layer;
      });
      for(const id of pixels.keys())if(!live.has(id))pixels.delete(id);
      doc={...job.doc,layers};
    }
    if(!doc)throw new Error('Worker scene is missing');
    let overlay:StrokeOverlay|null=null;
    if(job.overlay){const o=job.overlay,buffer=newReadableCanvas(o.width,o.height);ctx2d(buffer).drawImage(o.bitmap,0,0);o.bitmap.close();overlay={layerId:o.layerId,target:o.target,alpha:o.alpha,mode:o.mode,originX:o.originX,originY:o.originY,buffer};}
    compositor.compositeView(doc,overlay,job.view,target,false);
    const bitmap=await createImageBitmap(target);
    postMessage({id:job.id,bitmap,renderMs:performance.now()-start},[bitmap]);
  }catch(error){for(const surface of job.surfaces??[])surface.bitmap?.close();postMessage({id:job.id,error:String(error)})}
});
