import { ACCEPTED_STUDY_APPS, extractQuizJson } from './quiz';
import type { Flashcard, FlashcardDeck, FlashcardRating } from './types';

export interface FlashcardSeed {
  name?: string;
  cards: Flashcard[];
}

export const FLASHCARDS_KIND = 'flashcards';

const CRITICALITY: Record<FlashcardRating | 'none', number> = { red: 0, none: 1, yellow: 2, green: 3 };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeCard(value: unknown): Flashcard | null {
  const o = asRecord(value);
  if (!o) return null;
  const term = cleanText(o['term']);
  const definition = cleanText(o['definition']);
  if (!term || !definition) return null;
  const card: Flashcard = { term, definition };
  const topic = cleanText(o['topic']);
  if (topic) card.topic = topic;
  const rating = o['rating'];
  if (rating === 'red' || rating === 'yellow' || rating === 'green') card.rating = rating;
  return card;
}

export function cloneFlashcardDeck(d: FlashcardDeck): FlashcardDeck {
  return {
    id: d.id,
    ...(d.name !== undefined ? { name: d.name } : {}),
    cards: d.cards.map((c) => ({ ...c })),
  };
}

/** Validate a persisted `FlashcardDeck` object inside a `.lossy` manifest. */
export function normalizeStoredDeck(raw: unknown): FlashcardDeck | null {
  const o = asRecord(raw);
  if (!o || typeof o['id'] !== 'string' || !o['id']) return null;
  const rawCards = o['cards'];
  if (!Array.isArray(rawCards) || rawCards.length === 0 || rawCards.length > 500) return null;
  const cards: Flashcard[] = [];
  for (const item of rawCards) {
    const card = normalizeCard(item);
    if (!card) return null;
    cards.push(card);
  }
  const out: FlashcardDeck = { id: o['id'], cards };
  const name = cleanText(o['name']).slice(0, 120);
  if (name) out.name = name;
  return out;
}

export function normalizeFlashcards(value: unknown, allowRatings = false): FlashcardSeed | null {
  const o = asRecord(value);
  if (!o) return null;
  if (typeof o['app'] !== 'string' || !ACCEPTED_STUDY_APPS.has(o['app'])) return null;
  if (o['kind'] !== FLASHCARDS_KIND) return null;
  const rawCards = o['cards'];
  if (!Array.isArray(rawCards) || rawCards.length === 0 || rawCards.length > 500) return null;
  const cards: Flashcard[] = [];
  for (const item of rawCards) {
    const card = normalizeCard(item);
    if (!card) return null;
    if (!allowRatings) delete card.rating;
    cards.push(card);
  }
  const seed: FlashcardSeed = { cards };
  const name = cleanText(o['name']).slice(0, 120);
  if (name) seed.name = name;
  return seed;
}

export function parseFlashcards(raw: string): FlashcardSeed | null {
  let value: unknown;
  try {
    value = JSON.parse(extractQuizJson(raw));
  } catch {
    return null;
  }
  return normalizeFlashcards(value, false);
}

/** Card indices for a run: deck order, or red -> unrated -> yellow -> green. */
export function flashcardRunOrder(deck: FlashcardDeck, byCriticality: boolean): number[] {
  const order = deck.cards.map((_, i) => i);
  if (!byCriticality) return order;
  const rank = (i: number): number => CRITICALITY[deck.cards[i]!.rating ?? 'none'];
  return order.sort((a, b) => rank(a) - rank(b) || a - b);
}

export function flashcardCounts(deck: FlashcardDeck): Record<FlashcardRating | 'none', number> {
  const counts = { red: 0, yellow: 0, green: 0, none: 0 };
  for (const card of deck.cards) counts[card.rating ?? 'none']++;
  return counts;
}

export const FLASHCARDS_PROMPT = `Create a set of study flashcards about the topics in the chapter outline above.

Rules:
- Write the cards in the SAME language as the outline.
- Every card has three fields:
  - "topic": the subject the card belongs to (a short label, e.g. the page or
    section it comes from).
  - "term": the front of the card - a term, a command, a name or a short
    question.
  - "definition": the back of the card - its definition or answer, in one to
    three sentences.
- One idea per card. Do not put the answer in the term.
- Only use material that is IN the outline; do not invent facts.
- Reply with the JSON object ONLY - no prose, no markdown fence.

Format:
{
  "app": "lossy",
  "kind": "flashcards",
  "name": "short title for the deck",
  "cards": [
    { "topic": "subject", "term": "front of the card", "definition": "back of the card" }
  ]
}

Write between 10 and 30 cards, covering every part of the outline.`;

export function flashcardsClipText(outline: string): string {
  const body = outline.trim();
  return body === '' ? FLASHCARDS_PROMPT : `${body}\n\n---\n\n${FLASHCARDS_PROMPT}`;
}
