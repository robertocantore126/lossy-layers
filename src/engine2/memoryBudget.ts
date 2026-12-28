import { E2_PAGE_BYTES, type Engine2SharedMem } from './sharedMem';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const MIN_BUDGET_BYTES = 256 * MIB;
const MAX_BUDGET_BYTES = 6 * GIB;

/**
 * Compute Engine 2's starting shared-memory budget:
 * - 6 GiB on 16 GiB+ desktops (Chromium caps `navigator.deviceMemory` at 8,
 *   so 8 GB reported + >=8 logical cores starts at 6 GiB and steps back on OOM),
 * - 3 GiB on 8 GiB / mid-tier machines,
 * - 1.5 GiB on <=4 GiB machines.
 */
export function defaultEngine2BudgetBytes(): number {
  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number }) : undefined;
  const dm = nav?.deviceMemory ?? 8;
  const cores = nav?.hardwareConcurrency ?? 8;
  if (dm <= 2) return 768 * MIB;
  if (dm <= 4) return Math.round(1.5 * GIB);
  if (dm < 8 || cores < 8) return 3 * GIB;
  return MAX_BUDGET_BYTES;
}

/**
 * Manages the shared 64-bit linear memory budget, LRU compression, and graceful
 * step-back when `memory.grow()` or allocation fails.
 */
export class Engine2MemoryBudget {
  private budgetBytes: number;
  private oomEvents = 0;

  constructor(
    private readonly mem: Engine2SharedMem,
    private readonly onNeedColdFlush?: (targetBytes: number) => Promise<number>,
    initialBudgetBytes = defaultEngine2BudgetBytes(),
  ) {
    this.budgetBytes = Math.max(MIN_BUDGET_BYTES, Math.min(MAX_BUDGET_BYTES, initialBudgetBytes));
    this.mem.setBudget(this.budgetBytes);
  }

  get bytes(): number {
    return this.budgetBytes;
  }

  get oomCount(): number {
    return this.oomEvents;
  }

  /**
   * Ensure RAM usage (hot + warm + mini) stays within budget by demoting LRU
   * hot tiles to LZ4 warm and optionally flushing warm tiles to OPFS.
   */
  async enforce(extraNeededBytes = 0): Promise<void> {
    const s = this.mem.stats();
    const used = s.hotBytes + s.warmBytes + s.miniBytes + extraNeededBytes;
    if (used <= this.budgetBytes) return;

    const target = Math.max(MIN_BUDGET_BYTES, Math.floor(this.budgetBytes * 0.85) - extraNeededBytes);
    this.mem.demoteToWarm(target, 256);

    const afterWarm = this.mem.stats();
    if (afterWarm.hotBytes + afterWarm.warmBytes + afterWarm.miniBytes + extraNeededBytes > this.budgetBytes) {
      await this.onNeedColdFlush?.(target);
    }
  }

  /**
   * Attempt to grow the shared 64-bit memory by `bytes`. If the browser refuses
   * (`RangeError`), evict tiles, step down the soft budget by 25%, and retry once.
   * Never throws an unhandled OOM crash.
   */
  async ensureCapacity(bytesNeeded: number): Promise<boolean> {
    await this.enforce(bytesNeeded);
    const pages = Math.ceil(bytesNeeded / E2_PAGE_BYTES);
    if (pages <= 0) return true;
    try {
      const stats = this.mem.stats();
      const headroom = stats.linearMemoryBytes - (stats.hotBytes + stats.warmBytes + stats.miniBytes);
      if (headroom >= bytesNeeded) return true;
      (this.mem.memory.grow as unknown as (delta: bigint) => bigint)(BigInt(pages));
      return true;
    } catch {
      this.oomEvents++;
      this.budgetBytes = Math.max(MIN_BUDGET_BYTES, Math.floor(this.budgetBytes * 0.75));
      this.mem.setBudget(this.budgetBytes);
      this.mem.demoteToWarm(Math.floor(this.budgetBytes * 0.7), 1024);
      await this.onNeedColdFlush?.(Math.floor(this.budgetBytes * 0.7));
      try {
        (this.mem.memory.grow as unknown as (delta: bigint) => bigint)(BigInt(pages));
        return true;
      } catch {
        return false;
      }
    }
  }

  /** Run `allocFn` with automatic eviction + retry if wasm64 returns 0 (OOM) or throws. */
  async withRecovery<T>(bytesNeeded: number, op: () => T, isOk: (v: T) => boolean): Promise<T> {
    await this.enforce(bytesNeeded);
    try {
      const first = op();
      if (isOk(first)) return first;
    } catch {
      // Fall through to eviction + retry.
    }
    this.oomEvents++;
    this.budgetBytes = Math.max(MIN_BUDGET_BYTES, Math.floor(this.budgetBytes * 0.75));
    this.mem.setBudget(this.budgetBytes);
    this.mem.demoteToWarm(Math.floor(this.budgetBytes * 0.65), 2048);
    await this.onNeedColdFlush?.(Math.floor(this.budgetBytes * 0.65));
    return op();
  }
}
