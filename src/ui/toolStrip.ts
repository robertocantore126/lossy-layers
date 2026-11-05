import { el } from './controls';
import { openPopup, closePopups } from './popMenu';
import { NOT_YET } from './toolLayout';

/**
 * One tool, or one mode of a tool, as the strip's flyout lists it.
 *
 * Most entries are a tool. The object select tool contributes three: its
 * modes are separate entries, each of which sets the mode and then selects it.
 */
export interface StripEntry {
  key: string;
  group: string;
  label: string;
  shortcut?: string;
  icon: string;
  /**
   * Photoshop has this tool and the app does not: the strip lists it greyed,
   * and never picks it. The slot's button says the same when nothing in the
   * slot exists.
   */
  missing?: boolean;
  /** Why it is greyed. Shown on hover and in the flyout. */
  reason?: string;
  isActive(): boolean;
  pick(): void;
}

/** Hold this long on a strip button to open its flyout, as Photoshop does. */
const HOLD_MS = 300;

export function svgIcon(inner: string, size = 16): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
}

interface GroupButton {
  button: HTMLButtonElement;
  face: HTMLElement;
  name: HTMLElement;
}

/**
 * The tool strip: one button per group. The button shows the group's most
 * recently used entry; a small triangle in its corner, a press held, or a
 * right-click opens the flyout listing every entry in the group.
 */
export class ToolStrip {
  readonly root: HTMLElement;
  private groups = new Map<string, StripEntry[]>();
  private buttons = new Map<string, GroupButton>();
  private last = new Map<string, string>();
  private held = false;
  private holdTimer: number | null = null;

  constructor(entries: readonly StripEntry[]) {
    this.root = el('div', 'tool-grid');
    for (const e of entries) {
      const list = this.groups.get(e.group) ?? [];
      list.push(e);
      this.groups.set(e.group, list);
    }
    for (const [group, list] of this.groups) {
      this.buttons.set(group, this.buildButton(group, list));
    }
    this.refresh();
  }

  /** The group has nothing the app can pick: its button is greyed. */
  private dark(group: string): boolean {
    return this.groups.get(group)!.every((e) => e.missing);
  }

  private buildButton(group: string, list: StripEntry[]): GroupButton {
    const button = el('button', 'tool');
    button.type = 'button';
    const face = el('span', 'tool-face');
    const name = el('span', 'tool-name');
    const tri = el('i', 'tri');
    tri.setAttribute('aria-hidden', 'true');
    button.append(face, name, tri);
    this.root.appendChild(button);

    const hasFlyout = list.length > 1;
    button.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || !hasFlyout) return;
      this.held = false;
      this.clearHold();
      this.holdTimer = window.setTimeout(() => {
        this.held = true;
        this.openFlyout(group, button);
      }, HOLD_MS);
    });
    button.addEventListener('pointerup', () => this.clearHold());
    button.addEventListener('pointerleave', () => this.clearHold());
    button.addEventListener('click', (ev) => {
      if (this.held) {
        this.held = false;
        return;
      }
      if (hasFlyout && (ev.target as Element).closest('.tri')) {
        this.openFlyout(group, button);
        return;
      }
      // A greyed slot has nothing to pick; its flyout is the one thing it can
      // do, and it is what says which tools are missing.
      if (this.dark(group)) {
        this.openFlyout(group, button);
        return;
      }
      this.entryFor(group).pick();
      this.refresh();
    });
    button.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      if (hasFlyout) this.openFlyout(group, button);
    });
    if (!hasFlyout) tri.hidden = true;
    return { button, face, name };
  }

  private clearHold(): void {
    if (this.holdTimer !== null) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
  }

  /** The entry a plain click on the group runs: the last one used, else the
   *  first the app actually has, else — nothing is left — the first. */
  private entryFor(group: string): StripEntry {
    const list = this.groups.get(group)!;
    const key = this.last.get(group);
    return list.find((e) => e.key === key && !e.missing)
      ?? list.find((e) => !e.missing)
      ?? list[0]!;
  }

  /** Re-read which entries are active, and show each group's current face. */
  refresh(): void {
    for (const [group, list] of this.groups) {
      const active = list.find((e) => e.isActive());
      if (active) this.last.set(group, active.key);
      const shown = this.entryFor(group);
      const gb = this.buttons.get(group)!;
      const dark = this.dark(group);
      gb.face.innerHTML = svgIcon(shown.icon, 16);
      gb.name.textContent = shown.label;
      gb.button.title = dark
        ? `${shown.label} — ${shown.reason ?? 'not in Lossy Layers yet.'}`
        : shown.shortcut ? `${shown.label} (${shown.shortcut.toUpperCase()})` : shown.label;
      gb.button.classList.toggle('off', dark);
      if (dark) gb.button.setAttribute('aria-disabled', 'true');
      else gb.button.removeAttribute('aria-disabled');
      gb.button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  private openFlyout(group: string, anchor: HTMLElement): void {
    closePopups();
    const pop = el('div', 'menu-pop tool-flyout');
    pop.setAttribute('role', 'menu');
    for (const e of this.groups.get(group)!) {
      const row = el('button', 'menu-row');
      row.type = 'button';
      row.setAttribute('role', 'menuitem');
      if (e.isActive()) row.classList.add('on');
      const label = el('span', 'menu-label');
      label.innerHTML = `${svgIcon(e.icon, 16)}<span>${e.label}</span>`;
      row.append(label, el('span', 'menu-key', (e.shortcut ?? '').toUpperCase()));
      if (e.missing) {
        // Photoshop's tool, not the app's: listed where it belongs, greyed,
        // with the reason the app gives for not having it.
        row.classList.add('off');
        row.disabled = true;
        row.title = e.reason ?? NOT_YET;
      } else {
        row.addEventListener('click', (ev) => {
          ev.stopPropagation();
          closePopups();
          e.pick();
          this.refresh();
        });
      }
      pop.appendChild(row);
    }
    openPopup(anchor, pop, 'right');
  }
}
