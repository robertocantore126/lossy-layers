import { maxDocumentSide } from '../core/store';
import {
  clearRecentFiles,
  listRecentFiles,
  openRecentHandle,
  removeRecentFile,
  type RecentFileEntry,
} from '../io/recentFiles';
import { button, el } from './controls';
import type { NewDocumentChoice } from './newDocument';

export interface StartScreenCallbacks {
  onOpenFile(): void;
  onCreateDocument(choice: NewDocumentChoice): void;
  onOpenRecent(file: File, handle: FileSystemFileHandle): Promise<void>;
  onDismiss?(): void;
}

export interface StartScreenHandle {
  close(): void;
  readonly isOpen: boolean;
}

interface StartPreset {
  label: string;
  sub: string;
  width: number;
  height: number;
}

const START_PRESETS: readonly StartPreset[] = [
  { label: '1080 × 1080', sub: 'Square', width: 1080, height: 1080 },
  { label: '1920 × 1080', sub: 'Full HD', width: 1920, height: 1080 },
  { label: '2560 × 1440', sub: 'QHD 16:9', width: 2560, height: 1440 },
  { label: '3840 × 2160', sub: '4K UHD', width: 3840, height: 2160 },
  { label: '2000 × 2000', sub: '2K Square', width: 2000, height: 2000 },
  { label: '3000 × 3000', sub: '3K Square', width: 3000, height: 3000 },
  { label: '4096 × 4096', sub: '4K Square', width: 4096, height: 4096 },
  { label: '1080 × 1350', sub: 'Portrait 4:5', width: 1080, height: 1350 },
  { label: '2480 × 3508', sub: 'A4 · 300 dpi', width: 2480, height: 3508 },
  { label: '1275 × 1650', sub: 'Letter · 150 dpi', width: 1275, height: 1650 },
];

type BgChoice = 'white' | 'black' | 'transparent';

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
 * Startup selection panel (cphoto-style): pick a canvas preset or custom dimensions,
 * open a file from disk, or reopen a recent file.
 */
export function openStartScreen(cb: StartScreenCallbacks): StartScreenHandle {
  let closed = false;
  let bg: BgChoice = 'white';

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

  const makeChoice = (w: number, h: number): NewDocumentChoice => {
    const max = maxDocumentSide();
    const width = Math.max(1, Math.min(max, Math.round(w) || 1080));
    const height = Math.max(1, Math.min(max, Math.round(h) || 1080));
    const matte = bg === 'black' ? '#000000' : bg === 'transparent' ? 'transparent' : '#ffffff';
    const fill = bg === 'black' ? '#000000' : bg === 'transparent' ? null : '#ffffff';
    return { width, height, matte, fill, kind: 'pixels' };
  };

  const head = el('div', 'start-head');
  const titleWrap = el('div', 'start-title-wrap');
  titleWrap.append(
    el('h2', 'modal-title', 'Lossy'),
    el('p', 'hint start-sub', 'Pick a canvas size, open a file, or reopen a recent project.'),
  );
  const openBtn = button('Open file…', () => { cb.onOpenFile(); }, 'chip accent');
  head.append(titleWrap, openBtn);

  // --- Dimension presets grid (1-click create)
  const presetsHead = el('div', 'start-recent-head');
  presetsHead.append(el('span', 'start-section-title', 'New document'));
  const bgToggle = el('div', 'start-bg-group');
  const bgBtns: HTMLButtonElement[] = [];
  for (const opt of [['white', 'White'], ['black', 'Black'], ['transparent', 'Transparent']] as const) {
    const b = button(opt[1], () => {
      bg = opt[0];
      for (const btn of bgBtns) btn.setAttribute('aria-pressed', btn.dataset['bg'] === bg ? 'true' : 'false');
    }, 'start-bg-btn');
    b.dataset['bg'] = opt[0];
    b.setAttribute('aria-pressed', opt[0] === bg ? 'true' : 'false');
    bgBtns.push(b);
    bgToggle.append(b);
  }
  presetsHead.append(bgToggle);

  const presetGrid = el('div', 'start-preset-grid');
  for (const p of START_PRESETS) {
    const tile = el('button', 'start-preset-tile') as HTMLButtonElement;
    tile.type = 'button';
    tile.append(
      el('span', 'start-preset-size', p.label),
      el('span', 'start-preset-sub', p.sub),
    );
    tile.addEventListener('click', () => {
      close();
      cb.onCreateDocument(makeChoice(p.width, p.height));
    });
    presetGrid.append(tile);
  }

  // --- Custom dimensions row
  const customRow = el('div', 'start-custom-row');
  const wIn = el('input') as HTMLInputElement;
  const hIn = el('input') as HTMLInputElement;
  for (const [inp, val, aria] of [[wIn, 1920, 'Width in pixels'], [hIn, 1080, 'Height in pixels']] as const) {
    inp.type = 'number';
    inp.min = '1';
    inp.max = String(maxDocumentSide());
    inp.step = '1';
    inp.value = String(val);
    inp.className = 'size-input start-size-input';
    inp.setAttribute('aria-label', aria);
  }
  const createCustom = () => {
    close();
    cb.onCreateDocument(makeChoice(Number(wIn.value), Number(hIn.value)));
  };
  wIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') createCustom(); });
  hIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') createCustom(); });
  customRow.append(
    el('span', 'start-custom-lbl', 'Custom'),
    wIn,
    el('span', 'start-custom-x', '×'),
    hIn,
    el('span', 'start-custom-lbl', 'px'),
    button('Create', createCustom, 'chip'),
  );

  // --- Recent files section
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

  card.append(head, presetsHead, presetGrid, customRow, recentHead, recentList, statusLine);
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
