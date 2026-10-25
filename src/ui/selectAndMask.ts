import type { History } from '../core/history';
import { refineMask, type RefineSettings } from '../core/matting';
import type { Store } from '../core/store';
import { button, checkbox, chipRow, el, slider } from './controls';

type Output = 'selection' | 'mask' | 'layer';

/** Remembered between openings, as Photoshop's dialog remembers its last values. */
const last: RefineSettings & { output: Output } = {
  radius: 6, smartRadius: true, smooth: 1, feather: 0, contrast: 0, output: 'selection',
};

/**
 * Select › Select and Mask…: refine the selection's edge against the picture,
 * live, then send it to the selection, the active layer's mask, or a new
 * masked layer. One step of history whichever it is; Cancel leaves nothing.
 */
export function openSelectAndMask(
  store: Store,
  history: History,
  composite: () => HTMLCanvasElement,
  redraw: () => void,
  done: (text: string) => void,
): void {
  const original = store.selection.mask;
  if (!original) {
    done(store.selection.tiled ? 'Select and Mask is not available yet on documents above 16384 px.' : 'Select something first.');
    return;
  }
  const guide = composite();
  const s = { ...last };
  let timer: number | null = null;

  const preview = (): void => {
    if (timer !== null) clearTimeout(timer);
    // Refining is a guided filter over the edge band: worth a beat of debounce.
    timer = window.setTimeout(() => {
      timer = null;
      store.selection.restore(refineMask(original, guide, store.doc, s));
      redraw();
    }, 120);
  };

  const overlay = el('div', 'modal-overlay');
  const card = el('div', 'modal-card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'Select and Mask');
  const body = el('div', 'stack');
  body.append(
    el('p', 'sign', 'Edge Detection'),
    slider({ label: 'Radius', min: 0, max: 40, value: s.radius, unit: ' px', onInput: (n) => { s.radius = n; preview(); } }),
    checkbox('Smart Radius', s.smartRadius, (v) => { s.smartRadius = v; preview(); }),
    el('p', 'sign', 'Global Refinements'),
    slider({ label: 'Smooth', min: 0, max: 12, value: s.smooth, unit: ' px', onInput: (n) => { s.smooth = n; preview(); } }),
    slider({ label: 'Feather', min: 0, max: 40, step: 0.5, value: s.feather, unit: ' px', onInput: (n) => { s.feather = n; preview(); } }),
    slider({ label: 'Contrast', min: -100, max: 100, value: s.contrast, unit: '%', onInput: (n) => { s.contrast = n; preview(); } }),
    chipRow<Output>('Output To', [
      { label: 'Selection', value: 'selection' },
      { label: 'Layer Mask', value: 'mask' },
      { label: 'New Layer with Mask', value: 'layer' },
    ], (v) => v === s.output, (v) => {
      s.output = v;
      for (const b of card.querySelectorAll<HTMLButtonElement>('.chips button')) {
        b.setAttribute('aria-pressed', b.textContent === { selection: 'Selection', mask: 'Layer Mask', layer: 'New Layer with Mask' }[v] ? 'true' : 'false');
      }
    }),
  );

  const close = (): void => {
    if (timer !== null) clearTimeout(timer);
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const cancel = (): void => {
    close();
    store.selection.restore(original);
    redraw();
  };
  const ok = (): void => {
    close();
    Object.assign(last, s);
    const refined = refineMask(original, guide, store.doc, s);
    // The step recorded holds the selection as it was before the dialog.
    store.selection.restore(original);
    history.push();
    store.selection.restore(refined);
    const l = store.activeLayer();
    if (s.output !== 'selection' && l) {
      if (s.output === 'layer') store.duplicateActive();
      const target = store.activeLayer();
      if (target) store.selectionToMask(target);
      store.clearSelection();
    }
    store.emit();
    redraw();
    done(s.output === 'selection' ? 'Selection refined.' : s.output === 'mask' ? 'Refined into the layer mask.' : 'Refined onto a new masked layer.');
  };
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cancel(); }
    else if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); ok(); }
  };
  document.addEventListener('keydown', onKey, true);

  const actions = el('div', 'modal-actions');
  actions.append(button('Cancel', cancel, 'chip'), button('OK', ok, 'chip accent'));
  card.append(el('h2', 'modal-title', 'Select and Mask'), body, actions);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
  preview();
}
