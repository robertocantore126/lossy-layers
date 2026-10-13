import type { ParamValues } from '../core/types';
import { getFilter } from './registry';

/**
 * The last filter applied this session and its settings, for Filter › Last
 * Filter (Ctrl+Alt+F), PhotoCraft's `filter.lastFilter`.
 */
let last: { id: string; values: ParamValues } | null = null;

export function rememberFilter(id: string, values: ParamValues): void {
  last = { id, values: { ...values } };
}

/** The last filter, if it is still registered (a plugin may have gone). */
export function lastFilter(): { id: string; label: string; values: ParamValues } | null {
  if (!last) return null;
  const f = getFilter(last.id);
  return f ? { id: last.id, label: f.label, values: { ...last.values } } : null;
}
