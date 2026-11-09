import { codecForEncoder } from './wasmCodec';
import { flag } from '../core/flags';
import { trackCanvas } from '../core/memory';
import { ctx2d, newCanvas, copyCanvas, resizeCanvas } from '../core/canvas';
import { intersect, rect, roundOut, snapOut, type Rect } from '../core/rect';
import { defaultsOf, type ParamValues } from '../core/types';
import { allCodecs, getCodec, type Codec } from './codecs';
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
  /**
   * Compression is opt-in: off, the app is a plain editor — nothing is
   * encoded, the Compressed view is unavailable and Export writes the clean
   * picture. Turned on in the Compression tab.
   */
  enabled: boolean;
  encoder?: 'browser' | 'wasm';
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
    enabled: false,
    codecId: 'jpeg',
    livePreview: 'adaptive',
    codecParams: {},
    passes: 1,
    maxDimension: 0,
    squishX: 1,
    squishY: 1,
    border: { enabled: false, width: 14, color: 'rgb(255,0,0)' },
  };
}

/**
 * The compression stage as it was last saved with the panel's button.
 *
 * Kept in this browser rather than in the document: a method you tuned for one
 * picture should still be there for the next one, while a project should not
 * carry a preference that belongs to whoever is editing it.
 */
const SETTINGS_KEY = 'lossy-layers.crunch';

export function saveCrunchSettings(s: CrunchSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch {
    // Storage can be unavailable in private or embedded contexts.
  }
}

/** The settings saved in this browser, or null when nothing usable was stored. */
export function loadCrunchSettings(): CrunchSettings | null {
  let raw: unknown = null;
  try {
    raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? 'null');
  } catch {
    return null;
  }
  return normalizeCrunch(raw);
}

/** Two settings that behave the same give the same string, whichever panels have been opened. */
export function crunchFingerprint(s: CrunchSettings): string {
  return JSON.stringify(normalizeCrunch(s));
}

/**
 * Settings read from outside (this browser's storage, or a project file), made
 * safe to use; null when `raw` is not settings at all.
 *
 * Every field is checked against the defaults and against the parameters its
 * codec actually declares, so a control renamed or retyped since the settings
 * were saved falls back instead of breaking the stage. Every codec comes back
 * with all its parameters, so the result does not depend on what was stored.
 */
export function normalizeCrunch(raw: unknown): CrunchSettings | null {
  if (!raw || typeof raw !== 'object') return null;
  const stored = raw as Record<string, unknown>, out = defaultCrunch();

  if (typeof stored['enabled'] === 'boolean') out.enabled = stored['enabled'];
  const codecId = stored['codecId'];
  if (typeof codecId === 'string' && getCodec(codecId)) out.codecId = codecId;
  if (stored['livePreview'] === 'full' || stored['livePreview'] === 'adaptive' || stored['livePreview'] === 'fast') {
    out.livePreview = stored['livePreview'];
  }

  const whole = (v: unknown, min: number, max: number): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : null;
  const ratio = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(2, Math.max(0.3, v)) : null;

  out.passes = whole(stored['passes'], 1, 30) ?? out.passes;
  out.maxDimension = whole(stored['maxDimension'], 0, 8192) ?? out.maxDimension;
  out.squishX = ratio(stored['squishX']) ?? out.squishX;
  out.squishY = ratio(stored['squishY']) ?? out.squishY;

  const border = stored['border'];
  if (border && typeof border === 'object') {
    const b = border as Record<string, unknown>;
    if (typeof b['enabled'] === 'boolean') out.border.enabled = b['enabled'];
    out.border.width = whole(b['width'], 1, 60) ?? out.border.width;
    if (typeof b['color'] === 'string') out.border.color = b['color'];
  }

  if (stored['encoder'] === 'wasm') out.encoder = 'wasm';

  const params = stored['codecParams'];
  const saved = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
  for (const codec of allCodecs()) {
    const clean = defaultsOf(codec.params), values = saved[codec.id];
    if (values && typeof values === 'object') {
      const given = values as Record<string, unknown>;
      for (const spec of codec.params) {
        const v = given[spec.key];
        if (typeof v !== typeof clean[spec.key]) continue;
        if (typeof v === 'number' && !Number.isFinite(v)) continue;
        if (spec.kind === 'choice' && !spec.options.some((o) => o.value === v)) continue;
        clean[spec.key] = spec.kind === 'range' ? Math.min(spec.max, Math.max(spec.min, v as number)) : v as number | boolean | string;
      }
      // The WASM encoder's own choice: not one of the codec's declared parameters.
      if (given['wasmMode'] === 'mozjpeg') clean['wasmMode'] = 'mozjpeg';
    }
    out.codecParams[codec.id] = clean;
  }
  return out;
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
  area?: Rect | null;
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

const scratch: HTMLCanvasElement[] = [];
function acquire(): HTMLCanvasElement { return scratch.pop() ?? trackCanvas(newCanvas(1, 1), 'crunch'); }
function release(c: HTMLCanvasElement): void { if (scratch.length < 6) scratch.push(c); else resizeCanvas(c, 1, 1); }
function buildStage(source: HTMLCanvasElement, s: CrunchSettings, destination?: HTMLCanvasElement): HTMLCanvasElement {
  const g = crunchGeometry(source.width, source.height, s);
  const framed = s.border.enabled && s.border.width > 0;
  // Nothing to resize or draw: hand the source straight to the codec, which
  // reads it before yielding (see `Codec.run`). A full-size copy here was
  // one of the larger costs of every live encode.
  if (!framed && g.w === source.width && g.h === source.height) return source;
  const stage = destination ?? trackCanvas(newCanvas(g.w, g.h), 'crunch');
  resizeCanvas(stage, g.w, g.h);
  const c = ctx2d(stage);
  c.imageSmoothingQuality = 'high';
  c.clearRect(0, 0, stage.width, stage.height);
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
  /** True for the save path: a codec may build a larger file only then. */
  forExport = false,
  /** `source` is already at the codec's reduced size (see `Codec.reduced`). */
  reduced = false,
): Promise<CrunchResult> {
  const reuse = flag('crunchPingPong');
  const buffers = reuse ? [acquire(), acquire(), acquire()] : [];
  try {
  const t0 = performance.now();
  const registered = getCodec(settings.codecId) ?? getCodec('jpeg');
  const codec = registered ? codecForEncoder(registered, settings.encoder, String(settings.codecParams[registered.id]?.['wasmMode'] ?? 'baseline')) : null;
  // The stage may be `source` itself. That is safe because every codec reads
  // its input before its first await, and later passes only ever see the
  // previous pass's own output.
  let work = buildStage(source, settings, buffers[2]);
  let last: Blob | null = null;
  let bytes = 0;

  if (!codec) return { canvas: work, blob: null, bytes: 0, passes: 0, elapsedMs: 0, partial: false };
  const values = paramsFor(settings, registered!);

  // Only when the stage is the document pixel for pixel: `changed` is in
  // document pixels, and a resized or squished stage resamples across them in
  // ways no block margin bounds exactly. A frame is fine; it is drawn at the
  // same place every time.
  if (patch && passes > 0 && blockLocal(codec) && patch.base !== work
    && work.width === source.width && work.height === source.height
    && patch.base.width === work.width && patch.base.height === work.height) {
    return patchRegion(codec, values, work, passes, patch, cancelled, t0);
  }

  for (let i = 0; i < passes; i++) {
    if (cancelled()) break;
    const endPass = tracer.begin(`pass ${i + 1}`, 'encode', { codec: codec.id }, Track.encode);
    const pass = await codec.run(work, values, { index: i, total: passes, destination: buffers[i % 2], forExport, reduced: reduced && i === 0 });
    endPass({ bytes: pass.reportedBytes ?? pass.blob.size, width: pass.canvas.width, height: pass.canvas.height });
    if (cancelled()) break;
    if (pass.blob.size > 0) {
      last = pass.blob;
      bytes = pass.reportedBytes ?? pass.blob.size;
    }
    work = pass.canvas;
  }

  return { canvas: reuse ? trackCanvas(copyCanvas(work), 'crunch') : work, blob: last, bytes, passes, elapsedMs: performance.now() - t0, partial: false };
  } finally { for (const c of buffers) release(c); }
}

/**
 * Re-encode only the blocks around `patch.changed` and paste them into
 * `patch.base`, in place.
 *
 * In a block codec a pixel's result depends on its own block, plus (through
 * chroma upsampling on decode) a sliver of the next one. So a change alters
 * the output of its own blocks and, each pass, reaches one block further:
 * measured in Chrome, never more than 16 × (passes − 1) + 1 px beyond the
 * blocks that changed. The area to replace is therefore the changed blocks
 * plus a block per pass; and to compute that area exactly, the crop around it
 * needs another block per pass plus one. `blockLocal` has verified the whole
 * procedure, end to end, against this browser's encoder.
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
  const end = tracer.begin('region', 'encode', { codec: codec.id, passes, changed: patch.changed }, Track.encode);
  const area = await patchInto(codec, values, stage, passes, patch.base, patch.changed, cancelled);
  end();
  return { canvas: patch.base, blob: null, bytes: 0, passes, elapsedMs: performance.now() - t0, partial: true, area };
}

/** The work of `patchRegion`, shared with the test that proves it. */
async function patchInto(
  codec: Codec,
  values: ParamValues,
  stage: HTMLCanvasElement,
  passes: number,
  base: HTMLCanvasElement,
  changed: Rect,
  cancelled: Cancelled = () => false,
): Promise<Rect | null> {
  const B = codec.block!;
  const whole = rect(0, 0, stage.width, stage.height);
  const affected = intersect(roundOut(snapOut(changed, B), B * passes), whole);
  if (!affected) return null;
  const crop = intersect(snapOut(roundOut(affected, B * (passes + 1)), B), whole)!;
  let work = trackCanvas(newCanvas(crop.w, crop.h), 'crunch');
  // Read the stage now, before the first await: it may be the live composite.
  ctx2d(work).drawImage(stage, -crop.x, -crop.y);
  for (let i = 0; i < passes; i++) {
    if (cancelled()) return null;
    work = (await codec.run(work, values, { index: i, total: passes })).canvas;
  }
  const c = ctx2d(base);
  c.save();
  c.beginPath();
  c.rect(affected.x, affected.y, affected.w, affected.h);
  c.clip();
  c.clearRect(affected.x, affected.y, affected.w, affected.h);
  // A whole-image draw at an integer offset: exact, unlike a sub-rectangle one.
  c.drawImage(work, crop.x, crop.y);
  c.restore();
  return affected;
}

export interface CellSource { width: number; height: number; readRegion(area: Rect): Promise<HTMLCanvasElement>; drawView(ctx: CanvasRenderingContext2D, view: { rect: Rect; scale: number }): void }
export async function encodeCell(codec: Codec, values: ParamValues, stage: HTMLCanvasElement | CellSource, passes: number, cell: Rect, cancelled: Cancelled): Promise<ImageBitmap | null> {
  const margin = codec.block! * (passes + 1);
  const crop = intersect(snapOut(roundOut(cell, margin), codec.block!), rect(0, 0, stage.width, stage.height))!;
  let work = trackCanvas(newCanvas(crop.w, crop.h), 'crunch');
  if ('readRegion' in stage) ctx2d(work).drawImage(await stage.readRegion(crop), 0, 0);
  else ctx2d(work).drawImage(stage, -crop.x, -crop.y);
  for (let i = 0; i < passes; i++) {
    if (cancelled()) return null;
    work = (await codec.run(work, values, { index: i, total: passes })).canvas;
  }
  if (cancelled()) return null;
  return createImageBitmap(work, cell.x - crop.x, cell.y - crop.y, cell.w, cell.h);
}

/**
 * Whether a codec's `block` claim holds in this browser, tested once, end to
 * end: encode an image, change a little of it, patch the change into the first
 * result the way the live preview does, and compare every pixel with a full
 * encode of the changed image. Until the test has finished the answer is no,
 * so the first encodes simply run full.
 */
const locality = new Map<string, boolean | 'testing'>();

export function blockLocal(codec: Codec): boolean {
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
  // Not a multiple of the block, so the image edges are exercised too.
  const W = B * 17 + 5;
  const H = B * 13 + 7;
  const paint = (c: HTMLCanvasElement): void => {
    const s = ctx2d(c);
    const g = s.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, '#1b3b52');
    g.addColorStop(0.5, '#c94');
    g.addColorStop(1, '#3a8');
    s.fillStyle = g;
    s.fillRect(0, 0, W, H);
    for (let i = 0; i < 500; i++) {
      s.fillStyle = `hsla(${(i * 37) % 360},70%,${30 + (i % 50)}%,.6)`;
      s.fillRect((i * 7919) % W, (i * 104729) % H, 2 + (i % 13), 2 + (i % 9));
    }
  };
  const values = defaultsOf(codec.params);
  const run = async (c: HTMLCanvasElement, passes: number): Promise<HTMLCanvasElement> => {
    let w = c;
    for (let i = 0; i < passes; i++) w = (await codec.run(w, values, { index: i, total: passes })).canvas;
    return w;
  };

  for (const passes of [1, 3]) {
    const before = trackCanvas(newCanvas(W, H), 'crunch');
    paint(before);
    const after = trackCanvas(newCanvas(W, H), 'crunch');
    paint(after);
    // A small change, off the block grid, in the interior and at an edge.
    const changes = [rect(B * 7 + 3, B * 6 + 5, 7, 5), rect(W - 4, 2, 4, 9)];
    const ac = ctx2d(after);
    ac.fillStyle = '#e0f';
    for (const r of changes) ac.fillRect(r.x, r.y, r.w, r.h);

    const patched = await run(before, passes);
    // `run` may hand back its input for a format the browser lacks.
    if (patched === before) return false;
    for (const r of changes) await patchInto(codec, values, after, passes, patched, r);
    const full = await run(after, passes);
    const a = ctx2d(patched).getImageData(0, 0, W, H).data;
    const b = ctx2d(full).getImageData(0, 0, W, H).data;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  }
  return true;
}
