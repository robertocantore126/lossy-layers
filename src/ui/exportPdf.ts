import type { Topic } from '../core/types';
import { parsePageRange } from '../io/pdfWriter';
import { button, el, sign } from './controls';

export interface PdfExportChoice {
  scope: 'all' | 'topic' | 'range';
  topicId?: string;
  range?: string;
  quality: number;
}

const QUALITIES = [
  { value: 85, label: '85 · small' },
  { value: 92, label: '92 · balanced' },
  { value: 98, label: '98 · high' },
];

export function choosePdfExport(
  pageCount: number,
  topics: readonly Topic[],
  activeTopicId: string | null | undefined,
  initialTopicId?: string,
  topicPageCounts?: ReadonlyMap<string, number>,
): Promise<PdfExportChoice | null> {
  return new Promise((resolve) => {
    const defaultTopicId = initialTopicId ?? activeTopicId ?? topics[0]?.id ?? '';
    let scope: PdfExportChoice['scope'] = initialTopicId && defaultTopicId ? 'topic' : 'all';
    let topicId = defaultTopicId;
    let quality = 92;

    const overlay = el('div', 'modal-overlay');
    const card = el('div', 'modal-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', 'Export Notebook as PDF');

    const scopeRow = el('div', 'chips');
    const topicSection = el('div');
    const topicSelect = el('select') as HTMLSelectElement;
    topicSelect.setAttribute('aria-label', 'Chapter to export');
    for (const t of topics) {
      const count = topicPageCounts?.get(t.id);
      const label = count !== undefined ? `${t.name} (${count})` : t.name;
      const opt = el('option', undefined, label) as HTMLOptionElement;
      opt.value = t.id;
      opt.selected = t.id === topicId;
      topicSelect.appendChild(opt);
    }
    topicSelect.addEventListener('change', () => { topicId = topicSelect.value; sync(); });
    topicSection.append(sign('Chapter'), topicSelect);

    const rangeSection = el('div');
    const rangeInput = el('input') as HTMLInputElement;
    rangeInput.type = 'text';
    rangeInput.value = `1-${pageCount}`;
    rangeInput.placeholder = `1-${pageCount}, e.g. 1-3, 5`;
    rangeInput.setAttribute('aria-label', 'Page range');
    rangeSection.append(sign('Pages'), rangeInput);

    const qualityRow = el('div', 'chips');
    const detail = el('p', 'hint');
    const exportBtn = button('Export PDF', accept, 'chip accent');

    const sync = (): void => {
      for (const child of Array.from(scopeRow.children)) {
        child.setAttribute('aria-pressed', (child as HTMLElement).dataset['scope'] === scope ? 'true' : 'false');
      }
      for (const child of Array.from(qualityRow.children)) {
        child.setAttribute('aria-pressed', (child as HTMLElement).dataset['quality'] === String(quality) ? 'true' : 'false');
      }
      topicSection.style.display = scope === 'topic' && topics.length > 0 ? '' : 'none';
      rangeSection.style.display = scope === 'range' ? '' : 'none';

      let valid = true;
      if (scope === 'range') {
        const parsed = parsePageRange(rangeInput.value, pageCount);
        valid = parsed !== null;
        detail.textContent = parsed
          ? `${parsed.length} page${parsed.length === 1 ? '' : 's'} selected (full-quality flattened pages).`
          : `Enter page numbers or ranges between 1 and ${pageCount} (e.g. 1-3, 5).`;
      } else if (scope === 'topic') {
        const t = topics.find((x) => x.id === topicId);
        const count = topicPageCounts?.get(topicId);
        if (!t) {
          valid = false;
          detail.textContent = 'Select a chapter to export.';
        } else if (count === 0) {
          valid = false;
          detail.textContent = 'That chapter has no pages to export.';
        } else {
          detail.textContent = `Exports every page in chapter “${t.name}” with PDF bookmarks.`;
        }
      } else {
        detail.textContent = `Exports all ${pageCount} page${pageCount === 1 ? '' : 's'} with chapter bookmarks.`;
      }
      exportBtn.disabled = !valid;
    };

    const allBtn = button(`All pages (${pageCount})`, () => { scope = 'all'; sync(); }, 'chip');
    allBtn.dataset['scope'] = 'all';
    scopeRow.appendChild(allBtn);

    if (topics.length > 0) {
      const topicBtn = button('Chapter', () => { scope = 'topic'; sync(); }, 'chip');
      topicBtn.dataset['scope'] = 'topic';
      scopeRow.appendChild(topicBtn);
    }

    const rangeBtn = button('Page range', () => { scope = 'range'; sync(); requestAnimationFrame(() => rangeInput.focus()); }, 'chip');
    rangeBtn.dataset['scope'] = 'range';
    scopeRow.appendChild(rangeBtn);

    for (const q of QUALITIES) {
      const b = button(q.label, () => { quality = q.value; sync(); }, 'chip');
      b.dataset['quality'] = String(q.value);
      qualityRow.appendChild(b);
    }

    rangeInput.addEventListener('input', sync);

    let settled = false;
    const finish = (choice: PdfExportChoice | null): void => {
      if (settled) return;
      settled = true;
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(choice);
    };

    function accept(): void {
      if (exportBtn.disabled) return;
      finish({
        scope,
        ...(scope === 'topic' ? { topicId } : {}),
        ...(scope === 'range' ? { range: rangeInput.value } : {}),
        quality,
      });
    }

    function onKey(ev: KeyboardEvent): void {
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
    actions.append(button('Cancel', () => finish(null), 'chip'), exportBtn);

    card.append(
      el('h2', 'modal-title', 'Export Notebook as PDF'),
      sign('Scope'),
      scopeRow,
      topicSection,
      rangeSection,
      sign('Image quality'),
      qualityRow,
      detail,
      actions,
    );
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    sync();
  });
}
