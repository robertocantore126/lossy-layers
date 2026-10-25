import {Compositor,styleRenderTotal} from './compositor';
import {newReadableCanvas,ctx2d,markDirty} from './canvas';
import {attachSurface} from './tiles/layer';
import {TiledSurface,TILE,rgba} from './tiles/surface';
import {intersect,rect,type Rect} from './rect';
import {contentRef} from './canvas';
import type {SurfaceMessage,SurfaceTileMessage} from './viewWorker';
import {registerBuiltinFilters} from '../filters/builtin';
import {saveFlags} from './flags';
import {tracer} from './trace';
import type {DocState,Layer,StrokeOverlay} from './types';
import type {ViewRequest,ViewReply} from './viewWorker';
registerBuiltinFilters();
declare function postMessage(message:ViewReply,transfer?:Transferable[]):void;
const pixels=new Map<number,TiledSurface>(),styles=new Map<number,Layer['styles']>(),scene=new Map<number,{layer:Layer;pixels:number|null;mask:number|null}>();
const tileBitmaps=new Map<number,ImageBitmap>();
let doc:DocState|null=null;const compositor=new Compositor(()=>0),target=newReadableCanvas(1,1);
// Retain the transferred occupied rectangle directly. Logical dimensions and
// pixel origins stay unchanged, while only styled leaves materialize a raster.
class SceneSurface extends TiledSurface {
  constructor(width:number,height:number,private area:Rect|null,private bitmap?:ImageBitmap,private tileGrid=false){
    super(width,height);if(area)markDirty(this.identity,area);
  }
  override bounds():Rect|null{return this.area;}
  override sceneIdentity():string{return `scene:${contentRef(this.identity).id}`;}
  override async ready():Promise<void>{}
  override draw(c:CanvasRenderingContext2D,r:Rect,dx:number,dy:number,scale:number):void{
    const a=this.area,b=this.bitmap;if(!a||!b||!intersect(r,a))return;
    c.save();c.beginPath();c.rect(dx,dy,r.w*scale,r.h*scale);c.clip();
    if(!this.tileGrid)c.drawImage(b,dx+(a.x-r.x)*scale,dy+(a.y-r.y)*scale,a.w*scale,a.h*scale);
    else{
      const visible=intersect(r,a)!,seam=(v:number)=>scale===1?v:Math.round(v);
      for(let ty=Math.floor(visible.y/TILE)*TILE;ty<visible.y+visible.h;ty+=TILE)for(let tx=Math.floor(visible.x/TILE)*TILE;tx<visible.x+visible.w;tx+=TILE){
        const w=Math.min(TILE,this.width-tx),h=Math.min(TILE,this.height-ty),part=intersect(rect(tx,ty,w,h),a)!;
        const x0=dx+(tx-r.x)*scale,y0=dy+(ty-r.y)*scale,x1=x0+w*scale,y1=y0+h*scale;
        const x=tx?seam(x0):x0,y=ty?seam(y0):y0,dw=(tx+w<this.width?seam(x1):x1)-x,dh=(ty+h<this.height?seam(y1):y1)-y;
        c.drawImage(b,part.x-a.x,part.y-a.y,part.w,part.h,x+(part.x-tx)*dw/w,y+(part.y-ty)*dh/h,part.w*dw/w,part.h*dh/h);
      }
    }
    c.restore();
  }
  override materialize(area?:Rect):HTMLCanvasElement{return super.materialize(area);}
  release():void{this.bitmap?.close();this.bitmap=undefined;}
}
/** Immutable tile descriptors share transferred bitmap assets across edits. */
class SceneTileSurface extends TiledSurface {
  private descriptors:Map<number,SurfaceTileMessage>;
  constructor(source:SurfaceMessage){
    super(source.width,source.height,source.fill??0);
    this.descriptors=new Map(source.tiles!.map(tile=>[tile.index,tile]));
    for(const tile of this.descriptors.values())if(tile.solid===undefined&&!tileBitmaps.has(tile.id))throw new Error(`Worker scene lacks tile ${tile.id}`);
    // Compositor damage tracking compares immutable tile identities. These
    // descriptors are display-cache entries, not residency-managed owners.
    for(const tile of this.descriptors.values())this.tiles.set(tile.index,{id:tile.id,width:tile.width,height:tile.height,solid:tile.solid,hot:tile.solid===undefined?tileBitmaps.get(tile.id):undefined,pins:0,secondChance:false});
    this.tilesVersion=1;
    if(source.area)markDirty(this.identity,source.area);
    this.area=source.area;
  }
  private area:Rect|null;
  override bounds():Rect|null{return this.area;}
  override sceneIdentity():string{return `scene-tiles:${contentRef(this.identity).id}`;}
  override async ready():Promise<void>{}
  assets():number[]{return [...this.descriptors.values()].filter(tile=>tile.solid===undefined).map(tile=>tile.id);}
  override draw(c:CanvasRenderingContext2D,r:Rect,dx:number,dy:number,scale:number):void{
    const visible=intersect(r,rect(0,0,this.width,this.height));if(!visible)return;
    c.save();c.beginPath();c.rect(dx,dy,r.w*scale,r.h*scale);c.clip();
    const seam=(v:number)=>scale===1?v:Math.round(v);
    for(let y=Math.floor(visible.y/TILE);y<Math.ceil((visible.y+visible.h)/TILE);y++)for(let x=Math.floor(visible.x/TILE);x<Math.ceil((visible.x+visible.w)/TILE);x++){
      const tx=x*TILE,ty=y*TILE,w=Math.min(TILE,this.width-tx),h=Math.min(TILE,this.height-ty),tile=this.descriptors.get(y*this.cols+x);
      const x0=dx+(tx-r.x)*scale,y0=dy+(ty-r.y)*scale,x1=x0+w*scale,y1=y0+h*scale;
      if(!tile){if(this.fill){c.fillStyle=rgba(this.fill);c.fillRect(x0,y0,w*scale,h*scale);}continue;}
      const px=tx?seam(x0):x0,py=ty?seam(y0):y0,dw=(tx+w<this.width?seam(x1):x1)-px,dh=(ty+h<this.height?seam(y1):y1)-py;
      const solid=tile.solid;
      if(solid!==undefined){if(solid){c.fillStyle=rgba(solid);c.fillRect(px,py,dw,dh);}}
      else c.drawImage(tileBitmaps.get(tile.id)!,px,py,dw,dh);
    }
    c.restore();
  }
}
function unpack(source:SurfaceMessage):TiledSurface{return source.tiles?new SceneTileSurface(source):new SceneSurface(source.width,source.height,source.area,source.bitmap,source.tileGrid);}
function release(surface:TiledSurface):void{if(surface instanceof SceneSurface)surface.release();}
addEventListener('message',async(event:MessageEvent<ViewRequest>)=>{
  const job=event.data,start=performance.now(),styles0=styleRenderTotal();
  try{
    // This worker already composes at display resolution. Building full-source
    // mipmaps for each newly uploaded paint canvas delays edits and invalidates
    // the entire view when one layer's asynchronous mip completes.
    if(job.flags)saveFlags({...job.flags,styleWorkers:false,layerMips:false});
    if(job.doc&&job.order){
      for(const tile of job.tileBitmaps??[]){const prior=tileBitmaps.get(tile.id);if(prior&&prior!==tile.bitmap)prior.close();tileBitmaps.set(tile.id,tile.bitmap);}
      for(const source of job.surfaces??[]){const surface=unpack(source);const prior=pixels.get(source.id);if(prior)release(prior);pixels.set(source.id,surface);}
      // Only changed layers arrive; the others keep their objects from the
      // previous scene, so per-layer caches here stay valid across a drag.
      for(const item of job.layers??[]){
        let style=item.meta.styles;if(style&&item.styleId){const prior=styles.get(item.styleId);if(prior)style=prior;else styles.set(item.styleId,style)}
        const body=item.pixels===null?new TiledSurface(1,1):pixels.get(item.pixels)!;
        const mask=item.mask===null?undefined:pixels.get(item.mask)!;
        const layer=attachSurface({...item.meta,styles:style,canvas:body.identity,mask:mask?.identity??null,maskEnabled:item.meta.maskEnabled!==false} as Layer,body,mask);
        scene.set(item.meta.id,{layer,pixels:item.pixels,mask:item.mask});
      }
      const live=new Set<number>(),wanted=new Set(job.order);
      for(const id of scene.keys())if(!wanted.has(id))scene.delete(id);
      const layers=job.order.map(id=>{const entry=scene.get(id);if(!entry)throw new Error(`Worker scene lacks layer ${id}`);if(entry.pixels!==null)live.add(entry.pixels);if(entry.mask!==null)live.add(entry.mask);return entry.layer;});
      for(const [id,surface]of pixels)if(!live.has(id)){release(surface);pixels.delete(id);}
      const liveTiles=new Set<number>();for(const surface of pixels.values())if(surface instanceof SceneTileSurface)for(const id of surface.assets())liveTiles.add(id);
      for(const [id,bitmap]of tileBitmaps)if(!liveTiles.has(id)){bitmap.close();tileBitmaps.delete(id);}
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
    postMessage({id:job.id,bitmap,renderMs:performance.now()-start,work,styleRenders:styleRenderTotal()-styles0},[bitmap]);
  }catch(error){for(const surface of job.surfaces??[])surface.bitmap?.close();for(const tile of job.tileBitmaps??[])tile.bitmap.close();postMessage({id:job.id,error:String(error)})}
});
