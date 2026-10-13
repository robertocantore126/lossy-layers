import './ui/styles.css';
import { App } from './ui/app';
import { tracer } from './core/trace';

const mount = document.getElementById('root');
if (!mount) throw new Error('#root missing from the page');

const app = new App(mount);

// Handy from the devtools console, and the seam a test harness would use.
(window as unknown as { lossy: unknown }).lossy = app.debug();

// `?trace` in the URL records from the first frame; see core/trace.ts.
if (new URLSearchParams(location.search).has('trace')) {
  tracer.start();
  console.info('[lossy] tracing from page load. lossy.trace.download() saves the trace.');
}
