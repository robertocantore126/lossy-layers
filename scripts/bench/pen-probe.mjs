// Pen-rate probe for the Tauri window (or any CDP page on the app).
//
// Opens the 4096-layer stress fixture, then two layer drags, an eraser and a
// brush stroke, each at a pen's rate (a move every 8 ms, sent without waiting,
// no evaluate per move) and at drag.mjs's 45 ms for comparison.
//
// It measures what the user sees, not how long `frame` ran:
// - latency: each engine job carries the inputs (coalesced pointer
//   timestamps) that arrived since the previous job was sent; it is on screen
//   at sentAt + round trip. `latencyOldest` is the oldest of those inputs.
// - fps on screen: engine frames shown during the gesture.
// - the engine's own per-phase timings (engine.log), per job.
// - long tasks through a PerformanceObserver, self-tested with a 120 ms block.
//
// Run the app first:
//   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223 (Tauri window on 1420)
// then, from the repo root:
//   node scripts/bench/pen-probe.mjs <label> [--notrace] [--profile] [--wprofile=drag-2002] [fixture.lossy]
//
// --gestures=L  instead of the standard set: comma list of drag-N, brush-N,
//               eraser-N (N a layer index; -1 the top layer), at 8 ms only.
//               A trailing `x` (brush-4092x) first stretches the layer over
//               the whole document, the case of a styled layer as large as
//               the picture.
// --notrace     leave lossy.trace off: its screen recorder (traceScreen) costs
//               20-43% of the main thread and makes the long tasks it reports.
//               Use it for every number that is compared before/after.
// --profile     CPU profile of the main thread (and .worker workers) during open.
// --wprofile=K  CPU profile of the main thread and every worker during gesture
//               K at 8 ms (one gesture per window: workers attach once).
// Start a fresh window per run: counters and caches carry over otherwise.
// Writes stress-output/pen-probe-<label>.json.
import {mkdirSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {connect, pause} from '../tauri/cdp.mjs';
import {profiler} from './profile.mjs';

const args = process.argv.slice(2);
const label = args.find(a => !a.startsWith('--') && !a.endsWith('.lossy')) ?? 'run';
const fixture = resolve(args.find(a => a.endsWith('.lossy')) ?? 'stress-output/lossy-stress-4096-layers-4096px-seed20261014.lossy');
const doProfile = args.includes('--profile'), noTrace = args.includes('--notrace');
const wkind = args.find(a => a.startsWith('--wprofile='))?.slice(11);
// --flags=a,-b,c=3: set for this run in localStorage, restored afterwards (the
// Tauri window's storage is the user's own app profile).
const flagArg = args.find(a => a.startsWith('--flags='))?.slice(8);

const s = await connect({timeoutMs: 120000});
const {call, evaluate, settled} = s;
const prof = doProfile ? profiler(s.socket, call) : null;
for (let i = 0; i < 300; i++) { await pause(100); try { if (await evaluate('!!window.lossy&&!!lossy.compositor')) break; } catch {} if (i === 299) throw Error('app did not load'); }
await pause(1500);
let savedFlags;
if (flagArg) {
  savedFlags = await evaluate("localStorage.getItem('lossy-layers.flags')");
  const set = Object.fromEntries(flagArg.split(',').map(t => t.includes('=') ? [t.split('=')[0], Number(t.split('=')[1])] : t.startsWith('-') ? [t.slice(1), false] : [t, true]));
  await evaluate(`localStorage.setItem('lossy-layers.flags', JSON.stringify({...JSON.parse(localStorage.getItem('lossy-layers.flags') ?? '{}'), ...${JSON.stringify(set)}}))`);
}
try {

// Open through a file input (a Blob): NOT the desktop's native-dialog route
// (LazyBytes over the loopback), so open times here are the browser path.
await evaluate("(()=>{document.querySelector('#probe-file')?.remove();const i=document.createElement('input');i.type='file';i.id='probe-file';i.hidden=true;document.body.append(i)})()");
let input;
// The COI reload at start-up can leave a stale DOM node: retry.
for (let i = 0; i < 20; i++) { try { await call('DOM.enable'); const dom = await call('DOM.getDocument'); input = await call('DOM.querySelector', {nodeId: dom.root.nodeId, selector: '#probe-file'}); if (input.nodeId) break; } catch {} await pause(250); }
await call('DOM.setFileInputFiles', {nodeId: input.nodeId, files: [fixture]});
if (!noTrace) await evaluate('lossy.trace.clear();lossy.trace.start()');
if (prof) await prof.start();
const t0 = Date.now();
await evaluate("lossy.openProject(document.querySelector('#probe-file').files[0])");
await settled(180000);
const openMs = Date.now() - t0;
const openProfile = prof ? await prof.stop(25) : null;
const openTrace = noTrace ? null : await evaluate("(()=>{lossy.trace.stop();const t=lossy.trace.dump().traceEvents.filter(e=>e.ph==='X');const by={};for(const e of t){(by[e.name]??=[]).push(e.dur/1000)}return {spans:Object.fromEntries(Object.entries(by).map(([k,v])=>[k,{n:v.length,total:Math.round(v.reduce((a,b)=>a+b,0)),max:Math.round(Math.max(...v))}]).sort((a,b)=>b[1].total-a[1].total).slice(0,25)),longTasks:t.filter(e=>e.name==='long task').map(e=>Math.round(e.dur/1000))}})()");
const layers = await evaluate('lossy.store.layers.length');

await evaluate(`(()=>{
  window.__in=[];window.__shown=[];window.__elog=[];window.__raf=[];window.__warn=[];window.__lt=[];window.__errs=[];
  {const e=console.error.bind(console);console.error=(...a)=>{__errs.push(a.map(String).join(' ').slice(0,300));e(...a)};}
  try{new PerformanceObserver(l=>{for(const e of l.getEntries())__lt.push(Math.round(e.duration))}).observe({type:"longtask"})}catch{}
  addEventListener('lossy-perf-warning',e=>__warn.push([Math.round(performance.now()),String(e.detail)]));
  addEventListener('pointermove',e=>{const c=e.getCoalescedEvents?.()??[];if(c.length)for(const x of c)__in.push(x.timeStamp);else __in.push(e.timeStamp)},{capture:true});
  const c=lossy.compositor,prev=c.onEngineFrame;c.onEngineFrame=(b,v)=>{if(b)__shown.push(performance.now());prev?.(b,v)};
  const tick=t=>{__raf.push(t);requestAnimationFrame(tick)};requestAnimationFrame(tick);
})()`);
await evaluate('setTimeout(()=>{const t=performance.now();while(performance.now()-t<120);},0)');
await pause(500);
const observerSelfTest = await evaluate('__lt.slice()');
if (!observerSelfTest.length) console.warn('PerformanceObserver(longtask) saw no 120 ms block: long-task counts below mean nothing.');
await evaluate('__lt.length=0');
// engine.log keeps 64 entries; every push is copied out as it happens.
const hookLog = "(()=>{const e=lossy.compositor.engine;if(!e)return false;const log=e.log;if(log.__probe)return true;log.__probe=true;log.push=function(x){__elog.push(x);return Array.prototype.push.call(this,x)};return true})()";

const box = await evaluate("(()=>{const r=document.querySelector('#clean-canvas').getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height}})()");
const cx = Math.min(Math.max(box.x + box.w / 2, 120), 1300), cy = Math.min(Math.max(box.y + box.h / 2, 120), 880);
const mouse = (type, x, y, mods = 0) => call('Input.dispatchMouseEvent', {type, x: Math.round(x), y: Math.round(y), button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: type === 'mouseMoved' ? 0 : 1, modifiers: mods});
// setTimeout on Windows rounds to ~15 ms: spin to the next send time instead.
const until = async t => { while (performance.now() < t) await new Promise(r => setImmediate(r)); };
const pick = index => `lossy.store.select(lossy.store.layers[${Math.min(index, layers - 1)}].id);lossy.refresh(false)`;
const stat = xs => { const v = xs.filter(Number.isFinite).sort((a, b) => a - b); const q = p => v.length ? +v[Math.min(v.length - 1, Math.ceil(v.length * p) - 1)].toFixed(1) : null; return {n: v.length, p50: q(.5), p90: q(.9), p99: q(.99), max: v.length ? +v.at(-1).toFixed(1) : null}; };

async function gesture(kind, tool, index, path, stepMs, mods) {
  await evaluate(`lossy.selectTool('${tool}');${pick(index)}`);
  await pause(1500); await settled(60000); await pause(300);
  await evaluate(hookLog);
  await evaluate('__in.length=0;__shown.length=0;__elog.length=0;__raf.length=0;__lt.length=0;' + (noTrace ? '' : 'lossy.trace.clear();lossy.trace.start()'));
  const wprof = wkind === kind && stepMs === 8 ? profiler(s.socket, call, {match: () => true}) : null;
  if (wprof) await wprof.start();
  const [x0, y0] = path(0);
  await mouse('mousePressed', x0, y0, mods);
  const sent = []; let t = performance.now();
  const steps = Math.round(2000 / stepMs);
  for (let i = 1; i <= steps; i++) { t += stepMs; await until(t); const [x, y] = path(i / steps); sent.push(mouse('mouseMoved', x, y, mods)); }
  await Promise.all(sent);
  const [x1, y1] = path(1);
  const release = await evaluate('performance.now()');
  await mouse('mouseReleased', x1, y1, mods);
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline && !(await evaluate('(()=>{const c=lossy.compositor,e=c.engine;return c.engineActive?!!e&&e.current&&!e.busy:true})()'))) await pause(10);
  const exactAt = await evaluate('performance.now()');
  // The view never settled: say what the engine client was doing.
  const stuck = Date.now() >= deadline ? await evaluate('(()=>{const c=lossy.compositor,e=c.engine;const s=e?.stats();return {engineActive:c.engineActive,current:e?.current,busy:e?.busy,available:e?.available,lastDeferred:s?.lastDeferred,log:s?.log?.slice(-4),wanted:!!e?.wanted,status:document.querySelector(".status-msg")?.textContent}})()') : null;
  await pause(600);
  const cpu = wprof ? await wprof.stop(30) : null;
  const d = await evaluate(`(()=>{${noTrace ? '' : 'lossy.trace.stop();'}const t=${noTrace ? '[]' : "lossy.trace.dump().traceEvents.filter(e=>e.ph==='X')"};const of=n=>t.filter(e=>e.name===n).map(e=>e.dur/1000);
    return {in:__in.slice(),shown:__shown.slice(),elog:__elog.slice(),raf:__raf.slice(),frame:of('frame'),compositeView:of('compositeView'),snapshot:of('engine snapshot'),route:lossy.compositor.viewRoute(),lt:__lt.slice()}})()`);
  const jobs = d.elog.filter(j => j.at <= release + 50), lat = {oldest: [], newest: []};
  for (let j = 0; j < jobs.length; j++) {
    const a0 = j ? jobs[j - 1].at : -Infinity, a1 = jobs[j].at, done = a1 + jobs[j].ms;
    const inc = d.in.filter(x => x > a0 && x <= a1); if (!inc.length) continue;
    lat.oldest.push(done - inc[0]); lat.newest.push(done - inc.at(-1));
  }
  const gaps = xs => xs.slice(1).map((x, i) => x - xs[i]);
  const shown = d.shown.filter(x => x <= release);
  const f = k => stat(jobs.map(j => j[k]));
  return {kind, stepMs, inputs: d.in.length, engineJobs: jobs.length, sceneJobs: jobs.filter(j => j.scene).length, drafts: jobs.filter(j => j.draft).length,
    presentedPerSec: +(shown.length / ((release - (d.in[0] ?? release)) / 1000)).toFixed(1),
    presentGap: stat(gaps(shown)), rafGap: stat(gaps(d.raf.filter(x => x <= release))),
    latencyOldest: stat(lat.oldest), latencyNewest: stat(lat.newest), releaseToExactMs: Math.round(exactAt - release),
    engine: {roundTrip: f('ms'), renderMs: f('renderMs'), queueMs: stat(jobs.map(j => j.ms - (j.renderMs ?? 0))), graphSceneMs: f('graphSceneMs'), nodeRenderMs: f('nodeRenderMs'), tileSceneMs: f('tileSceneMs'), supportsMs: f('supportsMs'), prepareBoxesMs: f('prepareBoxesMs'), drawLoopMs: f('drawLoopMs'), submitWaitMs: f('submitWaitMs'), nodes: f('nodes'), passes: f('passes'), layersSent: f('layers'), tilesSent: f('tiles'), px: jobs[0]?.px},
    main: {frame: stat(d.frame), compositeView: stat(d.compositeView), engineSnapshot: stat(d.snapshot), longTasks: d.lt},
    jobLog: jobs.map(j => [j.at, j.ms, +(j.renderMs ?? 0).toFixed(1), +(j.submitWaitMs ?? 0).toFixed(1), j.passes, j.rebuiltPx, j.rebuilt, j.scene ? 's' : '', j.overlay ? 'o' : '', j.draft ? 'd' : '', `ref${j.refused ?? 0} pre${j.prefixHits ?? 0}/${j.prefixBuilt ?? 0} mv${j.leafMoves ?? 0} pat${j.leafPatches ?? 0}`]),
    route: d.route, ...(stuck ? {stuck} : {}), ...(cpu ? {cpu} : {})};
}

const line = (dx, dy) => p => [cx + dx * p, cy + dy * p];
const wave = p => [cx - 150 + 300 * p, cy - 100 + Math.sin(p * 7.5) * 60];
// Layer 22: paint layer with inner shadow + gradient overlay + drop shadow, in a
// styled non-pass-through group inside a masked sector. Layer 2002: stroke +
// satin + pattern overlay + outer glow, in a plain group. Both ~100x140 px.
await gesture('warmup', 'move', 22, line(60, 40), 45, 2);
const results = [];
const custom = args.find(a => a.startsWith('--gestures='))?.slice(11).split(',').filter(Boolean);
for (const g of custom ?? []) {
  const m = /^(drag|brush|eraser)-(-?\d+)(x?)$/.exec(g); if (!m) throw Error('unknown gesture ' + g);
  const index = Number(m[2]) < 0 ? layers + Number(m[2]) : Number(m[2]);
  if (m[3]) await evaluate(`(()=>{const s=lossy.store,l=s.layers[${index}],w=l.surface?.width??l.canvas.width,h=l.surface?.height??l.canvas.height;if(l.__stretched)return;l.__stretched=true;l.scaleX=s.doc.width*1.05/w;l.scaleY=s.doc.height*1.05/h;l.x=-s.doc.width*.025;l.y=-s.doc.height*.025;lossy.refresh(false)})()`);
  const r = await gesture(g, m[1] === 'drag' ? 'move' : m[1], index, m[1] === 'drag' ? line(200, 120) : wave, 8, m[1] === 'drag' ? 2 : 0);
  r.layer = await evaluate(`(()=>{const l=lossy.store.layers[${index}];return {id:l.id,name:l.name,kind:l.kind,parent:l.parent,x:l.x,y:l.y,scaleX:l.scaleX,scaleY:l.scaleY,w:l.surface?.width??l.canvas.width,h:l.surface?.height??l.canvas.height,effects:(l.styles?.items??[]).map(e=>e.kind)}})()`);
  results.push(r);
}
for (const stepMs of custom ? [] : [8, 45]) {
  results.push(await gesture('drag-22', 'move', 22, line(240, 150), stepMs, 2));
  results.push(await gesture('drag-2002', 'move', 2002, line(-200, 180), stepMs, 2));
  results.push(await gesture('eraser-22', 'eraser', 22, wave, stepMs, 0));
  results.push(await gesture('brush-2002', 'brush', 2002, wave, stepMs, 0));
}
const warnings = await evaluate('__warn.slice()');
const consoleErrors = await evaluate('__errs.slice(0,50)');
const report = {label, recordedAt: new Date().toISOString(), fixture, layers, openMs, noTrace, warnings, consoleErrors, observerSelfTest, openTrace, ...(openProfile ? {openProfile} : {}), results};
mkdirSync(resolve('stress-output'), {recursive: true});
writeFileSync(resolve('stress-output', `pen-probe-${label}.json`), JSON.stringify(report, null, 1));
console.log(JSON.stringify({label, openMs, layers, warnings: warnings.length, consoleErrors: consoleErrors.length, results: results.map(r => ({k: r.kind, step: r.stepMs, fps: r.presentedPerSec, passes50: r.engine.passes?.p50, layer: r.layer, lat50: r.latencyOldest.p50, lat90: r.latencyOldest.p90, rt50: r.engine.roundTrip.p50, render50: r.engine.renderMs.p50, graph50: r.engine.graphSceneMs.p50, node50: r.engine.nodeRenderMs.p50, scene: r.sceneJobs + '/' + r.engineJobs, exact: r.releaseToExactMs, stuck: !!r.stuck, lt: r.main.longTasks.length}))}));
} finally {
  if (flagArg) await evaluate(savedFlags === null ? "localStorage.removeItem('lossy-layers.flags')" : `localStorage.setItem('lossy-layers.flags', ${JSON.stringify(savedFlags)})`).catch(e => console.error('could not restore flags', e));
}
s.close();
