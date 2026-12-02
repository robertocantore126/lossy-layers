import {
  DEFAULT_SHAPE_SIZES,
  diagramShapePath,
  pathCmdsToSvg,
  SHAPE_LABELS,
  TEXT_SHAPE_KINDS,
} from '../core/diagramShapes';
import type { TextShapeKind } from '../core/types';
import { el } from './controls';
import { closePopups, openPopup } from './popMenu';

/**
 * The menu a double-click opens on the canvas (R-node FreeformInsertMenu +
 * draw.io): Text (`Aa`), the full set of diagram/container shapes, and the
 * most-used raster tools at the pointer.
 */
export type QuickShape = TextShapeKind;

export const QUICK_SHAPES: readonly { kind: QuickShape; label: string; icon: string }[] = TEXT_SHAPE_KINDS.map((kind) => {
  const def = DEFAULT_SHAPE_SIZES[kind];
  const scale = Math.min(18 / def.w, 16 / def.h);
  const w = def.w * scale;
  const h = def.h * scale;
  const x = (24 - w) / 2;
  const y = (24 - h) / 2;
  const { outline, detail } = diagramShapePath(kind, x, y, w, h);
  const dOut = pathCmdsToSvg(outline);
  const dDet = detail.length ? pathCmdsToSvg(detail) : '';
  return {
    kind,
    label: SHAPE_LABELS[kind],
    icon: dDet ? `<path d="${dOut}"/><path d="${dDet}"/>` : `<path d="${dOut}"/>`,
  };
});

/** The tools offered, by registry id, in this order. */
export const QUICK_TOOLS: readonly string[] = ['brush', 'eraser', 'lasso', 'object-selection'];

export interface QuickInsertActions {
  text(): void;
  shape(kind: QuickShape): void;
  tool(id: string): void;
  arrow?(): void;
}

const TEXT_ICON = '<path d="M5 5h14M12 5v15M9 20h6"/>';
const ARROW_ICON = '<path d="M5 19L19 5M11 5h8v8"/>';

/** A 0x0 element at the pointer that the popup hangs from. */
let anchor: HTMLElement | null = null;

function svg(paths: string): string {
  return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
}

export function openQuickInsert(
  clientX: number,
  clientY: number,
  tools: readonly { id: string; label: string; icon: string }[],
  actions: QuickInsertActions,
): HTMLElement {
  anchor ??= el('div', 'quick-insert-anchor');
  anchor.style.position = 'fixed';
  anchor.style.left = `${clientX}px`;
  anchor.style.top = `${clientY}px`;
  if (!anchor.isConnected) document.body.appendChild(anchor);

  const pop = el('div', 'menu-pop quick-insert');
  pop.setAttribute('role', 'menu');
  pop.setAttribute('aria-label', 'Insert');
  const item = (label: string, icon: string, run: () => void, cls = ''): HTMLButtonElement => {
    const b = el('button', `quick-item ${cls}`.trim()) as HTMLButtonElement;
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.title = label;
    b.setAttribute('aria-label', label);
    b.innerHTML = svg(icon);
    b.addEventListener('click', (ev) => { ev.stopPropagation(); closePopups(); run(); });
    return b;
  };

  const topRow = el('div', 'quick-top-row');
  const text = item('Text', TEXT_ICON, actions.text, 'quick-text');
  text.appendChild(el('span', 'quick-label', 'Text'));
  topRow.appendChild(text);
  if (actions.arrow) {
    const arrowBtn = item('Arrow', ARROW_ICON, actions.arrow, 'quick-text');
    arrowBtn.appendChild(el('span', 'quick-label', 'Arrow'));
    topRow.appendChild(arrowBtn);
  }
  pop.appendChild(topRow);

  pop.appendChild(el('div', 'quick-heading', 'Shapes'));
  const shapes = el('div', 'quick-grid');
  for (const s of QUICK_SHAPES) {
    const b = item(s.label, s.icon, () => actions.shape(s.kind));
    b.dataset['shape'] = s.kind;
    shapes.appendChild(b);
  }
  pop.appendChild(shapes);

  if (tools.length) {
    pop.appendChild(el('div', 'quick-heading', 'Tools'));
    const grid = el('div', 'quick-grid');
    for (const t of tools) grid.appendChild(item(t.label, t.icon, () => actions.tool(t.id)));
    pop.appendChild(grid);
  }

  openPopup(anchor, pop, 'below');
  // Enter (or T) makes the text box, the most common choice.
  pop.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key.toLowerCase() === 't') { ev.preventDefault(); ev.stopPropagation(); text.click(); }
  });
  text.focus();
  return pop;
}
