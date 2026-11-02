// Usage: node scripts/trace-frames.mjs <trace.json> [out-dir]
// Turns the `screen` events of a Lossy trace into one JPEG per change and an
// index.html strip: time since the trace started, the gesture in progress,
// which canvases were stacked (clean, engine, lift) and their serials.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const [file, outArg] = process.argv.slice(2);
if (!file) { console.error('Usage: node scripts/trace-frames.mjs <trace.json> [out-dir]'); process.exit(1); }
const trace = JSON.parse(readFileSync(file, 'utf8'));
const events = trace.traceEvents.filter((e) => e.ph !== 'M').sort((a, b) => a.ts - b.ts);
const t0 = events.find((e) => e.name === 'trace.start')?.ts ?? events[0]?.ts ?? 0;
const ms = (e) => (e.ts - t0) / 1000;
const screens = events.filter((e) => e.name === 'screen');
if (!screens.length) { console.error('No screen events: the trace was recorded without the screen recorder.'); process.exit(1); }
const out = resolve(outArg ?? `${file.replace(/\.json$/, '')}-frames`);
mkdirSync(out, { recursive: true });

// The pointer phase each screen falls in, from the tool input events.
const inputs = events.filter((e) => e.name === 'tool input');
const phaseAt = (t) => { let p = null; for (const e of inputs) { if (e.ts > t) break; p = e.args; } return p ? `${p.tool} ${p.phase}` : ''; };

const rows = [];
let n = 0;
for (const e of screens) {
  const a = e.args ?? {};
  const layers = (a.layers ?? []).map((l) => `${l.name} ${l.w}×${l.h}@${l.x},${l.y}`).join(' · ');
  let img = '';
  if (typeof a.image === 'string') {
    const name = `frame-${String(++n).padStart(4, '0')}-${ms(e).toFixed(0)}ms.jpg`;
    writeFileSync(join(out, name), Buffer.from(a.image.split(',')[1], 'base64'));
    img = name;
  }
  rows.push({ t: ms(e).toFixed(1), phase: phaseAt(e.ts), layers, engine: a.engineSerial, lift: a.liftSerial, img });
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
writeFileSync(join(out, 'index.html'), `<!doctype html><meta charset="utf-8"><title>${esc(basename(file))} frames</title>
<style>body{font:12px system-ui;background:#1e1e1e;color:#ddd;margin:16px}.f{display:inline-block;margin:0 8px 12px 0;vertical-align:top;width:370px}
img{display:block;max-width:360px;border:1px solid #444}.m{color:#9ab;margin-top:2px}</style>
<h1>${esc(basename(file))}: ${rows.length} screen changes</h1>
${rows.map((r) => `<div class="f">${r.img ? `<img src="${r.img}">` : '<i>(no picture kept)</i>'}<div><b>${r.t} ms</b> ${esc(r.phase)}</div><div class="m">engine #${r.engine} · lift #${r.lift}</div><div class="m">${esc(r.layers)}</div></div>`).join('\n')}`);
console.log(`${rows.length} screen changes, ${n} pictures -> ${join(out, 'index.html')}`);
