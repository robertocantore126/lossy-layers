// Independent WASM memory: no shared Rust stack, allocator or store pointers.
// The owner retains a ticket and transfers only an immutable pixel copy.
import {FxTiles} from './glue';
declare function postMessage(message:unknown,transfer?:Transferable[]):void;
let api:FxTiles,input=0,output=0;
const CAP=FxTiles.TILE_BYTES+4096;
globalThis.onmessage=(event:MessageEvent<{id:number;url?:string;bytes?:ArrayBuffer;batch?:ArrayBuffer[]}>)=>{
 const request=event.data;
 void(async()=>{
  try{
   if(request.url){
    api=await FxTiles.load(request.url,{readAt:()=>-1,writeAt:()=>-1,flush:()=>0,size:()=>0,nowMs:()=>performance.now(),log:()=>{}});
    input=api.alloc(FxTiles.TILE_BYTES);output=api.alloc(CAP);
    postMessage({id:request.id,ready:true});return;
   }
   const sources=request.batch??(request.bytes?[request.bytes]:[]),buffers:ArrayBuffer[]=[];
   if(!api||!sources.length||sources.length>16)throw Error('Invalid compression batch');
   const start=performance.now();
   for(const source of sources){
    if(source.byteLength!==FxTiles.TILE_BYTES)throw Error('Invalid compression job');
    api.view(input,FxTiles.TILE_BYTES).set(new Uint8Array(source));
    let n=api.tilePack(input,output,CAP);
    if(n<0)n=api.compress(input,FxTiles.TILE_BYTES,output,CAP);
    if(n<0)throw Error('Tile pack output exceeds capacity');
    buffers.push(api.view(output,n).slice().buffer);
   }
   postMessage({id:request.id,buffers,ms:performance.now()-start},buffers);
  }catch(error){postMessage({id:request.id,error:String(error)});}
 })();
};
