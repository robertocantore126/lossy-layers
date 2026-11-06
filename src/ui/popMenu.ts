import { el } from './controls';

/** One row of a dropdown in the menu-bar style. */
export interface PopItem {
  label: string;
  shortcut?: string;
  disabled?: boolean;
  /** Why the item cannot run here, for a disabled one: Photoshop-greyed, not silent. */
  title?: string;
  separatorBefore?: boolean;
  /** A colour chip before the label (the Layers panel's colour labels). */
  swatch?: string;
  /** A greyed row: it says why in its title, and never runs. */
  run?(): void;
}

export type PopPlace = 'above' | 'below' | 'right';

interface OpenPopup {
  pop: HTMLElement;
  anchor: Element;
}

let current: OpenPopup | null = null;
let onOutside: ((ev: PointerEvent) => void) | null = null;
let onEscape: ((ev: KeyboardEvent) => void) | null = null;

/**
 * The element whose popup is open, if any. A button that toggles its own
 * popup checks this in its click handler: its pointerdown does not close the
 * popup (the anchor is excluded from the outside-click test), so the click
 * sees it still open and can close it.
 */
export function popupAnchor(): Element | null {
  return current?.anchor ?? null;
}

export function closePopups(): void {
  if (!current) return;
  current.pop.remove();
  current = null;
  if (onOutside) document.removeEventListener('pointerdown', onOutside, true);
  if (onEscape) document.removeEventListener('keydown', onEscape, true);
  onOutside = null;
  onEscape = null;
}

/**
 * Show `pop` beside `anchor` as a floating layer. One popup is open at a time;
 * a click outside it or Escape closes it.
 */
export function openPopup(anchor: HTMLElement, pop: HTMLElement, place: PopPlace = 'below'): void {
  closePopups();
  pop.style.position = 'fixed';
  pop.style.zIndex = '90';
  document.body.appendChild(pop);

  const r = anchor.getBoundingClientRect();
  const pr = pop.getBoundingClientRect();
  let left = r.left;
  let top = r.bottom + 2;
  if (place === 'right') {
    left = r.right + 2;
    top = r.top;
  } else if (place === 'above') {
    top = r.top - pr.height - 2;
    if (top < 4) top = r.bottom + 2;
  }
  left = Math.max(4, Math.min(left, window.innerWidth - pr.width - 4));
  top = Math.max(4, Math.min(top, window.innerHeight - pr.height - 4));
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;

  current = { pop, anchor };
  onOutside = (ev: PointerEvent): void => {
    const t = ev.target as Node;
    if (pop.contains(t) || anchor.contains(t)) return;
    closePopups();
  };
  onEscape = (ev: KeyboardEvent): void => {
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    ev.stopPropagation();
    closePopups();
  };
  document.addEventListener('pointerdown', onOutside, true);
  document.addEventListener('keydown', onEscape, true);
}

/** A menu of commands anchored to a button. */
export function popMenu(anchor: HTMLElement, items: readonly PopItem[], place: PopPlace = 'below'): void {
  const pop = el('div', 'menu-pop');
  pop.setAttribute('role', 'menu');
  for (const it of items) {
    if (it.separatorBefore) pop.appendChild(el('div', 'menu-sep'));
    const row = el('button', 'menu-row');
    row.type = 'button';
    row.setAttribute('role', 'menuitem');
    row.disabled = Boolean(it.disabled);
    if (it.title) row.title = it.title;
    if (it.swatch !== undefined) {
      const chip = el('span', 'menu-swatch');
      if (it.swatch) chip.style.background = it.swatch; else chip.classList.add('none');
      row.appendChild(chip);
    }
    row.append(el('span', 'menu-label', it.label), el('span', 'menu-key', it.shortcut ?? ''));
    row.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (it.disabled) return;
      closePopups();
      it.run?.();
    });
    pop.appendChild(row);
  }
  openPopup(anchor, pop, place);
}
