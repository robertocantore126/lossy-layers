import { isShown } from './layerTree';
import { rasterRef } from './tiles/layer';
import { boundsOf, placementOf } from './transform';
import type { DocState, Layer, Notebook, TextData, TextRun } from './types';
import { copyText } from '../plugins/panel';

export interface NotebookTextBoxJson {
  layerId: number;
  name: string;
  x: number;
  y: number;
  text: string;
  markdown: string;
  runs?: TextRun[];
}

export interface NotebookTextPageJson {
  page: number;
  boxes: NotebookTextBoxJson[];
}

export interface NotebookTextTopicJson {
  id: string | null;
  name: string;
  pages: NotebookTextPageJson[];
}

export interface NotebookTextJson {
  app: 'lossy';
  kind: 'notebook-text';
  scope: 'page' | 'topic' | 'notebook';
  topics: NotebookTextTopicJson[];
}

export interface ExportedNotebookText {
  markdown: string;
  json: NotebookTextJson;
}

/**
 * Visible text layers on `page` in reading order: top to bottom, then left to right.
 * Layers sharing roughly the same horizontal band are clustered into a row and
 * ordered left-to-right. Reads only metadata and `rasterRef` dimensions.
 */
export function sortedPageTextLayers(page: DocState): Layer[] {
  const items = page.layers
    .filter((l) => l.text && isShown(page, l) && l.text.content.trim().length > 0)
    .map((layer) => {
      const ref = rasterRef(layer);
      const box = boundsOf(placementOf(layer), 0, 0, ref.width, ref.height);
      return { layer, x: box.x, y: box.y, size: layer.text!.size };
    });
  if (items.length <= 1) return items.map((i) => i.layer);

  items.sort((a, b) => (a.y - b.y) || (a.x - b.x));

  const rows: typeof items[] = [];
  for (const item of items) {
    const row = rows[rows.length - 1];
    if (!row) {
      rows.push([item]);
      continue;
    }
    const anchorY = row[0]!.y;
    const minSize = Math.min(row[0]!.size, item.size);
    const tol = Math.max(12, minSize * 0.6);
    if (item.y - anchorY <= tol) {
      row.push(item);
    } else {
      rows.push([item]);
    }
  }

  const out: Layer[] = [];
  for (const row of rows) {
    row.sort((a, b) => (a.x - b.x) || (a.y - b.y));
    for (const item of row) out.push(item.layer);
  }
  return out;
}

function wrapInlineMarkdown(text: string, bold: boolean, italic: boolean): string {
  if (!text) return '';
  if (!bold && !italic) return text;
  const lead = /^\s*/.exec(text)?.[0] ?? '';
  const trail = /\s*$/.exec(text)?.[0] ?? '';
  const core = text.slice(lead.length, text.length - trail.length);
  if (!core) return text;
  const marker = bold && italic ? '***' : bold ? '**' : '*';
  return `${lead}${marker}${core}${marker}${trail}`;
}

/** Format a single `TextData` object as Markdown, keeping bold, italic and nested lists. */
export function textDataToMarkdown(data: TextData): string {
  const runs: readonly TextRun[] = data.runs?.length ? data.runs : [{ text: data.content }];
  interface Seg { text: string; bold: boolean; italic: boolean }
  interface Para { segs: Seg[]; listIndent: number; paraGap: boolean }

  const paras: Para[] = [{ segs: [], listIndent: 0, paraGap: false }];
  const baseBold = data.weight === 'bold';
  const baseItalic = data.italic;

  for (const run of runs) {
    const bold = run.bold ?? baseBold;
    const italic = run.italic ?? baseItalic;
    const parts = run.text.split(/\r?\n/);
    parts.forEach((part, idx) => {
      if (idx > 0) paras.push({ segs: [], listIndent: 0, paraGap: false });
      const p = paras[paras.length - 1]!;
      if (p.segs.length === 0 && idx === 0) {
        if (run.listIndent) p.listIndent = run.listIndent;
        if (run.paraGap) p.paraGap = true;
      }
      if (!part) return;
      const prev = p.segs[p.segs.length - 1];
      if (prev && prev.bold === bold && prev.italic === italic) prev.text += part;
      else p.segs.push({ text: part, bold, italic });
    });
  }

  const lines: string[] = [];
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i]!;
    const body = p.segs.map((s) => wrapInlineMarkdown(s.text, s.bold, s.italic)).join('');
    const prefix = p.listIndent > 0 ? `${'  '.repeat(p.listIndent - 1)}- ` : '';
    const line = `${prefix}${body}`;
    if (i > 0 && p.paraGap && p.listIndent === 0 && paras[i - 1]!.listIndent === 0) {
      lines.push('');
    }
    lines.push(line);
  }
  return lines.join('\n').trim();
}

function pageTextBoxes(page: DocState): NotebookTextBoxJson[] {
  return sortedPageTextLayers(page).map((layer) => {
    const data = layer.text!;
    const ref = rasterRef(layer);
    const box = boundsOf(placementOf(layer), 0, 0, ref.width, ref.height);
    return {
      layerId: layer.id,
      name: layer.name,
      x: Math.round(box.x),
      y: Math.round(box.y),
      text: data.content,
      markdown: textDataToMarkdown(data),
      ...(data.runs?.length ? { runs: data.runs.map((r) => ({ ...r })) } : {}),
    };
  });
}

function pageHeading(notebook: Notebook, page: DocState, index: number): string {
  const byId = new Map<string, DocState>();
  for (const p of notebook.pages) if (p.pageId) byId.set(p.pageId, p);
  let depth = 0;
  let cur: DocState | undefined = page;
  const seen = new Set<string>(page.pageId ? [page.pageId] : []);
  while (cur?.parentPageId && depth < 4) {
    if (seen.has(cur.parentPageId)) break;
    seen.add(cur.parentPageId);
    cur = byId.get(cur.parentPageId);
    if (!cur) break;
    depth++;
  }
  const hashes = '#'.repeat(Math.min(6, 2 + depth));
  const label = page.title?.trim() || `Page ${index + 1}`;
  return `${hashes} ${label}`;
}

export function exportPageText(notebook: Notebook, pageIndex: number): ExportedNotebookText {
  const page = notebook.pages[pageIndex];
  if (!page) {
    return { markdown: '', json: { app: 'lossy', kind: 'notebook-text', scope: 'page', topics: [] } };
  }
  const boxes = pageTextBoxes(page);
  if (!boxes.length) {
    return { markdown: '', json: { app: 'lossy', kind: 'notebook-text', scope: 'page', topics: [] } };
  }
  const topic = page.topicId ? (notebook.topics ?? []).find((t) => t.id === page.topicId) ?? null : null;
  const markdown = `${pageHeading(notebook, page, pageIndex)}\n\n${boxes.map((b) => b.markdown).join('\n\n')}`;
  return {
    markdown,
    json: {
      app: 'lossy',
      kind: 'notebook-text',
      scope: 'page',
      topics: [{
        id: topic?.id ?? null,
        name: topic?.name ?? 'Ungrouped',
        pages: [{ page: pageIndex + 1, boxes }],
      }],
    },
  };
}

export function exportTopicText(notebook: Notebook, topicId: string): ExportedNotebookText {
  const topic = (notebook.topics ?? []).find((t) => t.id === topicId);
  if (!topic) {
    return { markdown: '', json: { app: 'lossy', kind: 'notebook-text', scope: 'topic', topics: [] } };
  }
  const pagesJson: NotebookTextPageJson[] = [];
  const pageBlocks: string[] = [];
  for (let i = 0; i < notebook.pages.length; i++) {
    const p = notebook.pages[i]!;
    if (p.topicId !== topicId) continue;
    const boxes = pageTextBoxes(p);
    if (!boxes.length) continue;
    pagesJson.push({ page: i + 1, boxes });
    pageBlocks.push(`${pageHeading(notebook, p, i)}\n\n${boxes.map((b) => b.markdown).join('\n\n')}`);
  }
  if (!pagesJson.length) {
    return { markdown: '', json: { app: 'lossy', kind: 'notebook-text', scope: 'topic', topics: [] } };
  }
  return {
    markdown: `# ${topic.name}\n\n${pageBlocks.join('\n\n')}`,
    json: {
      app: 'lossy',
      kind: 'notebook-text',
      scope: 'topic',
      topics: [{ id: topic.id, name: topic.name, pages: pagesJson }],
    },
  };
}

export function exportNotebookText(notebook: Notebook): ExportedNotebookText {
  const topicLookup = new Map((notebook.topics ?? []).map((t) => [t.id, t]));
  const topicEntries: NotebookTextTopicJson[] = [];
  const mdBlocks: string[] = [];

  let curGroup: NotebookTextTopicJson | null = null;
  let hadTopicHeading = false;
  for (let i = 0; i < notebook.pages.length; i++) {
    const p = notebook.pages[i]!;
    const boxes = pageTextBoxes(p);
    if (!boxes.length) continue;
    const t = p.topicId ? topicLookup.get(p.topicId) ?? null : null;
    const tid = t?.id ?? null;
    if (!curGroup || curGroup.id !== tid) {
      curGroup = { id: tid, name: t?.name ?? 'Ungrouped', pages: [] };
      topicEntries.push(curGroup);
      if (t) {
        hadTopicHeading = true;
        mdBlocks.push(`# ${t.name}`);
      } else if (hadTopicHeading) {
        mdBlocks.push('# Ungrouped');
      }
    }
    curGroup.pages.push({ page: i + 1, boxes });
    mdBlocks.push(`${pageHeading(notebook, p, i)}\n\n${boxes.map((b) => b.markdown).join('\n\n')}`);
  }

  return {
    markdown: mdBlocks.join('\n\n'),
    json: {
      app: 'lossy',
      kind: 'notebook-text',
      scope: 'notebook',
      topics: topicEntries,
    },
  };
}

export async function copyNotebookTextToClipboard(result: ExportedNotebookText): Promise<boolean> {
  if (!result.markdown) return false;
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/plain': new Blob([result.markdown], { type: 'text/plain' }),
          'web application/vnd.lossy.notebook-text+json': new Blob([JSON.stringify(result.json)], { type: 'application/json' }),
        }),
      ]);
      return true;
    }
  } catch {
    // Fall back to plain Markdown copy if custom MIME ClipboardItem is blocked/unsupported.
  }
  return copyText(result.markdown);
}
