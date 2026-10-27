import { flagNumber } from './flags';
const MB = 1048576;
export function memoryBudgetMb(): number {
  const device = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
  const requested = flagNumber('memMb', 0);
  return requested > 0 ? Math.max(16, requested) : Math.min(4096, device * 1024 / 4);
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
