/**
 * Choosing a colour: Photoshop's picker window, and the two swatches that sit
 * at the foot of the tool strip.
 *
 * The picker is Photopea's shape as well — the same window Photoshop's is, and
 * Photopea's is a copy of it: the saturation/brightness field with the hue
 * strip beside it, the old colour over the new, the H/S/B, R/G/B and # fields
 * that are the colour, the L/a/b and C/M/Y/K read-outs beside them, and the
 * fixed row of swatches along the bottom. Two of Photoshop's toggles are here:
 * Web colours snaps a picked colour to the 216 the web could always rely on;
 * CMYK gamut needs a colour-managed conversion this app does not have, so it is
 * greyed with the reason rather than offered and wrong.
 *
 * "Add Swatch" is real: a swatch added is kept in this browser and appears in
 * the row with the fixed ones, where a right-click offers to drop it again.
 */
import { hexToRgb } from '../core/canvas';
import { persistSoon, recall, remember } from '../core/brush-memory';
import { button, el } from './controls';
import { popMenu } from './popMenu';
import { svgIcon } from './toolStrip';

/** The fixed row: the corners of the cube, the grey, and white. */
export const BASIC_SWATCHES: readonly string[] = [
  '#000000', '#ff0000', '#00ff00', '#0000ff', '#00ffff', '#ff00ff', '#ffff00', '#808080', '#ffffff',
];

/** Colours added with "Add Swatch", kept in this browser. */
const kept = recall('swatches', { list: [] as string[] });
remember('swatches', () => kept);

export function savedSwatches(): readonly string[] {
  return kept.list;
}

function addSwatch(hex: string): void {
  if (!kept.list.includes(hex)) kept.list.push(hex);
  persistSoon();
}

function dropSwatch(hex: string): void {
  kept.list = kept.list.filter((s) => s !== hex);
  persistSoon();
}

// ------------------------------------------------------------------- the maths

export type Rgb = [number, number, number];

export function hexOf(c: Rgb): string {
  const at = (n: number): string => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${at(c[0])}${at(c[1])}${at(c[2])}`;
}

export function rgbOf(hex: string): Rgb {
  const c = hexToRgb(hex);
  return [c[0], c[1], c[2]];
}

/** Hue 0..360, saturation and value 0..1. */
export function rgbToHsv(c: Rgb): Rgb {
  const r = c[0] / 255, g = c[1] / 255, b = c[2] / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  if (h < 0) h += 360;
  return [h, max === 0 ? 0 : d / max, max];
}

export function hsvToRgb(hsv: Rgb): Rgb {
  const h = ((hsv[0] % 360) + 360) % 360, s = hsv[1], v = hsv[2];
  const f = (n: number): number => {
    const k = (n + h / 60) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [f(5) * 255, f(3) * 255, f(1) * 255];
}

/** The nearest of the 216 colours a 6-bit channel can hold, as Web colours does. */
export function webSafeOf(c: Rgb): Rgb {
  return c.map((n) => Math.round(n / 51) * 51) as Rgb;
}

/** sRGB to CIE L*a*b* (D65), the numbers Photoshop prints beside the RGB ones. */
export function labOf(c: Rgb): Rgb {
  const lin = c.map((n) => {
    const v = n / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  const [r, g, b] = lin as Rgb;
  const x = (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047;
  const y = r * 0.2126 + g * 0.7152 + b * 0.0722;
  const z = (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883;
  const f = (t: number): number => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const [fx, fy, fz] = [f(x), f(y), f(z)];
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** The plain conversion, with no profile behind it: a read-out, not a proof. */
export function cmykOf(c: Rgb): [number, number, number, number] {
  const r = c[0] / 255, g = c[1] / 255, b = c[2] / 255;
  const k = 1 - Math.max(r, g, b);
  if (k >= 1) return [0, 0, 0, 1];
  const d = 1 - k;
  return [(1 - r - k) / d, (1 - g - k) / d, (1 - b - k) / d, k];
}

// ------------------------------------------------------------------ the picker

export interface ColourPickerOptions {
  title?: string;
  initial: string;
  /** Fires on every change, so the thing being coloured follows the picker. */
  onInput: (hex: string) => void;
  /** Fires when the dialog is accepted. Cancel puts the old colour back. */
  onCommit?: (hex: string) => void;
  /** Fires after Cancel has restored the opening colour. */
  onCancel?: (hex: string) => void;
}

/**
 * Open the picker over the app. Edits land as they are made — the swatch, the
 * brush and the panel behind the dialog all follow — and Cancel puts back the
 * colour the dialog opened with.
 */
export function openColourPicker(o: ColourPickerOptions): void {
  const start = o.initial;
  let rgb = rgbOf(start);
  let hsv = rgbToHsv(rgb);
  let webSafe = false;

  const overlay = el('div', 'modal-overlay');
  const card = el('div', 'modal-card cp-card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', o.title ?? 'Colour Picker');

  const field = el('canvas', 'cp-field');
  field.width = 240;
  field.height = 256;
  const hue = el('canvas', 'cp-hue');
  hue.width = 16;
  hue.height = 256;

  const newer = el('div', 'cp-new');
  const older = el('div', 'cp-old');
  const preview = el('div', 'cp-preview');
  preview.append(newer, older);

  const swatchRow = el('div', 'cp-swatches');
  const readouts = el('div', 'cp-col cp-read');

  const hex = el('input', 'cp-text mono');
  hex.type = 'text';
  hex.spellcheck = false;
  hex.setAttribute('aria-label', 'Hex colour');
  hex.addEventListener('change', () => {
    const v = hex.value.trim();
    if (/^#?[0-9a-f]{6}$/i.test(v)) set(rgbOf(v.startsWith('#') ? v : `#${v}`));
    else sync();
  });

  /** One editable number beside its caption, Photoshop's H:/S:/B: rows. */
  const numbered = (label: string, read: () => number, write: (n: number) => void): HTMLElement => {
    const row = el('label', 'cp-row');
    const input = el('input', 'cp-num mono');
    input.type = 'number';
    input.setAttribute('aria-label', label.replace(':', ''));
    row.append(el('span', 'sign', label), input);
    input.addEventListener('change', () => {
      const n = parseFloat(input.value);
      if (Number.isFinite(n)) write(n);
      else sync();
    });
    row.dataset.read = '1';
    row.addEventListener('cp-sync', () => { input.value = String(Math.round(read())); });
    return row;
  };
  const shown = (label: string, value: () => string): HTMLElement => {
    const row = el('div', 'cp-row');
    const out = el('span', 'cp-value mono');
    row.append(el('span', 'sign', label), out);
    row.dataset.read = '1';
    row.addEventListener('cp-sync', () => { out.textContent = value(); });
    return row;
  };

  const hRow = numbered('H:', () => hsv[0], (n) => { hsv = [n, hsv[1], hsv[2]]; set(hsvToRgb(hsv)); });
  const sRow = numbered('S:', () => hsv[1] * 100, (n) => { hsv = [hsv[0], n / 100, hsv[2]]; set(hsvToRgb(hsv)); });
  const vRow = numbered('B:', () => hsv[2] * 100, (n) => { hsv = [hsv[0], hsv[1], n / 100]; set(hsvToRgb(hsv)); });
  const rRow = numbered('R:', () => rgb[0], (n) => set([n, rgb[1], rgb[2]]));
  const gRow = numbered('G:', () => rgb[1], (n) => set([rgb[0], n, rgb[2]]));
  const bRow = numbered('B:', () => rgb[2], (n) => set([rgb[0], rgb[1], n]));
  const hexRow = el('label', 'cp-row');
  hexRow.append(el('span', 'sign', '#:'), hex);

  const fields = el('div', 'cp-col');
  fields.append(hRow, sRow, vRow, rRow, gRow, bRow, hexRow);
  readouts.append(
    shown('L:', () => String(Math.round(labOf(rgb)[0]))),
    shown('a:', () => String(Math.round(labOf(rgb)[1]))),
    shown('b:', () => String(Math.round(labOf(rgb)[2]))),
    shown('C:', () => `${Math.round(cmykOf(rgb)[0] * 100)}%`),
    shown('M:', () => `${Math.round(cmykOf(rgb)[1] * 100)}%`),
    shown('Y:', () => `${Math.round(cmykOf(rgb)[2] * 100)}%`),
    shown('K:', () => `${Math.round(cmykOf(rgb)[3] * 100)}%`),
  );

  const webBox = el('input');
  webBox.type = 'checkbox';
  const web = el('label', 'check');
  web.append(webBox, document.createTextNode('Web colours'));
  web.title = 'Snaps a picked colour to the 216 a 6-bit channel can hold.';
  webBox.addEventListener('change', () => { webSafe = webBox.checked; if (webSafe) set(rgb); });

  const gamutBox = el('input');
  gamutBox.type = 'checkbox';
  gamutBox.disabled = true;
  const gamut = el('label', 'check off');
  gamut.append(gamutBox, document.createTextNode('CMYK gamut'));
  gamut.title = 'The app works in sRGB with no colour management: there is no CMYK conversion to keep a picked colour inside.';

  const checks = el('div', 'cp-checks');
  checks.append(web, gamut);

  const addBtn = button('Add Swatch', () => { addSwatch(hexOf(rgb)); drawSwatches(); }, 'chip');
  addBtn.title = 'Keeps this colour with the swatches in the row below.';

  const drawField = (): void => {
    const c = field.getContext('2d');
    if (!c) return;
    const solid = hexOf(hsvToRgb([hsv[0], 1, 1]));
    c.fillStyle = solid;
    c.fillRect(0, 0, field.width, field.height);
    const sat = c.createLinearGradient(0, 0, field.width, 0);
    sat.addColorStop(0, 'rgba(255,255,255,1)');
    sat.addColorStop(1, 'rgba(255,255,255,0)');
    c.fillStyle = sat;
    c.fillRect(0, 0, field.width, field.height);
    const val = c.createLinearGradient(0, 0, 0, field.height);
    val.addColorStop(0, 'rgba(0,0,0,0)');
    val.addColorStop(1, 'rgba(0,0,0,1)');
    c.fillStyle = val;
    c.fillRect(0, 0, field.width, field.height);
    // The cursor: a ring, light inside dark, as Photoshop's little circle.
    const cx = hsv[1] * (field.width - 1);
    const cy = (1 - hsv[2]) * (field.height - 1);
    c.lineWidth = 2;
    c.strokeStyle = 'rgba(0,0,0,.7)';
    c.beginPath();
    c.arc(cx, cy, 4.5, 0, Math.PI * 2);
    c.stroke();
    c.strokeStyle = '#fff';
    c.beginPath();
    c.arc(cx, cy, 3.2, 0, Math.PI * 2);
    c.stroke();
  };

  const drawHue = (): void => {
    const c = hue.getContext('2d');
    if (!c) return;
    const g = c.createLinearGradient(0, 0, 0, hue.height);
    for (let i = 0; i <= 6; i++) g.addColorStop(i / 6, hexOf(hsvToRgb([i * 60, 1, 1])));
    c.fillStyle = g;
    c.fillRect(0, 0, hue.width, hue.height);
    const y = (hsv[0] / 360) * (hue.height - 1);
    c.fillStyle = '#fff';
    c.fillRect(0, y - 1, hue.width, 1);
    c.fillStyle = 'rgba(0,0,0,.75)';
    c.fillRect(0, y, hue.width, 1);
  };

  const drawSwatches = (): void => {
    swatchRow.textContent = '';
    for (const hex of [...BASIC_SWATCHES, ...savedSwatches()]) {
      const sw = el('button', 'cp-sw');
      sw.type = 'button';
      sw.style.background = hex;
      sw.title = hex;
      sw.setAttribute('aria-label', `Swatch ${hex}`);
      sw.addEventListener('click', () => set(rgbOf(hex)));
      if (!BASIC_SWATCHES.includes(hex)) {
        sw.classList.add('saved');
        sw.addEventListener('contextmenu', (ev) => {
          ev.preventDefault();
          popMenu(sw, [{ label: 'Delete Swatch', run: () => { dropSwatch(hex); drawSwatches(); } }], 'above');
        });
      }
      swatchRow.appendChild(sw);
    }
  };

  /** The colour changed: redraw everything that shows it, and tell the caller. */
  const sync = (): void => {
    const now = hexOf(rgb);
    newer.style.background = now;
    hex.value = now;
    for (const row of card.querySelectorAll<HTMLElement>('[data-read]')) row.dispatchEvent(new Event('cp-sync'));
    drawField();
    drawHue();
  };
  const set = (next: Rgb, notify = true): void => {
    const hue = hsv[0];
    rgb = webSafe ? webSafeOf(next) : next;
    const converted = rgbToHsv(rgb);
    hsv = [converted[1] === 0 ? hue : converted[0], converted[1], converted[2]];
    sync();
    if (notify) o.onInput(hexOf(rgb));
  };

  // Dragging in the field sets saturation and brightness; the strip sets hue.
  const drag = (cv: HTMLCanvasElement, at: (x: number, y: number, box: DOMRect) => Rgb): void => {
    cv.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      cv.setPointerCapture(ev.pointerId);
      const box = cv.getBoundingClientRect();
      set(at(ev.clientX, ev.clientY, box));
      const move = (m: PointerEvent): void => set(at(m.clientX, m.clientY, box));
      const up = (): void => {
        cv.removeEventListener('pointermove', move);
        cv.removeEventListener('pointerup', up);
        cv.removeEventListener('pointercancel', up);
      };
      cv.addEventListener('pointermove', move);
      cv.addEventListener('pointerup', up);
      cv.addEventListener('pointercancel', up);
    });
  };
  drag(field, (x, y, box) => hsvToRgb([
    hsv[0],
    Math.max(0, Math.min(1, (x - box.left) / box.width)),
    Math.max(0, Math.min(1, 1 - (y - box.top) / box.height)),
  ]));
  drag(hue, (_x, y, box) => {
    const h = Math.max(0, Math.min(1, (y - box.top) / box.height)) * 360;
    hsv[0] = h;
    return hsvToRgb([h, hsv[1], hsv[2]]);
  });

  let settled = false;
  const finish = (keep: boolean): void => {
    if (settled) return;
    settled = true;
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    if (keep) o.onCommit?.(hexOf(rgb));
    else {
      o.onInput(start);
      o.onCancel?.(start);
    }
  };
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      ev.stopPropagation();
      const input = ev.target;
      if (input instanceof HTMLInputElement && (input === hex || card.contains(input))) {
        input.dispatchEvent(new Event('change'));
      }
      finish(true);
    }
  };
  document.addEventListener('keydown', onKey, true);
  overlay.addEventListener('pointerdown', (ev) => { if (ev.target === overlay) finish(false); });

  const actions = el('div', 'modal-actions');
  actions.append(addBtn, button('Cancel', () => finish(false), 'chip'), button('OK', () => finish(true), 'chip accent'));

  const left = el('div', 'cp-left');
  const box = el('div', 'cp-box');
  box.append(field, hue);
  left.append(box, checks);
  const right = el('div', 'cp-right');
  const fieldRows = el('div', 'cp-fields');
  fieldRows.append(fields, readouts);
  right.append(preview, actions, fieldRows, swatchRow);
  const body = el('div', 'cp-body');
  body.append(left, right);

  card.append(el('h2', 'modal-title', o.title ?? 'Colour Picker'), body);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
  older.style.background = start;
  drawSwatches();
  sync();
}

// -------------------------------------------------------------- the two swatches

/**
 * The caption and the colour's own square, which opens the picker. Photoshop's
 * brush bar asks for a colour this way: one square, no field to read.
 */
export function swatchField(label: string, value: string, onInput: (v: string) => void, title?: string): HTMLElement {
  const field = el('div', 'field');
  field.appendChild(el('span', 'sign', label));
  const square = el('button', 'swatch-btn');
  square.type = 'button';
  square.setAttribute('aria-label', label);
  let current = value;
  const paint = (): void => {
    square.style.background = current;
    square.title = title ?? `${label}: ${current}`;
  };
  paint();
  square.addEventListener('click', () => openColourPicker({
    title: label,
    initial: current,
    onInput: (v) => { current = v; paint(); onInput(v); },
  }));
  field.appendChild(square);
  return field;
}

export interface SwatchPairOptions {
  foreground(): string;
  background(): string;
  setForeground(hex: string): void;
  setBackground(hex: string): void;
  beginBackgroundEdit?(): void;
  endBackgroundEdit?(commit: boolean): void;
}

export interface SwatchPair {
  root: HTMLElement;
  refresh(): void;
}

/** Photoshop's black-and-white pair: the two colours, the swap, the defaults. */
const DEFAULT_FOREGROUND = '#000000';
const DEFAULT_BACKGROUND = '#ffffff';

/**
 * The foreground and background swatches at the foot of the tool strip: two
 * overlapping squares, the little default pair above them, the swap arrow
 * under them. A click on either square opens the picker on that colour.
 */
export function swatchPair(o: SwatchPairOptions): SwatchPair {
  const root = el('div', 'swatch-pair');
  const fg = el('button', 'sp-fg');
  const bg = el('button', 'sp-bg');
  const reset = el('button', 'sp-default');
  const swap = el('button', 'sp-swap');
  for (const b of [fg, bg, reset, swap]) b.type = 'button';
  fg.title = 'Set foreground colour';
  fg.setAttribute('aria-label', 'Foreground colour');
  bg.title = 'Set background colour';
  bg.setAttribute('aria-label', 'Background colour');
  reset.title = 'Default foreground and background colours';
  reset.setAttribute('aria-label', 'Default foreground and background colours');
  reset.innerHTML = svgIcon('<rect x="4" y="4" width="9" height="9"/><rect x="11" y="11" width="9" height="9"/>', 12);
  swap.title = 'Swap foreground and background colours';
  swap.setAttribute('aria-label', 'Swap foreground and background colours');
  swap.innerHTML = svgIcon('<path d="M5 8V5h3"/><path d="m5 5 4 4"/><path d="M19 16v3h-3"/><path d="m19 19-4-4"/>', 12);
  root.append(bg, fg, reset, swap);

  fg.addEventListener('click', () => openColourPicker({
    title: 'Foreground Colour',
    initial: o.foreground(),
    onInput: (v) => { o.setForeground(v); refresh(); },
  }));
  bg.addEventListener('click', () => {
    o.beginBackgroundEdit?.();
    openColourPicker({
      title: 'Background Colour',
      initial: o.background(),
      onInput: (v) => { o.setBackground(v); refresh(); },
      onCommit: () => o.endBackgroundEdit?.(true),
      onCancel: () => o.endBackgroundEdit?.(false),
    });
  });
  reset.addEventListener('click', () => {
    o.setForeground(DEFAULT_FOREGROUND);
    o.beginBackgroundEdit?.();
    o.setBackground(DEFAULT_BACKGROUND);
    o.endBackgroundEdit?.(true);
    refresh();
  });
  swap.addEventListener('click', () => {
    const f = o.foreground();
    o.beginBackgroundEdit?.();
    o.setForeground(o.background());
    o.setBackground(f);
    o.endBackgroundEdit?.(true);
    refresh();
  });

  const refresh = (): void => {
    fg.style.background = o.foreground();
    bg.style.background = o.background();
  };
  refresh();
  return { root, refresh };
}
