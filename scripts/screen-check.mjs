// What really reaches the screen while a heavy document is dragged, zoomed, panned and
// its Layers panel scrolled: real mouse input, every frame the browser presents.
//
// The other checks take the engine's frames from a hook, and that hook turns the
// direct canvas off, so they passed while the app showed blank and squashed frames.
// This one looks at nothing but the screen, and always makes two drags in a row:
// the second starts from pictures the first one moved.
//
// Start the dev server first. Usage: node scripts/screen-check.mjs [file.lossy | made-up]
//   LOSSY_TEST_BASE_URL  default http://127.0.0.1:5173
//   LOSSY_TEST_PERF      flags for the app page, such as -gpuDirectCanvas
//   LOSSY_SCREEN_KEEP    a folder for the made-up document and the pictures of a step that failed
// Without a file it takes the 10,000-layer stress file when stress-output has it, and
// makes a document of 4,096 made-up layers when not. Small documents show little: at
// 1,536 layers the faults this was written for did not appear.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const browser = process.env.CHROME_PATH ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(existsSync);
if (!browser) throw new Error('Set CHROME_PATH to a Chromium browser executable.');
const base = process.env.LOSSY_TEST_BASE_URL ?? 'http://127.0.0.1:5173';
const perf = process.env.LOSSY_TEST_PERF ? `&perf=${encodeURIComponent(process.env.LOSSY_TEST_PERF)}` : '';
const keep = process.env.LOSSY_SCREEN_KEEP;
const pause = ms => new Promise(r => setTimeout(r, ms));

const profile = mkdtempSync(join(tmpdir(), 'lossy-screen-'));
const child = spawn(browser, ['--headless=new', '--enable-unsafe-webgpu', '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
  '--window-size=1920,1080', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore', windowsHide: true });
const sockets = [], failures = [];
let port;

async function tab(url) {
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl); sockets.push(ws);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const wait = new Map(), t = { errors: new Set(), frames: null };
  t.call = (method, params = {}) => new Promise((r, j) => { const n = ++id; wait.set(n, { r, j }); ws.send(JSON.stringify({ id: n, method, params })); });
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id) { const w = wait.get(m.id); wait.delete(m.id); m.error ? w.j(new Error(m.error.message)) : w.r(m.result); return; }
    if (m.method === 'Page.screencastFrame') { void t.call('Page.screencastFrameAck', { sessionId: m.params.sessionId }).catch(() => {}); t.frames?.push(m.params.data); }
    else if (m.method === 'Runtime.exceptionThrown') t.errors.add(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    else if (m.method === 'Log.entryAdded' && /WGSL|WebGPU|destroyed|invalid due to|\[Buffer|\[Texture/i.test(m.params.entry.text)) t.errors.add(m.params.entry.text);
  };
  t.ev = async expression => {
    const r = await t.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  t.until = async (expression, ms) => { const at = Date.now(); while (Date.now() - at < ms) { try { const v = await t.ev(expression); if (v) return v; } catch { /* The page is still loading. */ } await pause(100); } return null; };
  t.id = target.id;
  await t.call('Runtime.enable'); await t.call('Log.enable'); await t.call('Page.enable'); await t.call('DOM.enable');
  if (url) await t.call('Page.navigate', { url });
  return t;
}
const check = (ok, text) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${text}`); if (!ok) failures.push(text); return ok; };

/** Makes the document in a page of its own and writes it to a file. */
async function makeDocument() {
  const g = await tab(`${base}/scripts/make-stress-project.html?sectors=32`);
  const done = await g.until("(t=>/^(DONE|FAIL)/.test(t)?t:'')(document.querySelector('#result')?.textContent??'')", 90_000);
  if (!done?.startsWith('DONE')) throw new Error(`The test document was not made: ${done}`);
  const bytes = JSON.parse(done.slice(5)).bytes, chunks = [];
  for (let at = 0; at < bytes; at += 1 << 20) chunks.push(Buffer.from(await g.ev(`(async()=>{const b=new Uint8Array(await stressBlob.slice(${at},${at + (1 << 20)}).arrayBuffer());let s='';for(let i=0;i<b.length;i+=8192)s+=String.fromCharCode(...b.subarray(i,i+8192));return btoa(s)})()`), 'base64'));
  const file = join(profile, 'made-up.lossy'); writeFileSync(file, Buffer.concat(chunks));
  if (keep) { mkdirSync(keep, { recursive: true }); writeFileSync(join(keep, 'made-up.lossy'), Buffer.concat(chunks)); }
  await fetch(`http://127.0.0.1:${port}/json/close/${g.id}`);
  return file;
}

/** Runs in a blank tab: how far apart pictures are, over the part of the screen that shows the document. */
const COMPARE = `window.load=async(b64,type,a)=>{const b=await createImageBitmap(await(await fetch('data:'+type+';base64,'+b64)).blob());const w=a.w>>1,h=a.h>>1,c=new OffscreenCanvas(w,h),g=c.getContext('2d',{willReadFrequently:true});g.drawImage(b,a.x,a.y,a.w,a.h,0,0,w,h);return g.getImageData(0,0,w,h).data};
window.apart=(p,q)=>{let n=0;for(let i=0;i<p.length;i+=4)if(Math.max(Math.abs(p[i]-q[i]),Math.abs(p[i+1]-q[i+1]),Math.abs(p[i+2]-q[i+2]))>28)n++;return n*400/p.length};
/* Empty: blocks of 8 x 8 without any detail, as the bare page or a missing part shows. */
window.empty=(p,w)=>{const h=p.length/4/w;let n=0,all=0;for(let y=0;y+8<=h;y+=8)for(let x=0;x+8<=w;x+=8){all++;const at=(y*w+x)*4;let flat=true;for(let j=0;j<8&&flat;j++)for(let i=0;i<8;i++){const k=((y+j)*w+x+i)*4;if(Math.abs(p[k]-p[at])+Math.abs(p[k+1]-p[at+1])+Math.abs(p[k+2]-p[at+2])>9){flat=false;break}}if(flat)n++}return n*100/all};
/* Misplaced: spots more than two blocks wide whose average colour differs. Softness and a thin line do not count, a layer at its old place does. */
window.misplaced=(p,q,w)=>{const h=p.length/4/w,W=w>>2,H=h>>2,wrong=new Uint8Array(W*H);for(let y=0;y<H;y++)for(let x=0;x<W;x++){let a=0,b=0,c=0;for(let j=0;j<4;j++)for(let i=0;i<4;i++){const k=((y*4+j)*w+x*4+i)*4;a+=p[k]-q[k];b+=p[k+1]-q[k+1];c+=p[k+2]-q[k+2]}if(Math.max(Math.abs(a),Math.abs(b),Math.abs(c))>16*16)wrong[y*W+x]=1}
let n=0;for(let y=1;y<H-1;y++)for(let x=1;x<W-1;x++){const i=y*W+x;if(wrong[i]&&wrong[i-1]&&wrong[i+1]&&wrong[i-W]&&wrong[i+W])n++}return n*100/(W*H)}`;

let app, eye, area;
const shot = async () => (await app.call('Page.captureScreenshot', { format: 'png' })).data;
const settle = async ms => { const at = Date.now(); await pause(200); const ok = await app.until('lossy.compositor.viewSettled(lossy.store.doc)', ms); await pause(250); return ok ? Date.now() - at : null; };
const mouse = (type, x, y, held = false) => app.call('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !held ? 'none' : 'left', buttons: held || type === 'mousePressed' ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1 });
const wheel = (x, y, deltaX, deltaY, modifiers = 0) => app.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY, modifiers });
const apart = (a, b) => eye.ev(`(async()=>apart(await load(${JSON.stringify(a)},'image/png',${JSON.stringify(area)}),await load(${JSON.stringify(b)},'image/png',${JSON.stringify(area)})))()`);
async function recorded(work) {
  app.frames = []; await app.call('Page.startScreencast', { format: 'jpeg', quality: 80, everyNthFrame: 1 });
  try { await work(); } finally { await app.call('Page.stopScreencast'); }
  const frames = app.frames; app.frames = null; return frames;
}
/** Every presented frame against the pictures before and after: none emptier than both, none going away from the end once near it. */
async function judge(name, frames, before, after, still = true) {
  await eye.ev(`(async()=>{window.A=${JSON.stringify(area)};window.B=await load(${JSON.stringify(before)},'image/png',A);window.E=await load(${JSON.stringify(after)},'image/png',A);window.near=1e9;window.rows=[]})()`);
  for (const f of frames) await eye.ev(`(async()=>{const p=await load(${JSON.stringify(f)},'image/jpeg',A);rows.push([empty(p,A.w>>1),apart(p,E)])})()`);
  const { rows, limit } = await eye.ev(`({rows,limit:Math.max(empty(B,A.w>>1),empty(E,A.w>>1))})`);
  let near = Infinity, back = 0, hollow = 0, worst = 0;
  rows.forEach(([e, d], i) => { if (e - limit > hollow) { hollow = e - limit; worst = i; } if (d - near > back) { back = d - near; worst = i; } near = Math.min(near, d); });
  const ok = check(frames.length > 3 && hollow < 6 && (!still || back < 12), `${name}: ${frames.length} presented frames, emptiest +${hollow.toFixed(1)} %, back from the final picture ${back.toFixed(1)} %`);
  if (!ok && keep) { mkdirSync(keep, { recursive: true }); const at = join(keep, name.replace(/\W+/g, '-')); writeFileSync(`${at}-before.png`, Buffer.from(before, 'base64')); writeFileSync(`${at}-after.png`, Buffer.from(after, 'base64')); writeFileSync(`${at}-worst.jpg`, Buffer.from(frames[worst], 'base64')); }
}
const misplaced = (a, b) => eye.ev(`(async()=>{const A=${JSON.stringify(area)};return misplaced(await load(${JSON.stringify(a)},'image/png',A),await load(${JSON.stringify(b)},'image/png',A),A.w>>1)})()`);
/** Percent of the view. Not zero: a group's gradient spans the part of it on the canvas, so it shifts a little when a group
 * dragged over the edge is let go, and the first frame after a zoom may lack a small effect. Up to 0.6 % between them;
 * layers left at their old place were 3 to 10 % in the made-up document and 9 % in the 10,000-layer one. */
const MISPLACED = 1;
/** Zooms by so many notches: what shows at once may be soft, but nothing in it may stand where it no longer is. */
async function zoomed(name, notches) {
  const x = Math.round(area.x + area.w / 2), y = Math.round(area.y + area.h / 2);
  for (let i = 0; i < Math.abs(notches); i++) { await wheel(x, y, 0, notches > 0 ? -100 : 100, 2); await pause(60); }
  await pause(200); const first = await shot(), took = await settle(12_000), last = await shot(), wrong = await misplaced(first, last);
  check(took !== null, `${name}: the picture settles (${took} ms)`);
  if (!check(wrong < MISPLACED, `${name}: nothing shows at an old place (${wrong.toFixed(2)} % of the view)`) && keep) { mkdirSync(keep, { recursive: true }); const at = join(keep, name.replace(/\W+/g, '-')); writeFileSync(`${at}-first.png`, Buffer.from(first, 'base64')); writeFileSync(`${at}-last.png`, Buffer.from(last, 'base64')); }
}
/** `stretch`: by the top left corner of the selection's box, wider than high, instead of moving it. */
async function drag(name, count, dx, dy, stretch = false) {
  await app.ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'v',code:'KeyV',bubbles:true}))`);
  // Whole top-level groups under the view, and a point where the topmost layer belongs to them: a press elsewhere selects another.
  const at = await app.ev(`(async()=>{const m=await import('/src/tools/move.ts'),S=lossy.store,L=S.layers,byId=new Map(L.map(l=>[l.id,l])),v=lossy.compositor.engine.shown.view.rect;
    const top=l=>{while(l.parent!=null)l=byId.get(l.parent);return l};const ids=[];
    for(let j=1;j<8&&ids.length<${count};j++)for(let i=1;i<12&&ids.length<${count};i++){for(const t of m.layersAt({store:S},{x:v.x+v.w*((i*5)%12)/12,y:v.y+v.h*((j*3)%8)/8}).slice(0,12)){const g=top(t).id;if(ids.length<${count}&&!ids.includes(g))ids.push(g)}}
    if(!ids.length)return null;const tool=lossy.tools.find(t=>t.id==='move');tool.autoSelectGroup=true;S.select(ids[0]);for(const id of ids.slice(1))S.toggleSelected(id);
    window.dragged=L.filter(l=>l.kind!=='group'&&ids.includes(top(l).id)).map(l=>l.id);window.places=()=>JSON.stringify(dragged.map(id=>{const l=lossy.store.layers.find(x=>x.id===id);return [l.x,l.y,l.scaleX]}));
    const C=[];for(let j=2;j<22;j++)for(let i=3;i<37;i++)C.push([v.x+v.w*(i+.5)/40,v.y+v.h*(j+.5)/24]);C.sort((a,b)=>Math.hypot(a[0]-v.x-v.w/2,a[1]-v.y-v.h/2)-Math.hypot(b[0]-v.x-v.w/2,b[1]-v.y-v.h/2));
    const c=document.querySelector('#clean-canvas').getBoundingClientRect(),k=c.width/lossy.compositor.engine.shown.view.rect.w,view=lossy.compositor.engine.shown.view.rect,shown=[...document.querySelectorAll('#engine-canvas,#engine-direct-canvas')].find(e=>e.style.visibility!=='hidden');if(!shown)return null;const e=shown.getBoundingClientRect();
    for(const [x,y] of C){const t=m.layerAt({store:S},{x,y});if(t&&dragged.includes(t.id))return {x:e.x+(x-view.x)*e.width/view.w,y:e.y+(y-view.y)*e.height/view.h,groups:ids.length,layers:dragged.length}}return null})()`);
  if (!check(!!at, `${name}: something to drag is in view`)) return;
  await settle(15_000);
  if (stretch) {
    const corner = await app.ev(`(()=>{const g=lossy.tools.find(t=>t.id==='move').guide().transform,v=lossy.compositor.engine.shown.view.rect,b=[...document.querySelectorAll('#engine-canvas,#engine-direct-canvas')].find(e=>e.style.visibility!=='hidden').getBoundingClientRect();return {x:b.x+(g.cx-g.width/2-v.x)*b.width/v.w,y:b.y+(g.cy-g.height/2-v.y)*b.height/v.h}})()`);
    if (!check(corner.x > area.x - 20 && corner.y > area.y - 20, `${name}: the corner of the selection is in view`)) return;
    Object.assign(at, corner);
  }
  const before = await shot(), places = await app.ev('places()'); let held, took;
  const frames = await recorded(async () => {
    await mouse('mouseMoved', at.x, at.y); await pause(50); await mouse('mousePressed', at.x, at.y);
    for (let i = 1; i <= 25; i++) { await mouse('mouseMoved', at.x + dx * i / 25, at.y + dy * i / 25, true); await pause(16); }
    await pause(1800); held = await shot();
    await mouse('mouseReleased', at.x + dx, at.y + dy); took = await settle(12_000);
  });
  const after = await shot();
  check(await app.ev('places()') !== places, `${name}: ${at.groups} groups (${at.layers} layers) moved`);
  check(took !== null, `${name}: the picture settles after the release (${took} ms)`);
  const wrong = await misplaced(held, after);
  if (!check(wrong < MISPLACED, `${name}: nothing shows at an old place while held (${wrong.toFixed(2)} % of the view)`) && keep) { mkdirSync(keep, { recursive: true }); const to = join(keep, name.replace(/\W+/g, '-')); writeFileSync(`${to}-first.png`, Buffer.from(held, 'base64')); writeFileSync(`${to}-last.png`, Buffer.from(after, 'base64')); }
  // The box and its size label change with the release: no comparing pixel by pixel.
  if (stretch) return;
  const d = await apart(held, after);
  if (!check(d < 1, `${name}: held still and released show the same picture (${d.toFixed(2)} % apart)`) && keep) { mkdirSync(keep, { recursive: true }); writeFileSync(join(keep, `${name.replace(/\W+/g, '-')}-held.png`), Buffer.from(held, 'base64')); writeFileSync(join(keep, `${name.replace(/\W+/g, '-')}-released.png`), Buffer.from(after, 'base64')); }
  await judge(name, frames, before, after);
}

try {
  for (let i = 0; i < 100 && !port; i++) { try { port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch { /* Not written yet. */ } await pause(100); }
  if (!port) throw new Error('Browser did not expose its CDP endpoint.');
  const stress = 'stress-output/lossy-stress-10000-layers-6000x3000.lossy';
  const file = process.argv[2] === 'made-up' ? await makeDocument() : process.argv[2] ? resolve(process.argv[2]) : existsSync(stress) ? resolve(stress) : await makeDocument();
  eye = await tab(); await eye.ev(COMPARE);
  app = await tab(`${base}/?noStart${perf}`); await app.call('Page.bringToFront');
  if (!await app.until('!!window.lossy', 20_000)) throw new Error('The app did not start.');
  await app.ev(`(()=>{const i=document.createElement('input');i.type='file';i.id='screen-check-file';document.body.append(i)})()`);
  const dom = await app.call('DOM.getDocument'), node = await app.call('DOM.querySelector', { nodeId: dom.root.nodeId, selector: '#screen-check-file' });
  await app.call('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [file] });
  const opened = Date.now();
  await app.ev(`(()=>{const i=document.querySelector('#screen-check-file'),d=new DataTransfer();d.items.add(i.files[0]);i.remove();document.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:d}))})()`);
  const open = await app.until('lossy.store.layers.length>50&&lossy.compositor.viewSettled(lossy.store.doc)', 30_000);
  check(!!open, `the document opens and settles (${await app.ev('lossy.store.layers.length')} layers, ${Date.now() - opened} ms)`);
  // The part of the window that shows the document and nothing else.
  area = await app.ev(`(()=>{let e=document.querySelector('#clean-canvas');while(e&&!/auto|scroll|hidden|clip/.test(getComputedStyle(e).overflow))e=e.parentElement;const b=(e??document.body).getBoundingClientRect(),x=Math.ceil(b.x)+24,y=Math.ceil(b.y)+24;return {x,y,w:Math.floor(b.right)-24-x,h:Math.floor(b.bottom)-24-y}})()`);
  const cx = Math.round(area.x + area.w / 2), cy = Math.round(area.y + area.h / 2);

  let before = await shot(), took, frames = await recorded(async () => { for (let i = 0; i < 6; i++) { await wheel(cx, cy, 0, -100, 2); await pause(60); } took = await settle(12_000); });
  check(took !== null, `zoom: the picture settles (${took} ms)`);
  await judge('zoom', frames, before, await shot());

  // Panned before anything is dragged: a drag leaves bare canvas behind, which is not a hole in the picture.
  const start = await shot();
  for (const [name, sign] of [['pan', 1], ['pan back', -1]]) {
    before = await shot();
    frames = await recorded(async () => { for (let i = 0; i < 16; i++) { await wheel(cx, cy, sign * 70, sign * 40); await pause(30); } took = await settle(12_000); });
    check(took !== null, `${name}: the picture settles (${took} ms)`);
    // The view moves through other parts of the picture: only holes count.
    await judge(name, frames, before, await shot(), false);
  }
  const returned = await apart(start, await shot());
  check(returned < 1, `panned away and back, the picture is the same (${returned.toFixed(2)} % apart)`);

  await drag('first drag', 12, -240, 130);
  await drag('second drag', 6, -650, -300);

  // Zooming out uncovers what was out of view during the drags; zooming in and out again
  // comes back to pictures kept from before them.
  await zoomed('zoom out after the drags', -3);
  await zoomed('further out', -5);
  await drag('stretching', 24, 130, 80, true);
  await drag('moving what was stretched', 24, 120, 70);
  await zoomed('zoom in after stretching', 4);
  await zoomed('zoom out again', -3);

  const list = await app.ev(`(()=>{const S=lossy.store;for(const l of S.layers){if(l.kind==='group')l.collapsed=false;if(l.styles)l.fxCollapsed=false}S.emit('layers');const b=document.querySelector('.layer-list').getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()`);
  await pause(1200); await app.ev("document.querySelector('.layer-list').scrollTop=2000"); await pause(300);
  const rows = `(()=>{const L=document.querySelector('.layer-list'),y=L.getBoundingClientRect().y;return {top:L.scrollTop,rows:[...L.querySelectorAll('.layer')].map(e=>[e.dataset.id??e.textContent,Math.round(e.getBoundingClientRect().y-y)])}})()`;
  let was = await app.ev(rows), off = 0, seen = 0;
  for (let i = 0; i < 20; i++) {
    await wheel(list.x, list.y, 0, 120); await pause(150);
    const now = await app.ev(rows), old = new Map(was.rows), moved = now.top - was.top;
    for (const [id, y] of now.rows) if (old.has(id)) { seen++; off = Math.max(off, Math.abs(old.get(id) - y - moved)); }
    was = now;
  }
  check(seen > 100 && off <= 2, `Layers panel with effects unfolded: rows follow the wheel (off by ${off} px at most, ${seen} rows compared)`);

  const end = await app.ev(`(()=>{const e=lossy.compositor.engine;return {route:lossy.compositor.route,why:lossy.compositor.engineWhy,recoveries:e.stats().recoveries}})()`);
  check(end.route === 'engine' && !end.recoveries, `the GPU drew it all (${JSON.stringify(end)})`);
  check(!app.errors.size, `no GPU or page errors${app.errors.size ? ':\n' + [...app.errors].slice(0, 6).join('\n') : ''}`);
  console.log(failures.length ? `FAIL ${failures.length} checks` : 'ALL PASS');
} catch (error) {
  console.error('FAIL', error); failures.push(String(error));
} finally {
  for (const s of sockets) s.close();
  child.kill();
  await new Promise(r => child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', r));
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (error) { console.error(`profile left at ${profile}: ${error.message}`); }
}
process.exit(failures.length ? 1 : 0);
