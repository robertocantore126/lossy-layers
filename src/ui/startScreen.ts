import {
  clearRecentFiles,
  listRecentFiles,
  openRecentHandle,
  removeRecentFile,
  type RecentFileEntry,
} from '../io/recentFiles';
import { button, el } from './controls';

export interface StartScreenCallbacks {
  onOpenFile(): void;
  onNewDocument(): void;
  onOpenRecent(file: File, handle: FileSystemFileHandle): Promise<void>;
  onDismiss?(): void;
}

export interface StartScreenHandle {
  close(): void;
  readonly isOpen: boolean;
}

function formatSize(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '';
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(bytes >= 100 * 1048576 ? 0 : 1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatWhen(ms: number): string {
  const diff = Math.max(0, Date.now() - ms);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ms).toLocaleDateString();
}

/**
 * Startup selection panel: Open File, New Document, or reopen a Recent File
 * instead of dropping straight into an empty default canvas.
 */
export function openStartScreen(cb: StartScreenCallbacks): StartScreenHandle {
  let closed = false;
  const overlay = el('div', 'modal-overlay start-overlay');
  const card = el('div', 'modal-card start-card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', 'Start');

  const close = (): void => {
    if (closed) return;
    closed = true;
    window.removeEventListener('keydown', onKey);
    overlay.remove();
    cb.onDismiss?.();
  };

  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
    }
  };

  const head = el('div', 'start-head');
  const titleWrap = el('div', 'start-title-wrap');
  titleWrap.append(
    el('h2', 'modal-title', 'Lossy'),
    el('p', 'hint start-sub', 'Open a recent project, pick a file, or create a new document. You can also drop files anywhere.'),
  );
  head.append(titleWrap);

  const actions = el('div', 'start-actions');
  const openBtn = button('Open file…', () => { cb.onOpenFile(); }, 'chip accent');
  const newBtn = button('New document…', () => { close(); cb.onNewDocument(); }, 'chip');
  const blankBtn = button('Blank canvas', () => { close(); }, 'chip');
  actions.append(openBtn, newBtn, blankBtn);

  const recentHead = el('div', 'start-recent-head');
  const recentTitle = el('span', 'start-section-title', 'Recent files');
  const clearBtn = button('Clear', () => {
    void clearRecentFiles().then(() => void renderRecent());
  }, 'start-clear');
  clearBtn.hidden = true;
  recentHead.append(recentTitle, clearBtn);

  const recentList = el('div', 'start-recent-list');
  const statusLine = el('p', 'hint start-status');
  statusLine.hidden = true;

  async function renderRecent(): Promise<void> {
    const items = await listRecentFiles();
    if (closed) return;
    recentList.replaceChildren();
    clearBtn.hidden = items.length === 0;
    if (!items.length) {
      recentList.append(el('p', 'plugin-empty', 'No recent files yet. Files you open or save will appear here.'));
      return;
    }
    for (const item of items) {
      recentList.append(buildRow(item));
    }
  }

  function buildRow(item: RecentFileEntry): HTMLElement {
    const row = el('div', 'start-recent-row');
    const openRow = el('button', 'start-recent-open') as HTMLButtonElement;
    openRow.type = 'button';
    const nameEl = el('span', 'start-recent-name', item.name);
    const metaParts = [formatSize(item.size), formatWhen(item.openedAt)].filter(Boolean).join(' · ');
    const metaEl = el('span', 'start-recent-meta', metaParts);
    openRow.append(nameEl, metaEl);
    openRow.addEventListener('click', () => {
      statusLine.hidden = false;
      statusLine.textContent = `Opening ${item.name}…`;
      void openRecentHandle(item).then(async (opened) => {
        if (!opened) {
          statusLine.textContent = `Could not reopen “${item.name}” (permission denied or file moved).`;
          return;
        }
        close();
        await cb.onOpenRecent(opened.file, opened.handle);
      });
    });

    const delBtn = el('button', 'start-recent-del', '×') as HTMLButtonElement;
    delBtn.type = 'button';
    delBtn.title = 'Remove from recent';
    delBtn.setAttribute('aria-label', `Remove ${item.name} from recent`);
    delBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      void removeRecentFile(item.key).then(() => void renderRecent());
    });

    row.append(openRow, delBtn);
    return row;
  }

  card.append(head, actions, recentHead, recentList, statusLine);
  overlay.appendChild(card);
  overlay.addEventListener('click', (ev) => { if (ev.target === overlay) close(); });
  window.addEventListener('keydown', onKey);
  document.body.appendChild(overlay);
  void renderRecent();

  return {
    close,
    get isOpen() { return !closed; },
  };
}
