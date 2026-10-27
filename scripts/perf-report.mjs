// Turn a Lossy Layers trace into a report that says why something lagged.
//
//   node scripts/perf-report.mjs <trace.json> [--out stress-output] [--label name] [--print]
//
// A trace lists spans; it does not say which span each stall belongs to, and
// reading a 40 MB .cpuprofile to answer "what made the wand slow" is work an
// assistant should not have to do. This reads the trace, nests the spans,
// computes self time, attributes every long task and every missed frame to the
// span that was running, and writes one small JSON that answers:
//
//   - which tool action cost what (gesture → its spans → its pixels),
//   - which spans were running when the page stalled,
//   - how many frames were lost, and inside which action.
//
// Spans may close out of order (they cross awaits), so nesting is inferred from
// timestamps: a span is a child of the last one still open when it started.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FRAME_BUDGET_MS = 1000 / 60;
/** Spans the browser or the app records as stalls, not as work. */
const LAG = new Set(['long task', 'frame gap']);
/** Top-N lists: enough to find the culprit, short enough for a model to read. */
const TOP = 12;

function r1(n) {
  return Math.round(n * 10) / 10;
}

function stats(xs) {
  if (!xs.length) return { n: 0 };
  const s = [...xs].sort((a, b) => a - b);
  const q = (f) => r1(s[Math.min(s.length - 1, Math.max(0, Math.ceil(s.length * f) - 1))]);
  return { n: s.length, p50: q(0.5), p90: q(0.9), max: r1(s[s.length - 1]), total: r1(s.reduce((a, b) => a + b, 0)) };
}

function spansOf(trace) {
  const events = (trace.traceEvents ?? []).filter((e) => e.ph === 'X' && e.cat !== '__metadata');
  // Stable by start, longest first at the same instant: a container opens
  // before its children, and ties resolve outward.
  return events.sort((a, b) => a.ts - b.ts || (b.dur ?? 0) - (a.dur ?? 0));
}

/**
 * Parent index per span, from timestamps alone.
 *
 * Stall spans are placed but never pushed: a long task that outlives the span
 * that caused it would otherwise swallow everything after it.
 */
function nest(spans) {
  const parent = new Array(spans.length).fill(-1);
  const stack = [];
  for (let i = 0; i < spans.length; i++) {
    const start = spans[i].ts;
    while (stack.length) {
      const top = spans[stack[stack.length - 1]];
      if (top.ts + (top.dur ?? 0) <= start) stack.pop();
      else break;
    }
    parent[i] = stack.length ? stack[stack.length - 1] : -1;
    if (!LAG.has(spans[i].name)) stack.push(i);
  }
  return parent;
}

function labelOf(span) {
  return `${span.cat}:${span.name}`;
}

function buildReport(trace, opts = {}) {
  const spans = spansOf(trace);
  const parent = nest(spans);
  const kids = new Map();
  const childMs = new Array(spans.length).fill(0);
  for (let i = 0; i < spans.length; i++) {
    const p = parent[i];
    if (p < 0) continue;
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(i);
    childMs[p] += spans[i].dur ?? 0;
  }
  const self = spans.map((s, i) => Math.max(0, (s.dur ?? 0) / 1000 - childMs[i] / 1000));
  const startTs = spans.find((s) => s.name === 'trace.start')?.ts ?? spans[0]?.ts ?? 0;
  const at = (i) => r1((spans[i].ts - startTs) / 1000);
  const endOfTrace = r1(Math.max(0, ...spans.map((s) => (s.ts - startTs + (s.dur ?? 0)) / 1000)));

  const inside = (fromMs, toMs) => spans.map((_, i) => i).filter((i) => at(i) >= fromMs && at(i) < toMs);

  const allocationOf = (indices) => {
    let canvases = 0, px = 0, mb = 0;
    for (const i of indices) {
      const a = spans[i].args?.alloc;
      if (!a) continue;
      canvases += a.canvases ?? 0;
      px += a.px ?? 0;
      mb += a.mb ?? 0;
    }
    return canvases ? { canvases, px, mb: r1(mb) } : null;
  };

  const lagOf = (indices) => {
    const set = new Set(indices);
    const longTasks = [], gaps = [];
    const attribution = new Map();
    for (const i of indices) {
      const span = spans[i];
      if (!LAG.has(span.name)) continue;
      const ms = (span.dur ?? 0) / 1000;
      (span.name === 'long task' ? longTasks : gaps).push(ms);
      // The stall belongs to whatever was open when it started; that is the
      // answer to "what caused it", and it needs no call site to cooperate.
      const owner = parent[i] >= 0 && set.has(parent[i]) ? labelOf(spans[parent[i]]) : '(outside any span)';
      const entry = attribution.get(owner) ?? { span: owner, longTasks: 0, longTaskMs: 0, frameGaps: 0, frameGapMs: 0 };
      if (span.name === 'long task') { entry.longTasks++; entry.longTaskMs += ms; }
      else { entry.frameGaps++; entry.frameGapMs += ms; }
      attribution.set(owner, entry);
    }
    const dropped = gaps.reduce((sum, gap) => sum + Math.max(0, gap - FRAME_BUDGET_MS) / FRAME_BUDGET_MS, 0);
    return {
      longTasks: stats(longTasks),
      frameGaps: stats(gaps),
      lostFrames: Math.round(dropped),
      attribution: [...attribution.values()]
        .map((e) => ({ span: e.span, longTasks: e.longTasks, longTaskMs: r1(e.longTaskMs), frameGaps: e.frameGaps, frameGapMs: r1(e.frameGapMs) }))
        .sort((a, b) => b.longTaskMs + b.frameGapMs - (a.longTaskMs + a.frameGapMs))
        .slice(0, TOP),
    };
  };

  const topSpansOf = (indices) => {
    const groups = new Map();
    for (const i of indices) {
      const span = spans[i];
      if (LAG.has(span.name)) continue;
      const key = labelOf(span);
      const g = groups.get(key) ?? { span: key, dur: [], self: [], px: 0 };
      g.dur.push((span.dur ?? 0) / 1000);
      g.self.push(self[i]);
      g.px += span.args?.alloc?.px ?? 0;
      groups.set(key, g);
    }
    return [...groups.values()]
      .map((g) => ({ span: g.span, ...stats(g.dur), self: r1(g.self.reduce((a, b) => a + b, 0)), px: g.px || undefined }))
      .sort((a, b) => (b.total ?? 0) - (a.total ?? 0) || (b.self ?? 0) - (a.self ?? 0))
      .slice(0, TOP);
  };

  const toolsOf = (indices) => {
    const byTool = new Map();
    for (const i of indices) {
      const span = spans[i];
      if (span.name !== 'gesture') continue;
      const tool = span.args?.tool ?? '?';
      const g = byTool.get(tool) ?? { tool, gestures: 0, ms: [], events: 0, alloc: { canvases: 0, px: 0, mb: 0 }, lag: { longTasks: 0, frameGaps: 0, ms: 0 } };
      g.gestures++;
      g.ms.push((span.dur ?? 0) / 1000);
      g.events += Number(span.args?.events ?? 0);
      const a = span.args?.alloc;
      if (a) { g.alloc.canvases += a.canvases ?? 0; g.alloc.px += a.px ?? 0; g.alloc.mb += a.mb ?? 0; }
      // Everything under the gesture, stalls included.
      const stack = [...(kids.get(i) ?? [])];
      while (stack.length) {
        const k = stack.pop();
        if (spans[k].name === 'long task') { g.lag.longTasks++; g.lag.ms += (spans[k].dur ?? 0) / 1000; }
        if (spans[k].name === 'frame gap') { g.lag.frameGaps++; g.lag.ms += (spans[k].dur ?? 0) / 1000; }
        const its = spans[k].args?.alloc;
        if (its) { g.alloc.canvases += its.canvases ?? 0; g.alloc.px += its.px ?? 0; g.alloc.mb += its.mb ?? 0; }
        for (const c of kids.get(k) ?? []) stack.push(c);
      }
      byTool.set(tool, g);
    }
    return [...byTool.values()].map((g) => ({
      tool: g.tool,
      gestures: g.gestures,
      gestureMs: stats(g.ms),
      pointerEvents: g.events,
      alloc: g.alloc.canvases ? { canvases: g.alloc.canvases, px: g.alloc.px, mb: r1(g.alloc.mb) } : null,
      stall: { longTasks: g.lag.longTasks, frameGaps: g.lag.frameGaps, ms: r1(g.lag.ms) },
    }));
  };

  const windowReport = (fromMs, toMs) => {
    const indices = inside(fromMs, toMs);
    const frames = indices.filter((i) => spans[i].name === 'frame').map((i) => (spans[i].dur ?? 0) / 1000);
    return {
      fromMs,
      toMs,
      frames: stats(frames),
      ...lagOf(indices),
      gestures: toolsOf(indices),
      topSpans: topSpansOf(indices),
      alloc: allocationOf(indices),
    };
  };

  const scenarios = (trace.metadata?.diagnostics?.scenarios ?? []).map((s) =>
    ({ name: s.name, ...(s.note ? { note: s.note } : {}), ...windowReport(r1(s.startMs), r1(s.endMs)) }));

  const overall = windowReport(0, endOfTrace + 1);
  const selfTime = spans
    .map((s, i) => ({ span: labelOf(s), selfMs: r1(self[i]), durMs: r1((s.dur ?? 0) / 1000) }))
    .filter((s) => !LAG.has(s.span.split(':')[1]))
    .sort((a, b) => b.selfMs - a.selfMs)
    .slice(0, TOP);

  const diagnostics = trace.metadata?.diagnostics ?? {};
  const warnings = (diagnostics.console ?? []).filter((c) => c.level === 'perf warning').map((c) => c.message);

  return {
    schema: 'lossy-perf/1',
    label: opts.label ?? basename(opts.source ?? 'trace', extname(opts.source ?? 'trace')),
    source: opts.source ?? null,
    capturedAt: new Date().toISOString(),
    frameBudgetMs: r1(FRAME_BUDGET_MS),
    trace: {
      spans: spans.length,
      windowMs: endOfTrace,
      // Async spans overlap their siblings, so a total can exceed the window.
      caveat: 'span totals add up every span; overlapping async spans (workers, encodes) make a total larger than the wall time',
    },
    environment: diagnostics.environment ?? null,
    document: diagnostics.start?.document ?? null,
    overall,
    scenarios,
    selfTime,
    warnings,
  };
}

function line(label, n, pad = 22) {
  return String(n).padEnd(pad) + label;
}

/** The report as a few lines a person can read in a terminal. */
export function summarize(report) {
  const out = [];
  const doc = report.document;
  out.push(`# ${report.label} — ${report.trace.spans} spans over ${report.trace.windowMs} ms`);
  if (doc) out.push(`document ${doc.width}x${doc.height}, ${doc.layers} layers`);
  const frames = report.overall.frames;
  out.push(`frames ${frames.n ?? 0} (p50 ${frames.p50 ?? 0} / p90 ${frames.p90 ?? 0} / max ${frames.max ?? 0} ms), ` +
    `lost ${report.overall.lostFrames}, long tasks ${report.overall.longTasks.n ?? 0} (${r1(report.overall.longTasks.total ?? 0)} ms)`);
  const blocks = report.scenarios.length ? report.scenarios : [{ name: 'whole trace', ...report.overall }];
  for (const b of blocks) {
    out.push('');
    out.push(`## ${b.name}  ${b.fromMs ?? 0}–${b.toMs ?? report.trace.windowMs} ms${b.note ? ` — ${b.note}` : ''}`);
    out.push(`   frames ${b.frames.n ?? 0} (p90 ${b.frames.p90 ?? 0} ms) | lost ${b.lostFrames} | ` +
      `long tasks ${b.longTasks.n ?? 0} | ${b.alloc ? `allocated ${b.alloc.canvases} canvases, ${b.alloc.mb} MB` : 'no allocations'}`);
    for (const t of b.gestures ?? []) {
      out.push(`   ${line('gestures', t.gestures, 4)}${t.tool.padEnd(14)} ` +
        `p50 ${t.gestureMs.p50} / p90 ${t.gestureMs.p90} / max ${t.gestureMs.max} ms` +
        `${t.alloc ? `, ${t.alloc.mb} MB in ${t.alloc.canvases} canvases` : ''}` +
        `${t.stall.frameGaps ? `, ${t.stall.frameGaps} frame gaps` : ''}`);
    }
    const top = (b.topSpans ?? []).slice(0, 5);
    if (top.length) out.push('   most time: ' + top.map((s) => `${s.span} ${s.total}ms`).join(', '));
    const lag = (b.attribution ?? []).slice(0, 4);
    if (lag.length) out.push('   stalls under: ' + lag.map((a) => `${a.span} (${r1(a.longTaskMs + a.frameGapMs)}ms)`).join(', '));
  }
  if (report.warnings.length) {
    out.push('');
    out.push('warnings: ' + report.warnings.join(' | '));
  }
  return out.join('\n');
}

export function writeReport(trace, opts = {}) {
  const report = buildReport(trace, opts);
  const dir = resolve(opts.out ?? 'stress-output');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = resolve(dir, `perf-${report.label}-${stamp}.json`);
  writeFileSync(path, JSON.stringify(report, null, 2) + '\n');
  return { report, path };
}

function main() {
  const args = process.argv.slice(2);
  // The first token that is not a flag, and not the value of one.
  const taking = new Set(['--label', '--out']);
  let file;
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) { if (taking.has(args[i])) i++; continue; }
    file = args[i];
    break;
  }
  if (!file) {
    console.error('usage: node scripts/perf-report.mjs <trace.json> [--out dir] [--label name]');
    process.exit(1);
  }
  if (!existsSync(file)) {
    console.error(`perf-report: no such trace: ${file}`);
    process.exit(1);
  }
  const value = (name) => {
    const inline = args.find((a) => a.startsWith(`${name}=`));
    if (inline) return inline.slice(name.length + 1);
    const at = args.indexOf(name);
    const next = at >= 0 ? args[at + 1] : undefined;
    return next && !next.startsWith('--') ? next : undefined;
  };
  const label = value('--label');
  const out = value('--out');
  const trace = JSON.parse(readFileSync(file, 'utf8'));
  const { report, path } = writeReport(trace, { label, out, source: file });
  console.log(summarize(report));
  console.log(`\nreport: ${path}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
