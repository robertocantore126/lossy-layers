import './ui/styles.css';
import { tracer } from './core/trace';
import { prepareIsolation } from './core/isolation';

const mount = document.getElementById('root');
if (!mount) throw new Error('#root missing from the page');

async function boot(root: HTMLElement): Promise<void> {
  // Start fetching and evaluating the editor module graph AND warming up the WASM tile store
  // worker in parallel with the initial HTML shell paint.
  const appModule = import('./ui/app');
  const isolationPromise = prepareIsolation();
  void import('./core/tiles/wasmTier').then(m => { if (m.wasmTierEnabled()) void m.wasmTier().catch(() => {}); }).catch(() => {});
  await new Promise<void>(resolve => {
    const done = () => resolve();
    requestAnimationFrame(done);
    setTimeout(done, 100);
  });
  try {
    if (await isolationPromise === 'reloading') return;
    const { App } = await appModule;
    root.replaceChildren();
    const app = new App(root);

    app.warmEngine();

    // Handy from the devtools console, and the seam a test harness would use.
    (window as unknown as { lossy: unknown }).lossy = app.debug();

    // `?trace` in the URL records from the first app frame; see core/trace.ts.
    if (new URLSearchParams(location.search).has('trace')) {
      tracer.start();
      console.info('[lossy] tracing from app startup. lossy.trace.download() saves the trace.');
    }
  } catch (error) {
    console.error('Lossy failed to start:', error);
    root.replaceChildren();
    const message = document.createElement('main');
    message.setAttribute('role', 'alert');
    message.textContent = `Lossy failed to start: ${error instanceof Error ? error.message : String(error)}`;
    message.style.cssText = 'height:100%;display:grid;place-content:center;text-align:center;background:#282828;color:#ec5b62;font:12px system-ui,sans-serif';
    root.append(message);
  }
}

void boot(mount);
