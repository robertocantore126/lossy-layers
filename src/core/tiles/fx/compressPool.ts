import CompressionWorker from './compress.worker?worker&inline';
type CodecReply={bytes?:ArrayBuffer;buffers?:ArrayBuffer[];ms?:number};

/** A fixed number of jobs and pixel buffers in flight. Pool failures reject
 * the batch; the owner cancels every uncommitted ticket and resumes pump(). */
export class CompressionPool {
 readonly size:number;
 private lanes:{worker:Worker;pending:Map<number,{resolve:(r:CodecReply)=>void;reject:(e:Error)=>void}>}[]=[];
 private next=0;
 private disposed=false;
 private constructor(size:number){this.size=size;}
 static async create(size:number,url:string):Promise<CompressionPool>{
  const pool=new CompressionPool(Math.max(1,Math.min(8,Math.floor(size))));
  try{
   for(let i=0;i<pool.size;i++){
    const lane={worker:new CompressionWorker(),pending:new Map<number,{resolve:(r:CodecReply)=>void;reject:(e:Error)=>void}>()};
    lane.worker.onmessage=event=>{const p=lane.pending.get(event.data.id);if(!p)return;lane.pending.delete(event.data.id);event.data.error?p.reject(Error(event.data.error)):p.resolve(event.data);};
    lane.worker.onerror=event=>{for(const p of lane.pending.values())p.reject(Error(event.message));lane.pending.clear();};
    pool.lanes.push(lane);
   }
   await Promise.all(pool.lanes.map((_,i)=>pool.call(i,{url})));return pool;
  }catch(error){pool.dispose();throw error;}
 }
 private call(laneIndex:number,message:{url?:string;bytes?:ArrayBuffer;batch?:ArrayBuffer[]}):Promise<CodecReply>{
  if(this.disposed)return Promise.reject(Error('Compression pool closed'));
  const lane=this.lanes[laneIndex]!,id=++this.next;
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{lane.pending.delete(id);reject(Error('Compression worker timed out'));},15000);
   lane.pending.set(id,{resolve:r=>{clearTimeout(timer);resolve(r);},reject:e=>{clearTimeout(timer);reject(e);}});
   try{lane.worker.postMessage({id,...message},message.batch??(message.bytes?[message.bytes]:[]));}catch(error){lane.pending.delete(id);clearTimeout(timer);reject(error);}
  });
 }
 async compressJobs(jobs:ArrayBuffer[]):Promise<{bytes:ArrayBuffer;ms:number}[]>{
  const size=Math.ceil(jobs.length/this.size),groups:ArrayBuffer[][]=[];
  for(let i=0;i<jobs.length;i+=size)groups.push(jobs.slice(i,i+size));
  const replies=await Promise.allSettled(groups.map((batch,index)=>this.call(index,{batch})));
  const out:{bytes:ArrayBuffer;ms:number}[]=[];
  for(let i=0;i<replies.length;i++){
   const reply=replies[i]!;
   if(reply.status==='rejected')throw reply.reason;
   if(reply.value.buffers?.length!==groups[i]!.length)throw Error('Compression batch lost a result');
   for(const bytes of reply.value.buffers)out.push({bytes,ms:(reply.value.ms??0)/reply.value.buffers.length});
  }
  return out;
 }
 dispose():void{this.disposed=true;for(const lane of this.lanes){for(const p of lane.pending.values())p.reject(Error('Compression pool closed'));lane.pending.clear();lane.worker.terminate();}this.lanes=[];}
}
