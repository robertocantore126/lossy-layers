import {GPUCompositor,gpuUnsupported} from './compositor';
import {attachSurface} from '../core/tiles/layer';
import {TiledSurface,TILE,type Tile} from '../core/tiles/surface';
import {ensureHot} from '../core/tiles/residency';
import {newCanvas,ctx2d} from '../core/canvas';
import {intersect,rect} from '../core/rect';
import {saveFlags} from '../core/flags';
import {registerBuiltinFilters} from '../filters/builtin';
import type {DocState,Layer} from '../core/types';
import type {EngineRequest,EngineReply} from './engineClient';
registerBuiltinFilters();
declare function postMessage(message:EngineReply,transfer?:Transferable[]):void;
// Tiles are immutable on the main thread (a write makes a new tile with a new
// id), so the worker keeps them by id and a changed surface costs only the
// tiles it does not have yet.
const tiles=new Map<number,Tile>(),surfaces=new Map<number,TiledSurface>(),styles=new Map<number,Layer['styles']>();
const scene=new Map<number,{layer:Layer;pixels:number|null;mask:number|null;styleId:number}>();
const gpu=new GPUCompositor();let doc:DocState|null=null,lost=false,strokeId=-1;
addEventListener('lossy-gpu-lost',()=>{lost=true;});
const plain=(id:number,width:number,height:number,extra:Partial<Tile>):Tile=>({id,width,height,pins:0,secondChance:true,...extra});
/** The surface with a live stroke merged into the tiles it covers, as the
 * stroke's commit will merge it; the other tiles are shared. */
async function stroked(base:TiledSurface,o:NonNullable<EngineRequest['overlay']>):Promise<TiledSurface>{
  const out=new TiledSurface(base.width,base.height,base.fill);out.tiles=new Map(base.tiles);
  const area=intersect(o.bounds??rect(o.originX??0,o.originY??0,o.width,o.height),rect(0,0,base.width,base.height));
  if(!area){o.bitmap.close();return out;}
  const ox=(o.originX??0)+o.cropX,oy=(o.originY??0)+o.cropY,work:Promise<void>[]=[];
  for(let y=Math.floor(area.y/TILE);y<Math.ceil((area.y+area.h)/TILE);y++)for(let x=Math.floor(area.x/TILE);x<Math.ceil((area.x+area.w)/TILE);x++){
    const index=y*base.cols+x,tx=x*TILE,ty=y*TILE,w=Math.min(TILE,base.width-tx),h=Math.min(TILE,base.height-ty),old=base.tiles.get(index),local=intersect(area,rect(tx,ty,w,h))!;
    work.push((async()=>{
      if(old)await ensureHot(old,false);
      const canvas=newCanvas(w,h),c=ctx2d(canvas);
      if(old?.hot)c.drawImage(old.hot,0,0);else if(base.fill){const f=base.fill;c.fillStyle=`rgba(${f&255},${f>>>8&255},${f>>>16&255},${(f>>>24)/255})`;c.fillRect(0,0,w,h);}
      c.save();c.beginPath();c.rect(local.x-tx,local.y-ty,local.w,local.h);c.clip();c.globalCompositeOperation=o.mode;c.globalAlpha=o.alpha;
      if(o.mode==='copy')c.clearRect(local.x-tx,local.y-ty,local.w,local.h);
      c.drawImage(o.bitmap,ox-tx,oy-ty);c.restore();
      out.tiles.set(index,plain(strokeId--,w,h,{hot:await createImageBitmap(canvas)}));
    })());
  }
  await Promise.all(work);o.bitmap.close();out.tilesVersion++;return out;
}
let strokeTiles:Tile[]=[];
addEventListener('message',async(event:MessageEvent<EngineRequest>)=>{
  const job=event.data,start=performance.now();
  if(job.lose){gpu.destroyDevice();return;}
  try{
    if(job.flags)saveFlags({...job.flags,gpuGraph:true,styleWorkers:false,layerMips:false});
    if(job.tiles?.length){
      const fresh=job.tiles.map(t=>{const tile=plain(t.id,t.width,t.height,t.bitmap?{hot:t.bitmap}:{solid:t.solid});tiles.set(t.id,tile);return tile;});
      // Solid tiles become bitmaps here, once, off the render path.
      await Promise.all(fresh.filter(t=>!t.hot).map(t=>ensureHot(t,false)));
    }
    for(const s of job.surfaces??[]){
      const surface=new TiledSurface(s.width,s.height,s.fill);
      for(const [index,id]of s.tiles){const tile=tiles.get(id);if(!tile)throw new Error(`Engine lacks tile ${id}`);surface.tiles.set(index,tile);}
      surface.tilesVersion++;surfaces.set(s.id,surface);
    }
    if(job.doc&&job.order){
      for(const item of job.layers??[]){
        let style=item.meta.styles;if(style&&item.styleId){const prior=styles.get(item.styleId);if(prior)style=prior;else styles.set(item.styleId,style);}
        const body=item.pixels===null?new TiledSurface(1,1):surfaces.get(item.pixels),mask=item.mask===null?undefined:surfaces.get(item.mask);
        if(!body||item.mask!==null&&!mask)throw new Error(`Engine lacks a surface of layer ${item.meta.id}`);
        const layer=attachSurface({...item.meta,styles:style,canvas:body.identity,mask:mask?.identity??null,maskEnabled:item.meta.maskEnabled!==false} as Layer,body,mask);
        scene.set(item.meta.id,{layer,pixels:item.pixels,mask:item.mask,styleId:item.styleId});
      }
      const wanted=new Set(job.order);for(const id of scene.keys())if(!wanted.has(id))scene.delete(id);
      const liveSurfaces=new Set<number>(),layers=job.order.map(id=>{const e=scene.get(id);if(!e)throw new Error(`Engine scene lacks layer ${id}`);if(e.pixels!==null)liveSurfaces.add(e.pixels);if(e.mask!==null)liveSurfaces.add(e.mask);return e.layer;});
      for(const id of surfaces.keys())if(!liveSurfaces.has(id))surfaces.delete(id);
      const liveTiles=new Set<number>();for(const s of surfaces.values())for(const t of s.tiles.values())liveTiles.add(t.id);
      for(const [id,t]of tiles)if(!liveTiles.has(id)){t.hot?.close();tiles.delete(id);}
      // Styles stay while a layer holds them by id.
      const liveStyles=new Set<number>();for(const e of scene.values())liveStyles.add(e.styleId);
      for(const id of styles.keys())if(!liveStyles.has(id))styles.delete(id);
      doc={...job.doc,layers} as DocState;
    }
    if(!job.view)return;
    if(!doc)throw new Error('Engine scene is missing');
    for(const t of strokeTiles)t.hot?.close();strokeTiles=[];
    let shown=doc;
    if(job.overlay){
      const o=job.overlay,entry=scene.get(o.layerId),layer=entry?.layer,base=layer&&(o.target==='mask'?layer.maskSurface:layer.surface);
      if(layer&&base){
        const surface=await stroked(base,o);for(const [index,t]of surface.tiles)if(base.tiles.get(index)!==t)strokeTiles.push(t);
        const copy=attachSurface({...layer} as Layer,o.target==='mask'?layer.surface:surface,o.target==='mask'?surface:layer.maskSurface);
        shown={...doc,layers:doc.layers.map(l=>l===layer?copy:l)};
      }else o.bitmap.close();
    }
    // After a loss the view goes back to the CPU (the client's fallback)
    // rather than to a new device here with every page to upload again.
    if(lost){postMessage({id:job.id,lost:true});return;}
    gpu.draft=job.draft===true;
    const bitmap=await gpu.present(shown,job.view,()=>(gpu.canvas as unknown as OffscreenCanvas).transferToImageBitmap());
    if(bitmap){postMessage({id:job.id,bitmap,view:job.view,draft:gpu.drafted,renderMs:performance.now()-start,stats:{...gpu.lastStats},memory:gpu.memoryStats},[bitmap]);return;}
    if(lost){postMessage({id:job.id,lost:true});return;}
    const reason=gpuUnsupported(shown);postMessage(reason?{id:job.id,unsupported:reason}:{id:job.id,error:gpu.lastError||'GPU engine render failed'});
  }catch(error){for(const t of job.tiles??[])t.bitmap?.close();job.overlay?.bitmap.close();postMessage(lost?{id:job.id,lost:true}:{id:job.id,error:String(error)});}
});
