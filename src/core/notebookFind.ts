import { sortedPageTextLayers } from './notebookText';
import { normalizeRuns, runsToPlain } from './richText';
import type { Notebook, TextData, TextRun } from './types';

export interface FindMatch {
  pageIndex: number;
  layerId: number;
  start: number;
  end: number;
  matchText: string;
}

export interface FindOptions {
  scope: 'all' | 'topic';
  topicId?: string | null;
  caseSensitive?: boolean;
}

/**
 * Search typed text across all pages or within one topic, in reading order.
 * Operates purely on `TextData` metadata without loading or touching any pixels.
 */
export function findInNotebook(notebook: Notebook, query: string, opts: FindOptions = { scope: 'all' }): FindMatch[] {
  if (!query) return [];
  const caseSensitive = opts.caseSensitive === true;
  const needle = caseSensitive ? query : query.toLowerCase();
  const topicFilter = opts.scope === 'topic' ? (opts.topicId ?? null) : undefined;
  const matches: FindMatch[] = [];

  for (let i = 0; i < notebook.pages.length; i++) {
    const page = notebook.pages[i]!;
    if (topicFilter !== undefined && (page.topicId ?? null) !== topicFilter) continue;
    for (const layer of sortedPageTextLayers(page)) {
      const content = layer.text?.content;
      if (!content) continue;
      const haystack = caseSensitive ? content : content.toLowerCase();
      let from = 0;
      while (from <= haystack.length - needle.length) {
        const at = haystack.indexOf(needle, from);
        if (at < 0) break;
        matches.push({
          pageIndex: i,
          layerId: layer.id,
          start: at,
          end: at + query.length,
          matchText: content.slice(at, at + query.length),
        });
        from = at + Math.max(1, query.length);
      }
    }
  }
  return matches;
}

/** Replace `[start, end)` in `data`, preserving run formatting where `runs` are present. */
export function replaceMatchInTextData(data: TextData, start: number, end: number, replacement: string): TextData {
  const nextContent = data.content.slice(0, start) + replacement + data.content.slice(end);
  if (!data.runs?.length) {
    return { ...data, content: nextContent };
  }
  if (runsToPlain(data.runs) !== data.content) {
    return { ...data, content: nextContent, runs: undefined };
  }

  const nextRuns: TextRun[] = [];
  let pos = 0;
  let inserted = false;
  let pendingListIndent: number | undefined;
  let pendingParaGap = false;
  const applyPending = (target: TextRun): void => {
    if (pendingListIndent !== undefined && target.listIndent === undefined) {
      target.listIndent = pendingListIndent;
    }
    if (pendingParaGap && target.paraGap === undefined) {
      target.paraGap = true;
    }
    pendingListIndent = undefined;
    pendingParaGap = false;
  };
  for (const run of data.runs) {
    const rStart = pos;
    const rEnd = pos + run.text.length;
    pos = rEnd;
    if (rEnd <= start || rStart >= end) {
      const copy: TextRun = { ...run };
      if (!copy.text.startsWith('\n')) applyPending(copy);
      else {
        pendingListIndent = undefined;
        pendingParaGap = false;
      }
      nextRuns.push(copy);
      continue;
    }
    const before = start > rStart ? run.text.slice(0, start - rStart) : '';
    const after = end < rEnd ? run.text.slice(end - rStart) : '';
    const mid = !inserted ? replacement : '';
    inserted = true;
    const text = before + mid + after;
    if (text) {
      const copy: TextRun = { ...run, text };
      applyPending(copy);
      nextRuns.push(copy);
    } else {
      if (run.listIndent !== undefined && pendingListIndent === undefined) pendingListIndent = run.listIndent;
      if (run.paraGap) pendingParaGap = true;
    }
  }
  if (!inserted) nextRuns.push({ text: replacement });
  const normalized = normalizeRuns(nextRuns);
  return {
    ...data,
    content: nextContent,
    ...(normalized.length ? { runs: normalized } : { runs: undefined }),
  };
}
