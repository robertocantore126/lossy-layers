// Unpacks tiles for the engine worker: packed blocks in, premultiplied pixels out.
// The page makes these workers and hands their port to the store worker: made by
// the store worker itself they never start in some embedded browsers.
import {FxTiles} from './glue';
import {SharedTileSlab} from '../sharedSlab';
export interface DecodeJob { id:number; packed:ArrayBuffer; lengths:number[]; out?:ArrayBuffer; sharedSlots?:number[] }
export interface DecodeReply { id:number; ready?:boolean; out?:ArrayBuffer; sharedSlots?:number[]; ok?:boolean[]; error?:string }
const CAP=FxTiles.TILE_BYTES+4096;
globalThis.onmessage=(event:MessageEvent<{url:string;port:MessagePort;sharedBuffer?:SharedArrayBuffer;sharedSlots?:number}>)=>{
 const {url,port,sharedBuffer,sharedSlots}=event.data;
 const slab=sharedBuffer&&sharedSlots?SharedTileSlab.attach(sharedBuffer,sharedSlots):null;
 void(async()=>{
  try{
   const api=await FxTiles.load(url,{readAt:()=>-1,writeAt:()=>-1,flush:()=>0,size:()=>0,nowMs:()=>performance.now(),log:()=>{}});
   const input=api.alloc(CAP),output=api.alloc(FxTiles.TILE_BYTES);
   port.onmessage=(message:MessageEvent<DecodeJob>)=>{
    const job=message.data,size=job.lengths.length*FxTiles.TILE_BYTES;
    const useSlab=!!(slab&&job.sharedSlots&&job.sharedSlots.length===job.lengths.length);
    const out=useSlab?undefined:(job.out&&job.out.byteLength>=size?job.out:new ArrayBuffer(size));
    const ok:boolean[]=[];
    try{
     let at=0;
     job.lengths.forEach((length,i)=>{
      api.view(input,length).set(new Uint8Array(job.packed,at,length));at+=length;
      const done=api.tileUnpackPremultiplied(input,length,output)===FxTiles.TILE_BYTES;ok.push(done);
      if(done){
       if(useSlab)slab!.view(job.sharedSlots![i]!).set(api.view(output,FxTiles.TILE_BYTES));
       else new Uint8Array(out!,i*FxTiles.TILE_BYTES,FxTiles.TILE_BYTES).set(api.view(output,FxTiles.TILE_BYTES));
      }
     });
     if(useSlab)port.postMessage({id:job.id,sharedSlots:job.sharedSlots,ok} satisfies DecodeReply);
     else port.postMessage({id:job.id,out,ok} satisfies DecodeReply,[out!]);
    }catch(error){port.postMessage({id:job.id,sharedSlots:job.sharedSlots,error:String(error)} satisfies DecodeReply);}
   };
   port.postMessage({id:0,ready:true} satisfies DecodeReply);
  }catch(error){port.postMessage({id:0,error:String(error)} satisfies DecodeReply);}
 })();
};
