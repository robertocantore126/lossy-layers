import { button, el } from './controls';

/**
 * A one-number dialog (Feather, Expand…), built from the New document modal's
 * parts so it looks the same. Resolves null on Cancel, Escape or a click off it.
 */
export function askNumber(
  title: string,
  label: string,
  value: number,
  min: number,
  max: number,
  unit = '',
): Promise<number | null> {
  return new Promise((resolve) => {
    const overlay = el('div', 'modal-overlay');
    const card = el('div', 'modal-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', title);

    const input = el('input');
    input.type = 'number';
    input.min = String(min);
    input.max = String(max);
    input.step = 'any';
    input.value = String(value);
    input.className = 'size-input';
    input.setAttribute('aria-label', label);

    const rowEl = el('div', 'size-row');
    rowEl.append(el('span', 'sign', label), input, el('span', 'size-unit', unit));

    let settled = false;
    const finish = (v: number | null): void => {
      if (settled) return;
      settled = true;
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    };
    const ok = (): void => {
      const n = parseFloat(input.value);
      finish(Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : null);
    };
    const onKey = (ev: KeyboardEvent): void => {
      // Captured first, so the app's own shortcuts never see keys typed here.
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        finish(null);
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        ok();
      }
    };
    document.addEventListener('keydown', onKey, true);
    overlay.addEventListener('pointerdown', (ev) => {
      if (ev.target === overlay) finish(null);
    });

    const actions = el('div', 'modal-actions');
    actions.append(button('Cancel', () => finish(null), 'chip'), button('OK', ok, 'chip accent'));
    card.append(el('h2', 'modal-title', title), rowEl, actions);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    input.focus();
    input.select();
  });
}
