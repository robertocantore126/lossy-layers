/**
 * Per-viewer resume state for unfinished quiz / flashcard runs in localStorage
 * (`lossy.study.<chapterId>:<studyId>`), ported from R-node's `studyProgress`.
 */

const PREFIX = 'lossy.study.';

function key(ownerId: string, id: string): string {
  return `${PREFIX}${ownerId}:${id}`;
}

export function loadStudyProgress<T>(ownerId: string, id: string): T | null {
  try {
    const raw = localStorage.getItem(key(ownerId, id));
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function saveStudyProgress(ownerId: string, id: string, value: unknown): void {
  try {
    localStorage.setItem(key(ownerId, id), JSON.stringify(value));
  } catch {
    /* ignore storage errors */
  }
}

export function clearStudyProgress(ownerId: string, id: string): void {
  try {
    localStorage.removeItem(key(ownerId, id));
  } catch {
    /* ignore */
  }
}

const isIndex = (n: unknown, length: number): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < length;

export interface FlashcardProgress {
  order: number[];
  pos: number;
  byCriticality: boolean;
}

export function validFlashcardProgress(value: unknown, cardCount: number): FlashcardProgress | null {
  const p = value as Partial<FlashcardProgress> | null;
  if (!p || !Array.isArray(p.order) || p.order.length !== cardCount) return null;
  if (new Set(p.order).size !== cardCount || !p.order.every((i) => isIndex(i, cardCount))) return null;
  if (!isIndex(p.pos, cardCount)) return null;
  return { order: p.order, pos: p.pos, byCriticality: !!p.byCriticality };
}

export interface QuizProgress {
  index: number;
  results: number[];
  seed?: number;
}

export function validQuizProgress(value: unknown, questionCount: number): QuizProgress | null {
  const p = value as Partial<QuizProgress> | null;
  if (!p || !Array.isArray(p.results) || !isIndex(p.index, questionCount)) return null;
  if (p.results.length < p.index || p.results.length > p.index + 1 || p.results.length > questionCount) return null;
  if (!p.results.every((a) => isIndex(a, 4))) return null;
  const out: QuizProgress = { index: p.index, results: p.results };
  if (Number.isInteger(p.seed)) out.seed = p.seed;
  return out;
}
