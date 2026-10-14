import {spawn} from 'node:child_process';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,writeFileSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
const base=process.env.LOSSY_TEST_BASE_URL??'http://127.0.0.1:5173';
const output=resolve(process.argv[2]??'stress-output');mkdirSync(output,{recursive:true});
const filename='lossy-stress-4096-layers-4096px-seed20261014.lossy',path=join(output,filename);
if(existsSync(path))throw Error('Output already exists; choose another output folder');
const browser=process.env.CHROME_PATH??['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if(!browser)throw Error('Set CHROME_PATH');
const profile=mkdtempSync(join(tmpdir(),'lossy-stress-generator-'));
const child=spawn(browser,['--headless=new','--no-first-run','--remote-debugging-port=0',`--user-data-dir=${profile}`,`${base}/scripts/make-stress-project.html`],{stdio:'ignore',windowsHide:true});
const pause=ms=>new Promise(r=>setTimeout(r,ms));let socket;
try{
 let port;for(let i=0;i<100;i++){try{port=Number(readFileSync(join(profile,'DevToolsActivePort'),'utf8').split('\n')[0])}catch{}if(port)break;await pause(100)}
 const pages=await(await fetch(`http://127.0.0.1:${port}/json`)).json();socket=new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl);await new Promise(r=>socket.addEventListener('open',r,{once:true}));
 let id=0;const pending=new Map();socket.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id)pending.get(m.id)?.(m)});
 const call=(method,params={})=>new Promise((resolve,reject)=>{const n=++id;const t=setTimeout(()=>reject(Error(method+' timeout')),180000);pending.set(n,m=>{clearTimeout(t);pending.delete(n);m.error?reject(Error(m.error.message)):resolve(m.result)});socket.send(JSON.stringify({id:n,method,params}))});
 const evaluate=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value};
 await call('Runtime.enable');let report,last='';
 for(let i=0;i<1800;i++){
  const status=await evaluate("document.querySelector('#result')?.textContent??''");
  if(status.startsWith('FAIL'))throw Error(status);
  if(status.startsWith('DONE ')){report=JSON.parse(status.slice(5));break}
  if(status!==last){console.log(status);last=status}await pause(500);
 }
 if(!report)throw Error('Generator timed out');
 // Transfer in bounded chunks; never print the project data in tool output.
 const chunks=[];
 for(let at=0;at<report.bytes;at+=1048576){const b64=await evaluate(`(async()=>{const b=new Uint8Array(await stressBlob.slice(${at},${at+1048576}).arrayBuffer());let s='';for(let i=0;i<b.length;i+=8192)s+=String.fromCharCode(...b.subarray(i,i+8192));return btoa(s)})()`);chunks.push(Buffer.from(b64,'base64'))}
 writeFileSync(path,Buffer.concat(chunks),{flag:'wx'});
 if(statSync(path).size!==report.bytes)throw Error('Disk size mismatch');
 await call('DOM.enable');const dom=await call('DOM.getDocument');const input=await call('DOM.querySelector',{nodeId:dom.root.nodeId,selector:'#verify-file'});
 await call('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[path]});
 const verified=await evaluate("verifyStressFile(document.querySelector('#verify-file').files[0])");
 if(JSON.stringify(verified)!==JSON.stringify(report.counts))throw Error('Disk round trip mismatch');
 report.sha256=createHash('sha256').update(readFileSync(path)).digest('hex');report.output=path;report.diskValidation='PASS: full integrity check and metadata round trip from actual output file';
 writeFileSync(join(output,'stress-manifest.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
 await call('Browser.close');
}finally{socket?.close();child.kill()}
