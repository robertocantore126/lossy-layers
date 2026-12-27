import { ctx2d } from '../core/canvas';
import type { History } from '../core/history';
import { chapterMistakeTargets } from '../core/quiz';
import type { Store } from '../core/store';
import type { DocState, Topic } from '../core/types';
import { el, iconButton } from './controls';
import { closePopups, openPopup, popMenu, type PopItem } from './popMenu';
import { buildStudyMenuStrips } from './studyMenuStrips';

const ICONS = {
  add: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M12 8v8M8 12h8"/>',
  subpage: '<path d="M4 5h10v10H4z"/><path d="M9 15v4h4"/><path d="M16 14v5M13.5 16.5h5"/>',
  topic: '<path d="M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z"/><path d="M12 11v5M9.5 13.5h5"/>',
  duplicate: '<rect x="8" y="8" width="12" height="12" rx="1.5"/><path d="M4 16V5.5A1.5 1.5 0 0 1 5.5 4H16"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  remove: '<path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/>',
};

const DRAG_THRESHOLD = 4;
const THUMB_MAX_CSS = 96;
const AUTO_SCROLL_EDGE = 36;
const AUTO_SCROLL_MAX = 14;
const TOPIC_INDENT_PX = 10;
const DEPTH_INDENT_PX = 14;

export interface PagesPanelActions {
  selectPage(index: number): void;
  getThumbnail(doc: DocState): HTMLCanvasElement | null;
  runCommand(id: string): void;
  refresh(): void;
  copyTopicText?(topicId: string): void;
  copyPageText?(pageIndex: number): void;
  exportTopicPdf?(topicId: string): void;
  copyChapterQuizPrompt?(topicId: string): void;
  copyChapterFlashcardsPrompt?(topicId: string): void;
  pasteChapterStudy?(topicId: string, preferredKind: 'quiz' | 'flashcards'): Promise<void> | void;
  openChapterQuiz?(topicId: string, quizId: string): void;
  removeChapterQuiz?(topicId: string, quizId: string): void;
  toggleChapterQuizMistakes?(topicId: string): void;
  openChapterFlashcards?(topicId: string, deckId: string): void;
  removeChapterFlashcards?(topicId: string, deckId: string): void;
  activeQuizKey?: () => { chapterId: string; quizId: string } | null;
  activeFlashcardKey?: () => { chapterId: string; deckId: string } | null;
}

type PageDropTarget =
  | { kind: 'into-topic'; topicId: string; header: HTMLElement }
  | { kind: 'into-page'; parentPageId: string; parentIndex: number; row: HTMLElement }
  | { kind: 'line'; lineY: number; indentPx: number; insertBeforeIndex: number; targetParentPageId: string | null; targetTopicId: string | null };

interface TopicDropTarget {
  lineY: number;
  insertBeforePageIndex: number;
  insertBeforeTopicId?: string;
}

/**
 * Side-panel list of hierarchical pages grouped by topics with thumbnails,
 * inline page/topic renaming, collapse toggles, subtree drag-reordering/nesting,
 * and edge auto-scroll.
 */
export class PagesPanel {
  readonly root: HTMLElement;
  private list: HTMLElement;
  private foot: HTMLElement;
  private dropLine: HTMLElement;
  private buttons: Record<string, HTMLButtonElement> = {};
  private renderQueued = 0;
  private thumbObserver: IntersectionObserver | null = null;
  private pendingThumbs = new Map<HTMLCanvasElement, DocState>();
  private renamingTopicId: string | null = null;
  private renamingPageId: string | null = null;
  private autoScrollRaf = 0;
  private dragClientY = 0;
  private dragClientX = 0;
  private activeDropUpdate: (() => void) | null = null;
  private lastLayoutKey = '';
  private lastActiveIndex = -1;
  private cardsByIndex = new Map<number, { card: HTMLElement; thumb: HTMLCanvasElement }>();

  constructor(
    private store: Store,
    private history: History,
    private actions: PagesPanelActions,
  ) {
    this.list = el('div', 'pages-list');
    this.list.setAttribute('role', 'listbox');
    this.list.setAttribute('aria-label', 'Pages');

    this.dropLine = el('div', 'pages-drop-line');
    this.dropLine.hidden = true;

    this.foot = this.buildFoot();
    this.root = el('div', 'pages-panel');
    this.root.append(this.list, this.foot);

    if (typeof IntersectionObserver !== 'undefined') {
      this.thumbObserver = new IntersectionObserver(
        (entries) => {
          for (const e of entries) {
            if (!e.isIntersecting) continue;
            const cv = e.target as HTMLCanvasElement;
            const page = this.pendingThumbs.get(cv);
            if (!page) continue;
            this.pendingThumbs.delete(cv);
            this.thumbObserver?.unobserve(cv);
            this.paintThumb(cv, page);
          }
        },
        { root: this.list, rootMargin: '200px 0px' },
      );
    }

    this.store.subscribe((reason) => {
      if (reason === 'selection') return;
      this.queueRender();
    }, { ui: true });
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
    this.buttons['subpage'] = iconButton('pg-subpage', 'Add subpage', ICONS.subpage, () => this.actions.runCommand('page.addSubpage'));
    this.buttons['topic'] = iconButton('pg-topic', 'New chapter', ICONS.topic, () => this.actions.runCommand('page.newTopic'));
    this.buttons['duplicate'] = iconButton('pg-dup', 'Duplicate page', ICONS.duplicate, () => this.actions.runCommand('page.duplicate'));
    this.buttons['up'] = iconButton('pg-up', 'Move page up', ICONS.up, () => this.actions.runCommand('page.moveUp'));
    this.buttons['down'] = iconButton('pg-down', 'Move page down', ICONS.down, () => this.actions.runCommand('page.moveDown'));
    this.buttons['remove'] = iconButton('pg-del', 'Delete page', ICONS.remove, () => this.actions.runCommand('page.delete'));
    foot.append(
      this.buttons['add'],
      this.buttons['subpage'],
      this.buttons['topic'],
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
    this.buttons['up']!.disabled = !this.store.canMovePageStep(active, -1);
    this.buttons['down']!.disabled = !this.store.canMovePageStep(active, 1);
    this.buttons['remove']!.disabled = count <= 1;
  }

  private paintThumb(thumb: HTMLCanvasElement, page: DocState): void {
    const src = this.actions.getThumbnail(page);
    const w = src?.width ?? page.width;
    const h = src?.height ?? page.height;
    const k = Math.min(THUMB_MAX_CSS / Math.max(1, w), THUMB_MAX_CSS / Math.max(1, h));
    thumb.width = Math.max(1, Math.round(w * k));
    thumb.height = Math.max(1, Math.round(h * k));
    thumb.style.width = '';
    thumb.style.height = '';
    const c = ctx2d(thumb);
    if (src) {
      c.imageSmoothingQuality = 'high';
      c.drawImage(src, 0, 0, thumb.width, thumb.height);
    } else {
      c.fillStyle = page.matte || '#ffffff';
      c.fillRect(0, 0, thumb.width, thumb.height);
    }
  }

  /** Repaint thumbnail for a page that just finished loading/rendering asynchronously. */
  refreshThumbnail(page: DocState): void {
    if (!this.root.offsetParent) return;
    const idx = this.store.pages.indexOf(page);
    if (idx < 0) return;
    const cached = this.cardsByIndex.get(idx);
    const thumb = cached?.thumb ?? this.list.querySelector<HTMLElement>(`.page-row[data-page-index="${idx}"]`)?.querySelector<HTMLCanvasElement>('.page-thumb');
    if (thumb && (!this.pendingThumbs.has(thumb) || idx === this.store.activePageIndex)) {
      if (this.pendingThumbs.has(thumb)) {
        this.pendingThumbs.delete(thumb);
        this.thumbObserver?.unobserve(thumb);
      }
      this.paintThumb(thumb, page);
    }
  }

  private moveTopicMenuItems(index: number): PopItem[] {
    const page = this.store.pages[index];
    const currentTid = page?.topicId ?? null;
    const items: PopItem[] = this.store.topics.map((t) => ({
      label: `${currentTid === t.id ? '✓ ' : ''}${t.name}`,
      run: () => {
        this.history.pushNotebook('Move Page to Chapter');
        this.store.movePageToTopic(index, t.id);
        this.actions.refresh();
      },
    }));
    if (currentTid) {
      items.push({
        label: 'No Chapter',
        separatorBefore: items.length > 0,
        run: () => {
          this.history.pushNotebook('Remove Page from Chapter');
          this.store.movePageToTopic(index, null);
          this.actions.refresh();
        },
      });
    }
    items.push({
      label: 'New Chapter…',
      separatorBefore: items.length > 0,
      run: () => {
        this.history.pushNotebook('New Chapter');
        const created = this.store.addTopic(undefined, index);
        this.renamingTopicId = created.id;
        this.actions.refresh();
      },
    });
    return items;
  }

  private canIndent(index: number): boolean {
    const pages = this.store.pages;
    const target = pages[index];
    if (!target || this.store.pageDepth(index) >= 6) return false;
    const curParent = target.parentPageId ?? null;
    const topic = target.topicId ?? null;
    for (let j = index - 1; j >= 0; j--) {
      const cand = pages[j]!;
      if ((cand.topicId ?? null) !== topic) break;
      if ((cand.parentPageId ?? null) === curParent) return true;
    }
    return false;
  }

  private pageMenu(index: number, anchor: HTMLElement): PopItem[] {
    const count = this.store.pageCount();
    const page = this.store.pages[index];
    return [
      {
        label: 'Add Page After',
        run: () => {
          this.history.pushNotebook('Add Page');
          this.store.addPage(index, { topicId: page?.topicId ?? null });
          this.actions.refresh();
        },
      },
      {
        label: 'Add Subpage',
        run: () => {
          this.history.pushNotebook('Add Subpage');
          this.store.addSubpage(index);
          this.actions.refresh();
        },
      },
      {
        label: 'Rename Page',
        run: () => {
          this.renamingPageId = page?.pageId ?? null;
          this.render();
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
        label: 'Make Subpage (Indent)',
        separatorBefore: true,
        disabled: !this.canIndent(index),
        run: () => {
          this.history.pushNotebook('Make Subpage');
          this.store.indentPage(index);
          this.actions.refresh();
        },
      },
      {
        label: 'Move Out (Outdent)',
        disabled: !page?.parentPageId,
        run: () => {
          this.history.pushNotebook('Outdent Page');
          this.store.outdentPage(index);
          this.actions.refresh();
        },
      },
      {
        label: 'Move to Chapter…',
        separatorBefore: true,
        run: () => {
          requestAnimationFrame(() => popMenu(anchor, this.moveTopicMenuItems(index), 'below'));
        },
      },
      {
        label: 'Copy Page Text',
        run: () => this.actions.copyPageText?.(index),
      },
      {
        label: 'Move Up',
        separatorBefore: true,
        disabled: !this.store.canMovePageStep(index, -1),
        run: () => {
          this.history.pushNotebook('Move Page Up');
          this.store.movePageStep(index, -1);
          this.actions.refresh();
        },
      },
      {
        label: 'Move Down',
        disabled: !this.store.canMovePageStep(index, 1),
        run: () => {
          this.history.pushNotebook('Move Page Down');
          this.store.movePageStep(index, 1);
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

  private topicMenu(topic: Topic): PopItem[] {
    const indices = this.store.topicPages(topic.id);
    const lastIdx = indices.length ? indices[indices.length - 1]! : this.store.pageCount() - 1;
    return [
      {
        label: 'Rename Chapter',
        run: () => {
          this.renamingTopicId = topic.id;
          this.render();
        },
      },
      {
        label: 'Add Page to Chapter',
        run: () => {
          this.history.pushNotebook('Add Page');
          this.store.addPage(lastIdx, { topicId: topic.id });
          this.actions.refresh();
        },
      },
      {
        label: 'Copy Chapter Text',
        separatorBefore: true,
        disabled: indices.length === 0,
        run: () => this.actions.copyTopicText?.(topic.id),
      },
      {
        label: 'Export Chapter as PDF…',
        disabled: indices.length === 0,
        run: () => this.actions.exportTopicPdf?.(topic.id),
      },
      {
        label: 'Delete Chapter (Keep Pages)',
        separatorBefore: true,
        run: () => {
          this.history.pushNotebook('Delete Chapter');
          this.store.deleteTopic(topic.id);
          this.actions.refresh();
        },
      },
    ];
  }

  private openChapterContextMenu(topic: Topic, anchor: HTMLElement): void {
    const pop = el('div', 'menu-pop ctx-menu');
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', `Chapter ${topic.name}`);

    const studyHost = el('div', 'ctx-study-host');
    const renderStudy = (): void => {
      const live = this.store.topicById(topic.id);
      if (!live) { closePopups(); return; }
      const aq = this.actions.activeQuizKey?.();
      const af = this.actions.activeFlashcardKey?.();
      studyHost.replaceChildren(buildStudyMenuStrips({
        quizzes: live.quizzes ?? [],
        flashcards: live.flashcards ?? [],
        showQuizMistakes: Boolean(live.showQuizMistakes),
        activeQuizId: aq && aq.chapterId === live.id ? aq.quizId : null,
        activeDeckId: af && af.chapterId === live.id ? af.deckId : null,
        onOpenQuiz: (quizId) => {
          closePopups();
          this.actions.openChapterQuiz?.(live.id, quizId);
        },
        onRemoveQuiz: (quizId) => {
          this.actions.removeChapterQuiz?.(live.id, quizId);
          renderStudy();
        },
        onAddQuizFromClipboard: () => {
          void Promise.resolve(this.actions.pasteChapterStudy?.(live.id, 'quiz')).then(() => {
            if (pop.isConnected) renderStudy();
          });
        },
        onAddFlashcardsFromClipboard: () => {
          void Promise.resolve(this.actions.pasteChapterStudy?.(live.id, 'flashcards')).then(() => {
            if (pop.isConnected) renderStudy();
          });
        },
        onToggleMistakes: () => {
          this.actions.toggleChapterQuizMistakes?.(live.id);
          renderStudy();
        },
        onCopyQuizPrompt: () => {
          closePopups();
          this.actions.copyChapterQuizPrompt?.(live.id);
        },
        onOpenFlashcards: (deckId) => {
          closePopups();
          this.actions.openChapterFlashcards?.(live.id, deckId);
        },
        onRemoveFlashcards: (deckId) => {
          this.actions.removeChapterFlashcards?.(live.id, deckId);
          renderStudy();
        },
        onCopyFlashcardsPrompt: () => {
          closePopups();
          this.actions.copyChapterFlashcardsPrompt?.(live.id);
        },
      }));
    };
    renderStudy();
    pop.appendChild(studyHost);

    for (const it of this.topicMenu(topic)) {
      if (it.separatorBefore || it.label === 'Rename Chapter') {
        if (pop.lastChild) pop.appendChild(el('div', 'menu-sep'));
      }
      const row = el('button', 'menu-row') as HTMLButtonElement;
      row.type = 'button';
      row.setAttribute('role', 'menuitem');
      row.disabled = Boolean(it.disabled);
      row.append(el('span', 'menu-label', it.label), el('span', 'menu-key', it.shortcut ?? ''));
      row.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (it.disabled) return;
        closePopups();
        it.run?.();
      });
      pop.appendChild(row);
    }

    openPopup(anchor, pop, 'below');
  }

  private stopAutoScroll(): void {
    if (this.autoScrollRaf) {
      cancelAnimationFrame(this.autoScrollRaf);
      this.autoScrollRaf = 0;
    }
    this.activeDropUpdate = null;
  }

  private startAutoScroll(update: () => void): void {
    this.activeDropUpdate = update;
    if (this.autoScrollRaf) return;
    const step = (): void => {
      if (!this.activeDropUpdate) { this.autoScrollRaf = 0; return; }
      const rect = this.list.getBoundingClientRect();
      let delta = 0;
      if (this.dragClientY < rect.top + AUTO_SCROLL_EDGE) {
        const t = Math.min(1, (rect.top + AUTO_SCROLL_EDGE - this.dragClientY) / AUTO_SCROLL_EDGE);
        delta = -Math.max(2, Math.round(t * AUTO_SCROLL_MAX));
      } else if (this.dragClientY > rect.bottom - AUTO_SCROLL_EDGE) {
        const t = Math.min(1, (this.dragClientY - (rect.bottom - AUTO_SCROLL_EDGE)) / AUTO_SCROLL_EDGE);
        delta = Math.max(2, Math.round(t * AUTO_SCROLL_MAX));
      }
      if (delta !== 0) {
        const before = this.list.scrollTop;
        this.list.scrollTop += delta;
        if (this.list.scrollTop !== before) this.activeDropUpdate();
      }
      this.autoScrollRaf = requestAnimationFrame(step);
    };
    this.autoScrollRaf = requestAnimationFrame(step);
  }

  private clearDropChrome(): void {
    this.dropLine.hidden = true;
    this.dropLine.style.left = '6px';
    for (const h of this.list.querySelectorAll('.drop-into')) h.classList.remove('drop-into');
  }

  private showDropLine(lineY: number, indentPx = 0): void {
    this.clearDropChrome();
    this.dropLine.style.top = `${Math.round(lineY)}px`;
    this.dropLine.style.left = `${6 + Math.max(0, indentPx)}px`;
    this.dropLine.hidden = false;
  }

  private listRelativeY(clientY: number): number {
    const r = this.list.getBoundingClientRect();
    return clientY - r.top + this.list.scrollTop;
  }

  private computePageDropTarget(clientY: number, draggingIndex = -1, clientX?: number): PageDropTarget {
    const pages = this.store.pages;
    const dragRange = draggingIndex >= 0 && draggingIndex < pages.length ? this.store.pageSubtreeRange(draggingIndex) : null;

    const headers = Array.from(this.list.querySelectorAll<HTMLElement>('.topic-header'));
    for (const h of headers) {
      const box = h.getBoundingClientRect();
      if (clientY >= box.top + box.height * 0.2 && clientY <= box.bottom - box.height * 0.2) {
        return { kind: 'into-topic', topicId: h.dataset['topicId']!, header: h };
      }
    }

    const rowEls = Array.from(this.list.querySelectorAll<HTMLElement>('.page-row'));
    for (const r of rowEls) {
      const idx = Number(r.dataset['pageIndex']);
      const targetPage = pages[idx];
      if (!targetPage?.pageId) continue;
      if (dragRange && idx >= dragRange.start && idx <= dragRange.end) continue;
      const box = r.getBoundingClientRect();
      if (clientY >= box.top + box.height * 0.27 && clientY <= box.bottom - box.height * 0.27) {
        const parentEnd = this.store.pageSubtreeRange(idx).end;
        const canNest = draggingIndex < 0 || this.store.canMovePageSubtree(draggingIndex, parentEnd + 1, targetPage.pageId);
        if (canNest) {
          return { kind: 'into-page', parentPageId: targetPage.pageId, parentIndex: idx, row: r };
        }
      }
    }

    const items = Array.from(this.list.children).filter(
      (el): el is HTMLElement => el instanceof HTMLElement && (el.classList.contains('topic-header') || el.classList.contains('page-row')),
    );
    if (!items.length) {
      return { kind: 'line', lineY: 4, indentPx: 0, insertBeforeIndex: 0, targetParentPageId: null, targetTopicId: null };
    }

    interface Slot {
      lineY: number;
      indentPx: number;
      insertBeforeIndex: number;
      targetParentPageId: string | null;
      targetTopicId: string | null;
    }
    const slots: Slot[] = [];
    const pushSlot = (slot: Slot): void => {
      if (dragRange && slot.insertBeforeIndex > dragRange.start && slot.insertBeforeIndex <= dragRange.end) return;
      slots.push(slot);
    };
    const listRect = this.list.getBoundingClientRect();
    let firstPageIndexSeen = 0;

    for (let k = 0; k < items.length; k++) {
      const elItem = items[k]!;
      const box = elItem.getBoundingClientRect();
      const topY = this.listRelativeY(box.top);
      const botY = this.listRelativeY(box.bottom);
      if (elItem.classList.contains('topic-header')) {
        const tid = elItem.dataset['topicId']!;
        const topicIdx = this.store.topicPages(tid);
        const startIdx = topicIdx.length ? topicIdx[0]! : firstPageIndexSeen;
        const endIdx = topicIdx.length ? topicIdx[topicIdx.length - 1]! + 1 : firstPageIndexSeen;
        firstPageIndexSeen = endIdx;
        pushSlot({ lineY: topY - 2, indentPx: 0, insertBeforeIndex: startIdx, targetParentPageId: null, targetTopicId: null });
        const topic = this.store.topicById(tid);
        if (topic && !topic.collapsed) {
          pushSlot({ lineY: botY + 2, indentPx: TOPIC_INDENT_PX, insertBeforeIndex: startIdx, targetParentPageId: null, targetTopicId: tid });
        } else {
          pushSlot({ lineY: botY + 2, indentPx: 0, insertBeforeIndex: endIdx, targetParentPageId: null, targetTopicId: null });
        }
      } else {
        const idx = Number(elItem.dataset['pageIndex']);
        const subEnd = this.store.pageSubtreeRange(idx).end;
        firstPageIndexSeen = subEnd + 1;
        if (dragRange && idx > dragRange.start && idx <= dragRange.end) continue;

        const page = pages[idx]!;
        const depth = this.store.pageDepth(idx);
        const pageTid = page.topicId ?? null;
        const topicOffset = pageTid ? TOPIC_INDENT_PX : 0;
        if (!pageTid && depth === 0) {
          pushSlot({ lineY: topY - 2, indentPx: 0, insertBeforeIndex: idx, targetParentPageId: null, targetTopicId: null });
        }

        if (subEnd > idx && !page.collapsed && page.pageId) {
          // Parent header with expanded subpages: slot right below it inserts as its first child.
          pushSlot({
            lineY: botY + 2,
            indentPx: topicOffset + (depth + 1) * DEPTH_INDENT_PX,
            insertBeforeIndex: idx + 1,
            targetParentPageId: page.pageId,
            targetTopicId: pageTid,
          });
        } else {
          // Leaf or collapsed parent: allow outdenting to any ancestor whose subtree also ends at `subEnd`.
          let chosenDepth = depth;
          let chosenParent: string | null = page.parentPageId ?? null;
          if (clientX !== undefined && depth > 0) {
            const levels: { depth: number; parentId: string | null }[] = [{ depth, parentId: chosenParent }];
            let curPid: string | null = chosenParent;
            let d = depth;
            while (curPid && d > 0) {
              const pIdx = this.store.pageIndexById(curPid);
              if (pIdx < 0 || this.store.pageSubtreeRange(pIdx).end !== subEnd) break;
              const pPage = pages[pIdx]!;
              curPid = pPage.parentPageId ?? null;
              d--;
              levels.push({ depth: d, parentId: curPid });
            }
            const relX = clientX - listRect.left;
            const wantDepth = Math.floor(Math.max(0, relX - topicOffset - 22) / DEPTH_INDENT_PX);
            let bestLvl = levels[0]!;
            let bestDelta = Infinity;
            for (const lvl of levels) {
              const delta = Math.abs(lvl.depth - wantDepth);
              if (delta < bestDelta) { bestDelta = delta; bestLvl = lvl; }
            }
            chosenDepth = bestLvl.depth;
            chosenParent = bestLvl.parentId;
          }
          pushSlot({
            lineY: botY + 2,
            indentPx: topicOffset + chosenDepth * DEPTH_INDENT_PX,
            insertBeforeIndex: subEnd + 1,
            targetParentPageId: chosenParent,
            targetTopicId: pageTid,
          });
        }
      }
    }

    if (!slots.length) {
      return { kind: 'line', lineY: 4, indentPx: 0, insertBeforeIndex: 0, targetParentPageId: null, targetTopicId: null };
    }
    const pointerY = this.listRelativeY(clientY);
    let best = slots[0]!;
    let bestDist = Infinity;
    for (const s of slots) {
      const d = Math.abs(pointerY - s.lineY);
      if (d < bestDist) { bestDist = d; best = s; }
    }
    return {
      kind: 'line',
      lineY: best.lineY,
      indentPx: best.indentPx,
      insertBeforeIndex: best.insertBeforeIndex,
      targetParentPageId: best.targetParentPageId,
      targetTopicId: best.targetTopicId,
    };
  }

  private computeTopicDropTarget(clientY: number): TopicDropTarget {
    const items = Array.from(this.list.children).filter(
      (el): el is HTMLElement => el instanceof HTMLElement && (el.classList.contains('topic-header') || el.classList.contains('page-row')),
    );
    const pages = this.store.pages;
    const slots: TopicDropTarget[] = [];
    let pageCursor = 0;

    for (let k = 0; k < items.length; k++) {
      const elItem = items[k]!;
      const box = elItem.getBoundingClientRect();
      const topY = this.listRelativeY(box.top);
      const botY = this.listRelativeY(box.bottom);
      if (elItem.classList.contains('topic-header')) {
        const tid = elItem.dataset['topicId']!;
        const indices = this.store.topicPages(tid);
        const startIdx = indices.length ? indices[0]! : pageCursor;
        const endIdx = indices.length ? indices[indices.length - 1]! + 1 : pageCursor;
        pageCursor = endIdx;
        slots.push({ lineY: topY - 2, insertBeforePageIndex: startIdx, insertBeforeTopicId: tid });
        const topic = this.store.topicById(tid);
        if (topic?.collapsed || indices.length === 0) {
          slots.push({ lineY: botY + 2, insertBeforePageIndex: endIdx });
        }
      } else {
        const idx = Number(elItem.dataset['pageIndex']);
        pageCursor = idx + 1;
        const tid = pages[idx]?.topicId;
        const prevTid = pages[idx - 1]?.topicId;
        const nextTid = pages[idx + 1]?.topicId;
        if (!tid) {
          slots.push({ lineY: topY - 2, insertBeforePageIndex: idx });
        }
        if (!tid || tid !== nextTid) {
          slots.push({ lineY: botY + 2, insertBeforePageIndex: idx + 1 });
        } else if (!prevTid && tid) {
          slots.push({ lineY: topY - 2, insertBeforePageIndex: idx, insertBeforeTopicId: tid });
        }
      }
    }
    if (!slots.length) slots.push({ lineY: 4, insertBeforePageIndex: 0 });

    const pointerY = this.listRelativeY(clientY);
    let best = slots[0]!;
    let bestDist = Infinity;
    for (const s of slots) {
      const d = Math.abs(pointerY - s.lineY);
      if (d < bestDist) { bestDist = d; best = s; }
    }
    return best;
  }

  private buildTopicHeader(topic: Topic, pageCount: number): HTMLElement {
    const header = el('div', 'topic-header');
    header.dataset['topicId'] = topic.id;
    if (topic.collapsed) header.classList.add('collapsed');

    const caret = el('button', 'topic-caret', topic.collapsed ? '▸' : '▾');
    caret.type = 'button';
    caret.title = topic.collapsed ? 'Expand chapter' : 'Collapse chapter';
    caret.setAttribute('aria-label', caret.title);
    caret.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    caret.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.store.toggleTopicCollapsed(topic.id);
    });

    let titleNode: HTMLElement;
    if (this.renamingTopicId === topic.id) {
      const input = el('input', 'topic-rename-input') as HTMLInputElement;
      input.type = 'text';
      input.value = topic.name;
      input.setAttribute('aria-label', 'Chapter name');
      let finished = false;
      const commit = (save: boolean): void => {
        if (finished) return;
        finished = true;
        this.renamingTopicId = null;
        if (save) {
          const next = input.value.trim();
          if (next && next !== topic.name) {
            this.history.pushNotebook('Rename Chapter');
            this.store.renameTopic(topic.id, next);
          }
        }
        this.render();
      };
      input.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      input.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); commit(false); }
      });
      input.addEventListener('blur', () => commit(true));
      requestAnimationFrame(() => { input.focus(); input.select(); });
      titleNode = input;
    } else {
      const span = el('span', 'topic-name', topic.name);
      span.title = 'Double-click to rename chapter';
      titleNode = span;
    }

    const qCount = topic.quizzes?.length ?? 0;
    const fCount = topic.flashcards?.length ?? 0;
    const studyParts: string[] = [];
    if (qCount > 0) studyParts.push(`${qCount}Q`);
    if (fCount > 0) studyParts.push(`${fCount}F`);
    const studyBadge = studyParts.length
      ? el('span', `topic-study-badge${topic.showQuizMistakes ? ' review' : ''}`, studyParts.join(' · '))
      : null;

    const countEl = el('span', 'topic-count mono', String(pageCount));
    const menuBtn = el('button', 'topic-menu-btn', '⋯');
    menuBtn.type = 'button';
    menuBtn.title = 'Chapter menu (quizzes, flashcards, options)';
    menuBtn.setAttribute('aria-label', `Chapter menu for ${topic.name}`);
    menuBtn.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    menuBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.openChapterContextMenu(topic, menuBtn);
    });

    header.append(caret, titleNode);
    if (studyBadge) header.appendChild(studyBadge);
    header.append(countEl, menuBtn);

    header.addEventListener('dblclick', (ev) => {
      if (this.renamingTopicId === topic.id) return;
      if (ev.target instanceof Element && ev.target.closest('button, input')) return;
      ev.stopPropagation();
      this.renamingTopicId = topic.id;
      this.render();
    });

    header.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      this.openChapterContextMenu(topic, header);
    });

    // Drag header to reorder the whole topic.
    let drag: { startY: number; moved: boolean } | null = null;
    header.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || this.renamingTopicId === topic.id) return;
      if (ev.target instanceof Element && ev.target.closest('button, input')) return;
      drag = { startY: ev.clientY, moved: false };
      this.dragClientY = ev.clientY;
      header.setPointerCapture(ev.pointerId);
    });
    header.addEventListener('pointermove', (ev) => {
      if (!drag) return;
      this.dragClientY = ev.clientY;
      if (!drag.moved && Math.abs(ev.clientY - drag.startY) >= DRAG_THRESHOLD) {
        drag.moved = true;
        header.classList.add('dragging');
        this.list.classList.add('reordering');
        this.startAutoScroll(() => {
          const t = this.computeTopicDropTarget(this.dragClientY);
          this.showDropLine(t.lineY);
        });
      }
      if (drag.moved) {
        const t = this.computeTopicDropTarget(ev.clientY);
        this.showDropLine(t.lineY);
      }
    });
    const finish = (ev: PointerEvent, cancelled: boolean): void => {
      if (!drag) return;
      const d = drag;
      drag = null;
      this.stopAutoScroll();
      this.clearDropChrome();
      header.classList.remove('dragging');
      this.list.classList.remove('reordering');
      if (header.hasPointerCapture(ev.pointerId)) header.releasePointerCapture(ev.pointerId);
      if (cancelled || !d.moved) return;
      const t = this.computeTopicDropTarget(ev.clientY);
      if (!this.store.canMoveTopic(topic.id, t.insertBeforePageIndex, t.insertBeforeTopicId)) return;
      this.history.pushNotebook('Move Topic');
      if (this.store.moveTopic(topic.id, t.insertBeforePageIndex, t.insertBeforeTopicId)) {
        this.actions.refresh();
      }
    };
    header.addEventListener('pointerup', (ev) => finish(ev, false));
    header.addEventListener('pointercancel', (ev) => finish(ev, true));

    return header;
  }

  private pageMistakeCounts: Map<number, number> = new Map();

  private buildPageRow(
    page: DocState,
    i: number,
    active: number,
    lazyThumbs: boolean,
    depth: number,
    hasChildren: boolean,
  ): HTMLElement {
    const card = el('div', 'page-row');
    if (page.topicId) card.classList.add('in-topic');
    if (depth > 0) card.classList.add('subpage');
    const marginLeft = (page.topicId ? TOPIC_INDENT_PX : 0) + depth * DEPTH_INDENT_PX;
    if (marginLeft > 0) card.style.marginLeft = `${marginLeft}px`;
    card.setAttribute('role', 'option');
    card.setAttribute('aria-selected', String(i === active));
    card.dataset['pageIndex'] = String(i);
    card.dataset['depth'] = String(depth);
    if (page.pageId) card.dataset['pageId'] = page.pageId;

    if (hasChildren) {
      const caret = el('button', 'page-caret', page.collapsed ? '▸' : '▾');
      caret.type = 'button';
      caret.title = page.collapsed ? 'Expand subpages' : 'Collapse subpages';
      caret.setAttribute('aria-label', caret.title);
      caret.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      caret.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.store.togglePageCollapsed(i);
      });
      card.appendChild(caret);
    }

    const thumb = el('canvas', 'page-thumb');
    if (lazyThumbs && this.thumbObserver) {
      const k = Math.min(THUMB_MAX_CSS / Math.max(1, page.width), THUMB_MAX_CSS / Math.max(1, page.height));
      thumb.width = 1;
      thumb.height = 1;
      thumb.style.width = `${Math.max(1, Math.round(page.width * k))}px`;
      thumb.style.height = `${Math.max(1, Math.round(page.height * k))}px`;
      this.pendingThumbs.set(thumb, page);
      this.thumbObserver.observe(thumb);
    } else {
      this.paintThumb(thumb, page);
    }

    const info = el('div', 'page-info');
    let titleNode: HTMLElement;
    if (this.renamingPageId && this.renamingPageId === page.pageId) {
      const input = el('input', 'page-rename-input') as HTMLInputElement;
      input.type = 'text';
      input.value = page.title || `Page ${i + 1}`;
      input.setAttribute('aria-label', 'Page title');
      let finished = false;
      const commit = (save: boolean): void => {
        if (finished) return;
        finished = true;
        this.renamingPageId = null;
        if (save) {
          const trimmed = input.value.trim();
          const defaultLabel = `Page ${i + 1}`;
          const nextTitle = trimmed === defaultLabel ? '' : trimmed;
          if ((page.title ?? '') !== nextTitle) {
            this.history.pushNotebook('Rename Page');
            this.store.renamePage(i, nextTitle);
          }
        }
        this.render();
      };
      input.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      input.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); commit(false); }
      });
      input.addEventListener('blur', () => commit(true));
      requestAnimationFrame(() => { input.focus(); input.select(); });
      titleNode = input;
    } else {
      const titleEl = el('div', 'page-title', page.title || `Page ${i + 1}`);
      titleEl.title = 'Double-click to rename page';
      titleNode = titleEl;
    }

    const descCount = hasChildren && page.collapsed ? Math.max(0, this.store.pageSubtreeRange(i).end - i) : 0;
    const dimLabel = page.title ? `Page ${i + 1} · ${page.width} × ${page.height}` : `${page.width} × ${page.height}`;
    const layerText = `${page.layers.length} layer${page.layers.length === 1 ? '' : 's'}${descCount ? ` · +${descCount} sub` : ''}`;
    info.append(
      titleNode,
      el('div', 'page-meta mono', dimLabel),
      el('div', 'page-meta', layerText),
    );
    const mistakeCount = this.pageMistakeCounts.get(i) ?? 0;
    if (mistakeCount > 0) {
      const badge = el('span', 'page-mistake-badge', `${mistakeCount} missed`);
      badge.title = `${mistakeCount} quiz mistake${mistakeCount === 1 ? '' : 's'} linked to this page`;
      info.appendChild(badge);
    }
    this.cardsByIndex.set(i, { card, thumb });

    const addSubBtn = el('button', 'page-add-sub-btn', '+');
    addSubBtn.type = 'button';
    addSubBtn.title = 'Add subpage';
    addSubBtn.setAttribute('aria-label', `Add subpage under ${page.title || `Page ${i + 1}`}`);
    addSubBtn.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    addSubBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.history.pushNotebook('Add Subpage');
      this.store.addSubpage(i);
      this.actions.refresh();
    });

    card.append(thumb, info, addSubBtn);

    card.addEventListener('dblclick', (ev) => {
      if (this.renamingPageId === page.pageId) return;
      if (ev.target instanceof Element && ev.target.closest('button, input')) return;
      ev.stopPropagation();
      this.renamingPageId = page.pageId ?? null;
      this.render();
    });

    let drag: { startY: number; moved: boolean } | null = null;
    card.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || this.renamingPageId === page.pageId) return;
      if (ev.target instanceof Element && ev.target.closest('button, input')) return;
      drag = { startY: ev.clientY, moved: false };
      this.dragClientY = ev.clientY;
      this.dragClientX = ev.clientX;
      card.setPointerCapture(ev.pointerId);
    });
    card.addEventListener('pointermove', (ev) => {
      if (!drag) return;
      this.dragClientY = ev.clientY;
      this.dragClientX = ev.clientX;
      if (!drag.moved && Math.abs(ev.clientY - drag.startY) >= DRAG_THRESHOLD) {
        drag.moved = true;
        card.classList.add('dragging');
        this.list.classList.add('reordering');
        this.startAutoScroll(() => this.showPageDrop(this.dragClientY, i, this.dragClientX));
      }
      if (drag.moved) this.showPageDrop(ev.clientY, i, ev.clientX);
    });
    const finish = (ev: PointerEvent, cancelled: boolean): void => {
      if (!drag) return;
      const d = drag;
      drag = null;
      this.stopAutoScroll();
      this.clearDropChrome();
      card.classList.remove('dragging');
      this.list.classList.remove('reordering');
      if (card.hasPointerCapture(ev.pointerId)) card.releasePointerCapture(ev.pointerId);
      if (cancelled) return;
      if (!d.moved) {
        this.actions.selectPage(i);
        return;
      }
      const drop = this.computePageDropTarget(ev.clientY, i, ev.clientX);
      if (drop.kind === 'into-topic') {
        if ((page.topicId ?? null) !== drop.topicId || page.parentPageId) {
          this.history.pushNotebook('Move Page to Topic');
          this.store.movePageToTopic(i, drop.topicId);
          this.actions.refresh();
        }
        return;
      }
      if (drop.kind === 'into-page') {
        const parentEnd = this.store.pageSubtreeRange(drop.parentIndex).end;
        if (this.store.canMovePageSubtree(i, parentEnd + 1, drop.parentPageId)) {
          this.history.pushNotebook('Make Subpage');
          this.store.movePageSubtree(i, parentEnd + 1, drop.parentPageId);
          this.actions.refresh();
        }
        return;
      }
      if (this.store.canMovePageSubtree(i, drop.insertBeforeIndex, drop.targetParentPageId, drop.targetTopicId)) {
        this.history.pushNotebook('Reorder Pages');
        this.store.movePageSubtree(i, drop.insertBeforeIndex, drop.targetParentPageId, drop.targetTopicId);
        this.actions.refresh();
      }
    };
    card.addEventListener('pointerup', (ev) => finish(ev, false));
    card.addEventListener('pointercancel', (ev) => finish(ev, true));
    card.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      popMenu(card, this.pageMenu(i, card), 'below');
    });

    return card;
  }

  private showPageDrop(clientY: number, draggingIndex = -1, clientX?: number): void {
    const drop = this.computePageDropTarget(clientY, draggingIndex, clientX);
    if (drop.kind === 'into-topic') {
      this.clearDropChrome();
      drop.header.classList.add('drop-into');
    } else if (drop.kind === 'into-page') {
      this.clearDropChrome();
      drop.row.classList.add('drop-into');
    } else {
      this.showDropLine(drop.lineY, drop.indentPx);
    }
  }

  private computeLayoutKey(): string {
    const parts: string[] = [this.renamingTopicId ?? '', this.renamingPageId ?? ''];
    for (const t of this.store.topics) {
      const qSig = (t.quizzes ?? []).map((q) => `${q.id}:${q.score?.last ?? '-'}:${q.score?.attempts ?? 0}`).join(',');
      const fSig = (t.flashcards ?? []).map((d) => `${d.id}:${d.cards.map((c) => c.rating?.[0] ?? 'n').join('')}`).join(',');
      parts.push(`t:${t.id}:${t.name}:${t.collapsed ? 1 : 0}:${t.showQuizMistakes ? 1 : 0}:${qSig}:${fSig}`);
    }
    for (let i = 0; i < this.store.pages.length; i++) {
      const p = this.store.pages[i]!;
      parts.push(`p:${p.pageId ?? i}:${p.title ?? ''}:${p.width}x${p.height}:${p.topicId ?? ''}:${p.parentPageId ?? ''}:${p.collapsed ? 1 : 0}:${p.layers.length}`);
    }
    return parts.join('\n');
  }

  render(): void {
    if (!this.root.offsetParent) return;
    const pages = this.store.pages;
    const topics = this.store.topics;
    const active = this.store.activePageIndex;
    const layoutKey = this.computeLayoutKey();
    if (layoutKey === this.lastLayoutKey && this.cardsByIndex.size > 0) {
      if (this.lastActiveIndex !== active) {
        const prev = this.cardsByIndex.get(this.lastActiveIndex);
        if (prev) prev.card.setAttribute('aria-selected', 'false');
        const next = this.cardsByIndex.get(active);
        if (next) next.card.setAttribute('aria-selected', 'true');
        this.lastActiveIndex = active;
      }
      const activeDoc = pages[active];
      if (activeDoc) this.refreshThumbnail(activeDoc);
      this.syncButtons();
      return;
    }

    const prevScrollTop = this.list.scrollTop;
    this.thumbObserver?.disconnect();
    this.pendingThumbs.clear();
    this.cardsByIndex.clear();
    this.stopAutoScroll();
    this.list.textContent = '';
    this.list.appendChild(this.dropLine);
    this.dropLine.hidden = true;

    const lazyThumbs = pages.length > 20;

    this.pageMistakeCounts.clear();
    for (const t of topics) {
      if (!t.showQuizMistakes) continue;
      const m = chapterMistakeTargets(this.store.notebook, t);
      for (const [pIdx, count] of m.pageCounts) {
        this.pageMistakeCounts.set(pIdx, (this.pageMistakeCounts.get(pIdx) ?? 0) + count);
      }
    }

    // Count pages per chapter and track empty chapters so they appear in order.
    const topicCounts = new Map<string, number>();
    for (const p of pages) {
      if (p.topicId) topicCounts.set(p.topicId, (topicCounts.get(p.topicId) ?? 0) + 1);
    }
    const renderedTopics = new Set<string>();
    const appendTopicHeader = (topic: Topic): void => {
      renderedTopics.add(topic.id);
      this.list.appendChild(this.buildTopicHeader(topic, topicCounts.get(topic.id) ?? 0));
    };

    const hiddenByCollapsedParent = (page: DocState): boolean => {
      let curPid = page.parentPageId ?? null;
      let steps = 0;
      while (curPid && steps < 8) {
        const parent = this.store.pageById(curPid);
        if (!parent) break;
        if (parent.collapsed) return true;
        curPid = parent.parentPageId ?? null;
        steps++;
      }
      return false;
    };

    let currentTopicId: string | null = null;
    for (let i = 0; i < pages.length; i++) {
      const page = pages[i]!;
      const tid = page.topicId ?? null;
      if (tid && tid !== currentTopicId) {
        // Render any preceding empty topics in `topics` order before this non-empty topic.
        for (const t of topics) {
          if (t.id === tid) break;
          if (!renderedTopics.has(t.id) && (topicCounts.get(t.id) ?? 0) === 0) appendTopicHeader(t);
        }
        const topic = this.store.topicById(tid);
        if (topic && !renderedTopics.has(topic.id)) appendTopicHeader(topic);
      }
      currentTopicId = tid;
      const topic = tid ? this.store.topicById(tid) : null;
      if (topic?.collapsed || hiddenByCollapsedParent(page)) continue;
      const depth = this.store.pageDepth(i);
      const hasChildren = this.store.pageHasChildren(i);
      this.list.appendChild(this.buildPageRow(page, i, active, lazyThumbs, depth, hasChildren));
    }

    // Trailing empty topics.
    for (const t of topics) {
      if (!renderedTopics.has(t.id)) appendTopicHeader(t);
    }

    this.lastLayoutKey = layoutKey;
    this.lastActiveIndex = active;
    this.list.scrollTop = prevScrollTop;
    this.syncButtons();
  }
}
