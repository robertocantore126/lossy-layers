// The desktop window, as a debugging target.
//
// `scripts/bench/drag.mjs` launches its own headless Chrome and cannot see
// WebView2. The Tauri app, started with
//
//   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223 \
//     CARGO_TARGET_DIR=E:/lossy-tauri-target cargo tauri dev --release
//
// lists its page (and its workers) at http://127.0.0.1:9223/json/list, each
// with a webSocketDebuggerUrl: the same Runtime.evaluate, Input.dispatchMouseEvent
// and Profiler.* a Chrome page has. This attaches to that page, and offers the
// same helpers a bench would get from Chrome, so one scenario can run in both.
import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {profiler} from '../bench/profile.mjs';

export const pause = ms => new Promise(r => setTimeout(r, ms));

/** A flat CDP session on one socket: call, evaluate, drag, profile. */
export function attach(socket) {
  let id = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const msg = JSON.parse(event.data);
    if (msg.id) pending.get(msg.id)?.(msg);
  });
  const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const n = ++id;
    const timer = setTimeout(() => { pending.delete(n); reject(Error(method + ' timeout')); }, 120000);
    pending.set(n, msg => {
      clearTimeout(timer);
      pending.delete(n);
      msg.error ? reject(Error(msg.error.message)) : resolve(msg.result);
    });
    socket.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const evaluate = async expression => {
    const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  /** The app's view of the document, as the bench scripts use it. */
  const settled = async (ms = 120000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await evaluate("document.querySelector('.status-msg').textContent==='View ready.'&&!document.querySelector('[aria-busy=true]')")) return;
      await pause(50);
    }
    throw Error('view did not settle');
  };
  /** A real pointer drag through the page's event path, in CSS pixels. */
  const drag = async (x0, y0, x1, y1, { steps = 20, stepMs = 45, modifiers = 0 } = {}) => {
    const mouse = (type, x, y, buttons) => call('Input.dispatchMouseEvent', {
      type, x: Math.round(x), y: Math.round(y), button: 'left', buttons,
      clickCount: type === 'mouseMoved' ? 0 : 1, modifiers,
    });
    await mouse('mousePressed', x0, y0, 1);
    for (let i = 1; i <= steps; i++) {
      await mouse('mouseMoved', x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps, 1);
      await pause(stepMs);
    }
    await mouse('mouseReleased', x1, y1, 0);
  };
  const profile = () => profiler(socket, call);
  return {socket, call, evaluate, settled, drag, profile, close: () => socket.close()};
}

/** Targets on a debugging port: the page, its workers. */
export async function targets(port) {
  return (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
}

/**
 * The running Tauri page. Waits for the app's own target on 1420: the window
 * is started separately (it holds the DirectML process and the user's screen),
 * so this attaches to it rather than launching anything.
 */
export async function connect({
  port = Number(process.env.TAURI_CDP_PORT ?? 9223),
  match = /(127\.0\.0\.1|localhost):1420/,
  timeoutMs = 60000,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = 'nothing listening';
  while (Date.now() < deadline) {
    try {
      const list = await targets(port);
      const page = list.find(t => t.type === 'page' && match.test(t.url)) ?? list.find(t => t.type === 'page');
      if (page) {
        const socket = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          socket.addEventListener('open', resolve, {once: true});
          socket.addEventListener('error', reject, {once: true});
        });
        const attached = attach(socket);
        attached.page = page;
        return attached;
      }
      last = `no page among ${list.map(t => `${t.type} ${t.url}`).join(', ') || 'nothing'}`;
    } catch (e) {
      last = String(e);
    }
    await pause(250);
  }
  throw Error(`no Tauri page on 127.0.0.1:${port} (${last}). Start the app with WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=${port}`);
}

/**
 * A headless Chrome on the same page, for the browser column of a comparison.
 * Its own profile directory, so no previous run's cache or storage is reused.
 */
export async function launchChrome({url, browser = process.env.CHROME_PATH ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(existsSync), hardware = true, window = '1440,1000'} = {}) {
  if (!browser) throw Error('Set CHROME_PATH to Chromium.');
  const profile = mkdtempSync(join(tmpdir(), 'lossy-tauri-bench-'));
  const child = spawn(browser, [
    '--headless=new', ...(hardware ? ['--enable-unsafe-webgpu'] : ['--disable-gpu']),
    '--no-first-run', '--no-default-browser-check', `--window-size=${window}`,
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], {stdio: 'ignore', windowsHide: true});
  let port;
  for (let i = 0; i < 100 && !port; i++) {
    try { port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]) || undefined; } catch {}
    if (!port) await pause(100);
  }
  if (!port) { child.kill(); throw Error('Chrome CDP did not start.'); }
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const socket = new WebSocket(pages.find(p => p.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, {once: true});
    socket.addEventListener('error', reject, {once: true});
  });
  const attached = attach(socket);
  attached.port = port;
  attached.call('Page.setDownloadBehavior', {behavior: 'deny'}).catch(() => undefined);
  attached.call('Runtime.enable').catch(() => undefined);
  await attached.call('Page.navigate', {url});
  attached.close = async () => {
    await attached.call('Browser.close').catch(() => undefined);
    socket.close();
    child.kill();
  };
  return attached;
}
