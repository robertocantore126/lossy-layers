import { flagNumber } from './flags';
const MB = 1048576;
export function memoryBudgetMb(): number {
  const device = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
  const requested = flagNumber('memMb', 0);
  return requested > 0 ? Math.max(16, requested) : Math.min(4096, device * 1024 / 4);
}
export function historyBudget(): number { return memoryBudgetMb() * MB * .25; }
export function fxBudget(): number { return Math.max(1, flagNumber('fxMb', memoryBudgetMb() * .15)) * MB; }
export function tileBudget(): number { return memoryBudgetMb() * MB * .5; }
export function cellBudget(): number { return memoryBudgetMb() * MB * .1; }
export function warmBudget(): number { return memoryBudgetMb() * MB * .5; }
