/** Small DOM builders. Every panel in the app is assembled from these. */

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

export function sign(text: string): HTMLElement {
  return el('p', 'sign', text);
}

export function hint(text: string): HTMLElement {
  return el('p', 'hint', text);
}

export interface SliderOptions {
  label: string;
  min: number;
  max: number;
  step?: number;
  value: number;
  unit?: string;
  format?: (n: number) => string;
  onInput: (n: number) => void;
  /** Fires once when the drag ends, for work too costly to do per frame. */
  onCommit?: (n: number) => void;
}

export function slider(o: SliderOptions): HTMLElement {
  const field = el('div', 'field');
  const head = el('div', 'field-head');
  head.appendChild(el('span', 'sign', o.label));
  const fmt = o.format ?? ((n: number) => `${n}${o.unit ?? ''}`);
  const readout = el('span', 'field-value mono', fmt(o.value));
  head.appendChild(readout);

  const input = el('input');
  input.type = 'range';
  input.min = String(o.min);
  input.max = String(o.max);
  input.step = String(o.step ?? 1);
  input.value = String(o.value);
  input.setAttribute('aria-label', o.label);

  input.addEventListener('input', () => {
    const n = parseFloat(input.value);
    readout.textContent = fmt(n);
    o.onInput(n);
  });
  if (o.onCommit) {
    input.addEventListener('change', () => o.onCommit!(parseFloat(input.value)));
  }

  field.append(head, input);
  return field;
}

export interface ChipOption<T> {
  label: string;
  value: T;
  title?: string;
}

export function chipRow<T>(
  label: string | null,
  options: readonly ChipOption<T>[],
  isActive: (v: T) => boolean,
  onPick: (v: T) => void,
): HTMLElement {
  const field = el('div', 'field');
  if (label) field.appendChild(el('span', 'sign', label));
  const row = el('div', 'chips');
  for (const o of options) {
    const b = el('button', 'chip', o.label);
    b.type = 'button';
    if (o.title) b.title = o.title;
    b.setAttribute('aria-pressed', isActive(o.value) ? 'true' : 'false');
    b.addEventListener('click', () => onPick(o.value));
    row.appendChild(b);
  }
  field.appendChild(row);
  return field;
}

export function checkbox(label: string, checked: boolean, onChange: (v: boolean) => void): HTMLElement {
  const wrap = el('label', 'check');
  const input = el('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  wrap.append(input, document.createTextNode(label));
  return wrap;
}

export function colorField(label: string, value: string, onInput: (v: string) => void): HTMLElement {
  const field = el('div', 'field');
  field.appendChild(el('span', 'sign', label));
  const input = el('input');
  input.type = 'color';
  input.value = value;
  input.className = 'colorpick';
  input.setAttribute('aria-label', label);
  input.addEventListener('input', () => onInput(input.value));
  field.appendChild(input);
  return field;
}

export function selectField<T extends string>(
  label: string,
  options: readonly { value: T; label: string }[],
  value: T,
  onChange: (v: T) => void,
): HTMLElement {
  const field = el('div', 'field');
  field.appendChild(el('span', 'sign', label));
  const sel = el('select');
  for (const o of options) {
    const opt = el('option');
    opt.value = o.value;
    opt.textContent = o.label;
    sel.appendChild(opt);
  }
  sel.value = value;
  sel.setAttribute('aria-label', label);
  sel.addEventListener('change', () => onChange(sel.value as T));
  field.appendChild(sel);
  return field;
}

export function button(label: string, onClick: () => void, className = 'chip', title?: string): HTMLButtonElement {
  const b = el('button', className, label);
  b.type = 'button';
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

export function row(...nodes: HTMLElement[]): HTMLElement {
  const r = el('div', 'chips');
  r.append(...nodes);
  return r;
}

export interface ScrubOptions {
  label: string;
  min: number;
  max: number;
  value: number;
  unit?: string;
  /** Field width in pixels. Left out, the field takes the width its panel gives it. */
  width?: number;
  onInput: (n: number) => void;
  /**
   * Fires once the value has landed: a typed value, a wheel step, or the end
   * of a scrub. A panel records its history step here rather than on every
   * `onInput`, which fires per pixel of the drag.
   */
  onCommit?: (n: number) => void;
}

/**
 * Photocraft's options-bar number: a caption and a short field. Dragging the
 * caption sideways scrubs the value, as Photoshop's scrubby labels do, so a
 * number can be swept without aiming at the box.
 */
export function scrubField(o: ScrubOptions): HTMLElement {
  const field = el('label', 'scrub');
  const cap = el('span', 'scrub-label', o.label);
  const input = el('input', 'scrub-input mono');
  input.type = 'number';
  input.min = String(o.min);
  input.max = String(o.max);
  if (o.width) input.style.width = `${o.width}px`;
  input.setAttribute('aria-label', o.label);
  let value = Math.round(Math.min(o.max, Math.max(o.min, o.value)));
  input.value = String(value);
  const set = (n: number): void => {
    const v = Math.round(Math.min(o.max, Math.max(o.min, n)));
    value = v;
    input.value = String(v);
    o.onInput(v);
  };
  const land = (): void => { o.onCommit?.(value); };
  input.addEventListener('change', () => {
    const n = parseFloat(input.value);
    if (Number.isFinite(n)) set(n);
    land();
  });
  input.addEventListener('wheel', (e) => {
    if (document.activeElement !== input) return;
    e.preventDefault();
    set(parseFloat(input.value) + (e.deltaY < 0 ? 1 : -1));
    land();
  }, { passive: false });
  cap.addEventListener('pointerdown', (e) => {
    // A shut box is shut to the caption too, not only while the CSS says so.
    if (input.disabled) return;
    e.preventDefault();
    const x0 = e.clientX;
    const v0 = value;
    // A full sweep of the range over about 300 px, never slower than 1 per px.
    const per = Math.max(1, (o.max - o.min) / 300);
    cap.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent): void => set(v0 + (m.clientX - x0) * per);
    const up = (): void => {
      cap.removeEventListener('pointermove', move);
      cap.removeEventListener('pointerup', up);
      cap.removeEventListener('pointercancel', up);
      land();
    };
    cap.addEventListener('pointermove', move);
    cap.addEventListener('pointerup', up);
    cap.addEventListener('pointercancel', up);
  });
  field.append(cap, input);
  if (o.unit) field.appendChild(el('span', 'scrub-unit', o.unit));
  return field;
}

export interface RangeOptions {
  label: string;
  min: number;
  max: number;
  step?: number;
  value: number;
  unit?: string;
  /** The number box's width in pixels. */
  width?: number;
  onInput: (n: number) => void;
  /** Fires when the value lands: a typed number, a wheel step, the end of a drag. */
  onCommit?: (n: number) => void;
}

/**
 * Photopea's range row, which Photoshop asks for its brush numbers with too:
 * the caption and the number on one line, the slider under both. The caption
 * scrubs, like every other number in the app's bars, so a value can be swept
 * without aiming at the box.
 */
export function rangeField(o: RangeOptions): HTMLElement {
  const field = el('div', 'range');
  const head = el('div', 'range-head');
  const cap = el('span', 'sign range-label', o.label);
  const input = el('input', 'range-input mono');
  input.type = 'number';
  input.min = String(o.min);
  input.max = String(o.max);
  input.step = String(o.step ?? 1);
  if (o.width) input.style.width = `${o.width}px`;
  input.setAttribute('aria-label', o.label.replace(/:$/, ''));

  const track = el('input', 'range-track');
  track.type = 'range';
  track.min = String(o.min);
  track.max = String(o.max);
  track.step = String(o.step ?? 1);
  // The number carries the name; the slider is the same value, coarsely.
  track.setAttribute('aria-hidden', 'true');
  track.tabIndex = -1;

  const clamp = (n: number): number => Math.round(Math.min(o.max, Math.max(o.min, n)));
  const value = clamp(o.value);
  input.value = String(value);
  track.value = String(value);
  const set = (n: number, land = false): void => {
    if (!Number.isFinite(n)) return;
    const v = clamp(n);
    input.value = String(v);
    track.value = String(v);
    o.onInput(v);
    if (land) o.onCommit?.(v);
  };
  input.addEventListener('change', () => set(parseFloat(input.value), true));
  input.addEventListener('wheel', (e) => {
    if (document.activeElement !== input) return;
    e.preventDefault();
    set(parseFloat(input.value) + (e.deltaY < 0 ? 1 : -1), true);
  }, { passive: false });
  track.addEventListener('input', () => set(parseFloat(track.value)));
  track.addEventListener('change', () => o.onCommit?.(clamp(parseFloat(track.value))));
  cap.addEventListener('pointerdown', (e) => {
    // A shut box is shut to the caption too, not only while the CSS says so.
    if (input.disabled) return;
    e.preventDefault();
    const x0 = e.clientX;
    const v0 = parseFloat(input.value);
    // A full sweep of the range over about 300 px, as the bar's own numbers do.
    const per = Math.max(1, (o.max - o.min) / 300);
    cap.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent): void => set(v0 + (m.clientX - x0) * per);
    const end = (): void => {
      cap.removeEventListener('pointermove', move);
      cap.removeEventListener('pointerup', end);
      cap.removeEventListener('pointercancel', end);
      o.onCommit?.(clamp(parseFloat(input.value)));
    };
    cap.addEventListener('pointermove', move);
    cap.addEventListener('pointerup', end);
    cap.addEventListener('pointercancel', end);
  });

  const box = el('span', 'range-value');
  box.appendChild(input);
  if (o.unit) box.appendChild(el('span', 'range-unit', o.unit));
  head.append(cap, box);
  field.append(head, track);
  return field;
}

/** A text toggle button, pressed while on (photocraft's `widgets::toggle`). */
export function toggle(label: string, on: boolean, onChange: (v: boolean) => void, title?: string): HTMLButtonElement {
  const b = el('button', 'toggle', label);
  b.type = 'button';
  if (title) b.title = title;
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.addEventListener('click', () => {
    const v = b.getAttribute('aria-pressed') !== 'true';
    b.setAttribute('aria-pressed', v ? 'true' : 'false');
    onChange(v);
  });
  return b;
}

/** A thin vertical rule between groups of bar controls. */
export function vline(): HTMLElement {
  return el('span', 'vline');
}

/**
 * A folding section of a settings panel, photocraft's Brush Settings rows. A
 * section with `enabled` has a checkbox in its head, which is the section's
 * on switch the way Photoshop's list is.
 */
export function section(
  title: string,
  open: boolean,
  build: (body: HTMLElement) => void,
  enabled?: { on: boolean; onChange: (v: boolean) => void },
  /**
   * The section Photoshop has and the app does not. It stays where it belongs,
   * greyed, holding the reason instead of controls: a missing feature read as
   * missing is worth more than a panel that looks complete.
   */
  missing?: string,
): HTMLElement {
  const d = el('details', 'bsection');
  d.open = open;
  const head = el('summary', 'bsection-head');
  if (enabled) {
    const box = el('input');
    box.type = 'checkbox';
    box.checked = enabled.on;
    box.setAttribute('aria-label', title);
    box.disabled = Boolean(missing);
    box.addEventListener('click', (e) => e.stopPropagation());
    box.addEventListener('change', () => enabled.onChange(box.checked));
    head.appendChild(box);
  }
  head.appendChild(el('span', '', title));
  if (missing) head.appendChild(el('span', 'bsection-off', 'not here yet'));
  const body = el('div', 'bsection-body');
  if (missing) { d.classList.add('off'); d.title = missing; }
  build(body);
  if (missing) body.replaceChildren(hint(missing));
  d.append(head, body);
  return d;
}

/**
 * A 24×24 stroked icon in the tools' own style: no fills, round caps, so a
 * greyed entry sits level with the rest wherever one is drawn.
 */
export function svgIcon(inner: string, size = 16): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
}

export function iconButton(id: string, title: string, svgInner: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', 'iconbtn');
  b.type = 'button';
  b.id = id;
  b.title = title;
  b.setAttribute('aria-label', title);
  b.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${svgInner}</svg>`;
  b.addEventListener('click', onClick);
  return b;
}
