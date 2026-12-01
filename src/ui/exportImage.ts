import { button, el, sign } from './controls';

export interface CleanExportChoice {
  mime: 'image/png' | 'image/jpeg' | 'image/webp';
  /** 1–100; ignored by PNG, which is lossless. */
  quality: number;
  /** Whether to export only the active page or all pages as numbered files. */
  scope: 'current' | 'all';
}

interface Format {
  id: 'png' | 'jpeg' | 'webp';
  label: string;
  mime: CleanExportChoice['mime'];
  note: string;
}

const FORMATS: readonly Format[] = [
  { id: 'png', label: 'PNG', mime: 'image/png', note: 'Lossless, keeps transparency' },
  { id: 'jpeg', label: 'JPEG', mime: 'image/jpeg', note: 'Small, no transparency; the matte shows through' },
  { id: 'webp', label: 'WebP', mime: 'image/webp', note: 'Small, keeps transparency' },
];

const QUALITIES = [
  { value: 85, label: '85 · small' },
  { value: 92, label: '92 · balanced' },
  { value: 98, label: '98 · high' },
];

/** The file extension for a clean export's MIME type. */
export function cleanExtension(mime: string): string {
  return mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png';
}

/**
 * File › Export Clean Image: the picture in an ordinary format.
 *
 * The status-bar Export always runs the crunch, which is the point of the app;
 * this is how the undamaged composite leaves it. PNG is the default because
 * the clean picture is the one that must not lose anything.
 */
export function chooseCleanExport(
  width: number,
  height: number,
  matte: string,
  pageCount = 1,
  activePage = 0,
): Promise<CleanExportChoice | null> {
  return new Promise((resolve) => {
    let format = FORMATS[0]!;
    let quality = 92;
    let scope: 'current' | 'all' = 'current';

    const overlay = el('div', 'modal-overlay');
    const card = el('div', 'modal-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', 'Export clean image');

    const formatRow = el('div', 'chips');
    const qualityRow = el('div', 'chips');
    const scopeRow = el('div', 'chips');
    const scopeSection = el('div');
    const qualitySection = el('div');
    const detail = el('p', 'hint');

    const sync = (): void => {
      for (const child of Array.from(formatRow.children)) {
        child.setAttribute('aria-pressed', (child as HTMLElement).dataset['format'] === format.id ? 'true' : 'false');
      }
      for (const child of Array.from(qualityRow.children)) {
        child.setAttribute('aria-pressed', (child as HTMLElement).dataset['quality'] === String(quality) ? 'true' : 'false');
      }
      for (const child of Array.from(scopeRow.children)) {
        child.setAttribute('aria-pressed', (child as HTMLElement).dataset['scope'] === scope ? 'true' : 'false');
      }
      scopeSection.style.display = pageCount > 1 ? '' : 'none';
      // `hidden` loses to the flex rule on `.chips`, so hide the section itself.
      qualitySection.style.display = format.id === 'png' ? 'none' : '';
      const prefix = pageCount > 1 && scope === 'all' ? `${pageCount} pages, ` : '';
      detail.textContent = format.id === 'png'
        ? `${prefix}Lossless ${width} × ${height}, every layer exactly as the Clean view draws it.`
        : format.id === 'webp'
          ? `${prefix}${width} × ${height} at quality ${quality}, transparency kept.`
          : `${prefix}${width} × ${height} at quality ${quality}. Empty areas fall through to the ${matte === '#ffffff' ? 'white' : matte === '#000000' ? 'black' : `${matte} colour`} matte.`;
    };

    for (const f of FORMATS) {
      const b = button(f.label, () => { format = f; sync(); }, 'chip', f.note);
      b.dataset['format'] = f.id;
      formatRow.appendChild(b);
    }
    for (const q of QUALITIES) {
      const b = button(q.label, () => { quality = q.value; sync(); }, 'chip');
      b.dataset['quality'] = String(q.value);
      qualityRow.appendChild(b);
    }
    qualitySection.append(sign('Quality'), qualityRow);

    if (pageCount > 1) {
      const curBtn = button(`Current page (Page ${activePage + 1})`, () => { scope = 'current'; sync(); }, 'chip');
      curBtn.dataset['scope'] = 'current';
      const allBtn = button(`All pages (${pageCount} files)`, () => { scope = 'all'; sync(); }, 'chip');
      allBtn.dataset['scope'] = 'all';
      scopeRow.append(curBtn, allBtn);
      scopeSection.append(sign('Pages'), scopeRow);
    }

    let settled = false;
    const finish = (choice: CleanExportChoice | null): void => {
      if (settled) return;
      settled = true;
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(choice);
    };
    const accept = (): void => finish({ mime: format.mime, quality, scope });
    function onKey(ev: KeyboardEvent): void {
      // Captured first, so the app's own shortcuts never see keys typed here.
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        finish(null);
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        accept();
      }
    }
    document.addEventListener('keydown', onKey, true);
    overlay.addEventListener('pointerdown', (ev) => {
      if (ev.target === overlay) finish(null);
    });

    const actions = el('div', 'modal-actions');
    actions.append(button('Cancel', () => finish(null), 'chip'), button('Export', accept, 'chip accent'));
    card.append(
      el('h2', 'modal-title', 'Export clean image'),
      sign('Format'),
      formatRow,
      scopeSection,
      qualitySection,
      detail,
      el('p', 'hint', 'This is the Clean view: every layer, nothing compressed. The status-bar Export applies the selected crunch method instead.'),
      actions,
    );
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    sync();
  });
}
