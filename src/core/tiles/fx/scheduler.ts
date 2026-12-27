/**
 * Worker-side deferred tile scheduler (Part 5.3).
 *
 * Priorities:
 *  1. Tiles the current frame waits for
 *  2. Tiles explicitly awaited (`surface.ready(area)`)
 *  3. Rest of the view
 *  4. Margin around the view
 *  5. Background document tiles (runs only after 300 ms idle, no active stroke/drag, max 2/worker)
 *
 * Uses a `MessageChannel` yield (never `setTimeout(0)` which browsers throttle to 4 ms)
 * and limits synchronous worker slices to 3 ms so engine frame messages always run first.
 */

export type JobPriority = 1 | 2 | 3 | 4 | 5;

export interface ScheduledRecipe {
  tileId: number;
  priority: JobPriority;
  run: () => Promise<void>;
}

const SLICE_MS = 3;
const IDLE_DELAY_MS = 300;

export class DeferredScheduler {
  private queues: Record<JobPriority, Map<number, ScheduledRecipe>> = {
    1: new Map(),
    2: new Map(),
    3: new Map(),
    4: new Map(),
    5: new Map(),
  };
  private running = false;
  private paused = false;
  private lastInputAt = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private channel = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;
  private inFlight = 0;
  maxInFlight = 4;

  constructor() {
    if (this.channel) {
      this.channel.port1.onmessage = () => {
        this.running = false;
        void this.pump();
      };
    }
  }

  /** Notify the scheduler of user input (pauses priority-5 background work for 300 ms). */
  noteInput(activeGesture = false): void {
    this.lastInputAt = performance.now();
    this.paused = activeGesture;
    if (this.idleTimer !== undefined) { clearTimeout(this.idleTimer); this.idleTimer = undefined; }
    if (!activeGesture) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = undefined;
        this.wake();
      }, IDLE_DELAY_MS);
    }
  }

  /** Wake the scheduler (called on undo, redo, page change, open — Mistake #2). */
  wake(): void {
    this.paused = false;
    this.next();
  }

  /**
   * Run what may run now. Background jobs held back by input wait on a timer
   * instead: posting to ourselves until the 300 ms are over kept the worker
   * spinning, in front of the engine's own messages.
   */
  private next(): void {
    if (!this.pendingCount || this.inFlight >= this.maxInFlight) return;
    if (this.pendingCount > this.queues[5].size) { this.schedule(); return; }
    if (this.paused) return;
    const wait = IDLE_DELAY_MS - (performance.now() - this.lastInputAt);
    if (wait <= 0) { this.schedule(); return; }
    this.idleTimer ??= setTimeout(() => { this.idleTimer = undefined; this.next(); }, wait + 1);
  }

  enqueue(job: ScheduledRecipe): void {
    // One job per tile, at the highest priority (lowest number) asked for.
    for (const p of [1, 2, 3, 4, 5] as const) {
      if (!this.queues[p].has(job.tileId)) continue;
      if (job.priority < p) {
        this.queues[p].delete(job.tileId);
        this.queues[job.priority].set(job.tileId, job);
      }
      this.next();
      return;
    }
    this.queues[job.priority].set(job.tileId, job);
    this.next();
  }

  cancel(tileId: number): void {
    for (const p of [1, 2, 3, 4, 5] as const) this.queues[p].delete(tileId);
  }

  clear(): void {
    for (const p of [1, 2, 3, 4, 5] as const) this.queues[p].clear();
  }

  get pendingCount(): number {
    return this.queues[1].size + this.queues[2].size + this.queues[3].size + this.queues[4].size + this.queues[5].size;
  }

  private nextJob(): ScheduledRecipe | null {
    for (const p of [1, 2, 3, 4] as const) {
      const q = this.queues[p];
      if (q.size) {
        const first = q.values().next().value!;
        q.delete(first.tileId);
        return first;
      }
    }
    if (!this.paused && performance.now() - this.lastInputAt >= IDLE_DELAY_MS && this.queues[5].size) {
      const first = this.queues[5].values().next().value!;
      this.queues[5].delete(first.tileId);
      return first;
    }
    return null;
  }

  private schedule(): void {
    if (this.running) return;
    this.running = true;
    if (this.channel) this.channel.port2.postMessage(0);
    else queueMicrotask(() => { this.running = false; void this.pump(); });
  }

  private async pump(): Promise<void> {
    const start = performance.now();
    while (this.inFlight < this.maxInFlight && performance.now() - start < SLICE_MS) {
      const job = this.nextJob();
      if (!job) break;
      this.inFlight++;
      void job.run().catch(() => {}).finally(() => {
        this.inFlight--;
        this.next();
      });
    }
    this.next();
  }
}
