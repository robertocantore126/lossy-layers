import {spawn} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
const label=process.argv[2]??'after',profile=mkdtempSync(join(tmpdir(),'lossy-responsive-'));
mkdirSync('.freebuff',{recursive:true});
const child=spawn(process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless=new','--no-first-run','--window-size=1440,1000','--remote-debugging-port=0',`--user-data-dir=${profile}`,process.env.LOSSY_TEST_BASE_URL??'http://127.0.0.1:5173/'],{stdio:'ignore',windowsHide:true});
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
 if(process.env.LOSSY_STRESS_COMPRESSED)await evaluate("[...document.querySelectorAll('.docbar button')].find(b=>b.textContent==='Compressed').click()");
 const edits=[];
 let picking,panel;
 if(process.env.LOSSY_STRESS_PICK){
   await pause(15000);
   picking=await evaluate("(async()=>{const {layersAt}=await import('/src/tools/move.ts');const times=[];const hits=[];for(let i=0;i<12;i++){const p={x:300+(i%4)*1000,y:300+Math.floor(i/4)*1000};const start=performance.now();hits.push(layersAt({store:lossy.store},p).map(l=>l.id));times.push(performance.now()-start);await new Promise(r=>setTimeout(r,20));}return {times,hits}})()");
   writeFileSync(`.freebuff/stress-${label}-picking.json`,JSON.stringify(picking,null,2));console.log(JSON.stringify(picking));
 }else if(process.env.LOSSY_STRESS_PANEL){
   await pause(15000);
   panel=await evaluate("(async()=>{const rows=[...document.querySelectorAll('.layer[data-layer-id]')],times=[],visible=[];for(let i=0;i<12;i++){const id=Number(rows[Math.floor(i*(rows.length-1)/11)].dataset.layerId),start=performance.now();lossy.store.select(id);times.push(performance.now()-start);await new Promise(r=>setTimeout(r,60));const row=document.querySelector(`[data-layer-id=\"${id}\"]`),r=row.getBoundingClientRect(),b=document.querySelector('.layer-list').getBoundingClientRect();visible.push({id,visible:r.top>=b.top-1&&r.bottom<=b.bottom+1,rowTop:r.top,rowBottom:r.bottom,listTop:b.top,listBottom:b.bottom})}return {times,visible}})()");
   writeFileSync(`.freebuff/stress-${label}-panel.json`,JSON.stringify(panel,null,2));console.log(JSON.stringify(panel));
 }else if(process.env.LOSSY_STRESS_PAN){
   await pause(15000);
   await evaluate("lossy.trace.clear();lossy.trace.start();heartbeat=[]");
   for(let i=0;i<12;i++){
     await evaluate(`document.querySelector('#clean-canvas').dispatchEvent(new WheelEvent('wheel',{deltaY:${i<6?120:-120},bubbles:true,cancelable:true}))`);await pause(100);
   }
   await pause(1500);
 }else if(process.env.LOSSY_STRESS_EDIT){
   const settled=async()=>{const deadline=Date.now()+60000;while(Date.now()<deadline){if(await evaluate("document.querySelector('.status-msg').textContent==='View ready.'&&!document.querySelector('[aria-busy=true]')"))return;await pause(25)}throw Error('view did not settle within 60 seconds')};
   await settled();console.log(label+': initial view settled; editing');
   await evaluate("window.presented=0;window.addEventListener('lossy-view-progress',e=>{if(!e.detail.pending){presented++;window.lastPresented=performance.now()}});window.benchX=800;window.benchY=800;lossy.store.doc.activeId=null");
   if(process.env.LOSSY_STRESS_EDIT==='group')await evaluate("const byId=new Map(lossy.store.layers.map(l=>[l.id,l]));const layer=lossy.store.layers.find(l=>{if(l.kind!=='image'||!l.parent||l.styles)return false;let p=byId.get(l.parent);return !!p?.styles});if(!layer)throw Error('styled group target not found');lossy.store.doc.activeId=layer.id;benchX=layer.x+120;benchY=layer.y+70");
   await evaluate("lossy.store.addPaintLayer();lossy.selectTool('brush');lossy.refresh(false)");await settled();
   if(process.env.LOSSY_STRESS_EDIT==='blend'){
     await evaluate("lossy.store.layers.find(l=>l.id===lossy.store.doc.activeId).blend='multiply';const color=document.querySelector('input[type=color][aria-label=Colour]');if(!color)throw Error('Brush colour control missing');color.value='#18365a';color.dispatchEvent(new Event('input',{bubbles:true}));lossy.refresh(false)");await settled();
   }
   for(let i=0;i<Number(process.env.LOSSY_STRESS_COUNT??5);i++){
     await evaluate(`(async()=>{window.editStart=performance.now();window.previousPresented=presented;window.strokeResult=await lossy.stroke({x0:benchX,y0:benchY+${i*15},x1:benchX+200,y1:benchY+${i*15},settleMs:32});lossy.refresh(false);await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame)})()`);
     await settled();
     edits.push(await evaluate("(()=>{const c=document.querySelector('#clean-canvas'),p=strokeResult.pixel;const finalClean=[...c.getContext('2d').getImageData(Math.round(p.x/lossy.store.doc.width*c.width),Math.round(p.y/lossy.store.doc.height*c.height),1,1).data].join(',');return {displayMs:performance.now()-editStart,presented:presented-previousPresented,liveClean:strokeResult.during.clean!==strokeResult.before.clean,finalChanged:finalClean!==strokeResult.before.clean,finalClean,stroke:strokeResult}})()"));console.log(label+': edit '+(i+1)+' '+JSON.stringify(edits.at(-1)));
     if(!edits.at(-1).finalChanged)throw Error('Stroke did not change the sampled visible pixel');
   }
 }else{console.log(label+': observing 15 seconds after open');await pause(15000);}
 if(process.env.LOSSY_CPU_PROFILE){const cpu=await call('Profiler.stop');writeFileSync(`.freebuff/stress-${label}.cpuprofile`,JSON.stringify(cpu.profile));console.log('CPU profile saved');}
 else if(!process.env.LOSSY_STRESS_EDIT&&!process.env.LOSSY_STRESS_PICK&&!process.env.LOSSY_STRESS_PANEL&&!process.env.LOSSY_STRESS_PAN) {
 for(const action of ['50%','Fit','50%']){await evaluate(`document.querySelectorAll('.docbar button').forEach(b=>{if(b.textContent===${JSON.stringify(action)})b.click()})`);await pause(750)}
 for(let i=0;i<3;i++){await evaluate("document.querySelector('#clean-canvas').dispatchEvent(new WheelEvent('wheel',{deltaY:220,bubbles:true,cancelable:true}))");await pause(750)}
 console.log(label+': observing 10 seconds after zoom/pan');await pause(10000);
 }
 const result=await evaluate("(()=>{lossy.trace.stop();clearInterval(beatTimer);return {trace:lossy.trace.dump(),heartbeat,layers:lossy.store.layers.length,previewPending:!!lossy.store.doc.preview,warnings:benchWarnings,status:document.querySelector('.status-msg').textContent}})()");
 writeFileSync(`.freebuff/stress-${label}-trace.json`,JSON.stringify(result.trace));
 const stats=xs=>{const sorted=xs.toSorted((a,b)=>a-b);return{count:xs.length,p50Ms:sorted[Math.ceil(xs.length*.5)-1]??0,p95Ms:sorted[Math.ceil(xs.length*.95)-1]??0,worstMs:sorted.at(-1)??0}};
 const views=result.trace.traceEvents.filter(e=>e.ph==='X'&&e.name==='compositeView');
 const report={label,edits,layers:result.layers,previewPending:result.previewPending,warnings:result.warnings,status:result.status,heartbeat:stats(result.heartbeat),viewRender:stats(views.map(e=>e.dur/1000)),onePixelViews:views.filter(e=>e.args?.rect?.w===1&&e.args?.rect?.h===1).length,summary:await evaluate('lossy.trace.summary()')};
 writeFileSync(`.freebuff/stress-${label}-summary.json`,JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));await call('Browser.close');
}finally{socket?.close();child.kill()}
