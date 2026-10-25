import './ui/styles.css';
import { tracer } from './core/trace';
import { prepareIsolation } from './core/isolation';

const mount = document.getElementById('root');
if (!mount) throw new Error('#root missing from the page');

async function boot(root: HTMLElement): Promise<void> {
  // Let the lightweight HTML shell paint before loading and evaluating the
  // editor's full module graph. `requestAnimationFrame` stops firing while the
  // window is occluded or minimized, so race it against a timer: otherwise the
  // boot hangs on the loading shell until the user looks at the tab again.
  await new Promise<void>(resolve => {
    const done = () => resolve();
    requestAnimationFrame(() => requestAnimationFrame(done));
    setTimeout(done, 250);
  });
  try {
    if (await prepareIsolation() === 'reloading') return;
    const { App } = await import('./ui/app');
    root.replaceChildren();
    const app = new App(root);

    // Handy from the devtools console, and the seam a test harness would use.
    (window as unknown as { lossy: unknown }).lossy = app.debug();

    // `?trace` in the URL records from the first app frame; see core/trace.ts.
    if (new URLSearchParams(location.search).has('trace')) {
      tracer.start();
      console.info('[lossy] tracing from app startup. lossy.trace.download() saves the trace.');
    }
  } catch (error) {
    console.error('Lossy Layers failed to start:', error);
    root.replaceChildren();
    const message = document.createElement('main');
    message.setAttribute('role', 'alert');
    message.textContent = `Lossy Layers failed to start: ${error instanceof Error ? error.message : String(error)}`;
    message.style.cssText = 'height:100%;display:grid;place-content:center;text-align:center;background:#282828;color:#ec5b62;font:12px system-ui,sans-serif';
    root.append(message);
  }
}

void boot(mount);
