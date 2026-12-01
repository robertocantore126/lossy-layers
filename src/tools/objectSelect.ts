import { boundsOf, drawPlaced, placementOf } from '../core/transform';
import type { StrokeSample } from '../core/brush';
import { ctx2d, formatBytes, newReadableCanvas } from '../core/canvas';
import { blurMask, type SelectionOp, type SelectionSnapshot } from '../core/selection';
import type { TiledSurface } from '../core/tiles/surface';
import type { PointerMods, Size } from '../core/types';
import { refineMask, refineMaskAsync } from '../segment/refine';
import { SEGMENT_MODELS, type SegmentModel, type SegmentResult } from '../segment/types';
import { button, checkbox, chipRow, el, hint, row } from '../ui/controls';
import { commitSelection, opButtons, opFor, replaceCommitted } from './selectionKit';
import type { SelectionGuide, Tool, ToolContext } from './types';
import { flag } from '../core/flags';
import { tiledSelection } from '../core/selectionTiles';
import { objectMaskSurface, sourcePoint, tiledObjectSource, type ObjectSource } from './objectSource';

/*
 * Object Selection, as Photoshop's works: one tool, one answer, no choice of
 * model. A rectangle or a lasso round something is a pointer, not a boundary,
 * and the tool decides what it pointed at.
 *
 *   1. The pointer pass. When the shape is drawn round most of the picture's
 *      subject (WHOLE_SHARE of it, and a quarter of the shape full), the
 *      subject is the answer: the subject cut to a loose reach round the
 *      shape, and to its own connected part, so a figure and a stray salient
 *      blob are not one selection. SAM is not asked — a figure-sized box is
 *      what it answers worst.
 *   2. The instance pass. Otherwise SAM reads the object under the shape, read
 *      close up (see `closeUp`), kept off the background when the shape sits
 *      on the subject (see `keepOffBackground`), and cut tightly to the shape.
 *   3. The depth pass. What the instance answer caught from behind the object
 *      is dropped: the depth map says which of its pixels sit clearly farther
 *      back than the object's own body, and those belong to whatever the
 *      object is in front of. Colour used to decide this and colour did worse
 *      — a filigree statue's own texture out-sharpens its silhouette — and
 *      Photoshop has no colour-segmentation stage either: the model decides
 *      what is selected, the picture only refines the edge.
 *
 * Each pass is gated by a constant measured against Photoshop, not scored: a
 * score would need a calibration this repository does not have, while a gate
 * that fails simply falls through to the pass below it, which is the shape
 * Photoshop's own behaviour has and a score only imitates.
 *
 * - Object Finder on: hovering highlights the object under the pointer, a
 *   click selects it.
 * - Shift adds, Alt subtracts (Alt-drag round a part to take it away),
 *   Shift+Alt intersects; otherwise the options bar's mode applies.
 * - Select Subject reads the whole picture with the saliency model.
 *
 * `?debug` in the URL brings back the chip that forces one pass, for
 * reproducing an older measurement; the shipped tool never shows it.
 */

type Mode = 'rectangle' | 'lasso';

/** Below this many screen pixels a press is a click, not a drag. */
const CLICK_PX = 4;
/** Hover decodes are skipped for moves shorter than this, in document pixels. */
const HOVER_STEP = 6;

/** Coverage at or above this is inside an object. */
const SOLID = 128;

/**
 * Alpha at which a pixel belongs to a blob rather than to the haze between
 * blobs.
 *
 * `keepConnected` walks the saliency answer to find which blobs the shape
 * landed on. Walking through every pixel above nought crossed the faint haze
 * that joins one blob to the next, so an object outside the shape but inside
 * SPILL came back with it (B5). The fill now crosses only solid mask, and a
 * second pass keeps the soft rim around what it reached.
 */
const CONNECT_FLOOR = 8;

/** How far apart the two sides of a depth split must be, as a share of the whole range. */
const DEPTH_GAP = 0.18;
/** The share of an answer that may sit behind the object, or the split is not believed. */
const DEPTH_BEHIND_MIN = 0.15;
const DEPTH_BEHIND_MAX = 0.6;
/** A trim leaving less than this share of the answer is a split gone wrong, not an object. */
const DEPTH_KEPT_MIN = 0.25;
/**
 * How much of the gap between the two sides depth has to jump across the line
 * the split falls on.
 *
 * The depth map is spread over each crop's own range, so an object filling the
 * crop always spans it: a face's nose and cheeks pass DEPTH_GAP as easily as a
 * statue and the shirt behind it. What tells them apart is the line between
 * the two sides — a step there for two objects, a slope for one. On a
 * body-painted portrait every split the gates above allowed was one object
 * (a face, a head, a stone), and each measured a jump of 0.10–0.35 of the gap.
 */
const DEPTH_STEP = 0.5;

/** The share of the picture's subject a box must hold to be answered with the whole subject. */
const WHOLE_SHARE = 0.6;

/**
 * How much bigger than the shape the subject may be and still be the thing the
 * shape surrounds.
 *
 * A majority share is not enough, and a photograph showed why: a box drawn
 * round a statue held against a man's chest held 62 % of the subject — over
 * WHOLE_SHARE — while the subject was the man, 1.19 times the box's area, with
 * bounds spanning the whole frame. Answered from the share alone, the tool
 * returned the man, arms and all, and never asked SAM, which had the statue.
 * A subject larger than the shape is a subject the shape sits inside, and a
 * shape inside something is a pointer at a part of it, not at the whole.
 */
const FITS = 1.1;

/** How far past the drawn shape SAM's answer may run, as a share of the shape's size each way. */
const SPILL = 0.5;

/** Tolerance a tight cut allows past the drawn shape, as a share of its long side (4 px at least). */
const TOLERANCE = 0.03;

/** Below this share of the shape, an instance answer is a sliver of it rather than an object in it. */
const MIN_COVER = 0.05;

/** Below this share of the shape's own area, the picture's subject is not what the shape surrounds. */
const SUBJECT_FILL = 0.25;

/**
 * The side the picture's subject is counted at, when the picture is larger.
 *
 * The counts taken over the subject are shares of each other and of the box,
 * and a share survives a sampling step unchanged: a mask read at 1024 on its
 * long side still answers to a percent. Reading the mask's own pixels instead
 * costs a 96 MB readback and 24 million iterations on the main thread on
 * 24 MP, right after the model has answered — a stall the user reads as the
 * model being slow, with no frame and no progress to show for it.
 */
const SUBJECT_SAMPLE_SIDE = 1024;

/**
 * The soft edge SAM's answers are given, as a blur radius in document pixels.
 *
 * Photoshop's Object Selection is not crisp: its masks ramp from 10 % to 90 %
 * over 6–9 pixels, the same on a 1000-pixel and a 2548-pixel picture, so the
 * width is in document pixels rather than a share of the picture. SAM's answer
 * after edge refinement ramps over about 1.5. A blur of 2.5 brings it to about
 * 7. The subject model's answers are already that soft and are left alone;
 * Hard Edge thresholds afterwards, as it always did.
 *
 * The answer is choked by a pixel before the blur (see `softEdge`): a blur
 * alone spreads coverage outward onto the background as far as inward, and
 * round red hair against a white wall that showed as a pale fringe — 40 % more
 * of the wall's light taken in than by the sharp mask. Choked first, the soft
 * edge is as wide and takes in no more than the sharp mask did.
 */
const EDGE_SOFTNESS = 2.5;

/** Holes inside an instance answer smaller than this share of it are filled (see `fillHoles`). */
const HOLE_SHARE = 0.15;

/** Below this share of SAM's answer on the subject, SAM found something else and keeps its own edge. */
const OFF_SUBJECT = 0.5;

/**
 * The cascade's gates, as the numbers this file actually uses.
 *
 * Exported for `scripts/selection-bench.html`, which prints each measured share
 * beside the constant it was compared against: the bench exists to say which
 * threshold a mistake came from, and a second copy of these values in the bench
 * would quietly start lying the first time one was tuned.
 */
export const GATES = {
  wholeShare: WHOLE_SHARE,
  subjectFill: SUBJECT_FILL,
  fits: FITS,
  spill: SPILL,
  tolerance: TOLERANCE,
  minCover: MIN_COVER,
  depthGap: DEPTH_GAP,
  depthKeptMin: DEPTH_KEPT_MIN,
} as const;

/** The `?debug` build: the pass chip, for reproducing an older measurement. */
const DEBUG = (() => {
  try {
    return new URLSearchParams(location.search).has('debug');
  } catch {
    return false;
  }
})();

/** The tolerance a tight cut allows, in document pixels. */
const tolerance = (box: [number, number, number, number]): number =>
  Math.max(Math.max(box[2] - box[0], box[3] - box[1]) * TOLERANCE, 4);

/**
 * The shape somebody drew, as a document-sized mask: a box, or a closed lasso.
 *
 * It is both the question — which objects are these? — and the answer of last
 * resort, when no object can be found under it at all.
 */
function drawnRegion(
  box: [number, number, number, number],
  lasso: readonly number[] | null,
  w: number,
  h: number,
): HTMLCanvasElement {
  const out = newReadableCanvas(w, h);
  const c = ctx2d(out);
  c.fillStyle = '#ffffff';
  if (lasso) {
    c.beginPath();
    c.moveTo(lasso[0]!, lasso[1]!);
    for (let i = 2; i < lasso.length - 1; i += 2) c.lineTo(lasso[i]!, lasso[i + 1]!);
    c.closePath();
    // Even-odd, the same rule a lasso selection is filled by: a lasso can cross
    // itself, and the overlap is what people expect to be left out.
    c.fill('evenodd');
    return out;
  }
  const [x0, y0, x1, y1] = box;
  c.fillRect(x0, y0, x1 - x0, y1 - y0);
  return out;
}

interface Rect { x: number; y: number; width: number; height: number }

/**
 * What the models look at: `canvas` is the document's `rect`, at its size.
 *
 * Sampling one layer gives the models that layer's pixels only, cut to the
 * part of the document it covers. Handing them the layer on a document-sized
 * canvas instead put it on a sea of transparent black, and the saliency model
 * — asked what stands out — answered with the layer's own rectangle.
 */
interface Source extends ObjectSource {}

/** Depth maps of recent close-ups: the one encoded ahead while a box was dragged costs nothing at release. */
const depthMaps = new Map<string, Promise<{ width: number; height: number; data: Uint8Array } | null>>();

const isWhole = (r: Rect, doc: Size): boolean => r.x === 0 && r.y === 0 && r.width === doc.width && r.height === doc.height;

/** A mask covering `rect`, at any resolution, put in its place on a document-sized canvas. */
function placed(mask: HTMLCanvasElement, rect: Rect, doc: Size): HTMLCanvasElement {
  // Only a mask that is already the document's size can be passed through:
  // SAM answers at its own resolution even about the whole document, and
  // everything downstream reads masks in document pixels. Passing a 1024-wide
  // answer through on a 2548-wide document put the selection, shrunk, in the
  // top-left corner.
  if (isWhole(rect, doc) && mask.width === doc.width && mask.height === doc.height) return mask;
  const out = newReadableCanvas(doc.width, doc.height);
  const c = ctx2d(out);
  c.imageSmoothingQuality = 'high';
  c.drawImage(mask, rect.x, rect.y, rect.width, rect.height);
  return out;
}

/** `source` cut to `region`, both document-sized. */
function restrictTo(source: HTMLCanvasElement, region: HTMLCanvasElement, doc: Size): HTMLCanvasElement {
  const out = newReadableCanvas(doc.width, doc.height);
  const c = ctx2d(out);
  c.imageSmoothingQuality = 'high';
  c.drawImage(source, 0, 0, doc.width, doc.height);
  c.globalCompositeOperation = 'destination-in';
  c.drawImage(region, 0, 0);
  return out;
}

/**
 * `mask` cut to the parts of it that stand on `seed`.
 *
 * A saliency answer is a set of blobs, not an object: asked about a picture it
 * returns the figure, and also whatever else it found salient anywhere in the
 * frame. Cut only to a reach round the shape, a distant patch inside that
 * reach comes along with the figure, and Photoshop never does that — its
 * selection of a person is the person. So the answer is flood-filled from the
 * shape itself, 8-connected, and everything the fill never reaches is
 * dropped. Coverage is what is flooded (alpha above nought, not above half):
 * a soft edge a fraction of the way in still belongs to the figure.
 */
function keepConnected(mask: HTMLCanvasElement, seed: HTMLCanvasElement, within?: readonly number[]): HTMLCanvasElement {
  const w = mask.width;
  const h = mask.height;
  // Only the box the two masks can hold anything in is read: both were cut
  // to the drawn shape (or its reach), so outside it the fill has no seed and
  // nothing to reach. Reading the whole document instead was two 4096²
  // getImageData calls, 92 ms and 47 ms, at the release of every selection.
  const x0 = within ? Math.max(0, Math.floor(within[0]!) - 2) : 0;
  const y0 = within ? Math.max(0, Math.floor(within[1]!) - 2) : 0;
  const x1 = within ? Math.min(w, Math.ceil(within[2]!) + 2) : w;
  const y1 = within ? Math.min(h, Math.ceil(within[3]!) + 2) : h;
  const rw = x1 - x0, rh = y1 - y0;
  if (rw <= 0 || rh <= 0) return mask;
  const m = ctx2d(mask).getImageData(x0, y0, rw, rh);
  const s = seed.width === w && seed.height === h ? ctx2d(seed).getImageData(x0, y0, rw, rh).data : null;
  const a = m.data;
  const n = rw * rh;
  const stack = new Int32Array(n);
  const seen = new Uint8Array(n);
  let sp = 0;
  for (let i = 0; i < n; i++) {
    if (a[i * 4 + 3]! >= CONNECT_FLOOR && (!s || s[i * 4 + 3]! > 0)) {
      seen[i] = 1;
      stack[sp++] = i;
    }
  }
  while (sp) {
    const i = stack[--sp]!;
    const x = i % rw;
    const y = (i - x) / rw;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= rh) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx;
        if (nx < 0 || nx >= rw) continue;
        const j = ny * rw + nx;
        if (seen[j] || a[j * 4 + 3]! < CONNECT_FLOOR) continue;
        seen[j] = 1;
        stack[sp++] = j;
      }
    }
  }
  // Keep the soft rim of what the fill reached: a pixel or two below the
  // floor is the object's own edge, while the haze beyond it is what would
  // walk on to its neighbour.
  const keep = seen.slice();
  for (let i = 0; i < n; i++) {
    if (!seen[i]) continue;
    const x = i % rw;
    const y = (i - x) / rw;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= rh) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx;
        if (nx < 0 || nx >= rw) continue;
        const j = ny * rw + nx;
        if (!keep[j] && a[j * 4 + 3]! > 0) keep[j] = 1;
      }
    }
  }
  for (let i = 0; i < n; i++) if (!keep[i]) a[i * 4 + 3] = 0;
  const out = newReadableCanvas(w, h);
  ctx2d(out).putImageData(m, x0, y0);
  return out;
}

/**
 * `mask` choked by one pixel, then blurred by `radius` (see EDGE_SOFTNESS).
 *
 * `within`, when given, is where the mask can be non-empty (it was just cut
 * to that box): only that part is read and choked. Reading and scanning the
 * whole document for it held the page for tens of milliseconds a pass on a
 * 2500-pixel picture, twice per answer.
 */
function softEdge(mask: HTMLCanvasElement, radius: number, doc: Size, within?: readonly number[]): HTMLCanvasElement {
  const W = mask.width, H = mask.height;
  const rx0 = within ? Math.max(0, Math.floor(within[0]!) - 2) : 0, ry0 = within ? Math.max(0, Math.floor(within[1]!) - 2) : 0;
  const rx1 = within ? Math.min(W, Math.ceil(within[2]!) + 2) : W, ry1 = within ? Math.min(H, Math.ceil(within[3]!) + 2) : H;
  const w = rx1 - rx0, h = ry1 - ry0;
  if (w <= 0 || h <= 0) return mask;
  const c = ctx2d(mask);
  const img = c.getImageData(rx0, ry0, w, h);
  const a = img.data;
  const src = new Uint8Array(w * h);
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let i = 0; i < w * h; i++) {
    src[i] = a[i * 4 + 3]!;
    if (!src[i]) continue;
    const x = i % w, y = (i - x) / w;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) return mask;
  const choked = newReadableCanvas(W, H);
  const out = ctx2d(choked).createImageData(w, h);
  // Only the mask's own bounds are touched: the rest is empty and stays so.
  // At the window's edge the neighbour outside is the document's (`rx0 + x`).
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * w + x;
      let m = src[i]!;
      if (x > 0) m = Math.min(m, src[i - 1]!); else if (rx0 > 0) m = 0;
      if (x < w - 1) m = Math.min(m, src[i + 1]!); else if (rx1 < W) m = 0;
      if (y > 0) m = Math.min(m, src[i - w]!); else if (ry0 > 0) m = 0;
      if (y < h - 1) m = Math.min(m, src[i + w]!); else if (ry1 < H) m = 0;
      out.data[i * 4 + 3] = m;
    }
  }
  ctx2d(choked).putImageData(out, rx0, ry0);
  return blurMask(choked, radius, doc);
}

/**
 * `mask` with the small holes inside it filled, looked for within `region`.
 *
 * SAM reads a dark fleck on an object as a thing of its own: a box round a
 * green stone came back as the stone with its dark spot cut out, the spot
 * offered as a separate answer. Photoshop answers with the stone, whole. A
 * hole is a run of unselected pixels the mask encloses — one that never
 * reaches the region's border — and only holes under HOLE_SHARE of the
 * object are filled, so the gap in a ring or between an arm and a body stays.
 */
function fillHoles(mask: HTMLCanvasElement, region: [number, number, number, number]): HTMLCanvasElement {
  const x0 = Math.max(0, Math.floor(region[0])), y0 = Math.max(0, Math.floor(region[1]));
  const w = Math.min(mask.width, Math.ceil(region[2])) - x0, h = Math.min(mask.height, Math.ceil(region[3])) - y0;
  if (w < 3 || h < 3) return mask;
  const c = ctx2d(mask);
  const img = c.getImageData(x0, y0, w, h);
  const a = img.data;
  const n = w * h;
  let area = 0;
  for (let i = 0; i < n; i++) if (a[i * 4 + 3]! >= SOLID) area++;
  if (!area) return mask;
  // Label the unselected runs, 4-connected, and fill those that stay inside.
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  const run: number[] = [];
  let filled = false;
  for (let s = 0; s < n; s++) {
    if (seen[s] || a[s * 4 + 3]! >= SOLID) continue;
    let sp = 0, open = false;
    run.length = 0;
    seen[s] = 1;
    stack[sp++] = s;
    while (sp) {
      const i = stack[--sp]!;
      run.push(i);
      const x = i % w, y = (i - x) / w;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) open = true;
      const next = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1];
      for (const j of next) {
        if (j < 0 || seen[j] || a[j * 4 + 3]! >= SOLID) continue;
        seen[j] = 1;
        stack[sp++] = j;
      }
    }
    if (open || run.length > area * HOLE_SHARE) continue;
    for (const i of run) a[i * 4 + 3] = 255;
    filled = true;
  }
  if (!filled) return mask;
  c.putImageData(img, x0, y0);
  return mask;
}

/**
 * The pixels of a mask that the depth map says are clearly behind the rest.
 *
 * `alpha` is the mask's RGBA at `w`×`h`; `depth` is the nearness map, at its
 * own size, 255 nearest. Null when there is no decisive split — which is the
 * usual answer for one object, whose own depth is a slope rather than two
 * populations, and the reason this is safe to run on every instance answer.
 */
function behindByDepth(
  alpha: Uint8ClampedArray,
  depth: { width: number; height: number; data: Uint8Array },
  w: number,
  h: number,
): Uint8Array | null {
  const at = (x: number, y: number): number => {
    const dx = Math.min(depth.width - 1, Math.floor(((x + 0.5) / w) * depth.width));
    const dy = Math.min(depth.height - 1, Math.floor(((y + 0.5) / h) * depth.height));
    return depth.data[dy * depth.width + dx]!;
  };
  const hist = new Uint32Array(256);
  let n = 0, sum = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (alpha[(y * w + x) * 4 + 3]! < SOLID) continue;
      const v = at(x, y);
      hist[v]++;
      sum += v;
      n++;
    }
  }
  if (n < 64) return null;

  // Otsu: the threshold whose two sides are furthest apart in the mean.
  let wB = 0, sumB = 0, best = -1, bestVar = -1;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]!;
    if (!wB) continue;
    const wF = n - wB;
    if (!wF) break;
    sumB += t * hist[t]!;
    const gap = sumB / wB - (sum - sumB) / wF;
    const between = wB * wF * gap * gap;
    if (between > bestVar) { bestVar = between; best = t; }
  }
  if (best < 0) return null;

  let behindN = 0, behindSum = 0;
  for (let t = 0; t <= best; t++) { behindN += hist[t]!; behindSum += t * hist[t]!; }
  const share = behindN / n;
  if (share < DEPTH_BEHIND_MIN || share > DEPTH_BEHIND_MAX) return null;
  // Two populations, not one slope: the means have to be properly apart.
  const meanBehind = behindSum / behindN;
  const meanFront = (sum - behindSum) / (n - behindN);
  if (Math.abs(meanFront - meanBehind) < DEPTH_GAP * 255) return null;

  const far = new Uint8Array(w * h);
  let kept = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (alpha[(y * w + x) * 4 + 3]! < SOLID) continue;
      if (at(x, y) > best) kept++;
      else far[y * w + x] = 1;
    }
  }
  if (kept < n * DEPTH_KEPT_MIN) return null;

  // A step, not a slope: across the line where the split falls, depth has to
  // jump by most of the gap between the two sides' means.
  const k = Math.max(2, Math.round(Math.max(w, h) * 0.015));
  let jumps = 0, jumpSum = 0;
  const inMask = (x: number, y: number): boolean => alpha[(y * w + x) * 4 + 3]! >= SOLID;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!inMask(x, y)) continue;
      const i = y * w + x;
      if (x + k < w && inMask(x + k, y) && far[i] !== far[i + k]) { jumps++; jumpSum += Math.abs(at(x, y) - at(x + k, y)); }
      if (y + k < h && inMask(x, y + k) && far[i] !== far[i + k * w]) { jumps++; jumpSum += Math.abs(at(x, y) - at(x, y + k)); }
    }
  }
  if (!jumps || jumpSum / jumps < DEPTH_STEP * Math.abs(meanFront - meanBehind)) return null;
  return far;
}

class ObjectSelectionTool implements Tool {
  readonly id = 'object-selection';
  readonly label = 'Object Selection';
  readonly icon = '<rect x="4" y="4" width="16" height="16" rx="1" stroke-dasharray="2.5 2"/><path d="M9 16c-1-3 0-7 3-8 3 0 4 3 3 6-1 2-4 3-6 2z" fill="currentColor" fill-opacity=".35"/>';
  readonly shortcut = 'w';
  readonly group = 'wand';
  private op: SelectionOp = 'replace';
  private mode: Mode = 'rectangle';
  private finder = true;
  private allLayers = false;
  private hardEdge = false;
  private refineEdge = true;
  /** CascadePSP on SAM's answers (see `corrected`); off only for measuring against the guided filter. */
  private refiner = true;
  /**
   * Which pass answers a box or lasso. `auto` is the cascade above, and the
   * only value the shipped tool can reach. The other two force one pass and
   * exist for the `?debug` chip, because forcing the subject model on a shape
   * is how it was measured at 0.15–0.77 against SAM's 0.66–0.94 on
   * illustrations — in a crop of hair everything is foreground to it.
   */
  private boxMethod: 'auto' | 'sam' | 'photocraft' = 'auto';
  private workScale = 1;
  private drag: { start: StrokeSample; cur: StrokeSample; points: number[]; op: SelectionOp } | null = null;
  private hover: { x: number; y: number; result: SegmentResult; mask: HTMLCanvasElement } | null = null;
  /**
   * What stands out in the picture, held until the picture changes.
   *
   * A salient run is most of a second, and every rectangle and lasso drag asks
   * the same question about the same pixels, so it is asked once per revision
   * of the picture. Nothing is cached across an edit: `identity` is built from
   * the revision, which every write to pixels changes.
   */
  private subject: { key: string; mask: HTMLCanvasElement } | null = null;
  /** The subject model's answer on its way, so a gesture waits for it instead of asking again. */
  private subjectPending: { key: string; mask: Promise<HTMLCanvasElement> } | null = null;
  /** The source a drag will be answered from, read when the drag begins. */
  private dragSource: Promise<Source | null> | null = null;
  /** The tiled source of the last revision read (see `source`). */
  private sourceCache: { key: string; doc: object; src: Promise<Source | null> } | null = null;
  private speculate: ReturnType<typeof setTimeout> | null = null;
  private speculated = '';
  private preview: SelectionGuide['preview'] = null;
  private decoding = false;
  private queued: { x: number; y: number } | null = null;
  /** Bumped when the hover is dropped, so a late answer is not shown. */
  private hoverGen = 0;
  private working = false;
  private workGen = 0;
  private note = '';

  get hint(): string {
    return this.finder
      ? 'Hover to find an object, click to select it — or drag round one. Shift adds, Alt subtracts, Shift+Alt intersects.'
      : 'Drag round an object to select it. Shift adds, Alt subtracts, Shift+Alt intersects.';
  }

  /** For the tool strip's flyout entries. */
  setMode(m: Mode): void {
    this.mode = m;
  }

  // -------------------------------------------------------------- options

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    host.appendChild(el('p', 'sign', this.label));
    host.appendChild(opButtons(this.op, (op) => { this.op = op; ctx.refreshOptions(); }));
    host.appendChild(chipRow<Mode>('Mode', [
      { label: 'Rectangle', value: 'rectangle' },
      { label: 'Lasso', value: 'lasso' },
    ], (m) => m === this.mode, (m) => { this.mode = m; ctx.refreshOptions(); }));
    host.appendChild(checkbox('Object Finder', this.finder, (v) => {
      this.finder = v;
      if (v) void this.warm(ctx);
      else this.dropHover(ctx);
      ctx.refreshOptions();
    }));
    host.appendChild(checkbox('Sample All Layers', this.allLayers, (v) => {
      this.allLayers = v;
      this.dropHover(ctx);
    }));
    host.appendChild(checkbox('Hard Edge', this.hardEdge, (v) => { this.hardEdge = v; }));
    host.appendChild(checkbox('Refine Edge', this.refineEdge, (v) => { this.refineEdge = v; }));
    if (DEBUG) {
      host.appendChild(chipRow<'auto' | 'sam' | 'photocraft'>('Pass', [
        { label: 'Auto', value: 'auto' },
        { label: 'SAM', value: 'sam' },
        { label: 'Subject', value: 'photocraft' },
      ], (m) => m === this.boxMethod, (m) => { this.boxMethod = m; ctx.refreshOptions(); }));
    }
    host.appendChild(row(
      button('Select Subject', () => void this.selectSubject(ctx), 'chip accent', 'Select the main subject of the picture'),
    ));
    host.appendChild(this.modelRow(ctx));
    if (this.working) host.appendChild(hint('Working…'));
    if (this.note) host.appendChild(hint(this.note));
  }

  private modelRow(ctx: ToolContext): HTMLElement {
    const s = ctx.segmenter;
    const wrap = el('div', 'field');
    wrap.appendChild(chipRow<SegmentModel>('Model', (['cphoto', 'precise', 'accurate', 'fast'] as const).map((m) => ({
      label: `${SEGMENT_MODELS[m].label} · ${SEGMENT_MODELS[m].size}`,
      value: m,
    })), (m) => s.model === m, (m) => {
      this.dropHover(ctx);
      s.setModel(m);
      ctx.refreshOptions();
    }));
    const p = s.progress;
    const text = s.status === 'ready' ? `Ready on ${s.device}.`
      : s.status === 'loading' ? (p ? `Downloading — ${formatBytes(p.loaded)} of ${formatBytes(p.total)}, cached after this.` : 'Loading the model…')
        : s.status === 'encoding' ? 'Reading the image…'
          : s.status === 'error' ? (s.error ?? 'The model could not be loaded.')
            : 'Loads on first use.';
    wrap.appendChild(hint(text));
    return wrap;
  }

  onActivate(ctx: ToolContext): void {
    void this.warm(ctx);
  }

  // ------------------------------------------------------------- sources

  /** What the models look at, and the key it is cached under. */
  private async source(ctx: ToolContext): Promise<Source | null> {
    const doc = ctx.store.doc;
    const active = ctx.store.activeLayer();
    const side = this.allLayers ? Math.max(doc.width, doc.height) : active?.surface ? Math.max(active.surface.width, active.surface.height) : 0;
    if (side > 16384 || Math.max(doc.width, doc.height) > 16384 || flag('tileObjectSource')) {
      const gen = this.workGen, hoverGen = this.hoverGen;
      try {
        // Built once per revision: the picture shrunk for the models is a read
        // of the whole layer (a third of a second on a 2500-pixel picture),
        // and every drag asked for it twice, at the press and at the release.
        const key = `${ctx.store.revision()}|${this.allLayers}|${active?.id ?? ''}|${doc.width}x${doc.height}`;
        if (this.sourceCache?.key !== key || this.sourceCache.doc !== doc) this.sourceCache = { key, doc, src: tiledObjectSource(ctx, this.allLayers) };
        const pending = this.sourceCache.src;
        pending.catch(() => { if (this.sourceCache?.src === pending) this.sourceCache = null; });
        const src = await pending;
        return gen === this.workGen && hoverGen === this.hoverGen ? src : null;
      } catch (error) {
        if (gen === this.workGen && hoverGen === this.hoverGen) {
          this.note = error instanceof Error ? error.message : String(error);
          ctx.status?.(`Object Selection source unavailable: ${this.note}`); ctx.refreshOptions();
        }
        return null;
      }
    }
    if (this.allLayers) {
      const identity = ctx.store.revision(), gen = this.workGen, hoverGen = this.hoverGen;
      ctx.status?.('Computing composite...');
      try {
        const canvas = ctx.compositeAsync ? await ctx.compositeAsync() : ctx.composite();
        if (doc !== ctx.store.doc || identity !== ctx.store.revision() || gen !== this.workGen || hoverGen !== this.hoverGen) return null;
        return { canvas, identity, rect: { x: 0, y: 0, width: doc.width, height: doc.height } };
      } catch (e) { if (gen === this.workGen) ctx.status?.(String(e)); return null; }
    }
    const l = ctx.store.activeLayer();
    if (!l) return null;
    const b = boundsOf(placementOf(l), 0, 0, l.canvas.width, l.canvas.height);
    const x0 = Math.max(0, Math.floor(b.x));
    const y0 = Math.max(0, Math.floor(b.y));
    const x1 = Math.min(doc.width, Math.ceil(b.x + b.w));
    const y1 = Math.min(doc.height, Math.ceil(b.y + b.h));
    if (x1 - x0 < 4 || y1 - y0 < 4) return null;
    const rect = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    const out = newReadableCanvas(rect.width, rect.height);
    const c = ctx2d(out);
    c.imageSmoothingQuality = 'high';
    c.translate(-x0, -y0);
    drawPlaced(c, placementOf(l), ctx.store.maskedPixels(l));
    return { canvas: out, identity: `${ctx.store.revision()}#layer${l.id}@${x0},${y0}`, rect };
  }

  /**
   * `mask` with its edge moved onto the picture's (see `refineMask`).
   *
   * `grid` is how many cells the model's answer has across the longer side of
   * what it was shown: 256 for SAM, 1024 for the subject model.
   */
  /** `refined`, with the filter in a worker so the page is not held while it runs. */
  private refinedAsync(ctx: ToolContext, src: Source, mask: HTMLCanvasElement, grid: number): Promise<HTMLCanvasElement> {
    if (!this.refineEdge) return Promise.resolve(mask);
    const cell = Math.max(1, Math.max(src.rect.width, src.rect.height) / grid);
    return refineMaskAsync(mask, src.canvas, src.rect, ctx.store.doc, cell, grid === 256);
  }

  private refined(ctx: ToolContext, src: Source, mask: HTMLCanvasElement, grid: number): HTMLCanvasElement {
    if (!this.refineEdge) return mask;
    const cell = Math.max(1, Math.max(src.rect.width, src.rect.height) / grid);
    return refineMask(mask, src.canvas, src.rect, ctx.store.doc, cell, grid === 256);
  }

  /**
   * `src` cut down to `reach`, for SAM to read close up.
   *
   * SAM sees what it is given at 1024 pixels, so on a large picture a ribbon
   * or a pair of hair clips is a few dozen of its pixels, and at that size the
   * clip, the hair under it and its shadow are one blob. Cut to the drawn box
   * and its margin, the same ribbon fills SAM's view, as Photoshop works on
   * the region round the box; the edge refinement runs at that finer grain
   * too. Not worth it when the crop is most of the picture anyway.
   */
  private async closeUp(src: Source, reach: [number, number, number, number]): Promise<Source> {
    const c = await this.crop(src, reach);
    const r = src.rect;
    if (c.rect.width < 8 || c.rect.height < 8 || c.rect.width * c.rect.height > r.width * r.height * 0.5) return src;
    return c;
  }

  /** `src` cut to `reach` (document coordinates), clamped to what `src` covers. */
  private async crop(src: Source, reach: [number, number, number, number]): Promise<Source> {
    if (src.region) return src.region(reach);
    const r = src.rect;
    const x0 = Math.max(r.x, Math.floor(reach[0]));
    const y0 = Math.max(r.y, Math.floor(reach[1]));
    const x1 = Math.max(x0 + 1, Math.min(r.x + r.width, Math.ceil(reach[2])));
    const y1 = Math.max(y0 + 1, Math.min(r.y + r.height, Math.ceil(reach[3])));
    const rect = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    const canvas = newReadableCanvas(rect.width, rect.height);
    ctx2d(canvas).drawImage(src.canvas, x0 - r.x, y0 - r.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
    return { canvas, identity: `${src.identity}#crop${x0},${y0},${rect.width}x${rect.height}`, rect };
  }

  /**
   * PhotoCraft's Object Selection for a box or lasso: what stands out in the
   * area round the shape, read close up, cut to the shape.
   *
   * The area is the shape's bounds and a fifth of their long side (32 pixels
   * at least) of context round them, read by the subject model at up to its
   * full 1024 pixels — so a pair of hair clips fifteen pixels across fills
   * the model's view instead of being a speck in a whole picture shrunk to
   * 1024. What stands out there is the answer, cut to the shape with a little
   * tolerance (3 % of its long side, 4 pixels at least) so a shape drawn a
   * bit tight does not slice the object. Null when nothing stands out, which
   * is SAM's turn.
   */
  private async objectInBox(
    ctx: ToolContext,
    src: Source,
    box: [number, number, number, number],
    lasso: readonly number[] | null,
  ): Promise<HTMLCanvasElement | null> {
    const long = Math.max(box[2] - box[0], box[3] - box[1]);
    const margin = Math.max(long * 0.2, 32 * this.workScale);
    const area = await this.crop(src, [box[0] - margin, box[1] - margin, box[2] + margin, box[3] + margin]);
    const near = await ctx.segmenter.salient(area.modelCanvas ?? area.canvas);
    const { x, y, width: w, height: h } = area.rect;
    const tol = Math.max(long * 0.03, 4 * this.workScale);

    const keep = newReadableCanvas(w, h);
    const k = ctx2d(keep);
    k.fillStyle = '#fff';
    k.strokeStyle = '#fff';
    if (lasso) {
      k.beginPath();
      k.moveTo(lasso[0]! - x, lasso[1]! - y);
      for (let i = 2; i < lasso.length - 1; i += 2) k.lineTo(lasso[i]! - x, lasso[i + 1]! - y);
      k.closePath();
      k.fill('evenodd');
      k.lineWidth = tol * 2;
      k.lineJoin = 'round';
      k.stroke();
    } else {
      k.fillRect(box[0] - tol - x, box[1] - tol - y, box[2] - box[0] + 2 * tol, box[3] - box[1] + 2 * tol);
    }

    const cut = newReadableCanvas(w, h);
    const c = ctx2d(cut);
    c.drawImage(near, 0, 0, w, h);
    c.globalCompositeOperation = 'destination-in';
    c.drawImage(keep, 0, 0);
    const px = c.getImageData(0, 0, w, h).data;
    let any = false;
    for (let i = 3; i < px.length; i += 4) if (px[i]! >= SOLID) { any = true; break; }
    if (!any) return null;
    return this.refined(ctx, area, placed(cut, area.rect, ctx.store.doc), 1024);
  }

  /**
   * SAM's answer to a box, kept off the background when the box is on the subject.
   *
   * Measured against Photoshop on the same boxes, Photoshop never answers with
   * background: a box round a hand is the hand, not the hand and the pillow
   * under it. SAM often is — its answer to that box ran on into the pillow, and
   * to a box over a girl's upper body it took the bed in the box too. So when
   * the box sits on the picture's subject (the subject model's answer covers a
   * good share of it), SAM's answer is cut to the subject: SAM says which part,
   * the subject model says where the figure ends. On the hand that took the
   * overlap with Photoshop's answer from 0.41 to 0.71, and it cost nothing on
   * the others. Which of SAM's three answers to take is SAM's own score:
   * scoring them by how well they cover the box was tried, and did worse.
   */
  /**
   * `mask` with the pixels the depth map says are behind the object removed.
   *
   * The instance model answers "what is this" and never "what is in front": a
   * box round a statue held against a man's chest came back as the statue and
   * the man together, because in the picture they are one bright mass. Depth
   * is the signal that separates them — the statue is nearer than the shirt —
   * so the answer is split by depth and the far side is dropped. See
   * `behindByDepth` for when a split is believed.
   *
   * Best effort: a picture has to stay selectable when the depth model will not
   * load, so every failure here returns the mask exactly as the model gave it.
   */
  private async depthTrim(
    ctx: ToolContext,
    near: Source,
    mask: HTMLCanvasElement,
    pending: Promise<{ width: number; height: number; data: Uint8Array } | null> = this.depthOf(ctx, near),
  ): Promise<HTMLCanvasElement> {
    const { x, y, width: w, height: h } = near.rect;
    const map = await pending;
    if (!map) return mask;
    // The mask in the crop's own coordinates, which is where the depth map is.
    const here = newReadableCanvas(w, h);
    const c = ctx2d(here);
    c.drawImage(mask, x, y, w, h, 0, 0, w, h);
    const px = c.getImageData(0, 0, w, h);
    const far = behindByDepth(px.data, map, w, h);
    if (!far) return mask;
    for (let i = 0; i < w * h; i++) if (far[i]) px.data[i * 4 + 3] = 0;
    c.putImageData(px, 0, 0);
    return placed(here, near.rect, ctx.store.doc);
  }

  /** The depth map `depthTrim` reads, or null when there is none to be had. */
  private depthOf(ctx: ToolContext, near: Source): Promise<{ width: number; height: number; data: Uint8Array } | null> {
    if (typeof ctx.segmenter.depth !== 'function' || near.rect.width < 8 || near.rect.height < 8) return Promise.resolve(null);
    const hit = depthMaps.get(near.identity);
    if (hit) { depthMaps.delete(near.identity); depthMaps.set(near.identity, hit); return hit; }
    const map = ctx.segmenter.depth(near.modelCanvas ?? near.canvas).catch(() => null);
    depthMaps.set(near.identity, map);
    while (depthMaps.size > 8) depthMaps.delete(depthMaps.keys().next().value!);
    return map;
  }

  private keepOffBackground(
    mask: HTMLCanvasElement,
    box: [number, number, number, number],
    subject: HTMLCanvasElement | null,
    doc: Size,
  ): HTMLCanvasElement {
    if (!subject) return mask;
    const bx0 = Math.max(0, Math.round(box[0])), by0 = Math.max(0, Math.round(box[1]));
    const bw = Math.max(1, Math.round(box[2]) - bx0), bh = Math.max(1, Math.round(box[3]) - by0);
    const inBox = ctx2d(subject).getImageData(bx0, by0, bw, bh).data;
    let on = 0;
    for (let i = 3; i < inBox.length; i += 4) if (inBox[i]! >= SOLID) on++;
    if (on / (bw * bh) <= 0.3) return mask;
    // A box on the subject's edge can still be round something else: a stone
    // on a shelf beside an arm. When most of SAM's answer is off the subject,
    // SAM found that other object, and cutting it to the subject keeps only
    // the scrap of arm it brushed.
    const sx0 = Math.max(0, Math.floor(box[0] - bw)), sy0 = Math.max(0, Math.floor(box[1] - bh));
    const sw = Math.min(doc.width, Math.ceil(box[2] + bw)) - sx0, sh = Math.min(doc.height, Math.ceil(box[3] + bh)) - sy0;
    const ans = ctx2d(mask).getImageData(sx0, sy0, sw, sh).data;
    const sub = ctx2d(subject).getImageData(sx0, sy0, sw, sh).data;
    let answer = 0, onSubject = 0;
    for (let i = 3; i < ans.length; i += 4) {
      if (ans[i]! < SOLID) continue;
      answer++;
      if (sub[i]! >= SOLID) onSubject++;
    }
    if (answer && onSubject / answer < OFF_SUBJECT) return mask;
    const out = newReadableCanvas(doc.width, doc.height);
    const c = ctx2d(out);
    c.drawImage(mask, 0, 0);
    c.globalCompositeOperation = 'destination-in';
    c.drawImage(subject, 0, 0);
    return out;
  }

  /** SAM, asked in document coordinates, answering with a document-sized mask. */
  private async ask(
    ctx: ToolContext,
    src: Source,
    points: { x: number; y: number; label: 0 | 1 }[],
    box: [number, number, number, number] | null,
  ): Promise<{ result: SegmentResult; mask: HTMLCanvasElement }> {
    const input = { ...src, canvas: src.modelCanvas ?? src.canvas };
    const a = box && sourcePoint(input, box[0], box[1]), b = box && sourcePoint(input, box[2], box[3]);
    const result = await ctx.segmenter.segment(input.canvas, src.identity, {
      points: points.map((p) => ({ ...p, ...sourcePoint(input, p.x, p.y) })),
      box: a && b ? [a.x, a.y, b.x, b.y] : null,
      restrict: null,
    });
    return { result, mask: placed(result.masks[result.best]!.canvas, src.rect, ctx.store.doc) };
  }

  /**
   * Load the models ahead of the first gesture, and with the finder on, read
   * the picture ahead of the first hover, as switching the finder on does in
   * Photoshop.
   */
  private async warm(ctx: ToolContext): Promise<void> {
    // The picture is read ahead whether or not the finder is on, as Photoshop
    // reads it when the tool is picked: SAM's encode of the whole picture is
    // what the first answer to a shape is decoded from, and the subject is
    // what every shape is weighed against. Paid here, a gesture pays neither.
    const src = await this.source(ctx);
    try {
      await ctx.segmenter.load();
      if (ctx.segmenter.model === 'cphoto') {
        // cphoto only prewarms EfficientSAM; BiRefNet stays lazy until Select Subject,
        // and the whole picture is only encoded ahead when Object Finder hover is on.
        if (this.finder && src && Math.max(ctx.store.doc.width, ctx.store.doc.height) <= 16384) {
          await ctx.segmenter.prefetch(src.modelCanvas ?? src.canvas, src.identity);
        }
      } else {
        // In the order they are needed, one model at a time (see preloadAux).
        if (src && Math.max(ctx.store.doc.width, ctx.store.doc.height) <= 16384) {
          await ctx.segmenter.prefetch(src.modelCanvas ?? src.canvas, src.identity);
          await this.pictureMask(ctx, src);
        }
        ctx.segmenter.preloadAux();
      }
    } catch (e) {
      this.note = e instanceof Error ? e.message : String(e);
    }
    ctx.refreshOptions();
  }

  /**
   * While a box is dragged and the pointer rests (350 ms: a pause before the
   * release, not a hesitation mid-drag — the encode holds the GPU the page
   * draws with, and a box that has to follow the pointer then stutters),
   * encode the close-up the box would be answered from, so the release finds
   * it ready: a box is released
   * where the pointer stopped, so the guess is the same crop to the pixel. One
   * at a time, and never while SAM is already encoding: a guess must not queue
   * ahead of the gesture it is guessing for.
   *
   * Snapping close-ups to a lattice of windows, so nearby boxes would share
   * encodes, was measured and dropped: the looser windows cost 0.05 IoU
   * against Photoshop (0.815 → 0.762 on the sixteen boxes) and saved no time.
   */
  private speculateDrag(ctx: ToolContext): void {
    if (this.speculate) clearTimeout(this.speculate);
    this.speculate = setTimeout(() => {
      this.speculate = null;
      const d = this.drag, pending = this.dragSource;
      if (!d || !pending || this.mode !== 'rectangle' || ctx.segmenter.status !== 'ready') return;
      void pending.then(async (src) => {
        if (!src || this.drag !== d || Math.max(ctx.store.doc.width, ctx.store.doc.height) > 16384) return;
        // The box as regionSelect will clamp it, and the reach as instanceInShape
        // will draw it, so the guess and the gesture ask for the same crop.
        const r = src.rect;
        const box: [number, number, number, number] = [
          Math.max(r.x, Math.min(d.start.x, d.cur.x)), Math.max(r.y, Math.min(d.start.y, d.cur.y)),
          Math.min(r.x + r.width, Math.max(d.start.x, d.cur.x)), Math.min(r.y + r.height, Math.max(d.start.y, d.cur.y)),
        ];
        if (box[2] - box[0] < 4 || box[3] - box[1] < 4) return;
        const long = Math.max(box[2] - box[0], box[3] - box[1]);
        const cphoto = ctx.segmenter.model === 'cphoto';
        const margin = cphoto ? Math.max(16, Math.floor(long / 4)) : Math.max(long * 0.2, 32);
        const reach: [number, number, number, number] = [box[0] - margin, box[1] - margin, box[2] + margin, box[3] + margin];
        const key = reach.join(',');
        if (key === this.speculated) return;
        this.speculated = key;
        const near = cphoto ? await this.crop(src, reach) : await this.closeUp(src, reach);
        // A close-up that is most of the picture is answered from the picture,
        // which is already encoded.
        if (near === src) return;
        if (this.drag !== d && !this.working) return;
        await ctx.segmenter.prefetch(near.modelCanvas ?? near.canvas, near.identity).catch(() => {});
        // Then its depth map, which the answer is trimmed with: after the encode
        // rather than beside it, since two models at once on one GPU each ran
        // several times slower than alone.
        if (!cphoto && (this.drag === d || this.working)) void this.depthOf(ctx, near);
      });
    }, 350);
  }

  // -------------------------------------------------------------- pointer

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    this.onCancel(ctx);
    this.note = '';
    this.drag = { start: p, cur: p, points: [p.x, p.y], op: opFor(mods, this.op) };
    this.dragSource = this.mode === 'rectangle' ? this.source(ctx) : null;
    this.speculated = '';
    ctx.requestOverlay();
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    const d = this.drag;
    if (!d) return;
    d.cur = p;
    if (this.mode === 'lasso') {
      const n = d.points.length;
      if (Math.hypot(p.x - d.points[n - 2]!, p.y - d.points[n - 1]!) >= 3) d.points.push(p.x, p.y);
    }
    if (this.mode === 'rectangle') this.speculateDrag(ctx);
    ctx.requestOverlay();
  }

  onPointerUp(p: StrokeSample, ctx: ToolContext): void {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    d.cur = p;
    const moved = Math.hypot(p.x - d.start.x, p.y - d.start.y) * ctx.docScale();
    if (moved < CLICK_PX) {
      void this.clickSelect(ctx, p.x, p.y, d.op);
      return;
    }
    if (this.mode === 'lasso') d.points.push(p.x, p.y);
    void this.regionSelect(ctx, d);
  }

  onPointerHover(p: StrokeSample, ctx: ToolContext): void {
    if (!this.finder || this.drag || this.working) return;
    // A hover never starts a download; the finder toggle and the tool do.
    if (!ctx.segmenter.ready) return;
    if (this.decoding) {
      this.queued = { x: p.x, y: p.y };
      return;
    }
    if (this.hover && Math.hypot(p.x - this.hover.x, p.y - this.hover.y) < HOVER_STEP) return;
    void this.hoverAt(ctx, p.x, p.y);
  }

  onPointerLeave(ctx: ToolContext): void {
    this.dropHover(ctx);
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (e.key === 'Escape' && (this.preview || this.drag || this.working)) {
      this.onCancel(ctx);
      return true;
    }
    return false;
  }

  onCancel(ctx: ToolContext): void {
    this.workGen++;
    this.drag = null;
    this.working = false;
    this.dropHover(ctx);
  }

  private dropHover(ctx: ToolContext): void {
    this.hoverGen++;
    this.queued = null;
    this.hover = null;
    if (this.preview) {
      this.preview = null;
      ctx.requestOverlay();
    }
  }

  // ---------------------------------------------------------------- work

  private async hoverAt(ctx: ToolContext, x: number, y: number): Promise<void> {
    this.decoding = true;
    const gen = this.hoverGen;
    try {
      const src = await this.source(ctx);
      if (!src || gen !== this.hoverGen) return;
      if (src.region) {
        const p = sourcePoint(src, x, y);
        const result = await ctx.segmenter.segment(src.canvas, src.identity, { points: [{ ...p, label: 1 }], box: null, restrict: null });
        if (gen !== this.hoverGen) return;
        const doc = ctx.store.doc, k = Math.min(1, 1024 / Math.max(doc.width, doc.height));
        const mask = newReadableCanvas(Math.max(1, Math.round(doc.width * k)), Math.max(1, Math.round(doc.height * k)));
        ctx2d(mask).drawImage(result.masks[result.best]!.canvas, src.rect.x * k, src.rect.y * k, src.rect.width * k, src.rect.height * k);
        this.preview = { canvas: mask, width: doc.width, height: doc.height, key: result.revision };
        ctx.requestOverlay(); return;
      }
      const { result, mask } = await this.ask(ctx, src, [{ x, y, label: 1 }], null);
      if (gen !== this.hoverGen) return;
      this.hover = { x, y, result, mask };
      this.preview = { canvas: mask, width: mask.width, height: mask.height, key: result.revision };
      ctx.requestOverlay();
    } catch (e) {
      this.note = e instanceof Error ? e.message : String(e);
      ctx.refreshOptions();
    } finally {
      this.decoding = false;
      const next = this.queued;
      this.queued = null;
      if (next && gen === this.hoverGen) void this.hoverAt(ctx, next.x, next.y);
    }
  }

  /** A click: the highlighted object if there is one here, otherwise ask now. */
  private async clickSelect(ctx: ToolContext, x: number, y: number, op: SelectionOp): Promise<void> {
    const h = this.hover;
    const src = await this.source(ctx);
    if (!src) return;
    if (src.region) { await this.boundedSelect(ctx, src, op, { x, y }); this.dropHover(ctx); return; }
    let mask: HTMLCanvasElement | null = null;
    if (h && Math.hypot(h.x - x, h.y - y) < HOVER_STEP * 2) {
      mask = h.mask;
    } else {
      await this.busy(ctx, async (isCurrent) => {
        const r = await this.ask(ctx, src, [{ x, y, label: 1 }], null);
        if (isCurrent()) mask = r.mask;
      });
    }
    if (!mask) return;
    const finalMask = ctx.segmenter.model === 'cphoto'
      ? mask
      : softEdge(this.refined(ctx, src, mask, 256), EDGE_SOFTNESS, ctx.store.doc);
    commitSelection(ctx, finalMask, op, { hardEdge: this.hardEdge });
    this.dropHover(ctx);
  }

  /** A rectangle or lasso: the object inside it. */
  private async regionSelect(ctx: ToolContext, d: NonNullable<ObjectSelectionTool['drag']>): Promise<void> {
    const src = await this.source(ctx);
    if (!src) return;
    if (src.region) {
      const points = this.mode === 'lasso' ? d.points : [d.start.x, d.start.y, d.cur.x, d.cur.y];
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < points.length; i += 2) { x0 = Math.min(x0, points[i]!); x1 = Math.max(x1, points[i]!); y0 = Math.min(y0, points[i + 1]!); y1 = Math.max(y1, points[i + 1]!); }
      await this.boundedSelect(ctx, src, d.op, null, [x0, y0, x1, y1], this.mode === 'lasso' ? d.points : null); return;
    }
    const lasso = this.mode === 'lasso' && d.points.length >= 6 ? d.points : null;
    let x0: number;
    let y0: number;
    let x1: number;
    let y1: number;
    if (lasso) {
      x0 = Infinity; y0 = Infinity; x1 = -Infinity; y1 = -Infinity;
      for (let i = 0; i < lasso.length; i += 2) {
        x0 = Math.min(x0, lasso[i]!); x1 = Math.max(x1, lasso[i]!);
        y0 = Math.min(y0, lasso[i + 1]!); y1 = Math.max(y1, lasso[i + 1]!);
      }
    } else {
      x0 = Math.min(d.start.x, d.cur.x); x1 = Math.max(d.start.x, d.cur.x);
      y0 = Math.min(d.start.y, d.cur.y); y1 = Math.max(d.start.y, d.cur.y);
    }
    x0 = Math.max(src.rect.x, x0); y0 = Math.max(src.rect.y, y0);
    x1 = Math.min(src.rect.x + src.rect.width, x1); y1 = Math.min(src.rect.y + src.rect.height, y1);
    if (x1 - x0 < 4 || y1 - y0 < 4) return;

    await this.busy(ctx, async (isCurrent, follow) => {
      const box: [number, number, number, number] = [x0, y0, x1, y1];
      const answer = this.answerer(ctx, d.op, isCurrent, follow);
      const mask = await this.shapeAnswer(ctx, src, box, lasso, isCurrent, answer);
      if (mask) answer(mask);
    });
  }

  /**
   * The mask a shape answers with, by the cascade in the header comment.
   *
   * Split out of `regionSelect` so the bench measures the routing the tool
   * actually ships rather than a copy of it. `isCurrent` is the gesture's
   * cancellation point — null means the gesture moved on — and the bench's
   * answers true forever.
   */
  async shapeAnswer(
    ctx: ToolContext,
    src: Source,
    box: [number, number, number, number],
    lasso: readonly number[] | null,
    isCurrent: () => boolean,
    /** Handed a first answer while a better edge is still being worked out. */
    early?: (mask: HTMLCanvasElement) => void,
  ): Promise<HTMLCanvasElement | null> {
    const doc = ctx.store.doc;
    if (ctx.segmenter.model === 'cphoto' && this.boxMethod === 'auto') {
      const long = Math.max(box[2] - box[0], box[3] - box[1]);
      const margin = Math.max(16, Math.floor(long / 4));
      const near = await this.crop(src, [box[0] - margin, box[1] - margin, box[2] + margin, box[3] + margin]);
      if (!isCurrent()) return null;
      const r = await this.ask(ctx, near, [], box);
      if (!isCurrent()) return null;
      let mask = r.mask;
      if (lasso) {
        const tol = tolerance(box.map((v) => v / this.workScale) as [number, number, number, number]) * this.workScale;
        const tight: [number, number, number, number] = [box[0] - tol, box[1] - tol, box[2] + tol, box[3] + tol];
        mask = restrictTo(mask, drawnRegion(tight, lasso, doc.width, doc.height), doc);
      }
      if (this.covered(mask, box) > 0) return mask;
      const tol = tolerance(box);
      return drawnRegion([box[0] - tol, box[1] - tol, box[2] + tol, box[3] + tol], lasso, doc.width, doc.height);
    }
    // The subject is read when the tool is picked, but its model's first load
    // can take most of a minute. A shape drawn meanwhile is not held for it:
    // SAM answers alone, and the subject, still on its way, serves the shapes
    // after it.
    // A subject about to arrive (a quarter of a second) is still waited for.
    const reading = this.pictureMask(ctx, src).catch(() => null);
    const subject = this.subject?.key === src.identity ? this.subject.mask
      : await Promise.race([reading, new Promise<null>((done) => setTimeout(() => done(null), 250))]);
    if (!isCurrent()) return null;

    // 1. The pointer pass. A shape drawn round most of the figure is answered
    //    with the figure, and SAM is not asked at all.
    let mask = this.boxMethod === 'photocraft'
      ? await this.objectInBox(ctx, src, box, lasso)
      : this.boxMethod === 'sam' || !subject
        ? null
        : await this.wholeSubject(ctx, src, box, lasso);
    if (!isCurrent()) return null;

    // 2. The instance pass: the object under the shape, which is also the
    //    answer of last resort. Its depth trim runs inside it, where the
    //    object the split is about is known.
    if (!mask) {
      mask = await this.instanceInShape(ctx, src, box, lasso, subject, early);
      if (!isCurrent()) return null;
    }

    // 3. Under everything, the figure cut to the shape, then the shape itself:
    //    a sliver or an empty answer still selects something.
    if (!mask) {
      const tol = tolerance(box);
      const tight: [number, number, number, number] = [box[0] - tol, box[1] - tol, box[2] + tol, box[3] + tol];
      const fromSubject = subject ? this.subjectIn(subject, tight, lasso, box, doc) : null;
      mask = fromSubject && this.covered(fromSubject, tight) > 0
        ? this.refined(ctx, src, fromSubject, 1024)
        : drawnRegion(tight, lasso, doc.width, doc.height);
    }
    return mask;
  }

  /**
   * The picture's subject, when the box is drawn round most of it.
   *
   * SAM cannot answer a box the size of a figure — asked about a box round a
   * whole girl it returned a scrap — while the subject model reads exactly
   * that. So a box that holds at least WHOLE_SHARE of the subject, and is at
   * least a quarter subject itself, is answered with the subject, cut to the
   * box and SPILL of margin. Anything smaller is a part, and SAM's question.
   */
  private async wholeSubject(
    ctx: ToolContext,
    src: Source,
    box: [number, number, number, number],
    lasso: readonly number[] | null,
  ): Promise<HTMLCanvasElement | null> {
    const doc = ctx.store.doc;
    const subject = await this.pictureMask(ctx, src);
    const held = this.subjectShare(subject, box, doc);
    if (!held.total || held.inside / held.total < WHOLE_SHARE || held.inside / held.boxArea < SUBJECT_FILL) return null;
    // A majority of the subject is not the same as the subject: see FITS.
    if (held.total > held.boxArea * FITS) return null;
    // The reach is loose on purpose: a box drawn round a figure is a pointer,
    // usually stopping short of its edges, so the answer may run half the
    // box's size past them. What keeps the neighbours out is `keepConnected`,
    // which drops everything not joined to what the box landed on.
    const bw = box[2] - box[0];
    const bh = box[3] - box[1];
    const reach: [number, number, number, number] = [box[0] - bw * SPILL, box[1] - bh * SPILL, box[2] + bw * SPILL, box[3] + bh * SPILL];
    const kept = this.subjectIn(subject, reach, lasso, box, doc);
    // Nothing solid under the shape is not an answer: the haze in the reach is
    // not the object, so the instance pass gets its turn.
    if (this.covered(kept, box) <= 0) return null;
    return this.refined(ctx, src, kept, 1024);
  }

  /**
   * How much of the picture's subject, and of the box, the box holds.
   *
   * Counted on the subject sampled down to SUBJECT_SAMPLE_SIDE, never on its
   * own pixels: the three numbers are shares, and sampling keeps them.
   * Nearest-neighbour rather than a smooth resize, so SOLID means on the
   * sample what it means on the mask — averaging alpha would dissolve exactly
   * the thin edges and small parts the count is about. `boxArea` comes out in
   * sample pixels, so the FITS comparison is the one it always was.
   */
  private subjectShare(
    subject: HTMLCanvasElement,
    box: [number, number, number, number],
    doc: Size,
  ): { total: number; inside: number; boxArea: number } {
    const k = Math.min(1, SUBJECT_SAMPLE_SIDE / Math.max(doc.width, doc.height));
    const w = Math.max(1, Math.round(doc.width * k)), h = Math.max(1, Math.round(doc.height * k));
    let sample = subject;
    if (w !== subject.width || h !== subject.height) {
      sample = newReadableCanvas(w, h);
      const s = ctx2d(sample);
      s.imageSmoothingEnabled = false;
      s.drawImage(subject, 0, 0, w, h);
    }
    const all = ctx2d(sample).getImageData(0, 0, w, h).data;
    const bx0 = Math.max(0, Math.min(w, Math.floor(Math.max(0, box[0]) * k)));
    const by0 = Math.max(0, Math.min(h, Math.floor(Math.max(0, box[1]) * k)));
    const bx1 = Math.max(0, Math.min(w, Math.ceil(box[2] * k)));
    const by1 = Math.max(0, Math.min(h, Math.ceil(box[3] * k)));
    let total = 0, inside = 0;
    for (let y = 0; y < h; y++) {
      const row = y * w, inRow = y >= by0 && y < by1;
      for (let x = 0; x < w; x++) {
        if (all[(row + x) * 4 + 3]! < SOLID) continue;
        total++;
        if (inRow && x >= bx0 && x < bx1) inside++;
      }
    }
    return { total, inside, boxArea: Math.max(1, (bx1 - bx0) * (by1 - by0)) };
  }

  /**
   * `subject` cut to `reach`, and then to the part of it that `on` holds.
   *
   * Two cuts, because a saliency answer is a set of blobs rather than an
   * object: the reach says how far the answer may run past the shape drawn,
   * and `keepConnected` says which of the blobs belong to it. `on` is the
   * shape used as a probe rather than as a boundary — the fill starts from the
   * pixels the shape actually landed on.
   */
  private subjectIn(
    subject: HTMLCanvasElement,
    reach: [number, number, number, number],
    lasso: readonly number[] | null,
    on: [number, number, number, number],
    doc: Size,
  ): HTMLCanvasElement {
    const inReach = restrictTo(subject, drawnRegion(reach, lasso, doc.width, doc.height), doc);
    // The reach and the probe's boxes, unioned: nothing outside them can be
    // seeded or reached, so that is all keepConnected reads.
    return keepConnected(inReach, drawnRegion(on, null, doc.width, doc.height), [
      Math.min(reach[0], on[0]), Math.min(reach[1], on[1]), Math.max(reach[2], on[2]), Math.max(reach[3], on[3]),
    ]);
  }

  /**
   * SAM's answer to the drawn shape: the object under it, read close up.
   *
   * The crop is the shape and a fifth of its long side of context (32 pixels
   * at least), which is the margin that lets a pair of hair clips fifteen
   * pixels across fill the model's view instead of being a speck in a picture
   * shrunk to 1024. The answer is cut tightly to the shape — TOLERANCE past
   * it, nowhere near the half-shape reach the pointer pass allows — because a
   * shape drawn round one object does mean where that object ends. Null when
   * the answer covers so little of the shape that it is about what the shape
   * sits on, not about an object in it.
   */
  private async instanceInShape(
    ctx: ToolContext,
    src: Source,
    box: [number, number, number, number],
    lasso: readonly number[] | null,
    subject: HTMLCanvasElement | null,
    early?: (mask: HTMLCanvasElement) => void,
  ): Promise<HTMLCanvasElement | null> {
    const doc = ctx.store.doc;
    const long = Math.max(box[2] - box[0], box[3] - box[1]);
    const margin = Math.max(long * 0.2, 32 * this.workScale);
    const tolEarly = tolerance(box.map(v => v / this.workScale) as [number, number, number, number]) * this.workScale;
    const tightEarly: [number, number, number, number] = [box[0] - tolEarly, box[1] - tolEarly, box[2] + tolEarly, box[3] + tolEarly];
    // Photoshop answers at once. The picture was encoded when the tool was
    // picked, so SAM's answer from it costs the decoder alone: shown now, then
    // replaced by the close-up's and the refined edge as they come.
    // Not when the close-up is ready too (encoded while the box was dragged):
    // its answer is a few hundred milliseconds away and better, and showing
    // the picture's first would only make the selection jump.
    const near = await this.closeUp(src, [box[0] - margin, box[1] - margin, box[2] + margin, box[3] + margin]);
    const picture = src.modelCanvas ?? src.canvas, encoded = typeof ctx.segmenter.isEncoded === 'function';
    // Nor while the close-up's encode is still on its way: SAM's worker is
    // serial, so the picture's answer would wait behind that encode anyway
    // and only push the close-up's answer further back.
    const closeIn = near.modelCanvas ?? near.canvas;
    if (early && encoded && near !== src && ctx.segmenter.isEncoded(picture, src.identity) && !ctx.segmenter.isEncoded(closeIn, near.identity) && !ctx.segmenter.isEncoding(closeIn, near.identity)) {
      const quick = await this.ask(ctx, src, [], box);
      const cut = fillHoles(restrictTo(this.keepOffBackground(quick.mask, box, subject, doc), drawnRegion(tightEarly, lasso, doc.width, doc.height), doc), tightEarly);
      if (this.covered(cut, box) >= MIN_COVER) early(softEdge(cut, EDGE_SOFTNESS * this.workScale, doc, tightEarly));
    }
    // Beside SAM only where the models take turns on the GPU anyway (the
    // desktop app's runtime): on WebGPU two workers slowed each other far past
    // the sum of the two (SAM's encode 0.45 s and depth 0.2 s alone, 1.8 s
    // each together, on a 3060). There what overlaps is the work around the
    // runs, the picture's preparation and its trip to the runtime.
    const depthSoon = ctx.segmenter.takesTurns ? this.depthOf(ctx, near) : null;
    const r = await this.ask(ctx, near, [], box);
    // What the answer caught from behind the object is not the object.
    const part = await this.depthTrim(ctx, near, this.keepOffBackground(r.mask, box, subject, doc), depthSoon ?? undefined);
    const tol = tolerance(box.map(v => v / this.workScale) as [number, number, number, number]) * this.workScale;
    const tight: [number, number, number, number] = [box[0] - tol, box[1] - tol, box[2] + tol, box[3] + tol];
    // The guided filter is main-thread work (a quarter of a second on a
    // close-up of a 2500-pixel picture): made while CascadePSP runs in its
    // worker, never before the first answer, which it held back and froze.
    let guided: Promise<HTMLCanvasElement> | null = null;
    const guide = (): Promise<HTMLCanvasElement> => (guided ??= this.refinedAsync(ctx, near, part, 256));
    const finish = (edged: HTMLCanvasElement): HTMLCanvasElement | null => {
      const cut = fillHoles(restrictTo(edged, drawnRegion(tight, lasso, doc.width, doc.height), doc), tight);
      return this.covered(cut, box) >= MIN_COVER ? softEdge(cut, EDGE_SOFTNESS * this.workScale, doc, tight) : null;
    };
    // CascadePSP is the slowest stage left (0.7-1.8 s), and SAM's answer is
    // already the object; only the edge is still to come. So that answer is
    // shown now, as Photoshop answers at once, and the edge replaces it.
    if (early && this.refiner && typeof ctx.segmenter.refine === 'function') {
      const first = finish(part);
      if (first) early(first);
    }
    return finish((await this.corrected(ctx, near, part, guide)) ?? await guide());
  }

  /**
   * SAM's answer with what CascadePSP adds to it, or null when the refiner is
   * off or cannot run — `guided`, the guided filter's answer, then stands.
   *
   * SAM answers at 256 cells and stops where an object's colour changes. The
   * refiner is given the picture and SAM's answer together and asked where the
   * object's edge really is, as Photoshop's own refiners are given the mask as
   * a fourth channel. Against Photoshop's masks it found the face under a
   * head's hair (0.75 → 0.90), a ribbon's other half (0.44 → 0.68) and a
   * hand's fingers. It also cut away what it judged not to belong — the dark
   * lobe of a green stone, which SAM had and Photoshop keeps — so it is only
   * allowed to add: the answer is the larger of the two at each pixel, which
   * kept every gain and lost the stone's lobe nowhere (mean IoU over sixteen
   * boxes 0.78 without the refiner, 0.81 with it alone, 0.82 as the union).
   */
  private async corrected(
    ctx: ToolContext,
    near: Source,
    mask: HTMLCanvasElement,
    guide: () => Promise<HTMLCanvasElement>,
  ): Promise<HTMLCanvasElement | null> {
    if (!this.refiner || typeof ctx.segmenter.refine !== 'function') return null;
    const { x, y, width: w, height: h } = near.rect;
    const here = newReadableCanvas(w, h);
    ctx2d(here).drawImage(mask, x, y, w, h, 0, 0, w, h);
    let fixed: HTMLCanvasElement;
    try {
      const input = near.modelCanvas ?? near.canvas;
      const modelMask = newReadableCanvas(input.width, input.height); ctx2d(modelMask).drawImage(here, 0, 0, input.width, input.height);
      const pending = ctx.segmenter.refine(input, modelMask);
      // Both in their workers at once: CascadePSP on the GPU, the guided
      // filter on a core.
      void guide();
      const answer = await pending;
      fixed = newReadableCanvas(w, h); ctx2d(fixed).drawImage(answer, 0, 0, w, h);
    } catch (e) {
      console.warn('CascadePSP unavailable, keeping the guided filter:', e);
      return null;
    }
    const f = ctx2d(fixed).getImageData(0, 0, w, h);
    const g = ctx2d(await guide()).getImageData(x, y, w, h).data;
    for (let i = 3; i < f.data.length; i += 4) f.data[i] = Math.max(f.data[i]!, g[i]!);
    ctx2d(fixed).putImageData(f, 0, 0);
    return placed(fixed, near.rect, ctx.store.doc);
  }

  /** How much of `box`'s own area a document-sized mask covers, 0..1. */
  private covered(mask: HTMLCanvasElement, box: [number, number, number, number]): number {
    const x0 = Math.max(0, Math.round(box[0]));
    const y0 = Math.max(0, Math.round(box[1]));
    const w = Math.min(mask.width - x0, Math.max(1, Math.round(box[2]) - x0));
    const h = Math.min(mask.height - y0, Math.max(1, Math.round(box[3]) - y0));
    if (w <= 0 || h <= 0) return 0;
    const px = ctx2d(mask).getImageData(x0, y0, w, h).data;
    let on = 0;
    for (let i = 3; i < px.length; i += 4) if (px[i]! >= SOLID) on++;
    return on / (w * h);
  }

  /** What stands out in the picture, computed once per revision of it. */
  private async pictureMask(ctx: ToolContext, src: Source): Promise<HTMLCanvasElement> {
    const hit = this.subject;
    if (hit && hit.key === src.identity) return hit.mask;
    const pending = this.subjectPending;
    if (pending && pending.key === src.identity) return pending.mask;
    const job = (async () => placed(await ctx.segmenter.salient(src.modelCanvas ?? src.canvas), src.rect, ctx.store.doc))();
    this.subjectPending = { key: src.identity, mask: job };
    try {
      const mask = await job;
      this.subject = { key: src.identity, mask };
      return mask;
    } finally {
      if (this.subjectPending?.mask === job) this.subjectPending = null;
    }
  }

  /** Select Subject: what stands out in the whole picture. */
  async selectSubject(ctx: ToolContext, op: SelectionOp = 'replace'): Promise<void> {
    const src = await this.source(ctx);
    if (!src) return;
    if (src.region) { await this.boundedSelect(ctx, src, op); return; }
    await this.busy(ctx, async (isCurrent) => {
      const mask = await this.pictureMask(ctx, src);
      if (isCurrent()) commitSelection(ctx, this.refined(ctx, src, mask, 1024), op, { hardEdge: this.hardEdge });
    });
  }

  /** Bounded model path: masks stay in the model/crop grid until tiled placement. */
  private async boundedSelect(
    ctx: ToolContext, src: Source, op: SelectionOp, point: { x: number; y: number } | null = null,
    box: [number, number, number, number] | null = null, lasso: readonly number[] | null = null,
  ): Promise<void> {
    await this.busy(ctx, async (isCurrent, follow) => {
      const doc = ctx.store.doc;
      const answer = this.answerer(ctx, op, isCurrent, follow);
      // Answers become tiles on the way in, which is async: the chain keeps a
      // late first answer from landing on top of the final one.
      let delivered = Promise.resolve();
      const deliver = (m: HTMLCanvasElement): Promise<void> => (delivered = delivered.then(async () => {
        if (!isCurrent()) return;
        // A document whose selection is one canvas takes the answer as it is,
        // like a marquee's: as tiles it put the selection in tiled mode, and
        // Copy and the other commands then refused it (see selectionKit `fold`).
        if (!tiledSelection(doc)) { answer(m); return; }
        const surface = await objectMaskSurface(m, { x: 0, y: 0, width: doc.width, height: doc.height }, doc);
        answer(surface);
      }));
      const k = Math.max(doc.width, doc.height) > 16384 ? Math.min(1, 1024 / Math.max(doc.width, doc.height)) : 1;
      const size = { width: Math.max(1, Math.round(doc.width * k)), height: Math.max(1, Math.round(doc.height * k)) };
      const kx = size.width / doc.width, ky = size.height / doc.height;
      const adapt = (original: Source): Source => {
        // At 1:1 the work source is the source itself: the same canvas and the
        // same identity, so what the tool encoded ahead (the picture when it
        // was picked, the close-up while the box was dragged) is what this
        // gesture finds in SAM's cache.
        if (kx === 1 && ky === 1) return { ...original, region: original.region && (async reach => adapt(await original.region!(reach))) };
        const r = original.rect, x = Math.round(r.x * kx), y = Math.round(r.y * ky);
        const width = Math.max(1, Math.round((r.x + r.width) * kx) - x), height = Math.max(1, Math.round((r.y + r.height) * ky) - y);
        const canvas = newReadableCanvas(width, height); ctx2d(canvas).drawImage(original.canvas, 0, 0, width, height);
        return { canvas, modelCanvas: original.modelCanvas ?? original.canvas, identity: original.identity + '#work:' + kx + ',' + ky,
          rect: { x, y, width, height }, region: original.region && (async reach => {
            const requested = [reach[0]! / kx, reach[1]! / ky, reach[2]! / kx, reach[3]! / ky];
            const r0 = original.rect;
            requested[0] = Math.max(r0.x, requested[0]!); requested[1] = Math.max(r0.y, requested[1]!);
            requested[2] = Math.min(r0.x + r0.width, requested[2]!); requested[3] = Math.min(r0.y + r0.height, requested[3]!);
            // A very large box still uses the bounded global model image;
            // a close-up fitting a canvas reads the original pixels at 1:1.
            if (Math.max(requested[2]! - requested[0]!, requested[3]! - requested[1]!) > 16384) {
              const rect = { x: Math.max(x, Math.floor(reach[0]!)), y: Math.max(y, Math.floor(reach[1]!)),
                width: Math.max(1, Math.ceil(reach[2]!) - Math.floor(reach[0]!)), height: Math.max(1, Math.ceil(reach[3]!) - Math.floor(reach[1]!)) };
              const crop = newReadableCanvas(rect.width, rect.height); ctx2d(crop).drawImage(canvas, x - rect.x, y - rect.y);
              return { canvas: crop, rect, identity: original.identity + '#proxy-crop:' + JSON.stringify(rect) };
            }
            return adapt(await original.region!(requested));
          }) };
      };
      const workSource = adapt(src), workStore = Object.create(ctx.store) as typeof ctx.store;
      Object.defineProperty(workStore, 'doc', { value: { ...doc, ...size }, configurable: true, enumerable: true, writable: true });
      const workContext = { ...ctx, store: workStore };
      // The same complete cascade handles both paths. Its state is local to
      // this operation, so hover/decode and cancellation cannot change it.
      const worker = new ObjectSelectionTool(); worker.refineEdge = this.refineEdge;
      worker.refiner = this.refiner; worker.boxMethod = this.boxMethod; worker.workScale = k;
      // The subject cache is the one piece of state that outlives a gesture.
      // Left with the fresh worker, every drag ran the subject model again:
      // 1.4-6 s of a rectangle that Photoshop answers in half a second.
      worker.subject = this.subject;
      worker.subjectPending = this.subjectPending;
      let mask: HTMLCanvasElement | null;
      if (box) {
        const bounds: [number,number,number,number] = [box[0]*kx, box[1]*ky, box[2]*kx, box[3]*ky];
        mask = await worker.shapeAnswer(workContext, workSource, bounds, lasso?.map((v,i)=>v*(i%2?ky:kx)) ?? null, isCurrent, (m) => void deliver(m));
      } else if (point) {
        const answer = await worker.ask(workContext, workSource, [{x:point.x*kx,y:point.y*ky,label:1}], null);
        mask = softEdge(worker.refined(workContext, workSource, answer.mask, 256), EDGE_SOFTNESS*k, size);
      } else mask = worker.refined(workContext, workSource, await worker.pictureMask(workContext, workSource), 1024);
      this.subject = worker.subject ?? this.subject;
      // A subject the gesture started reading (it did not wait for it) is
      // the tool's too, so the next shape finds it instead of asking again.
      const reading = worker.subjectPending;
      if (reading && reading !== this.subjectPending) {
        this.subjectPending = reading;
        void reading.mask.then((m) => { if (this.subjectPending === reading) { this.subject = { key: reading.key, mask: m }; this.subjectPending = null; } }, () => {});
      }
      if (mask) await deliver(mask);
    });
  }

  /**
   * What a gesture commits its answers through: the first one as a history
   * step of its own, any later one in that one's place (see `replaceCommitted`).
   */
  private answerer(
    ctx: ToolContext,
    op: SelectionOp,
    isCurrent: () => boolean,
    follow: (settled: Promise<unknown>) => void,
  ): (mask: HTMLCanvasElement | TiledSurface) => void {
    let before: SelectionSnapshot | undefined;
    return (mask) => {
      if (!isCurrent()) return;
      if (before === undefined) {
        before = ctx.store.selection.snapshot();
        commitSelection(ctx, mask, op, { hardEdge: this.hardEdge });
      } else {
        replaceCommitted(ctx, before, mask, op, { hardEdge: this.hardEdge });
      }
      // The gesture's own commit is not someone else's edit. A tiled
      // selection bumps its version again when the tiles settle, so it is
      // read once they have.
      follow(ctx.store.selection.ready());
    };
  }

  /**
   * Run a gesture's work, with `isCurrent` saying whether anything has moved
   * on since it began; `follow` tells it the gesture itself changed the
   * selection, so its later answers still count.
   */
  private async busy(
    ctx: ToolContext,
    fn: (isCurrent: () => boolean, follow: (settled: Promise<unknown>) => void) => Promise<void>,
  ): Promise<void> {
    const gen = ++this.workGen;
    const doc = ctx.store.doc;
    let version = ctx.store.selection.version;
    /** The gesture's own commits still settling; the version is read when they have. */
    let settling = 0;
    const follow = (settled: Promise<unknown>): void => {
      settling++;
      void settled.finally(() => { settling--; version = ctx.store.selection.version; });
    };
    const revision = ctx.store.revision();
    const isCurrent = (): boolean => gen === this.workGen && ctx.store.doc === doc &&
      (settling > 0 || ctx.store.selection.version === version) && ctx.store.revision() === revision;
    this.working = true;
    ctx.status?.('Computing selection...');
    this.note = '';
    ctx.refreshOptions();
    try {
      await fn(isCurrent, follow);
    } catch (e) {
      if (gen === this.workGen) this.note = e instanceof Error ? e.message : String(e);
    } finally {
      if (gen === this.workGen) {
        this.working = false;
        // The status said "Computing selection..." until something else
        // replaced it, long after the answer, so the tool looked still at work.
        // An empty answer from one layer most often means the box missed it.
        ctx.status?.(this.note ? `Object Selection: ${this.note}`
          : !ctx.store.selection.empty ? 'Selection ready.'
            : this.allLayers ? 'Nothing found in the box.'
              : 'Nothing found on the active layer in the box. Turn on Sample All Layers to select from the whole picture.');
        ctx.refreshOptions();
        ctx.requestOverlay();
      }
    }
  }

  guide(): SelectionGuide | null {
    const d = this.drag;
    if (d) {
      const shape = this.mode === 'lasso'
        ? { kind: 'polygon' as const, points: d.points }
        : {
          kind: 'rect' as const,
          x: Math.min(d.start.x, d.cur.x), y: Math.min(d.start.y, d.cur.y),
          width: Math.abs(d.cur.x - d.start.x), height: Math.abs(d.cur.y - d.start.y),
        };
      return { shape, preview: null };
    }
    return this.preview ? { shape: null, preview: this.preview } : null;
  }
}

export const objectSelectionTool = new ObjectSelectionTool();

/** Select › Subject, for the menu: the same as the tool's button. */
export function selectSubject(ctx: ToolContext): Promise<void> {
  return objectSelectionTool.selectSubject(ctx);
}
