import dejavuUrl from '../assets/fonts/DejaVuSans.ttf?url';
import { DEFAULT_FONT, registerFontFile } from './fontEngine';

/*
 * The font files that ship with the app, kept apart from fontEngine.ts: the
 * view and tile workers import the compositor, which imports the engine, and
 * must not carry 750 KB of font with them.
 */

let bundled: Promise<void> | null = null;
/** The fonts that ship with the app. Safe to call more than once. */
export function loadBundledFonts(): Promise<void> {
  return bundled ??= fetch(dejavuUrl).then((r) => r.arrayBuffer()).then((b) => registerFontFile(DEFAULT_FONT, b)).catch((e) => { console.warn('bundled font not loaded:', e); });
}
