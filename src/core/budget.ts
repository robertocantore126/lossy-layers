import { flag, flagNumber } from './flags';
const MB = 1048576;
export function memoryBudgetMb(): number {
  const device = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
  const requested = flagNumber('memMb', 0);
  return requested > 0 ? Math.max(16, requested) : Math.min(4096, device * 1024 / 4);
}

let gpuShare = 1;
/** The device was lost for want of memory: the next one gets by on half. Other programs share the card, and no API says how much they left. */
export function shrinkGpuBudget(): void { gpuShare = Math.max(.25, gpuShare / 2); }
/** Below 1 once this session ran out of video memory. */
export const gpuBudgetShare = (): number => gpuShare;
export function gpuBudgetMb(device?: GPUDevice | null): number { return Math.max(64, fullGpuBudgetMb(device) * gpuShare); }
/**
 * 6.6: Adaptive unified GPU budget in MB.
 * Browsers cap `navigator.deviceMemory` at 8 GB, so `memoryBudgetMb()` caps at 2048 MB
 * even on desktop GPUs with 8–24 GB VRAM. When `gpuAutoBudget` is on and no manual
 * `gpuMemMb` override is set, allow scaling up to 4096 MB on adapters advertising
 * large buffer and texture-array limits; RenderGraph.pressure() steps back on OOM.
 */
function fullGpuBudgetMb(device?: GPUDevice | null): number {
  const manual = flagNumber('gpuMemMb', 0);
  if (manual > 0) return Math.max(64, manual);
  const base = memoryBudgetMb();
  if (!flag('gpuAutoBudget') || !device) return base;
  const lim = device.limits;
  if (lim.maxTextureArrayLayers >= 2048 && lim.maxBufferSize >= 1024 * MB) {
    const adapterMb = Math.floor(lim.maxBufferSize / MB);
    return Math.min(4096, Math.max(base, adapterMb));
  }
  return base;
}

/**
 * The shares of one budget that the caches compete for.
 *
 * Each cache has its own eviction, and none of them knows the others, so the
 * fractions have to add up to the budget or the budget is not a ceiling at all.
 * They used to add up to 150 % (25 + 15 + 50 + 10 + 50), which on a machine
 * declaring 2048 MB meant five limits promising 3071 MB between them — "under
 * budget" was false the moment a heavy document filled every cache, and the
 * real limit was found as an out-of-memory crash. The relative sizes are kept
 * (history is still a quarter of hot tiles): only the total is honest now.
 */
const SHARES = { history: .25, fx: .15, tiles: .5, cells: .1, warm: .5 } as const;
export type BudgetShares = { [K in keyof typeof SHARES]: number };
export function budgetShares(): BudgetShares {
  const total = SHARES.history + SHARES.fx + SHARES.tiles + SHARES.cells + SHARES.warm;
  return {
    history: SHARES.history / total, fx: SHARES.fx / total, tiles: SHARES.tiles / total,
    cells: SHARES.cells / total, warm: SHARES.warm / total,
  };
}

export function historyBudget(): number { return memoryBudgetMb() * MB * budgetShares().history; }
export function fxBudget(): number { return Math.max(1, flagNumber('fxMb', memoryBudgetMb() * budgetShares().fx)) * MB; }
export function tileBudget(): number { return memoryBudgetMb() * MB * budgetShares().tiles; }
export function cellBudget(): number { return memoryBudgetMb() * MB * budgetShares().cells; }
export function warmBudget(): number { return memoryBudgetMb() * MB * budgetShares().warm; }

/** Unified memory ledger categories (Part 10.1). */
export type LedgerCategory = 'store' | 'atlas' | 'viewTiles' | 'nodes' | 'minis' | 'bitmaps' | 'history';

/** Eviction priority order (lowest number evicted first — Part 10.2). */
export const enum EvictPriority {
  OtherZoomViewTiles = 1,
  InvisibleM4 = 2,
  FullPagesWithMini = 3,
  BitmapsWithStore = 4,
  CheapRecipes = 5,
  HistoryTiles = 6,
  HiddenLayerTiles = 7,
  VisibleLayerTiles = 8,
}

type Evictor = (needBytes: number) => number;

class MemoryLedger {
  private usage = new Map<LedgerCategory, number>();
  private evictors = new Map<EvictPriority, Set<Evictor>>();

  report(category: LedgerCategory, bytes: number): void {
    this.usage.set(category, Math.max(0, bytes));
  }

  registerEvictor(priority: EvictPriority, fn: Evictor): () => void {
    let set = this.evictors.get(priority);
    if (!set) this.evictors.set(priority, set = new Set());
    set.add(fn);
    return () => set!.delete(fn);
  }

  totalBytes(): number {
    let sum = 0;
    for (const v of this.usage.values()) sum += v;
    return sum;
  }

  limitBytes(): number {
    return memoryBudgetMb() * MB;
  }

  /**
   * Reserve `needBytes` before a large operation (merge, resize, export — Part 10.8).
   * Evicts caches in strict priority order if needed. Returns true when space fits.
   */
  reserve(needBytes: number): boolean {
    if (!flag('memoryLedger')) return true;
    const limit = this.limitBytes();
    let over = this.totalBytes() + needBytes - limit;
    if (over <= 0) return true;
    for (let p = EvictPriority.OtherZoomViewTiles; p <= EvictPriority.VisibleLayerTiles && over > 0; p++) {
      const set = this.evictors.get(p);
      if (!set) continue;
      for (const fn of set) {
        const freed = fn(over);
        over -= Math.max(0, freed);
        if (over <= 0) break;
      }
    }
    return over <= 0;
  }

  snapshot(): Record<LedgerCategory, number> {
    return {
      store: this.usage.get('store') ?? 0,
      atlas: this.usage.get('atlas') ?? 0,
      viewTiles: this.usage.get('viewTiles') ?? 0,
      nodes: this.usage.get('nodes') ?? 0,
      minis: this.usage.get('minis') ?? 0,
      bitmaps: this.usage.get('bitmaps') ?? 0,
      history: this.usage.get('history') ?? 0,
    };
  }
}

export const memoryLedger = new MemoryLedger();

/** Bounded pool of reusable 256×256 RGBA tile ArrayBuffers (Part 10.12). */
const TILE_BUF_BYTES = 256 * 256 * 4;
const MAX_POOLED_BUFFERS = 64;
const tileBufferPool: ArrayBuffer[] = [];

export function acquireTileBuffer(): ArrayBuffer {
  return tileBufferPool.pop() ?? new ArrayBuffer(TILE_BUF_BYTES);
}

export function releaseTileBuffer(buf: ArrayBuffer): void {
  if (buf.byteLength === TILE_BUF_BYTES && tileBufferPool.length < MAX_POOLED_BUFFERS) {
    tileBufferPool.push(buf);
  }
}
