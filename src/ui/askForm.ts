import { defaultsOf, type ParamSpec, type ParamValues } from '../core/types';
import { button, el } from './controls';

/**
 * A small dialog of a few fields (Image Size, Canvas Size…), described the way
 * filters describe theirs. Resolves null on Cancel, Escape or a click off it.
 *
 * `linked` runs after every change with the field that changed and returns the
 * fields that follow it, which is how a locked width drives the height; `note`
 * is the line under the fields.
 */
export function askForm(title: string, specs: readonly ParamSpec[], opts: {
  values?: ParamValues;
  linked?(key: string, values: ParamValues): ParamValues | void;
  note?(values: ParamValues): string;
} = {}): Promise<ParamValues | null> {
  return new Promise((resolve) => {
    let values: ParamValues = { ...defaultsOf(specs), ...opts.values };
    const overlay = el('div', 'modal-overlay'), card = el('div', 'modal-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', title);
    const note = el('p', 'hint'), shows = new Map<string, (v: ParamValues[string]) => void>();
    const sync = (): void => { note.textContent = opts.note?.(values) ?? ''; };
    const set = (key: string, v: ParamValues[string]): void => {
      values = { ...values, [key]: v };
      const more = opts.linked?.(key, values);
      if (more) { values = { ...values, ...more }; for (const [k, n] of Object.entries(more)) if (k !== key) shows.get(k)?.(n); }
      sync();
    };
    let first: HTMLInputElement | null = null;
    const rows = specs.map((p) => {
      const row = el('label', 'size-row');
      row.appendChild(el('span', 'sign', p.label));
      if (p.kind === 'choice') {
        const s = el('select');
        for (const o of p.options) { const opt = el('option'); opt.value = o.value; opt.textContent = o.label; s.appendChild(opt); }
        s.value = String(values[p.key]);
        s.addEventListener('change', () => set(p.key, s.value));
        shows.set(p.key, (v) => { s.value = String(v); });
        row.appendChild(s);
        return row;
      }
      const input = el('input');
      if (p.kind === 'range') {
        input.type = 'number'; input.className = 'size-input';
        input.min = String(p.min); input.max = String(p.max); input.step = 'any';
        input.value = String(values[p.key]);
        const clamped = (): number | null => { const n = parseFloat(input.value); return Number.isFinite(n) ? Math.min(p.max, Math.max(p.min, n)) : null; };
        input.addEventListener('input', () => { const n = clamped(); if (n !== null) set(p.key, n); });
        // Typing is left alone; leaving the field shows what will be used.
        input.addEventListener('change', () => { input.value = String(values[p.key]); });
        shows.set(p.key, (v) => { input.value = String(v); });
        first ??= input;
        row.append(input, el('span', 'size-unit', (p.unit ?? '').trim()));
      } else if (p.kind === 'toggle') {
        input.type = 'checkbox'; input.checked = Boolean(values[p.key]);
        input.addEventListener('change', () => set(p.key, input.checked));
        shows.set(p.key, (v) => { input.checked = Boolean(v); });
        row.prepend(input);
      } else {
        input.type = p.kind === 'color' ? 'color' : 'text';
        if (p.kind === 'color') input.className = 'colorpick';
        input.value = String(values[p.key]);
        input.addEventListener('input', () => set(p.key, input.value));
        shows.set(p.key, (v) => { input.value = String(v); });
        row.appendChild(input);
      }
      return row;
    });

    let settled = false;
    const finish = (v: ParamValues | null): void => {
      if (settled) return;
      settled = true;
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    };
    const onKey = (ev: KeyboardEvent): void => {
      // Captured first, so the app's own shortcuts never see keys typed here.
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(null); }
      else if (ev.key === 'Enter' && !(ev.target instanceof HTMLButtonElement)) { ev.preventDefault(); ev.stopPropagation(); finish(values); }
      else if (ev.target instanceof Node && card.contains(ev.target)) ev.stopPropagation();
    };
    document.addEventListener('keydown', onKey, true);
    overlay.addEventListener('pointerdown', (ev) => { if (ev.target === overlay) finish(null); });
    const actions = el('div', 'modal-actions');
    actions.append(button('Cancel', () => finish(null), 'chip'), button('OK', () => finish(values), 'chip accent'));
    card.append(el('h2', 'modal-title', title), ...rows, note, actions);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    sync();
    (first as HTMLInputElement | null)?.focus();
    (first as HTMLInputElement | null)?.select();
  });
}
