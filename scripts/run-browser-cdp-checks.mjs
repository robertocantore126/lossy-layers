// Start `npm run dev -- --host 127.0.0.1 --port 5173` first. Requires Node 22+.
// Uses wall-clock time: requestAnimationFrame continues normally between checks.
// Usage: node scripts/run-browser-cdp-checks.mjs transform-regression transform-app-regression magnetic-lasso-regression annotations-regression annotations-app-regression
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const browser = process.env.CHROME_PATH ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(existsSync);
if (!browser) throw new Error('Set CHROME_PATH to a Chromium browser executable.');
if (typeof WebSocket !== 'function') throw new Error('Use Node 22 or newer (built-in WebSocket required).');
const tests = process.argv.slice(2);
if (!tests.length || tests.some(test => !/^[a-z0-9-]+$/.test(test))) throw new Error('Pass valid regression page names.');
const base = process.env.LOSSY_TEST_BASE_URL ?? 'http://127.0.0.1:5173';
const testTicks = Number(process.env.LOSSY_TEST_TICKS ?? 200);
if (!Number.isSafeInteger(testTicks) || testTicks < 1) throw new Error('LOSSY_TEST_TICKS must be a positive integer');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

for (const test of tests) {
  const profile = mkdtempSync(join(tmpdir(), 'lossy-browser-cdp-'));
  // A page whose name says GPU drives a real device even when it is not a
  // `gpu-*` regression (the WASM store tests are `wasm-store-gpu`).
  const wantsGpu = process.env.LOSSY_TEST_GPU || /(^|-)gpu(-|$)/.test(test);
  const child = spawn(browser, ['--headless=new', ...(wantsGpu ? ['--enable-unsafe-webgpu'] : ['--disable-gpu']), '--no-first-run', '--no-default-browser-check',
    '--window-size=1440,1000', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, `${base}/scripts/${test}.html${process.env.LOSSY_TEST_QUERY ?? (process.env.LOSSY_TEST_PERF ? `?noStart&perf=${encodeURIComponent(process.env.LOSSY_TEST_PERF)}` : '?noStart')}`], { stdio: 'ignore', windowsHide: true });
  let socket;
  try {
    let port;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]); if (port) break; } catch {}
      await pause(100);
    }
    if (!port) throw new Error('Browser did not expose its CDP endpoint.');
    // A cross-origin-isolated page (COOP) swaps its renderer right after the
    // first load, which detaches the target first attached to: attach again.
    const errors = [], gpuErrors = new Set();
    let call;
    const lost = (error) => /Not attached|not found|closed/i.test(error.message);
    const attach = async (tries = 5) => {
      for (let i = 0; ; i++) {
        try { return await attachOnce(); } catch (error) { if (i >= tries || !lost(error)) throw error; await pause(300); }
      }
    };
    const attachOnce = async () => {
      socket?.close();
      const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = pages.find(page => page.type === 'page');
      if (!page) throw new Error('Regression page did not open.');
      socket = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true });
        socket.addEventListener('error', reject, { once: true });
      });
      const pending = new Map();
      let nextId = 0;
      socket.addEventListener('message', event => {
        const message = JSON.parse(event.data);
        if (message.id) pending.get(message.id)?.(message);
        // A shader that does not compile, or a command the GPU rejects, only
        // warns in the console, and the page may still look right without it.
        else if (message.method === 'Log.entryAdded' && /while parsing WGSL|is invalid due to a previous error/i.test(message.params.entry.text)) gpuErrors.add(message.params.entry.text.split('\n')[0]);
        else if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
      });
      call = (method, params = {}) => new Promise((resolve, reject) => {
        const id = ++nextId;
        const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, Number(process.env.LOSSY_TEST_CDP_MS ?? 5000));
        pending.set(id, response => { clearTimeout(timeout); pending.delete(id); response.error ? reject(new Error(response.error.message)) : resolve(response.result); });
        socket.send(JSON.stringify({ id, method, params }));
      });
      await call('Page.setDownloadBehavior', { behavior: 'deny' });
      await call('Runtime.enable');
      await call('Log.enable');
    };
    await attach();
    let result = '', reattached = 0;
    for (let attempt = 0; attempt < testTicks; attempt++) {
      let value;
      try { value = await call('Runtime.evaluate', { expression: "document.querySelector('#result')?.textContent ?? ''", returnByValue: true }); }
      catch (error) {
        if (!lost(error) || ++reattached > 5) throw error;
        await pause(200); await attach(); continue;
      }
      result = value.result.value ?? '';
      if (result.includes('ALL PASS') || result.startsWith('DONE ') || result.includes('FAIL')) break;
      await pause(100);
    }
    console.log(`${test}:\n${result || 'No result'}`);
    if ((!result.includes('ALL PASS') && !result.startsWith('DONE ')) || result.includes('FAIL')) throw new Error(errors.join('\n') || 'Regression did not complete successfully.');
    if (gpuErrors.size) throw new Error('GPU errors:\n' + [...gpuErrors].slice(0, 8).join('\n'));
    await call('Browser.close');
  } catch (error) {
    console.error(`${test}: ${error.message}`);
    process.exitCode = 1;
  } finally {
    socket?.close();
    child.kill();
    // Each profile can hold gigabytes of OPFS; Chrome keeps its files locked
    // for a moment after the kill, so retry instead of leaving them behind.
    await new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', resolve));
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (error) { console.error(`${test}: profile left at ${profile}: ${error.message}`); }
  }
}
