// Start Vite first. Usage: node scripts/bench/compressed-drag.mjs [--styled] [--layer=px] [--layers=n] [--label=name]
// Reproduces the compressed-view drag: a synthetic 3000x3910 document, driven
// through the real app, timed the way the trace was. Prints one JSON line and
// writes the report and trace to stress-output/.
import {spawn} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
const args=process.argv.slice(2);
const label=args.find(a=>a.startsWith('--label='))?.slice(8)??'compressed-drag';
const styled=args.includes('--styled');
const layerSize=Number(args.find(a=>a.startsWith('--layer='))?.split('=')[1]??900);
const layerCount=Number(args.find(a=>a.startsWith('--layers='))?.split('=')[1]??39);
const browser=process.env.CHROME_PATH??['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if(!browser)throw Error('Set CHROME_PATH to Chromium.');
const base=process.env.LOSSY_TEST_BASE_URL??'http://localhost:5178',profile=mkdtempSync(join(tmpdir(),'lossy-compressed-bench-')),pause=ms=>new Promise(r=>setTimeout(r,ms));
const child=spawn(browser,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--window-size=1440,1000','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore',windowsHide:true});
let socket,call;
try{
 let port;for(let i=0;i<100;i++){try{port=Number(readFileSync(join(profile,'DevToolsActivePort'),'utf8').split('\n')[0]);if(port)break;}catch{}await pause(100);}
 if(!port)throw Error('Chrome CDP did not start.');
 const pages=await(await fetch(`http://127.0.0.1:${port}/json`)).json(),page=pages.find(p=>p.type==='page');
 socket=new WebSocket(page.webSocketDebuggerUrl);
 await new Promise((r,j)=>{socket.addEventListener('open',r,{once:true});socket.addEventListener('error',j,{once:true});});
 let id=0;const pending=new Map();
 socket.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id)pending.get(m.id)?.(m);});
 call=(method,params={},timeoutMs=120000)=>new Promise((r,j)=>{const n=++id,timer=setTimeout(()=>{pending.delete(n);j(Error(method+' timeout'));},timeoutMs);pending.set(n,m=>{clearTimeout(timer);pending.delete(n);m.error?j(Error(m.error.message)):r(m.result);});socket.send(JSON.stringify({id:n,method,params}));});
 const evaluate=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value;};
 await call('Page.setDownloadBehavior',{behavior:'deny'});await call('Runtime.enable');
 await call('Page.navigate',{url:base+'/'});
 for(let i=0;i<200;i++){await pause(100);try{if(await evaluate('!!window.lossy'))break;}catch{}if(i===199)throw Error('App did not load.');}
 await pause(1000);

 // A document shaped like the traced one: 3000x3910, layers of real pixels.
 const built=await evaluate(`(async()=>{
   const {newCanvas,markDirty}=await import('/src/core/canvas.ts');
   const styled=${styled};
   const {defaultEffect}=styled?await import('/src/effects/style.ts'):{};
   const s=lossy.store;
   s.newDocument(3000,3910,'#ffffff','#ffffff');
   s.doc.layers.length=0;
   for(let i=0;i<${layerCount};i++){
     const L=${layerSize},c=newCanvas(L,L),x=c.getContext('2d');
     x.fillStyle='hsl('+(i*37)+',65%,55%)';x.fillRect(0,0,L,L);
     x.fillStyle='rgba(0,0,0,.35)';
     for(let k=0;k<60;k++)x.fillRect((k*137)%(L-100),(k*211)%(L-100),90,90);
     markDirty(c);
     const l=s.makeLayer(c,'Layer '+(i+1));
     l.x=Math.round((i%8)*260);l.y=Math.round(Math.floor(i/8)*700);
     if(styled)l.styles={fillOpacity:1,effectsVisible:true,items:[Object.assign(defaultEffect('dropShadow'),{size:8,distance:6,opacity:.5})]};
     s.doc.layers.push(l);
   }
   s.doc.activeId=s.doc.layers.at(-1).id;
   lossy.crunchSettings.codecId='ladder';
   lossy.crunchSettings.passes=1;
   return {layers:s.doc.layers.length,w:s.doc.width,h:s.doc.height};
 })()`);

 const mode=await evaluate(`(()=>{
   const sel=[...document.querySelectorAll('select')].find(s=>[...s.options].some(o=>o.value==='compressed'));
   if(sel){sel.value='compressed';sel.dispatchEvent(new Event('change',{bubbles:true}));return 'select';}
   const b=[...document.querySelectorAll('button')].find(b=>(b.textContent??'').trim()==='Compressed');
   if(b){b.click();return 'button';}
   return 'none';
 })()`);
 await pause(2500);

 // What the compressed view pays per frame, and where.
 const micro=await evaluate(`(async()=>{
   const {Compositor,styleRenderTotal}=await import('/src/core/compositor.ts');
   const {newCanvas,resizeCanvas}=await import('/src/core/canvas.ts');
   const doc=lossy.store.doc,at=newCanvas(1,1),view={rect:{x:0,y:0,w:doc.width,h:doc.height},scale:360/doc.width};
   const fresh=()=>new Compositor(()=>lossy.store.pixelsVersion,()=>lossy.store.untargetedVersion);
   const one=c=>{const before=styleRenderTotal(),t0=performance.now();c.compositeView(doc,null,view,at,false);return {ms:+(performance.now()-t0).toFixed(1),fx:styleRenderTotal()-before};};
   const cold=fresh(),series=[];for(let i=0;i<4;i++){const s=one(cold);series.push(s);if(doc.layers[0])doc.layers[0].x+=15;}
   // Every getImageData the two frames make, with the code that asked for it.
   const P=CanvasRenderingContext2D.prototype,orig=P.getImageData,stacks=[];let n=0,bytes=0,ms=0;
   P.getImageData=function(...a){n++;bytes+=a[2]*a[3]*4;if(stacks.length<8)stacks.push(new Error().stack.split('\\n').slice(1,8).map(l=>l.trim().replace(/https?:\\/\\/[^ )]+/,'')).join(' | '));const t=performance.now();const r=orig.apply(this,a);ms+=performance.now()-t;return r;};
   try{const c=fresh();one(c);if(doc.layers[0])doc.layers[0].x+=15;one(c);}finally{P.getImageData=orig}
   const src=newCanvas(1200,1200),dst=newCanvas(1,1);resizeCanvas(dst,144,144);
   const dc=dst.getContext('2d');dc.imageSmoothingQuality='high';
   const t0=performance.now();for(let i=0;i<39;i++){dc.clearRect(0,0,144,144);dc.drawImage(src,0,0,1200,1200,0,0,144,144);}
   return {cold:series,downsample39:+(performance.now()-t0).toFixed(1),readbacks:{n,mp:+(bytes/1e6).toFixed(1),ms:+ms.toFixed(1),stacks}};
 })()`);

 const box=await evaluate("(()=>{const c=document.querySelector('#compressed-canvas');const r=c.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,canvas:[c.width,c.height]}})()");
 const cx=Math.min(Math.max(box.x+box.w/2,120),1200),cy=Math.min(Math.max(box.y+box.h/2,120),800);
 const mouse=(type,x,y)=>call('Input.dispatchMouseEvent',{type,x:Math.round(x),y:Math.round(y),button:'left',buttons:type==='mouseReleased'?0:1,clickCount:type==='mouseMoved'?0:1});
 await evaluate('lossy.selectTool("move")');await pause(500);
 await evaluate('lossy.trace.clear();lossy.trace.start()');
 const press=await evaluate('performance.now()');
 await mouse('mousePressed',cx,cy);
 for(let i=1;i<=24;i++){await mouse('mouseMoved',cx+220*i/24,cy+140*i/24);await pause(45);}
 const release=await evaluate('performance.now()');
 await mouse('mouseReleased',cx+220,cy+140);
 await pause(2500);
 const result=await evaluate("(()=>{lossy.trace.stop();return lossy.trace.dump()})()");
 const spans=result.traceEvents.filter(e=>e.ph==='X');
 const of=name=>spans.filter(e=>e.name===name).map(e=>e.dur/1000);
 const stat=xs=>{const s=xs.slice().sort((a,b)=>a-b);return {n:xs.length,p50:+(s[Math.ceil(s.length*.5)-1]??0).toFixed(1),p90:+(s[Math.ceil(s.length*.9)-1]??0).toFixed(1),max:+(s.at(-1)??0).toFixed(1),total:+xs.reduce((a,b)=>a+b,0).toFixed(0)};};
 const frames=spans.filter(e=>e.name==='frame'&&e.ts/1000>=press&&e.ts/1000<release).sort((a,b)=>a.ts-b.ts);
 const gaps=frames.slice(1).map((f,i)=>+((f.ts-frames[i].ts)/1000).toFixed(0));
 const report={label,styled,layerSize,layerCount,mode,built,micro,canvas:box.canvas,gestureMs:Math.round(release-press),
   frames:stat(of('frame')),composite:stat(of('composite')),compositeView:stat(of('compositeView')),encode:stat(of('encode')),readback:stat(of('getImageData')),
   frameGapsDuringGesture:gaps,spans:spans.length};
 mkdirSync(resolve('stress-output'),{recursive:true});const stamp=new Date().toISOString().replace(/[:.]/g,'-');
 writeFileSync(resolve('stress-output',`bench-compressed-${label}-${stamp}.json`),JSON.stringify(report,null,2)+'\n');
 writeFileSync(resolve('stress-output',`bench-compressed-${label}-${stamp}-trace.json`),JSON.stringify(result));
 console.log(JSON.stringify(report));await call('Browser.close');
}finally{socket?.close();child.kill();}
