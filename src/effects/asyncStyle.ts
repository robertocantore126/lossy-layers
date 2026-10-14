import StyleWorker from './style.worker?worker&inline';
import {WorkerPool} from '../core/workerPool';
import {fxBudget} from '../core/budget';
import {trackCanvas,canvasBytes} from '../core/memory';
import {newReadableCanvas,ctx2d,contentBounds} from '../core/canvas';
import {intersect,rect,roundOut} from '../core/rect';
import type {StyledLayer} from './render';
import type {WireStyle,WireFx} from './styleMessages';
import type {LayerStyle,GlobalLight} from './style';
interface Job {bitmap:ImageBitmap;style:LayerStyle;scale:number;limit:number;light:GlobalLight}
interface Reply {id:number;result?:WireStyle|null;error?:string}
const pool=new WorkerPool<Job,Reply>(()=>new StyleWorker(),Math.max(1,Math.min(4,(navigator.hardwareConcurrency||4)-2)));
interface Entry {key:unknown[];wanted:unknown[];pending:boolean;result:StyledLayer|null;token:number;used:number;bytes:number}
const equal=(a:unknown[],b:unknown[])=>a.length===b.length&&a.every((v,i)=>v===b[i]);
export function closeStyle(result:StyledLayer|null):void{
  const canvases=new Set([...(result?.below??[]),...(result?.inner??[]),...(result?.above??[])].map(f=>f.canvas));
  for(const canvas of canvases)(canvas as unknown as {close?():void}).close?.();
}
/** Interactive-only effects. Exports and saves retain the synchronous exact compositor. */
export class AsyncStyleCache {
  private entries=new Map<number,Entry>();private serial=0;private clock=0;
  private bytes=0;
  private notification:ReturnType<typeof setTimeout>|undefined;
  available=true;
  constructor(private ready:()=>void){}
  get pending():number{let n=0;for(const e of this.entries.values())if(e.pending)n++;return n;}
  token(id:number):number{return this.entries.get(id)?.token??0;}
  private notify():void{
    this.notification??=setTimeout(()=>{
      this.notification=undefined;
      const pending=this.pending;
      globalThis.dispatchEvent(new CustomEvent('lossy-style-progress',{detail:{pending}}));
      // A document-sized recomposite per worker result starves input. Adopt
      // a complete batch, then resolve parent-group dependencies next batch.
      if(pending===0)this.ready();
    },150);
  }
  purge():void{for(const e of this.entries.values())closeStyle(e.result);this.entries.clear();this.bytes=0;clearTimeout(this.notification);this.notification=undefined;}
  retain(ids:Set<number>):void{for(const [id,e]of this.entries)if(!ids.has(id)){closeStyle(e.result);this.bytes-=e.bytes;this.entries.delete(id);}}
  get(id:number,key:unknown[],pixels:HTMLCanvasElement,style:LayerStyle,scale:number,limit:number,light:GlobalLight):{pending:boolean;result:StyledLayer|null}{
    const old=this.entries.get(id);
    if(old){old.used=++this.clock;old.wanted=key;
      if(equal(old.key,key))return{pending:old.pending,result:old.result};
      if(old.pending)return{pending:true,result:null};
      closeStyle(old.result);this.bytes-=old.bytes;
    }
    const entry:Entry={key,wanted:key,pending:true,result:null,token:++this.serial,used:++this.clock,bytes:0};this.entries.set(id,entry);this.notify();
    // Capture reusable mask/group buffers now, before another layer overwrites them.
    const known=contentBounds(pixels),crop=known&&intersect(roundOut(known),rect(0,0,pixels.width,pixels.height));
    if(!crop){entry.pending=false;return{pending:false,result:null};}
    const snapshot=createImageBitmap(pixels,crop.x,crop.y,crop.w,crop.h);
    void snapshot.catch(()=>{});
    void pool.run(async()=>{
      const bitmap=await snapshot;
      if(this.entries.get(id)!==entry||!equal(entry.key,entry.wanted)){bitmap.close();throw new DOMException('Superseded','AbortError');}
      return[{bitmap,style,scale,limit,light},[bitmap]];
    }).then(reply=>{
      if(this.entries.get(id)!==entry||!equal(entry.key,entry.wanted)){if(this.entries.get(id)===entry)this.entries.delete(id);this.notify();return;}
      const decode=(fx:WireFx)=>{const canvas=newReadableCanvas(fx.width,fx.height);ctx2d(canvas).putImageData(new ImageData(fx.data,fx.width,fx.height),0,0);return{canvas,blend:fx.blend,alpha:fx.alpha};};
      const wire=reply.result;
      const result=wire?{...wire,ox:wire.ox+crop.x/wire.res,oy:wire.oy+crop.y/wire.res,below:wire.below.map(decode),inner:wire.inner.map(decode),above:wire.above.map(decode)}:null;
      entry.pending=false;entry.result=result;entry.token=++this.serial;
      if(result)for(const fx of [...result.below,...result.inner,...result.above]){trackCanvas(fx.canvas,'fx');entry.bytes+=canvasBytes(fx.canvas);}
      this.bytes+=entry.bytes;
      this.trim();this.notify();
    }).catch(error=>{
      if(this.entries.get(id)===entry)this.entries.delete(id);
      if(!(error instanceof DOMException&&error.name==='AbortError')){this.available=false;globalThis.dispatchEvent(new CustomEvent('lossy-perf-warning',{detail:`Style worker failed: ${String(error)}`}));}
      this.notify();
    });
    return{pending:true,result:null};
  }
  private trim():void{
    if(this.bytes<=fxBudget())return;
    for(const [id,e]of [...this.entries].sort((a,b)=>a[1].used-b[1].used)){
      if(this.bytes<=fxBudget())break;if(e.pending)continue;this.bytes-=e.bytes;closeStyle(e.result);this.entries.delete(id);
    }
  }
}
