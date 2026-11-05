import type { ParamSpec, ParamValues } from '../core/types';
import { checkbox, colorField, selectField, slider } from '../ui/controls';
import { CURVE_LINE } from '../core/curve';
import { curveField } from '../ui/curveField';

/** One control for a declared parameter, as the filter panel builds them. */
export function paramControl(
  spec: ParamSpec,
  values: () => ParamValues,
  set: (key: string, v: number | boolean | string) => void,
  onCommit?: () => void,
): HTMLElement {
  switch (spec.kind) {
    case 'range':
      return slider({
        label: spec.label, min: spec.min, max: spec.max, step: spec.step ?? 1, unit: spec.unit ?? '',
        value: Number(values()[spec.key] ?? spec.default),
        onInput: (n) => set(spec.key, n),
        onCommit: () => onCommit?.(),
      });
    case 'toggle':
      return checkbox(spec.label, Boolean(values()[spec.key] ?? spec.default), (v) => { set(spec.key, v); onCommit?.(); });
    case 'color':
      return colorField(spec.label, String(values()[spec.key] ?? spec.default), (v) => { set(spec.key, v); onCommit?.(); });
    case 'choice':
      return selectField(spec.label, spec.options, String(values()[spec.key] ?? spec.default), (v) => { set(spec.key, v); onCommit?.(); });
    case 'curve':
      return curveField(spec.label, String(values()[spec.key] ?? spec.default), (v) => set(spec.key, v), () => onCommit?.());
  }
}

/**
 * Parameter specs from a plugin, checked and normalised, so a typo in an
 * AI-written file fails at install with a message instead of later in a
 * panel. Throws with what is wrong.
 */
export function checkParams(raw: unknown, where: string): ParamSpec[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${where}: params must be an array`);
  return raw.map((p: Record<string, unknown>, i): ParamSpec => {
    const at = `${where}: params[${i}]`;
    if (!p || typeof p !== 'object') throw new Error(`${at} must be an object`);
    const key = p['key'];
    const label = p['label'] ?? key;
    if (typeof key !== 'string' || !key) throw new Error(`${at} needs a string "key"`);
    if (typeof label !== 'string') throw new Error(`${at}.label must be a string`);
    switch (p['kind']) {
      case 'range': {
        const min = Number(p['min']);
        const max = Number(p['max']);
        if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) throw new Error(`${at}: a range needs numbers min < max`);
        const def = Number(p['default'] ?? min);
        return {
          kind: 'range', key, label, min, max,
          default: Math.min(max, Math.max(min, Number.isFinite(def) ? def : min)),
          ...(typeof p['step'] === 'number' ? { step: p['step'] } : {}),
          ...(typeof p['unit'] === 'string' ? { unit: p['unit'] } : {}),
        };
      }
      case 'toggle':
        return { kind: 'toggle', key, label, default: Boolean(p['default']) };
      case 'color': {
        const def = String(p['default'] ?? '#000000');
        if (!/^#[\da-f]{6}$/i.test(def)) throw new Error(`${at}: a color default must look like #rrggbb`);
        return { kind: 'color', key, label, default: def };
      }
      case 'choice': {
        const options = p['options'];
        if (!Array.isArray(options) || !options.length) throw new Error(`${at}: a choice needs options [{ value, label }]`);
        const opts = options.map((o: Record<string, unknown>) => ({ value: String(o?.['value']), label: String(o?.['label'] ?? o?.['value']) }));
        const def = String(p['default'] ?? opts[0]!.value);
        return { kind: 'choice', key, label, options: opts, default: opts.some((o) => o.value === def) ? def : opts[0]!.value };
      }
      case 'curve':
        return { kind: 'curve', key, label, default: String(p['default'] ?? CURVE_LINE) };
      default:
        throw new Error(`${at}: kind must be "range", "toggle", "color", "choice" or "curve"`);
    }
  });
}
