// Regression pages run inside the desktop window instead of headless Chrome.
//
// run-browser-cdp-checks.mjs launches its own Chrome; this attaches to the
// running Tauri window (see cdp.mjs for how to start it with CDP on 9223),
// navigates it to each page on the app's own dev server, reads #result the
// same way, and puts the app back on / at the end. Same pass rule: ALL PASS or
// DONE, and no FAIL.
//
// Usage: node scripts/tauri/gates.mjs gpu-engine-regression gpu-view-diff-regression ...
//   LOSSY_GATE_MS  per-page time limit (default 180000)
import {connect, pause} from './cdp.mjs';

const tests = process.argv.slice(2);
if (!tests.length || tests.some(t => !/^[a-z0-9-]+$/.test(t))) throw Error('Pass regression page names.');
const limit = Number(process.env.LOSSY_GATE_MS ?? 180000);
const p = await connect();
const origin = new URL(p.page.url).origin;
await p.call('Page.enable');
await p.call('Runtime.enable');
// A dirty document asks before unloading, and CDP cannot see that dialog:
// accept it when it comes.
p.socket.addEventListener('message', e => {
  const m = JSON.parse(e.data);
  if (m.method === 'Page.javascriptDialogOpening') p.call('Page.handleJavaScriptDialog', {accept: true}).catch(() => {});
});
// The app asks before leaving a dirty document. In WebView2 that dialog is
// native and CDP can neither see nor answer it, so the page just hangs: a Vite
// reload while code is being edited does the same. A capturing listener runs
// before the app's and stops it.
const unguard = "window.addEventListener('beforeunload',e=>e.stopImmediatePropagation(),true);true";
await p.evaluate(unguard).catch(() => {});
let failed = 0;
for (const test of tests) {
  const t0 = Date.now();
  let result = '';
  try {
    // Pages call saveFlags, which persists in localStorage, and this window
    // keeps one profile: without this each page inherits the last one's flags
    // (headless Chrome gets a fresh profile per page). Only this origin's.
    await p.evaluate("localStorage.removeItem('lossy-layers.flags');true").catch(() => {});
    await p.call('Page.navigate', {url: `${origin}/scripts/${test}.html${process.env.LOSSY_TEST_QUERY ?? ''}`});
    while (Date.now() - t0 < limit) {
      await pause(250);
      try { result = await p.evaluate("document.querySelector('#result')?.textContent ?? ''"); } catch { continue; }
      if (result.includes('ALL PASS') || result.startsWith('DONE ') || result.includes('FAIL')) break;
    }
  } catch (e) { result += `\nrunner: ${e.message}`; }
  const ok = (result.includes('ALL PASS') || result.startsWith('DONE ')) && !result.includes('FAIL');
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${test} (${((Date.now() - t0) / 1000).toFixed(1)} s)\n${result || 'No result'}\n`);
}
await p.evaluate("localStorage.removeItem('lossy-layers.flags');true").catch(() => {});
await p.call('Page.navigate', {url: `${origin}/`}).catch(() => {});
// Back on the app: guard it again, so the next edit's reload does not hang it.
for (let i = 0; i < 40; i++) { await pause(250); if (await p.evaluate("!!window.lossy").catch(() => false)) break; }
await p.evaluate(unguard).catch(() => {});
p.close();
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exitCode = failed ? 1 : 0;
