// Runs the object-selection bench in a headless browser.
//
// Kept apart from run-browser-cdp-checks.mjs on purpose: those checks must
// finish in seconds and start from a clean profile every time, while this one
// downloads hundreds of megabytes of models on the first run and wants them
// cached afterwards. Hence a profile kept between runs and a timeout measured
// in minutes.
//
// Start `npm run dev -- --host 127.0.0.1 --port 5173` first. Requires Node 22+.
// Usage: node scripts/run-selection-bench.mjs

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const browser = process.env.CHROME_PATH ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(existsSync);
if (!browser) throw new Error('Set CHROME_PATH to a Chromium browser executable.');
if (typeof WebSocket !== 'function') throw new Error('Use Node 22 or newer (built-in WebSocket required).');

const base = process.env.LOSSY_TEST_BASE_URL ?? 'http://127.0.0.1:5173';
const timeoutMs = Number(process.env.BENCH_TIMEOUT_MS ?? 20 * 60 * 1000);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A profile kept between runs, so the model weights are downloaded once.
const profile = join(import.meta.dirname, '.bench-profile');
mkdirSync(profile, { recursive: true });
// A previous run killed mid-flight leaves the singleton locks behind, and the
// next launch then refuses the profile instead of reusing it. The port file
// goes too: left in place, it is read as this launch's endpoint before Chrome
// has written one, and the fetch lands on a dead port.
for (const stale of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort']) {
  try { rmSync(join(profile, stale), { force: true }); } catch {}
}

const child = spawn(browser, [
  '--headless=new',
  '--enable-unsafe-webgpu',
  '--no-first-run',
  '--no-default-browser-check',
  '--window-size=1440,1000',
  '--remote-debugging-address=127.0.0.1',
  '--remote-debugging-port=0',
  `--user-data-dir=${profile}`,
  `${base}/scripts/selection-bench.html`,
], { stdio: 'ignore', windowsHide: true });

let socket;
try {
  let port;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
      if (port) break;
    } catch {}
    await pause(100);
  }
  if (!port) throw new Error('Browser did not expose its CDP endpoint.');

  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = pages.find((p) => p.type === 'page');
  if (!page) throw new Error('Bench page did not open.');

  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });

  const pending = new Map();
  const errors = [];
  let nextId = 0;
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id) pending.get(message.id)?.(message);
    else if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    }
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 10000);
    pending.set(id, (response) => {
      clearTimeout(timer);
      pending.delete(id);
      response.error ? reject(new Error(response.error.message)) : resolve(response.result);
    });
    socket.send(JSON.stringify({ id, method, params }));
  });

  await call('Runtime.enable');
  const deadline = Date.now() + timeoutMs;
  let text = '';
  let printed = 0;
  while (Date.now() < deadline) {
    const value = await call('Runtime.evaluate', {
      expression: "document.querySelector('#result')?.textContent ?? ''",
      returnByValue: true,
    });
    text = value.result.value ?? '';
    // Show progress as it arrives: the model download is minutes long and a
    // silent terminal looks like a hang.
    if (text.length > printed) {
      const fresh = text.slice(printed);
      printed = text.length;
      process.stdout.write(fresh);
    }
    if (text.includes('ALL PASS') || text.includes('FAIL')) break;
    await pause(500);
  }

  if (!text.includes('ALL PASS')) {
    // Distinguish "the bench failed" from "the bench never finished": the
    // first has a FAIL line to show, the second has only progress output.
    const verdict = text.includes('FAIL')
      ? 'the bench reported a failure\n' + text.split('\n').slice(-4).join('\n')
      : `the bench did not finish within ${Math.round(timeoutMs / 1000)}s`;
    throw new Error(errors.join('\n') || verdict);
  }
} catch (error) {
  console.error(`selection-bench: ${error.message}`);
  process.exitCode = 1;
} finally {
  socket?.close();
  child.kill();
}
