import { readableOn } from '../core/diagramShapes';
import type { History } from '../core/history';
import { isLocked } from '../core/layerTree';
import type { Store } from '../core/store';
import { rerenderTextLayer } from '../core/text';
import type { Layer, Point, TextData } from '../core/types';
import { createColorWheelPanel, loadRecentColors, normHex, PALETTE_SWATCHES, pushRecentColor } from './colorWheelPanel';
import { el } from './controls';
import { closePopups } from './popMenu';
import { closeArrowContextMenu } from './arrowContextMenu';
import { transformTool } from '../tools/transform';

export type ColorTarget = 'fill' | 'stroke' | 'text' | 'brush';

export interface CanvasContextMenuOptions {
  clientX: number;
  clientY: number;
  docPoint: Point;
  hitLayers: readonly Layer[];
  targetLayer: Layer | null;
  store: Store;
  history: History;
  brushColor: string;
  onBrushColor: (hex: string) => void;
  onRefresh: (fast?: boolean) => void;
  onEditText: (layer: Layer) => void;
  onInsertText: (p: Point) => void;
  onInsertShape: (clientX: number, clientY: number, p: Point) => void;
  onSelectLayer: (layer: Layer) => void;
  onRunCommand: (id: string) => void;
}

const AUTO_CONTRAST_TEXT = new Set(['#1e293b', '#ffffff', '#000000']);

function cloneText(t: TextData): TextData {
  return {
    ...t,
    ...(t.runs ? { runs: t.runs.map((r) => ({ ...r })) } : {}),
    ...(t.shape ? { shape: { ...t.shape } } : {}),
  };
}

let activeMenuClose: (() => void) | null = null;

export function closeCanvasContextMenu(): void {
  activeMenuClose?.();
}

/**
 * Right-click canvas menu paired with R-node's companion `ColorWheelPanel`
 * (without custom topics). Supports recoloring shape fill/border/text, plain
 * text, or active brush color with live wheel preview and 1-step undo.
 */
export function openCanvasContextMenu(opts: CanvasContextMenuOptions): void {
  closePopups();
  closeArrowContextMenu();
  closeCanvasContextMenu();

  const { store, history, targetLayer, hitLayers, docPoint } = opts;
  const hasShape = Boolean(targetLayer?.text?.shape);
  const hasText = Boolean(targetLayer?.text);
  let target: ColorTarget = hasShape ? 'fill' : hasText ? 'text' : 'brush';

  const currentHexForTarget = (): string => {
    if (target === 'brush') return normHex(opts.brushColor) ?? '#4f7df3';
    const t = targetLayer?.text;
    if (!t) return normHex(opts.brushColor) ?? '#4f7df3';
    if (target === 'fill' && t.shape) return normHex(t.shape.fill) ?? '#ffffff';
    if (target === 'stroke' && t.shape) return normHex(t.shape.stroke) ?? '#4f7df3';
    return normHex(t.color) ?? '#1e293b';
  };

  let previewSnapshot: { layerId: number; text: TextData } | null = null;

  const applyTextColor = (layer: Layer, kind: ColorTarget, hex: string): void => {
    if (!layer.text) return;
    const prev = layer.text;
    let next: TextData;
    if (kind === 'fill' && prev.shape) {
      const autoInk = AUTO_CONTRAST_TEXT.has(prev.color.toLowerCase()) ? readableOn(hex) : prev.color;
      next = { ...cloneText(prev), color: autoInk, shape: { ...prev.shape, fill: hex } };
    } else if (kind === 'stroke' && prev.shape) {
      next = { ...cloneText(prev), shape: { ...prev.shape, stroke: hex } };
    } else {
      next = { ...cloneText(prev), color: hex };
    }
    rerenderTextLayer(store, layer, next);
  };

  const targetLocked = targetLayer ? (isLocked(store.doc, targetLayer, 'all') || isLocked(store.doc, targetLayer, 'pixels')) : false;

  const previewColor = (hex: string): void => {
    if (target === 'brush' || !targetLayer?.text) {
      opts.onBrushColor(hex);
      return;
    }
    if (targetLocked) return;
    if (!previewSnapshot) {
      previewSnapshot = { layerId: targetLayer.id, text: cloneText(targetLayer.text) };
    }
    applyTextColor(targetLayer, target, hex);
    opts.onRefresh(true);
  };

  const commitColor = (hex: string, closeAfter: boolean): void => {
    const clean = normHex(hex) ?? hex;
    if (target === 'brush' || !targetLayer?.text) {
      previewSnapshot = null;
      opts.onBrushColor(clean);
      pushRecentColor(clean);
      if (closeAfter) close();
      else renderRecentRow();
      return;
    }
    if (targetLocked) {
      if (closeAfter) close();
      return;
    }
    if (previewSnapshot && previewSnapshot.layerId === targetLayer.id) {
      rerenderTextLayer(store, targetLayer, previewSnapshot.text);
      previewSnapshot = null;
    }
    const label = target === 'fill' ? 'Recolor Shape' : target === 'stroke' ? 'Recolor Border' : 'Recolor Text';
    history.push(label);
    applyTextColor(targetLayer, target, clean);
    store.emit();
    opts.onRefresh(false);
    pushRecentColor(clean);
    if (closeAfter) close();
    else renderRecentRow();
  };

  const resetColor = (): void => {
    const def = target === 'fill' ? '#ffffff' : target === 'stroke' ? '#4f7df3' : '#1e293b';
    wheelHandle.setColor(def);
    commitColor(def, true);
  };

  const menu = el('div', 'menu-pop ctx-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', targetLayer ? targetLayer.name : 'Canvas');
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

  if (targetLayer) {
    if (hasText) {
      addAction('Edit Text', () => opts.onEditText(targetLayer));
      addAction(
        transformTool.freeTransformStretch ? '✓ Free transform stretch' : 'Free transform stretch',
        () => { transformTool.freeTransformStretch = !transformTool.freeTransformStretch; },
      );
    }
    addAction('Duplicate Layer', () => {
      store.select(targetLayer.id);
      opts.onRunCommand('layer.duplicate');
    });
    const idx = store.layers.indexOf(targetLayer);
    addAction('Bring Forward', () => {
      store.select(targetLayer.id);
      opts.onRunCommand('layer.arrange.bringForward');
    }, idx < 0 || idx >= store.layers.length - 1);
    addAction('Send Backward', () => {
      store.select(targetLayer.id);
      opts.onRunCommand('layer.arrange.sendBackward');
    }, idx <= 0);
    addAction('Delete Layer', () => {
      store.select(targetLayer.id);
      opts.onRunCommand('layer.delete');
    }, store.layers.length <= 1 && !hasText);
  } else {
    addAction('Insert Text', () => opts.onInsertText(docPoint));
    addAction('Insert Shape…', () => opts.onInsertShape(opts.clientX, opts.clientY, docPoint));
  }

  menu.appendChild(el('div', 'menu-sep'));

  if (hasShape) {
    const targetRow = el('div', 'ctx-target-pills');
    targetRow.setAttribute('role', 'group');
    targetRow.setAttribute('aria-label', 'Color target');
    const syncPills = (): void => {
      for (const ch of Array.from(targetRow.children)) {
        const b = ch as HTMLButtonElement;
        b.setAttribute('aria-pressed', b.dataset['target'] === target ? 'true' : 'false');
      }
    };
    for (const [k, label] of [['fill', 'Fill'], ['stroke', 'Border'], ['text', 'Text']] as const) {
      const b = el('button', 'ctx-target-pill', label) as HTMLButtonElement;
      b.type = 'button';
      b.dataset['target'] = k;
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (previewSnapshot && targetLayer && previewSnapshot.layerId === targetLayer.id) {
          rerenderTextLayer(store, targetLayer, previewSnapshot.text);
          previewSnapshot = null;
          opts.onRefresh(false);
        }
        target = k;
        syncPills();
        wheelHandle.setColor(currentHexForTarget());
        pickerInput.value = currentHexForTarget();
      });
      targetRow.appendChild(b);
    }
    syncPills();
    menu.appendChild(targetRow);
  }

  const paletteRow = el('div', 'ctx-color-row');
  paletteRow.appendChild(el('span', 'ctx-label', hasShape || hasText ? 'Color' : 'Brush'));
  for (const c of PALETTE_SWATCHES) {
    const sw = el('button', 'ctx-swatch') as HTMLButtonElement;
    sw.type = 'button';
    sw.style.background = c;
    sw.title = c;
    sw.setAttribute('aria-label', `Color ${c}`);
    sw.addEventListener('click', (ev) => {
      ev.stopPropagation();
      wheelHandle.setColor(c);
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

  if (hitLayers.length > 1) {
    menu.appendChild(el('div', 'menu-sep'));
    const hdr = el('div', 'ctx-subhead', 'Layers here');
    menu.appendChild(hdr);
    for (const l of hitLayers) {
      const prefix = l === targetLayer ? '✓ ' : '';
      addAction(`${prefix}${l.name}`, () => opts.onSelectLayer(l));
    }
  }

  const wheelHandle = createColorWheelPanel({
    initialHex: currentHexForTarget(),
    onPreview: (hex) => {
      pickerInput.value = hex;
      previewColor(hex);
    },
    onCommit: (hex) => {
      pickerInput.value = hex;
      commitColor(hex, false); // keep menu open so harmonies can be explored
    },
  });
  wheelHandle.element.style.position = 'fixed';
  wheelHandle.element.style.zIndex = '95';

  document.body.append(menu, wheelHandle.element);

  // Measure and clamp menu, then place ColorWheelPanel beside it (flipped left near right edge).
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
    if (previewSnapshot && targetLayer && previewSnapshot.layerId === targetLayer.id) {
      rerenderTextLayer(store, targetLayer, previewSnapshot.text);
      previewSnapshot = null;
      opts.onRefresh(false);
    }
    menu.remove();
    wheelHandle.destroy();
    window.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('wheel', onWheel, true);
    if (activeMenuClose === close) activeMenuClose = null;
  };

  activeMenuClose = close;
  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('wheel', onWheel, true);
}
