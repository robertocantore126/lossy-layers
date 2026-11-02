import type { Rect } from './rect';
import { tracer } from './trace';

/** Who put new pixels on the screen: this thread, the view workers, or the GPU engine. */
export type RedrawRoute = 'sync' | 'worker' | 'engine';

type Listener = (area: Rect | 'all', route: RedrawRoute) => void;
const listeners = new Set<Listener>();

/**
 * Report a document area whose pixels on screen were just replaced ('all':
 * the whole view). The redraw overlay draws it, and a running trace keeps it
 * as a `redraw` event, so a picture can be checked against what was meant to
 * be redrawn: a layer missing where nothing was redrawn is a damage bug, one
 * missing inside a redrawn area is a rendering bug.
 */
export function reportRedraw(area: Rect | 'all', route: RedrawRoute): void {
  if (tracer.enabled) tracer.instant('redraw', 'render', { route, area: area === 'all' ? 'all' : { x: Math.round(area.x), y: Math.round(area.y), w: Math.round(area.w), h: Math.round(area.h) } });
  for (const fn of listeners) fn(area, route);
}

export function onRedraw(fn: Listener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
