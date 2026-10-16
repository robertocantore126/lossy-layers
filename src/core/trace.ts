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

class Tracer {
  /** Read by every call site; keep the check this cheap. */
  enabled = false;
  private events: TraceEvent[] = [];
  private dropped = 0;
  private startedAt = 0;
  private observer: PerformanceObserver | null = null;
  /** Saved alongside the events, under `metadata.diagnostics`. */
  private extra: TraceArgs = {};

  /** Keep `value` in the saved trace under `key` (a report, screenshots). */
  attach(key: string, value: unknown): void {
    this.extra[key] = value;
  }

  start(): string {
    if (this.enabled) return 'Already tracing.';
    this.enabled = true;
    this.startedAt = now();
    this.observeLongTasks();
    this.instant('trace.start', 'trace');
    return 'Tracing. Use the app, then lossy.trace.stop() and lossy.trace.download().';
  }

  stop(): string {
    if (!this.enabled) return 'Not tracing.';
    this.instant('trace.stop', 'trace');
    this.enabled = false;
    this.observer?.disconnect();
    this.observer = null;
    return `Stopped with ${this.events.length} events. lossy.trace.download() saves them.`;
  }

  clear(): void {
    this.events = [];
    this.dropped = 0;
    this.extra = {};
  }

  /**
   * Open a span; call the returned function to close it, optionally adding
   * arguments known only at the end. Spans may cross awaits.
   */
  begin(name: string, cat: string, args?: TraceArgs, tid: number = Track.main): End {
    if (!this.enabled) return noop;
    const ts = now();
    return (more) => {
      const end = now();
      this.push({
        name, cat, ph: 'X', ts, dur: end - ts, pid: PID, tid,
        args: more ? { ...args, ...more } : args,
      });
      // Mirror into User Timing so a live DevTools recording shows it too.
      try {
        performance.measure(`${cat}:${name}`, { start: ts / 1000, end: end / 1000, detail: args });
      } catch {
        /* older browsers without the options form */
      }
    };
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

  /** The whole trace, ready for `JSON.stringify`. */
  toJSON(): { traceEvents: TraceEvent[]; displayTimeUnit: 'ms'; metadata: TraceArgs } {
    const meta = (tid: number, name: string): TraceEvent =>
      ({ name: 'thread_name', cat: '__metadata', ph: 'M', ts: 0, pid: PID, tid, args: { name } });
    return {
      traceEvents: [
        { name: 'process_name', cat: '__metadata', ph: 'M', ts: 0, pid: PID, tid: 0, args: { name: 'Lossy Layers' } },
        meta(Track.main, 'Main thread'),
        meta(Track.encode, 'Encode'),
        meta(Track.browser, 'Browser'),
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
}

export const tracer = new Tracer();

/** JS heap in MB where the browser reports it (Chromium only), else null. */
export function heapMb(): number | null {
  const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return m ? Math.round(m.usedJSHeapSize / 1048576) : null;
}
