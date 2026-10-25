/**
 * The brush settings each painting tool was last left with, kept across
 * sessions in this browser.
 *
 * Every tool registers what it wants kept, and everything registered is
 * written together: shortly after an edit, and again when the page is hidden
 * or closed, which also catches the changes made from outside the panels (the
 * bracket keys, the eyedropper picking a colour).
 */

const PREFIX = 'lossy-layers.brush.';

const kept = new Map<string, () => object>();
let timer: number | null = null;

/**
 * `defaults` with whatever was stored under `key` laid over it. Only fields the
 * defaults have, with the same type, are taken: a setting removed or retyped
 * since it was stored falls back to its default instead of breaking the brush.
 */
export function recall<T extends object>(key: string, defaults: T): T {
  let stored: unknown = null;
  try {
    stored = JSON.parse(localStorage.getItem(PREFIX + key) ?? 'null');
  } catch {
    // Storage can be unavailable in private or embedded contexts.
  }
  if (!stored || typeof stored !== 'object') return defaults;
  const out = { ...defaults } as Record<string, unknown>;
  for (const [k, v] of Object.entries(stored as Record<string, unknown>)) {
    if (k in out && typeof v === typeof out[k] && (typeof v !== 'number' || Number.isFinite(v))) out[k] = v;
  }
  return out as T;
}

/** Keep `get()` under `key` from now on. */
export function remember(key: string, get: () => object): void {
  kept.set(key, get);
}

/** Write everything kept, now. */
export function persistNow(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  for (const [key, get] of kept) {
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(get()));
    } catch {
      // Still works for this session.
    }
  }
}

/** Write everything kept once edits settle, so a dragged slider is one write. */
export function persistSoon(): void {
  if (timer !== null) clearTimeout(timer);
  timer = window.setTimeout(persistNow, 400);
}

addEventListener('pagehide', persistNow);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') persistNow();
});
