import type { StrokeSample } from '../core/brush';
import { persistSoon, recall, remember } from '../core/brush-memory';
import { ctx2d, newCanvas } from '../core/canvas';
import { SHADE_MARGIN, shadeArea } from '../core/celShade';
import { clipBaseOf } from '../core/layerTree';
import { intersect, rect, type Rect } from '../core/rect';
import type { Store } from '../core/store';
import { inverseOf, placementOf } from '../core/transform';
import type { Layer } from '../core/types';
import { checkbox, hint, sign, slider } from '../ui/controls';
import { groupDoc, referenceDoc } from './paintFill';
import type { SelectionGuide, Tool, ToolContext } from './types';

/**
 * The cel shading pens: a lasso that, once closed, paints the shadow or the
 * highlight of whatever colours are under it.
 *
 * The result never goes into the picture itself. It lands on one layer clipped
 * to the active layer or group, and the colours are always read from below that
 * layer: a second lasso overlapping the first gives the same tone instead of a
 * darker one, a highlight replaces a shadow, and the shading can be switched
 * off or erased.
 */

/** The layer the pens paint on. Found again by this name, so no format change. */
export const CEL_LAYER = 'Cel shading';

const WIDEST_CANVAS = 16384;

/** What a lasso reads and where it paints: `onto` null means a new layer. */
function shadingAim(store: Store, active: Layer): { base: Layer; onto: Layer | null } | string {
  if (active.kind === 'adjustment') return `“${active.name}” is an adjustment: pick a layer or a group to shade.`;
  const isCel = (l: Layer): boolean => l.kind === 'paint' && l.name === CEL_LAYER && !!l.clip;
  if (isCel(active)) {
    const base = clipBaseOf(store.doc, active);
    return base ? { base, onto: active } : 'The shading layer has nothing below it to read colours from.';
  }
  return { base: active, onto: store.clipChainAbove(active).find(isCel) ?? null };
}

/** The lasso's box in whole pixels, cut to the document. */
function boundsOf(points: readonly number[], width: number, height: number): Rect | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i + 1 < points.length; i += 2) {
    x0 = Math.min(x0, points[i]!); x1 = Math.max(x1, points[i]!);
    y0 = Math.min(y0, points[i + 1]!); y1 = Math.max(y1, points[i + 1]!);
  }
  const x = Math.floor(x0), y = Math.floor(y0);
  return intersect(rect(x, y, Math.ceil(x1) - x, Math.ceil(y1) - y), rect(0, 0, width, height));
}

class CelShadeTool implements Tool {
  readonly group = 'brush';
  readonly shortcut = 'b';
  private drag: number[] | null = null;
  private readonly settings: { amount: number; antiAlias: boolean };
  /** The last lasso's shading, settled once it is on the layer (or dropped). */
  lastShade: Promise<void> = Promise.resolve();

  constructor(
    readonly id: string,
    readonly label: string,
    readonly icon: string,
    readonly hint: string,
    private readonly direction: -1 | 1,
    amount: number,
  ) {
    this.settings = recall(id, { amount, antiAlias: true });
    remember(id, () => this.settings);
  }

  buildOptions(host: HTMLElement): void {
    host.append(
      sign(this.label),
      slider({
        label: 'Difference', min: 1, max: 50, value: this.settings.amount, unit: '%',
        onInput: (n) => { this.settings.amount = n; persistSoon(); },
      }),
      checkbox('Anti-alias', this.settings.antiAlias, (v) => { this.settings.antiAlias = v; persistSoon(); }),
      hint('Same hue and saturation, only the lightness moves. Black, white and empty pixels stay as they are. Works on the selected layer or group.'),
    );
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext): void {
    this.drag = [p.x, p.y];
    ctx.requestOverlay();
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    if (!this.drag) return;
    this.drag.push(p.x, p.y);
    ctx.requestOverlay();
  }

  onPointerUp(p: StrokeSample, ctx: ToolContext): void {
    const points = this.drag;
    this.drag = null;
    if (!points) return;
    points.push(p.x, p.y);
    ctx.requestOverlay();
    if (points.length < 6) return;
    // One after another: each reads the history version it has to find unchanged.
    this.lastShade = this.lastShade.then(() => this.shade(points, ctx)).catch((e: unknown) => {
      ctx.status?.(e instanceof Error ? e.message : String(e));
    });
  }

  private async shade(points: readonly number[], ctx: ToolContext): Promise<void> {
    const store = ctx.store, doc = store.doc, active = store.activeLayer();
    if (!active) return;
    const aim = shadingAim(store, active);
    if (typeof aim === 'string') { ctx.status?.(aim); return; }
    if (aim.onto) {
      const why = store.lockReason(aim.onto, 'pixels');
      if (why) { ctx.status?.(why); return; }
    }
    if (store.selection.tiled || Math.max(doc.width, doc.height) > WIDEST_CANVAS) {
      ctx.status?.(`Cel shading is not available on documents above ${WIDEST_CANVAS} px.`);
      return;
    }
    const lasso = boundsOf(points, doc.width, doc.height);
    if (!lasso) return;
    const area = intersect(rect(lasso.x - SHADE_MARGIN, lasso.y - SHADE_MARGIN, lasso.w + SHADE_MARGIN * 2, lasso.h + SHADE_MARGIN * 2), rect(0, 0, doc.width, doc.height))!;

    const version = ctx.history.version;
    const reference = aim.base.kind === 'group' ? groupDoc(doc, aim.base) : referenceDoc(doc, aim.base, false);
    const picture = await store.serviceCompositor.compositeBandAsync(reference, area, newCanvas(area.w, area.h));
    if (store.doc !== doc || store.activeLayer() !== active || ctx.history.version !== version) return;

    const cover = this.coverage(points, area, store.selection.mask);
    const src = ctx2d(picture).getImageData(0, 0, area.w, area.h).data;
    const shaded = shadeArea(src, cover, area.w, area.h, this.direction * this.settings.amount / 100);
    if (!shaded) { ctx.status?.('No colours under the lasso: black, white and empty pixels are left alone.'); return; }

    ctx.history.push(this.label);
    const layer = aim.onto ?? store.addClippedLayer(aim.base, CEL_LAYER);
    const paint = newCanvas(area.w, area.h);
    ctx2d(paint).putImageData(new ImageData(new Uint8ClampedArray(shaded), area.w, area.h), 0, 0);
    store.materialize(layer);
    store.detachTarget(layer, 'pixels', true);
    const dest = store.surface(layer, 'pixels');
    const m = inverseOf(placementOf(layer));
    if (!dest || !m) return;
    const c = ctx2d(dest);
    c.save();
    c.imageSmoothingEnabled = false;
    c.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
    c.drawImage(paint, area.x, area.y);
    c.restore();
    const moved = m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1;
    store.touchPixels(dest, moved ? rect(area.x + m[4], area.y + m[5], area.w, area.h) : undefined);
    store.settle(layer);
    store.emit();
    ctx.requestRender(false);
  }

  /** The lasso over `area`, cut to the selection when there is one. RGBA. */
  private coverage(points: readonly number[], area: Rect, selection: HTMLCanvasElement | null): Uint8ClampedArray {
    const canvas = newCanvas(area.w, area.h), c = ctx2d(canvas);
    c.fillStyle = '#ffffff';
    c.beginPath();
    c.moveTo(points[0]! - area.x, points[1]! - area.y);
    for (let i = 2; i + 1 < points.length; i += 2) c.lineTo(points[i]! - area.x, points[i + 1]! - area.y);
    c.closePath();
    c.fill('evenodd');
    if (!this.settings.antiAlias) {
      const img = c.getImageData(0, 0, area.w, area.h);
      for (let j = 3; j < img.data.length; j += 4) img.data[j] = img.data[j]! > 127 ? 255 : 0;
      c.putImageData(img, 0, 0);
    }
    if (selection) {
      c.globalCompositeOperation = 'destination-in';
      c.drawImage(selection, -area.x, -area.y);
    }
    return c.getImageData(0, 0, area.w, area.h).data;
  }

  guide(): SelectionGuide | null {
    return this.drag ? { shape: { kind: 'polygon', points: this.drag }, preview: null } : null;
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (e.key !== 'Escape' || !this.drag) return false;
    this.onCancel(ctx);
    return true;
  }

  onCancel(ctx: ToolContext): void {
    this.drag = null;
    ctx.requestOverlay();
  }
}

const SHADOW_ICON = '<path d="M7 18c-3-2-4-6-1-9s10-4 13-1 0 8-5 9c-2 .5-4 0-5-1"/><path d="M12 7.200c4-.6 7 .7 6.800 4.200-.2 2.600-2.800 4.800-5.800 5.300z" fill="currentColor" stroke="none"/>';
const HIGHLIGHT_ICON = '<path d="M7 18c-3-2-4-6-1-9s10-4 13-1 0 8-5 9c-2 .5-4 0-5-1"/><circle cx="12.500" cy="12" r="2"/><path d="M12.500 7.500v1.500M12.500 15v1.500M8 12h1.500M15.500 12H17"/>';

// The amounts are the artist's own swatches: #7850c8 goes to #522f97 and #b7a1e2.
export const celShadowTool = new CelShadeTool(
  'cel-shadow', 'Cel Shadow Pen', SHADOW_ICON,
  'Draw a lasso: the colours inside it get their shadow, on a layer clipped to the selected layer or group. Black and white stay as they are.',
  -1, 16,
);

export const celHighlightTool = new CelShadeTool(
  'cel-highlight', 'Cel Highlight Pen', HIGHLIGHT_ICON,
  'Draw a lasso: the colours inside it get their highlight, on a layer clipped to the selected layer or group. Black and white stay as they are.',
  1, 21,
);
