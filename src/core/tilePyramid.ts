import { boundsOf, placementOf } from './transform';
import {ctx2d,resizeCanvas,contentBounds,contentRef,newCanvas} from './canvas';
import {rasterRef,maskRef} from './tiles/layer';
import {tileBudget} from './budget';
import {intersect,union,roundOut,rect,type Rect} from './rect';
import {styleReach} from '../effects/render';
import {styleIsActive} from '../effects/style';
import type {DocState,Layer} from './types';
import {reportRedraw} from './redraws';

export interface TileView {rect:Rect;scale:number}
// `valid`: the bitmap shows the current scene. `damage` counts the edits that
// touched the tile, so a job in flight knows whether its answer still holds.
// `rev`: the scene revision the bitmap was rendered for (see `renderedIn`).
/**
 * Drawn onto the stitched cells at the level's own scale, before the one
 * resample to the view: (context, level scale, x and y of the canvas origin in
 * level pixels, its width and height).
 */
export type PresentationHook=(c:CanvasRenderingContext2D,scale:number,ox:number,oy:number,w:number,h:number)=>void;
interface Tile {level:number;tx:number;ty:number;area:Rect;bitmap?:ImageBitmap;valid:boolean;damage:number;used:number;pending:boolean;rev?:number}
interface SceneLayer {key:unknown[];bounds:Rect|null;parent:number|null;styled:boolean;clip:boolean}
const same=(a:unknown[]|undefined,b:unknown[])=>a===b||!!a&&a.length===b.length&&a.every((v,i)=>v===b[i]);
const SIZE=256,STEP=Math.SQRT2;

/** Document-space tiles survive camera changes. Only intersecting damage loses validity. */
export class TilePyramid {
  private tiles=new Map<string,Tile>();private layers=new Map<number,SceneLayer>();
  private docKey:unknown[]=[];private sceneKey:unknown[]=[];private revision=0;private clock=0;private generation=0;
  private wanted:{doc:DocState;key:unknown[];view:TileView;level:number;interactive:boolean}|null=null;
  private active=0;private rendered=0;private jobs=0;private drawn=0;private invalidated=0;private lastJobMs=0;
  private pinned=new Set<string>();private queue:Tile[]=[];private presentation=newCanvas(1,1);
  available=true;
  constructor(private render:(doc:DocState,key:unknown[],view:TileView)=>Promise<ImageBitmap>,private ready:()=>void,private concurrency=1){}
  setConcurrency(value:number):void{this.concurrency=Math.max(1,value);}
  private id(level:number,x:number,y:number):string{return `${level}:${x}:${y}`;}
  private scale(level:number):number{return Math.pow(STEP,-level);}
  private level(scale:number):number{return Math.max(0,Math.floor(-Math.log(Math.max(scale,1e-9))/Math.log(STEP)+1e-8));}
  private bottom(doc:DocState):number{return Math.max(0,Math.ceil(Math.log(Math.max(doc.width,doc.height)/SIZE)/Math.log(STEP)));}
  get hasFrame():boolean{return [...this.tiles.values()].some(t=>!!t.bitmap);}
  get idle():boolean{return this.active===0&&this.queue.length===0;}
  get current():boolean{const w=this.wanted;return !!w&&this.cover(w.doc,this.sampleArea(w.view,w.level),w.level).every(t=>!!t.bitmap&&t.valid);}
  private sampleArea(view:TileView,level:number):Rect{const scale=this.scale(level);return rect((Math.floor(view.rect.x*scale)-1)/scale,(Math.floor(view.rect.y*scale)-1)/scale,(Math.ceil(view.rect.w*scale)+3)/scale,(Math.ceil(view.rect.h*scale)+3)/scale);}
  private cover(doc:DocState,area:Rect,level:number):Tile[]{
    const a=intersect(area,rect(0,0,doc.width,doc.height));if(!a)return [];
    const size=SIZE/this.scale(level),out:Tile[]=[];
    for(let y=Math.floor(a.y/size);y<Math.ceil((a.y+a.h)/size);y++)for(let x=Math.floor(a.x/size);x<Math.ceil((a.x+a.w)/size);x++){
      const id=this.id(level,x,y);let t=this.tiles.get(id);
      if(!t){t={level,tx:x,ty:y,area:intersect(rect(x*size,y*size,size,size),rect(0,0,doc.width,doc.height))!,valid:false,damage:0,used:0,pending:false};this.tiles.set(id,t);}
      out.push(t);
    }return out;
  }
  private scene(doc:DocState,key:unknown[]):void{
    if(same(this.sceneKey,key))return;
    const docKey=[doc.width,doc.height,doc.matte,doc.globalLight?.angle,doc.globalLight?.altitude];
    const resized=this.docKey[0]!==doc.width||this.docKey[1]!==doc.height;
    let all=!same(this.docKey,docKey),damage:Rect|null=null;
    const next=new Map<number,SceneLayer>(),bounds=new Map<number,Rect|null>();
    const children=new Map<number,Layer[]>();for(const l of doc.layers)if(l.parent!=null){let list=children.get(l.parent);if(!list)children.set(l.parent,list=[]);list.push(l);}
    const extent=(l:Layer,seen=new Set<number>()):Rect|null=>{
      if(bounds.has(l.id))return bounds.get(l.id)!;if(seen.has(l.id))return rect(0,0,doc.width,doc.height);seen.add(l.id);
      let b:Rect|null=null;
      if(l.kind==='group'){for(const child of children.get(l.id)??[])b=union(b,extent(child,seen));}
      else {const source=rasterRef(l),local=l.surface?.bounds()??contentBounds(source);if(local)b=boundsOf(placementOf(l),local.x,local.y,local.w,local.h);}
      // An unmasked adjustment can act on the complete backdrop, including
      // pixels outside its placeholder canvas. Conservatism here avoids stale tiles.
      if(l.kind==='adjustment'&&!maskRef(l))b=rect(0,0,doc.width,doc.height);
      if(b&&styleIsActive(l.styles))b=roundOut(b,Math.ceil(styleReach(l.styles!)+3));
      if(l.frame)b=union(b,boundsOf(placementOf(l),l.frame.x,l.frame.y,l.frame.w,l.frame.h));
      bounds.set(l.id,b);seen.delete(l.id);return b;
    };
    for(const l of doc.layers){
      const m=maskRef(l),pixels=l.kind==='group'?0:contentRef(rasterRef(l)).id;
      const k:unknown[]=[pixels,l.surface?.tilesVersion,m?contentRef(m).id:0,l.maskSurface?.tilesVersion,l.x,l.y,l.scaleX,l.scaleY,l.rotation,l.visible,l.opacity,l.blend,l.parent,l.clip,l.passThrough,l.maskEnabled,l.styles,JSON.stringify(l.adjustment),l.frame?.x,l.frame?.y,l.frame?.w,l.frame?.h];
      next.set(l.id,{key:k,bounds:extent(l),parent:l.parent??null,styled:styleIsActive(l.styles),clip:!!l.clip});
    }
    // Stack reordering changes clipping/backdrops; structural edits are rare
    // and need a complete invalidation rather than a guessed local region.
    if([...this.layers.keys()].join(',')!==[...next.keys()].join(','))all=true;
    const add=(id:number,map:Map<number,SceneLayer>)=>{
      const item=map.get(id);if(!item)return;damage=union(damage,item.bounds);
      let parent=item.parent;const seen=new Set<number>();while(parent!==null&&!seen.has(parent)){seen.add(parent);const ancestor=map.get(parent);if(!ancestor)break;if(ancestor.styled)damage=union(damage,ancestor.bounds);parent=ancestor.parent;}
      // A base's alpha also changes the visible region of its clipped followers.
      const siblings=[...map.entries()].filter(([,l])=>l.parent===item.parent),i=siblings.findIndex(([n])=>n===id);
      for(let n=i+1;n<siblings.length&&siblings[n]![1].clip;n++)damage=union(damage,siblings[n]![1].bounds);
    };
    for(const [id,item]of next){const old=this.layers.get(id);if(!same(old?.key,item.key)){add(id,this.layers);add(id,next);}}
    for(const id of this.layers.keys())if(!next.has(id))add(id,this.layers);
    // If the caller invalidates an unchanged scene, its epoch represents an
    // untargeted write whose affected layer is unknown.
    if(!all&&!damage)all=true;
    this.revision++;this.invalidated=0;
    // Untouched tiles keep their state: a stale stand-in stays stale.
    for(const t of this.tiles.values())if(all||intersect(t.area,damage)){t.valid=false;t.damage++;this.invalidated++;}
    this.layers=next;this.docKey=docKey;this.sceneKey=key;
    if(resized){this.clearTiles();}
  }
  /** `interactive`: a drag or stroke is under way; see plan(). */
  draw(doc:DocState,key:unknown[],view:TileView,target:HTMLCanvasElement,interactive=false,over?:PresentationHook):void{
    this.scene(doc,key);const level=this.level(view.scale);this.wanted={doc,key:[...key],view:{rect:{...view.rect},scale:view.scale},level,interactive};
    this.plan();this.drawCached(doc,view,target,over);if(this.current)doc.preview=undefined;this.trim();this.pump();
  }
  /** The scene revision: bumped by every scene that differs from the last. */
  get sceneRevision():number{return this.revision;}
  /**
   * Document areas of the cells under `view` whose bitmaps were rendered for a
   * scene revision in [from, to): what a frame shows from those scenes. A
   * layer lifted out of the scene is missing exactly there, and nowhere else.
   */
  renderedIn(doc:DocState,from:number,to:number,view:TileView):Rect[]{
    const level=this.level(view.scale),out:Rect[]=[];
    for(const t of this.cover(doc,this.sampleArea(view,level),level))if(t.bitmap&&t.rev!==undefined&&t.rev>=from&&t.rev<to)out.push(t.area);
    return out;
  }
  drawCached(doc:DocState,view:TileView,target:HTMLCanvasElement,over?:PresentationHook):void{
    const level=this.level(view.scale),scale=this.scale(level),ratio=view.scale/scale;
    const ox=Math.floor(view.rect.x*scale)-1,oy=Math.floor(view.rect.y*scale)-1;
    resizeCanvas(target,Math.ceil(view.rect.w*view.scale),Math.ceil(view.rect.h*view.scale));
    // Stitch at the level's integer pixel grid before fractional camera
    // resampling. Resampling each bitmap separately clamps its border samples
    // and makes seams where styled silhouettes cross a tile edge.
    resizeCanvas(this.presentation,Math.ceil(view.rect.w*scale)+3,Math.ceil(view.rect.h*scale)+3);
    const c=ctx2d(this.presentation);c.clearRect(0,0,this.presentation.width,this.presentation.height);c.fillStyle=doc.matte;c.fillRect(0,0,this.presentation.width,this.presentation.height);c.imageSmoothingQuality='high';
    const sampleArea=rect(ox/scale,oy/scale,this.presentation.width/scale,this.presentation.height/scale);
    this.drawn=0;const draw=(t:Tile)=>{const a=t.area,k=this.scale(t.level);t.used=++this.clock;this.drawn++;c.drawImage(t.bitmap!,0,0,a.w*k,a.h*k,a.x*scale-ox,a.y*scale-oy,a.w*scale,a.h*scale);};
    // Other levels stand in only where this level has no bitmap yet, clipped
    // to those holes. Drawing every kept tile of every level under the view
    // cost hundreds of scaled drawImage calls per frame at overview zoom.
    const own=this.cover(doc,sampleArea,level),holes=own.filter(t=>!t.bitmap);
    if(holes.length){
      c.save();c.beginPath();for(const t of holes)c.rect(t.area.x*scale-ox,t.area.y*scale-oy,t.area.w*scale,t.area.h*scale);c.clip();
      const stand=[...this.tiles.values()].filter(t=>t.level!==level&&t.bitmap&&holes.some(h=>intersect(t.area,h.area)));
      if(!stand.length&&!this.hasFrame&&doc.preview)c.drawImage(doc.preview,-ox,-oy,doc.width*scale,doc.height*scale);
      // Coarse first, so the sharpest stand-in ends on top.
      stand.sort((a,b)=>b.level-a.level);for(const t of stand)draw(t);
      c.restore();
    }
    for(const t of own)if(t.bitmap)draw(t);
    over?.(c,scale,ox,oy,this.presentation.width,this.presentation.height);
    const output=ctx2d(target);output.clearRect(0,0,target.width,target.height);output.fillStyle=doc.matte;output.fillRect(0,0,target.width,target.height);output.imageSmoothingQuality='high';
    output.drawImage(this.presentation,(ox-view.rect.x*scale)*ratio,(oy-view.rect.y*scale)*ratio,this.presentation.width*ratio,this.presentation.height*ratio);
  }
  private plan():void{
    const w=this.wanted;if(!w)return;this.pinned.clear();const queue:Tile[]=[],added=new Set<Tile>(),center={x:w.view.rect.x+w.view.rect.w/2,y:w.view.rect.y+w.view.rect.h/2};
    let spare=tileBudget();for(const t of this.tiles.values())spare-=t.bitmap?t.bitmap.width*t.bitmap.height*4:t.pending?SIZE*SIZE*4:0;
    const add=(area:Rect,level:number,pin=false,request=true)=>{
      const list=this.cover(w.doc,area,level);list.sort((a,b)=>Math.hypot(a.area.x+a.area.w/2-center.x,a.area.y+a.area.h/2-center.y)-Math.hypot(b.area.x+b.area.w/2-center.x,b.area.y+b.area.h/2-center.y));
      for(const t of list){if(pin)this.pinned.add(this.id(t.level,t.tx,t.ty));if(request&&!added.has(t)&&!t.pending&&!t.valid){const bytes=t.bitmap?0:Math.ceil(t.area.w*this.scale(t.level))*Math.ceil(t.area.h*this.scale(t.level))*4;if(!pin&&bytes>spare)continue;spare-=bytes;queue.push(t);added.add(t);}}
    };
    // During a gesture only the visible tiles of this level are worth a job.
    // A job cannot be stopped once sent: prefetch started mid-drag (the whole
    // document in one bottom tile is every layer at once) holds a worker for
    // seconds while the frame the release needs waits behind it. Fallbacks
    // stay pinned, so they are kept, just not recomposed until it ends.
    const bottom=this.bottom(w.doc),more=!w.interactive;add(this.sampleArea(w.view,w.level),w.level,true);add(w.view.rect,Math.min(bottom,w.level+1),true,more);
    // Keep one complete low-resolution level as the first-open/pan fallback.
    add(rect(0,0,w.doc.width,w.doc.height),bottom,true,more);
    const margin=SIZE/this.scale(w.level);if(more)add(roundOut(w.view.rect,margin),w.level);
    if(more&&w.level>0)add(w.view.rect,w.level-1);if(more&&w.level<bottom)add(w.view.rect,w.level+1);
    this.queue=queue;
    for(const [id,t]of this.tiles)if(!t.bitmap&&!t.pending&&!added.has(t)&&!this.pinned.has(id))this.tiles.delete(id);
  }
  private pump():void{
    while(this.available&&this.wanted&&this.active<this.concurrency&&this.queue.length){
      const t=this.queue.shift()!;if(t.pending)continue;const w=this.wanted,damage=t.damage,generation=this.generation,rev=this.revision,start=performance.now();t.pending=true;this.active++;this.jobs++;
      void this.render(w.doc,w.key,{rect:t.area,scale:this.scale(t.level)}).then(bitmap=>{
        // An edit elsewhere leaves this tile's answer exact; only its own damage voids it.
        if(generation!==this.generation||damage!==t.damage){bitmap.close();return;}
        t.bitmap?.close();t.bitmap=bitmap;t.rev=rev;t.valid=true;t.used=++this.clock;this.rendered++;this.lastJobMs=performance.now()-start;
        if(t.level===w.level)reportRedraw(t.area,'worker');
      }).catch(error=>{if(generation===this.generation){this.available=false;globalThis.dispatchEvent(new CustomEvent('lossy-perf-warning',{detail:`Tile workers unavailable: ${String(error)}`}));}}).finally(()=>{
        if(generation!==this.generation)return;t.pending=false;this.active--;this.plan();this.trim();this.ready();this.pump();
        globalThis.dispatchEvent(new CustomEvent('lossy-view-progress',{detail:{pending:!this.current}}));
      });
    }
  }
  private trim():void{
    let bytes=0;for(const t of this.tiles.values())if(t.bitmap)bytes+=t.bitmap.width*t.bitmap.height*4;
    const budget=tileBudget();for(const [id,t]of [...this.tiles].sort((a,b)=>a[1].used-b[1].used)){
      if(bytes<=budget)break;if(!t.bitmap||t.pending||this.pinned.has(id))continue;bytes-=t.bitmap.width*t.bitmap.height*4;t.bitmap.close();this.tiles.delete(id);
    }
  }
  stats():Record<string,unknown>{let bytes=0;for(const t of this.tiles.values())if(t.bitmap)bytes+=t.bitmap.width*t.bitmap.height*4;return {tilePyramid:true,current:this.current,busy:this.active>0,jobs:this.jobs,tilesRendered:this.rendered,tilesDrawn:this.drawn,tilesInvalidated:this.invalidated,tiles:this.tiles.size,bytes,presentationBytes:this.presentation.width*this.presentation.height*4,queued:this.queue.length,workers:this.concurrency,lastJobMs:this.lastJobMs,revision:this.revision,wanted:this.wanted?{rect:this.wanted.view.rect,scale:this.wanted.view.scale,level:this.wanted.level}:null};}
  private clearTiles():void{for(const t of this.tiles.values())t.bitmap?.close();this.tiles.clear();this.queue=[];this.pinned.clear();}
  purge():void{this.generation++;this.active=0;this.clearTiles();this.layers.clear();this.sceneKey=[];this.docKey=[];this.wanted=null;resizeCanvas(this.presentation,1,1);}
}
