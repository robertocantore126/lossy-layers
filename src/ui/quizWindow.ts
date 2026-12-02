import { newQuizSeed, quizAnswerOrder } from '../core/quiz';
import type { QuizInfo, QuizQuestion } from '../core/types';
import { el } from './controls';
import { clearStudyProgress, loadStudyProgress, saveStudyProgress, validQuizProgress } from './studyProgress';

export interface QuizWindowOpenArgs {
  chapterId: string;
  chapterName: string;
  quiz: QuizInfo;
  onSubmitScore: (chapterId: string, quizId: string, correct: number, answers: number[]) => void;
  onShowMistakes: (chapterId: string) => void;
  onFindInChapter: (chapterId: string, question: QuizQuestion, answered: boolean, avoidRect: DOMRect | null) => void;
  onClose?: () => void;
}

let lastPos: { x: number; y: number } | null = null;

function clampPos(x: number, y: number, win: HTMLElement): { x: number; y: number } {
  const w = win.offsetWidth || 520;
  const keep = 80;
  return {
    x: Math.min(Math.max(x, keep - w), window.innerWidth - keep),
    y: Math.min(Math.max(y, 0), window.innerHeight - 44),
  };
}

/**
 * Floating, draggable, non-modal quiz window (vanilla DOM port of R-node's
 * `QuizWindow.tsx`). One question at a time, shuffled answers, explanation,
 * score persistence, Find in chapter, and Show mistakes toggle.
 */
export class QuizWindowController {
  private floatEl: HTMLElement | null = null;
  private winEl: HTMLElement | null = null;
  private args: QuizWindowOpenArgs | null = null;

  private index = 0;
  private picked: number | null = null;
  private results: number[] = [];
  private done = false;
  private seed = newQuizSeed();
  private submitted = false;

  private onKeyBound = (e: KeyboardEvent): void => {
    if (!this.winEl || e.key !== 'Escape') return;
    const target = e.target as Node | null;
    if (target && this.winEl.contains(target)) {
      e.preventDefault();
      e.stopPropagation();
      this.close();
    }
  };

  private onResizeBound = (): void => {
    if (lastPos && this.winEl && this.floatEl) {
      lastPos = clampPos(lastPos.x, lastPos.y, this.winEl);
      this.floatEl.style.left = `${lastPos.x}px`;
      this.floatEl.style.top = `${lastPos.y}px`;
    }
  };

  get isOpen(): boolean {
    return this.floatEl !== null && this.args !== null;
  }

  get activeKey(): { chapterId: string; quizId: string } | null {
    return this.args ? { chapterId: this.args.chapterId, quizId: this.args.quiz.id } : null;
  }

  open(args: QuizWindowOpenArgs): void {
    this.close(false);
    if (!args.quiz.questions.length) return;
    this.args = args;
    const saved = validQuizProgress(
      loadStudyProgress(args.chapterId, args.quiz.id),
      args.quiz.questions.length,
    );
    this.index = saved?.index ?? 0;
    this.results = saved?.results ? [...saved.results] : [];
    this.picked = saved && saved.results.length > saved.index ? saved.results[saved.index]! : null;
    this.done = false;
    this.seed = saved?.seed ?? newQuizSeed();
    this.submitted = false;

    const floatEl = el('div', `quiz-float${lastPos ? ' placed' : ''}`);
    if (lastPos) {
      floatEl.style.left = `${lastPos.x}px`;
      floatEl.style.top = `${lastPos.y}px`;
    }
    const winEl = el('div', 'quiz-window');
    winEl.setAttribute('role', 'dialog');
    winEl.setAttribute('aria-modal', 'false');
    winEl.tabIndex = -1;
    winEl.addEventListener('pointerdown', (e) => {
      if (!(e.target as HTMLElement).closest('button, input, textarea')) winEl.focus();
    });

    floatEl.appendChild(winEl);
    document.body.appendChild(floatEl);
    this.floatEl = floatEl;
    this.winEl = winEl;

    window.addEventListener('keydown', this.onKeyBound, true);
    window.addEventListener('resize', this.onResizeBound);
    this.render();
    winEl.focus();
  }

  updateQuiz(quiz: QuizInfo): void {
    if (!this.args || this.args.quiz.id !== quiz.id) return;
    this.args = { ...this.args, quiz };
    this.render();
  }

  close(notify = true): void {
    if (!this.floatEl) return;
    this.floatEl.remove();
    this.floatEl = null;
    this.winEl = null;
    const prevArgs = this.args;
    this.args = null;
    window.removeEventListener('keydown', this.onKeyBound, true);
    window.removeEventListener('resize', this.onResizeBound);
    if (notify) prevArgs?.onClose?.();
  }

  private persistProgress(): void {
    if (!this.args) return;
    if (this.done || this.results.length === 0) {
      clearStudyProgress(this.args.chapterId, this.args.quiz.id);
    } else {
      saveStudyProgress(this.args.chapterId, this.args.quiz.id, {
        index: this.index,
        results: this.results,
        seed: this.seed,
      });
    }
  }

  private retry(): void {
    this.index = 0;
    this.picked = null;
    this.results = [];
    this.done = false;
    this.seed = newQuizSeed();
    this.submitted = false;
    this.persistProgress();
    this.render();
  }

  private render(): void {
    const winEl = this.winEl;
    const args = this.args;
    if (!winEl || !args) return;
    const { quiz } = args;
    const questions = quiz.questions;
    const title = quiz.name ?? (`${args.chapterName} Quiz` || 'Quiz');
    winEl.setAttribute('aria-label', title);

    const head = el('div', 'quiz-head');
    head.title = 'Drag to move';
    head.append(
      el('span', 'quiz-title', title),
      el('span', 'quiz-progress', this.done ? 'Result' : `Question ${this.index + 1} / ${questions.length}`),
    );
    if (!this.done && this.results.length > 0) {
      const restart = el('button', 'quiz-restart', '↺ Question 1') as HTMLButtonElement;
      restart.type = 'button';
      restart.title = 'Start again from question 1';
      restart.addEventListener('click', () => this.retry());
      head.appendChild(restart);
    }
    const closeBtn = el('button', 'quiz-close', '×') as HTMLButtonElement;
    closeBtn.type = 'button';
    closeBtn.title = 'Close';
    closeBtn.setAttribute('aria-label', 'Close quiz');
    closeBtn.addEventListener('click', () => this.close());
    head.appendChild(closeBtn);

    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
      if (!this.floatEl || !this.winEl) return;
      e.preventDefault();
      const rect = this.winEl.getBoundingClientRect();
      const dx = e.clientX - rect.left;
      const dy = e.clientY - rect.top;
      head.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent): void => {
        if (!this.floatEl || !this.winEl) return;
        const p = clampPos(ev.clientX - dx, ev.clientY - dy, this.winEl);
        lastPos = p;
        this.floatEl.classList.add('placed');
        this.floatEl.style.left = `${p.x}px`;
        this.floatEl.style.top = `${p.y}px`;
      };
      const up = (ev: PointerEvent): void => {
        head.removeEventListener('pointermove', move);
        head.removeEventListener('pointerup', up);
        head.removeEventListener('pointercancel', up);
        if (head.hasPointerCapture(ev.pointerId)) head.releasePointerCapture(ev.pointerId);
      };
      head.addEventListener('pointermove', move);
      head.addEventListener('pointerup', up);
      head.addEventListener('pointercancel', up);
    });

    if (!this.done) {
      const q = questions[this.index]!;
      const isLast = this.index === questions.length - 1;
      const answered = this.picked !== null;
      const body = el('div', 'quiz-body');
      body.appendChild(el('p', 'quiz-q', q.q));

      const answersWrap = el('div', 'quiz-answers');
      for (const idx of quizAnswerOrder(this.seed, this.index, q.answers.length)) {
        let cls = 'quiz-answer';
        if (answered) {
          if (idx === q.correct) cls += ' correct';
          else if (idx === this.picked) cls += ' wrong';
        }
        const btn = el('button', cls, q.answers[idx]!) as HTMLButtonElement;
        btn.type = 'button';
        btn.disabled = answered;
        btn.dataset['answerIndex'] = String(idx);
        btn.addEventListener('click', () => {
          if (this.picked !== null) return;
          this.picked = idx;
          this.results = [...this.results, idx];
          this.persistProgress();
          this.render();
          this.winEl?.focus();
        });
        answersWrap.appendChild(btn);
      }
      body.appendChild(answersWrap);

      if (answered && q.explain) {
        body.appendChild(el('p', 'quiz-explain', q.explain));
      }

      const actions = el('div', 'quiz-actions');
      const findBtn = el('button', 'btn quiz-find', '⌕ Find in chapter') as HTMLButtonElement;
      findBtn.type = 'button';
      findBtn.title = answered
        ? 'Jump to matching text or page in this chapter'
        : 'Jump to the question’s topic in this chapter (answer is hidden until picked)';
      findBtn.addEventListener('click', () => {
        const rect = this.winEl?.getBoundingClientRect() ?? null;
        args.onFindInChapter(args.chapterId, q, answered, rect);
      });
      actions.appendChild(findBtn);

      if (answered) {
        const nextBtn = el('button', 'btn primary', isLast ? 'See result' : 'Next') as HTMLButtonElement;
        nextBtn.type = 'button';
        nextBtn.addEventListener('click', () => {
          if (isLast) {
            this.done = true;
            this.persistProgress();
            const correctCount = this.results.filter((r, k) => r === questions[k]?.correct).length;
            if (!this.submitted) {
              this.submitted = true;
              args.onSubmitScore(args.chapterId, quiz.id, correctCount, [...this.results]);
            }
          } else {
            this.index += 1;
            this.picked = null;
            this.persistProgress();
          }
          this.render();
        });
        actions.appendChild(nextBtn);
      }
      body.appendChild(actions);
      winEl.replaceChildren(head, body);
      return;
    }

    const correctCount = this.results.filter((r, k) => r === questions[k]?.correct).length;
    const pct = questions.length > 0 ? Math.round((correctCount / questions.length) * 100) : 0;
    const score = quiz.score;
    const body = el('div', 'quiz-body quiz-result');
    body.append(
      el('p', 'quiz-score', `${correctCount} / ${questions.length}`),
      el('p', 'quiz-score-label', `${pct}% correct`),
    );
    if (this.results.some((ans, i) => ans !== questions[i]?.correct && !questions[i]?.sourceNodeIds?.length)) {
      body.appendChild(el('p', 'quiz-best', 'Unlinked questions highlight the chapter pages. Generate a new quiz from a chapter to link exact boxes.'));
    }
    if (score) {
      body.appendChild(el('p', 'quiz-best', `Best ${score.best} / ${questions.length} · ${score.attempts} attempt${score.attempts > 1 ? 's' : ''}`));
    }

    const actions = el('div', 'quiz-actions');
    if (correctCount < questions.length) {
      const mistakesBtn = el('button', 'btn', 'Show mistakes') as HTMLButtonElement;
      mistakesBtn.type = 'button';
      mistakesBtn.addEventListener('click', () => {
        args.onShowMistakes(args.chapterId);
        this.close();
      });
      actions.appendChild(mistakesBtn);
    }
    const retryBtn = el('button', 'btn', 'Retry') as HTMLButtonElement;
    retryBtn.type = 'button';
    retryBtn.addEventListener('click', () => this.retry());
    const closeAction = el('button', 'btn primary', 'Close') as HTMLButtonElement;
    closeAction.type = 'button';
    closeAction.addEventListener('click', () => this.close());
    actions.append(retryBtn, closeAction);
    body.appendChild(actions);
    winEl.replaceChildren(head, body);
  }
}
