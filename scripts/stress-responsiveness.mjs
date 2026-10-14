import {spawn} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
const label=process.argv[2]??'after',profile=mkdtempSync(join(tmpdir(),'lossy-responsive-'));
mkdirSync('.freebuff',{recursive:true});
const child=spawn(process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless=new','--no-first-run','--window-size=1440,1000','--remote-debugging-port=0',`--user-data-dir=${profile}`,'http://127.0.0.1:5173/'],{stdio:'ignore',windowsHide:true});
const pause=ms=>new Promise(r=>setTimeout(r,ms));let socket;
try{
 let port;for(let i=0;i<100;i++){try{port=Number(readFileSync(join(profile,'DevToolsActivePort'),'utf8').split('\n')[0])}catch{}if(port)break;await pause(100)}
 const pages=await(await fetch(`http://127.0.0.1:${port}/json`)).json();socket=new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl);await new Promise(r=>socket.addEventListener('open',r,{once:true}));
 let id=0;const pending=new Map();socket.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id)pending.get(m.id)?.(m)});
 const call=(method,params={})=>new Promise((resolve,reject)=>{const n=++id;const t=setTimeout(()=>{pending.delete(n);reject(Error(method+' timeout'))},60000);pending.set(n,m=>{clearTimeout(t);pending.delete(n);m.error?reject(Error(m.error.message)):resolve(m.result)});socket.send(JSON.stringify({id:n,method,params}))});
 const evaluate=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description);return r.result.value};
 await call('Runtime.enable');for(let i=0;i<100;i++){if(await evaluate('!!window.lossy'))break;await pause(100)}
 await pause(3000);
 await evaluate("lossy.trace.clear();lossy.trace.start();window.benchWarnings=[];window.addEventListener('lossy-perf-warning',e=>benchWarnings.push(String(e.detail)));window.heartbeat=[];window.lastBeat=performance.now();window.beatTimer=setInterval(()=>{const n=performance.now();heartbeat.push(n-lastBeat);lastBeat=n},50)");
 if(process.env.LOSSY_CPU_PROFILE){await call('Profiler.enable');await call('Profiler.start');}
 await evaluate("const input=document.createElement('input');input.type='file';input.id='stress-bench-file';input.hidden=true;document.body.append(input)");
 await call('DOM.enable');const dom=await call('DOM.getDocument'),input=await call('DOM.querySelector',{nodeId:dom.root.nodeId,selector:'#stress-bench-file'});
 await call('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[resolve('stress-output/lossy-stress-4096-layers-4096px-seed20261014.lossy')]});
 await evaluate("lossy.openProject(document.querySelector('#stress-bench-file').files[0])");
 if(await evaluate('lossy.store.layers.length')!==4096)throw Error('Stress document not loaded');
 console.log(label+': observing 15 seconds after open');await pause(15000);
 if(process.env.LOSSY_CPU_PROFILE){const cpu=await call('Profiler.stop');writeFileSync(`.freebuff/stress-${label}.cpuprofile`,JSON.stringify(cpu.profile));console.log('CPU profile saved');}
 else {
 for(const action of ['50%','Fit','50%']){await evaluate(`document.querySelectorAll('.docbar button').forEach(b=>{if(b.textContent===${JSON.stringify(action)})b.click()})`);await pause(750)}
 for(let i=0;i<3;i++){await evaluate("document.querySelector('#clean-canvas').dispatchEvent(new WheelEvent('wheel',{deltaY:220,bubbles:true,cancelable:true}))");await pause(750)}
 console.log(label+': observing 10 seconds after zoom/pan');await pause(10000);
 }
 const result=await evaluate("(()=>{lossy.trace.stop();clearInterval(beatTimer);return {trace:lossy.trace.dump(),heartbeat,layers:lossy.store.layers.length,previewPending:!!lossy.store.doc.preview,warnings:benchWarnings,status:document.querySelector('.status-msg').textContent}})()");
 writeFileSync(`.freebuff/stress-${label}-trace.json`,JSON.stringify(result.trace));
 const stats=xs=>{const sorted=xs.toSorted((a,b)=>a-b);return{count:xs.length,p50Ms:sorted[Math.ceil(xs.length*.5)-1]??0,p95Ms:sorted[Math.ceil(xs.length*.95)-1]??0,worstMs:sorted.at(-1)??0}};
 const views=result.trace.traceEvents.filter(e=>e.ph==='X'&&e.name==='compositeView');
 const report={label,layers:result.layers,previewPending:result.previewPending,warnings:result.warnings,status:result.status,heartbeat:stats(result.heartbeat),viewRender:stats(views.map(e=>e.dur/1000)),onePixelViews:views.filter(e=>e.args?.rect?.w===1&&e.args?.rect?.h===1).length,summary:await evaluate('lossy.trace.summary()')};
 writeFileSync(`.freebuff/stress-${label}-summary.json`,JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));await call('Browser.close');
}finally{socket?.close();child.kill()}
