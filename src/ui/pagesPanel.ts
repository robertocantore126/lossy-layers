import { ctx2d } from '../core/canvas';
import type { History } from '../core/history';
import type { Store } from '../core/store';
import type { DocState } from '../core/types';
import { el, iconButton } from './controls';
import { popMenu, type PopItem } from './popMenu';

const ICONS = {
  add: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M12 8v8M8 12h8"/>',
  duplicate: '<rect x="8" y="8" width="12" height="12" rx="1.5"/><path d="M4 16V5.5A1.5 1.5 0 0 1 5.5 4H16"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  remove: '<path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/>',
};

const DRAG_THRESHOLD = 4;

export interface PagesPanelActions {
  selectPage(index: number): void;
  getPreview(doc: DocState): HTMLCanvasElement;
  runCommand(id: string): void;
  refresh(): void;
}

/**
 * Side-panel list of all pages in the notebook with thumbnails, click-to-jump,
 * drag-to-reorder, and page management actions.
 */
export class PagesPanel {
  readonly root: HTMLElement;
  private list: HTMLElement;
  private foot: HTMLElement;
  private buttons: Record<string, HTMLButtonElement> = {};
  private renderQueued = 0;

  constructor(
    private store: Store,
    private history: History,
    private actions: PagesPanelActions,
  ) {
    this.list = el('div', 'pages-list');
    this.list.setAttribute('role', 'listbox');
    this.list.setAttribute('aria-label', 'Pages');

    this.foot = this.buildFoot();
    this.root = el('div', 'pages-panel');
    this.root.append(this.list, this.foot);

    this.store.subscribe((reason) => {
      if (reason === 'selection') return;
      this.queueRender();
    });
  }

  private queueRender(): void {
    if (this.renderQueued) return;
    this.renderQueued = requestAnimationFrame(() => {
      this.renderQueued = 0;
      this.render();
    });
  }

  private buildFoot(): HTMLElement {
    const foot = el('div', 'pages-foot');
    this.buttons['add'] = iconButton('pg-add', 'Add page', ICONS.add, () => this.actions.runCommand('page.add'));
    this.buttons['duplicate'] = iconButton('pg-dup', 'Duplicate page', ICONS.duplicate, () => this.actions.runCommand('page.duplicate'));
    this.buttons['up'] = iconButton('pg-up', 'Move page up', ICONS.up, () => this.actions.runCommand('page.moveUp'));
    this.buttons['down'] = iconButton('pg-down', 'Move page down', ICONS.down, () => this.actions.runCommand('page.moveDown'));
    this.buttons['remove'] = iconButton('pg-del', 'Delete page', ICONS.remove, () => this.actions.runCommand('page.delete'));
    foot.append(
      this.buttons['add'],
      this.buttons['duplicate'],
      this.buttons['up'],
      this.buttons['down'],
      el('span', 'foot-gap'),
      this.buttons['remove'],
    );
    return foot;
  }

  private syncButtons(): void {
    const count = this.store.pageCount();
    const active = this.store.activePageIndex;
    this.buttons['up']!.disabled = active <= 0;
    this.buttons['down']!.disabled = active >= count - 1;
    this.buttons['remove']!.disabled = count <= 1;
  }

  private pageMenu(index: number): PopItem[] {
    const count = this.store.pageCount();
    return [
      {
        label: 'Add Page After',
        run: () => {
          this.history.pushNotebook('Add Page');
          this.store.addPage(index);
          this.actions.refresh();
        },
      },
      {
        label: 'Duplicate Page',
        run: () => {
          this.history.pushNotebook('Duplicate Page');
          this.store.duplicatePage(index);
          this.actions.refresh();
        },
      },
      {
        label: 'Move Up',
        separatorBefore: true,
        disabled: index <= 0,
        run: () => {
          this.history.pushNotebook('Move Page Up');
          this.store.movePage(index, index - 1);
          this.actions.refresh();
        },
      },
      {
        label: 'Move Down',
        disabled: index >= count - 1,
        run: () => {
          this.history.pushNotebook('Move Page Down');
          this.store.movePage(index, index + 1);
          this.actions.refresh();
        },
      },
      {
        label: 'Delete Page',
        separatorBefore: true,
        disabled: count <= 1,
        run: () => {
          this.history.pushNotebook('Delete Page');
          this.store.deletePage(index);
          this.actions.refresh();
        },
      },
    ];
  }

  render(): void {
    this.list.textContent = '';
    const pages = this.store.pages;
    const active = this.store.activePageIndex;

    pages.forEach((page, i) => {
      const card = el('div', 'page-row');
      card.setAttribute('role', 'option');
      card.setAttribute('aria-selected', String(i === active));
      card.dataset['pageIndex'] = String(i);

      const thumb = el('canvas', 'page-thumb');
      const preview = this.actions.getPreview(page);
      const maxW = 56, maxH = 56;
      const k = Math.min(maxW / Math.max(1, preview.width), maxH / Math.max(1, preview.height));
      thumb.width = Math.max(1, Math.round(preview.width * k));
      thumb.height = Math.max(1, Math.round(preview.height * k));
      const c = ctx2d(thumb);
      c.imageSmoothingQuality = 'high';
      c.drawImage(preview, 0, 0, thumb.width, thumb.height);

      const info = el('div', 'page-info');
      info.append(
        el('div', 'page-title', `Page ${i + 1}`),
        el('div', 'page-meta mono', `${page.width} × ${page.height}`),
        el('div', 'page-meta', `${page.layers.length} layer${page.layers.length === 1 ? '' : 's'}`),
      );
      card.append(thumb, info);

      let drag: { startY: number; moved: boolean } | null = null;
      card.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0) return;
        drag = { startY: ev.clientY, moved: false };
        card.setPointerCapture(ev.pointerId);
      });
      card.addEventListener('pointermove', (ev) => {
        if (!drag) return;
        if (!drag.moved && Math.abs(ev.clientY - drag.startY) >= DRAG_THRESHOLD) {
          drag.moved = true;
          card.classList.add('dragging');
          this.list.classList.add('reordering');
        }
      });
      const finish = (ev: PointerEvent, cancelled: boolean): void => {
        if (!drag) return;
        const d = drag;
        drag = null;
        card.classList.remove('dragging');
        this.list.classList.remove('reordering');
        if (card.hasPointerCapture(ev.pointerId)) card.releasePointerCapture(ev.pointerId);
        if (cancelled) return;
        if (!d.moved) {
          this.actions.selectPage(i);
          return;
        }
        const rows = Array.from(this.list.querySelectorAll<HTMLElement>('.page-row'));
        let target = i;
        for (let r = 0; r < rows.length; r++) {
          const box = rows[r]!.getBoundingClientRect();
          if (ev.clientY >= box.top + box.height / 2) target = r;
          else if (r < target) { target = r; break; }
        }
        if (target !== i) {
          this.history.pushNotebook('Reorder Pages');
          this.store.movePage(i, target);
          this.actions.refresh();
        }
      };
      card.addEventListener('pointerup', (ev) => finish(ev, false));
      card.addEventListener('pointercancel', (ev) => finish(ev, true));
      card.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        popMenu(card, this.pageMenu(i), 'below');
      });

      this.list.appendChild(card);
    });

    this.syncButtons();
  }
}
