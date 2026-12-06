import type { Command, CommandContext } from '../commands/types';
import { allCommands, getCommand, labelOf, menus } from '../commands/registry';
import { el } from './controls';
import { layoutFor, MENU_LAYOUT, NOT_YET, type MenuEntry } from './menuLayout';
import './menu.css';

/** One row of an open menu, whatever it came from. */
interface Row {
  label: string;
  shortcut?: string;
  disabled?: boolean;
  /** Not in the registry at all, as opposed to disabled right now. */
  missing?: boolean;
  /** Why it is greyed. Shown on hover, so a refusal is never silent. */
  title?: string;
  separatorBefore?: boolean;
  /** A submenu's rows. Absent: a plain entry. */
  sub?: Row[];
  run?: () => void;
}

/**
 * The menu bar: File, Edit, Image, Layer, Select, Filter, View, and whatever a
 * plugin adds.
 *
 * Two halves make a menu. `menuLayout.ts` says what Photoshop's menu holds and
 * in what order, with the app's own commands bound to the entries it has; a
 * command that is not there yet leaves its entry greyed with the reason, so a
 * missing feature reads as missing rather than as absent. Then every command
 * the registry has that the layout does not mention is appended, grouped by the
 * path the command asks for — which is how the filters, the adjustment layers
 * and a plugin's commands get in without this file knowing about them.
 *
 * Whether an entry can run is asked when its menu opens, never cached, and it
 * is the command's own rule: the menu holds no second copy.
 */
export class MenuBar {
  readonly root = el('nav', 'menubar');
  private open: { name: string; pop: HTMLElement; button: HTMLElement } | null = null;

  constructor(
    private context: () => CommandContext,
    private run: (c: Command) => void,
    /**
     * Overrides a command's own rule while something else owns the document
     * (the vector editor): true or a reason, or undefined to ask the command.
     */
    private gate: (c: Command) => true | string | undefined = () => undefined,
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
   * Build the menu buttons from the layout and the registry, replacing any
   * built before. Called again when plugins add or remove commands; whatever
   * else lives in the bar (the application name) is kept, after the menus.
   */
  rebuild(): void {
    this.close();
    for (const old of this.root.querySelectorAll(':scope > .menu-item')) old.remove();
    const first = this.root.firstChild;
    const registered = menus();
    const names = MENU_LAYOUT.map((m) => m.name);
    for (const m of registered) if (!names.includes(m.name)) names.push(m.name);
    for (const name of names) {
      // A menu the registry gave no commands and the layout does not describe
      // is not a menu: skip it rather than open an empty popup.
      if (!layoutFor(name) && !registered.some((m) => m.name === name)) continue;
      const b = el('button', 'menu-item', name);
      b.type = 'button';
      b.setAttribute('aria-haspopup', 'true');
      b.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        if (this.open?.name === name) this.close();
        else this.show(name, b);
      });
      // Once a menu is open, moving along the bar opens its neighbours.
      b.addEventListener('pointerenter', () => {
        if (this.open && this.open.name !== name) this.show(name, b);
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

  private show(name: string, button: HTMLElement): void {
    this.close();
    const pop = el('div', 'menu-pop');
    pop.setAttribute('role', 'menu');
    this.fill(pop, this.rows(name));
    button.setAttribute('aria-expanded', 'true');
    // Anchored to the bar under its button rather than inside it: menu items
    // are buttons, and a button inside a button is not one a browser honours.
    pop.style.left = `${button.offsetLeft}px`;
    pop.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    this.root.appendChild(pop);
    this.open = { name, pop, button };
  }

  /** Lay rows into a menu or a flyout: a rule, then the entry it introduces. */
  private fill(host: HTMLElement, rows: readonly Row[]): void {
    for (const row of rows) {
      if (row.separatorBefore) host.appendChild(el('div', 'menu-sep'));
      if (row.label) host.appendChild(this.renderEntry(row));
    }
  }

  /** Every row of one menu: Photoshop's list, then whatever only the registry has. */
  private rows(name: string): Row[] {
    const ctx = this.context();
    const layout = layoutFor(name);
    const listed = new Set<string>();
    const rows: Row[] = [];
    if (layout) {
      const resolve = (entry: MenuEntry): Row => {
        if (entry.separator) return { label: '', separatorBefore: true, disabled: true };
        if (entry.command) {
          listed.add(entry.command);
          const c = getCommand(entry.command);
          if (!c) return { label: entry.label ?? entry.command, shortcut: entry.shortcut, disabled: true, missing: true, title: entry.reason ?? NOT_YET };
          const state = this.gate(c) ?? (c.enabled ? c.enabled(ctx) : true);
          return {
            label: entry.label ?? labelOf(c, ctx),
            // The command's own shortcut: the one the keyboard actually runs.
            shortcut: c.shortcut?.split(' / ')[0],
            disabled: state !== true,
            title: typeof state === 'string' ? state : undefined,
            run: () => this.run(c),
          };
        }
        if (entry.sub) {
          const sub = entry.sub.map(resolve);
          // A submenu with nothing to run in it is greyed whole, but still
          // there: Photoshop's shape, honestly marked. Greyed by state (a
          // selection is missing, say) reads as greyed and says nothing.
          const live = sub.some((r) => !r.disabled);
          const gone = sub.every((r) => r.missing || !r.label);
          return {
            label: entry.label ?? '',
            disabled: !live,
            missing: gone,
            title: gone ? (entry.reason ?? NOT_YET) : undefined,
            sub,
          };
        }
        return { label: entry.label ?? '', shortcut: entry.shortcut, disabled: true, missing: true, title: entry.reason ?? NOT_YET };
      };
      for (const entry of layout.items) rows.push(resolve(entry));
    }

    // What the registry has that the layout did not mention, grouped by the
    // path the command asks for. A command the layout did list is not repeated.
    const rest = allCommands().filter((c) => c.menu?.[0] === name && !listed.has(c.id));
    const extra: Row[] = [];
    const subs = new Map<string, Row>();
    for (const c of rest) {
      const state = this.gate(c) ?? (c.enabled ? c.enabled(ctx) : true);
      const row: Row = {
        label: labelOf(c, ctx),
        shortcut: c.shortcut?.split(' / ')[0],
        disabled: state !== true,
        title: typeof state === 'string' ? state : undefined,
        run: () => this.run(c),
      };
      const group = c.menu?.[1];
      if (!group) { extra.push(row); continue; }
      let host = subs.get(group);
      if (!host) {
        host = { label: group, sub: [] };
        subs.set(group, host);
        extra.push(host);
      }
      host.sub!.push(row);
    }
    if (extra.length) {
      // A rule for the join, unless the layout ended on one already.
      if (rows.length && rows[rows.length - 1].label) rows.push({ label: '', separatorBefore: true, disabled: true });
      rows.push(...extra);
    }
    return rows;
  }

  private renderEntry(row: Row): HTMLElement {
    if (row.sub) {
      const line = el('div', `menu-row menu-sub${row.disabled ? ' off' : ''}`);
      if (row.disabled) line.setAttribute('aria-disabled', 'true');
      if (row.title) line.title = row.title;
      line.append(el('span', 'menu-label', row.label), el('span', 'menu-key', '▸'));
      const list = el('div', 'menu-pop menu-flyout');
      list.setAttribute('role', 'menu');
      this.fill(list, row.sub);
      line.appendChild(list);
      return line;
    }
    const line = el('button', 'menu-row');
    line.type = 'button';
    line.setAttribute('role', 'menuitem');
    line.disabled = Boolean(row.disabled);
    // A reason becomes the item's tooltip: a disabled item that says why.
    if (row.title) line.title = row.title;
    line.append(el('span', 'menu-label', row.label), el('span', 'menu-key', row.shortcut ?? ''));
    line.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    line.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (line.disabled || !row.run) return;
      this.close();
      row.run();
    });
    return line;
  }
}