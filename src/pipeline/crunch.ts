import { ctx2d, newCanvas } from '../core/canvas';
import { intersect, rect, roundOut, snapOut, type Rect } from '../core/rect';
import { defaultsOf, type ParamValues } from '../core/types';
import { getCodec, type Codec } from './codecs';
import { tracer, Track } from '../core/trace';

/**
 * How faithful the preview stays while you are dragging.
 *
 * `full` always shows the real result, which is what you want when judging a
 * method. `fast` drops to a single pass, which was the old fixed behaviour
 * and makes a strong method look weak mid-stroke. `adaptive` fits as many
 * passes as the frame budget allows.
 */
export type LivePreview = 'full' | 'adaptive' | 'fast';

export interface CrunchSettings {
  /** Which compression method runs. See `pipeline/codecs`. */
  codecId: string;
  livePreview: LivePreview;
  /** Kept per codec, so switching back and forth remembers your settings. */
  codecParams: Record<string, ParamValues>;
  /** How many times to re-encode. Each pass eats the previous one's artifacts. */
  passes: number;
  /** Longest side before encoding; 0 keeps the document size. */
  maxDimension: number;
  squishX: number;
  squishY: number;
  border: { enabled: boolean; width: number; color: string };
}

export function defaultCrunch(): CrunchSettings {
  return {
    codecId: 'jpeg',
    livePreview: 'full',
    codecParams: {},
    passes: 1,
    maxDimension: 0,
    squishX: 1,
    squishY: 1,
    border: { enabled: false, width: 14, color: 'rgb(255,0,0)' },
  };
}

/** The parameter values for a codec, filling in defaults on first use. */
export function paramsFor(settings: CrunchSettings, codec: Codec): ParamValues {
  let values = settings.codecParams[codec.id];
  if (!values) {
    values = defaultsOf(codec.params);
    settings.codecParams[codec.id] = values;
  }
  return values;
}

export interface CrunchResult {
  canvas: HTMLCanvasElement;
  /** A saveable file, for export. */
  blob: Blob | null;
  /** What the method actually costs, which is not always the file's size. */
  bytes: number;
  passes: number;
  elapsedMs: number;
  /**
   * True when only a region was re-encoded into a previous result. The
   * pixels are exact, but there is no file and no size to report.
   */
  partial: boolean;
}

/**
 * A previous full result to bring up to date, and the area of the source
 * that changed since it was made. See `Codec.block`.
 */
export interface CrunchPatch {
  base: HTMLCanvasElement;
  changed: Rect;
}

/**
 * Geometry applied before the codec sees anything. Pure scaling, so a point
 * on the output maps back to the document by dividing it out.
 */
export function crunchGeometry(w: number, h: number, s: CrunchSettings): { w: number; h: number } {
  let ow = w;
  let oh = h;
  if (s.maxDimension && Math.max(ow, oh) > s.maxDimension) {
    const r = s.maxDimension / Math.max(ow, oh);
    ow = Math.round(ow * r);
    oh = Math.round(oh * r);
  }
  return {
    w: Math.max(1, Math.round(ow * s.squishX)),
    h: Math.max(1, Math.round(oh * s.squishY)),
  };
}

function buildStage(source: HTMLCanvasElement, s: CrunchSettings): HTMLCanvasElement {
  const g = crunchGeometry(source.width, source.height, s);
  const framed = s.border.enabled && s.border.width > 0;
  // Nothing to resize or draw: hand the source straight to the codec, which
  // reads it before yielding (see `Codec.run`). A full-size copy here was
  // one of the larger costs of every live encode.
  if (!framed && g.w === source.width && g.h === source.height) return source;
  const stage = newCanvas(g.w, g.h);
  const c = ctx2d(stage);
  c.imageSmoothingQuality = 'high';
  c.drawImage(source, 0, 0, g.w, g.h);
  if (framed) {
    c.lineWidth = s.border.width;
    c.strokeStyle = s.border.color;
    // Inset by half so the stroke lands inside the frame, as Pillow draws it.
    c.strokeRect(s.border.width / 2, s.border.width / 2, g.w - s.border.width, g.h - s.border.width);
  }
  return stage;
}

/** A cancellation token. `crunch` bails as soon as `cancelled()` turns true. */
export type Cancelled = () => boolean;

/**
 * Run the selected compression method over the image, `passes` times.
 *
 * A single pass is ordinary compression. Repeated passes are generation loss,
 * where each round is handed the previous round's own artifacts to compress
 * again, which is where the look comes from.
 */
export async function crunch(
  source: HTMLCanvasElement,
  settings: CrunchSettings,
  passes: number,
  cancelled: Cancelled = () => false,
  patch: CrunchPatch | null = null,
): Promise<CrunchResult> {
  const t0 = performance.now();
  const codec = getCodec(settings.codecId) ?? getCodec('jpeg');
  // The stage may be `source` itself. That is safe because every codec reads
  // its input before its first await, and later passes only ever see the
  // previous pass's own output.
  let work = buildStage(source, settings);
  let last: Blob | null = null;
  let bytes = 0;

  if (!codec) return { canvas: work, blob: null, bytes: 0, passes: 0, elapsedMs: 0, partial: false };
  const values = paramsFor(settings, codec);

  if (patch && passes > 0 && blockLocal(codec) && patch.base !== work
    && patch.base.width === work.width && patch.base.height === work.height) {
    return patchRegion(codec, values, work, passes, patch, cancelled, t0);
  }

  for (let i = 0; i < passes; i++) {
    if (cancelled()) break;
    const endPass = tracer.begin(`pass ${i + 1}`, 'encode', { codec: codec.id }, Track.encode);
    const pass = await codec.run(work, values, { index: i, total: passes });
    endPass({ bytes: pass.reportedBytes ?? pass.blob.size, width: pass.canvas.width, height: pass.canvas.height });
    if (cancelled()) break;
    if (pass.blob.size > 0) {
      last = pass.blob;
      bytes = pass.reportedBytes ?? pass.blob.size;
    }
    work = pass.canvas;
  }

  return { canvas: work, blob: last, bytes, passes, elapsedMs: performance.now() - t0, partial: false };
}

/**
 * Re-encode only the blocks around `patch.changed` and paste them into
 * `patch.base`, in place.
 *
 * In a block codec a pixel's result depends on its own block, plus (through
 * chroma upsampling on decode) a sliver of the next one, so each pass lets a
 * change reach one block further. Cropping with a margin of a block per pass
 * plus one, on the block grid, reproduces the full encode exactly inside the
 * changed blocks. `blockLocal` has checked that against this browser.
 */
async function patchRegion(
  codec: Codec,
  values: ParamValues,
  stage: HTMLCanvasElement,
  passes: number,
  patch: CrunchPatch,
  cancelled: Cancelled,
  t0: number,
): Promise<CrunchResult> {
  const B = codec.block!;
  const whole = rect(0, 0, stage.width, stage.height);
  const inner = intersect(snapOut(patch.changed, B), whole);
  const done = (): CrunchResult =>
    ({ canvas: patch.base, blob: null, bytes: 0, passes, elapsedMs: performance.now() - t0, partial: true });
  if (!inner) return done();

  const crop = intersect(snapOut(roundOut(inner, B * (passes + 1)), B), whole)!;
  let work = newCanvas(crop.w, crop.h);
  // Read the stage now, before the first await: it may be the live composite.
  ctx2d(work).drawImage(stage, -crop.x, -crop.y);

  const end = tracer.begin('region', 'encode', { codec: codec.id, passes, crop, inner }, Track.encode);
  for (let i = 0; i < passes; i++) {
    if (cancelled()) break;
    work = (await codec.run(work, values, { index: i, total: passes })).canvas;
  }
  end();

  const c = ctx2d(patch.base);
  c.save();
  c.beginPath();
  c.rect(inner.x, inner.y, inner.w, inner.h);
  c.clip();
  c.clearRect(inner.x, inner.y, inner.w, inner.h);
  // A whole-image draw at an integer offset: exact, unlike a sub-rectangle one.
  c.drawImage(work, crop.x, crop.y);
  c.restore();
  return done();
}

/**
 * Whether a codec's `block` claim holds in this browser, tested once by
 * encoding a synthetic image whole and in part and comparing. Until the
 * test has finished the answer is no, so the first encodes simply run full.
 */
const locality = new Map<string, boolean | 'testing'>();

function blockLocal(codec: Codec): boolean {
  if (!codec.block) return false;
  const known = locality.get(codec.id);
  if (known === undefined) {
    locality.set(codec.id, 'testing');
    void testLocality(codec).then(
      (ok) => locality.set(codec.id, ok),
      () => locality.set(codec.id, false),
    );
  }
  return known === true;
}

async function testLocality(codec: Codec): Promise<boolean> {
  const B = codec.block!;
  const W = B * 14;
  const H = B * 11;
  const src = newCanvas(W, H);
  const s = ctx2d(src);
  const g = s.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, '#1b3b52');
  g.addColorStop(0.5, '#c94');
  g.addColorStop(1, '#3a8');
  s.fillStyle = g;
  s.fillRect(0, 0, W, H);
  for (let i = 0; i < 400; i++) {
    s.fillStyle = `hsla(${(i * 37) % 360},70%,${30 + (i % 50)}%,.6)`;
    s.fillRect((i * 7919) % W, (i * 104729) % H, 2 + (i % 13), 2 + (i % 9));
  }

  const values = defaultsOf(codec.params);
  const passes = 2;
  const run = async (c: HTMLCanvasElement): Promise<HTMLCanvasElement> => {
    let w = c;
    for (let i = 0; i < passes; i++) w = (await codec.run(w, values, { index: i, total: passes })).canvas;
    return w;
  };

  const full = await run(src);
  // An interior block, cropped the way patchRegion crops.
  const inner = rect(B * 6, B * 5, B, B);
  const crop = intersect(roundOut(inner, B * (passes + 1)), rect(0, 0, W, H))!;
  const part = newCanvas(crop.w, crop.h);
  ctx2d(part).drawImage(src, -crop.x, -crop.y);
  const partOut = await run(part);

  const a = ctx2d(full).getImageData(inner.x, inner.y, B, B).data;
  const b = ctx2d(partOut).getImageData(inner.x - crop.x, inner.y - crop.y, B, B).data;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
