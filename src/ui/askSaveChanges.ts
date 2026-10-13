import { button, el } from './controls';

export type SaveChoice = 'save' | 'discard' | 'cancel';

/**
 * Photoshop's question before an unsaved document is replaced: Save, Don't
 * Save, or Cancel. Built in the page rather than with `confirm()`, which a
 * sandboxed frame (the Artifact host) answers with a silent false.
 */
export function askSaveChanges(name: string): Promise<SaveChoice> {
  return new Promise((resolve) => {
    const overlay = el('div', 'modal-overlay');
    const card = el('div', 'modal-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', 'Unsaved changes');

    let settled = false;
    const finish = (v: SaveChoice): void => {
      if (settled) return;
      settled = true;
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    };
    const onKey = (ev: KeyboardEvent): void => {
      // Captured first, so the app's own shortcuts never see these keys.
      if (ev.key === 'Escape' || ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        finish(ev.key === 'Enter' ? 'save' : 'cancel');
      }
    };
    document.addEventListener('keydown', onKey, true);
    overlay.addEventListener('pointerdown', (ev) => {
      if (ev.target === overlay) finish('cancel');
    });

    const actions = el('div', 'modal-actions');
    const save = button('Save', () => finish('save'), 'chip accent');
    actions.append(
      button("Don't Save", () => finish('discard'), 'chip'),
      button('Cancel', () => finish('cancel'), 'chip'),
      save,
    );
    card.append(
      el('h2', 'modal-title', 'Unsaved changes'),
      el('p', 'modal-text', `Save changes to "${name}" before replacing it?`),
      actions,
    );
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    save.focus();
  });
}
