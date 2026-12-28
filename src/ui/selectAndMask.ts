import type { History } from '../core/history';
import { refineMask, planRefinement, type RefineSettings } from '../core/matting';
import { refineSurface } from '../core/mattingTiles';
import { ctx2d, newCanvas } from '../core/canvas';
import { proxyOf } from '../filters/tiled';
import { tiledObjectSource } from '../tools/objectSource';
import type { ToolContext } from '../tools/types';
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
  const original = store.selection.snapshot(), canvas = store.selection.mask, tiled = store.selection.tiled;
  if (store.selection.empty) {
    done('Select something first.');
    return;
  }
  const source = store.selection.ready(), doc = store.doc, revision = store.revision(), historyVersion = history.version;
  const huge = Math.max(doc.width, doc.height) > 16384;
  const guide = huge ? null : composite(), compositor = store.serviceCompositor;
  const s = { ...last };
  let timer: number | null = null;
  let generation = 0, closed = false, abort: AbortController | null = null;
  const current = (): boolean => store.doc === doc && store.revision() === revision && history.version === historyVersion;
  const compute = async (settings: RefineSettings): Promise<ReturnType<Store['selection']['snapshot']>> => {
    if (!tiled) return refineMask(canvas!, guide!, doc, settings);
    abort?.abort(); const signal = (abort = new AbortController()).signal;
    const mask = await source; if (!mask) return null;
    let plan;
    if (guide) { await mask.ready(); plan = planRefinement(mask.materialize(), guide, doc, settings); }
    else {
      const k = Math.min(1, 512 / Math.max(doc.width,doc.height));
      const proxy = await proxyOf(mask, doc.width*doc.height*k*k, signal);
      const picture = await tiledObjectSource({store} as ToolContext, true); signal.throwIfAborted();
      if (!picture) throw new Error('Refinement source changed.');
      const image = newCanvas(proxy.canvas.width,proxy.canvas.height); ctx2d(image).drawImage(picture.canvas,0,0,image.width,image.height);
      plan = planRefinement(proxy.canvas,image,proxy.canvas,settings,proxy.k);
    }
    const result = await refineSurface(mask, async area => {
      signal.throwIfAborted();
      if (!current()) throw new DOMException('Refinement source changed','AbortError');
      if (guide) { const out = newCanvas(area.w,area.h);ctx2d(out).drawImage(guide,-area.x,-area.y);return out; }
      return compositor.compositeBandAsync(doc,area,newCanvas(area.w,area.h));
    },settings,plan,signal);
    return {tiles:Promise.resolve(result)};
  };

  const preview = (): void => {
    if (timer !== null) clearTimeout(timer);
    // Refining is a guided filter over the edge band: worth a beat of debounce.
    const gen = ++generation;
    timer = window.setTimeout(() => {
      timer = null;
      void compute({...s}).then(result => {
        if (gen === generation && !closed && current()) {store.selection.restore(result);redraw();}
      }).catch(error => {if (!(error instanceof DOMException && error.name==='AbortError')) done(String(error));});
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
    closed = true; generation++; abort?.abort();
    if (timer !== null) clearTimeout(timer);
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const cancel = (): void => {
    close();
    if (current()) store.selection.restore(original);
    redraw();
  };
  const ok = async (): Promise<void> => {
    close();
    Object.assign(last, s);
    let refined;
    try { refined = await compute({...s}); } catch(error) {
      if (current()) { store.selection.restore(original); redraw(); }
      done(String(error));
      return;
    }
    if (!current()) return;
    const l = store.activeLayer();
    if (s.output === 'mask' && l) {
      const reason = store.targetLockReason(l, 'mask');
      if (reason) { store.selection.restore(original); redraw(); done(reason); return; }
    }
    // The step recorded holds the selection as it was before the dialog.
    store.selection.restore(original);
    history.push('Select and Mask');
    store.selection.restore(refined);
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
