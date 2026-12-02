import { flashcardCounts } from '../core/flashcards';
import { quizHasMistakes } from '../core/quiz';
import type { FlashcardDeck, QuizInfo } from '../core/types';
import { el } from './controls';

export interface StudyMenuStripsOptions {
  quizzes: readonly QuizInfo[];
  flashcards: readonly FlashcardDeck[];
  showQuizMistakes: boolean;
  activeQuizId: string | null;
  activeDeckId: string | null;
  onOpenQuiz: (quizId: string) => void;
  onRemoveQuiz: (quizId: string) => void;
  onAddQuizFromClipboard: () => void;
  onAddFlashcardsFromClipboard: () => void;
  onToggleMistakes: () => void;
  onCopyQuizPrompt: () => void;
  onOpenFlashcards: (deckId: string) => void;
  onRemoveFlashcards: (deckId: string) => void;
  onCopyFlashcardsPrompt: () => void;
}

const QUIZ_SVG = (lit: boolean, scored: boolean): string => `
  <svg viewBox="0 0 32 32" width="30" height="30">
    <rect x="1.5" y="1.5" width="29" height="29" rx="8" fill="#33313d" stroke="${lit ? '#726ed6' : '#5a586b'}" stroke-width="1.6"/>
    <path d="M12.2 12.2a3.9 3.9 0 0 1 7.6 1.2c0 2.2-2.6 2.9-3.5 4.2-.2.3-.3.7-.3 1.2" fill="none" stroke="#f3f3f6" stroke-width="2.4" stroke-linecap="round"/>
    <circle cx="16" cy="23.2" r="2.1" fill="${scored ? '#e0b82e' : '#726ed6'}"/>
  </svg>`;

const FLASH_SVG = (active: boolean): string => `
  <svg viewBox="0 0 32 32" width="30" height="30">
    <rect x="1.5" y="1.5" width="29" height="29" rx="8" fill="#33313d" stroke="${active ? '#8c88eb' : '#726ed6'}" stroke-width="1.6"/>
    <rect x="10.5" y="7" width="13.5" height="16.5" rx="2.6" transform="rotate(10 17 15)" fill="#726ed6"/>
    <rect x="7.5" y="8.5" width="13.5" height="16.5" rx="2.6" fill="#f3f3f6"/>
    <line x1="10.5" y1="14.5" x2="18" y2="14.5" stroke="#33313d" stroke-width="1.8" stroke-linecap="round"/>
    <line x1="10.5" y1="18.2" x2="15.5" y2="18.2" stroke="#6c68c9" stroke-width="1.8" stroke-linecap="round"/>
    <circle cx="18" cy="11.3" r="1.4" fill="#e0b82e"/>
  </svg>`;

const MISTAKE_ARROW_SVG = '<svg viewBox="0 0 40 52" width="22" height="26" aria-hidden="true"><path fill="currentColor" d="M13 2H27Q30 2 30 5V29H37Q41 29 38 33L22 49Q20 51 18 49L2 33Q-1 29 3 29H10V5Q10 2 13 2Z"/></svg>';

/**
 * Shared quiz + flashcard strips and prompt copy actions for Chapter right-click
 * menus (vanilla DOM port of R-node's `StudyMenuStrips.tsx`).
 */
export function buildStudyMenuStrips(opts: StudyMenuStripsOptions): DocumentFragment {
  const frag = document.createDocumentFragment();

  const quizRow = el('div', 'ctx-quiz-row');
  quizRow.setAttribute('role', 'group');
  quizRow.setAttribute('aria-label', 'Quizzes');

  for (const q of opts.quizzes) {
    const total = q.questions.length;
    const pct = q.score && total > 0 ? Math.round((q.score.last / total) * 100) : null;
    const active = opts.activeQuizId === q.id;
    const wrap = el('span', 'quiz-chip-wrap');

    const chip = el('button', `quiz-chip${active ? ' active' : ''}`) as HTMLButtonElement;
    chip.type = 'button';
    chip.title = q.name ?? 'Quiz';
    const box = el('span', 'quiz-chip-box');
    box.setAttribute('aria-hidden', 'true');
    box.innerHTML = QUIZ_SVG(pct !== null || active, pct !== null);
    const pctEl = el('span', 'quiz-chip-pct', pct === null ? '—' : `${pct}%`);
    chip.append(box, pctEl);
    chip.addEventListener('click', (ev) => {
      ev.stopPropagation();
      opts.onOpenQuiz(q.id);
    });

    const del = el('button', 'quiz-chip-del', '×') as HTMLButtonElement;
    del.type = 'button';
    del.title = `Delete ${q.name ?? 'quiz'}`;
    del.setAttribute('aria-label', `Delete ${q.name ?? 'quiz'}`);
    del.addEventListener('click', (ev) => {
      ev.stopPropagation();
      opts.onRemoveQuiz(q.id);
    });

    wrap.append(chip, del);
    quizRow.appendChild(wrap);
  }

  const addQuizBtn = el('button', 'quiz-chip quiz-chip-add', '+') as HTMLButtonElement;
  addQuizBtn.type = 'button';
  addQuizBtn.title = 'Add a quiz from the clipboard';
  addQuizBtn.setAttribute('aria-label', 'Add a quiz from the clipboard');
  addQuizBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    opts.onAddQuizFromClipboard();
  });
  quizRow.appendChild(addQuizBtn);

  const reviewBtn = el('button', 'quiz-chip quiz-mistakes-toggle') as HTMLButtonElement;
  reviewBtn.type = 'button';
  reviewBtn.setAttribute('aria-label', 'Show quiz mistakes on chapter');
  reviewBtn.setAttribute('aria-pressed', String(opts.showQuizMistakes));
  reviewBtn.disabled = !opts.showQuizMistakes && !opts.quizzes.some(quizHasMistakes);
  reviewBtn.title = opts.showQuizMistakes
    ? 'Hide mistake markers'
    : 'Highlight pages and items missed in the latest quiz attempts';
  reviewBtn.innerHTML = MISTAKE_ARROW_SVG;
  reviewBtn.appendChild(el('span', 'quiz-chip-pct', 'Review'));
  reviewBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (!reviewBtn.disabled) opts.onToggleMistakes();
  });
  quizRow.appendChild(reviewBtn);
  frag.appendChild(quizRow);

  const copyQuizBtn = el('button', 'menu-row') as HTMLButtonElement;
  copyQuizBtn.type = 'button';
  copyQuizBtn.setAttribute('role', 'menuitem');
  copyQuizBtn.appendChild(el('span', 'menu-label', 'Copy as quiz prompt'));
  copyQuizBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    opts.onCopyQuizPrompt();
  });
  frag.appendChild(copyQuizBtn);

  const flashRow = el('div', 'ctx-quiz-row');
  flashRow.setAttribute('role', 'group');
  flashRow.setAttribute('aria-label', 'Flashcards');

  for (const d of opts.flashcards) {
    const counts = flashcardCounts(d);
    const total = d.cards.length;
    const active = opts.activeDeckId === d.id;
    const wrap = el('span', 'quiz-chip-wrap');

    const chip = el('button', `quiz-chip flash-chip${active ? ' active' : ''}`) as HTMLButtonElement;
    chip.type = 'button';
    chip.title = `${d.name ?? 'Flashcards'} · ${total} card${total > 1 ? 's' : ''}`;
    const box = el('span', 'quiz-chip-box flash-chip-box');
    box.setAttribute('aria-hidden', 'true');
    box.innerHTML = FLASH_SVG(active);

    const bar = el('span', 'flash-chip-bar');
    bar.setAttribute('aria-hidden', 'true');
    for (const k of ['red', 'yellow', 'green', 'none'] as const) {
      if (counts[k] > 0) {
        const seg = el('span', k);
        seg.style.flexGrow = String(counts[k]);
        bar.appendChild(seg);
      }
    }
    chip.append(box, bar);
    chip.addEventListener('click', (ev) => {
      ev.stopPropagation();
      opts.onOpenFlashcards(d.id);
    });

    const del = el('button', 'quiz-chip-del', '×') as HTMLButtonElement;
    del.type = 'button';
    del.title = `Delete ${d.name ?? 'flashcards'}`;
    del.setAttribute('aria-label', `Delete ${d.name ?? 'flashcards'}`);
    del.addEventListener('click', (ev) => {
      ev.stopPropagation();
      opts.onRemoveFlashcards(d.id);
    });

    wrap.append(chip, del);
    flashRow.appendChild(wrap);
  }

  const addFlashBtn = el('button', 'quiz-chip quiz-chip-add', '+') as HTMLButtonElement;
  addFlashBtn.type = 'button';
  addFlashBtn.title = 'Add flashcards from the clipboard';
  addFlashBtn.setAttribute('aria-label', 'Add flashcards from the clipboard');
  addFlashBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    opts.onAddFlashcardsFromClipboard();
  });
  flashRow.appendChild(addFlashBtn);
  frag.appendChild(flashRow);

  const copyFlashBtn = el('button', 'menu-row') as HTMLButtonElement;
  copyFlashBtn.type = 'button';
  copyFlashBtn.setAttribute('role', 'menuitem');
  copyFlashBtn.appendChild(el('span', 'menu-label', 'Copy as flashcards prompt'));
  copyFlashBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    opts.onCopyFlashcardsPrompt();
  });
  frag.appendChild(copyFlashBtn);

  return frag;
}
