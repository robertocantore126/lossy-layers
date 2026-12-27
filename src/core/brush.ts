import { flag } from './flags';
import type { Point } from './types';
import { union, type Rect } from './rect';
import { clamp, ctx2d, hexToRgb, newCanvas } from './canvas';
import { tipTable, type TipKind } from './brush-tip';
import { Breakup, CoverageMap, type Accumulate, type CoverageSnapshot, type Dab } from './brush-coverage';
import { BrushWorkerClient } from './brushClient';

let sharedBrushWorker: BrushWorkerClient | null = null;
function getBrushWorker(): BrushWorkerClient | null {
  if (!flag('dabKernel')) return null;
  sharedBrushWorker ??= new BrushWorkerClient();
  return sharedBrushWorker.available ? sharedBrushWorker : null;
}
/** The live stroke's dabs are laid in the worker, so taking every pen sample costs the main thread nothing. */
export function strokeOffloaded(): boolean { return sharedBrushWorker?.active ?? false; }
/** Below this diameter a dab costs less than the trip to the worker and back. */
const OFFLOAD_DIAMETER = 48;

/**
 * One brush engine for every tool that paints with a tip.
 *
 * The behaviour is photocraft's (crates/paint): its measured round tip, its
 * float coverage that flow builds up towards a per-dab ceiling, spacing as a
 * fraction of the pressure-scaled diameter, and dynamics drawn from a seeded
 * stream so a stroke is reproducible. Fotox's Feather tip rides on the same
 * engine as a second profile with its own accumulation rule.
 */
export interface BrushSettings {
  /** Diameter in layer pixels. For the feather tip, the solid core's. */
  size: number;
  /** 0 (soft) .. 1 (hard). */
  hardness: number;
  /** Ceiling for the whole stroke, applied once when it commits. */
  opacity: number;
  /** How much each dab lays down; below 1 a stroke builds up as it overlaps itself. */
  flow: number;
  /** Dab spacing as a fraction of the diameter. */
  spacing: number;
  /** 0 = raw pointer, higher lags the pen behind to iron out shake. */
  smoothing: number;
  /** Pen pressure scales the diameter (Shape Dynamics › Size › Pen Pressure). */
  pressureSize: boolean;
  /** Pen pressure scales each dab's flow (Transfer › Flow). */
  pressureFlow: boolean;
  /** Pen pressure caps each dab's strength (Transfer › Opacity). */
  pressureOpacity: boolean;
  /** Airbrush: keep laying dabs while the pointer rests. */
  buildUp: boolean;
  /** Dabs per second while the pointer rests. */
  buildUpRate: number;
  /** 0..4: how far a dab may land off the path, in radii. */
  scatter: number;
  /** Scatter in every direction rather than only across the stroke. */
  scatterBothAxes: boolean;
  /** 0..1, 1 = round. */
  roundness: number;
  /** The tip's own rotation in degrees. */
  angle: number;
  /** Turn the tip along the direction of travel (Angle › Direction). */
  angleFollowsStroke: boolean;
  /** 0..1 of ±180°. */
  angleJitter: number;
  /** 0..1: how much of each dab's diameter is left to chance. */
  sizeJitter: number;
  /** Lighter interior, darker rim, as a drying watercolour. */
  wetEdges: boolean;
  /** No antialiasing: coverage is all or nothing (the pencil). */
  aliased: boolean;
  /** With `aliased`, a whole-pixel square instead of a disc (pixel brush, Block eraser). */
  square: boolean;
  /** Which profile the round tip fades with. */
  tip: TipKind;
  /** Feather tip only: how far the fade runs on each side of the core, in pixels. */
  feather: number;
  /** Feather tip only: 0..1 of cloud noise in the fade band. */
  breakup: number;
  /** How the stroke lands on the layer (the brush's blend mode). */
  mode: GlobalCompositeOperation;
  color: string;
}

export function defaultBrush(): BrushSettings {
  return {
    size: 60,
    hardness: 0,
    opacity: 1,
    flow: 1,
    spacing: 0.1,
    smoothing: 0.1,
    pressureSize: true,
    pressureFlow: false,
    pressureOpacity: false,
    buildUp: false,
    buildUpRate: 20,
    scatter: 0,
    scatterBothAxes: false,
    roundness: 1,
    angle: 0,
    angleFollowsStroke: false,
    angleJitter: 0,
    sizeJitter: 0,
    wetEdges: false,
    aliased: false,
    square: false,
    tip: 'round',
    feather: 0,
    breakup: 0,
    mode: 'source-over',
    // Black ink on the white sheet the app opens on (Photoshop's default pair).
    color: '#000000',
  };
}

/** Fotox's Feather Eraser, as it ships: a 150 px core fading over 300 px. */
export function featherBrush(): BrushSettings {
  return { ...defaultBrush(), tip: 'feather', size: 150, feather: 300, flow: 0.6, spacing: 0.2, smoothing: 0.25, pressureSize: false };
}

/** A pointer sample. `pressure` is 0..1; a mouse reports 1. */
export interface StrokeSample extends Point {
  pressure: number;
}

/** What the tip actually is once the feather is folded in. */
export interface TipSpec {
  diameter: number;
  hardness: number;
  accumulate: Accumulate;
}

/**
 * The feather tip's two numbers become a diameter and a hardness, Fotox's
 * `feather_from`: diameter = core + 2 × feather, hardness = core / diameter.
 * It always takes the strongest touch rather than building up.
 */
export function tipSpec(s: BrushSettings): TipSpec {
  if (s.tip === 'feather') {
    const diameter = Math.min(5000, s.size + 2 * Math.max(0, s.feather));
    return { diameter, hardness: clamp(s.size / diameter, 0, 1), accumulate: 'max' };
  }
  return { diameter: s.size, hardness: s.hardness, accumulate: 'buildup' };
}

/** Diameter at a pressure, before jitter. This is what spacing is measured against. */
export function baseDiameter(s: BrushSettings, pressure: number): number {
  const d = tipSpec(s).diameter;
  return s.pressureSize ? d * clamp(pressure, 0, 1) : d;
}

/** mulberry32: a small seedable stream, so a stroke's jitter is reproducible. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Exponential smoothing towards the raw pointer, photocraft's `smooth`.
 * At 0 it is exactly the raw input.
 */
export function smoothToward(current: StrokeSample, target: StrokeSample, smoothing: number): StrokeSample {
  const k = 1 - clamp(smoothing, 0, 0.95);
  return {
    x: current.x + (target.x - current.x) * k,
    y: current.y + (target.y - current.y) * k,
    pressure: current.pressure + (target.pressure - current.pressure) * k,
  };
}

/**
 * Places points along a path at a spacing that may change as it goes.
 *
 * The distance since the last point carries from one segment to the next,
 * which is what makes spacing a property of the path rather than of the
 * pointer: a line drawn slowly comes out no denser than one drawn fast.
 */
export class PathWalker {
  private travelled = 0;

  constructor(private step: (p: StrokeSample) => number) {}

  /** Restart spacing here, after a point placed directly. */
  reset(): void {
    this.travelled = 0;
  }

  walk(a: StrokeSample, b: StrokeSample, emit: (p: StrokeSample, direction: number) => void): void {
    const dx = b.x - a.x, dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    if (dist <= 0) return;
    const direction = Math.atan2(dy, dx);
    let at = Math.max(0, this.step(a) - this.travelled);
    let last = -1;
    while (at <= dist) {
      const t = at / dist;
      const p = { x: a.x + dx * t, y: a.y + dy * t, pressure: a.pressure + (b.pressure - a.pressure) * t };
      emit(p, direction);
      last = at;
      at += this.step(p);
    }
    this.travelled = last >= 0 ? dist - last : this.travelled + dist;
  }
}

/**
 * One stroke: the coverage it has built and the picture of it.
 *
 * `canvas` holds the stroke as colour with coverage for alpha, at the stroke's
 * own opacity of 1; the tool merges it once, at `opacity`, on release. It is
 * refreshed from coverage after each input event by default. WASM painting
 * defers that conversion until `renderPreview`, so coverage is sufficient for
 * the commit and only displayed input batches need an RGBA picture.
 * `takeDirty` reports all changed coverage to the compositor independently.
 *
 * On a large layer the canvas is sparse: it covers only what the stroke has
 * reached, grown in 256-pixel steps, and sits at `originX/Y` in the layer.
 */
export class BrushStroke {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  originX = 0;
  originY = 0;
  /** Where the smoothed pen is, which lags the raw pointer. */
  last: StrokeSample;
  /** Everything painted so far, in layer pixels. */
  bounds: Rect | null = null;
  private dirty: Rect | null = null;
  /** Goes up whenever the coverage changed. */
  revision = 0;
  private previewDirty: Rect | null = null;
  private previewBounds: Rect | null = null;
  private readonly sparse: boolean;
  private readonly map: CoverageMap;
  private readonly walker: PathWalker;
  private readonly spec: TipSpec;
  private readonly rgb: readonly [number, number, number];
  /**
   * The stroke's colour as `0xAABBGGRR`, the word the tile store's blend takes.
   * One stroke is one colour, which is what lets it be committed as a coverage
   * mask plus this word instead of as a picture.
   */
  readonly colorWord: number;
  private readonly breakup: Breakup | null;
  private readonly random: () => number;
  /** The direction the pen last moved in; down until it has moved. */
  direction = Math.PI / 2;
  /** The previous dab, which a feather stroke sweeps from. */
  private prev: Dab | null = null;
  /** The coverage already holds at least `prev`'s own disc everywhere. */
  private covered = false;
  /**
   * A swept stroke with nothing left to chance follows the pen itself rather
   * than dabs at the spacing; jitter and scatter are drawn per dab, so with
   * them the spacing still decides how often.
   */
  private readonly followsPen: boolean;
  /** The worker laying this stroke's dabs, for large round tips (flag `dabKernel`). */
  private worker: { client: BrushWorkerClient; id: number } | null = null;
  /** Dabs sent and not answered yet, and dabs laid since: neither is in `map`. */
  private inFlight: Dab[] = [];
  private queued: Dab[] = [];

  constructor(
    readonly width: number,
    readonly height: number,
    readonly settings: BrushSettings,
    color: string,
    start: StrokeSample,
    forceSparse = false,
    seed = (Math.random() * 2 ** 32) >>> 0,
    private readonly deferPreview = false,
    /** Called when dabs laid in the worker arrive. Without it the stroke stays on the main thread. */
    onAsyncUpdate?: () => void,
  ) {
    this.sparse = deferPreview || forceSparse || (flag('sparseStroke') && width * height > 512 * 512);
    this.canvas = newCanvas(this.sparse ? 1 : width, this.sparse ? 1 : height);
    this.ctx = ctx2d(this.canvas);
    this.last = start;
    this.spec = tipSpec(settings);
    this.map = new CoverageMap(width, height, settings.wetEdges && !settings.aliased);
    this.rgb = hexToRgb(color);
    this.colorWord = ((this.rgb[0] & 255) | ((this.rgb[1] & 255) << 8) | ((this.rgb[2] & 255) << 16) | 0xff000000) >>> 0;
    this.breakup = settings.tip === 'feather' && settings.breakup > 0
      ? new Breakup(clamp(settings.breakup, 0, 1), Math.max(8, settings.feather / 2))
      : null;
    this.random = seeded(seed);
    this.followsPen = this.spec.accumulate === 'max' && settings.scatter <= 0 && settings.sizeJitter <= 0;
    const canOffload = onAsyncUpdate && this.spec.accumulate === 'buildup' && settings.tip === 'round'
      && !settings.aliased && !settings.square && !settings.wetEdges
      && this.spec.diameter >= OFFLOAD_DIAMETER;
    const client = canOffload ? getBrushWorker() : null;
    if (client) {
      const id = client.begin(width, height, this.spec.hardness, {
        cells: (cells) => {
          this.inFlight = [];
          for (const c of cells) this.map.adoptCell(c.tx, c.ty, c.cov);
          this.flush();
          onAsyncUpdate!();
        },
        lost: () => { this.catchUp(); this.flush(); onAsyncUpdate!(); },
      });
      this.worker = { client, id };
    }
    this.walker = new PathWalker((p) => {
      const step = Math.max(0.5, baseDiameter(settings, p.pressure) * clamp(settings.spacing, 0.01, 10));
      // A pencil small enough to step under a pixel lands on every pixel.
      return settings.aliased ? Math.min(step, 1) : step;
    });
    this.place(start, this.direction);
    this.flush();
  }

  /** Follow the pointer to `raw`, through the smoothing. */
  moveTo(raw: StrokeSample): void {
    const next = smoothToward(this.last, raw, this.settings.smoothing);
    this.segment(next);
  }

  /** Finish at exactly where the pointer stopped. */
  end(raw: StrokeSample): void {
    this.segment(raw);
    // A feather stroke is swept, so it reaches the end exactly rather than
    // stopping one spacing short of it.
    if (this.spec.accumulate === 'max' && this.prev && (this.prev.x !== raw.x || this.prev.y !== raw.y)) {
      this.lay(this.build(raw, this.direction));
    }
    // The commit reads the coverage now: what the worker still owes is laid here.
    this.worker?.client.finish(this.worker.id);
    this.catchUp();
    this.flush();
  }

  /** The stroke is thrown away: the worker stops working for it. */
  abandon(): void {
    this.worker?.client.finish(this.worker.id);
    this.worker = null;
    this.inFlight = [];
    this.queued = [];
  }

  /**
   * Lay the dabs the worker has not answered for, in their order, and go on
   * without it. The cells it did answer for hold every dab before these, so
   * the result is what one thread would have made.
   */
  private catchUp(): void {
    this.worker = null;
    const owed = [...this.inFlight, ...this.queued];
    this.inFlight = [];
    this.queued = [];
    for (const d of owed) this.map.stamp(d, tipTable(d.radius, this.spec.hardness, this.settings.tip, this.settings.aliased), 'buildup');
  }

  /** The airbrush: `n` more dabs where the pen rests. */
  spray(n: number): void {
    for (let i = 0; i < n; i++) this.place(this.last, this.direction);
    this.walker.reset();
    this.flush();
  }

  takeDirty(): Rect | null {
    const d = this.dirty;
    this.dirty = null;
    return d;
  }

  /**
   * The stroke's coverage over `area`, as one byte a pixel — the mask form of
   * `canvas`'s alpha channel, read from the engine's own coverage rather than
   * back out of the canvas. The two agree exactly; this one costs a walk over
   * the tiles that are already in memory instead of a `getImageData` of the
   * stroke's whole box.
   */
  maskOf(area: Rect): Uint8Array {
    return this.map.toMask(area, this.breakup);
  }

  /** Sparse float tiles for worker-owned mask generation; keeps this stroke intact. */
  maskSnapshot(area: Rect): CoverageSnapshot {
    return this.map.snapshot(area, this.breakup);
  }

  /**
   * Produce the canvas only when a display frame or canvas fallback needs it.
   * WASM painting can accumulate several pointer events as coverage and commit
   * its final samples without making an unused RGBA picture at pointer-up.
   */
  renderPreview(): HTMLCanvasElement {
    const area = this.previewDirty;
    if (!area) return this.canvas;
    if (this.sparse) this.grow(area);
    const img = this.map.toImageData(area, this.rgb, this.breakup);
    this.ctx.putImageData(img, area.x - this.originX, area.y - this.originY);
    this.previewBounds = union(this.previewBounds, area);
    this.previewDirty = null;
    return this.canvas;
  }

  private segment(next: StrokeSample): void {
    if (next.x !== this.last.x || next.y !== this.last.y) {
      this.direction = Math.atan2(next.y - this.last.y, next.x - this.last.x);
    }
    if (this.followsPen) {
      // Swept, so where its dabs fall changes nothing but how the work is
      // cut up: a little per event rather than a whole tip every spacing,
      // which at a feather's size was a hitch and a visible jump each time.
      const prev = this.prev!;
      const minStep = Math.max(1, this.spec.diameter * 0.02);
      if (Math.hypot(next.x - prev.x, next.y - prev.y) >= minStep) this.place(next, this.direction);
    } else {
      this.walker.walk(this.last, next, (p, dir) => this.place(p, dir));
    }
    this.last = next;
    this.flush();
  }

  private place(p: StrokeSample, direction: number): void {
    this.lay(this.build(p, direction));
  }

  private lay(d: Dab): void {
    const s = this.settings;
    if (this.spec.accumulate === 'max') {
      const a = this.prev ?? d;
      this.map.sweep(a, d, tipTable(Math.max(a.radius, d.radius), this.spec.hardness, s.tip, s.aliased), this.covered);
      // A segment that never grows leaves at least its end disc everywhere:
      // nearer the segment than to `d` means nearer a point at least as
      // strong. Then the next segment may skip what lies behind `d`.
      this.covered = a.radius >= d.radius && a.flow >= d.flow && a.ceiling >= d.ceiling;
      this.prev = d;
      return;
    }
    if (s.square && s.aliased) {
      this.map.square(d);
      return;
    }
    if (this.worker) { this.queued.push(d); return; }
    this.map.stamp(d, tipTable(d.radius, this.spec.hardness, s.tip, s.aliased), 'buildup');
  }

  /** Photocraft's `DabBuilder::build`, for the sections this engine draws. */
  private build(p: StrokeSample, direction: number): Dab {
    const s = this.settings;
    const r = this.random;
    const signed = (): number => r() * 2 - 1;
    const pressure = clamp(p.pressure, 0, 1);
    let diameter = baseDiameter(s, pressure);
    if (s.sizeJitter > 0) diameter *= 1 - clamp(s.sizeJitter, 0, 1) * r();
    let angle = s.angleFollowsStroke ? direction : (s.angle * Math.PI) / 180;
    if (s.angleJitter > 0) angle += signed() * clamp(s.angleJitter, 0, 1) * Math.PI;
    const radius = Math.max(0.5, diameter / 2);
    let x = p.x, y = p.y;
    if (s.scatter > 0) {
      const amount = clamp(s.scatter, 0, 4) * radius;
      if (s.scatterBothAxes) {
        x += signed() * amount;
        y += signed() * amount;
      } else {
        // Across the direction of travel.
        const o = signed() * amount;
        x += -Math.sin(direction) * o;
        y += Math.cos(direction) * o;
      }
    }
    return {
      x, y, radius, angle,
      roundness: clamp(s.roundness, 0.01, 1),
      flow: clamp(s.flow * (s.pressureFlow ? pressure : 1), 0, 1),
      ceiling: s.pressureOpacity ? pressure : 1,
    };
  }

  /** Record coverage changes; the opt-in path rasterizes at display demand. */
  private flush(): void {
    if (this.worker && !this.inFlight.length && this.queued.length) {
      this.inFlight = this.queued;
      this.queued = [];
      this.worker.client.send(this.worker.id, this.inFlight);
    }
    const area = this.map.takeDirty();
    if (!area) return;
    this.revision++;
    this.bounds = union(this.bounds, area);
    this.dirty = union(this.dirty, area);
    this.previewDirty = union(this.previewDirty, area);
    if (!this.deferPreview) this.renderPreview();
  }

  private grow(area: Rect): void {
    const x0 = Math.max(0, Math.floor(area.x / 256) * 256);
    const y0 = Math.max(0, Math.floor(area.y / 256) * 256);
    const x1 = Math.min(this.width, Math.ceil((area.x + area.w) / 256) * 256);
    const y1 = Math.min(this.height, Math.ceil((area.y + area.h) / 256) * 256);
    if (x1 <= x0 || y1 <= y0) return;
    if (this.previewBounds && x0 >= this.originX && y0 >= this.originY && x1 <= this.originX + this.canvas.width && y1 <= this.originY + this.canvas.height) return;
    const ox = this.previewBounds ? Math.min(x0, this.originX) : x0;
    const oy = this.previewBounds ? Math.min(y0, this.originY) : y0;
    const w = Math.min(this.width - ox, Math.max(x1 - ox, this.previewBounds ? this.canvas.width * 2 : 256));
    const h = Math.min(this.height - oy, Math.max(y1 - oy, this.previewBounds ? this.canvas.height * 2 : 256));
    const canvas = newCanvas(w, h);
    const ctx = ctx2d(canvas);
    if (this.previewBounds) ctx.drawImage(this.canvas, this.originX - ox, this.originY - oy);
    this.canvas = canvas;
    this.ctx = ctx;
    this.originX = ox;
    this.originY = oy;
  }
}

/**
 * One dab of the brush, drawn by the engine the stroke uses: the picture a
 * preset's cell shows, and the tip the options bar's chip carries.
 *
 * A stroke is a taper; a tip is the shape itself, so the dab lands alone, with
 * no second one to run into. Its diameter is held between a fortieth and a
 * five-sixths of the box: a 1 px pencil and a 500 px airbrush would otherwise
 * be a speck and a flood in the same 24 px square, and the tip's size is
 * written beside the picture anyway.
 */
export function previewTip(size: number, s: BrushSettings, color: string): HTMLCanvasElement {
  const spec = tipSpec(s);
  const want = Math.min(size * 0.82, Math.max(size * 0.4, spec.diameter));
  const k = want / spec.diameter;
  const scaled: BrushSettings = {
    ...s,
    size: Math.max(1, s.size * k),
    feather: s.feather * k,
    smoothing: 0,
    buildUp: false,
    spacing: 1,
  };
  const at: StrokeSample = { x: size / 2, y: size / 2, pressure: 1 };
  const stroke = new BrushStroke(size, size, scaled, color, at, false, 7);
  stroke.end(at);
  return stroke.canvas;
}

/**
 * A short S-curve drawn by the real engine, for the options bar's chip and the
 * settings panel: the preview is the brush, not a second opinion on it. The
 * diameter is scaled down to fit, so a 400 px brush still reads as itself.
 */
let lastPreview: { key: string; canvas: HTMLCanvasElement } | null = null;
/** `renderPreview`, kept while nothing it shows changes: the panel is rebuilt far more often than that. Read only. */
export function previewStroke(width: number, height: number, s: BrushSettings, color: string): HTMLCanvasElement {
  const key = `${width}|${height}|${color}|${JSON.stringify(s)}`;
  if (lastPreview?.key !== key) lastPreview = { key, canvas: renderPreview(width, height, s, color) };
  return lastPreview.canvas;
}
function renderPreview(width: number, height: number, s: BrushSettings, color: string): HTMLCanvasElement {
  const fit = Math.max(2, height * 0.6);
  const spec = tipSpec(s);
  const k = spec.diameter > fit ? fit / spec.diameter : 1;
  const scaled: BrushSettings = {
    ...s,
    size: Math.max(1, s.size * k),
    feather: s.feather * k,
    smoothing: 0,
    buildUp: false,
  };
  const pad = Math.min(width / 4, (spec.diameter * k) / 2 + 4);
  const at = (t: number): StrokeSample => ({
    x: pad + (width - 2 * pad) * t,
    y: height / 2 + Math.sin(t * Math.PI * 2) * height * 0.18,
    // Pressure swells and tapers, so a pressure brush shows it.
    pressure: Math.sin(t * Math.PI) * 0.85 + 0.15,
  });
  const stroke = new BrushStroke(width, height, scaled, color, at(0), false, 7);
  for (let i = 1; i <= 48; i++) stroke.moveTo(at(i / 48));
  stroke.end(at(1));
  return stroke.canvas;
}
