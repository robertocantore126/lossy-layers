// What the desktop window says about itself: whether the app loaded, how the
// process is isolated, which document is open and how many threads the view
// has. The desktop plan's T2 check reads `crossOriginIsolated` and `coiWorker`
// from here (a true window without the service worker registered).
//
// Usage: node scripts/tauri/probe.mjs [--json]
import {connect} from './cdp.mjs';

const p = await connect();
const state = await p.evaluate(`({
  app: !!window.lossy,
  tauri: !!window.__TAURI_INTERNALS__,
  crossOriginIsolated,
  sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
  coiWorker: !!navigator.serviceWorker?.controller,
  status: document.querySelector('.status-msg')?.textContent ?? null,
  doc: window.lossy ? [window.lossy.store.doc.width, window.lossy.store.doc.height] : null,
  layers: window.lossy?.store?.layers?.length ?? 0,
  activeLayer: window.lossy?.store?.layers?.find(l => l.id === window.lossy.store.doc.activeId)?.name ?? null,
  poolWorkers: window.lossy?.compositor?.workerView?.stats?.()?.poolWorkers ?? null,
})`);
p.close();
if (process.argv.includes('--json')) console.log(JSON.stringify(state));
else console.log(JSON.stringify(state, null, 2));
