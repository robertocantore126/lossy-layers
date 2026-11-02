import type { Command, CommandContext } from '../commands/types';
import { labelOf, menus } from '../commands/registry';
import { el } from './controls';
import './menu.css';

/**
 * The menu bar: File, Edit, Image, Layer, Select, Filter, View, as in
 * PhotoCraft. It is built from the command registry, so every item is a
 * command and its shortcut is the one the keyboard runs. Whether an item is
 * enabled is asked when its menu opens, never cached.
 */
export class MenuBar {
  readonly root = el('nav', 'menubar');
  private open: { name: string; pop: HTMLElement; button: HTMLElement } | null = null;

  constructor(
    private context: () => CommandContext,
    private run: (c: Command) => void,
  ) {
    this.root.setAttribute('role', 'menubar');
    this.rebuild();
    document.addEventListener('pointerdown', (ev) => {
      if (this.open && !this.root.contains(ev.target as Node)) this.close();
    });
    document.addEventListener('keydown', (ev) => {
      if (this.open && ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        this.close();
      }
    }, true);
  }

  /**
   * Build the menu buttons from the command registry, replacing any built
   * before. Called again when plugins add or remove commands; whatever else
   * lives in the bar (the application name) is kept, after the menus.
   */
  rebuild(): void {
    this.close();
    for (const old of this.root.querySelectorAll(':scope > .menu-item')) old.remove();
    const first = this.root.firstChild;
    for (const m of menus()) {
      const b = el('button', 'menu-item', m.name);
      b.type = 'button';
      b.setAttribute('aria-haspopup', 'true');
      b.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        if (this.open?.name === m.name) this.close();
        else this.show(m.name, m.items, b);
      });
      // Once a menu is open, moving along the bar opens its neighbours.
      b.addEventListener('pointerenter', () => {
        if (this.open && this.open.name !== m.name) this.show(m.name, m.items, b);
      });
      this.root.insertBefore(b, first);
    }
  }

  private close(): void {
    if (!this.open) return;
    this.open.pop.remove();
    this.open.button.removeAttribute('aria-expanded');
    this.open = null;
  }

  private show(name: string, items: Command[], button: HTMLElement): void {
    this.close();
    const pop = el('div', 'menu-pop');
    pop.setAttribute('role', 'menu');
    const ctx = this.context();

    // Items whose path goes one level deeper are gathered under a submenu,
    // placed where its first item would have been.
    const subs = new Map<string, HTMLElement>();
    for (const c of items) {
      const sub = c.menu?.[1];
      let host: HTMLElement = pop;
      if (sub) {
        let list = subs.get(sub);
        if (!list) {
          const row = el('div', 'menu-row menu-sub');
          row.append(el('span', 'menu-label', sub), el('span', 'menu-key', '▸'));
          list = el('div', 'menu-pop menu-flyout');
          row.appendChild(list);
          if (c.separatorBefore) pop.appendChild(el('div', 'menu-sep'));
          pop.appendChild(row);
          subs.set(sub, list);
        }
        host = list;
      } else if (c.separatorBefore) {
        pop.appendChild(el('div', 'menu-sep'));
      }
      host.appendChild(this.item(c, ctx));
    }

    button.setAttribute('aria-expanded', 'true');
    // Anchored to the bar under its button rather than inside it: menu items
    // are buttons, and a button inside a button is not one a browser honours.
    pop.style.left = `${button.offsetLeft}px`;
    pop.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    this.root.appendChild(pop);
    this.open = { name, pop, button };
  }

  private item(c: Command, ctx: CommandContext): HTMLElement {
    const row = el('button', 'menu-row');
    row.type = 'button';
    row.setAttribute('role', 'menuitem');
    const state = c.enabled ? c.enabled(ctx) : true;
    row.disabled = state !== true;
    // A reason becomes the item's tooltip: a disabled item that says why.
    if (typeof state === 'string') row.title = state;
    row.append(el('span', 'menu-label', labelOf(c, ctx)), el('span', 'menu-key', c.shortcut?.split(' / ')[0] ?? ''));
    row.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    row.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (row.disabled) return;
      this.close();
      this.run(c);
    });
    return row;
  }
}
