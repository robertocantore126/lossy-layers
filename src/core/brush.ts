import { flag } from './flags';
import type { Point } from './types';
import { roundOut, union, type Rect } from './rect';
import { clamp, ctx2d, hexToRgb, newCanvas } from './canvas';

export interface BrushSettings {
  /** Diameter in layer pixels. */
  size: number;
  /**
   * How much of the tip is solid before it starts to fall away.
   *
   * 1 is a clean disc. Below that it sets the radius of the lit core, and
   * the softer it gets the longer and fainter the tail beyond that core.
   */
  hardness: number;
  /**
   * Ceiling for the whole stroke, applied once when it commits. Crossing your
   * own stroke never goes past this.
   */
  opacity: number;
  /**
   * How much each dab lays down. Below 1 the stroke builds up as it overlaps
   * itself, up to `opacity`. This is the control that makes soft blending
   * feel like an airbrush rather than a stencil.
   */
  flow: number;
  /** Dab spacing as a fraction of the diameter. Lower is smoother and slower. */
  spacing: number;
  /**
   * Keep build-up independent of spacing.
   *
   * Flow is a per-dab figure, so tightening spacing packs more dabs into the
   * same distance and the stroke darkens even though nothing about the brush
   * changed. With this on, flow is rescaled by the spacing so a stroke lays
   * down the same amount whether the dabs are 4% or 40% apart.
   */
  evenBuildup: boolean;
  /** 0 = raw pointer, higher lags the stroke behind to iron out shake. */
  smoothing: number;
  /** Let a stylus drive the diameter. */
  pressureSize: boolean;
  /** Let a stylus drive the flow. */
  pressureFlow: boolean;
  /**
   * Let a stylus lower the dab's own ceiling.
   *
   * Flow says how much each dab lays down; this says how strong the dab is
   * allowed to become, so a light touch stays light however long it is held
   * over the same spot. Photocraft carries it as Transfer › Opacity, which is
   * the same control Photoshop puts in the same place.
   */
  pressureOpacity: boolean;
  /**
   * Keep spraying while the pointer rests.
   *
   * Every other setting here only acts when the pointer moves, so holding still
   * does nothing at all. An airbrush is the brush whose paint keeps arriving:
   * with this on the tool emits dabs off the clock, at `buildUpRate`.
   */
  buildUp: boolean;
  /** Dabs per second while the pointer rests, for `buildUp`. */
  buildUpRate: number;
  /**
   * How far a dab may wander off the path, as a fraction of its radius.
   *
   * This is the difference between a stamp and a spray. Photocraft splits it
   * into an amount perpendicular to travel and one along it; direction of
   * travel is not state this brush keeps, so the two collapse into one radial
   * amount here.
   */
  scatter: number;
  /**
   * How flat the tip is across `angle`.
   *
   * 1 is a round tip, and the angle means nothing at all. Below that the tip is
   * an ellipse, which is the whole difference between a brush and a stamp: a
   * flattened tip pulled across its own flat side draws a hairline, and pulled
   * along it draws a wide band. Photocraft squashes along the tip's angle the
   * same way round, so its presets read the same here.
   */
  roundness: number;
  /** The tip's own rotation in degrees, used when the stroke does not drive it. */
  angle: number;
  /**
   * Turn the tip to lie along the direction it is being dragged in.
   *
   * Photocraft's Shape Dynamics › Angle › Direction, and the reason a flat tip
   * reads as a brush held at a fixed angle in the hand: draw round a curve and
   * the mark's thick and thin sides follow the curve instead of the screen.
   */
  angleFollowsStroke: boolean;
  /** 0..1: how far each dab's own angle wanders, ±180° at 1. */
  angleJitter: number;
  /** 0..1: how much of each dab's diameter is left to chance. */
  sizeJitter: number;
  /**
   * Pool the paint at the dab's rim, the way water does.
   *
   * Photocraft's Wet Edges, which is Photoshop's checkbox of the same name. The
   * dab goes down at half strength in the middle and full strength at the rim,
   * so a stroke crossing itself builds a darker outline than its own fill — the
   * edge a watercolour leaves as it dries. Nothing about the shape changes: it
   * is one multiplier on the tip's profile, so it costs nothing per dab.
   */
  wetEdges: boolean;
  /**
   * Hard-edged tips: no antialiasing, so a small brush is a pixel brush.
   *
   * The rim is still a circle, but coverage is all or nothing, which is what
   * makes a one-pixel pencil draw one pixel rather than a grey smear.
   */
  aliased: boolean;
  color: string;
}

export function defaultBrush(): BrushSettings {
  return {
    size: 60,
    hardness: 0.35,
    opacity: 1,
    flow: 1,
    spacing: 0.14,
    evenBuildup: true,
    smoothing: 0.35,
    pressureSize: true,
    pressureFlow: false,
    pressureOpacity: false,
    buildUp: false,
    buildUpRate: 24,
    scatter: 0,
    roundness: 1,
    angle: 0,
    angleFollowsStroke: false,
    angleJitter: 0,
    sizeJitter: 0,
    wetEdges: false,
    aliased: false,
    color: '#ffffff',
  };
}

/** A pointer sample. `pressure` is 0..1; mice report 0.5 while held. */
export interface StrokeSample extends Point {
  pressure: number;
}

/**
 * Spacing that flow is quoted against when `evenBuildup` is on.
 *
 * Any constant would do; this one is near the middle of the useful range, so
 * turning the option on barely changes how a default brush feels.
 */
const REFERENCE_SPACING = 0.25;

/** Steps per pixel in the radial profile. Matches what GIMP samples at. */
const PROFILE_STEPS = 4;

/** Radius of the solid core a fully soft tip still keeps, as a fraction. */
const SOFT_CORE = 0.18;

/**
 * Alpha at `u`, the fraction of the way from the solid core out to the rim.
 *
 * The exponent is what gives a soft brush a bright core and a long faint
 * tail instead of a wide even wash. Squaring `u` first keeps the top of the
 * curve rounded, so the core reads as a lit disc rather than a spike, and
 * the tail then falls away fast enough that the rim is nearly clear well
 * before it reaches zero.
 */
function falloff(u: number, exponent: number): number {
  const s = 1 - u * u;
  return s <= 0 ? 0 : Math.pow(s, exponent);
}

/**
 * Wet Edges' multiplier at `t`, the fraction of the way out to the rim.
 *
 * Photocraft's `0.5 + 0.5 · smoothstep(0.5, 1, t)`: level at half strength to
 * the middle of the tip, full by the rim. What a stroke then builds up as it
 * crosses itself is its own outline, which is what a watercolour pools.
 */
function pooling(t: number): number {
  const s = clamp((t - 0.5) / 0.5, 0, 1);
  return 0.5 + 0.5 * s * s * (3 - 2 * s);
}

/**
 * The tip's alpha as a function of distance from its centre, in quarter
 * pixels.
 *
 * The tip is radially symmetric, so its whole shape is one short curve. The
 * rim's own antialiasing is folded in here too, which is what lets a brush
 * at full hardness be a clean disc rather than a disc with a one-pixel bevel
 * bolted on. Building the profile once turns the per-pixel work into a
 * distance and a lookup, and keeps the `pow` count in the hundreds rather
 * than a quarter of a million on the largest tip.
 */
function buildProfile(radius: number, hardness: number, aliased: boolean, wetEdges: boolean): Float32Array {
  const h = clamp(hardness, 0, 1);
  // Even at zero hardness the tip keeps a small solid core. A centre that
  // starts fading from its very first pixel has nothing to bite with and
  // reads as a smudge; a core that stays put gives the stroke a mark at its
  // centre and lets the surround be as gentle as it likes. The term falls
  // away quadratically, so it shapes the soft end of the slider and has
  // effectively vanished by halfway up.
  const core = h + SOFT_CORE * (1 - h) * (1 - h);
  const ramp = 1 - core;
  // Fully soft falls off as a fourth power, and the exponent eases back to a
  // straight ramp as the core grows, by which point the core dominates.
  const exponent = 1 + 3 * (1 - h);
  const len = Math.ceil((radius + 1) * PROFILE_STEPS) + 1;
  const lut = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const dist = i / PROFILE_STEPS;
    // Fraction of a pixel at this distance the disc covers. An aliased tip keeps
    // the rim's geometry and throws away the blend, so the same curve scores the
    // score of a whole pixel or none of it.
    const aa = aliased ? (dist <= radius ? 1 : 0) : clamp(radius - dist + 0.5, 0, 1);
    if (aa <= 0) continue;
    const t = dist / radius;
    const u = ramp <= 0 ? 0 : clamp((t - core) / ramp, 0, 1);
    lut[i] = falloff(u, exponent) * aa * (wetEdges ? pooling(t) : 1);
  }
  return lut;
}

/**
 * One round tip, drawn a pixel at a time from its radial profile.
 *
 * A two-stop radial gradient ramps linearly, which leaves a visible crease
 * where the solid core meets the falloff and makes every soft brush look
 * like a washer. Writing the pixels directly is what makes any other curve
 * expressible at all.
 */
function buildTip(
  diameter: number,
  hardness: number,
  rgb: readonly [number, number, number],
  aliased: boolean,
  wetEdges: boolean,
): HTMLCanvasElement {
  const d = Math.max(2, Math.round(diameter));
  const canvas = newCanvas(d, d);
  const c = ctx2d(canvas);
  const img = c.createImageData(d, d);
  const px = img.data;
  const r = d / 2;
  const lut = buildProfile(r, hardness, aliased, wetEdges);
  const half = Math.ceil(r);

  // The tip is symmetric about both axes, so one quadrant is the whole
  // shape. On the largest tip that is the difference between a slider that
  // drags smoothly and one that stutters. An odd diameter writes its centre
  // row and column twice, with the same value both times.
  const put = (x: number, y: number, alpha: number): void => {
    const o = (y * d + x) * 4;
    px[o] = rgb[0];
    px[o + 1] = rgb[1];
    px[o + 2] = rgb[2];
    px[o + 3] = alpha;
  };

  for (let y = 0; y < half; y++) {
    const dy = y + 0.5 - r;
    const my = d - 1 - y;
    for (let x = 0; x < half; x++) {
      const dx = x + 0.5 - r;
      const i = Math.round(Math.hypot(dx, dy) * PROFILE_STEPS);
      const a = i < lut.length ? lut[i]! : 0;
      if (a <= 0) continue;
      const alpha = Math.round(a * 255);
      const mx = d - 1 - x;
      put(x, y, alpha);
      put(mx, y, alpha);
      put(x, my, alpha);
      put(mx, my, alpha);
    }
  }
  c.putImageData(img, 0, 0);
  return canvas;
}

/**
 * Place one cached tip: turned, squashed, at a fractional position.
 *
 * Shared with the panel's own preview, so the shape the panel draws is the
 * shape the stroke lays down rather than a second opinion on it.
 *
 * Fractional placement is deliberate. Rounding dabs to whole pixels is what
 * makes a slow diagonal stroke come out as a staircase, and every browser's
 * resampling of an integer-placed bitmap dot is already smooth.
 */
export function drawDab(
  ctx: CanvasRenderingContext2D,
  tip: HTMLCanvasElement,
  x: number,
  y: number,
  diameter: number,
  angle: number,
  roundness: number,
  aliased = false,
): void {
  let d = Math.max(1, diameter);
  const ro = clamp(roundness, 0.05, 1);
  ctx.save();
  if (aliased) {
    // A pixel tip has to land on the pixel grid and be copied, not resampled:
    // fractional placement with smoothing on blends its hard rim straight
    // back into an antialiased one.
    d = Math.max(1, Math.round(d));
    x = Math.round(x - d / 2) + d / 2;
    y = Math.round(y - d / 2) + d / 2;
    ctx.imageSmoothingEnabled = false;
  }
  ctx.translate(x, y);
  if (angle) ctx.rotate(angle);
  // The tip is flattened along its own angle, which is photocraft's axis: the
  // angle points along the flat side, so a tip following the stroke is dragged
  // broadside on. Squashing a circle is also how an elliptical tip is made at
  // all — the profile stays round, and the ellipse is this transform.
  if (ro < 1) ctx.scale(ro, 1);
  ctx.drawImage(tip, -d / 2, -d / 2, d, d);
  ctx.restore();
}

/** Smallest power of two at or above `n`. */
function pow2Ceil(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

/**
 * A soft brush: one tip profile, placed along the stroke.
 *
 * The tip stays fully opaque out to `hardness` and eases to nothing at the
 * rim, which is what "hardness" means in every editor people already know.
 * It is round, and every tip this builds is round even when the brush is not:
 * `roundness` and `angle` are a transform on the way down, so a flat nib and a
 * round one share one cached profile and the ellipse costs nothing to change.
 *
 * Tips are cached, because a pressure-driven stroke asks for a slightly
 * different diameter on every single dab and building one per dab would cost
 * more than the stroke itself. Above 64px the cache rounds up to a power of
 * two and the dab scales that master down, so a whole stroke reuses one tip
 * and never scales it by more than 2x. Below 64px the tip is cheap enough to
 * build exactly, which matters because heavy downscaling is where a small
 * brush loses its bite.
 */
export class Brush {
  private tips = new Map<string, HTMLCanvasElement>();

  /** Diameter for a sample, after pressure. */
  sizeFor(s: BrushSettings, pressure: number): number {
    if (!s.pressureSize) return s.size;
    // Never collapse to nothing: a stylus reporting near zero should still mark.
    return Math.max(1, s.size * (0.15 + 0.85 * clamp(pressure, 0, 1)));
  }

  flowFor(s: BrushSettings, pressure: number): number {
    return s.pressureFlow ? s.flow * clamp(pressure, 0, 1) : s.flow;
  }

  /**
   * How much one dab lays down.
   *
   * Dabs stack as `1 - (1 - flow)^n`, so holding the accumulated coverage
   * still while the dab count changes means putting the spacing ratio in the
   * exponent. That is the whole of `evenBuildup`.
   */
  private dabAlpha(s: BrushSettings, pressure: number): number {
    // The pressure ceiling is not in here: scaling flow by it only slows the
    // build-up, and enough passes still reach full strength. `place` applies
    // it as a real cap instead.
    const f = clamp(this.flowFor(s, pressure), 0, 1);
    if (f <= 0) return 0;
    if (!s.evenBuildup || f >= 1) return f;
    const spacing = clamp(s.spacing, 0.02, 1);
    return 1 - Math.pow(1 - f, spacing / REFERENCE_SPACING);
  }

  /** How far this dab walks off the path it was dragged along. */
  private scatterOffset(s: BrushSettings, diameter: number): { x: number; y: number } {
    if (s.scatter <= 0) return { x: 0, y: 0 };
    const angle = Math.random() * Math.PI * 2;
    const distance = Math.random() * clamp(s.scatter, 0, 1) * (diameter / 2);
    return { x: Math.cos(angle) * distance, y: Math.sin(angle) * distance };
  }

  /**
   * The cached tip for this diameter. It may be larger than asked for; `dab`
   * scales it, and callers that draw it themselves size it explicitly.
   */
  stamp(s: BrushSettings, erasing: boolean, diameter?: number): HTMLCanvasElement {
    const want = Math.max(2, Math.round(diameter ?? s.size));
    // A pixel tip is never scaled (see `drawDab`), so it is always built exact.
    const built = want < 64 || s.aliased ? want : Math.min(512, pow2Ceil(want));
    // Erasing writes into a mask or punches alpha, so only its alpha matters.
    const rgb = erasing ? ([0, 0, 0] as const) : hexToRgb(s.color);
    // An aliased tip has no rim to pool on — it is a whole pixel or none of it —
    // so Wet Edges is left out of that pairing rather than turning its hard rim
    // into a half-covered one.
    const wet = s.wetEdges && !s.aliased;
    const key = `${built}|${s.hardness}|${erasing ? 'e' : s.color}|${s.aliased ? 'a' : ''}|${wet ? 'w' : ''}`;
    const hit = this.tips.get(key);
    if (hit) return hit;

    // Hardness and colour changes clear the map, so this only trips when a
    // single stroke has ranged over a lot of diameters.
    if (this.tips.size > 48) this.tips.clear();
    const tip = buildTip(built, s.hardness, rgb, s.aliased, wet);
    this.tips.set(key, tip);
    return tip;
  }

  invalidate(): void {
    this.tips.clear();
  }

  /** This dab's own diameter: how much of the tip's size is left to chance. */
  private jitteredSize(s: BrushSettings, diameter: number): number {
    const j = clamp(s.sizeJitter, 0, 1);
    return j <= 0 ? diameter : diameter * (1 - Math.random() * j);
  }

  /**
   * How this dab is turned, in radians.
   *
   * Photocraft picks between the brush's own angle and a control — Direction —
   * rather than adding them, and that is the useful pairing: a tip laid along
   * the stroke is a different brush from one held at a fixed angle, not the
   * same one nudged. Angle jitter is then added on top of whichever it is, over
   * the whole circle at 100%, so no two dabs of a dry brush lie the same way.
   */
  private angleFor(s: BrushSettings, travel: number): number {
    const base = s.angleFollowsStroke ? travel : (s.angle * Math.PI) / 180;
    const j = clamp(s.angleJitter, 0, 1);
    return j <= 0 ? base : base + (Math.random() * 2 - 1) * Math.PI * j;
  }

  /**
   * One dab, turned and squashed, at `p`.
   *
   * `travel` is the direction the pointer is moving in, in radians, which is
   * what a tip that follows the stroke is turned by. Photocraft's Dab carries
   * the angle the same way, so this is its `angle` and `roundness`.
   */
  dab(
    ctx: CanvasRenderingContext2D,
    s: BrushSettings,
    erasing: boolean,
    p: StrokeSample,
    travel = 0,
  ): void {
    // A dab placed directly — a stroke's first, or the airbrush's — is where
    // spacing along the next segment is measured from.
    this.travelled = 0;
    this.place(ctx, s, erasing, p, travel);
  }

  /**
   * Distance the pen has moved since the last dab.
   *
   * Carried from one segment to the next, which is what makes spacing a
   * property of the path rather than of the pointer: without it every pointer
   * event shorter than one step still laid a dab, so the same line drawn
   * slowly came out about twice as dense as drawn in one quick move.
   */
  private travelled = 0;

  private place(
    ctx: CanvasRenderingContext2D,
    s: BrushSettings,
    erasing: boolean,
    p: StrokeSample,
    travel: number,
  ): void {
    const alpha = this.dabAlpha(s, p.pressure);
    if (alpha <= 0) return;
    const d = Math.max(1, this.jitteredSize(s, this.sizeFor(s, p.pressure)));
    const tip = this.stamp(s, erasing, d);
    const off = this.scatterOffset(s, d);
    if (s.pressureOpacity) {
      this.placeCapped(ctx, tip, s, erasing, p.x + off.x, p.y + off.y, d, this.angleFor(s, travel), alpha, clamp(p.pressure, 0, 1));
      return;
    }
    ctx.save();
    ctx.globalAlpha = alpha;
    drawDab(ctx, tip, p.x + off.x, p.y + off.y, d, this.angleFor(s, travel), s.roundness, s.aliased);
    ctx.restore();
  }

  private capScratch = newCanvas(2, 2);

  /**
   * A dab that cannot raise the stroke past `ceiling`.
   *
   * This is what pressure-driven opacity means (Photoshop's Transfer ›
   * Opacity): a light touch stays light however often it passes over the same
   * spot, while paint already laid down harder is left alone. Canvas blending
   * has no "add, then clamp to a ceiling", so the dab is drawn to a scratch
   * tile and merged by hand over just its own square.
   */
  private placeCapped(
    ctx: CanvasRenderingContext2D,
    tip: HTMLCanvasElement,
    s: BrushSettings,
    erasing: boolean,
    x: number,
    y: number,
    d: number,
    angle: number,
    alpha: number,
    ceiling: number,
  ): void {
    const target = ctx.canvas;
    // ImageData ignores the canvas transform; sparse strokes translate layer space.
    const transform = ctx.getTransform(); x += transform.e; y += transform.f;
    const half = Math.ceil(d / 2) + 2;
    const x0 = Math.max(0, Math.floor(x) - half);
    const y0 = Math.max(0, Math.floor(y) - half);
    const x1 = Math.min(target.width, Math.floor(x) + half + 1);
    const y1 = Math.min(target.height, Math.floor(y) + half + 1);
    const w = x1 - x0;
    const h = y1 - y0;
    if (w <= 0 || h <= 0 || ceiling <= 0) return;
    const sc = this.capScratch;
    if (sc.width < w || sc.height < h) {
      sc.width = Math.max(sc.width, w);
      sc.height = Math.max(sc.height, h);
    }
    const tc = ctx2d(sc);
    tc.clearRect(0, 0, w, h);
    tc.save();
    tc.globalAlpha = alpha;
    drawDab(tc, tip, x - x0, y - y0, d, angle, s.roundness, s.aliased);
    tc.restore();
    const dab = tc.getImageData(0, 0, w, h).data;
    const img = ctx.getImageData(x0, y0, w, h);
    const px = img.data;
    const [r, g, b] = erasing ? [0, 0, 0] : hexToRgb(s.color);
    const cap = ceiling * 255;
    for (let i = 3; i < px.length; i += 4) {
      const ad = dab[i]!;
      if (ad === 0) continue;
      const ab = px[i]!;
      if (ab >= cap) continue;
      const sum = ab + ad * (1 - ab / 255);
      px[i] = sum > cap ? cap : sum;
      px[i - 3] = r;
      px[i - 2] = g;
      px[i - 1] = b;
    }
    ctx.putImageData(img, x0, y0);
  }

  /**
   * Dabs evenly along a segment, interpolating pressure across it. Spacing is
   * a fraction of the diameter, the convention other editors use, so wide
   * brushes do not need more dabs than narrow ones to look continuous.
   */
  segment(
    ctx: CanvasRenderingContext2D,
    s: BrushSettings,
    erasing: boolean,
    a: StrokeSample,
    b: StrokeSample,
  ): void {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    const travel = Math.atan2(dy, dx);
    const step = Math.max(0.5, this.sizeFor(s, b.pressure) * clamp(s.spacing, 0.02, 1));
    if (dist <= 0) return;
    // The first dab falls one step after the previous one, wherever in the
    // previous segments that was; what is left over carries into the next.
    // Pressure can shrink the step below what was already travelled; then the
    // first dab is due at once, at the segment's start.
    let at = Math.max(0, step - this.travelled);
    let last = -1;
    while (at <= dist) {
      const t = at / dist;
      this.place(ctx, s, erasing, {
        x: a.x + dx * t,
        y: a.y + dy * t,
        pressure: a.pressure + (b.pressure - a.pressure) * t,
      }, travel);
      last = at;
      at += step;
    }
    this.travelled = last >= 0 ? dist - last : this.travelled + dist;
  }
}

/**
 * Accumulates a stroke in its own buffer, then composites once.
 *
 * Stamping straight onto the target at partial alpha would darken wherever
 * the stroke crosses itself; buffering keeps a soft edge soft and lets flow
 * and opacity mean two different things.
 */
export class StrokeBuffer {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  /** Where the smoothed pen actually is, which lags the raw pointer. */
  last: StrokeSample;
  /** Everything stamped so far, and what was stamped since the last `takeDirty`. */
  bounds: Rect | null = null;
  private dirty: Rect | null = null;

  originX = 0;
  originY = 0;
  private sparse: boolean;
  constructor(private width: number, private height: number, start: StrokeSample, forceSparse = false) {
    // Small buffers save little; Chromium's accelerated dab rasterization can round
    // a channel differently when the backing size changes (320px vs 256px).
    this.sparse = forceSparse || (flag('sparseStroke') && width * height > 512 * 512);
    this.canvas = newCanvas(this.sparse ? 1 : width, this.sparse ? 1 : height);
    this.ctx = ctx2d(this.canvas);
    this.last = start;
  }

  /**
   * Record dabs laid along `a`→`b` by brush `s`. The margin covers the widest
   * a dab can land: a turned tip's diagonal, scatter of up to half a
   * diameter, and the scratch tile pressure opacity merges through.
   */
  touch(a: Point, b: Point, s: BrushSettings): void {
    const r = s.size * (0.75 + clamp(s.scatter, 0, 1) / 2) + 4;
    const x = Math.min(a.x, b.x) - r;
    const y = Math.min(a.y, b.y) - r;
    const area = roundOut({ x, y, w: Math.abs(a.x - b.x) + 2 * r, h: Math.abs(a.y - b.y) + 2 * r });
    if (this.sparse) this.grow(area);
    this.bounds = union(this.bounds, area);
    this.dirty = union(this.dirty, area);
  }

  private grow(area: Rect): void {
    const x0 = Math.max(0, Math.floor(area.x / 256) * 256);
    const y0 = Math.max(0, Math.floor(area.y / 256) * 256);
    const x1 = Math.min(this.width, Math.ceil((area.x + area.w) / 256) * 256);
    const y1 = Math.min(this.height, Math.ceil((area.y + area.h) / 256) * 256);
    if (x1 <= x0 || y1 <= y0) return;
    if (this.bounds && x0 >= this.originX && y0 >= this.originY && x1 <= this.originX + this.canvas.width && y1 <= this.originY + this.canvas.height) return;
    const ox = this.bounds ? Math.min(x0, this.originX) : x0;
    const oy = this.bounds ? Math.min(y0, this.originY) : y0;
    const w = Math.min(this.width - ox, Math.max(x1 - ox, this.bounds ? this.canvas.width * 2 : 256));
    const h = Math.min(this.height - oy, Math.max(y1 - oy, this.bounds ? this.canvas.height * 2 : 256));
    const canvas = newCanvas(w, h), ctx = ctx2d(canvas);
    if (this.bounds) ctx.drawImage(this.canvas, this.originX - ox, this.originY - oy);
    this.canvas = canvas; this.ctx = ctx; this.originX = ox; this.originY = oy;
    // PERF-TODO: accelerated fractional dabs can differ by up to 4/255
    // between backing sizes; keep sparseStroke experimental until reviewed.
    ctx.translate(-ox, -oy);
  }

  takeDirty(): Rect | null {
    const d = this.dirty;
    this.dirty = null;
    return d;
  }
}

/**
 * Exponential smoothing towards the raw pointer.
 *
 * Cheap, has no lookahead so it never lags behind a fast stroke by more than
 * one step, and at 0 it is exactly the raw input.
 */
export function smoothToward(current: StrokeSample, target: StrokeSample, smoothing: number): StrokeSample {
  const k = 1 - clamp(smoothing, 0, 0.95);
  return {
    x: current.x + (target.x - current.x) * k,
    y: current.y + (target.y - current.y) * k,
    pressure: current.pressure + (target.pressure - current.pressure) * k,
  };
}
