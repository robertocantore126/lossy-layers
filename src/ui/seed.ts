import type { Store } from '../core/store';

/**
 * The size every document opens at, before anything is loaded.
 *
 * One square, and the one social posts are made at, so the first thing on
 * screen is already the shape most of this work ends up in rather than a
 * placeholder to be fixed. The New document dialog opens on the same number.
 */
export const DEFAULT_DOC_SIZE = 1080;

/** The sheet the app opens on, and every page added to it: plain white paper. */
export const DEFAULT_SHEET = '#ffffff';

/**
 * Opens the app on a blank white sheet: one Background layer filled white,
 * white matte, as a new page of a notebook is. The fill is remembered by the
 * store, so pages added later are white too.
 */
export function seedDocument(store: Store): void {
  store.newDocument(DEFAULT_DOC_SIZE, DEFAULT_DOC_SIZE, DEFAULT_SHEET, DEFAULT_SHEET);
}
