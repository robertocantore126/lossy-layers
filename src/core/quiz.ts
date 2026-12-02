import { sortedPageTextLayers } from './notebookText';
import { findInNotebook } from './notebookFind';
import { cloneFlashcardDeck } from './flashcards';
import type { Notebook, QuizInfo, QuizQuestion, Topic } from './types';

export interface QuizSeed {
  name?: string;
  questions: QuizQuestion[];
}

export const QUIZ_APP = 'lossy';
export const ACCEPTED_STUDY_APPS = new Set(['lossy', 'r-node']);
export const QUIZ_KIND = 'quiz';
export const QUIZ_ANSWER_COUNT = 4;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

export function normalizeQuestion(value: unknown): QuizQuestion | null {
  const o = asRecord(value);
  if (!o) return null;
  const q = typeof o['q'] === 'string' ? o['q'].trim() : '';
  if (!q) return null;
  const rawAnswers = o['answers'];
  if (!Array.isArray(rawAnswers) || rawAnswers.length !== QUIZ_ANSWER_COUNT) return null;
  const answers = rawAnswers.map((a) => (typeof a === 'string' ? a : ''));
  if (answers.some((a) => a.trim() === '')) return null;
  const correct = o['correct'];
  if (typeof correct !== 'number' || !Number.isInteger(correct) || correct < 0 || correct >= QUIZ_ANSWER_COUNT) return null;
  const explain = typeof o['explain'] === 'string' && o['explain'].trim() !== '' ? o['explain'].trim() : undefined;
  const question: QuizQuestion = { q, answers, correct };
  if (explain) question.explain = explain;
  const rawSources = o['sourceNodeIds'];
  if (rawSources !== undefined) {
    if (
      !Array.isArray(rawSources)
      || !rawSources.length
      || rawSources.length > 32
      || rawSources.some((id) => typeof id !== 'string' || !id.trim() || id.length > 256)
    ) {
      return null;
    }
    question.sourceNodeIds = [...new Set((rawSources as string[]).map((id) => id.trim()))];
  }
  return question;
}

export function cloneQuiz(q: QuizInfo): QuizInfo {
  return {
    id: q.id,
    ...(q.name !== undefined ? { name: q.name } : {}),
    questions: q.questions.map((item) => ({
      q: item.q,
      answers: [...item.answers],
      correct: item.correct,
      ...(item.explain !== undefined ? { explain: item.explain } : {}),
      ...(item.sourceNodeIds ? { sourceNodeIds: [...item.sourceNodeIds] } : {}),
    })),
    ...(q.score ? { score: { ...q.score } } : {}),
    ...(q.lastAnswers ? { lastAnswers: [...q.lastAnswers] } : {}),
  };
}

/** Validate a persisted `QuizInfo` object inside a `.lossy` manifest. */
export function normalizeStoredQuiz(raw: unknown): QuizInfo | null {
  const o = asRecord(raw);
  if (!o || typeof o['id'] !== 'string' || !o['id']) return null;
  const rawQuestions = o['questions'];
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0 || rawQuestions.length > 200) return null;
  const questions: QuizQuestion[] = [];
  for (const item of rawQuestions) {
    const q = normalizeQuestion(item);
    if (!q) return null;
    questions.push(q);
  }
  const out: QuizInfo = { id: o['id'], questions };
  if (typeof o['name'] === 'string' && o['name'].trim() !== '') out.name = o['name'].trim().slice(0, 120);
  const score = asRecord(o['score']);
  if (score) {
    const last = score['last'], best = score['best'], attempts = score['attempts'];
    if (
      typeof last !== 'number' || !Number.isInteger(last) || last < 0 || last > questions.length
      || typeof best !== 'number' || !Number.isInteger(best) || best < 0 || best > questions.length
      || typeof attempts !== 'number' || !Number.isInteger(attempts) || attempts < 0 || attempts > 1_000_000
    ) {
      return null;
    }
    out.score = { last, best, attempts };
  }
  if (o['lastAnswers'] !== undefined) {
    const ans = o['lastAnswers'];
    if (
      !Array.isArray(ans)
      || ans.length !== questions.length
      || ans.some((a) => typeof a !== 'number' || !Number.isInteger(a) || a < -1 || a >= QUIZ_ANSWER_COUNT)
    ) {
      return null;
    }
    out.lastAnswers = [...(ans as number[])];
  }
  return out;
}

export function cloneTopic(t: Topic): Topic {
  return {
    id: t.id,
    name: t.name,
    ...(t.collapsed ? { collapsed: true } : {}),
    ...(t.quizzes?.length ? { quizzes: t.quizzes.map(cloneQuiz) } : {}),
    ...(t.flashcards?.length ? { flashcards: t.flashcards.map(cloneFlashcardDeck) } : {}),
    ...(t.showQuizMistakes ? { showQuizMistakes: true } : {}),
  };
}

export function normalizeQuiz(value: unknown): QuizSeed | null {
  const o = asRecord(value);
  if (!o) return null;
  if (typeof o['app'] !== 'string' || !ACCEPTED_STUDY_APPS.has(o['app'])) return null;
  if (o['kind'] !== QUIZ_KIND) return null;
  const rawQuestions = o['questions'];
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0 || rawQuestions.length > 200) return null;
  const questions: QuizQuestion[] = [];
  for (const item of rawQuestions) {
    const q = normalizeQuestion(item);
    if (!q) return null;
    questions.push(q);
  }
  const name = typeof o['name'] === 'string' && o['name'].trim() !== '' ? o['name'].trim().slice(0, 120) : undefined;
  const seed: QuizSeed = { questions };
  if (name) seed.name = name;
  return seed;
}

export function extractQuizJson(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) return trimmed;
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  return start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed;
}

export function parseQuiz(text: string): QuizSeed | null {
  let raw: unknown;
  try {
    raw = JSON.parse(extractQuizJson(text));
  } catch {
    return null;
  }
  return normalizeQuiz(raw);
}

/**
 * Deterministic permutation of 0..count-1 for showing answers in shuffled
 * order during a quiz run (seed + questionIndex -> mulberry32).
 */
export function quizAnswerOrder(seed: number, questionIndex: number, count = QUIZ_ANSWER_COUNT): number[] {
  let a = (seed ^ Math.imul(questionIndex + 1, 0x9e3779b1)) >>> 0;
  const rand = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const order = Array.from({ length: count }, (_, i) => i);
  for (let i = count - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  return order;
}

export function newQuizSeed(): number {
  return Math.floor(Math.random() * 0x7fffffff);
}

export function quizHasMistakes(quiz: QuizInfo): boolean {
  return Array.isArray(quiz.lastAnswers) && quiz.lastAnswers.length === quiz.questions.length
    ? quiz.lastAnswers.some((answer, i) => answer !== quiz.questions[i]!.correct)
    : !!quiz.score && quiz.score.last < quiz.questions.length;
}

/**
 * Tiered search strings for finding a question inside the notebook, ported
 * verbatim from R-node's `quizSearchTiers`.
 */
export function quizSearchTiers(question: QuizQuestion, answered: boolean): string[][] {
  const texts = [question.q];
  const answer = question.answers[question.correct] ?? '';
  if (answered && answer) texts.push(answer);
  const technical: string[] = [];
  const plain: string[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    const words = text.replace(/['’`]/g, ' ').match(/[\p{L}\p{N}](?:[\p{L}\p{N}.\-/]*[\p{L}\p{N}])?/gu) ?? [];
    words.forEach((w, i) => {
      const key = w.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      const capsInside = /\p{Lu}/u.test(w.slice(1));
      const digit = /\p{N}/u.test(w);
      const capitalised = i > 0 && /^\p{Lu}/u.test(w);
      if (w.length >= 2 && (capsInside || digit || capitalised)) technical.push(w);
      else if (w.length >= 6) plain.push(w);
    });
  }
  const whole = answered && answer.trim() ? [answer.trim()] : [];
  return [whole, technical, plain];
}

/**
 * Build the indented chapter outline sent with quiz / flashcard prompts.
 * Tags pages as `[p:<pageId>]` and layers as `[l:<pageId>:<layerId>]` so
 * returned `sourceNodeIds` link back accurately to specific pages & items.
 */
export function chapterStudyOutline(notebook: Notebook, topicId: string): string {
  const topic = (notebook.topics ?? []).find((t) => t.id === topicId);
  if (!topic) return '';
  const lines: string[] = [`# ${topic.name}`];
  let pageNum = 0;
  for (let i = 0; i < notebook.pages.length; i++) {
    const page = notebook.pages[i]!;
    if (page.topicId !== topicId) continue;
    pageNum++;
    const pageTag = page.pageId ?? `idx${i}`;
    const title = page.title?.trim() || `Page ${pageNum}`;
    lines.push(`\n## ${title} [topic "${pageTag}"]`);
    const layers = sortedPageTextLayers(page);
    for (const layer of layers) {
      const content = layer.text?.content.trim();
      if (!content) continue;
      const single = content.replace(/\r?\n+/g, ' / ');
      const tag = `${pageTag}:${layer.id}`;
      lines.push(`- ${single} [topic "${tag}"]`);
    }
  }
  return pageNum > 0 ? lines.join('\n') : '';
}

export const chapterQuizOutline = chapterStudyOutline;

export const QUIZ_PROMPT = `Create a multiple-choice quiz about the topics in the chapter outline above.

What to ask:
- Test whether the learner understands the material, not whether they
  remember how the outline is worded. About TWO THIRDS of the questions are
  THEORY and ONE THIRD are PRACTICE:
  THEORY - the concepts themselves:
  * what something is, what it is for, how it works inside
  * why it is designed that way, its properties, limits and trade-offs
  * the difference between two concepts that are easy to confuse
  * a consequence: "What happens if ...?" / "What does X do when ...?"
  PRACTICE - applying them:
  * a task: "You need to <do X>. Which command / service / setting do you use?"
  * a short scenario you invent: a team, a requirement, a constraint -> best choice
  * a problem to troubleshoot: a symptom -> the likely cause or fix
- NEVER ask the learner to recall a specific example, sample command, sample
  file, sample template, sample value or sample name from the outline.
- Never mention the outline, the notes, "the material" or "the example" in a
  question or answer. The question must make sense on its own.
- The KNOWLEDGE tested must come from the outline - do not test facts it does
  not support. Scenarios, names and values you invent to set up a question are
  fine and encouraged.

The four answers:
- EXACTLY four answers, and exactly one of them is correct beyond dispute.
- All four are the same kind of thing with the same grammatical form, and
  SIMILAR LENGTH and level of detail. The correct answer must not stand out as
  the longest, the most precise or the most carefully qualified one.
- Every wrong answer is something a learner who half-knows the topic could
  pick. Never an absurd, joking or out-of-category option, never "all/none of the above".
- Do not let the question give the answer away.
- Put the correct answer at a different position from question to question.
- "correct" is the 0-based index (0, 1, 2 or 3) of the right answer inside "answers".
- "explain" is optional: one or two short sentences on why the correct answer is
  right and, when useful, why the most tempting wrong answer is wrong.
- Write the questions in the SAME language as the outline.

Format rules:
- Each outline entry has a [topic "..."] identifier. For EVERY question, include
  "sourceNodeIds": an array of the exact identifiers whose text supports the
  question. Include at least one, use only identifiers from this outline, and
  choose the most specific items.
- Reply with the JSON object ONLY - no prose, no markdown fence.

Format:
{
  "app": "lossy",
  "kind": "quiz",
  "name": "short title for the quiz",
  "questions": [
    { "q": "Question text?", "answers": ["first", "second", "third", "fourth"], "correct": 0, "explain": "optional", "sourceNodeIds": ["exact identifier from the outline"] }
  ]
}

Write between 5 and 15 questions.`;

export function quizClipText(outline: string): string {
  const body = outline.trim();
  return body === '' ? QUIZ_PROMPT : `${body}\n\n---\n\n${QUIZ_PROMPT}`;
}

export interface ChapterMistakeTargets {
  /** Page indices (within notebook) that had mistakes. */
  pageIndices: Set<number>;
  /** `pageId:layerId` keys for layers linked to missed questions. */
  layerKeys: Set<string>;
  /** Mistake count per pageIndex. */
  pageCounts: Map<number, number>;
}

/**
 * Resolve missed questions in a chapter's quizzes to page indices and layers
 * so PagesPanel and Viewport can highlight mistakes when "Review" is toggled.
 */
export function chapterMistakeTargets(notebook: Notebook, topic: Topic): ChapterMistakeTargets {
  const pageIndices = new Set<number>();
  const layerKeys = new Set<string>();
  const pageCounts = new Map<number, number>();
  const chapterPages = new Map<string, number>();
  const chapterIndices: number[] = [];

  for (let i = 0; i < notebook.pages.length; i++) {
    const p = notebook.pages[i]!;
    if (p.topicId === topic.id) {
      chapterIndices.push(i);
      chapterPages.set(p.pageId ?? `idx${i}`, i);
    }
  }

  const addPage = (idx: number): void => {
    if (idx < 0 || idx >= notebook.pages.length) return;
    pageIndices.add(idx);
    pageCounts.set(idx, (pageCounts.get(idx) ?? 0) + 1);
  };

  for (const quiz of topic.quizzes ?? []) {
    if (!quizHasMistakes(quiz)) continue;
    const answers = quiz.lastAnswers;
    if (!Array.isArray(answers) || answers.length !== quiz.questions.length) {
      for (const idx of chapterIndices) addPage(idx);
      continue;
    }
    quiz.questions.forEach((q, qi) => {
      if (answers[qi] === q.correct) return;
      let matched = false;
      for (const src of q.sourceNodeIds ?? []) {
        const parts = src.split(':');
        const pKey = parts[0] ?? '';
        const lId = parts.length > 1 ? Number(parts[1]) : NaN;
        const pIdx = chapterPages.get(pKey);
        if (pIdx !== undefined) {
          addPage(pIdx);
          matched = true;
          if (Number.isInteger(lId)) {
            const page = notebook.pages[pIdx]!;
            if (page.layers.some((l) => l.id === lId)) {
              layerKeys.add(`${page.pageId ?? `idx${pIdx}`}:${lId}`);
            }
          }
        }
      }
      if (!matched) {
        // Fallback: plain substring search across the chapter using quizSearchTiers.
        for (const tier of quizSearchTiers(q, true)) {
          let hit: { pageIndex: number; layerId: number } | null = null;
          let hitCount = Infinity;
          for (const term of tier) {
            const found = findInNotebook(notebook, term, { scope: 'topic', topicId: topic.id });
            if (found.length > 0 && found.length < hitCount) {
              hit = found[0]!;
              hitCount = found.length;
            }
          }
          if (hit) {
            const page = notebook.pages[hit.pageIndex]!;
            addPage(hit.pageIndex);
            layerKeys.add(`${page.pageId ?? `idx${hit.pageIndex}`}:${hit.layerId}`);
            matched = true;
            break;
          }
        }
      }
      if (!matched) {
        for (const idx of chapterIndices) addPage(idx);
      }
    });
  }

  return { pageIndices, layerKeys, pageCounts };
}
