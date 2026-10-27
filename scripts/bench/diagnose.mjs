// One command for the stress checks: it starts its own dev server, drives the
// real app on the 4096-layer fixture with the tracer and the CPU profiler, and
// writes a report (JSON + Markdown) with the plan's thresholds.
//
// Usage: node scripts/bench/diagnose.mjs [--reps=1] [--base=http://127.0.0.1:5173]
//        [--fixture=path] [--modes=default,gpuCompose,gpuEngine] [--no-view]
//
// Exit code 1 when a phase-3 gate fails (only the gpuEngine runs are judged:
// the other paths are recorded as reference). It never changes a default.
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {existsSync, mkdirSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';

const root = resolve('.');
const args = process.argv.slice(2);
const flag = (name, fallback) => args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const reps = Math.max(1, Number(flag('reps', '1')));
const fixture = resolve(flag('fixture', 'stress-output/lossy-stress-4096-layers-4096px-seed20261014.lossy'));
const modes = flag('modes', 'default,gpuCompose,gpuEngine').split(',').filter(Boolean);
const view = !args.includes('--no-view');
const pause = ms => new Promise(r => setTimeout(r, ms));
const GATES = {lift: 50, release: 150, p50: 8, firstContent: 150, wholeView: 500, longTask: 50};

if (!existsSync(fixture)) throw Error(`Fixture missing: ${fixture}`);

/** A free port for the server this script owns. */
const freePort = () => new Promise((res, rej) => {
  const server = createServer();
  server.once('error', rej);
  server.listen(0, '127.0.0.1', () => { const {port} = server.address(); server.close(() => res(port)); });
});

let server;
async function serve() {
  const given = flag('base');
  if (given) return given;
  const port = await freePort();
  server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {cwd: root, stdio: 'ignore', windowsHide: true});
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(`${base}/`)).ok) return base; } catch {}
    await pause(200);
  }
  throw Error(`dev server did not answer on ${base}`);
}

/** Run one bench and return the report it prints as its last JSON line. */
function run(command, extra, base, timeoutMs = 900000) {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [`scripts/bench/${command}.mjs`, fixture, ...extra], {
      cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, LOSSY_TEST_BASE_URL: base},
    });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); rej(Error(`${command} ${extra.join(' ')} timed out`)); }, timeoutMs);
    child.stdout.on('data', b => out += b);
    child.stderr.on('data', b => err += b);
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return rej(Error(`${command} ${extra.join(' ')} exited ${code}\n${err.slice(-2000)}`));
      try { res(JSON.parse(out.trim().split('\n').at(-1))); } catch { rej(Error(`no JSON from ${command}:\n${out.slice(-2000)}`)); }
    });
  });
}

const checks = [];
const measure = (name, value, threshold, mode, unit = 'ms') => {
  const ok = typeof value === 'number' && Number.isFinite(value) && (threshold === null || value <= threshold);
  checks.push({name, mode, value, threshold, unit, verdict: threshold === null ? 'info' : ok ? 'PASS' : 'FAIL'});
  return ok;
};

/** The phase-3 gates, read from the same fields the bench prints. */
function judgeDrag(mode, label, report) {
  const judge = mode === 'gpuEngine';
  for (const [i, g] of (report.gestures ?? []).entries()) {
    const which = `${label} ${g.kind} ${i + 1}`;
    if (!judge) {
      checks.push({name: `lift ${which}`, mode, value: g.pressToLiftMs, threshold: null, unit: 'ms', verdict: 'info'});
      checks.push({name: `release ${which}`, mode, value: g.releaseToExactMs, threshold: null, unit: 'ms', verdict: 'info'});
      checks.push({name: `p50 ${which}`, mode, value: g.frames?.p50, threshold: null, unit: 'ms', verdict: 'info'});
    } else {
      measure(`lift ${which}`, g.pressToLiftMs, GATES.lift, mode);
      measure(`release ${which}`, g.releaseToExactMs, GATES.release, mode);
      measure(`p50 ${which}`, g.frames?.p50, GATES.p50, mode);
    }
  }
  if (judge) measure(`${label} long tasks > ${GATES.longTask} ms`, report.longTasks?.max ?? 0, GATES.longTask, mode);
  else checks.push({name: `${label} long tasks`, mode, value: report.longTasks?.max ?? 0, threshold: null, unit: 'ms', verdict: 'info'});
}

function judgeView(mode, report) {
  for (const s of report.samples ?? []) {
    const first = s.firstReadyMs, whole = s.elapsedMs;
    if (/new \.\d+ level/.test(s.label)) {
      measure(`view ${s.label} primo contenuto`, first, GATES.firstContent, mode);
      measure(`view ${s.label} vista intera`, whole, GATES.wholeView, mode);
    } else {
      checks.push({name: `view ${s.label}`, mode, value: whole, threshold: null, unit: 'ms', verdict: 'info'});
    }
  }
}

const top = (list, n = 8) => (list ?? []).slice(0, n).map(([name, ms]) => `${ms} ms  ${name}`);

function profileLines(report) {
  const p = report.profile;
  if (!p) return [];
  const lines = [];
  for (const kind of ['main', 'workers']) {
    const part = p[kind];
    if (!part) continue;
    lines.push(`### ${kind} (${part.threads} thread, ${part.busyMs} ms occupati)`, '', 'self:', ...top(part.self), '', 'inclusive:', ...top(part.inclusive, 5), '');
  }
  return lines;
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const base = await serve();
const results = [];
try {
  for (let rep = 1; rep <= reps; rep++) {
    for (const mode of modes) {
      console.error(`[${rep}/${reps}] drag ${mode}`);
      const perf = mode === 'default' ? [] : [`--perf=${mode}`];
      const report = await run('drag', [...perf, '--profile', `--label=diagnose-${mode}-r${rep}`], base);
      judgeDrag(mode, mode, report);
      results.push({rep, bench: 'drag', mode, report});
    }
    if (view && modes.includes('gpuEngine')) {
      console.error(`[${rep}/${reps}] view gpuEngine`);
      const report = await run('view', ['--engine'], base);
      judgeView('gpuEngine', report);
      results.push({rep, bench: 'view', mode: 'gpuEngine', report});
    }
  }
} finally {
  server?.kill();
}

mkdirSync('stress-output', {recursive: true});
const outJson = resolve('stress-output', `diagnose-${stamp}.json`);
writeFileSync(outJson, JSON.stringify({recordedAt: new Date().toISOString(), fixture, reps, modes, gates: GATES, checks, results}, null, 2) + '\n');

const failures = checks.filter(c => c.verdict === 'FAIL');
const md = [`# Diagnosi stress — ${new Date().toISOString()}`, '',
  `Fixture: \`${fixture}\` — ${reps} ripetizioni — modi: ${modes.join(', ')} — gate: ${JSON.stringify(GATES)}`, '',
  `Esito: **${failures.length ? `${failures.length} FAIL` : 'tutti i gate superati'}**`, '',
  '| Check | Modo | Misura | Soglia | Esito |', '|---|---|---:|---:|---|',
  ...checks.map(c => `| ${c.name} | ${c.mode} | ${c.value ?? '-'} ${c.unit} | ${c.threshold ?? '-'} | ${c.verdict} |`), ''];
for (const mode of modes) {
  for (const r of results.filter(r => r.report?.profile && r.mode === mode)) {
    md.push(`## Profilo ${mode} (rep ${r.rep})`, '', ...profileLines(r.report), '');
  }
}
const outMd = resolve('stress-output', `diagnose-${stamp}.md`);
writeFileSync(outMd, md.join('\n') + '\n');

console.log(md.slice(0, md.findIndex(l => l.startsWith('## Profilo'))).join('\n'));
console.log(`\nScritti: ${outMd}\n         ${outJson}`);
process.exitCode = failures.length ? 1 : 0;
