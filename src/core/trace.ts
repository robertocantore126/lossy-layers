/**
 * A tracer that writes Chrome's Trace Event Format.
 *
 * Off by default, and close to free while off: every entry point checks one
 * flag and returns. Switched on (from the console, `lossy.trace.start()`, or
 * with `?trace` in the URL) it records what each frame did: the area
 * composited, how many layers were drawn or skipped, how many cache tiles had
 * to be rebuilt, every encode and every pass of it, tool strokes, undo, file
 * loads, and the browser's own long-task reports.
 *
 * The saved JSON opens as a timeline in Chrome DevTools (Performance, then
 * "Load profile"), in https://ui.perfetto.dev, or in chrome://tracing. While
 * tracing, spans are also mirrored as User Timing measures, so a DevTools
 * recording made at the same time shows them in its Timings track alongside
 * the browser's own work.
 *
 * Format reference: the "Trace Event Format" document from the Chromium
 * project. Timestamps are microseconds from page load.
 */

import { flag } from './flags';

export type TraceArgs = Record<string, unknown>;

interface TraceEvent {
  name: string;
  cat: string;
  ph: 'X' | 'i' | 'C' | 'M';
  ts: number;
  dur?: number;
  pid: number;
  tid: number;
  s?: 'g' | 'p' | 't';
  args?: TraceArgs;
}

export interface WorkerTiming {
  name: string;
  startTimeOriginMs: number;
  durationMs: number;
  worker?: string;
  args?: TraceArgs;
}

/** Tracks shown as separate rows in the viewer. */
export const Track = {
  /** The UI thread: frames, compositing, panels, input. */
  main: 1,
  /**
   * Encodes run across awaits and overlap frames, and a viewer only nests
   * complete events properly within one track, so they get their own.
   */
  encode: 2,
  /** What the browser itself reports, such as long tasks. */
  browser: 3,
} as const;

const PID = 1;
/** Enough for many minutes of drawing; the oldest half goes beyond that. */
const MAX_EVENTS = 200_000;

type End = (args?: TraceArgs) => void;
const noop: End = () => {};

function now(): number {
  return performance.now() * 1000;
}

/**
 * Pixels allocated on a span's behalf, counted by the canvas module.
 *
 * Milliseconds alone cannot say why a gesture lagged: the expensive paths in
 * this app allocate document-sized canvases, and a span that spends 4 ms and
 * 320 MB is a different bug from one that spends 40 ms and nothing. Counting
 * pixels where they are allocated costs one call per canvas, so it is cheap
 * enough to leave in, and it needs no call site to pass a label around.
 */
export interface Allocation {
  canvases: number;
  px: number;
  bytes: number;
}

interface OpenSpan {
  name: string;
  cat: string;
  alloc: Allocation;
}

/** Set while tracing: the canvas module reports every allocation here. */
let allocSink: ((px: number, what: 'canvas' | 'resize') => void) | null = null;

/** Called by `canvas.ts`; a no-op unless a trace is recording. */
export function trackAllocation(px: number, what: 'canvas' | 'resize'): void {
  allocSink?.(px, what);
}

class Tracer {
  /** Read by every call site; keep the check this cheap. */
  enabled = false;
  private events: TraceEvent[] = [];
  private dropped = 0;
  private startedAt = 0;
  private observer: PerformanceObserver | null = null;
  private gcObserver: PerformanceObserver | null = null;
  private heapTimer: ReturnType<typeof setInterval> | null = null;
  private pageTimeOriginMs = performance.timeOrigin;
  private remotePids = new Map<string, number>();
  private remoteNames = new Map<number, string>();
  private nextRemotePid = 2;
  /** Saved alongside the events, under `metadata.diagnostics`. */
  private extra: TraceArgs = {};
  /**
   * Spans currently open, innermost last, so an allocation is charged to the
   * span it happened under. Spans may close out of order (they cross awaits),
   * so each one looks itself up rather than assuming a stack.
   */
  private open: OpenSpan[] = [];

  /** Keep `value` in the saved trace under `key` (a report, screenshots). */
  attach(key: string, value: unknown): void {
    this.extra[key] = value;
  }

  /**
   * Called with true when a trace starts and false when it stops, so a
   * recorder that costs something per frame (the screen recorder) runs only
   * while one is being taken. Returns the unsubscribe.
   */
  watch(fn: (on: boolean) => void): () => void {
    this.watchers.add(fn);
    return () => { this.watchers.delete(fn); };
  }
  private watchers = new Set<(on: boolean) => void>();
  private notify(on: boolean): void {
    for (const fn of this.watchers) { try { fn(on); } catch { /* A broken watcher must not stop the trace. */ } }
  }

  start(): string {
    if (this.enabled) return 'Already tracing.';
    this.enabled = true;
    this.startedAt = now();
    this.pageTimeOriginMs = performance.timeOrigin;
    this.open = [];
    allocSink = (px, what) => this.allocation(px, what);
    this.observeLongTasks();
    this.observeGc();
    this.observeHeap();
    this.instrumentReadbacks();
    this.instant('trace.start', 'trace');
    this.notify(true);
    return 'Tracing. Use the app, then lossy.trace.stop() and lossy.trace.download().';
  }

  stop(): string {
    if (!this.enabled) return 'Not tracing.';
    this.instant('trace.stop', 'trace');
    this.enabled = false;
    allocSink = null;
    this.open = [];
    this.observer?.disconnect();
    this.observer = null;
    this.gcObserver?.disconnect();
    this.gcObserver = null;
    if (this.heapTimer !== null) clearInterval(this.heapTimer);
    this.heapTimer = null;
    for (const restore of this.readbackRestores.splice(0)) restore();
    this.notify(false);
    return `Stopped with ${this.events.length} events. lossy.trace.download() saves them.`;
  }

  clear(): void {
    this.events = [];
    this.dropped = 0;
    this.extra = {};
    this.open = [];
    this.remotePids.clear();
    this.remoteNames.clear();
    this.nextRemotePid = 2;
  }

  /** Charge one allocation to the span open now, if any. */
  private allocation(px: number, what: 'canvas' | 'resize'): void {
    const span = this.open[this.open.length - 1];
    if (!span) return;
    span.alloc.canvases++;
    span.alloc.px += px;
    span.alloc.bytes += px * 4;
    void what;
  }

  /**
   * Open a span; call the returned function to close it, optionally adding
   * arguments known only at the end. Spans may cross awaits.
   */
  begin(name: string, cat: string, args?: TraceArgs, tid: number = Track.main): End {
    if (!this.enabled) return noop;
    const ts = now();
    const span: OpenSpan = { name, cat, alloc: { canvases: 0, px: 0, bytes: 0 } };
    this.open.push(span);
    return (more) => {
      const end = now();
      if (this.open[this.open.length - 1] === span) {
        this.open.pop();
      } else {
        const at = this.open.lastIndexOf(span);
        if (at >= 0) this.open.splice(at, 1);
      }
      // Pixels allocated under this span are part of what it cost.
      const alloc = span.alloc.canvases
        ? { canvases: span.alloc.canvases, px: span.alloc.px, mb: +(span.alloc.bytes / 1048576).toFixed(1) }
        : null;
      let merged: TraceArgs | undefined;
      if (!alloc && !more) {
        merged = args;
      } else if (!alloc && !args) {
        merged = more;
      } else {
        merged = { ...args, ...(alloc ? { alloc } : null), ...more };
      }
      this.push({
        name, cat, ph: 'X', ts, dur: end - ts, pid: PID, tid,
        args: merged,
      });
      // Mirror into User Timing only when explicitly enabled (avoids structured-cloning
      // detail and retaining every measure in Chrome's Performance buffer).
      if (flag('traceUserTiming')) {
        try {
          performance.measure(`${cat}:${name}`, { start: ts / 1000, end: end / 1000, detail: args });
        } catch {
          /* older browsers without the options form */
        }
      }
    };
  }

  /**
   * Record a span whose duration is known from outside this call: a frame gap,
   * or work measured by the browser. Timestamps are milliseconds, as
   * `performance.now()` reports them.
   */
  at(name: string, cat: string, startMs: number, durMs: number, args?: TraceArgs, tid: number = Track.main): void {
    if (!this.enabled) return;
    this.push({ name, cat, ph: 'X', ts: startMs * 1000, dur: durMs * 1000, pid: PID, tid, args });
  }

  /** Add a span measured in a worker's clock, aligned by its time origin. */
  remoteSpan(worker: string, timing: WorkerTiming, args?: TraceArgs): void {
    if (!this.enabled || !Number.isFinite(timing.startTimeOriginMs) || !Number.isFinite(timing.durationMs)) return;
    let pid = this.remotePids.get(worker);
    if (pid === undefined) {
      pid = this.nextRemotePid++;
      this.remotePids.set(worker, pid);
      this.remoteNames.set(pid, worker);
    }
    this.push({
      name: timing.name,
      cat: 'worker',
      ph: 'X',
      ts: (timing.startTimeOriginMs - this.pageTimeOriginMs) * 1000,
      dur: timing.durationMs * 1000,
      pid,
      tid: 1,
      args: { ...timing.args, ...args },
    });
  }

  /** Export local spans with absolute timestamps for a parent thread's trace. */
  workerSpans(worker = 'Worker'): WorkerTiming[] {
    return this.events.flatMap(event => event.ph === 'X' ? [{
      name: event.name,
      startTimeOriginMs: performance.timeOrigin + event.ts / 1000,
      durationMs: (event.dur ?? 0) / 1000,
      worker: event.pid === PID ? worker : this.remoteNames.get(event.pid) ?? worker,
      args: event.args,
    }] : []);
  }

  /** Count a synchronous canvas readback. Called by the temporary API wrapper. */
  readback(startMs: number, durationMs: number, width: number, height: number): void {
    this.at('getImageData', 'canvas-readback', startMs, durationMs, {
      width,
      height,
      pixels: Math.max(0, width) * Math.max(0, height),
    });
  }

  /** A span around a synchronous function. */
  span<T>(name: string, cat: string, fn: () => T, args?: TraceArgs): T {
    if (!this.enabled) return fn();
    const end = this.begin(name, cat, args);
    try {
      return fn();
    } finally {
      end();
    }
  }

  /** A point in time: a click, an undo, a file dropped. */
  instant(name: string, cat: string, args?: TraceArgs, tid: number = Track.main): void {
    if (!this.enabled) return;
    this.push({ name, cat, ph: 'i', s: 't', ts: now(), pid: PID, tid, args });
  }

  /** A value plotted over time, such as layer count or heap size. */
  counter(name: string, values: Record<string, number>): void {
    if (!this.enabled) return;
    this.push({ name, cat: 'counter', ph: 'C', ts: now(), pid: PID, tid: Track.main, args: values });
  }

  get size(): number {
    return this.events.length;
  }

  /** Milliseconds since the trace started, for a caller timing its own work. */
  get elapsedMs(): number {
    return this.enabled ? (now() - this.startedAt) / 1000 : 0;
  }

  /** The whole trace, ready for `JSON.stringify`. */
  toJSON(): { traceEvents: TraceEvent[]; displayTimeUnit: 'ms'; metadata: TraceArgs } {
    const meta = (tid: number, name: string): TraceEvent =>
      ({ name: 'thread_name', cat: '__metadata', ph: 'M', ts: 0, pid: PID, tid, args: { name } });
    return {
      traceEvents: [
        { name: 'process_name', cat: '__metadata', ph: 'M', ts: 0, pid: PID, tid: 0, args: { name: 'Lossy' } },
        meta(Track.main, 'Main thread'),
        meta(Track.encode, 'Encode'),
        meta(Track.browser, 'Browser'),
        ...[...this.remoteNames].flatMap(([pid, name]) => [
          { name: 'process_name', cat: '__metadata', ph: 'M' as const, ts: 0, pid, tid: 0, args: { name } },
          { name: 'thread_name', cat: '__metadata', ph: 'M' as const, ts: 0, pid, tid: 1, args: { name } },
        ]),
        ...this.events,
      ],
      displayTimeUnit: 'ms',
      metadata: {
        app: 'lossy-layers',
        userAgent: navigator.userAgent,
        devicePixelRatio: globalThis.devicePixelRatio ?? 1,
        hardwareConcurrency: navigator.hardwareConcurrency,
        startedAtUs: this.startedAt,
        droppedEvents: this.dropped,
        savedAt: new Date().toISOString(),
        ...(Object.keys(this.extra).length ? { diagnostics: this.extra } : {}),
      },
    };
  }

  /** Summed time and call count per span name, for a quick look in the console. */
  summary(): Record<string, { count: number; totalMs: number; maxMs: number }> {
    const out: Record<string, { count: number; totalMs: number; maxMs: number }> = {};
    for (const e of this.events) {
      if (e.ph !== 'X') continue;
      const key = `${e.cat}:${e.name}`;
      const s = (out[key] ??= { count: 0, totalMs: 0, maxMs: 0 });
      const ms = (e.dur ?? 0) / 1000;
      s.count++;
      s.totalMs = Math.round((s.totalMs + ms) * 100) / 100;
      s.maxMs = Math.max(s.maxMs, Math.round(ms * 100) / 100);
    }
    return out;
  }

  private push(e: TraceEvent): void {
    if (this.events.length >= MAX_EVENTS) {
      const cut = MAX_EVENTS / 2;
      this.events.splice(0, cut);
      this.dropped += cut;
    }
    this.events.push(e);
  }

  /** The browser's own report of anything that blocked the page for 50 ms or more. */
  private observeLongTasks(): void {
    if (typeof PerformanceObserver === 'undefined') return;
    if (!PerformanceObserver.supportedEntryTypes?.includes('longtask')) return;
    this.observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        this.push({
          name: 'long task', cat: 'browser', ph: 'X',
          ts: entry.startTime * 1000, dur: entry.duration * 1000,
          pid: PID, tid: Track.browser,
          args: { attribution: entry.name },
        });
      }
    });
    this.observer.observe({ type: 'longtask' });
  }

  private observeGc(): void {
    if (typeof PerformanceObserver === 'undefined' || !PerformanceObserver.supportedEntryTypes?.includes('gc')) {
      this.extra.gcEvents = { available: false, note: 'This browser does not expose GC PerformanceObserver entries.' };
      return;
    }
    try {
      this.gcObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const detail = entry as PerformanceEntry & { kind?: number; usedHeapSizeBefore?: number; usedHeapSizeAfter?: number };
          this.push({
            name: 'garbage collection',
            cat: 'browser',
            ph: 'X',
            ts: entry.startTime * 1000,
            dur: entry.duration * 1000,
            pid: PID,
            tid: Track.browser,
            args: {
              ...(detail.kind === undefined ? {} : { kind: detail.kind }),
              ...(detail.usedHeapSizeBefore === undefined ? {} : { heapBefore: detail.usedHeapSizeBefore }),
              ...(detail.usedHeapSizeAfter === undefined ? {} : { heapAfter: detail.usedHeapSizeAfter }),
            },
          });
        }
      });
      this.gcObserver.observe({ type: 'gc' });
      this.extra.gcEvents = { available: true };
    } catch (error) {
      this.gcObserver?.disconnect();
      this.gcObserver = null;
      this.extra.gcEvents = { available: false, note: `GC observation was rejected: ${String(error)}` };
    }
  }

  private observeHeap(): void {
    if (!('memory' in performance)) {
      this.extra.heapSamples = { available: false };
      return;
    }
    this.extra.heapSamples = { available: true, intervalMs: 1000, gcPauseTimingAvailable: false };
    const sample = () => {
      const heap = heapMb();
      if (heap !== null) this.counter('JS heap', { usedMb: heap });
    };
    sample();
    this.heapTimer = setInterval(sample, 1000);
  }

  private readbackRestores: (() => void)[] = [];

  private instrumentReadbacks(): void {
    const scope = globalThis as typeof globalThis & {
      CanvasRenderingContext2D?: { prototype: CanvasRenderingContext2D };
      OffscreenCanvasRenderingContext2D?: { prototype: OffscreenCanvasRenderingContext2D };
    };
    const prototypes = new Set<object>();
    if (scope.CanvasRenderingContext2D) prototypes.add(scope.CanvasRenderingContext2D.prototype);
    if (scope.OffscreenCanvasRenderingContext2D) prototypes.add(scope.OffscreenCanvasRenderingContext2D.prototype);
    for (const raw of prototypes) {
      const prototype = raw as { getImageData: CanvasRenderingContext2D['getImageData'] };
      const original = prototype.getImageData;
      const wrapped: CanvasRenderingContext2D['getImageData'] = function (
        this: CanvasRenderingContext2D,
        ...args: Parameters<CanvasRenderingContext2D['getImageData']>
      ): ImageData {
        const started = performance.now();
        try {
          return Reflect.apply(original, this, args) as ImageData;
        } finally {
          tracer.readback(started, performance.now() - started, args[2], args[3]);
        }
      };
      try {
        prototype.getImageData = wrapped;
        if (prototype.getImageData !== wrapped) continue;
      } catch {
        continue;
      }
      this.readbackRestores.push(() => {
        if (prototype.getImageData === wrapped) prototype.getImageData = original;
      });
    }
  }
}

export const tracer = new Tracer();

/** JS heap in MB where the browser reports it (Chromium only), else null. */
export function heapMb(): number | null {
  const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return m ? Math.round(m.usedJSHeapSize / 1048576) : null;
}
