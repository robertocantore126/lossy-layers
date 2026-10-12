import { el } from './controls';

export interface TabSpec {
  id: string;
  label: string;
  body: HTMLElement;
  /** The page fills the group's height instead of scrolling as a whole. */
  fill?: boolean;
}

/**
 * A panel group with tabs across its top, as in Photopea's right-hand dock.
 * Every page stays built; only the active one is shown.
 */
export class TabGroup {
  readonly root: HTMLElement;
  private buttons = new Map<string, HTMLButtonElement>();
  private pages = new Map<string, HTMLElement>();
  private current: string;

  constructor(specs: readonly TabSpec[], initial: string, private onChange: (id: string) => void) {
    this.root = el('div', 'tabgroup');
    const strip = el('div', 'tabstrip');
    strip.setAttribute('role', 'tablist');
    const body = el('div', 'tabbody');

    for (const s of specs) {
      const b = el('button', undefined, s.label);
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.addEventListener('click', () => this.activate(s.id));
      strip.appendChild(b);
      this.buttons.set(s.id, b);

      const page = el('div', s.fill ? 'tabpage fill' : 'tabpage');
      page.appendChild(s.body);
      body.appendChild(page);
      this.pages.set(s.id, page);
    }
    this.root.append(strip, body);
    this.current = initial;
    this.apply();
  }

  has(id: string): boolean {
    return this.buttons.has(id);
  }

  get active(): string {
    return this.current;
  }

  activate(id: string): void {
    if (!this.buttons.has(id)) return;
    this.current = id;
    this.apply();
    this.onChange(id);
  }

  private apply(): void {
    for (const [id, b] of this.buttons) {
      const on = id === this.current;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      this.pages.get(id)!.hidden = !on;
    }
  }
}
