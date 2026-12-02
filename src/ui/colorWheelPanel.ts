import { readableOn } from '../core/diagramShapes';
import { el } from './controls';

export type HarmonyMode = 'analogous' | 'complementary' | 'triadic' | 'split';

interface Hsl {
  h: number;
  s: number;
  l: number;
}

const WHEEL_SIZE = 166;
const RING_THICKNESS = 11;
const RING_GAP = 5;
const DISC_SIZE = WHEEL_SIZE - (RING_THICKNESS + RING_GAP) * 2; // 134px
const DISC_R = DISC_SIZE / 2;
const RING_R = WHEEL_SIZE / 2 - RING_THICKNESS / 2;
const MIN_L = 10;
const MAX_L = 92;

const RECENT_KEY = 'lossy.recentColors';
const MAX_RECENT = 10;

export const PALETTE_SWATCHES: readonly string[] = [
  '#ffffff',
  '#bf534f',
  '#d97706',
  '#eab308',
  '#10b981',
  '#0ea5e9',
  '#6c68c9',
  '#ec4899',
  '#1e293b',
];

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function normHex(raw: string): string | null {
  const s = raw.trim().replace(/^#/, '');
  if (/^[0-9a-f]{6}$/i.test(s)) return `#${s.toLowerCase()}`;
  if (/^[0-9a-f]{3}$/i.test(s)) {
    return `#${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`.toLowerCase();
  }
  return null;
}

export function loadRecentColors(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((x) => (typeof x === 'string' ? normHex(x) : null))
      .filter((x): x is string => x !== null)
      .slice(0, MAX_RECENT);
  } catch {
    return [];
  }
}

export function pushRecentColor(hex: string): string[] {
  const clean = normHex(hex);
  if (!clean) return loadRecentColors();
  const next = [clean, ...loadRecentColors().filter((c) => c !== clean)].slice(0, MAX_RECENT);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    /* ignore storage errors */
  }
  return next;
}

function hexToHsl(hex: string): Hsl {
  const clean = normHex(hex) ?? '#6c68c9';
  const n = parseInt(clean.slice(1), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (d > 1e-6) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r:
        h = (g - b) / d + (g < b ? 6 : 0);
        break;
      case g:
        h = (b - r) / d + 2;
        break;
      default:
        h = (r - g) / d + 4;
        break;
    }
    h *= 60;
  }
  return { h: Math.round(h) % 360, s: Math.round(s * 100), l: clamp(Math.round(l * 100), MIN_L, MAX_L) };
}

function hslToHex(h: number, s: number, l: number): string {
  const hh = ((h % 360) + 360) % 360;
  const ss = clamp(s, 0, 100) / 100;
  const ll = clamp(l, 0, 100) / 100;
  const c = (1 - Math.abs(2 * ll - 1)) * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = ll - c / 2;
  let r = 0, g = 0, b = 0;
  if (hh < 60) [r, g, b] = [c, x, 0];
  else if (hh < 120) [r, g, b] = [x, c, 0];
  else if (hh < 180) [r, g, b] = [0, c, x];
  else if (hh < 240) [r, g, b] = [0, x, c];
  else if (hh < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const toByte = (v: number): number => Math.round((v + m) * 255);
  return `#${((1 << 24) | (toByte(r) << 16) | (toByte(g) << 8) | toByte(b)).toString(16).slice(1)}`;
}

function harmonyOffsets(mode: HarmonyMode): number[] {
  switch (mode) {
    case 'analogous': return [-30, 0, 30];
    case 'complementary': return [0, 180];
    case 'triadic': return [0, 120, 240];
    case 'split': return [0, 150, 210];
  }
}

export interface ColorWheelOptions {
  initialHex: string;
  onPreview: (hex: string) => void;
  onCommit: (hex: string) => void;
}

export interface ColorWheelHandle {
  element: HTMLElement;
  setColor(hex: string): void;
  destroy(): void;
}

/**
 * Compact interactive color wheel panel displayed beside the right-click context
 * menu (vanilla DOM port of R-node's `ColorWheelPanel.tsx`).
 */
export function createColorWheelPanel(opts: ColorWheelOptions): ColorWheelHandle {
  let hsl = hexToHsl(opts.initialHex);
  let mode: HarmonyMode = 'analogous';
  let dragMode: 'disc' | 'ring' | null = null;
  let latestHex = normHex(opts.initialHex) ?? '#6c68c9';

  const panel = el('div', 'ctx-color-wheel-panel');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Color wheel');
  panel.addEventListener('pointerdown', (e) => e.stopPropagation());

  const stage = el('div', 'cw-stage');
  stage.style.width = `${WHEEL_SIZE}px`;
  stage.style.height = `${WHEEL_SIZE}px`;

  const ring = el('div', 'cw-ring');
  ring.style.webkitMask = `radial-gradient(farthest-side, transparent calc(100% - ${RING_THICKNESS}px), #000 calc(100% - ${RING_THICKNESS - 1}px))`;
  ring.style.mask = `radial-gradient(farthest-side, transparent calc(100% - ${RING_THICKNESS}px), #000 calc(100% - ${RING_THICKNESS - 1}px))`;

  const disc = el('div', 'cw-disc');
  disc.style.width = `${DISC_SIZE}px`;
  disc.style.height = `${DISC_SIZE}px`;
  disc.style.left = `${RING_THICKNESS + RING_GAP}px`;
  disc.style.top = `${RING_THICKNESS + RING_GAP}px`;
  const discLight = el('div', 'cw-disc-light');
  disc.appendChild(discLight);

  const subDotsHost = el('div', 'cw-sub-dots');
  const mainDot = el('span', 'cw-dot-main');
  const ringDot = el('span', 'cw-dot-ring');
  stage.append(ring, disc, subDotsHost, mainDot, ringDot);

  const harmonyHead = el('div', 'cw-harmony-head');
  const select = el('select', 'cw-harmony-select') as HTMLSelectElement;
  select.setAttribute('aria-label', 'Color harmony');
  for (const [val, label] of [
    ['analogous', 'Analogous'],
    ['complementary', 'Complementary'],
    ['triadic', 'Triadic'],
    ['split', 'Split'],
  ] as const) {
    const o = el('option', undefined, label) as HTMLOptionElement;
    o.value = val;
    select.appendChild(o);
  }
  select.value = mode;
  select.addEventListener('change', () => {
    mode = select.value as HarmonyMode;
    syncUi();
  });

  const randBtn = el('button', 'cw-rand-btn', 'Random') as HTMLButtonElement;
  randBtn.type = 'button';
  randBtn.title = 'Random harmonious color';
  randBtn.addEventListener('click', () => {
    hsl = {
      h: Math.floor(Math.random() * 360),
      s: 48 + Math.floor(Math.random() * 36),
      l: 46 + Math.floor(Math.random() * 20),
    };
    latestHex = hslToHex(hsl.h, hsl.s, hsl.l);
    syncUi();
    opts.onCommit(latestHex);
  });
  harmonyHead.append(select, randBtn);

  const swatchesEl = el('div', 'cw-swatches');
  swatchesEl.setAttribute('role', 'group');
  swatchesEl.setAttribute('aria-label', 'Harmony swatches');

  const hexRow = el('div', 'cw-hex-row');
  const hexDot = el('span', 'cw-hex-dot');
  const hexHash = el('span', 'cw-hex-hash', '#');
  const hexInput = el('input', 'cw-hex-input') as HTMLInputElement;
  hexInput.setAttribute('aria-label', 'Hex color');
  hexInput.maxLength = 7;
  hexInput.addEventListener('input', () => {
    hexInput.value = hexInput.value.replace(/[^0-9a-fA-F#]/g, '');
  });
  const applyHexDraft = (): void => {
    const parsed = normHex(hexInput.value);
    if (!parsed) {
      hexInput.value = latestHex.slice(1).toUpperCase();
      return;
    }
    hsl = hexToHsl(parsed);
    latestHex = parsed;
    syncUi();
    opts.onCommit(parsed);
  };
  hexInput.addEventListener('blur', applyHexDraft);
  hexInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      applyHexDraft();
      hexInput.blur();
    }
  });
  hexRow.append(hexDot, hexHash, hexInput);

  panel.append(stage, harmonyHead, swatchesEl, hexRow);

  const center = WHEEL_SIZE / 2;
  const dotPos = (hDeg: number, sat: number): { x: number; y: number } => {
    const rad = (hDeg * Math.PI) / 180;
    const r = (sat / 100) * DISC_R;
    return { x: center + Math.sin(rad) * r, y: center - Math.cos(rad) * r };
  };

  function syncUi(): void {
    latestHex = hslToHex(hsl.h, hsl.s, hsl.l);
    const lFrac = (hsl.l - MIN_L) / (MAX_L - MIN_L);
    const ringRad = lFrac * Math.PI;
    ringDot.style.left = `${center + Math.sin(ringRad) * RING_R}px`;
    ringDot.style.top = `${center - Math.cos(ringRad) * RING_R}px`;

    ring.style.background = `conic-gradient(from 0deg, ${hslToHex(hsl.h, hsl.s, MIN_L)} 0deg, ${hslToHex(hsl.h, hsl.s, 50)} 90deg, ${hslToHex(hsl.h, hsl.s, MAX_L)} 180deg, ${hslToHex(hsl.h, hsl.s, 50)} 270deg, ${hslToHex(hsl.h, hsl.s, MIN_L)} 360deg)`;
    discLight.style.background = hsl.l >= 50
      ? `rgba(255, 255, 255, ${((hsl.l - 50) / 50) * 0.72})`
      : `rgba(0, 0, 0, ${((50 - hsl.l) / 50) * 0.78})`;

    const mp = dotPos(hsl.h, hsl.s);
    mainDot.style.left = `${mp.x}px`;
    mainDot.style.top = `${mp.y}px`;
    mainDot.style.background = latestHex;

    const swatches = harmonyOffsets(mode).map((deg) => {
      const h = (hsl.h + deg + 360) % 360;
      return { deg, h, hex: hslToHex(h, hsl.s, hsl.l) };
    });

    subDotsHost.replaceChildren(
      ...swatches
        .filter((sw) => sw.deg !== 0)
        .map((sw) => {
          const p = dotPos(sw.h, hsl.s);
          const dot = el('span', 'cw-dot-sub');
          dot.style.left = `${p.x}px`;
          dot.style.top = `${p.y}px`;
          return dot;
        }),
    );

    swatchesEl.replaceChildren(
      ...swatches.map((sw) => {
        const b = el('button', `cw-swatch${sw.deg === 0 ? ' is-main' : ''}`, sw.hex.slice(1).toUpperCase()) as HTMLButtonElement;
        b.type = 'button';
        b.style.background = sw.hex;
        b.style.color = readableOn(sw.hex);
        b.title = `Apply ${sw.hex.toUpperCase()}`;
        b.addEventListener('click', (ev) => {
          ev.stopPropagation();
          hsl = hexToHsl(sw.hex);
          latestHex = sw.hex;
          syncUi();
          opts.onCommit(sw.hex);
        });
        return b;
      }),
    );

    hexDot.style.background = latestHex;
    if (document.activeElement !== hexInput) {
      hexInput.value = latestHex.slice(1).toUpperCase();
    }
  }

  const updateFromPointer = (clientX: number, clientY: number, kind: 'disc' | 'ring'): void => {
    const rect = stage.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = clientX - cx;
    const dy = clientY - cy;
    if (kind === 'ring') {
      const angle = Math.atan2(dx, -dy);
      const t = Math.abs(angle) / Math.PI;
      hsl = { ...hsl, l: clamp(Math.round(MIN_L + t * (MAX_L - MIN_L)), MIN_L, MAX_L) };
    } else {
      let deg = (Math.atan2(dx, -dy) * 180) / Math.PI;
      if (deg < 0) deg += 360;
      const dist = Math.min(DISC_R, Math.hypot(dx, dy));
      hsl = { ...hsl, h: Math.round(deg) % 360, s: clamp(Math.round((dist / DISC_R) * 100), 0, 100) };
    }
    syncUi();
    opts.onPreview(latestHex);
  };

  stage.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const rect = stage.getBoundingClientRect();
    const dist = Math.hypot(e.clientX - (rect.left + rect.width / 2), e.clientY - (rect.top + rect.height / 2));
    dragMode = dist > DISC_R + RING_GAP / 2 ? 'ring' : 'disc';
    stage.setPointerCapture(e.pointerId);
    updateFromPointer(e.clientX, e.clientY, dragMode);
  });

  stage.addEventListener('pointermove', (e) => {
    if (!dragMode) return;
    updateFromPointer(e.clientX, e.clientY, dragMode);
  });

  const finishDrag = (e: PointerEvent): void => {
    if (!dragMode) return;
    dragMode = null;
    try {
      if (stage.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    opts.onCommit(latestHex);
  };
  stage.addEventListener('pointerup', finishDrag);
  stage.addEventListener('pointercancel', finishDrag);

  syncUi();

  return {
    element: panel,
    setColor(hex: string): void {
      const parsed = normHex(hex);
      if (!parsed) return;
      hsl = hexToHsl(parsed);
      syncUi();
    },
    destroy(): void {
      panel.remove();
    },
  };
}
