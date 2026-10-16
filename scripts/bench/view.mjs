// Start Vite first. Usage: node scripts/bench/view.mjs [fixture.lossy] [--legacy] [--workers=N] [--gpu|--direct-gpu|--hardware|--engine] [--graph] [--visible-only] [--profile]
import {spawn} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
const args=process.argv.slice(2),fixture=resolve(args.find(a=>!a.startsWith('--'))??'stress-output/lossy-stress-4096-layers-4096px-seed20261014.lossy');
if(!existsSync(fixture))throw Error('Fixture missing: '+fixture);
const browser=process.env.CHROME_PATH??['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if(!browser)throw Error('Set CHROME_PATH to Chromium.');
const base=process.env.LOSSY_TEST_BASE_URL??'http://127.0.0.1:5173',profile=mkdtempSync(join(tmpdir(),'lossy-view-bench-')),pause=ms=>new Promise(r=>setTimeout(r,ms));
const hardware=args.includes('--gpu')||args.includes('--direct-gpu')||args.includes('--hardware')||args.includes('--engine');
const child=spawn(browser,['--headless=new',...(hardware?['--enable-unsafe-webgpu']:['--disable-gpu']),'--no-first-run','--no-default-browser-check','--window-size=1440,1000','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore',windowsHide:true});
let socket,call;
try{
 let port;for(let i=0;i<100;i++){try{port=Number(readFileSync(join(profile,'DevToolsActivePort'),'utf8').split('\n')[0]);if(port)break;}catch{}await pause(100);}
 if(!port)throw Error('Chrome CDP did not start.');
 const pages=await(await fetch(`http://127.0.0.1:${port}/json`)).json(),page=pages.find(p=>p.type==='page');
 socket=new WebSocket(page.webSocketDebuggerUrl);await new Promise((r,j)=>{socket.addEventListener('open',r,{once:true});socket.addEventListener('error',j,{once:true});});
 let serial=0;const pending=new Map(),workers=[];socket.addEventListener('message',event=>{const msg=JSON.parse(event.data);if(msg.id)pending.get(msg.id)?.(msg);else if(msg.method==='Target.attachedToTarget')void attached(msg.params);});
 call=(method,params={},timeoutMs=15000,sessionId)=>new Promise((r,j)=>{const id=++serial,timer=setTimeout(()=>{pending.delete(id);j(Error('CDP timeout '+method));},timeoutMs);pending.set(id,msg=>{clearTimeout(timer);pending.delete(id);msg.error?j(Error(method+': '+msg.error.message)):r(msg.result);});socket.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));});
 // --profile samples every view worker from its first instruction: the pool
 // creates lanes lazily, so each is held at start until its profiler runs.
 const profiling=args.includes('--profile');
 async function attached({sessionId,targetInfo}){try{if(targetInfo.type==='worker'&&targetInfo.url.includes('view.worker')){workers.push(sessionId);await call('Profiler.enable',{},15000,sessionId);await call('Profiler.setSamplingInterval',{interval:500},15000,sessionId);await call('Profiler.start',{},15000,sessionId);}}finally{await call('Runtime.runIfWaitingForDebugger',{},15000,sessionId).catch(()=>{});}}
 if(profiling)await call('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:true,flatten:true});
 await call('Page.setDownloadBehavior',{behavior:'deny'});await call('Page.navigate',{url:base+'/scripts/bench/view.html'});
 for(let i=0;i<200;i++){await pause(100);let state;try{state=await call('Runtime.evaluate',{expression:'typeof window.runViewBench',returnByValue:true});}catch(e){if(i===199)throw e;continue;}if(state.result.value==='function')break;if(i===199)throw Error('Benchmark page did not load.');}
 const dom=await call('DOM.getDocument'),input=await call('DOM.querySelector',{nodeId:dom.root.nodeId,selector:'#project'});
 await call('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[fixture]});
 const options={engine:args.includes('--engine'),gpu:args.includes('--gpu'),directGPU:args.includes('--direct-gpu'),graph:args.includes('--graph'),visibleOnly:args.includes('--visible-only'),profile:profiling,pyramid:!args.includes('--legacy'),workers:Number(args.find(a=>a.startsWith('--workers='))?.split('=')[1]??2)};
 const answer=await call('Runtime.evaluate',{expression:`window.runViewBench(${JSON.stringify(options)})`,awaitPromise:true,returnByValue:true},1000000);
 if(answer.exceptionDetails)throw Error(answer.exceptionDetails.exception?.description??answer.exceptionDetails.text);
 let hot;if(profiling){const self=new Map(),incl=new Map();let total=0;
  for(const sessionId of workers){let cpu;try{cpu=(await call('Profiler.stop',{},60000,sessionId)).profile;}catch{continue;}
   const byId=new Map(cpu.nodes.map(n=>[n.id,n])),parent=new Map(),dt=cpu.timeDeltas;for(const n of cpu.nodes)for(const c of n.children??[])parent.set(c,n.id);
   const name=n=>`${n.callFrame.functionName||'(anon)'} ${n.callFrame.url.split('/').pop().split('?')[0]}:${n.callFrame.lineNumber+1}`;
   cpu.samples.forEach((sid,i)=>{const ms=(dt[i+1]??dt[i]??0)/1000,leaf=byId.get(sid);if(leaf.callFrame.functionName==='(idle)')return;total+=ms;self.set(name(leaf),(self.get(name(leaf))??0)+ms);const seen=new Set();for(let n=sid;n!==undefined;n=parent.get(n)){const k=name(byId.get(n));if(!seen.has(k)){seen.add(k);incl.set(k,(incl.get(k)??0)+ms);}}});}
  const top=(m,n)=>[...m].sort((a,b)=>b[1]-a[1]).slice(0,n).map(([k,v])=>[k,Math.round(v)]);hot={workers:workers.length,busyMs:Math.round(total),self:top(self,30),inclusive:top(incl,45)};}
 const data={recordedAt:new Date().toISOString(),mode:options.engine?'headless hardware GPU engine worker (render graph, frames presented as bitmaps)':options.directGPU?'headless hardware GPU, whole viewport graph (component, not app integration)':options.gpu?'headless hardware GPU pyramid with CPU tile fallback':hardware?'headless CPU worker pyramid, hardware GPU enabled':'headless CPU Canvas2D',fixture,...answer.result.value,...(hot?{profile:hot}:{})};
 const path=resolve('stress-output',`bench-view-${new Date().toISOString().replace(/[:.]/g,'-')}.json`);mkdirSync(resolve('stress-output'),{recursive:true});writeFileSync(path,JSON.stringify(data,null,2)+'\n');
 console.log(JSON.stringify({...data,output:path}));await call('Browser.close');
}finally{socket?.close();child.kill();}
