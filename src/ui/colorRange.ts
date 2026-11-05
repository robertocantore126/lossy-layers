import { ctx2d } from '../core/canvas';
import { colorRangeMask } from '../core/colorRange';
import type { History } from '../core/history';
import type { Store } from '../core/store';
import { button, el, slider } from './controls';

/**
 * Select › Color Range…: pick a colour, say how far from it the selection may
 * reach, and watch the marching ants follow the slider. Cancel puts back the
 * selection the dialog found; OK is one step of history either way.
 *
 * The sample is the composite rather than the active layer, because that is
 * the picture the user is looking at: a colour that only exists once three
 * layers are blended is exactly the one Color Range is for.
 */

/** Photoshop's default fuzziness, and the colour last sampled between openings. */
const last = { hex: '', fuzziness: 40 };

function hexOf(rgba: Uint8ClampedArray): string {
  return `#${[rgba[0]!, rgba[1]!, rgba[2]!].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

export function openColorRange(
  store: Store,
  history: History,
  composite: () => HTMLCanvasElement,
  redraw: () => void,
  done: (text: string) => void,
): void {
  const doc = store.doc;
  // The mask is built from a canvas of the whole picture; above this size the
  // composite is tiles, and Color Range has no tiled road yet.
  if (Math.max(doc.width, doc.height) > 16384) {
    done('Color Range is not available above 16384 px yet.');
    return;
  }
  const source = composite();
  const original = store.selection.snapshot();
  const revision = store.revision(), historyVersion = history.version;
  const centre = ctx2d(source).getImageData(
    Math.min(doc.width - 1, Math.floor(doc.width / 2)),
    Math.min(doc.height - 1, Math.floor(doc.height / 2)),
    1, 1,
  ).data;
  let hex = last.hex || hexOf(centre);
  let fuzziness = last.fuzziness;
  let frame: number | null = null, closed = false;
  const current = (): boolean => store.doc === doc && store.revision() === revision && history.version === historyVersion;

  const overlay = el('div', 'modal-overlay');
  const card = el('div', 'modal-card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'Color Range');
  const body = el('div', 'stack');

  const sample = el('canvas', 'cr-sample');
  const k = Math.min(1, 280 / doc.width, 180 / doc.height);
  sample.width = Math.max(1, Math.round(doc.width * k));
  sample.height = Math.max(1, Math.round(doc.height * k));
  sample.title = 'Click the picture to sample a colour';
  ctx2d(sample).drawImage(source, 0, 0, sample.width, sample.height);

  const picker = el('input', 'colorpick');
  picker.type = 'color';
  picker.setAttribute('aria-label', 'Sampled colour');
  picker.value = hex;
  const readout = el('span', 'mono cr-hex');
  readout.textContent = hex.toUpperCase();
  const colourRow = el('div', 'field cr-row');
  colourRow.append(el('span', 'sign', 'Sampled colour'), picker, readout);

  const note = el('p', 'hint');

  // The mask is computed here and now, so it cannot land stale: the dialog is
  // modal, and a closed one is the only reason to skip the work.
  const apply = (): void => {
    if (closed) return;
    const { mask, coverage } = colorRangeMask(source, hex, fuzziness, doc);
    store.selection.restore(mask);
    note.textContent = coverage <= 0.0005
      ? 'Nothing falls inside this fuzziness: raise it, or sample another colour.'
      : `Covers ${coverage < 0.015 ? (coverage * 100).toFixed(2) : Math.round(coverage * 100)}% of the picture.`;
    redraw();
  };
  // A timer, not a frame callback: a dialog is often open while the window
  // is in the background, where frames stop and the preview would freeze.
  const schedule = (): void => {
    if (frame !== null) clearTimeout(frame);
    frame = window.setTimeout(() => { frame = null; apply(); }, 40);
  };
  const setHex = (v: string): void => {
    if (!/^#[0-9a-f]{6}$/i.test(v)) return;
    hex = v.toLowerCase();
    picker.value = hex;
    readout.textContent = hex.toUpperCase();
    schedule();
  };

  picker.addEventListener('input', () => setHex(picker.value));
  sample.addEventListener('pointerdown', (ev) => {
    const r = sample.getBoundingClientRect();
    const x = Math.min(sample.width - 1, Math.max(0, Math.floor(((ev.clientX - r.left) / Math.max(1, r.width)) * sample.width)));
    const y = Math.min(sample.height - 1, Math.max(0, Math.floor(((ev.clientY - r.top) / Math.max(1, r.height)) * sample.height)));
    setHex(hexOf(ctx2d(sample).getImageData(x, y, 1, 1).data));
  });

  body.append(
    sample,
    colourRow,
    slider({ label: 'Fuzziness', min: 0, max: 200, value: fuzziness, onInput: (n) => { fuzziness = n; schedule(); } }),
    note,
  );

  const close = (): void => {
    closed = true;
    if (frame !== null) clearTimeout(frame);
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const cancel = (): void => {
    close();
    if (current()) store.selection.restore(original);
    redraw();
  };
  const ok = (): void => {
    close();
    last.hex = hex;
    last.fuzziness = fuzziness;
    if (!current()) { store.selection.restore(original); redraw(); return; }
    const { mask } = colorRangeMask(source, hex, fuzziness, doc);
    // The step recorded holds the selection as it was before the dialog.
    store.selection.restore(original);
    history.push();
    store.selection.restore(mask);
    store.emit('selection');
    redraw();
    done('Colour range selected.');
  };
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cancel(); }
    else if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); ok(); }
  };
  document.addEventListener('keydown', onKey, true);

  const actions = el('div', 'modal-actions');
  actions.append(button('Cancel', cancel, 'chip'), button('OK', ok, 'chip accent'));
  card.append(el('h2', 'modal-title', 'Color Range'), body, actions);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
  apply();
}
