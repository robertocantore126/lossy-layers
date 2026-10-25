// Diagnostic, NOT the app bootstrap: tests the hypothesis that simply making
// independent instances share memory is sufficient for parallel LZ4. Failure
// is recorded honestly; no store data is ever handed to this experiment.
import {readFileSync} from 'node:fs';
import {Worker} from 'node:worker_threads';
const module=new WebAssembly.Module(readFileSync(new URL('../../src/core/tiles/fx/fx_tiles.threads.wasm',import.meta.url)));
const memory=new WebAssembly.Memory({initial:64,maximum:32768,shared:true});
const fxio={fxio_log:()=>{},fxio_now_ms:()=>performance.now(),fxio_size:()=>0,fxio_flush:()=>0,fxio_read_at:()=>-1,fxio_write_at:()=>-1};
const owner=new WebAssembly.Instance(module,{env:{memory},fxio}).exports;
const length=262144,cap=length+4096,slots=[];
for(let j=0;j<4;j++){
 const src=owner.fx_alloc(length),dst=owner.fx_alloc(cap);
 const bytes=new Uint8Array(memory.buffer,src,length);let seed=j+1;
 for(let i=0;i<length;i++){seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;bytes[i]=seed&255;}
 slots.push({src,dst});
}
const serial=process.argv.includes('--serial');
const barriers=slots.map(()=>new Int32Array(new SharedArrayBuffer(4)));
const code=`const {parentPort,workerData:d}=require('node:worker_threads');
const fxio={fxio_log:()=>{},fxio_now_ms:()=>performance.now(),fxio_size:()=>0,fxio_flush:()=>0,fxio_read_at:()=>-1,fxio_write_at:()=>-1};
try{const api=new WebAssembly.Instance(d.module,{env:{memory:d.memory},fxio}).exports;parentPort.postMessage({ready:true});Atomics.wait(d.barrier,0,0);let n;for(let i=0;i<32;i++)n=api.fx_lz4_compress(d.src,d.length,d.dst,d.cap);parentPort.postMessage({n});}catch(error){parentPort.postMessage({error:String(error)});}`;
const workers=slots.map((slot,i)=>new Worker(code,{eval:true,workerData:{module,memory,barrier:barriers[i],...slot,length,cap}}));
const ready=[],results=[];
for(const worker of workers){ready.push(new Promise(resolve=>worker.once('message',resolve)));results.push(new Promise(resolve=>{worker.on('message',m=>{if(!m.ready)resolve(m);});worker.once('error',error=>resolve({error:String(error)}));worker.once('exit',code=>resolve({error:`worker exited before result (${code}); 10 s timeout guard`}));}));}
await Promise.all(ready);const start=performance.now();
const timeout=setTimeout(()=>{
 console.log(JSON.stringify({hypothesis:'independent instances sharing memory without stack/TLS bootstrap',ms:performance.now()-start,error:'parallel compression failed to finish within 10000 ms; process exits without publishing any tile'}));
 process.exit(2);
},10000);
for(let i=0;i<workers.length;i++){Atomics.store(barriers[i],0,1);Atomics.notify(barriers[i],0);if(serial)await results[i];}
const rows=await Promise.all(results);clearTimeout(timeout);
const read=owner.fx_alloc(length);
for(let i=0;i<rows.length;i++)if(rows[i].n>0){try{const n=owner.fx_lz4_decompress(slots[i].dst,rows[i].n,read,length);rows[i].exact=n===length&&new Uint8Array(memory.buffer,read,length).every((v,p)=>v===new Uint8Array(memory.buffer,slots[i].src,length)[p]);}catch(error){rows[i].error=String(error);}}
for(const w of workers)await w.terminate();
console.log(JSON.stringify({hypothesis:serial?'serial calls across shared instances':'independent instances sharing memory without stack/TLS bootstrap',ms:performance.now()-start,rows}));
process.exitCode=rows.every(row=>row.exact===true)?0:2;
