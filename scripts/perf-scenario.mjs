// Run the same few actions on the real app and report what each one costs.
//
// Start Vite first. Usage:
//   node scripts/perf-scenario.mjs [fixture.lossy] [--scenario=pan,brush,wand,object,export]
//                                 [--label=name] [--perf=flag,-flag] [--out=dir]
//
// The value here is not the number: it is that the number comes with an
// explanation. Each scenario is marked in the trace, so `perf-report.mjs` can
// say how long the pan took, how many frames it lost, which span was running
// when the page stalled and how many canvas pixels the tool allocated — with
// the same fixture and the same gesture every time, so a change can be compared
// with the run before it.
//
// Everything is written under stress-output/ (never Downloads).
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { summarize, writeReport } from './perf-report.mjs';

const DEFAULT_FIXTURE = 'stress-output/lossy-stress-4096-layers-4096px-seed20261014.lossy';
const ALL = ['pan', 'brush', 'wand', 'object', 'export'];
const args = process.argv.slice(2);
const value = (name) => {
  const inline = args.find((a) => a.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const at = args.indexOf(name);
  const next = at >= 0 ? args[at + 1] : undefined;
  return next && !next.startsWith('--') ? next : undefined;
};
/** The first token that is not a flag, and not the value of one. */
const TAKES_VALUE = new Set(['--label', '--perf', '--out', '--scenario']);
let positional;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a.startsWith('--')) { if (TAKES_VALUE.has(a)) i++; continue; }
  positional = a;
  break;
}
const fixture = resolve(positional ?? DEFAULT_FIXTURE);
if (!existsSync(fixture)) throw Error(`Fixture missing: ${fixture}\nGenerate one with node scripts/generate-stress-project.mjs`);
const wanted = (value('--scenario') ?? ALL.join(',')).split(',').map((s) => s.trim()).filter((s) => ALL.includes(s));
if (!wanted.length) throw Error(`--scenario takes any of: ${ALL.join(', ')}`);
const label = value('--label') ?? 'scenario';
const perf = value('--perf');
const outDir = resolve(value('--out') ?? 'stress-output');

const browser = process.env.CHROME_PATH ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(existsSync);
if (!browser) throw Error('Set CHROME_PATH to Chromium.');

const base = process.env.LOSSY_TEST_BASE_URL ?? 'http://127.0.0.1:5173';
const profile = mkdtempSync(join(tmpdir(), 'lossy-perf-'));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// A real adapter is needed for the GPU flags: SwiftShader hides real timings.
const hardware = /(^|,)(gpuEngine|gpuCompose)(,|$)/.test(perf ?? '');
const child = spawn(browser, [
  '--headless=new',
  ...(hardware ? ['--enable-unsafe-webgpu'] : ['--disable-gpu']),
  '--no-first-run', '--no-default-browser-check', '--window-size=1440,1000',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
  `--user-data-dir=${profile}`, 'about:blank',
], { stdio: 'ignore', windowsHide: true });

let socket;
try {
  let port;
  for (let i = 0; i < 100; i++) {
    try {
      port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
      if (port) break;
    } catch { /* not written yet */ }
    await pause(100);
  }
  if (!port) throw Error('Chrome CDP did not start.');
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  socket = new WebSocket(pages.find((p) => p.type === 'page').webSocketDebuggerUrl);
  await new Promise((r, j) => { socket.addEventListener('open', r, { once: true }); socket.addEventListener('error', j, { once: true }); });
  let id = 0;
  const pending = new Map();
  socket.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id) pending.get(m.id)?.(m);
  });
  const call = (method, params = {}) => new Promise((r, j) => {
    const n = ++id;
    const t = setTimeout(() => { pending.delete(n); j(Error(method + ' timeout')); }, 180000);
    pending.set(n, (m) => { clearTimeout(t); pending.delete(n); m.error ? j(Error(m.error.message)) : r(m.result); });
    socket.send(JSON.stringify({ id: n, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };

  await call('Page.setDownloadBehavior', { behavior: 'deny' });
  await call('Page.navigate', { url: base + '/' + (perf ? '?perf=' + encodeURIComponent(perf) : '') });
  for (let i = 0; i < 150; i++) {
    await pause(100);
    try { if (await evaluate('!!window.lossy')) break; } catch { /* still booting */ }
    if (i === 149) throw Error('App did not load.');
  }
  await pause(1200);

  // The fixture is opened before tracing starts: loading a 4096-layer project
  // would otherwise dominate every window and bury the scenarios.
  await evaluate("window.perfWarnings=[];window.addEventListener('lossy-perf-warning',e=>perfWarnings.push(String(e.detail)))");
  await evaluate("const input=document.createElement('input');input.type='file';input.id='perf-file';input.hidden=true;document.body.append(input)");
  await call('DOM.enable');
  const dom = await call('DOM.getDocument');
  const input = await call('DOM.querySelector', { nodeId: dom.root.nodeId, selector: '#perf-file' });
  await call('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [fixture] });
  await evaluate("lossy.openProject(document.querySelector('#perf-file').files[0])");
  const layers = await evaluate('lossy.store.layers.length');
  const doc = await evaluate('({w:lossy.store.doc.width,h:lossy.store.doc.height})');
  const settled = async () => {
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      if (await evaluate("document.querySelector('.status-msg').textContent==='View ready.'&&!document.querySelector('[aria-busy=true]')")) return;
      await pause(50);
    }
    throw Error('the view did not settle');
  };
  await settled();

  /** Two frames and a short pause: enough for the trailing frame to have run. */
  const quiet = () => evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(r,300))))');
  const mark = () => evaluate('lossy.trace.elapsedMs');
  /**
   * The middle of the document's canvas on screen.
   *
   * Recomputed before every scenario: zooming changes the canvas's size and
   * position, so a centre cached at the start points somewhere else after the
   * pan scenario has zoomed, and the presses would land beside the picture —
   * which reads as a tool that costs nothing.
   */
  let cx = 0, cy = 0;
  const centre = async () => {
    // Where the picture is, not where one particular canvas element is: zoomed
    // in, `#clean-canvas` can be positioned entirely off screen while a
    // screen-resolution canvas shows the same document. The largest canvas that
    // is visible in the viewport is the picture, whatever its id.
    // A candidate point is only usable if the canvas is what sits under it:
    // a hidden or covered canvas still has a rect, and a press there goes to
    // whatever is on top, which reads as a tool that costs nothing.
    const find = () => evaluate(`(()=>{
      const v=document.querySelector('.viewport').getBoundingClientRect();
      let best=null;
      for(const c of document.querySelectorAll('canvas')){
        const r=c.getBoundingClientRect();
        if(r.width<100||r.height<100) continue;
        const x=Math.round(Math.min(Math.max(v.x+20,r.x),Math.min(v.right-20,r.right)));
        const y=Math.round(Math.min(Math.max(v.y+20,r.y),Math.min(v.bottom-20,r.bottom)));
        if(document.elementFromPoint(x,y)!==c) continue;
        const w=Math.min(r.right,v.right)-Math.max(r.x,v.x);
        const h=Math.min(r.bottom,v.bottom)-Math.max(r.y,v.y);
        if(w<160||h<160) continue;
        const area=w*h;
        if(!best||area>best.area) best={x,y,area,id:c.id||'canvas'};
      }
      return best;
    })()`);
    let b = await find();
    if (!b) {
      // The picture was left off screen by an earlier scenario: zoom out until
      // it is back under the viewport, then look again.
      const v = await viewCentre();
      for (let i = 0; i < 4; i++) { await wheelAt(v.x, v.y, 120, 2); await pause(120); }
      b = await find();
    }
    if (!b) throw Error('no canvas accepts a press in the viewport: nothing could be measured');
    cx = b.x;
    cy = b.y;
  };
  const mouse = (type, x, y, modifiers = 0) => call('Input.dispatchMouseEvent', {
    type, x: Math.round(x), y: Math.round(y), button: 'left',
    buttons: type === 'mouseReleased' ? 0 : 1, clickCount: type === 'mouseMoved' ? 0 : 1, modifiers,
  });
  const wheelAt = (x, y, deltaY, modifiers = 0) => call('Input.dispatchMouseEvent', {
    type: 'mouseWheel', x, y, deltaX: 0, deltaY, modifiers,
  });
  const wheel = (deltaY, modifiers = 0) => wheelAt(cx, cy, deltaY, modifiers);
  /** The middle of the viewport, whatever the picture is doing. */
  const viewCentre = async () => {
    const r = await evaluate("(()=>{const b=document.querySelector('.viewport').getBoundingClientRect();return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2)}})()");
    return r;
  };

  const scenarios = {
    /**
     * Wheel pan, then ctrl+wheel zoom in and back out: the camera, the workers
     * and the tiles. The zoom is balanced on purpose — on a 4096 px document
     * six steps in leaves the view past the picture, where no canvas is under
     * the pointer and the next scenario would have nothing to press.
     */
    async pan() {
      await centre();
      for (let i = 0; i < 10; i++) { await wheel(90); await pause(16); }
      for (let i = 0; i < 10; i++) { await wheel(-90); await pause(16); }
      for (let i = 0; i < 2; i++) { await wheel(-120, 2); await pause(80); }
      for (let i = 0; i < 2; i++) { await wheel(120, 2); await pause(80); }
      await quiet();
    },
    /**
     * Two strokes on a new layer: the case where lag is felt, not measured.
     *
     * The new layer has to settle before the first press: on a 4096-layer
     * document the composite after `addPaintLayer` runs for a second or more,
     * and pointer events sent into that are queued behind it and land after the
     * window has closed — which reads as "the tool cost nothing".
     */
    async brush() {
      await evaluate("lossy.store.addPaintLayer();lossy.selectTool('brush');lossy.refresh(false)");
      await settled();
      await pause(800);
      await centre();
      for (let k = 0; k < 2; k++) {
        const y = cy + 40 * k;
        await mouse('mousePressed', cx - 150, y);
        for (let i = 1; i <= 24; i++) { await mouse('mouseMoved', cx - 150 + i * 12, y + Math.sin(i / 3) * 30); await pause(20); }
        await mouse('mouseReleased', cx + 138, y);
        await pause(800);
      }
      await quiet();
    },
    /** Three clicks: the paths that allocate document-sized canvases. */
    async wand() {
      await centre();
      await evaluate("lossy.selectTool('magic-wand')");
      await pause(400);
      for (const [dx, dy] of [[-140, -90], [90, 30], [0, 130]]) {
        await mouse('mousePressed', cx + dx, cy + dy);
        await mouse('mouseReleased', cx + dx, cy + dy);
        await pause(1200);
      }
      await quiet();
    },
    /** The object finder: model load, encode, inference. Skipped if it cannot load. */
    async object() {
      const status = await evaluate('lossy.segmenter.status');
      if (status !== 'ready') {
        const loaded = await Promise.race([
          evaluate('lossy.segmenter.load().then(()=>true).catch(e=>String(e))'),
          pause(20000).then(() => 'timeout'),
        ]);
        if (loaded !== true) return `skipped: the model did not load (${loaded})`;
      }
      await evaluate("lossy.selectTool('object-selection')");
      await pause(200);
      await centre();
      for (const [dx, dy] of [[-60, -40], [70, 50]]) {
        await mouse('mousePressed', cx + dx, cy + dy);
        await mouse('mouseReleased', cx + dx, cy + dy);
        await pause(1500);
      }
      await quiet();
      return null;
    },
    /** Export: the whole document through the encoder. */
    async export() {
      const clicked = await evaluate(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>/^Export JPEG/.test((b.textContent||'').trim()));if(!b)return false;b.click();return true})()`);
      if (!clicked) return 'skipped: export button not found';
      const deadline = Date.now() + 180000;
      let text = '';
      while (Date.now() < deadline) {
        text = await evaluate("document.querySelector('.status-msg').textContent");
        if (/Saved |Download started|Save cancelled|not available here|encoder returned nothing/.test(text ?? '')) break;
        await pause(100);
      }
      await quiet();
      return /cancelled|not available/.test(text ?? '') ? `encoded, then "${text}" (no save in headless)` : null;
    },
  };

  await evaluate('lossy.trace.clear();lossy.trace.start()');
  const windows = [];
  for (const name of wanted) {
    const startMs = await mark();
    const note = await scenarios[name]();
    const endMs = await mark();
    windows.push({ name, startMs: Math.round(startMs), endMs: Math.round(endMs), ...(note ? { note } : {}) });
    console.log(`${name}: ${Math.round(endMs - startMs)} ms${note ? ` — ${note}` : ''}`);
  }
  await evaluate(`lossy.trace.attach('scenarios',${JSON.stringify(windows)})`);
  const dump = await evaluate('(()=>{lossy.trace.stop();return lossy.trace.dump()})()');
  const warnings = await evaluate('perfWarnings');
  const gestures = dump.traceEvents.filter((e) => e.name === 'gesture');
  // A report full of zeros is worse than a failure: it says the tool is free.
  if (wanted.some((s) => s === 'brush' || s === 'wand') && !gestures.length) {
    throw Error('No gesture reached a tool: the pointer events missed the canvas. Nothing was measured.');
  }
  console.log(`gestures recorded: ${gestures.length} (${[...new Set(gestures.map((g) => g.args?.tool))].join(', ')})`);

  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tracePath = resolve(outDir, `perf-${label}-${stamp}-trace.json`);
  writeFileSync(tracePath, JSON.stringify(dump));
  const { report, path } = writeReport(dump, { label, out: outDir, source: tracePath });
  report.warnings = [...new Set([...(report.warnings ?? []), ...(warnings ?? [])])];
  writeFileSync(path, JSON.stringify(report, null, 2) + '\n');

  console.log(`\nfixture ${fixture}\ndocument ${doc.w}x${doc.h}, ${layers} layers`);
  console.log(summarize(report));
  console.log(`\ntrace:  ${tracePath}\nreport: ${path}`);
  await call('Browser.close');
} finally {
  socket?.close();
  child.kill();
}
