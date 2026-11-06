import { ctx2d, newReadableCanvas } from '../core/canvas';
import { guidedFilter } from './guided';
import GuidedWorker from './guided.worker?worker&inline';
import type { Size } from '../core/types';

/*
 * Edge refinement for the models' masks: a colour guided filter (He, Sun and
 * Tang), in its fast form.
 *
 * The models answer coarser than the picture. SAM's mask is 256 cells across
 * the longer side, so on a 1080-pixel picture one cell is four pixels and the
 * edge lands anywhere inside it; BiRefNet reads the picture at 1024. Upscaling
 * either one gives an edge that is soft, or stepped, where the picture's own
 * edge is sharp. The guided filter moves the mask's edge onto the picture's:
 * within a window, the output is a linear function of the picture's colour,
 * fitted to the mask. Where the mask is flat, inside or outside an object, the
 * fit is the mask itself, so only the band along the edge changes, and only
 * towards edges that are really in the picture.
 *
 * The fast form fits on a subsampled grid and applies the fit at full
 * resolution, which keeps it to a few tens of milliseconds on a large crop.
 */

export interface Rect { x: number; y: number; width: number; height: number }

/**
 * `mask` (document-sized) with its edges moved onto the edges of `guide`.
 *
 * `guide` covers `rect` of the document at the document's scale. `cell` is the
 * size, in document pixels, of one pixel of the model's answer: the filter
 * reaches about one and a half cells either side of the edge, which is as far
 * as the true edge can be from the one the model drew.
 *
 * `binarize` decides inside or outside at half before filtering. SAM's soft
 * answer has broad half-confident plateaus away from any edge, and filtering
 * those only smooths them into a half-selected haze; decided first, the
 * filter is left with the one thing it is good at, the edge.
 */
export function refineMask(
  mask: HTMLCanvasElement,
  guide: HTMLCanvasElement,
  rect: Rect,
  doc: Size,
  cell: number,
  binarize = false,
): HTMLCanvasElement {
  const r = Math.max(2, Math.ceil(cell * 1.5));

  // Only the band round the mask can change: work on its bounds, plus reach.
  const full = ctx2d(mask).getImageData(rect.x, rect.y, rect.width, rect.height).data;
  let x0 = rect.width, y0 = rect.height, x1 = -1, y1 = -1;
  for (let y = 0; y < rect.height; y++) {
    for (let x = 0; x < rect.width; x++) {
      if (full[(y * rect.width + x) * 4 + 3]! > 0) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return mask;
  x0 = Math.max(0, x0 - 3 * r); y0 = Math.max(0, y0 - 3 * r);
  x1 = Math.min(rect.width - 1, x1 + 3 * r); y1 = Math.min(rect.height - 1, y1 + 3 * r);
  const W = x1 - x0 + 1;
  const H = y1 - y0 + 1;

  const img = ctx2d(guide).getImageData(x0, y0, W, H).data;
  return place(mask, doc, rect, x0, y0, W, H, guidedFilter(full, rect.width, img, x0, y0, W, H, r, binarize));
}

/** `mask` on a new document-sized canvas with the window `x0, y0, W × H` replaced by `alpha`. */
function place(mask: HTMLCanvasElement, doc: Size, rect: Rect, x0: number, y0: number, W: number, H: number, alpha: Uint8ClampedArray): HTMLCanvasElement {
  const out = newReadableCanvas(doc.width, doc.height);
  const oc = ctx2d(out);
  oc.drawImage(mask, 0, 0);
  oc.putImageData(new ImageData(alpha as Uint8ClampedArray<ArrayBuffer>, W, H), rect.x + x0, rect.y + y0);
  return out;
}

let worker: Worker | null = null;
let seq = 0;
const waiting = new Map<number, (alpha: Uint8ClampedArray) => void>();

/**
 * `refineMask`, with the filter in a worker: the page reads and writes the
 * pixels (a few milliseconds) and stays free while the arithmetic runs. Falls
 * back to the page when there is no worker to be had.
 */
export async function refineMaskAsync(
  mask: HTMLCanvasElement,
  guide: HTMLCanvasElement,
  rect: Rect,
  doc: Size,
  cell: number,
  binarize = false,
): Promise<HTMLCanvasElement> {
  const r = Math.max(2, Math.ceil(cell * 1.5));

  // Only the band round the mask can change: work on its bounds, plus reach.
  const full = ctx2d(mask).getImageData(rect.x, rect.y, rect.width, rect.height).data;
  let x0 = rect.width, y0 = rect.height, x1 = -1, y1 = -1;
  for (let y = 0; y < rect.height; y++) {
    for (let x = 0; x < rect.width; x++) {
      if (full[(y * rect.width + x) * 4 + 3]! > 0) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return mask;
  x0 = Math.max(0, x0 - 3 * r); y0 = Math.max(0, y0 - 3 * r);
  x1 = Math.min(rect.width - 1, x1 + 3 * r); y1 = Math.min(rect.height - 1, y1 + 3 * r);
  const W = x1 - x0 + 1;
  const H = y1 - y0 + 1;

  const img = ctx2d(guide).getImageData(x0, y0, W, H).data;
  let alpha: Uint8ClampedArray;
  try {
    if (!worker) {
      worker = new GuidedWorker();
      worker.onmessage = (e: MessageEvent<{ id: number; alpha: Uint8ClampedArray }>) => { waiting.get(e.data.id)?.(e.data.alpha); waiting.delete(e.data.id); };
      worker.onerror = () => { worker = null; };
    }
    const id = ++seq, w = worker;
    alpha = await new Promise<Uint8ClampedArray>((resolve) => {
      waiting.set(id, resolve);
      w.postMessage({ id, full, fullW: rect.width, img, x0, y0, W, H, r, binarize }, [full.buffer, img.buffer]);
    });
  } catch {
    return refineMask(mask, guide, rect, doc, cell, binarize);
  }
  return place(mask, doc, rect, x0, y0, W, H, alpha);
}
