import { arrowColor, cloneArrow } from '../core/arrows';
import { readableOn } from '../core/diagramShapes';
import type { ArrowHead, ArrowLineStyle, ConnectorStyle } from '../core/types';
import { createColorWheelPanel, loadRecentColors, normHex, PALETTE_SWATCHES, pushRecentColor } from '../ui/colorWheelPanel';
import { el } from '../ui/controls';
import { closePopups } from '../ui/popMenu';
import type { ArrowItem, Pt, TextItem, VItem } from './model';

export type VectorColorTarget = 'fill' | 'stroke' | 'text' | 'default';

const AUTO_CONTRAST_TEXT = new Set(['#1e293b', '#ffffff', '#000000']);

const HEAD_GLYPHS: { kind: ArrowHead; label: string; title: string }[] = [
  { kind: 'none', label: '—', title: 'None' },
  { kind: 'triangle', label: '▶', title: 'Triangle' },
  { kind: 'open', label: '›', title: 'Open' },
  { kind: 'diamond', label: '◆', title: 'Diamond' },
  { kind: 'circle', label: '●', title: 'Circle' },
];

let activeCanvasMenuClose: (() => void) | null = null;
let activeArrowMenuClose: (() => void) | null = null;

export function closeVectorCanvasContextMenu(): void {
  activeCanvasMenuClose?.();
}

export function closeVectorArrowContextMenu(): void {
  activeArrowMenuClose?.();
}

export interface VectorCanvasContextMenuOptions {
  clientX: number;
  clientY: number;
  docPoint: Pt;
  target: VItem | null;
  canRaise: boolean;
  canLower: boolean;
  defaultColor: string;
  freeTransformStretch: boolean;
  getItem: (id: string) => VItem | null;
  onPreviewItem: (next: VItem) => void;
  onCommitItem: (orig: VItem, next: VItem, label: string) => void;
  onDefaultColor: (hex: string) => void;
  onToggleStretch: () => void;
  onEditText: (it: TextItem) => void;
  onDuplicate: () => void;
  onArrange: (where: 'forward' | 'backward') => void;
  onDelete: () => void;
  onInsertText: (p: Pt) => void;
  onInsertArrow: (p: Pt) => void;
  onInsertShape: (clientX: number, clientY: number, p: Pt) => void;
}

function colorTargetsOf(it: VItem | null): VectorColorTarget[] {
  if (!it) return ['default'];
  if (it.kind === 'text') return it.shape ? ['fill', 'stroke', 'text'] : ['text'];
  if (it.kind === 'line') return ['stroke'];
  if (it.kind === 'rect' || it.kind === 'ellipse' || it.kind === 'path') return ['fill', 'stroke'];
  return ['default'];
}

function applyItemColor(it: VItem, target: VectorColorTarget, hex: string): VItem {
  if (it.kind === 'text') {
    if (it.shape && target === 'fill') {
      const curInk = (it.fill ?? '#1e293b').toLowerCase();
      const autoInk = AUTO_CONTRAST_TEXT.has(curInk) ? readableOn(hex) : it.fill;
      return { ...it, fill: autoInk, shape: { ...it.shape, fill: hex } };
    }
    if (it.shape && target === 'stroke') {
      return { ...it, shape: { ...it.shape, stroke: hex } };
    }
    return { ...it, fill: hex };
  }
  if (target === 'stroke') return { ...it, stroke: hex };
  return { ...it, fill: hex };
}

function placeMenuAndWheel(
  menu: HTMLElement,
  wheelEl: HTMLElement,
  clientX: number,
  clientY: number,
): void {
  const mr = menu.getBoundingClientRect();
  const wr = wheelEl.getBoundingClientRect();
  const mx = Math.max(6, Math.min(clientX, window.innerWidth - mr.width - 6));
  const my = Math.max(6, Math.min(clientY, window.innerHeight - mr.height - 6));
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
  wheelEl.style.left = `${wx}px`;
  wheelEl.style.top = `${wy}px`;
}

/**
 * Right-click menu for vector items or the empty artboard, paired with
 * the companion ColorWheelPanel (live preview + 1-step undo).
 */
export function openVectorCanvasContextMenu(opts: VectorCanvasContextMenuOptions): void {
  closePopups();
  closeVectorArrowContextMenu();
  closeVectorCanvasContextMenu();

  const item = opts.target;
  const targets = colorTargetsOf(item);
  let target: VectorColorTarget = targets[0]!;
  let previewOrig: VItem | null = null;

  const currentItem = (): VItem | null => (item ? opts.getItem(item.id) : null);

  const currentHexForTarget = (): string => {
    if (target === 'default' || !item) return normHex(opts.defaultColor) ?? '#4f7df3';
    const cur = currentItem() ?? item;
    if (cur.kind === 'text') {
      if (target === 'fill' && cur.shape) return normHex(cur.shape.fill) ?? '#ffffff';
      if (target === 'stroke' && cur.shape) return normHex(cur.shape.stroke) ?? '#4f7df3';
      return normHex(cur.fill ?? '') ?? '#1e293b';
    }
    if (target === 'stroke') return normHex(cur.stroke ?? '') ?? '#000000';
    return normHex(cur.fill ?? '') ?? '#ffffff';
  };

  const previewColor = (hex: string): void => {
    const cur = currentItem();
    if (!cur || target === 'default') {
      opts.onDefaultColor(hex);
      return;
    }
    if (!previewOrig) previewOrig = cur;
    opts.onPreviewItem(applyItemColor(previewOrig, target, hex));
  };

  const commitColor = (hex: string, closeAfter: boolean): void => {
    const clean = normHex(hex) ?? hex;
    const cur = currentItem();
    if (!cur || target === 'default') {
      previewOrig = null;
      opts.onDefaultColor(clean);
      pushRecentColor(clean);
      if (closeAfter) close();
      else renderRecentRow();
      return;
    }
    const base = previewOrig ?? cur;
    previewOrig = null;
    const label = target === 'fill'
      ? (base.kind === 'text' && base.shape ? 'Recolor Shape' : 'Recolor Fill')
      : target === 'stroke'
        ? (base.kind === 'text' && base.shape ? 'Recolor Border' : 'Recolor Stroke')
        : 'Recolor Text';
    opts.onCommitItem(base, applyItemColor(base, target, clean), label);
    pushRecentColor(clean);
    if (closeAfter) close();
    else renderRecentRow();
  };

  const resetColor = (): void => {
    const def = target === 'fill' ? '#ffffff' : target === 'stroke' ? '#4f7df3' : '#1e293b';
    wheelHandle.setColor(def);
    pickerInput.value = def;
    commitColor(def, true);
  };

  const menu = el('div', 'menu-pop ctx-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', item ? item.name : 'Canvas');
  menu.style.position = 'fixed';
  menu.style.zIndex = '95';

  const act = (fn: () => void) => (ev: MouseEvent): void => {
    ev.stopPropagation();
    close();
    fn();
  };

  const addAction = (label: string, fn: () => void, disabled = false): void => {
    const row = el('button', 'menu-row') as HTMLButtonElement;
    row.type = 'button';
    row.setAttribute('role', 'menuitem');
    row.disabled = disabled;
    row.appendChild(el('span', 'menu-label', label));
    row.addEventListener('click', act(fn));
    menu.appendChild(row);
  };

  if (item) {
    if (item.kind === 'text') {
      addAction('Edit Text', () => opts.onEditText(item));
      addAction(
        opts.freeTransformStretch ? '✓ Free transform stretch' : 'Free transform stretch',
        () => opts.onToggleStretch(),
      );
    }
    addAction('Duplicate', opts.onDuplicate);
    addAction('Bring Forward', () => opts.onArrange('forward'), !opts.canRaise);
    addAction('Send Backward', () => opts.onArrange('backward'), !opts.canLower);
    addAction('Delete', opts.onDelete);
  } else {
    addAction('Insert Text', () => opts.onInsertText(opts.docPoint));
    addAction('Insert Arrow', () => opts.onInsertArrow(opts.docPoint));
    addAction('Insert Shape…', () => opts.onInsertShape(opts.clientX, opts.clientY, opts.docPoint));
  }

  menu.appendChild(el('div', 'menu-sep'));

  if (targets.length > 1) {
    const targetRow = el('div', 'ctx-target-pills');
    targetRow.setAttribute('role', 'group');
    targetRow.setAttribute('aria-label', 'Color target');
    const labels: Record<VectorColorTarget, string> = {
      fill: 'Fill',
      stroke: item?.kind === 'text' && item.shape ? 'Border' : 'Stroke',
      text: 'Text',
      default: 'Color',
    };
    const syncPills = (): void => {
      for (const ch of Array.from(targetRow.children)) {
        const b = ch as HTMLButtonElement;
        b.setAttribute('aria-pressed', b.dataset['target'] === target ? 'true' : 'false');
      }
    };
    for (const k of targets) {
      const b = el('button', 'ctx-target-pill', labels[k]) as HTMLButtonElement;
      b.type = 'button';
      b.dataset['target'] = k;
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (previewOrig) {
          opts.onPreviewItem(previewOrig);
          previewOrig = null;
        }
        target = k;
        syncPills();
        const hex = currentHexForTarget();
        wheelHandle.setColor(hex);
        pickerInput.value = hex;
      });
      targetRow.appendChild(b);
    }
    syncPills();
    menu.appendChild(targetRow);
  }

  const paletteRow = el('div', 'ctx-color-row');
  paletteRow.appendChild(el('span', 'ctx-label', item ? 'Color' : 'Stroke'));
  for (const c of PALETTE_SWATCHES) {
    const sw = el('button', 'ctx-swatch') as HTMLButtonElement;
    sw.type = 'button';
    sw.style.background = c;
    sw.title = c;
    sw.setAttribute('aria-label', `Color ${c}`);
    sw.addEventListener('click', (ev) => {
      ev.stopPropagation();
      wheelHandle.setColor(c);
      pickerInput.value = c;
      commitColor(c, true);
    });
    paletteRow.appendChild(sw);
  }
  menu.appendChild(paletteRow);

  const recentRow = el('div', 'ctx-color-row');
  function renderRecentRow(): void {
    const recent = loadRecentColors();
    if (!recent.length) {
      recentRow.hidden = true;
      recentRow.replaceChildren();
      return;
    }
    recentRow.hidden = false;
    recentRow.replaceChildren(
      el('span', 'ctx-label', 'Recent'),
      ...recent.map((c) => {
        const sw = el('button', 'ctx-swatch') as HTMLButtonElement;
        sw.type = 'button';
        sw.style.background = c;
        sw.title = c;
        sw.setAttribute('aria-label', `Recent color ${c}`);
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
  pickerInput.value = currentHexForTarget();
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

  const wheelHandle = createColorWheelPanel({
    initialHex: currentHexForTarget(),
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
  placeMenuAndWheel(menu, wheelHandle.element, opts.clientX, opts.clientY);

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
    if (previewOrig) {
      opts.onPreviewItem(previewOrig);
      previewOrig = null;
    }
    menu.remove();
    wheelHandle.destroy();
    window.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('wheel', onWheel, true);
    if (activeCanvasMenuClose === close) activeCanvasMenuClose = null;
  };

  activeCanvasMenuClose = close;
  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('wheel', onWheel, true);
}

export interface VectorArrowContextMenuOptions {
  clientX: number;
  clientY: number;
  arrow: ArrowItem;
  getArrow: (id: string) => ArrowItem | null;
  onPreviewArrow: (next: ArrowItem) => void;
  onCommitArrow: (orig: ArrowItem, next: ArrowItem, label: string) => void;
  onEditLabel: (arrow: ArrowItem) => void;
  onDelete: (id: string) => void;
}

/**
 * Right-click menu for a vector connector arrow paired with the companion
 * ColorWheelPanel (routing style, line style, start/end arrowheads, width,
 * swatches/wheel with live preview + 1-step undo, label, reverse, clear bends, delete).
 */
export function openVectorArrowContextMenu(opts: VectorArrowContextMenuOptions): void {
  closePopups();
  closeVectorCanvasContextMenu();
  closeVectorArrowContextMenu();

  const arrowId = opts.arrow.id;
  const currentArrow = (): ArrowItem => opts.getArrow(arrowId) ?? opts.arrow;
  const currentHex = (): string => normHex(currentArrow().stroke ?? '') ?? '#2563eb';

  let previewOrig: ArrowItem | null = null;

  const commitPatch = (label: string, patch: Partial<ArrowItem>): void => {
    const cur = opts.getArrow(arrowId);
    if (!cur) return;
    const base = previewOrig ?? cur;
    previewOrig = null;
    opts.onCommitArrow(base, { ...base, ...patch }, label);
    syncStates();
  };

  const previewColor = (hex: string): void => {
    const cur = opts.getArrow(arrowId);
    if (!cur) return;
    if (!previewOrig) previewOrig = cur;
    opts.onPreviewArrow({ ...previewOrig, stroke: hex });
  };

  const commitColor = (hex: string, closeAfter: boolean): void => {
    const clean = normHex(hex) ?? hex;
    const cur = opts.getArrow(arrowId);
    if (!cur) return;
    const base = previewOrig ?? cur;
    previewOrig = null;
    opts.onCommitArrow(base, { ...base, stroke: clean }, 'Recolor Arrow');
    pushRecentColor(clean);
    if (closeAfter) close();
    else renderRecentRow();
  };

  const resetColor = (): void => {
    const def = arrowColor({ color: undefined });
    wheelHandle.setColor(def);
    pickerInput.value = def;
    commitColor(def, false);
  };

  const menu = el('div', 'menu-pop ctx-menu arrow-ctx-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Arrow options');
  menu.style.position = 'fixed';
  menu.style.zIndex = '95';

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
    const b = pill(`${w}`, `Width ${w}px`, () => commitPatch('Change Arrow Width', { strokeWidth: w }));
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
    const cur = currentArrow();
    const cloned = cloneArrow({
      id: cur.id,
      from: { ...(cur.to.anchor ? { anchor: cur.to.anchor } : {}), x: cur.to.x, y: cur.to.y },
      to: { ...(cur.from.anchor ? { anchor: cur.from.anchor } : {}), x: cur.from.x, y: cur.from.y },
      startArrow: cur.endArrow ?? 'triangle',
      endArrow: cur.startArrow ?? 'none',
      waypoints: cur.waypoints,
    });
    commitPatch('Reverse Arrow', {
      from: { ...cur.to },
      to: { ...cur.from },
      startArrow: cloned.startArrow,
      endArrow: cloned.endArrow,
      waypoints: cur.waypoints ? [...cur.waypoints].reverse() : undefined,
    });
  });
  clearBendsBtn = addAction('Clear Bends', () => {
    commitPatch('Clear Arrow Bends', { waypoints: undefined, labelOffset: undefined });
  });
  addAction('Delete Arrow', () => {
    if (previewOrig) {
      opts.onPreviewArrow(previewOrig);
      previewOrig = null;
    }
    opts.onDelete(arrowId);
  }, 'danger');

  function syncStates(): void {
    const cur = currentArrow();
    const conn = cur.connector ?? 'straight';
    const line = cur.lineStyle ?? 'solid';
    const sh = cur.startArrow ?? 'none';
    const eh = cur.endArrow ?? 'triangle';
    const w = cur.strokeWidth || 2;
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
  placeMenuAndWheel(menu, wheelHandle.element, opts.clientX, opts.clientY);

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
    if (previewOrig) {
      opts.onPreviewArrow(previewOrig);
      previewOrig = null;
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
