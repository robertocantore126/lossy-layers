// Records what the canvas stack shows, frame by frame, in a running page
// reached over CDP (the desktop WebView2 started with
// WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333).
//
//   node scripts/bench/record-frames.mjs install   start recording in the page
//   node scripts/bench/record-frames.mjs report    stop and print the findings
//
// Each animation frame the visible canvases are drawn, in DOM order, into a
// 48-pixel-wide thumbnail. A pointerdown or wheel marks the moment; a frame
// that differs from both the one before it and the one after it by more than
// the threshold is a transient: something shown for a single frame and gone.
const port = process.env.CDP_PORT ?? '9333';
const mode = process.argv[2] ?? 'report';

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page = targets.find(t => t.type === 'page' && /localhost:1420|tauri/.test(t.url)) ?? targets.find(t => t.type === 'page');
if (!page) throw new Error('no page target on port ' + port);
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let seq = 0;
const pending = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); pending.get(m.id)?.(m); pending.delete(m.id); };
const evaluate = (expression) => new Promise((resolve) => {
  const id = ++seq; pending.set(id, resolve);
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
});

const install = `(() => {
  window.__frames?.stop?.();
  const W = 48, frames = [], marks = [];
  const tmp = document.createElement('canvas'); const g = tmp.getContext('2d', { willReadFrequently: true });
  let running = true, last = 0;
  const stackOf = () => [...document.querySelectorAll('canvas')].filter(c => {
    const r = c.getBoundingClientRect(), s = getComputedStyle(c);
    return r.width > 200 && r.height > 200 && !c.className.includes('sel-') && s.display !== 'none' && s.visibility !== 'hidden' && +s.opacity > 0;
  });
  const grab = () => {
    const stack = stackOf(); if (!stack.length) return null;
    const box = stack[0].getBoundingClientRect(), H = Math.max(1, Math.round(W * box.height / box.width));
    tmp.width = W; tmp.height = H; g.clearRect(0, 0, W, H);
    for (const c of stack) {
      const r = c.getBoundingClientRect();
      try { g.drawImage(c, (r.x - box.x) / box.width * W, (r.y - box.y) / box.height * H, r.width / box.width * W, r.height / box.height * H); } catch {}
    }
    return { px: g.getImageData(0, 0, W, H).data.slice(), ids: stack.map(c => (c.id || c.className || 'anon') + ':' + c.width + 'x' + c.height).join(' + ') };
  };
  const tick = (t) => {
    if (!running) return;
    const f = grab(); if (f) { const C = window.lossy?.compositor, lift = C?.lift, w = C?.workerView; frames.push({ t: Math.round(t), ...f, state: (C?.route ?? '-') + ' lift:' + (lift ? (lift.active ? 'A' : 'a') + (lift.ready ? 'R' : 'r') : '-') + ' w:' + (w ? (w.current ? 'C' : 'c') + (w.hasFrame ? 'F' : 'f') : '-') }); if (frames.length > 3000) frames.shift(); }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  const mark = (kind) => (e) => marks.push({ t: Math.round(performance.now()), kind, x: e.clientX, y: e.clientY, tool: window.lossy?.getTool?.()?.id });
  const down = mark('down'), wheel = mark('wheel');
  addEventListener('pointerdown', down, true); addEventListener('wheel', wheel, true);
  window.__frames = { frames, marks, stop() { running = false; removeEventListener('pointerdown', down, true); removeEventListener('wheel', wheel, true); } };
  return 'recording';
})()`;

const report = `(() => {
  const R = window.__frames; if (!R) return 'not installed';
  R.stop();
  const { frames, marks } = R, diff = (a, b) => { if (!a || !b || a.px.length !== b.px.length) return 1e9; let s = 0; for (let i = 0; i < a.px.length; i += 4) s += Math.abs(a.px[i] - b.px[i]) + Math.abs(a.px[i + 1] - b.px[i + 1]) + Math.abs(a.px[i + 2] - b.px[i + 2]); return s / (a.px.length / 4) / 3; };
  const transients = [];
  for (let i = 1; i + 1 < frames.length; i++) {
    const before = diff(frames[i], frames[i - 1]), after = diff(frames[i], frames[i + 1]), across = diff(frames[i - 1], frames[i + 1]);
    if (before > 6 && after > 6 && across < before / 2) transients.push({ t: frames[i].t, before: +before.toFixed(1), after: +after.toFixed(1), across: +across.toFixed(1), ids: frames[i].ids, states: [frames[i - 2]?.state, frames[i - 1].state, frames[i].state, frames[i + 1].state, frames[i + 2]?.state] });
  }
  const near = (t) => marks.filter(m => Math.abs(m.t - t) < 400).map(m => m.kind + '@' + (t - m.t) + 'ms');
  // The first few transients as pictures: before, the odd frame, after, side by side.
  const strip = (k) => { const out = document.createElement('canvas'), i = frames.findIndex(f => f.t === transients[k].t), f = [frames[i - 1], frames[i], frames[i + 1]], w = 48, h = f[1].px.length / 4 / w;
    out.width = w * 3 * 4 + 16; out.height = h * 4; const o = out.getContext('2d'); o.imageSmoothingEnabled = false; o.fillStyle = '#f0f'; o.fillRect(0, 0, out.width, out.height);
    f.forEach((x, j) => { const c = document.createElement('canvas'); c.width = w; c.height = x.px.length / 4 / w; c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(x.px), w, c.height), 0, 0); o.drawImage(c, j * (w * 4 + 8), 0, w * 4, c.height * 4); });
    return out.toDataURL('image/png'); };
  window.__strips = transients.slice(0, 4).map((_, k) => strip(k));
  return { frames: frames.length, span: frames.length ? frames.at(-1).t - frames[0].t : 0, marks: marks.length, route: window.lossy?.compositor?.route, dpr: devicePixelRatio,
    transients: transients.slice(0, 40).map(x => ({ ...x, near: near(x.t) })) };
})()`;

if (mode === 'install') {
  // A reload (opening a file can cause one) would drop the recorder: register
  // it to run on every new document too.
  await new Promise((resolve) => {
    const id = ++seq; pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: `addEventListener('load', () => ${install})` } }));
  });
}
const result = await evaluate(mode === 'install' ? install : report);
console.log(JSON.stringify(result.result?.result?.value ?? result.result ?? result, null, 1));
ws.close();
