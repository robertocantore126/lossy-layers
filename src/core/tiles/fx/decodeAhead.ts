import type {DecodeJob,DecodeReply} from './decode.worker';
import {SharedTileSlab} from '../sharedSlab';

/** Tiles in one message, and tiles unpacked or on their way at once (16 MB; as many again for the layer being drawn). */
const BATCH=4,WINDOW=64,TILE=256*256*4;
/** Unpacked tiles nobody came for are let go after this. */
const IDLE_MS=2000;

interface Lane { port:MessagePort; busy:number }
interface Batch { buffer:ArrayBuffer|null; left:number }
type Slot={batch?:Batch;index:number;sharedSlot?:number;slab?:SharedTileSlab;ok:boolean};
type Entry={slot:Slot|null;wait:Promise<Slot|null>;done:boolean};

/** The unpacking workers, shared by every engine session of the store. */
export class DecodeLanes {
 private lanes:Lane[]=[];
 private jobs=new Map<number,{lane:Lane;sharedSlots?:number[];resolve:(r:DecodeReply|null)=>void}>();
 private next=0;
 private spare:ArrayBuffer[]=[];
 private slab:SharedTileSlab|null=null;
 decoded=0;
 sharedDecoded=0;
 get size():number{return this.lanes.length;}
 get sharedSlab():SharedTileSlab|null{return this.slab;}
 setSharedSlab(buffer:SharedArrayBuffer,slotCount:number):void{
  if(!this.slab||this.slab.buffer!==buffer)this.slab=SharedTileSlab.attach(buffer,slotCount);
 }
 /** Only a worker that said it is ready gets work: one that never starts costs nothing. */
 add(port:MessagePort):void{
  const lane:Lane={port,busy:0};
  port.onmessage=(event:MessageEvent<DecodeReply>)=>{
   const reply=event.data;
   if(reply.id===0){if(reply.ready)this.lanes.push(lane);else{console.warn('Tile unpacking worker did not start',reply.error);port.close();}return;}
   const job=this.jobs.get(reply.id);if(!job)return;
   this.jobs.delete(reply.id);lane.busy--;
   if(reply.error){if(job.sharedSlots&&this.slab)this.slab.freeAll(job.sharedSlots);job.resolve(null);return;}
   job.resolve(reply);
  };
  port.start();
 }
 run(packed:ArrayBuffer,lengths:number[]):Promise<DecodeReply|null>{
  const lane=this.lanes.reduce((a,b)=>b.busy<a.busy?b:a),id=++this.next;
  const sharedSlots=this.slab?this.slab.alloc(lengths.length):null;
  const out=sharedSlots?undefined:this.spare.pop();
  lane.busy++;
  return new Promise(resolve=>{
   this.jobs.set(id,{lane,sharedSlots:sharedSlots??undefined,resolve});
   if(sharedSlots){
    lane.port.postMessage({id,packed,lengths,sharedSlots} satisfies DecodeJob,[packed]);
   }else{
    lane.port.postMessage({id,packed,lengths,out} satisfies DecodeJob,out?[packed,out]:[packed]);
   }
  });
 }
 recycle(buffer:ArrayBuffer):void{if(this.spare.length<WINDOW/BATCH&&buffer.byteLength===BATCH*TILE)this.spare.push(buffer);}
 /** A worker died: what it was asked for is read the ordinary way. */
 lost():void{
  for(const lane of this.lanes)lane.port.close();
  this.lanes=[];
  for(const job of this.jobs.values()){if(job.sharedSlots&&this.slab)this.slab.freeAll(job.sharedSlots);job.resolve(null);}
  this.jobs.clear();
 }
 rest():void{this.spare=[];}
}

/**
 * Unpacks the tiles a frame is going to upload before their turn comes.
 *
 * The upload loop is ordered and single: unpacking inside it was most of the
 * wait after a zoom. `plan` takes the frame's tiles in order, `take` gives one
 * tile's pixels when they were read ahead, or null: then the caller unpacks it.
 * The frame does not keep to the plan exactly: whole branches turn out to be
 * kept already, and a styled group is drawn beyond the view. So `soon` gives
 * the exact tiles of what is drawn next, and a tile taken further on moves the
 * reading there.
 */
export class DecodeAhead {
 private front:number[]=[];
 private queue:number[]=[];
 private order=new Map<number,number>();
 private at=0;
 private entries=new Map<number,Entry>();
 private idle:ReturnType<typeof setTimeout>|undefined;
 constructor(private lanes:DecodeLanes,private read:(id:number)=>Uint8Array|null){}

 plan(ids:readonly number[]):void{
  const wanted=new Set(ids);
  for(const id of [...this.entries.keys()])if(!wanted.has(id))this.drop(id);
  this.queue=[...wanted];this.at=0;this.front=[];
  this.order=new Map(this.queue.map((id,i)=>[id,i]));
  this.pump();
 }
 soon(ids:readonly number[]):void{
  this.front=ids.filter(id=>!this.entries.has(id));
  let last=-1;for(const id of ids)last=Math.max(last,this.order.get(id)??-1);
  this.reached(last);
  this.pump();
 }
 /** The frame is here in the plan: what lies well before it was skipped. */
 private reached(at:number):void{
  if(at<this.at)return;
  this.at=at+1;
  for(const [id,entry] of this.entries)if(entry.done&&(this.order.get(id)??Infinity)<at-WINDOW)this.drop(id);
 }
 async take(id:number):Promise<{bytes:Uint8Array;release:()=>void}|null>{
  const entry=this.entries.get(id);
  if(!entry){
   const i=this.front.indexOf(id);if(i>=0)this.front.splice(i,1);
   // What waits in vain must not stop the reading ahead.
   if(this.entries.size>=WINDOW)for(const [old,e] of this.entries){if(e.done){this.drop(old);break;}}
   this.pump();return null;
  }
  const slot=entry.slot??await entry.wait;
  // Dropped (and perhaps given back) while it was on its way.
  if(this.entries.get(id)!==entry)return null;
  this.entries.delete(id);this.pump();
  if(!slot)return null;
  if(slot.sharedSlot!==undefined&&slot.slab){
   if(!slot.ok){this.free(slot);return null;}
   return{bytes:slot.slab.view(slot.sharedSlot),release:()=>this.free(slot)};
  }
  if(!slot.ok||!slot.batch?.buffer){this.free(slot);return null;}
  return{bytes:new Uint8Array(slot.batch.buffer,slot.index*TILE,TILE),release:()=>this.free(slot)};
 }
 private pump():void{
  clearTimeout(this.idle);this.idle=setTimeout(()=>this.clear(),IDLE_MS);
  if(!this.lanes.size)return;
  while(this.front.length?this.entries.size+BATCH<=2*WINDOW:this.at<this.queue.length&&this.entries.size+BATCH<=WINDOW){
   const ids:number[]=[],blocks:Uint8Array[]=[],exact=this.front.length>0;
   while(ids.length<BATCH&&(exact?this.front.length>0:this.at<this.queue.length)){
    const id=exact?this.front.shift()!:this.queue[this.at++]!;
    if(this.entries.has(id))continue;
    const block=this.read(id);
    if(block){ids.push(id);blocks.push(block);}
   }
   if(!ids.length)continue;
   const packed=new Uint8Array(blocks.reduce((n,b)=>n+b.length,0));
   let to=0;for(const b of blocks){packed.set(b,to);to+=b.length;}
   const slab=this.lanes.sharedSlab;
   const reply=this.lanes.run(packed.buffer,blocks.map(b=>b.length)).then(r=>{
    if(r?.sharedSlots&&slab){
     this.lanes.decoded+=ids.length;
     this.lanes.sharedDecoded+=ids.length;
     return{sharedSlots:r.sharedSlots,slab,ok:r.ok!};
    }
    if(!r?.out)return null;
    this.lanes.decoded+=ids.length;
    return{batch:{buffer:r.out,left:ids.length} as Batch,ok:r.ok!};
   });
   ids.forEach((id,index)=>{
    const entry:Entry={slot:null,done:false,wait:reply.then(r=>{
     const slot:Slot|null=r?(r.sharedSlots?{index,sharedSlot:r.sharedSlots[index]!,slab:r.slab,ok:r.ok[index]!}:{batch:r.batch,index,ok:r.ok[index]!}):null;
     entry.slot=slot;entry.done=true;
     if(this.entries.get(id)!==entry&&slot)this.free(slot);
     return slot;
    })};
    this.entries.set(id,entry);
   });
  }
 }
 private free(slot:Slot):void{
  if(slot.sharedSlot!==undefined&&slot.slab){
   slot.slab.free(slot.sharedSlot);
   slot.sharedSlot=undefined;
   return;
  }
  const batch=slot.batch;
  if(batch&&--batch.left===0&&batch.buffer){this.lanes.recycle(batch.buffer);batch.buffer=null;}
 }
 private drop(id:number):void{const e=this.entries.get(id);this.entries.delete(id);if(e?.done&&e.slot)this.free(e.slot);}
 clear():void{
  clearTimeout(this.idle);this.queue=[];this.at=0;this.front=[];this.order.clear();
  for(const id of [...this.entries.keys()])this.drop(id);
  this.lanes.rest();
 }
}
