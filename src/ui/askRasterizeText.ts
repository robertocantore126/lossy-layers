import { button, el } from './controls';

/**
 * Confirmation modal shown when a pixel-painting tool is used on an editable
 * text layer, matching Photoshop's "Rasterize Type" prompt.
 */
export function askRasterizeText(name: string, action = 'paint on it'): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = el('div', 'modal-overlay');
    const card = el('div', 'modal-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', 'Rasterize text layer');

    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(ok);
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape' || ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        finish(ev.key === 'Enter');
      }
    };
    document.addEventListener('keydown', onKey, true);
    overlay.addEventListener('pointerdown', (ev) => {
      if (ev.target === overlay) finish(false);
    });

    const actions = el('div', 'modal-actions');
    const okBtn = button('Rasterize', () => finish(true), 'chip accent');
    actions.append(button('Cancel', () => finish(false), 'chip'), okBtn);
    card.append(
      el('h2', 'modal-title', 'Rasterize text layer?'),
      el('p', 'modal-text', `"${name}" is an editable text layer. Rasterize it to ${action}? Its text will no longer be editable.`),
      actions,
    );
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    okBtn.focus();
  });
}
