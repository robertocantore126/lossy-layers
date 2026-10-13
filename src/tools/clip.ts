import { ctx2d, resizeCanvas } from '../core/canvas';
import { maskToLayerSpace } from '../core/selection';
import type { Store } from '../core/store';
import type { Layer } from '../core/types';

/**
 * The selection in a layer's own pixel grid, for tools that paint: with a
 * selection active, paint lands inside it only (soft edges included), as in
 * every editor. Null when nothing is selected.
 *
 * Taken once at pointer-down, because the stroke is one gesture against the
 * selection as it was when it began.
 */
export function selectionClip(store: Store, layer: Layer): HTMLCanvasElement | null {
  const sel = store.selection.mask;
  return sel ? maskToLayerSpace(sel, layer, store.doc) : null;
}

/**
 * `buffer` cut to `clip`, drawn into `scratch` (reused across frames).
 *
 * The buffer itself is never clipped in place: a stroke keeps adding to it,
 * and clipping a feathered edge once per frame would multiply that edge down
 * a little more every time.
 */
export function clipped(buffer: HTMLCanvasElement, clip: HTMLCanvasElement, scratch: HTMLCanvasElement, originX = 0, originY = 0): HTMLCanvasElement {
  resizeCanvas(scratch, buffer.width, buffer.height);
  const c = ctx2d(scratch);
  c.save();
  c.globalCompositeOperation = 'copy';
  c.drawImage(buffer, 0, 0);
  c.globalCompositeOperation = 'destination-in';
  c.drawImage(clip, -originX, -originY);
  c.restore();
  return scratch;
}
