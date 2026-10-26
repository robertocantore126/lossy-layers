// Open one regression page in headless Chrome and print what it reports in
// #result (a page writes `DONE <json>`, `ALL PASS`, or `FAIL ...`). Start a dev server first.
// node scripts/run-page.mjs http://127.0.0.1:5173 "sticker-bench.html?layers=1000&side=800"
// Requires Node 22+ (built-in WebSocket).
// PAGE_TICKS raises the wait (default 1800 ticks of 200 ms = 6 min) for long
// benches such as wasm-store-bench.html.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const browser = process.env.CHROME_PATH ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(existsSync);
if (!browser) throw new Error('Set CHROME_PATH to a Chromium browser executable.');
const [baseUrl, page] = process.argv.slice(2);
if (!baseUrl || !page) throw new Error('Pass the server URL and the page, e.g. sticker-bench.html.');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(base) {
  const profile = mkdtempSync(join(tmpdir(), 'lossy-diff-'));
  const child = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check',
    '--window-size=1440,1000', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, `${base}/scripts/${page}`], { stdio: 'ignore', windowsHide: true });
  let socket;
  try {
    let port;
    for (let i = 0; i < 100 && !port; i++) {
      try { port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch {}
      if (!port) await pause(100);
    }
    const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    socket = new WebSocket(pages.find((p) => p.type === 'page').webSocketDebuggerUrl);
    await new Promise((res, rej) => { socket.addEventListener('open', res, { once: true }); socket.addEventListener('error', rej, { once: true }); });
    const pending = new Map();
    let next = 0;
    socket.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id) pending.get(m.id)?.(m); });
    const call = (method, params = {}) => new Promise((res, rej) => {
      const id = ++next;
      pending.set(id, (r) => { pending.delete(id); r.error ? rej(new Error(r.error.message)) : res(r.result); });
      socket.send(JSON.stringify({ id, method, params }));
    });
    await call('Runtime.enable');
    let lastText = '';
    for (let i = 0, ticks = Number(process.env.PAGE_TICKS ?? 1800); i < ticks; i++) {
      const v = await call('Runtime.evaluate', { expression: "document.querySelector('#result')?.textContent ?? ''", returnByValue: true });
      const text = v.result.value ?? '';
      lastText = text;
      if (text.startsWith('DONE ')) return JSON.parse(text.slice(5));
      if (text.startsWith('FAIL')) throw new Error(text);
      if (text.includes('ALL PASS')) return text;
      await pause(200);
    }
    throw new Error(`timed out waiting for ${page}; last page status: ${lastText || '(empty)'}`);
  } finally {
    socket?.close();
    child.kill();
    await new Promise((r) => child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', r));
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  }
}

console.log(JSON.stringify(await run(baseUrl), null, 1));
