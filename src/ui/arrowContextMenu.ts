import { cloneArrow } from '../core/arrows';
import type { History } from '../core/history';
import type { Store } from '../core/store';
import type { ArrowHead, ArrowLineStyle, ConnectorStyle, DocArrow } from '../core/types';
import { createColorWheelPanel, loadRecentColors, normHex, PALETTE_SWATCHES, pushRecentColor } from './colorWheelPanel';
import { el } from './controls';
import { closeCanvasContextMenu } from './canvasContextMenu';
import { closePopups } from './popMenu';

export interface ArrowContextMenuOptions {
  clientX: number;
  clientY: number;
  arrow: DocArrow;
  store: Store;
  history: History;
  onRefresh: (fast?: boolean) => void;
  onEditLabel: (arrow: DocArrow) => void;
  onDeleted: (id: string) => void;
}

const HEAD_GLYPHS: { kind: ArrowHead; label: string; title: string }[] = [
  { kind: 'none', label: '—', title: 'None' },
  { kind: 'triangle', label: '▶', title: 'Triangle' },
  { kind: 'open', label: '›', title: 'Open' },
  { kind: 'diamond', label: '◆', title: 'Diamond' },
  { kind: 'circle', label: '●', title: 'Circle' },
];

let activeArrowMenuClose: (() => void) | null = null;

export function closeArrowContextMenu(): void {
  activeArrowMenuClose?.();
}

/**
 * Right-click menu for a diagram connector arrow paired with R-node's live
 * `ColorWheelPanel` (routing style, line style, start/end arrowheads, width,
 * swatches/wheel with live preview + 1-step undo, label, reverse, clear bends, delete).
 */
export function openArrowContextMenu(opts: ArrowContextMenuOptions): void {
  closePopups();
  closeCanvasContextMenu();
  closeArrowContextMenu();

  const { store, history } = opts;
  const arrowId = opts.arrow.id;
  const currentArrow = (): DocArrow => store.arrowById(arrowId) ?? opts.arrow;
  const currentHex = (): string => normHex(currentArrow().color ?? '') ?? '#2563eb';

  let previewColorBefore: string | undefined;
  let hasPreview = false;

  const menu = el('div', 'menu-pop ctx-menu arrow-ctx-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Arrow options');

  const commitPatch = (label: string, patch: Partial<DocArrow>): void => {
    const cur = store.arrowById(arrowId);
    if (!cur) return;
    if (hasPreview) {
      store.updateArrow(arrowId, { color: previewColorBefore }, false);
      hasPreview = false;
      previewColorBefore = undefined;
    }
    history.push(label);
    store.updateArrow(arrowId, patch, true);
    opts.onRefresh(false);
    syncStates();
  };

  const previewColor = (hex: string): void => {
    const cur = store.arrowById(arrowId);
    if (!cur) return;
    if (!hasPreview) {
      previewColorBefore = cur.color;
      hasPreview = true;
    }
    store.updateArrow(arrowId, { color: hex }, true);
    opts.onRefresh(true);
  };

  const commitColor = (hex: string, closeAfter: boolean): void => {
    const clean = normHex(hex) ?? hex;
    const cur = store.arrowById(arrowId);
    if (!cur) return;
    if (hasPreview) {
      store.updateArrow(arrowId, { color: previewColorBefore }, false);
      hasPreview = false;
      previewColorBefore = undefined;
    }
    history.push('Recolor Arrow');
    store.updateArrow(arrowId, { color: clean }, true);
    opts.onRefresh(false);
    pushRecentColor(clean);
    if (closeAfter) close();
    else renderRecentRow();
  };

  const resetColor = (): void => {
    const def = '#2563eb';
    wheelHandle.setColor(def);
    pickerInput.value = def;
    commitColor(def, false);
  };

  const connectorBtns: { val: ConnectorStyle; btn: HTMLButtonElement }[] = [];
  const lineBtns: { val: ArrowLineStyle; btn: HTMLButtonElement }[] = [];
  const startBtns: { val: ArrowHead; btn: HTMLButtonElement }[] = [];
  const endBtns: { val: ArrowHead; btn: HTMLButtonElement }[] = [];
  const widthBtns: { val: number; btn: HTMLButtonElement }[] = [];
  let clearBendsBtn!: HTMLButtonElement;

  const pill = (text: string, title: string, onClick: () => void, extraCls = ''): HTMLButtonElement => {
    const b = el('button', `ctx-target-pill ${extraCls}`.trim(), text) as HTMLButtonElement;
    b.type = 'button';
    b.title = title;
    b.addEventListener('click', (ev) => { ev.stopPropagation(); onClick(); });
    return b;
  };

  menu.appendChild(el('div', 'ctx-row-label', 'Connector'));
  const connRow = el('div', 'ctx-target-pills');
  for (const [val, label] of [['straight', 'Straight'], ['curved', 'Curved'], ['elbow', 'Elbow']] as const) {
    const b = pill(label, `${label} routing`, () => commitPatch('Change Arrow Style', { connector: val }));
    b.dataset['connector'] = val;
    connectorBtns.push({ val, btn: b });
    connRow.appendChild(b);
  }
  menu.appendChild(connRow);

  menu.appendChild(el('div', 'ctx-row-label', 'Line'));
  const lineRow = el('div', 'ctx-target-pills');
  for (const [val, label] of [['solid', 'Solid'], ['dashed', 'Dashed'], ['dotted', 'Dotted']] as const) {
    const b = pill(label, `${label} stroke`, () => commitPatch('Change Arrow Line', { lineStyle: val }));
    b.dataset['line'] = val;
    lineBtns.push({ val, btn: b });
    lineRow.appendChild(b);
  }
  menu.appendChild(lineRow);

  menu.appendChild(el('div', 'ctx-row-label', 'Start Head'));
  const startRow = el('div', 'ctx-target-pills');
  for (const h of HEAD_GLYPHS) {
    const b = pill(h.label, `Start: ${h.title}`, () => commitPatch('Change Arrowhead', { startArrow: h.kind }), 'ctx-head-pill');
    b.dataset['startHead'] = h.kind;
    startBtns.push({ val: h.kind, btn: b });
    startRow.appendChild(b);
  }
  menu.appendChild(startRow);

  menu.appendChild(el('div', 'ctx-row-label', 'End Head'));
  const endRow = el('div', 'ctx-target-pills');
  for (const h of HEAD_GLYPHS) {
    const b = pill(h.label, `End: ${h.title}`, () => commitPatch('Change Arrowhead', { endArrow: h.kind }), 'ctx-head-pill');
    b.dataset['endHead'] = h.kind;
    endBtns.push({ val: h.kind, btn: b });
    endRow.appendChild(b);
  }
  menu.appendChild(endRow);

  menu.appendChild(el('div', 'ctx-row-label', 'Stroke Width'));
  const wRow = el('div', 'ctx-target-pills');
  for (const w of [1.5, 2.5, 4, 6]) {
    const b = pill(`${w}`, `Width ${w}px`, () => commitPatch('Change Arrow Width', { width: w }));
    b.dataset['width'] = String(w);
    widthBtns.push({ val: w, btn: b });
    wRow.appendChild(b);
  }
  menu.appendChild(wRow);

  menu.appendChild(el('div', 'menu-sep'));

  const swatchRow = el('div', 'ctx-color-row');
  for (const hex of PALETTE_SWATCHES) {
    const sw = el('button', 'ctx-swatch') as HTMLButtonElement;
    sw.type = 'button';
    sw.style.background = hex;
    sw.title = hex;
    sw.dataset['swatch'] = hex;
    sw.addEventListener('click', (ev) => {
      ev.stopPropagation();
      wheelHandle.setColor(hex);
      pickerInput.value = hex;
      commitColor(hex, false);
    });
    swatchRow.appendChild(sw);
  }
  menu.appendChild(swatchRow);

  const recentRow = el('div', 'ctx-color-row');
  function renderRecentRow(): void {
    recentRow.replaceChildren();
    const recent = loadRecentColors();
    if (!recent.length) {
      recentRow.hidden = true;
      return;
    }
    recentRow.hidden = false;
    recentRow.append(
      el('span', 'ctx-label', 'Recent'),
      ...recent.map((c) => {
        const sw = el('button', 'ctx-swatch') as HTMLButtonElement;
        sw.type = 'button';
        sw.style.background = c;
        sw.title = c;
        sw.addEventListener('click', (ev) => {
          ev.stopPropagation();
          wheelHandle.setColor(c);
          pickerInput.value = c;
          commitColor(c, true);
        });
        return sw;
      }),
    );
  }
  renderRecentRow();
  menu.appendChild(recentRow);

  const toolsRow = el('div', 'ctx-color-tools');
  const pickerInput = el('input', 'ctx-color') as HTMLInputElement;
  pickerInput.type = 'color';
  pickerInput.value = currentHex();
  pickerInput.title = 'Custom color';
  pickerInput.addEventListener('input', () => {
    wheelHandle.setColor(pickerInput.value);
    previewColor(pickerInput.value);
  });
  pickerInput.addEventListener('change', () => {
    wheelHandle.setColor(pickerInput.value);
    commitColor(pickerInput.value, false);
  });
  const resetBtn = el('button', 'ctx-reset', 'Reset') as HTMLButtonElement;
  resetBtn.type = 'button';
  resetBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    resetColor();
  });
  toolsRow.append(pickerInput, resetBtn);
  menu.appendChild(toolsRow);

  menu.appendChild(el('div', 'menu-sep'));

  const addAction = (label: string, run: () => void, cls = ''): HTMLButtonElement => {
    const b = el('button', `menu-item ${cls}`.trim(), label) as HTMLButtonElement;
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.addEventListener('click', (ev) => { ev.stopPropagation(); close(); run(); });
    menu.appendChild(b);
    return b;
  };

  addAction('Edit Label', () => opts.onEditLabel(currentArrow()));
  addAction('Reverse Direction', () => {
    const cur = cloneArrow(currentArrow());
    commitPatch('Reverse Arrow', {
      from: cur.to,
      to: cur.from,
      startArrow: cur.endArrow ?? 'triangle',
      endArrow: cur.startArrow ?? 'none',
      waypoints: cur.waypoints ? [...cur.waypoints].reverse() : undefined,
    });
  });
  clearBendsBtn = addAction('Clear Bends', () => {
    commitPatch('Clear Arrow Bends', { waypoints: undefined, labelOffset: undefined });
  });
  addAction('Delete Arrow', () => {
    if (hasPreview) {
      store.updateArrow(arrowId, { color: previewColorBefore }, false);
      hasPreview = false;
      previewColorBefore = undefined;
    }
    history.push('Delete Arrow');
    store.removeArrow(arrowId);
    opts.onDeleted(arrowId);
    opts.onRefresh(false);
  }, 'danger');

  function syncStates(): void {
    const cur = currentArrow();
    const conn = cur.connector ?? 'straight';
    const line = cur.lineStyle ?? 'solid';
    const sh = cur.startArrow ?? 'none';
    const eh = cur.endArrow ?? 'triangle';
    const w = cur.width ?? 2.5;
    for (const x of connectorBtns) x.btn.setAttribute('aria-pressed', String(x.val === conn));
    for (const x of lineBtns) x.btn.setAttribute('aria-pressed', String(x.val === line));
    for (const x of startBtns) x.btn.setAttribute('aria-pressed', String(x.val === sh));
    for (const x of endBtns) x.btn.setAttribute('aria-pressed', String(x.val === eh));
    for (const x of widthBtns) x.btn.setAttribute('aria-pressed', String(Math.abs(x.val - w) < 0.1));
    clearBendsBtn.disabled = !cur.waypoints?.length && !cur.labelOffset;
  }
  syncStates();

  const wheelHandle = createColorWheelPanel({
    initialHex: currentHex(),
    onPreview: (hex) => {
      pickerInput.value = hex;
      previewColor(hex);
    },
    onCommit: (hex) => {
      pickerInput.value = hex;
      commitColor(hex, false);
    },
  });
  wheelHandle.element.style.position = 'fixed';
  wheelHandle.element.style.zIndex = '95';

  document.body.append(menu, wheelHandle.element);

  const mr = menu.getBoundingClientRect();
  const wr = wheelHandle.element.getBoundingClientRect();
  const mx = Math.max(6, Math.min(opts.clientX, window.innerWidth - mr.width - 6));
  const my = Math.max(6, Math.min(opts.clientY, window.innerHeight - mr.height - 6));
  menu.style.left = `${mx}px`;
  menu.style.top = `${my}px`;

  const gap = 10;
  const rightX = mx + mr.width + gap;
  const leftX = mx - wr.width - gap;
  const wx = rightX + wr.width <= window.innerWidth - 6
    ? rightX
    : leftX >= 6
      ? leftX
      : Math.max(6, window.innerWidth - wr.width - 6);
  const wy = Math.max(6, Math.min(my + 16, window.innerHeight - wr.height - 6));
  wheelHandle.element.style.left = `${wx}px`;
  wheelHandle.element.style.top = `${wy}px`;

  const inside = (node: EventTarget | null): boolean => {
    const n = node as Node | null;
    return Boolean(n && (menu.contains(n) || wheelHandle.element.contains(n)));
  };

  let closed = false;
  const onDown = (e: PointerEvent): void => {
    if (!inside(e.target)) close();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  const onWheel = (e: WheelEvent): void => {
    if (!inside(e.target)) close();
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (hasPreview) {
      store.updateArrow(arrowId, { color: previewColorBefore }, true);
      hasPreview = false;
      previewColorBefore = undefined;
      opts.onRefresh(false);
    }
    menu.remove();
    wheelHandle.destroy();
    window.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('wheel', onWheel, true);
    if (activeArrowMenuClose === close) activeArrowMenuClose = null;
  };

  activeArrowMenuClose = close;
  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('wheel', onWheel, true);
}
