import { findInNotebook, type FindMatch } from '../core/notebookFind';
import type { Store } from '../core/store';
import { button, el } from './controls';

export interface FindBarActions {
  goToMatch(match: FindMatch | null): void;
  replaceMatch(match: FindMatch, replacement: string): boolean;
  replaceAll(matches: readonly FindMatch[], replacement: string): number;
  onClose?(): void;
}

/**
 * Floating Ctrl+F Find & Replace bar over the viewport, searching `TextData`
 * across all notebook pages or within the active page's topic.
 */
export class FindBar {
  readonly root: HTMLElement;
  private queryInput: HTMLInputElement;
  private replaceInput: HTMLInputElement;
  private replaceRow: HTMLElement;
  private countEl: HTMLElement;
  private scopeSelect: HTMLSelectElement;
  private caseBtn: HTMLButtonElement;
  private replaceToggle: HTMLButtonElement;
  private matches: FindMatch[] = [];
  private cursor = -1;
  private caseSensitive = false;
  private lastDocKey = '';

  constructor(private store: Store, private actions: FindBarActions) {
    this.root = el('div', 'find-bar');
    this.root.hidden = true;
    this.root.setAttribute('role', 'search');
    this.root.setAttribute('aria-label', 'Find in notebook');

    this.replaceToggle = button('▸', () => this.toggleReplace(), 'chip', 'Toggle Replace');
    this.replaceToggle.setAttribute('aria-expanded', 'false');

    this.queryInput = el('input', 'find-input') as HTMLInputElement;
    this.queryInput.type = 'text';
    this.queryInput.placeholder = 'Find text…';
    this.queryInput.setAttribute('aria-label', 'Find text');

    this.countEl = el('span', 'find-count mono', '0 / 0');

    this.scopeSelect = el('select', 'find-scope') as HTMLSelectElement;
    this.scopeSelect.setAttribute('aria-label', 'Search scope');
    const optAll = el('option', undefined, 'All pages') as HTMLOptionElement;
    optAll.value = 'all';
    const optTopic = el('option', undefined, 'Current chapter') as HTMLOptionElement;
    optTopic.value = 'topic';
    this.scopeSelect.append(optAll, optTopic);

    this.caseBtn = button('Aa', () => {
      this.caseSensitive = !this.caseSensitive;
      this.caseBtn.setAttribute('aria-pressed', String(this.caseSensitive));
      this.refresh(true);
    }, 'chip', 'Match case');
    this.caseBtn.setAttribute('aria-pressed', 'false');

    const prevBtn = button('↑', () => this.step(-1), 'chip', 'Previous match (Shift+Enter)');
    const nextBtn = button('↓', () => this.step(1), 'chip', 'Next match (Enter)');
    const closeBtn = button('×', () => this.close(), 'chip', 'Close (Esc)');

    const topRow = el('div', 'find-row');
    topRow.append(this.replaceToggle, this.queryInput, this.countEl, this.scopeSelect, this.caseBtn, prevBtn, nextBtn, closeBtn);

    this.replaceRow = el('div', 'find-row');
    this.replaceRow.hidden = true;
    this.replaceInput = el('input', 'replace-input') as HTMLInputElement;
    this.replaceInput.type = 'text';
    this.replaceInput.placeholder = 'Replace with…';
    this.replaceInput.setAttribute('aria-label', 'Replace with');
    const repBtn = button('Replace', () => this.doReplaceOne(), 'chip');
    const repAllBtn = button('All', () => this.doReplaceAll(), 'chip', 'Replace all matches in scope');
    this.replaceRow.append(this.replaceInput, repBtn, repAllBtn);

    this.root.append(topRow, this.replaceRow);

    this.queryInput.addEventListener('input', () => this.refresh(true));
    this.scopeSelect.addEventListener('change', () => this.refresh(true));
    this.queryInput.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') {
        ev.preventDefault();
        if (!this.matches.length) this.refresh(true);
        else this.step(ev.shiftKey ? -1 : 1);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        this.close();
      }
    });
    this.replaceInput.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') {
        ev.preventDefault();
        this.doReplaceOne();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        this.close();
      }
    });
    this.root.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  get currentMatches(): readonly FindMatch[] {
    return this.matches;
  }

  get currentIndex(): number {
    return this.cursor;
  }

  open(showReplace = false): void {
    this.root.hidden = false;
    this.syncScopeOption();
    if (showReplace) this.setReplaceVisible(true);
    this.refresh(false);
    this.queryInput.focus();
    this.queryInput.select();
  }

  close(): void {
    if (this.root.hidden) return;
    this.root.hidden = true;
    this.matches = [];
    this.cursor = -1;
    this.actions.goToMatch(null);
    this.actions.onClose?.();
  }

  private toggleReplace(): void {
    this.setReplaceVisible(Boolean(this.replaceRow.hidden));
  }

  private setReplaceVisible(visible: boolean): void {
    this.replaceRow.hidden = !visible;
    this.replaceToggle.textContent = visible ? '▾' : '▸';
    this.replaceToggle.setAttribute('aria-expanded', String(visible));
  }

  private syncScopeOption(): void {
    const topic = this.store.topicById(this.store.doc.topicId);
    const opt = this.scopeSelect.options[1]!;
    opt.disabled = !topic;
    opt.textContent = topic ? `Chapter: ${topic.name}` : 'Current chapter';
    if (!topic && this.scopeSelect.value === 'topic') {
      this.scopeSelect.value = 'all';
    }
  }

  private textKey(): string {
    const parts: string[] = [];
    const pages = this.store.pages;
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i]!;
      parts.push(p.topicId ?? '');
      for (const l of p.layers) {
        if (l.text) parts.push(`${l.id}:${l.visible ? 1 : 0}:${l.text.content}`);
      }
      parts.push('\x01');
    }
    return parts.join('\x00');
  }

  refresh(navigate: boolean): void {
    this.syncScopeOption();
    this.lastDocKey = this.textKey();
    const scope = this.scopeSelect.value === 'topic' ? 'topic' : 'all';
    const topicId = scope === 'topic' ? (this.store.doc.topicId ?? null) : undefined;
    this.matches = findInNotebook(this.store.notebook, this.queryInput.value, {
      scope,
      topicId,
      caseSensitive: this.caseSensitive,
    });
    if (!this.matches.length) {
      this.cursor = -1;
      this.countEl.textContent = '0 / 0';
      if (navigate) this.actions.goToMatch(null);
      return;
    }
    const active = this.store.activePageIndex;
    const firstFromActive = this.matches.findIndex((m) => m.pageIndex >= active);
    this.cursor = firstFromActive >= 0 ? firstFromActive : 0;
    this.syncCount();
    if (navigate) this.actions.goToMatch(this.matches[this.cursor]!);
  }

  /**
   * Search again if any text changed since the last search (typed by hand,
   * pages moved): match offsets and page numbers from before would point at
   * the wrong characters. The cursor stays on the match at or after the one
   * it was on.
   */
  private resync(): void {
    if (this.textKey() === this.lastDocKey) return;
    const prev = this.cursor >= 0 ? this.matches[this.cursor] : null;
    this.refresh(false);
    if (prev && this.matches.length) {
      const anchor = this.matches.findIndex(
        (m) => m.pageIndex > prev.pageIndex
          || (m.pageIndex === prev.pageIndex && (m.layerId > prev.layerId || (m.layerId === prev.layerId && m.start >= prev.start))),
      );
      if (anchor >= 0) { this.cursor = anchor; this.syncCount(); }
    }
  }

  step(delta: 1 | -1): void {
    if (this.textKey() !== this.lastDocKey) {
      this.resync();
      if (!this.matches.length) {
        this.actions.goToMatch(null);
        return;
      }
    }
    if (!this.matches.length) {
      this.countEl.textContent = '0 / 0';
      this.actions.goToMatch(null);
      return;
    }
    if (this.cursor < 0) this.cursor = 0;
    else this.cursor = (this.cursor + delta + this.matches.length) % this.matches.length;
    this.syncCount();
    this.actions.goToMatch(this.matches[this.cursor]!);
  }

  setQuery(q: string, scope?: 'all' | 'topic'): void {
    this.queryInput.value = q;
    if (scope) this.scopeSelect.value = scope;
    this.refresh(true);
  }

  private doReplaceOne(): void {
    this.resync();
    const m = this.cursor >= 0 ? this.matches[this.cursor] : null;
    if (!m) return;
    if (this.actions.replaceMatch(m, this.replaceInput.value)) {
      const prevCursor = this.cursor;
      this.refresh(false);
      if (this.matches.length) {
        this.cursor = Math.min(prevCursor, this.matches.length - 1);
        this.syncCount();
        this.actions.goToMatch(this.matches[this.cursor]!);
      } else {
        this.actions.goToMatch(null);
      }
    }
  }

  private doReplaceAll(): void {
    this.resync();
    if (!this.matches.length) return;
    const count = this.actions.replaceAll(this.matches, this.replaceInput.value);
    if (count > 0) this.refresh(true);
  }

  private syncCount(): void {
    this.countEl.textContent = this.matches.length ? `${this.cursor + 1} / ${this.matches.length}` : '0 / 0';
  }
}
