import { getFilter, allFilters } from '../filters/registry';
import { defaultsOf, type Adjustment } from './types';
import { curvePoints, curveSpec } from './curve';

// Blur is a spatial filter, not a colour adjustment.
export function adjustmentFilters() {
  return allFilters().filter(f => f.group === 'Adjust' && f.id !== 'blur');
}

/** Reject unknown algorithms and malformed parameters when opening a project. */
export function normalizeAdjustment(raw: unknown): Adjustment | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Partial<Adjustment>;
  const f = getFilter(String(a.filterId));
  if (!f || !adjustmentFilters().includes(f) || !a.values || typeof a.values !== 'object') return null;
  const values = defaultsOf(f.params);
  for (const p of f.params) {
    const v = a.values[p.key];
    if (v === undefined) continue;
    if (p.kind === 'range') {
      if (typeof v !== 'number' || !Number.isFinite(v)) return null;
      values[p.key] = Math.max(p.min, Math.min(p.max, v));
    } else if (p.kind === 'toggle') {
      if (typeof v !== 'boolean') return null;
      values[p.key] = v;
    } else if (p.kind === 'choice') {
      if (!p.options.some(o => o.value === v)) return null;
      values[p.key] = v!;
    } else if (p.kind === 'curve') {
      if (typeof v !== 'string' || !v.split(';').every((part) => {
        const n = part.split(',');
        return n.length === 2 && n.every((q) => q.trim() !== '' && Number.isFinite(Number(q)));
      })) return null;
      values[p.key] = curveSpec(curvePoints(v));
    } else {
      if (typeof v !== 'string' || !/^#[\da-f]{6}$/i.test(v)) return null;
      values[p.key] = v;
    }
  }
  return { filterId: f.id, values };
}
