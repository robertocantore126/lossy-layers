import { flashcardCounts, flashcardRunOrder } from '../core/flashcards';
import type { FlashcardDeck, FlashcardRating } from '../core/types';
import { el } from './controls';
import { clearStudyProgress, loadStudyProgress, saveStudyProgress, validFlashcardProgress } from './studyProgress';

export interface FlashcardWindowOpenArgs {
  chapterId: string;
  chapterName: string;
  deck: FlashcardDeck;
  onRate: (chapterId: string, deckId: string, cardIndex: number, rating: FlashcardRating) => void;
  onClose?: () => void;
}

const RATINGS: readonly { rating: FlashcardRating; label: string; key: string }[] = [
  { rating: 'red', label: "Don't know", key: '1' },
  { rating: 'yellow', label: 'Partly', key: '2' },
  { rating: 'green', label: 'Know it', key: '3' },
];

/**
 * Modal flashcard study window (vanilla DOM port of R-node's `FlashcardWindow.tsx`).
 * Flip via click/Space/Enter, prev/next arrows, 1/2/3 ratings, In order / Red first toggle.
 */
export class FlashcardWindowController {
  private overlayEl: HTMLElement | null = null;
  private winEl: HTMLElement | null = null;
  private args: FlashcardWindowOpenArgs | null = null;

  private byCriticality = false;
  private order: number[] = [];
  private pos = 0;
  private flipped = false;

  private onKeyBound = (e: KeyboardEvent): void => {
    if (!this.args || e.ctrlKey || e.metaKey || e.altKey) return;
    const done = this.pos >= this.order.length;
    let handled = true;
    if (e.key === 'Escape') {
      this.close();
    } else if (done) {
      handled = false;
    } else if (e.key === ' ' || e.key === 'Enter') {
      this.flipped = !this.flipped;
      this.render();
    } else if (e.key === 'ArrowLeft') {
      this.step(-1);
    } else if (e.key === 'ArrowRight') {
      this.step(1);
    } else {
      const hit = RATINGS.find((r) => r.key === e.key);
      if (hit) this.rateCurrent(hit.rating);
      else handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  get isOpen(): boolean {
    return this.overlayEl !== null && this.args !== null;
  }

  get activeKey(): { chapterId: string; deckId: string } | null {
    return this.args ? { chapterId: this.args.chapterId, deckId: this.args.deck.id } : null;
  }

  open(args: FlashcardWindowOpenArgs): void {
    this.close(false);
    if (!args.deck.cards.length) return;
    this.args = args;
    const saved = validFlashcardProgress(
      loadStudyProgress(args.chapterId, args.deck.id),
      args.deck.cards.length,
    );
    this.byCriticality = saved?.byCriticality ?? false;
    this.order = saved?.order ? [...saved.order] : flashcardRunOrder(args.deck, false);
    this.pos = saved?.pos ?? 0;
    this.flipped = false;

    const overlay = el('div', 'quiz-overlay');
    overlay.addEventListener('pointerdown', (e) => {
      if (e.target === overlay) this.close();
    });
    const win = el('div', 'quiz-window flash-window');
    win.setAttribute('role', 'dialog');
    win.setAttribute('aria-modal', 'true');
    overlay.appendChild(win);
    document.body.appendChild(overlay);
    this.overlayEl = overlay;
    this.winEl = win;

    window.addEventListener('keydown', this.onKeyBound, true);
    this.render();
  }

  updateDeck(deck: FlashcardDeck): void {
    if (!this.args || this.args.deck.id !== deck.id) return;
    this.args = { ...this.args, deck };
    this.render();
  }

  close(notify = true): void {
    if (!this.overlayEl) return;
    this.overlayEl.remove();
    this.overlayEl = null;
    this.winEl = null;
    const prevArgs = this.args;
    this.args = null;
    window.removeEventListener('keydown', this.onKeyBound, true);
    if (notify) prevArgs?.onClose?.();
  }

  private persistProgress(): void {
    if (!this.args || !this.order.length) return;
    if (this.pos >= this.order.length) {
      clearStudyProgress(this.args.chapterId, this.args.deck.id);
    } else {
      saveStudyProgress(this.args.chapterId, this.args.deck.id, {
        order: this.order,
        pos: this.pos,
        byCriticality: this.byCriticality,
      });
    }
  }

  private restart(critical: boolean): void {
    if (!this.args) return;
    this.byCriticality = critical;
    this.order = flashcardRunOrder(this.args.deck, critical);
    this.pos = 0;
    this.flipped = false;
    this.persistProgress();
    this.render();
  }

  private step(delta: number): void {
    this.pos = Math.max(0, Math.min(this.order.length - 1, this.pos + delta));
    this.flipped = false;
    this.persistProgress();
    this.render();
  }

  private rateCurrent(rating: FlashcardRating): void {
    const args = this.args;
    const cardIndex = this.order[this.pos];
    if (!args || cardIndex === undefined) return;
    args.onRate(args.chapterId, args.deck.id, cardIndex, rating);
    this.pos += 1;
    this.flipped = false;
    this.persistProgress();
    this.render();
  }

  private makeOrderToggle(): HTMLButtonElement {
    const btn = el(
      'button',
      `btn flash-order${this.byCriticality ? ' active' : ''}`,
      this.byCriticality ? 'Red first' : 'In order',
    ) as HTMLButtonElement;
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(this.byCriticality));
    btn.title = this.byCriticality
      ? 'Showing red cards first, then unrated, yellow and green — click for deck order'
      : 'Showing cards in deck order — click for red first, then yellow and green';
    btn.addEventListener('click', () => this.restart(!this.byCriticality));
    return btn;
  }

  private render(): void {
    const win = this.winEl;
    const args = this.args;
    if (!win || !args) return;
    const { deck } = args;
    const title = deck.name ?? (`${args.chapterName} Flashcards` || 'Flashcards');
    win.setAttribute('aria-label', title);

    const cardIndex = this.order[this.pos];
    const card = cardIndex !== undefined ? deck.cards[cardIndex] : undefined;
    const done = this.pos >= this.order.length;
    const counts = flashcardCounts(deck);

    const head = el('div', 'quiz-head');
    head.append(
      el('span', 'quiz-title', title),
      el('span', 'quiz-progress', done ? 'Done' : `Card ${this.pos + 1} / ${this.order.length}`),
    );
    if (!done && this.pos > 0) {
      const restartBtn = el('button', 'quiz-restart', '↺ Card 1') as HTMLButtonElement;
      restartBtn.type = 'button';
      restartBtn.title = 'Start again from card 1';
      restartBtn.addEventListener('click', () => this.restart(this.byCriticality));
      head.appendChild(restartBtn);
    }
    const closeBtn = el('button', 'quiz-close', '×') as HTMLButtonElement;
    closeBtn.type = 'button';
    closeBtn.title = 'Close';
    closeBtn.setAttribute('aria-label', 'Close flashcards');
    closeBtn.addEventListener('click', () => this.close());
    head.appendChild(closeBtn);

    if (!done && card) {
      const body = el('div', 'quiz-body');
      const stage = el('div', 'flash-stage');

      const prevBtn = el('button', 'flash-nav', '‹') as HTMLButtonElement;
      prevBtn.type = 'button';
      prevBtn.title = 'Previous card (←)';
      prevBtn.setAttribute('aria-label', 'Previous card');
      prevBtn.disabled = this.pos === 0;
      prevBtn.addEventListener('click', () => this.step(-1));

      const cardBtn = el(
        'button',
        `flash-card${this.flipped ? ' flipped' : ''}${card.rating ? ` rated-${card.rating}` : ''}`,
      ) as HTMLButtonElement;
      cardBtn.type = 'button';
      cardBtn.setAttribute(
        'aria-label',
        this.flipped ? 'Definition — click to show the term' : 'Term — click to show the definition',
      );
      if (card.topic) cardBtn.appendChild(el('span', 'flash-topic', card.topic));
      cardBtn.append(
        el('span', 'flash-face-label', this.flipped ? 'Definition' : 'Term'),
        el('span', this.flipped ? 'flash-definition' : 'flash-term', this.flipped ? card.definition : card.term),
      );
      cardBtn.addEventListener('click', () => {
        this.flipped = !this.flipped;
        this.render();
      });

      const nextBtn = el('button', 'flash-nav', '›') as HTMLButtonElement;
      nextBtn.type = 'button';
      nextBtn.title = 'Next card (→)';
      nextBtn.setAttribute('aria-label', 'Next card');
      nextBtn.disabled = this.pos >= this.order.length - 1;
      nextBtn.addEventListener('click', () => this.step(1));

      stage.append(prevBtn, cardBtn, nextBtn);

      const actions = el('div', 'flash-actions');
      const flipBtn = el('button', 'btn flash-flip', 'Flip') as HTMLButtonElement;
      flipBtn.type = 'button';
      flipBtn.addEventListener('click', () => {
        this.flipped = !this.flipped;
        this.render();
      });

      const ratingsWrap = el('span', 'flash-ratings');
      ratingsWrap.setAttribute('role', 'group');
      ratingsWrap.setAttribute('aria-label', 'How well do you know it?');
      for (const r of RATINGS) {
        const rb = el(
          'button',
          `btn flash-rate ${r.rating}${card.rating === r.rating ? ' current' : ''}`,
          r.label,
        ) as HTMLButtonElement;
        rb.type = 'button';
        rb.title = `${r.label} (${r.key})`;
        rb.addEventListener('click', () => this.rateCurrent(r.rating));
        ratingsWrap.appendChild(rb);
      }

      actions.append(flipBtn, ratingsWrap, this.makeOrderToggle());
      body.append(stage, actions);
      win.replaceChildren(head, body);
      return;
    }

    const body = el('div', 'quiz-body quiz-result');
    const tally = el('p', 'flash-tally');
    tally.append(
      el('span', 'red', `${counts.red} don't know`),
      el('span', 'yellow', `${counts.yellow} partly`),
      el('span', 'green', `${counts.green} know it`),
    );
    if (counts.none > 0) tally.appendChild(el('span', undefined, `${counts.none} not rated`));

    const actions = el('div', 'quiz-actions');
    const againBtn = el('button', 'btn', 'Again') as HTMLButtonElement;
    againBtn.type = 'button';
    againBtn.addEventListener('click', () => this.restart(this.byCriticality));
    const closeAction = el('button', 'btn primary', 'Close') as HTMLButtonElement;
    closeAction.type = 'button';
    closeAction.addEventListener('click', () => this.close());
    actions.append(this.makeOrderToggle(), againBtn, closeAction);

    body.append(
      el('p', 'quiz-score', `${counts.green} / ${deck.cards.length}`),
      el('p', 'quiz-score-label', 'cards you know'),
      tally,
      actions,
    );
    win.replaceChildren(head, body);
  }
}
