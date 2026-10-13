// Compare two builds pixel for pixel through scripts/composite-diff.html.
// Start a dev server for each first, e.g. the baseline on 5174 and this one on 5175:
// node scripts/run-composite-diff.mjs http://127.0.0.1:5174 http://127.0.0.1:5175
// Requires Node 22+ (built-in WebSocket).
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const browser = process.env.CHROME_PATH ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(existsSync);
if (!browser) throw new Error('Set CHROME_PATH to a Chromium browser executable.');
const [baseUrl, testUrl, page = 'composite-diff'] = process.argv.slice(2);
if (!baseUrl || !testUrl) throw new Error('Pass the baseline and the candidate server URLs.');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(base) {
  const profile = mkdtempSync(join(tmpdir(), 'lossy-diff-'));
  const child = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check',
    '--window-size=1440,1000', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, `${base}/scripts/${page}.html${base === testUrl && process.env.LOSSY_TEST_PERF ? `?perf=${encodeURIComponent(process.env.LOSSY_TEST_PERF)}` : ""}`], { stdio: 'ignore', windowsHide: true });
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
    for (let i = 0; i < 1800; i++) {
      const v = await call('Runtime.evaluate', { expression: "document.querySelector('#result')?.textContent ?? ''", returnByValue: true });
      const text = v.result.value ?? '';
      if (text.startsWith('DONE ')) return JSON.parse(text.slice(5));
      if (text.startsWith('FAIL')) throw new Error(text);
      await pause(200);
    }
    throw new Error('timed out');
  } finally {
    socket?.close();
    child.kill();
  }
}

const [a, b] = [await run(baseUrl), await run(testUrl)];
writeFileSync(join(tmpdir(), 'lossy-diff-last.json'), JSON.stringify({ a, b }, null, 1));
let bad = 0;
const n = Math.max(a.steps.length, b.steps.length);
for (let i = 0; i < n; i++) {
  const x = a.steps[i], y = b.steps[i];
  if (!x || !y || x.name !== y.name) { console.log(`step ${i}: names differ: ${x?.name} / ${y?.name}`); bad++; continue; }
  const same = (k) => x[k] === y[k];
  const flags = [];
  if (!same('clean')) flags.push('clean');
  if (!same('compressed')) flags.push('compressed');
  if (!same('full')) flags.push('full');
  if (y.selfMismatch && !x.selfMismatch) flags.push('candidate pane != fresh composite');
  if (x.selfMismatch) flags.push('(baseline pane != fresh composite)');
  const real = flags.filter((f) => !f.startsWith('(')).length && x.settled;
  if (real) bad++;
  console.log(`${real ? 'DIFF' : flags.length ? (x.settled ? 'note' : 'live') : ' ok '} ${String(i).padStart(3)} ${x.name}${flags.length ? '  [' + flags.join(', ') + ']' : ''}`);
}
console.log('baseline:  ' + a.notes.filter((t) => !t.startsWith('tools')).join(' | '));
console.log('candidate: ' + b.notes.filter((t) => !t.startsWith('tools')).join(' | '));
console.log(bad ? `${bad} settled step(s) differ` : `ALL ${n} STEPS MATCH (settled)`);
process.exitCode = bad ? 1 : 0;
