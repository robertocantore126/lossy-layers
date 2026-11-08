import { ctx2d, newCanvas } from '../core/canvas';
import { intersect, rect, type Rect } from '../core/rect';
import { maskTile, selectionArea, type DocSelection } from '../core/selectionTiles';
import type { Store } from '../core/store';
import { runGraph, uploadImage, type RunEvents } from './comfy';
import { buildGraph, type GenerateMode, type GraphSource, type SamplerSettings } from './graph';

/** SD's latent is an eighth of the picture, so every side must divide by 8. */
const SIDE_STEP = 8;
const MIN_SIDE = 256;
const MAX_SIDE = 1536;
/** What transparent parts of the document look like to the model. */
const NEUTRAL = '#808080';
/** Share of the selection's long side shown around it, so an inpaint sees what it must match. */
const CONTEXT = 0.3;
const MIN_CONTEXT = 32;

export interface GenerateRequest extends SamplerSettings {
  mode: GenerateMode;
  /** The side of the square whose area the model works at: 512 for SD 1.5. */
  resolution: number;
}

export interface GenerateResult {
  canvas: HTMLCanvasElement;
  mask: HTMLCanvasElement | null;
  box: Rect;
  /** The size the model actually worked at. */
  width: number;
  height: number;
}

/** The model's canvas for a box: its area near resolution², keeping the box's shape. */
export function workingSize(box: Rect, resolution: number): { width: number; height: number } {
  const scale = resolution / Math.sqrt(box.w * box.h);
  const side = (n: number): number => Math.min(MAX_SIDE, Math.max(MIN_SIDE, Math.round((n * scale) / SIDE_STEP) * SIDE_STEP));
  return { width: side(box.w), height: side(box.h) };
}

/** The selection's whole box as one alpha canvas, for either kind of selection. */
async function selectionIn(selection: DocSelection, box: Rect): Promise<HTMLCanvasElement> {
  const out = newCanvas(box.w, box.h), c = ctx2d(out);
  for (let y = 0; y < box.h; y += 256) for (let x = 0; x < box.w; x += 256) {
    c.drawImage(await maskTile(selection, box.x + x, box.y + y, Math.min(256, box.w - x), Math.min(256, box.h - y)), x, y);
  }
  return out;
}

function scaled(source: CanvasImageSource, width: number, height: number, background?: string): HTMLCanvasElement {
  const out = newCanvas(width, height), c = ctx2d(out);
  if (background) { c.fillStyle = background; c.fillRect(0, 0, width, height); }
  c.imageSmoothingQuality = 'high';
  c.drawImage(source, 0, 0, width, height);
  return out;
}

/** White where the model may paint, black elsewhere: LoadImageMask reads the red channel. */
function maskImage(alpha: HTMLCanvasElement, width: number, height: number): HTMLCanvasElement {
  const white = scaled(alpha, width, height), c = ctx2d(white);
  c.globalCompositeOperation = 'source-in';
  c.fillStyle = '#ffffff';
  c.fillRect(0, 0, width, height);
  c.globalCompositeOperation = 'destination-over';
  c.fillStyle = '#000000';
  c.fillRect(0, 0, width, height);
  return white;
}

/**
 * Run one generation and hand back its pixels, placed in document space.
 * Nothing touches the document here: what arrives after a long wait is judged
 * by the caller against the document as it is then.
 */
export async function generate(store: Store, r: GenerateRequest, clientId: string, events: RunEvents, signal: AbortSignal): Promise<GenerateResult> {
  const doc = store.doc;
  const whole = rect(0, 0, doc.width, doc.height);
  const mask = store.selection.empty ? null : store.selection.tiled ? await store.selection.ready() : store.selection.mask;
  const selection: DocSelection | null = mask ? { mask, layer: { x: 0, y: 0, scaleX: 1, scaleY: 1 }, doc } : null;
  const tight = selection ? selectionArea(selection, doc.width, doc.height) : null;
  if (r.mode === 'inpaint' && !tight) throw new Error('Select the area to repaint first.');

  let box = tight ?? whole;
  if (r.mode === 'inpaint') {
    const margin = Math.max(MIN_CONTEXT, Math.round(Math.max(box.w, box.h) * CONTEXT));
    box = intersect(rect(box.x - margin, box.y - margin, box.w + margin * 2, box.h + margin * 2), whole) ?? box;
  }
  const { width, height } = workingSize(box, r.resolution);
  const alpha = selection && tight ? await selectionIn(selection, box) : null;

  let source: GraphSource = { mode: 'text', width, height };
  if (r.mode !== 'text') {
    const picture = await store.serviceCompositor.compositeBandAsync({ ...doc, matte: 'rgba(0,0,0,0)' }, box, newCanvas(box.w, box.h));
    signal.throwIfAborted();
    const job = `lossy_${crypto.randomUUID()}`;
    const image = await uploadImage(scaled(picture, width, height, NEUTRAL), `${job}.png`);
    if (r.mode === 'image') source = { mode: 'image', image };
    else source = { mode: 'inpaint', image, mask: await uploadImage(maskImage(alpha!, width, height), `${job}_mask.png`) };
  }

  const bitmap = await runGraph(buildGraph(r, source), clientId, events, signal);
  try {
    return { canvas: scaled(bitmap, box.w, box.h), mask: alpha, box, width, height };
  } finally {
    bitmap.close();
  }
}
