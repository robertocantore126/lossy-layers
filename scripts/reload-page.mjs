// Run one regression page with an extra query (e.g. ?mode=on) and re-attach
// after a service-worker reload swaps the page's renderer.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const browser = process.env.CHROME_PATH ?? ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const [url, ticks = '600'] = process.argv.slice(2);
if (!browser || !url) throw new Error('usage: node reload-page.mjs <url> [ticks]');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = mkdtempSync(join(tmpdir(), 'lossy-reload-'));
const child = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check',
  '--window-size=1440,1000', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
  `--user-data-dir=${profile}`, url], { stdio: 'ignore', windowsHide: true });
let socket;
const call = (method, params = {}) => new Promise((res, rej) => {
  const id = call.next++;
  call.pending.set(id, (r) => { call.pending.delete(id); r.error ? rej(new Error(r.error.message)) : res(r.result); });
  socket.send(JSON.stringify({ id, method, params }));
});
call.next = 0; call.pending = new Map();
async function attach(port) {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = pages.find((p) => p.type === 'page');
  if (!page) return false;
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { socket.addEventListener('open', res, { once: true }); socket.addEventListener('error', rej, { once: true }); });
  socket.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id) call.pending.get(m.id)?.(m); });
  call.pending.clear();
  await call('Runtime.enable');
  return true;
}
try {
  let port;
  for (let i = 0; i < 100 && !port; i++) {
    try { port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch {}
    if (!port) await pause(100);
  }
  for (let attempt = 0; attempt < 20 && !(await attach(port)); attempt++) await pause(200);
  let last = '';
  for (let i = 0; i < Number(ticks); i++) {
    try {
      const v = await call('Runtime.evaluate', { expression: "document.querySelector('#result')?.textContent ?? ''", returnByValue: true });
      const text = v.result.value ?? '';
      if (text) last = text;
      if (text.includes('ALL PASS')) { console.log(text); process.exitCode = 0; break; }
      if (text.startsWith('DONE ')) { console.log(text); process.exitCode = 0; break; }
      if (text.startsWith('FAIL')) { console.log(text); process.exitCode = 1; break; }
    } catch (error) {
      // The shim's one reload detaches the old target: re-attach to the new page.
      if (!/Not attached|not found|closed|detached/i.test(error.message)) throw error;
      await pause(300); await attach(port);
    }
    await pause(200);
  }
  if (!process.exitCode && !/ALL PASS/.test(last)) { console.log('TIMEOUT last=' + last); process.exitCode = 3; }
} finally {
  socket?.close(); child.kill();
  await new Promise((r) => child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', r));
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
}
