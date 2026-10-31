// The desktop plan's three reference scenarios, in the Tauri window and in a
// browser, on the same machine, the same dev server and the same app.
//
// Usage: node scripts/tauri/bench.mjs --label=baseline [--reps=5]
//        [--target=both|tauri|browser] [--scenarios=a,b,c] [--base=url]
//
// (a) the drag bench itself, in its own process (scripts/bench/drag.mjs);
// (b) opening the stress project and preparing its save;
// (c) Export JPEG on a 4000x3000 document, from click to the status line.
//
// Prints one JSON line and writes stress-output/tauri-bench-<label>-<stamp>.json.
// A hidden or covered window slows WebView2 down: keep the window on screen.
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {connect, launchChrome, pause} from './cdp.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback) => args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const label = arg('label', 'bench');
const reps = Math.max(1, Number(arg('reps', '5')));
const want = arg('target', 'both');
const targets = want === 'both' ? ['browser', 'tauri'] : [want];
const plans = arg('scenarios', 'a,b,c').split(',').filter(Boolean);
const fixture = resolve(arg('fixture', 'stress-output/lossy-stress-4096-layers-4096px-seed20261014.lossy'));
const base = arg('base', process.env.LOSSY_TEST_BASE_URL ?? 'http://localhost:1420');
// Headless Chrome on this 4096-layer fixture never reaches "View ready" on the
// CPU path; --perf=gpuEngine gives the browser column a GPU to compose with.
const perf = arg('perf', '');
if (!existsSync(fixture)) throw Error(`Fixture missing: ${fixture}`);

const median = xs => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const ms = xs => +median(xs).toFixed(1);

/** (a) The drag bench as its own process: it launches Chrome, or attaches. */
function dragBench(target) {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, ['scripts/bench/drag.mjs', fixture, `--label=tauri-${target}`,
      ...(target === 'tauri' ? ['--tauri'] : []), ...(perf && target !== 'tauri' ? [`--perf=${perf}`] : [])], {
      env: {...process.env, LOSSY_TEST_BASE_URL: base},
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let out = '', err = '';
    child.stdout.on('data', b => out += b);
    child.stderr.on('data', b => err += b);
    const timer = setTimeout(() => { child.kill(); rej(Error(`${target} drag timed out`)); }, 900000);
    child.on('close', code => {
      clearTimeout(timer);
      if (code) return rej(Error(`${target} drag failed (${code}): ${err.slice(-1200)}`));
      const line = out.trim().split('\n').filter(Boolean).at(-1);
      try { res(JSON.parse(line)); } catch { rej(Error(`${target} drag printed no report: ${out.slice(-600)}`)); }
    });
  });
}

/** The app on a page, in whichever engine this target is. */
async function open(target) {
  if (target === 'tauri') { const p = await connect(); p.stop = async () => {}; return p; }
  const p = await launchChrome({url: base + '/'});
  p.stop = () => p.close();
  return p;
}

async function ready(p) {
  for (let i = 0; i < 150; i++) {
    await pause(100);
    try { if (await p.evaluate('!!window.lossy')) { await pause(1500); return; } } catch {}
  }
  throw Error('App did not load.');
}

/**
 * Wait for the view to stop working, without insisting on the "View ready."
 * status: a document made from scratch does not report a view render, and the
 * example page never shows that status at all, so `settled` never returns
 * there. Calm means no busy marker and no working status, three polls running.
 */
async function idle(p, ms = 120000) {
  const deadline = Date.now() + ms;
  let calm = 0;
  while (Date.now() < deadline) {
    const s = await p.evaluate("({busy:!!document.querySelector('[aria-busy=true]'),status:document.querySelector('.status-msg')?.textContent??''})");
    calm = !s.busy && !/^(Rendering|Preparing|Encoding|Merging)/.test(s.status) ? calm + 1 : 0;
    if (calm >= 3) return;
    await pause(120);
  }
  throw Error('view stayed busy');
}

/** The stress project through the page's own open path, then the view settled. */
async function openProject(p) {
  await p.call('DOM.enable');
  await p.evaluate("(()=>{if(!document.querySelector('#tauri-bench-file')){const i=document.createElement('input');i.type='file';i.id='tauri-bench-file';i.hidden=true;document.body.append(i)}})()");
  const dom = await p.call('DOM.getDocument');
  const input = await p.call('DOM.querySelector', {nodeId: dom.root.nodeId, selector: '#tauri-bench-file'});
  await p.call('DOM.setFileInputFiles', {nodeId: input.nodeId, files: [fixture]});
  const t0 = await p.evaluate('performance.now()');
  await p.evaluate("lossy.openProject(document.querySelector('#tauri-bench-file').files[0])");
  await p.settled();
  return {openMs: (await p.evaluate('performance.now()')) - t0, layers: await p.evaluate('lossy.store.layers.length')};
}

/** What Save does to the document before any byte leaves: build and check it. */
const savePrep = p => p.evaluate(`(async()=>{const t=performance.now();const blob=await lossy.saveProjectFile();const t1=performance.now();const {validateProject}=await import('/src/io/lossyFile.ts');await validateProject(blob);const t2=performance.now();return {serializeMs:t1-t,validateMs:t2-t1,bytes:blob.size}})()`);

async function exportDoc(p) {
  // Real detail, not a flat fill: a 4000x3000 noise image added through the
  // app's own open input (a flat one exported in 80 KB and 0.2 s, which says
  // nothing about what an export of a picture costs).
  await p.evaluate("(async()=>{lossy.store.newDocument(4000,3000,'#ffffff','#b4b4b4');lossy.refresh(false)})()");
  await idle(p);
  await p.evaluate(`(async()=>{
    const c=document.createElement('canvas');c.width=4000;c.height=3000;const g=c.getContext('2d');
    const img=g.createImageData(4000,3000);
    for(let y=0;y<3000;y++)for(let x=0;x<4000;x++){const i=(y*4000+x)*4;
      img.data[i]=(x*255/4000+Math.random()*40)|0;img.data[i+1]=(y*255/3000+Math.random()*60)|0;img.data[i+2]=((x^y)&255);img.data[i+3]=255;}
    g.putImageData(img,0,0);
    const blob=await new Promise(r=>c.toBlob(r,'image/png'));
    const input=document.querySelector('input[type=file]:not(#tauri-bench-file)');
    const dt=new DataTransfer();dt.items.add(new File([blob],'bench-4000x3000.png',{type:'image/png'}));input.files=dt.files;
    input.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  await idle(p);
  await pause(600);
}

/**
 * (d) Merge Visible on the stress document, from its shortcut to one layer:
 * the path parallelFlatten feeds, which the plan names first for T2.
 */
async function mergeVisible(p) {
  const runs = [];
  let layers = 0;
  for (let i = 0; i < reps; i++) {
    await openProject(p);
    const started = Date.now();
    for (const type of ['keyDown', 'keyUp']) {
      await p.call('Input.dispatchKeyEvent', {type, key: 'E', code: 'KeyE', windowsVirtualKeyCode: 69, nativeVirtualKeyCode: 69, modifiers: 10, ...(type === 'keyDown' ? {text: '\u0005'} : {})});
    }
    let n = 4096;
    while (n >= 4096 && Date.now() - started < 180000) { await pause(100); n = await p.evaluate('lossy.store.layers.length'); }
    const done = Date.now();
    await idle(p);
    runs.push(done - started);
    layers = n;
  }
  return {mergeMs: ms(runs), layers};
}

/** Click Export JPEG; from the click to the click handler releasing the button. */
const exportJpeg = p => p.evaluate(`(async()=>{const btn=[...document.querySelectorAll('button')].find(b=>b.textContent==='Export JPEG');if(!btn)throw Error('no Export JPEG button');
const status=document.querySelector('.status-msg');const t=performance.now();btn.click();
if(btn.textContent!=='Encoding…')throw Error('export did not start');
for(let i=0;i<240000;i++){if(btn.textContent!=='Encoding…')return {ms:performance.now()-t,status:status.textContent};await new Promise(r=>setTimeout(r,5))}
throw Error('export did not finish')})()`);

const report = {label, recordedAt: new Date().toISOString(), base, fixture, reps, plans, targets: {}};

for (const target of targets) {
  const out = report.targets[target] = {};

  if (plans.includes('a')) {
    // A scenario that cannot run is recorded, not fatal: the other column and
    // the other scenarios still get their numbers.
    try {
      const r = await dragBench(target);
      out.a = {
        mode: r.mode, openMs: Math.round(r.openMs),
        frameP50: r.frames.p50, frameP90: r.frames.p90, longTaskP90: r.longTasks.p90,
        gestures: r.gestures.map(g => ({kind: g.kind, p50: g.frames.p50, releaseToExact: g.releaseToExactMs})),
      };
    } catch (e) {
      out.a = {error: String(e).slice(0, 600)};
    }
  }

  if (plans.includes('b') || plans.includes('c') || plans.includes('d')) {
    const p = await open(target);
    try {
      await ready(p);
      if (plans.includes('b')) {
        try {
          const runs = [];
          for (let i = 0; i < reps; i++) {
            const opened = await openProject(p);
            const saved = await savePrep(p);
            runs.push({...opened, ...saved});
          }
          out.b = {
            openMs: ms(runs.map(r => r.openMs)),
            serializeMs: ms(runs.map(r => r.serializeMs)),
            validateMs: ms(runs.map(r => r.validateMs)),
            bytes: runs.at(-1).bytes,
            layers: runs.at(-1).layers,
          };
        } catch (e) {
          out.b = {error: String(e).slice(0, 600)};
        }
      }
      if (plans.includes('c')) {
        try {
          await exportDoc(p);
          const settings = await p.evaluate('({encoder:lossy.crunchSettings.encoder,codecId:lossy.crunchSettings.codecId,passes:lossy.crunchSettings.passes,quality:lossy.crunchSettings.codecParams?.jpeg?.quality??null})');
          await exportJpeg(p); // warm-up, not counted
          const runs = [];
          for (let i = 0; i < reps; i++) runs.push(await exportJpeg(p));
          out.c = {...settings, exportMs: ms(runs.map(r => r.ms)), status: runs.at(-1).status};
        } catch (e) {
          out.c = {error: String(e).slice(0, 600)};
        }
      }
      if (plans.includes('d')) {
        try {
          out.d = await mergeVisible(p);
        } catch (e) {
          out.d = {error: String(e).slice(0, 600)};
        }
      }
    } finally {
      await p.stop();
    }
  }
}

mkdirSync(resolve('stress-output'), {recursive: true});
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
writeFileSync(resolve('stress-output', `tauri-bench-${label}-${stamp}.json`), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report));
