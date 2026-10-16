// Summarize a Lossy Layers trace and extract its screenshots.
//
//   node scripts/read-trace.mjs <trace.json> [outDir]
//
// Writes summary.txt and the PNGs kept under metadata.diagnostics (markers,
// and the view / exact / difference images of the closing check) into
// outDir (default: <trace name>-report next to the trace).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const file = process.argv[2];
if (!file) { console.error('usage: node scripts/read-trace.mjs <trace.json> [outDir]'); process.exit(1); }
const trace = JSON.parse(readFileSync(file, 'utf8'));
const out = process.argv[3] ?? join(dirname(file), basename(file, '.json') + '-report');
mkdirSync(out, { recursive: true });

const events = trace.traceEvents ?? [];
const meta = trace.metadata ?? {};
const d = meta.diagnostics ?? {};
const t0 = events.find((e) => e.name === 'trace.start')?.ts ?? 0;
const ms = (ts) => ((ts - t0) / 1000).toFixed(0);
const lines = [];
const say = (...a) => lines.push(a.join(' '));
const png = (name, url) => { if (typeof url !== 'string' || !url.startsWith('data:image/png')) return null; writeFileSync(join(out, name), Buffer.from(url.split(',')[1], 'base64')); return name; };
const strip = (o) => JSON.parse(JSON.stringify(o ?? null, (k, v) => (typeof v === 'string' && v.startsWith('data:') ? `<${v.length} chars>` : v)));

say('# Trace', basename(file), 'saved', meta.savedAt ?? '?');
const env = d.environment ?? {};
say('dpr', env.devicePixelRatio ?? meta.devicePixelRatio, '| window', JSON.stringify(env.window), '| gpu', env.gpu?.renderer ?? '?', '| cores', env.cores ?? meta.hardwareConcurrency, '| memory GB', env.deviceMemoryGb ?? '?');
const off = Object.entries(env.flags ?? {}).filter(([, v]) => v === false).map(([k]) => k);
if (off.length) say('flags off:', off.join(', '));

for (const key of ['start', 'stop']) {
  const s = d[key]; if (!s) continue;
  say(`\n## ${key}`);
  say('app', JSON.stringify(s.app));
  say('view', JSON.stringify(s.view), 'canvas', JSON.stringify(s.canvas));
  const doc = s.document ?? {};
  say('document', `${doc.width}x${doc.height}`, doc.layers, 'layers', JSON.stringify(doc.kinds), 'styled', doc.styled, 'clipped', doc.clipped, 'masked', doc.masked);
  say('active', JSON.stringify(doc.active));
  say('renderer', JSON.stringify(s.renderer));
}

// Spans by name.
const spans = {};
for (const e of events) if (e.ph === 'X') (spans[e.name] ??= []).push(e.dur / 1000);
say('\n## spans (n, p50, p90, max, total ms)');
for (const [name, a] of Object.entries(spans).sort((x, y) => y[1].reduce((p, q) => p + q, 0) - x[1].reduce((p, q) => p + q, 0))) {
  a.sort((x, y) => x - y);
  const q = (f) => a[Math.min(a.length - 1, Math.floor(a.length * f))].toFixed(1);
  say(name.padEnd(28), String(a.length).padStart(5), q(0.5).padStart(8), q(0.9).padStart(8), a.at(-1).toFixed(1).padStart(8), a.reduce((p, x) => p + x, 0).toFixed(0).padStart(8));
}

// Zoom over time, from the view counter.
const views = events.filter((e) => e.name === 'view' && e.ph === 'C');
if (views.length) {
  const scales = [...new Set(views.map((e) => e.args.scale.toFixed(3)))];
  say('\n## view scales seen', scales.join(' '), '| compressed mode frames', views.filter((e) => e.args.compressed).length);
}

say('\n## slow events (> 100 ms)');
for (const e of events.filter((e) => e.ph === 'X' && e.dur > 100_000).sort((a, b) => a.ts - b.ts)) {
  const a = { ...e.args }; delete a.work;
  say(ms(e.ts).padStart(7), e.name.padEnd(20), (e.dur / 1000).toFixed(0).padStart(6), JSON.stringify(a).slice(0, 160));
}

const changes = events.filter((e) => e.name === 'command' || e.name === 'layers changed');
if (changes.length) { say('\n## commands and layer changes'); for (const e of changes) say(ms(e.ts).padStart(7), e.name, JSON.stringify(e.args).slice(0, 300)); }

if (d.console?.length) { say('\n## console'); for (const c of d.console) say(ms(c.at * 1000), c.level, c.message.slice(0, 300)); }

if (d.markers?.length) {
  say('\n## markers');
  for (const m of d.markers) {
    const shot = png(`marker-${m.n}.png`, m.screenshot);
    say(`marker ${m.n} at ${ms(m.at * 1000)} ms`, m.note ? `"${m.note}"` : '', shot ? `-> ${shot}` : '');
    say('  app', JSON.stringify(m.state?.app));
    say('  view', JSON.stringify(m.state?.view), 'active', JSON.stringify(m.state?.document?.active));
    say('  renderer', JSON.stringify(m.state?.renderer));
    const near = events.filter((e) => e.ph === 'X' && Math.abs(e.ts - m.at * 1000) < 1_000_000 && e.dur > 16_000);
    for (const e of near) say('  near', ms(e.ts), e.name, (e.dur / 1000).toFixed(0), 'ms');
  }
}

if (d.check) {
  say('\n## view vs exact');
  const c = d.check;
  say(JSON.stringify(strip({ ...c, view: undefined, exact: undefined, difference: undefined })));
  for (const k of ['view', 'exact', 'difference']) { const n = png(`check-${k}.png`, c[k]); if (n) say('  ->', n); }
}

writeFileSync(join(out, 'summary.txt'), lines.join('\n') + '\n');
console.log(lines.join('\n'));
console.log(`\nWritten to ${out}`);
