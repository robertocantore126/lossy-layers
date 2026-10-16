// Real hardware, one isolated CDP session; reports never go to Downloads.
import {spawn} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {profiler} from './profile.mjs';
const args=process.argv.slice(2),number=(key,def)=>Number(args.find(a=>a.startsWith('--'+key+'='))?.split('=')[1]??def),level=number('level',0);
const fixture=resolve(args.find(a=>!a.startsWith('--'))??'stress-output/lossy-stress-4096-layers-4096px-seed20261014.lossy');
if(!existsSync(fixture))throw Error('Fixture missing: '+fixture);
const browser=process.env.CHROME_PATH??['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if(!browser)throw Error('Set CHROME_PATH');
const profile=mkdtempSync(join(tmpdir(),'lossy-gpu-tile-')),pause=ms=>new Promise(r=>setTimeout(r,ms)),base=process.env.LOSSY_TEST_BASE_URL??'http://127.0.0.1:5173';
const child=spawn(browser,['--headless=new','--enable-unsafe-webgpu','--no-first-run','--no-default-browser-check','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore',windowsHide:true});
let socket;
try{
 let port;for(let i=0;i<100;i++){try{port=Number(readFileSync(join(profile,'DevToolsActivePort'),'utf8').split('\n')[0]);if(port)break;}catch{}await pause(100);}if(!port)throw Error('CDP did not start');
 const pages=await(await fetch(`http://127.0.0.1:${port}/json`)).json();socket=new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl);await new Promise((r,j)=>{socket.addEventListener('open',r,{once:true});socket.addEventListener('error',j,{once:true});});
 let id=0;const pending=new Map();socket.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id)pending.get(m.id)?.(m);});
 const call=(method,params={},sessionId)=>new Promise((r,j)=>{const n=++id,t=setTimeout(()=>{pending.delete(n);j(Error(method+' timeout'));},600000);pending.set(n,m=>{clearTimeout(t);pending.delete(n);m.error?j(Error(m.error.message)):r(m.result);});socket.send(JSON.stringify({id:n,method,params,...(sessionId?{sessionId}:{})}));});
 const evaluate=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value;};
 await call('Page.setDownloadBehavior',{behavior:'deny'});await call('Page.navigate',{url:base+'/scripts/bench/gpu-tile.html'});
 for(let i=0;i<200;i++){await pause(100);if(await evaluate('typeof window.runGpuTileBench')==='function')break;if(i===199)throw Error('Page did not load');}
 const dom=await call('DOM.getDocument'),input=await call('DOM.querySelector',{nodeId:dom.root.nodeId,selector:'#project'});await call('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[fixture]});
 const prof=profiler(socket,call,{workers:false});await prof.start();
 const data={recordedAt:new Date().toISOString(),fixture,...await evaluate(`runGpuTileBench(${JSON.stringify({level,x:number('x',Math.floor(8/2**level)),y:number('y',Math.floor(8/2**level)),cycles:number('cycles',0),graph:args.includes('--graph')||args.includes('--decision'),decision:args.includes('--decision')})})`),profile:await prof.stop()};
 mkdirSync(resolve('stress-output'),{recursive:true});const output=resolve('stress-output',`bench-gpu-tile-${new Date().toISOString().replace(/[:.]/g,'-')}.json`);writeFileSync(output,JSON.stringify(data,null,2)+'\n');console.log(JSON.stringify({...data,output}));await call('Browser.close');
}finally{socket?.close();child.kill();}
