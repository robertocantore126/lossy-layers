// Times Photopea against Lossy Layers on the same document.
//
// Kept out of run-browser-cdp-checks.mjs on purpose: that runner is for
// regression pages that must finish in seconds and must not touch the network,
// while this one loads a third-party site, so it needs minutes and a network
// connection. It fails loudly when Photopea is unreachable rather than
// reporting a number it did not measure.
//
// Start `npm run dev -- --host 127.0.0.1 --port 5173` first. Requires Node 22+.
// Usage: node scripts/run-photopea-bench.mjs

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const browser = process.env.CHROME_PATH ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(existsSync);
if (!browser) throw new Error('Set CHROME_PATH to a Chromium browser executable.');
if (typeof WebSocket !== 'function') throw new Error('Use Node 22 or newer (built-in WebSocket required).');

const base = process.env.LOSSY_TEST_BASE_URL ?? 'http://127.0.0.1:5173';
const timeoutMs = Number(process.env.BENCH_TIMEOUT_MS ?? 8 * 60 * 1000);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const profile = mkdtempSync(join(tmpdir(), 'lossy-photopea-bench-'));
const child = spawn(browser, [
  '--headless=new',
  '--no-first-run',
  '--no-default-browser-check',
  '--window-size=1440,1000',
  '--remote-debugging-address=127.0.0.1',
  '--remote-debugging-port=0',
  `--user-data-dir=${profile}`,
  `${base}/scripts/photopea-bench.html${process.env.BENCH_QUERY ?? ''}`,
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
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 30000);
    pending.set(id, (response) => {
      clearTimeout(timer);
      pending.delete(id);
      response.error ? reject(new Error(response.error.message)) : resolve(response.result);
    });
    socket.send(JSON.stringify({ id, method, params }));
  });

  await call('Runtime.enable');
  const deadline = Date.now() + timeoutMs;
  let shown = 0;
  let text = '';
  while (Date.now() < deadline) {
    const value = await call('Runtime.evaluate', {
      expression: "document.querySelector('#result')?.textContent ?? ''",
      returnByValue: true,
    });
    text = value.result.value ?? '';
    // Print as it arrives: the Photopea frame can take a cold minute to load,
    // and silence looks like a hang.
    if (text.length > shown) {
      process.stdout.write(text.slice(shown));
      shown = text.length;
    }
    if (text.includes('BENCH DONE') || text.includes('FAIL')) break;
    await pause(500);
  }

  if (!text.includes('BENCH DONE')) {
    const verdict = text.includes('FAIL')
      ? 'the bench reported a failure'
      : `the bench did not finish within ${Math.round(timeoutMs / 1000)}s`;
    throw new Error(errors.join('\n') || verdict);
  }
  console.log('');
} catch (error) {
  console.error(`photopea-bench: ${error.message}`);
  process.exitCode = 1;
} finally {
  socket?.close();
  child.kill();
}
