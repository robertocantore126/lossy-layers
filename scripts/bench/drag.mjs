// Start Vite first. Usage: node scripts/bench/drag.mjs [fixture.lossy] [--label=name] [--nolift] [--perf=flag,-flag] [--profile] [--styled]
// Drives the real app: two layer drags, an eraser and a brush stroke on stress
// layers, then three strokes on a new top layer. Prints one JSON line and writes
// the report and trace to stress-output/ (never Downloads).
import {spawn} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {profiler} from './profile.mjs';
import {connect} from '../tauri/cdp.mjs';
const args=process.argv.slice(2),fixture=resolve(args.find(a=>!a.startsWith('--'))??'stress-output/lossy-stress-4096-layers-4096px-seed20261014.lossy');
if(!existsSync(fixture))throw Error('Fixture missing: '+fixture);
const label=args.find(a=>a.startsWith('--label='))?.slice(8)??'drag',noLift=args.includes('--nolift'),perf=args.find(a=>a.startsWith('--perf='))?.slice(7);
// A drop shadow on the layer each stroke paints: the session that looked slow
// (13:41) had effects on the active layer, which changes the frame's cost.
const styled=args.includes('--styled');
// --tauri measures the desktop window started separately (scripts/tauri/cdp.mjs)
// instead of launching Chrome: same scenario, same app, WebView2.
const tauri=args.includes('--tauri');
const browser=tauri?null:process.env.CHROME_PATH??['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if(!tauri&&!browser)throw Error('Set CHROME_PATH to Chromium.');
const base=process.env.LOSSY_TEST_BASE_URL??(tauri?'http://localhost:1420':'http://127.0.0.1:5173'),profile=mkdtempSync(join(tmpdir(),'lossy-drag-bench-')),pause=ms=>new Promise(r=>setTimeout(r,ms));
// GPU flags need the real adapter: SwiftShader hides real GPU bugs and timings.
const hardware=/(^|,)(gpuEngine|gpuCompose)(,|$)/.test(perf??'');
const child=tauri?null:spawn(browser,['--headless=new',...(hardware?['--enable-unsafe-webgpu']:['--disable-gpu']),'--no-first-run','--no-default-browser-check','--window-size=1440,1000','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore',windowsHide:true});
let socket, call;
try{
 if(tauri){({socket,call}=await connect());}
 else{
 let port;for(let i=0;i<100;i++){try{port=Number(readFileSync(join(profile,'DevToolsActivePort'),'utf8').split('\n')[0]);if(port)break;}catch{}await pause(100);}
 if(!port)throw Error('Chrome CDP did not start.');
 const pages=await(await fetch(`http://127.0.0.1:${port}/json`)).json();socket=new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl);
 await new Promise((r,j)=>{socket.addEventListener('open',r,{once:true});socket.addEventListener('error',j,{once:true});});
 let id=0;const pending=new Map();socket.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id)pending.get(m.id)?.(m);});
 call=(method,params={},sessionId)=>new Promise((r,j)=>{const n=++id,t=setTimeout(()=>{pending.delete(n);j(Error(method+' timeout'));},120000);pending.set(n,m=>{clearTimeout(t);pending.delete(n);m.error?j(Error(m.error.message)):r(m.result);});socket.send(JSON.stringify({id:n,method,params,...(sessionId?{sessionId}:{})}));});
 }
 const prof=args.includes('--profile')?profiler(socket,call):null;
 const evaluate=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value;};
// The window is already on the app: navigating reloads it, and a modified
// document opens the native "Leave site?" dialog, which CDP cannot close.
if(!tauri){await call('Page.setDownloadBehavior',{behavior:'deny'});await call('Runtime.enable');await call('Page.navigate',{url:base+'/'+(perf?'?perf='+encodeURIComponent(perf):'')});}
 for(let i=0;i<150;i++){await pause(100);try{if(await evaluate('!!window.lossy'))break;}catch{}if(i===149)throw Error('App did not load.');}
 await pause(1500);
 await evaluate("window.benchWarnings=[];window.addEventListener('lossy-perf-warning',e=>benchWarnings.push(String(e.detail)))");
 // In its own scope: a second run in the same window cannot redeclare `input`.
 await evaluate("(()=>{document.querySelector('#stress-bench-file')?.remove();const input=document.createElement('input');input.type='file';input.id='stress-bench-file';input.hidden=true;document.body.append(input)})()");
 await call('DOM.enable');const dom=await call('DOM.getDocument'),input=await call('DOM.querySelector',{nodeId:dom.root.nodeId,selector:'#stress-bench-file'});
 await call('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[fixture]});
 const openStart=Date.now();await evaluate("lossy.openProject(document.querySelector('#stress-bench-file').files[0])");
 const layers=await evaluate('lossy.store.layers.length');
 const settled=async()=>{const deadline=Date.now()+120000;while(Date.now()<deadline){if(await evaluate("document.querySelector('.status-msg').textContent==='View ready.'&&!document.querySelector('[aria-busy=true]')"))return;await pause(50);}throw Error('view did not settle: '+(await evaluate("document.querySelector('.status-msg').textContent")));};
 await settled();const openMs=Date.now()-openStart;
 if(noLift)await evaluate('lossy.compositor.liftLayers=()=>{}');
 // Exact: no lift left over and the worker view shows the frame asked for.
 // Exact is what the status bar calls View ready: the visible tiles are
 // current. Idle also waits for prefetch (ring, neighbouring levels).
 const until=async(what,test)=>{const deadline=Date.now()+120000;for(;;){if(await evaluate(test))return await evaluate('performance.now()');if(Date.now()>deadline)throw Error(what+' did not settle');await pause(10);}};
 // With gpuEngine the view is the engine's: exact when its frame is current.
 const exact=async(w,what)=>{w.settled=await until(what,'(()=>{const c=lossy.compositor,w=c.engineActive?c.engine:c.workerView;return !c.lift&&!!w&&w.current})()');w.idle=await until(what,'(()=>{const c=lossy.compositor,w=c.engineActive?c.engine:c.workerView;return !!w&&w.idle})()');};
 // The lifted layer is drawn only once the backdrop without it has arrived.
 // The engine has no lift: its first frame showing the change counts.
 const lifted=async w=>{if(w.lift!==undefined)return;const t=await evaluate(`(()=>{const c=lossy.compositor;if(c.engineActive)return c.engine.changePresentedAt>${w.press}?c.engine.changePresentedAt:null;return c.lift?.ready?performance.now():null})()`);if(t!==null)w.lift=t;};
 await prof?.start();
 await evaluate('lossy.trace.clear();lossy.trace.start()');const windows=[];
 const mouse=(type,x,y,mods=0)=>call('Input.dispatchMouseEvent',{type,x:Math.round(x),y:Math.round(y),button:'left',buttons:type==='mouseReleased'?0:1,clickCount:type==='mouseMoved'?0:1,modifiers:mods});
 const box=await evaluate("(()=>{const r=document.querySelector('#clean-canvas').getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height}})()");
 const cx=Math.min(Math.max(box.x+box.w/2,120),1300),cy=Math.min(Math.max(box.y+box.h/2,120),880);
 const pick=index=>`lossy.store.select(lossy.store.layers[${Math.min(index,layers-1)}].id);lossy.refresh(false)`;
 async function drag(index,dx,dy,steps){
   await evaluate(`lossy.selectTool('move');${pick(index)}`);await pause(1200);
   const w={kind:'drag',press:await evaluate('performance.now()')};await mouse('mousePressed',cx,cy,2);
   for(let i=1;i<=steps;i++){await mouse('mouseMoved',cx+dx*i/steps,cy+dy*i/steps,2);await lifted(w);await pause(45);}
   w.release=await evaluate('performance.now()');await mouse('mouseReleased',cx+dx,cy+dy,2);
   await exact(w,'drag');windows.push(w);await pause(1000);
 }
 await drag(22,240,150,26);
 await drag(2002,-200,180,26);
 for(const [tool,index] of [['eraser',22],['brush',2002]]){
   await evaluate(`lossy.selectTool('${tool}');${pick(index)}`);
   if(styled)await evaluate(`(async()=>{const {defaultEffect}=await import('/src/effects/style.ts');const l=lossy.store.layers[${index}];l.styles={fillOpacity:1,effectsVisible:true,items:[Object.assign(defaultEffect('dropShadow'),{size:6,distance:4,opacity:.5}),Object.assign(defaultEffect('outerGlow'),{size:4,opacity:.4})]};lossy.refresh(false)})()`);
   await pause(1200);
   const w={kind:tool,press:await evaluate('performance.now()')};await mouse('mousePressed',cx-150,cy-100);
   for(let i=1;i<=30;i++){await mouse('mouseMoved',cx-150+i*10,cy-100+Math.sin(i/4)*60);await lifted(w);await pause(45);}
   w.release=await evaluate('performance.now()');await mouse('mouseReleased',cx+150,cy-100);
   await exact(w,tool);windows.push(w);await pause(800);
 }
 await evaluate("lossy.store.addPaintLayer();lossy.selectTool('brush');lossy.refresh(false)");await settled();
 for(let i=0;i<3;i++){await evaluate(`(async()=>{await lossy.stroke({x0:400,y0:${300+i*40},x1:900,y1:${300+i*40},settleMs:32});lossy.refresh(false);await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame)})()`);await pause(1200);}
 await pause(2000);
 const result=await evaluate("(()=>{lossy.trace.stop();return {trace:lossy.trace.dump(),layers:lossy.store.layers.length,warnings:benchWarnings,status:document.querySelector('.status-msg').textContent,stats:lossy.compositor.workerView?.stats()??null,engine:lossy.compositor.engine?.stats()??null}})()");
 const cpu=await prof?.stop();
 const t=result.trace.traceEvents;
 const stat=xs=>{const s=xs.slice().sort((a,b)=>a-b);return {n:xs.length,p50:+(s[Math.ceil(s.length*.5)-1]??0).toFixed(1),p90:+(s[Math.ceil(s.length*.9)-1]??0).toFixed(1),max:+(s.at(-1)??0).toFixed(1),total:+xs.reduce((a,b)=>a+b,0).toFixed(0)};};
 const of=name=>t.filter(e=>e.ph==='X'&&e.name===name).map(e=>e.dur/1000),within=(e,a,b)=>e.ts/1000>=a&&e.ts/1000<b;
 const stats0=result.stats??{};
 const gestures=windows.map(w=>({kind:w.kind,frames:stat(t.filter(e=>e.ph==='X'&&e.name==='frame'&&within(e,w.press,w.release)).map(e=>e.dur/1000)),snapshots:t.filter(e=>e.name==='view snapshot'&&within(e,w.press,w.release)).length,pressToLiftMs:w.lift===undefined?null:Math.round(w.lift-w.press),releaseToExactMs:Math.round(w.settled-w.release),releaseToIdleMs:Math.round(w.idle-w.release)}));
 const mode=tauri?'tauri window'+(hardware?' (GPU flags)':' (default flags)'):hardware?'headless hardware GPU, real app':'headless CPU Canvas2D, real app';
 const report={label,perf:perf??null,recordedAt:new Date().toISOString(),mode,fixture,openMs,layers:result.layers,status:result.status,warnings:result.warnings,gestures,
   frames:stat(of('frame')),snapshots:stat(of('view snapshot')),compositeViewMain:stat(of('compositeView')),longTasks:stat(of('long task')),tilesRendered:stats0.tilesRendered??null,tileJobs:stats0.jobs??null,styleRenders:stats0.styleRenders??null,workers:stats0.poolWorkers??null,engine:result.engine,...(cpu?{profile:cpu}:{})};
 mkdirSync(resolve('stress-output'),{recursive:true});const stamp=new Date().toISOString().replace(/[:.]/g,'-');
 writeFileSync(resolve('stress-output',`bench-drag-${label}-${stamp}.json`),JSON.stringify(report,null,2)+'\n');
 writeFileSync(resolve('stress-output',`bench-drag-${label}-${stamp}-trace.json`),JSON.stringify(result.trace));
console.log(JSON.stringify(report));if(!tauri)await call('Browser.close');
}finally{socket?.close();child?.kill();}
