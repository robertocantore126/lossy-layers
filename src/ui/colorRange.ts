import { clamp, ctx2d, newCanvas } from '../core/canvas';
import {
  COLOR_RANGE_KINDS,
  colorRangeMask,
  isTonalKind,
  type ColorRangeKind,
  type ColorRangeOptions,
  type ColorRangePick,
} from '../core/colorRange';
import { traceMask } from '../core/outline';
import type { History } from '../core/history';
import type { Store } from '../core/store';
import { button, checkbox, chipRow, el, selectField, slider, svgIcon } from './controls';

/**
 * Select › Color Range…, laid out like Photoshop's and wired like PhotoCraft's:
 * a Select menu (Sampled Colors, the hue families, the tonal ranges, Skin
 * Tones), Fuzziness, Localized Color Clusters with Range, Invert, a
 * Selection/Image preview with an eyedropper (Shift adds, Alt subtracts) and
 * Photoshop's Selection Preview over the canvas (a matte, or Quick Mask).
 *
 * The mask comes from the active layer alone, placed on the document: the
 * selection is for that layer, so the colours of the layers around it are not
 * sampled. The live preview stays reduced; OK commits one full-resolution
 * selection as one step of history.
 */

/** What the dialog remembers between openings (Photoshop keeps these too). */
const last = { hex: '', fuzziness: 40, kind: 'sampled' as ColorRangeKind };

/** Split points for the tonal ranges, in 8-bit levels. */
const tonal = { shadows: 65, highlights: 190, midLow: 105, midHigh: 150 };

type PreviewMode = 'none' | 'grayscale' | 'blackMatte' | 'whiteMatte' | 'quickMask';
const PREVIEW_MODES: readonly { value: PreviewMode; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'grayscale', label: 'Grayscale' },
  { value: 'blackMatte', label: 'Black Matte' },
  { value: 'whiteMatte', label: 'White Matte' },
  { value: 'quickMask', label: 'Quick Mask' },
];
type ThumbnailView = 'selection' | 'image';
const PREVIEW_SIDE = 512;

function hexOf(rgba: Uint8ClampedArray): string {
  return `#${[rgba[0]!, rgba[1]!, rgba[2]!].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

export function openColorRange(
  store: Store,
  history: History,
  /** The active layer's own pixels, placed on the document. */
  layerPicture: () => HTMLCanvasElement,
  redraw: () => void,
  done: (text: string) => void,
  /** Color Range's Selection Preview over the canvas; null takes it down. */
  setPreview: (preview: { canvas: HTMLCanvasElement | null; mode: string; contours: number[][] } | null) => void,
  /** Client point → document pixel, when it lands on the picture. */
  sampleAt: (clientX: number, clientY: number) => { x: number; y: number } | null,
): void {
  const doc = store.doc;
  // Color Range builds a canvas of the whole picture; above this size the
  // composite is tiles, and there is no tiled road yet.
  if (Math.max(doc.width, doc.height) > 16384) {
    done('Color Range is not available above 16384 px yet.');
    return;
  }
  const source = layerPicture();
  const sourceCtx = ctx2d(source);
  const previewScale = Math.min(1, PREVIEW_SIDE / doc.width, PREVIEW_SIDE / doc.height);
  const previewDoc = {
    width: Math.max(1, Math.round(doc.width * previewScale)),
    height: Math.max(1, Math.round(doc.height * previewScale)),
  };
  const previewSource = newCanvas(previewDoc.width, previewDoc.height);
  const previewContext = ctx2d(previewSource);
  previewContext.imageSmoothingQuality = 'high';
  previewContext.drawImage(source, 0, 0, previewDoc.width, previewDoc.height);
  const previewX = previewDoc.width / doc.width;
  const previewY = previewDoc.height / doc.height;
  const revision = store.revision(), historyVersion = history.version;

  const pixelAt = (x: number, y: number): Uint8ClampedArray => sourceCtx.getImageData(x, y, 1, 1).data;
  const centreX = Math.min(doc.width - 1, Math.floor(doc.width / 2));
  const centreY = Math.min(doc.height - 1, Math.floor(doc.height / 2));

  let kind = last.kind;
  let fuzziness = last.fuzziness;
  let localized = false;
  let range = 100;
  let invert = false;
  let view: ThumbnailView = 'selection';
  let previewMode: PreviewMode = 'none';
  let currentMask: HTMLCanvasElement | null = null;
  let currentContours: number[][] = [];
  let picks: ColorRangePick[] = [
    { x: centreX, y: centreY, hex: last.hex || hexOf(pixelAt(centreX, centreY)), subtract: false },
  ];
  let frame: number | null = null, closed = false;
  const current = (): boolean => store.doc === doc && store.revision() === revision && history.version === historyVersion;

  const overlay = el('div', 'modal-overlay cr-live');
  const card = el('div', 'modal-card cr-card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', 'Color Range');
  const body = el('div', 'cr-layout');
  const settingsPane = el('section', 'cr-pane cr-settings-pane');
  const note = el('p', 'hint');
  note.className = 'hint cr-status';
  note.setAttribute('role', 'status');
  note.setAttribute('aria-live', 'polite');

  const sample = el('canvas', 'cr-sample');
  const k = Math.min(1, 280 / doc.width, 180 / doc.height);
  sample.width = Math.max(1, Math.round(doc.width * k));
  sample.height = Math.max(1, Math.round(doc.height * k));
  sample.title = 'Click to sample; Shift adds, Alt subtracts';
  const previewPane = el('section', 'cr-pane cr-preview-pane');
  previewPane.append(el('h3', 'cr-section-title', 'Selection preview'));
  const previewStage = el('div', 'cr-preview-stage');
  previewStage.style.aspectRatio = `${sample.width} / ${sample.height}`;
  previewStage.appendChild(sample);
  previewPane.appendChild(previewStage);
  previewPane.append(chipRow<ThumbnailView>(null, [
    { value: 'selection', label: 'Mask' },
    { value: 'image', label: 'Image' },
  ], (v) => v === view, (v) => { view = v; paintSample(); }));
  const previewHelp = el('p', 'cr-help', 'Click to sample. Shift adds; Alt subtracts.');
  previewPane.appendChild(previewHelp);
  body.append(previewPane, settingsPane);

  const paintSample = (): void => {
    const c = ctx2d(sample);
    c.clearRect(0, 0, sample.width, sample.height);
    if (view === 'selection' && currentMask) {
      // The mask is white with coverage in alpha: on black it reads as grayscale.
      c.fillStyle = '#000000';
      c.fillRect(0, 0, sample.width, sample.height);
      c.imageSmoothingQuality = 'high';
      c.drawImage(currentMask, 0, 0, sample.width, sample.height);
    } else {
      c.drawImage(source, 0, 0, sample.width, sample.height);
    }
    for (const p of picks) {
      c.beginPath();
      c.arc(((p.x + 0.5) / doc.width) * sample.width, ((p.y + 0.5) / doc.height) * sample.height, 4, 0, Math.PI * 2);
      c.lineWidth = 1.5;
      c.strokeStyle = p.subtract ? '#ff5c5c' : '#ffffff';
      c.stroke();
    }
  };

  /** The tonal band the active kind selects, in 8-bit levels. */
  const tonalBounds = (): { low: number; high: number } => {
    if (kind === 'shadows') return { low: 0, high: tonal.shadows };
    if (kind === 'highlights') return { low: tonal.highlights, high: 255 };
    if (kind === 'midtones') {
      return { low: Math.min(tonal.midLow, tonal.midHigh), high: Math.max(tonal.midLow, tonal.midHigh) };
    }
    return { low: 0, high: 255 };
  };

  const options = (): ColorRangeOptions => ({
    kind, picks, localized, range, invert, ...tonalBounds(),
    fuzziness: isTonalKind(kind) ? clamp(fuzziness, 0, 100) : fuzziness,
  });
  const previewOptions = (): ColorRangeOptions => ({
    ...options(),
    picks: picks.map((pick) => ({ ...pick, x: pick.x * previewX, y: pick.y * previewY })),
  });

  /** The mask as the pixels a Selection Preview mode puts over the canvas. */
  const previewOf = (mask: HTMLCanvasElement): HTMLCanvasElement | null => {
    if (previewMode === 'none') return null;
    const out = newCanvas(mask.width, mask.height);
    const c = ctx2d(out);
    const img = c.createImageData(mask.width, mask.height);
    const src = ctx2d(mask).getImageData(0, 0, mask.width, mask.height).data;
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const coverage = src[i + 3]!;
      if (previewMode === 'grayscale') {
        d[i] = coverage; d[i + 1] = coverage; d[i + 2] = coverage; d[i + 3] = 255;
      } else if (previewMode === 'quickMask') {
        d[i] = 255; d[i + 1] = 60; d[i + 2] = 60; d[i + 3] = Math.round((255 - coverage) * 0.5);
      } else {
        const matte = previewMode === 'whiteMatte' ? 255 : 0;
        d[i] = matte; d[i + 1] = matte; d[i + 2] = matte; d[i + 3] = 255 - coverage;
      }
    }
    c.putImageData(img, 0, 0);
    return out;
  };

  const apply = (): void => {
    if (closed || !current()) return;
    const { mask: smallMask, coverage } = colorRangeMask(previewSource, previewOptions(), previewDoc);
    currentMask = smallMask;
    currentContours = traceMask(smallMask, 384);
    const sx = doc.width / smallMask.width, sy = doc.height / smallMask.height;
    for (const loop of currentContours) {
      for (let i = 0; i < loop.length; i += 2) {
        loop[i] = loop[i]! * sx;
        loop[i + 1] = loop[i + 1]! * sy;
      }
    }
    const preview = previewOf(smallMask);
    setPreview({ canvas: preview, mode: previewMode, contours: currentContours });
    if (view === 'selection') paintSample();
    note.textContent = kind === 'outOfGamut'
      ? 'Nothing is out of gamut: this document is sRGB and the app has no proof setup to compare it with.'
      : coverage <= 0.0005
        ? 'Nothing falls inside this range: widen the fuzziness, move a tonal bound, or sample another colour.'
        : `Covers ${coverage < 0.015 ? (coverage * 100).toFixed(2) : Math.round(coverage * 100)}% of the layer.`;
    redraw();
  };
  // A timer, not a frame callback: a dialog is often open while the window is
  // in the background, where frames stop and the preview would freeze.
  const schedule = (): void => {
    if (frame !== null) clearTimeout(frame);
    frame = window.setTimeout(() => { frame = null; apply(); }, 40);
  };

  const buildColourRow = (): HTMLElement => {
    const line = el('div', 'field cr-row cr-colour-row');
    const first = picks[0];
    if (!first) return line;
    const picker = el('input', 'colorpick');
    picker.type = 'color';
    picker.value = first.hex;
    picker.title = 'Edits the first sample';
    picker.setAttribute('aria-label', 'Sampled colour');
    picker.addEventListener('input', () => {
      const hex = picker.value.toLowerCase();
      if (!/^#[0-9a-f]{6}$/.test(hex)) return;
      const target = picks[0];
      if (!target) return;
      target.hex = hex;
      schedule();
    });
    const label = el('span', 'cr-colour-label', 'Sampled colour');
    const value = el('span', 'mono cr-hex', first.hex.toUpperCase());
    picker.addEventListener('input', () => { value.textContent = picker.value.toUpperCase(); });
    line.append(label, picker, value);
    return line;
  };

  /** Photoshop's three eyedroppers: Sample, Add to Sample, Subtract from Sample. */
  const buildEyedropperRow = (): HTMLElement => {
    const field = el('div', 'field cr-sampling-tools');
    field.append(el('h3', 'cr-section-title', 'Sample colours'));
    field.append(el('p', 'cr-help', 'Use the preview or sample directly from the canvas.'));
    const row = el('div', 'chips');
    const tools: readonly { value: PickTool; badge: string; label: string }[] = [
      { value: 'sample', badge: '', label: 'Sample' },
      { value: 'add', badge: '+', label: 'Add to Sample' },
      { value: 'subtract', badge: '−', label: 'Subtract from Sample' },
    ];
    for (const t of tools) {
      const b = el('button', 'chip cr-tool');
      b.type = 'button';
      b.innerHTML = svgIcon('<path d="m3 21 1-4 9-9"/><path d="m11 6 7 7 3-3-7-7z"/>', 15);
      b.append(el('span', 'cr-tool-label', t.label));
      if (t.badge) b.append(el('span', 'cr-tool-badge', t.badge));
      b.setAttribute('aria-label', t.label);
      b.title = t.label;
      b.setAttribute('aria-pressed', String(tool === t.value));
      b.addEventListener('click', () => {
        tool = t.value;
        render();
        showBadge(badgeFor(lastMods.shift, lastMods.alt));
      });
      row.append(b);
    }
    field.append(row);
    const removed = picks.filter((p) => p.subtract).length;
    const added = picks.length - removed;
    const info = el('div', 'cr-sample-summary');
    const sampleCount = el('span', 'cr-count', `${picks.length} sample${picks.length === 1 ? '' : 's'}`);
    const addedCount = el('span', 'cr-count cr-count-add', `${added} included`);
    info.append(sampleCount, addedCount);
    if (removed > 0) info.append(el('span', 'cr-count cr-count-subtract', `${removed} subtracted`));
    if (picks.length > 1) {
      info.append(button('Clear extra samples', () => {
        const keep = picks[0]!;
        picks = [{ x: keep.x, y: keep.y, hex: keep.hex, subtract: false }];
        paintSample();
        render();
        schedule();
      }));
    }
    field.append(info);
    return field;
  };

  const render = (): void => {
    settingsPane.textContent = '';
    settingsPane.append(el('h3', 'cr-section-title', 'Color selection'));
    settingsPane.append(selectField('Select', COLOR_RANGE_KINDS, kind, (v) => {
      kind = v;
      last.kind = v;
      fuzziness = isTonalKind(v) ? clamp(fuzziness, 0, 100) : Math.max(fuzziness, 40);
      render();
      schedule();
    }));
    if (kind === 'sampled') {
      settingsPane.append(checkbox('Localized Color Clusters', localized, (v) => {
        localized = v;
        render();
        schedule();
      }));
      if (localized) {
        settingsPane.append(slider({ label: 'Range', min: 0, max: 100, unit: '%', value: range, onInput: (n) => { range = n; schedule(); } }));
      }
    }
    const tone = isTonalKind(kind);
    if (kind !== 'outOfGamut') settingsPane.append(slider({
      label: 'Fuzziness',
      min: 0,
      max: tone ? 100 : 200,
      unit: tone ? '%' : '',
      value: tone ? clamp(fuzziness, 0, 100) : fuzziness,
      onInput: (n) => { fuzziness = n; schedule(); },
    }));
    if (kind === 'shadows') {
      settingsPane.append(slider({ label: 'Shadows up to', min: 0, max: 255, value: tonal.shadows, onInput: (n) => { tonal.shadows = n; schedule(); } }));
    } else if (kind === 'highlights') {
      settingsPane.append(slider({ label: 'Highlights from', min: 0, max: 255, value: tonal.highlights, onInput: (n) => { tonal.highlights = n; schedule(); } }));
    } else if (kind === 'midtones') {
      settingsPane.append(slider({ label: 'Midtones from', min: 0, max: 255, value: tonal.midLow, onInput: (n) => { tonal.midLow = Math.min(n, tonal.midHigh); schedule(); } }));
      settingsPane.append(slider({ label: 'Midtones to', min: 0, max: 255, value: tonal.midHigh, onInput: (n) => { tonal.midHigh = Math.max(n, tonal.midLow); schedule(); } }));
    }
    settingsPane.append(selectField('Selection Preview', PREVIEW_MODES, previewMode, (v) => {
      previewMode = v;
      const preview = currentMask ? previewOf(currentMask) : null;
      setPreview(currentMask ? { canvas: preview, mode: previewMode, contours: currentContours } : null);
      paintSample();
    }));
    if (kind === 'sampled') { settingsPane.append(buildEyedropperRow()); settingsPane.append(buildColourRow()); }
    settingsPane.append(checkbox('Invert selection', invert, (v) => { invert = v; schedule(); }));
    settingsPane.append(note);
  };

  type PickMode = 'replace' | 'add' | 'subtract';
  type PickTool = 'sample' | 'add' | 'subtract';
  let tool: PickTool = 'sample';
  let lastMods = { shift: false, alt: false };
  /** Shift beats Alt, as in Photoshop; with neither, the chosen eyedropper decides. */
  const effective = (shift: boolean, alt: boolean): PickMode => {
    if (alt) return 'subtract';
    if (shift) return 'add';
    return tool === 'sample' ? 'replace' : tool;
  };
  const badgeFor = (shift: boolean, alt: boolean): string => {
    const mode = effective(shift, alt);
    return mode === 'subtract' ? '−' : mode === 'add' ? '+' : '';
  };
  /** One eyedropper pick: Shift adds it, Alt subtracts it, a plain click re-samples. */
  const pickAt = (x: number, y: number, mode: PickMode): void => {
    const pick: ColorRangePick = { x, y, hex: hexOf(pixelAt(x, y)), subtract: mode === 'subtract' };
    if (mode === 'replace') picks.splice(0, picks.length, pick);
    else picks.push(pick);
    paintSample();
    render();
    schedule();
  };
  const modeOf = (ev: PointerEvent): PickMode => effective(ev.shiftKey, ev.altKey);

  sample.addEventListener('pointerdown', (ev) => {
    const r = sample.getBoundingClientRect();
    const x = Math.min(doc.width - 1, Math.max(0, Math.floor(((ev.clientX - r.left) / Math.max(1, r.width)) * doc.width)));
    const y = Math.min(doc.height - 1, Math.max(0, Math.floor(((ev.clientY - r.top) / Math.max(1, r.height)) * doc.height)));
    pickAt(x, y, modeOf(ev));
  });

  const close = (): void => {
    closed = true;
    setPreview(null);
    document.removeEventListener('pointerdown', onCanvasPress, true);
    document.removeEventListener('pointermove', onPipetteMove, true);
    document.removeEventListener('keydown', onPipetteKey, true);
    document.removeEventListener('keyup', onPipetteKey, true);
    pipette.remove();
    document.body.classList.remove('cr-sampling', 'cr-pipette-on');
    if (frame !== null) clearTimeout(frame);
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const cancel = (): void => {
    close();
  };
  const ok = (): void => {
    close();
    if (picks[0]) last.hex = picks[0].hex;
    last.fuzziness = fuzziness;
    last.kind = kind;
    if (!current()) {
      // The picture the dialog sampled is not the document any more (an edit
      // or an undo while it was open): say so rather than close on nothing.
      redraw();
      done('The document changed while Color Range was open, so nothing was selected. Open it again.');
      return;
    }
    const { mask } = colorRangeMask(source, options(), doc);
    history.push('Color Range');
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
  const heading = el('div', 'cr-heading');
  heading.append(el('div', 'cr-heading-copy', ''), actions);
  heading.firstElementChild!.append(el('h2', 'modal-title', 'Color Range'),
    el('p', 'cr-help', 'Choose what to select, then refine the mask.'));
  heading.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || (ev.target instanceof Element && ev.target.closest('button'))) return;
    const rect = card.getBoundingClientRect();
    const dx = ev.clientX - rect.left, dy = ev.clientY - rect.top;
    heading.setPointerCapture(ev.pointerId);
    ev.preventDefault();
    const move = (e: PointerEvent): void => {
      const left = Math.max(8, Math.min(window.innerWidth - rect.width - 8, e.clientX - dx));
      const top = Math.max(8, Math.min(window.innerHeight - rect.height - 8, e.clientY - dy));
      card.style.left = `${left}px`;
      card.style.top = `${top}px`;
      card.style.right = 'auto';
      card.style.transform = 'none';
    };
    const end = (): void => {
      heading.removeEventListener('pointermove', move);
      heading.removeEventListener('pointerup', end);
      heading.removeEventListener('pointercancel', end);
    };
    heading.addEventListener('pointermove', move);
    heading.addEventListener('pointerup', end);
    heading.addEventListener('pointercancel', end);
  });
  card.append(heading, body);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
  document.body.classList.add('cr-sampling');

  // The dialog's eyedropper on the real picture: `cr-live` lets the pointer
  // through outside the card, and this press samples there while the canvas
  // stays a picture rather than a tool surface.
  const onCanvasPress = (ev: PointerEvent): void => {
    if (closed || ev.button !== 0) return;
    const target = ev.target;
    if (target instanceof Node && card.contains(target)) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();
    if (kind !== 'sampled') return;
    const at = sampleAt(ev.clientX, ev.clientY);
    if (!at) return;
    pickAt(at.x, at.y, modeOf(ev));
  };
  document.addEventListener('pointerdown', onCanvasPress, true);

  // The eyedropper cursor: a pipette whose tip sits on the pointer, with the
  // + / − badge Shift and Alt add, as PhotoCraft draws it. Only while the
  // Select menu takes samples, and only over the picture.
  const pipette = el('div', 'cr-pipette');
  pipette.innerHTML = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">'
    + '<path d="m3 21 1-4 9-9" fill="none" stroke="#000" stroke-width="3.4" stroke-linecap="round"/>'
    + '<path d="m11 6 7 7 3-3-7-7z" fill="#000" stroke="#000" stroke-width="1.6" stroke-linejoin="round"/>'
    + '<path d="m3 21 1-4 9-9" fill="none" stroke="#fff" stroke-width="1.4" stroke-linecap="round"/>'
    + '<path d="m11 6 7 7 3-3-7-7z" fill="none" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/>'
    + '</svg><span class="cr-badge" hidden></span>';
  pipette.hidden = true;
  document.body.append(pipette);
  const badge = pipette.querySelector<HTMLElement>('.cr-badge')!;
  const showBadge = (text: string): void => {
    badge.textContent = text;
    badge.hidden = !text;
  };
  const hidePipette = (): void => {
    if (pipette.hidden) return;
    pipette.hidden = true;
    document.body.classList.remove('cr-pipette-on');
  };
  const onPipetteMove = (ev: PointerEvent): void => {
    const target = ev.target;
    const over = target instanceof Element && target.closest('#clean-canvas, #compressed-canvas') !== null;
    if (kind !== 'sampled' || !over) { hidePipette(); return; }
    pipette.hidden = false;
    pipette.style.transform = `translate(${ev.clientX - 3}px, ${ev.clientY - 21}px)`;
    lastMods = { shift: ev.shiftKey, alt: ev.altKey };
    showBadge(badgeFor(ev.shiftKey, ev.altKey));
    document.body.classList.add('cr-pipette-on');
  };
  document.addEventListener('pointermove', onPipetteMove, true);
  const onPipetteKey = (ev: KeyboardEvent): void => {
    lastMods = { shift: ev.shiftKey, alt: ev.altKey };
    if (!pipette.hidden) showBadge(badgeFor(ev.shiftKey, ev.altKey));
  };
  document.addEventListener('keydown', onPipetteKey, true);
  document.addEventListener('keyup', onPipetteKey, true);

  paintSample();
  render();
  apply();
}
