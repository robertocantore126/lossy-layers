// PERF-TODO: tile-native pixel algorithms; this tool uses the materialize/commit compatibility bridge.
import type { StrokeSample } from '../core/brush';
import { ctx2d, hexToRgb, newCanvas } from '../core/canvas';
import { toLayerSpace } from '../core/compositor';
import type { EditTarget, Layer, Point, StrokeOverlay } from '../core/types';
import { paintTiles } from '../core/tiles/ops';
import { maskTile, selectionArea } from '../filters/tiled';
import { chipRow, colorField, hint, sign } from '../ui/controls';
import type { Tool, ToolContext } from './types';
import { clipped, clippedRegion, isLayerClip, selectionClip, type LayerClip } from './clip';

type Shape = 'linear' | 'radial';

/**
 * The buffer cut to the selection: one canvas when the selection has one, mask
 * tiles read per tile otherwise, so nothing the size of the layer is built.
 */
function cutBuffer(buffer: HTMLCanvasElement, clip: HTMLCanvasElement | LayerClip | null, scratch: HTMLCanvasElement): HTMLCanvasElement {
  if (!clip) return buffer;
  return isLayerClip(clip) ? clippedRegion(buffer, clip, scratch) : clipped(buffer, clip, scratch);
}

/**
 * Drag a gradient across the surface.
 *
 * On a mask this is the quickest blend there is: drag across the seam between
 * two images and one fades into the other along exactly the axis you drew.
 * Doing the same by hand with a soft eraser takes a dozen strokes and never
 * comes out as even.
 */
class GradientTool implements Tool {
  readonly id = 'gradient';
  readonly label = 'Gradient';
  readonly icon =
    '<rect x="3.5" y="4.5" width="17" height="15" rx="1.5"/><path d="M3.5 16.5h17M3.5 13h17" opacity=".55"/><path d="M3.5 9.5h17" opacity=".28"/>';
  readonly hint = 'Drag to fade across the layer. On a mask this blends one image into the next.';
  readonly shortcut = 'g';
  readonly group = 'gradient';

  private shape: Shape = 'linear';
  /** On a mask, whether the drag hides or reveals as it goes. */
  private reversed = false;
  private drag: { start: Point; current: Point; layerId: number; target: EditTarget } | null = null;
  private buffer: HTMLCanvasElement | null = null;
  /** The selection while dragging; the gradient fills only inside it. Mask tiles when it has no single canvas. */
  private clip: HTMLCanvasElement | LayerClip | null = null;
  private clipScratch = newCanvas(1, 1);

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    const onMask = ctx.target === 'mask';
    host.appendChild(sign(onMask ? 'Gradient — on mask' : 'Gradient'));

    host.appendChild(
      chipRow<Shape>(
        'Shape',
        [
          { label: 'Linear', value: 'linear' },
          { label: 'Radial', value: 'radial' },
        ],
        (v) => v === this.shape,
        (v) => {
          this.shape = v;
          ctx.refreshOptions();
        },
      ),
    );

    host.appendChild(
      chipRow<boolean>(
        'Direction',
        onMask
          ? [
              { label: 'Hide → show', value: false },
              { label: 'Show → hide', value: true },
            ]
          : [
              { label: 'Colour → clear', value: false },
              { label: 'Clear → colour', value: true },
            ],
        (v) => v === this.reversed,
        (v) => {
          this.reversed = v;
          ctx.refreshOptions();
        },
      ),
    );

    if (!onMask) {
      host.appendChild(
        colorField('Colour', ctx.brushSettings.color, (v) => {
          ctx.brushSettings.color = v;
        }),
      );
    }

    host.appendChild(
      hint(
        onMask
          ? 'Drag from the part you want gone toward the part you want kept. Hold and redrag to try another angle before letting go.'
          : 'Select a mask on this layer to blend it into the layers below instead of painting over it.',
      ),
    );
  }

  /** Paint the gradient into a scratch buffer sized to the target surface. */
  private paint(ctx: ToolContext): void {
    const d = this.drag;
    if (!d || !this.buffer) return;
    const c = ctx2d(this.buffer);
    c.clearRect(0, 0, this.buffer.width, this.buffer.height);
    this.fillGradient(c, ctx, d, this.buffer.width, this.buffer.height);
  }

  /** The gradient over a `width`×`height` layer, in layer coordinates (the one place it is defined). */
  private fillGradient(c: CanvasRenderingContext2D, ctx: ToolContext, d: { start: Point; current: Point; target: EditTarget }, width: number, height: number): void {
    const onMask = d.target === 'mask';
    const rgb = onMask ? ([255, 255, 255] as const) : hexToRgb(ctx.brushSettings.color);
    const solid = `rgba(${rgb[0]},${rgb[1]},${rgb[2]},1)`;
    const clear = `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0)`;

    const g =
      this.shape === 'linear'
        ? c.createLinearGradient(d.start.x, d.start.y, d.current.x, d.current.y)
        : c.createRadialGradient(
            d.start.x,
            d.start.y,
            0,
            d.start.x,
            d.start.y,
            Math.max(1, Math.hypot(d.current.x - d.start.x, d.current.y - d.start.y)),
          );

    g.addColorStop(0, this.reversed ? clear : solid);
    g.addColorStop(1, this.reversed ? solid : clear);
    c.fillStyle = g;
    c.fillRect(0, 0, width, height);
  }

  /**
   * Above 16384 px no buffer can cover the layer: no live preview, and on
   * release the gradient is painted tile by tile (selection included).
   */
  private bounded = false;

  private applyTiles(ctx: ToolContext, layer: Layer, d: { start: Point; current: Point; target: EditTarget }, uncover: () => void): Promise<void> {
    return (async () => {
      const store = ctx.store, covered = d.target === 'mask' ? layer.maskSurface! : layer.surface!;
      const still = (): boolean => (d.target === 'mask' ? layer.maskSurface : layer.surface) === covered;
      const sel = store.selection.tiled ? await store.selection.ready() : store.selection.mask;
      if (!store.layers.includes(layer) || !still()) return;
      const selection = sel ? { mask: sel, layer, doc: store.doc } : null;
      const area = selection ? selectionArea(selection, covered.width, covered.height) : null;
      if (selection && !area) {
        uncover();
        ctx.requestRender(false);
        return;
      }
      uncover();
      ctx.history.push(this.label);
      store.coverForPainting(layer, d.target);
      store.detachTarget(layer, d.target);
      const base = d.target === 'mask' ? layer.maskSurface! : layer.surface!;
      const out = await paintTiles(base, (c) => this.fillGradient(c, ctx, d, base.width, base.height),
        selection ? (x, y, w, h) => maskTile(selection, x, y, w, h) : null, area,
        d.target === 'mask' ? 'destination-out' : 'source-over');
      if (!store.layers.includes(layer) || (d.target === 'mask' ? layer.maskSurface : layer.surface) !== base) return;
      if (d.target === 'mask') layer.maskSurface = out; else layer.surface = out;
      store.emit();
      ctx.requestRender(false);
    })();
  }
  /** Puts back the size the layer had before this drag, see `coverForPainting`. */
  private uncover: () => void = () => {};
  onPointerDown(p: StrokeSample, ctx: ToolContext): void {
    const layer = ctx.store.activeLayer();
    if (!layer) return;
    this.uncover = ctx.store.coverForPainting(layer, ctx.target);
    const tiles = ctx.target === 'mask' ? layer.maskSurface : layer.surface;
    this.bounded = !!tiles && Math.max(tiles.width, tiles.height) > 16384;
    if (this.bounded) {
      const local = toLayerSpace(p, layer);
      this.buffer = null; this.clip = null;
      this.drag = { start: local, current: local, layerId: layer.id, target: ctx.target };
      ctx.status?.('No live preview above 16384 px: release to apply.');
      return;
    }
    ctx.store.materialize(layer);
    const surface = ctx.store.surface(layer, ctx.target);
    if (!surface) return;

    const local = toLayerSpace(p, layer);
    this.buffer = newCanvas(surface.width, surface.height);
    this.clip = selectionClip(ctx.store, layer);
    // Ask for the mask tiles the preview reaches, or a missing one reads as
    // unselected and the preview shows the gradient outside the selection.
    if (isLayerClip(this.clip)) this.clip.prefetch({ x: 0, y: 0, w: surface.width, h: surface.height }, () => ctx.requestRender(true));
    this.drag = { start: local, current: local, layerId: layer.id, target: ctx.target };
    ctx.requestRender(true);
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    if (!this.drag) return;
    const layer = ctx.store.layerById(this.drag.layerId);
    if (!layer) return;
    this.drag.current = toLayerSpace(p, layer);
    this.paint(ctx);
    ctx.requestRender(true);
  }

  onPointerUp(p: StrokeSample, ctx: ToolContext): void {
    const d = this.drag;
    const buffer = this.buffer;
    const uncover = (): void => { this.uncover(); this.uncover = () => {}; };
    this.drag = null;
    this.buffer = null;
    if (d && this.bounded) {
      const layer = ctx.store.layerById(d.layerId), local = layer && toLayerSpace(p, layer);
      if (layer && local && Math.hypot(local.x - d.start.x, local.y - d.start.y) >= 2) {
        const tileUncover = this.uncover;
        this.uncover = () => {};
        void this.applyTiles(ctx, layer, { ...d, current: local }, tileUncover);
        return;
      }
      uncover();
      ctx.requestRender(false);
      return;
    }
    if (!d || !buffer) { uncover(); return; }

    const layer = ctx.store.layerById(d.layerId);
    if (layer) {
      const local = toLayerSpace(p, layer);
      // Told as mask tiles the selection has no layer-sized canvas, so this is
      // the coverage path: the gradient is painted per tile, inside the mask
      // read there, and no layer-sized mask is ever built.
      const maskTiles = isLayerClip(this.clip) ? this.clip : null;
      if (maskTiles) {
        this.clip = null;
        if (Math.hypot(local.x - d.start.x, local.y - d.start.y) >= 2 && (d.target === 'mask' ? layer.maskSurface : layer.surface)) {
          const tileUncover = this.uncover;
          this.uncover = () => {};
          void this.applyTiles(ctx, layer, { ...d, current: local }, tileUncover);
          return;
        }
        uncover();
        ctx.store.emit();
        ctx.requestRender(false);
        return;
      }
      // A click with no drag has nowhere to run, so ignore it rather than
      // filling the whole surface from a zero-length axis.
      if (Math.hypot(local.x - d.start.x, local.y - d.start.y) >= 2) {
        this.uncover();
        ctx.history.push(this.label);
        ctx.store.coverForPainting(layer, d.target);
        this.uncover = () => {};
        ctx.store.detachTarget(layer, d.target);
        const surface = ctx.store.surface(layer, d.target);
        if (surface) {
          const c = ctx2d(surface);
          c.save();
          // On a mask the gradient carves visibility out; on pixels it paints.
          c.globalCompositeOperation = d.target === 'mask' ? 'destination-out' : 'source-over';
          c.drawImage(cutBuffer(buffer, this.clip, this.clipScratch), 0, 0);
          c.restore();
        }
        ctx.store.settle(layer);
      }
    }
    this.clip = null;
    uncover();
    ctx.store.emit();
    ctx.requestRender(false);
  }

  onCancel(ctx: ToolContext): void {
    const active = this.drag !== null;
    this.uncover(); this.uncover = () => {};
    this.drag = null;
    this.buffer = null;
    this.clip = null;
    if (active) ctx.requestRender(false);
  }

  overlay(): StrokeOverlay | null {
    if (!this.drag || !this.buffer) return null;
    return {
      layerId: this.drag.layerId,
      buffer: cutBuffer(this.buffer, this.clip, this.clipScratch),
      target: this.drag.target,
      mode: this.drag.target === 'mask' ? 'destination-out' : 'source-over',
      alpha: 1,
    };
  }
}

export const gradientTool = new GradientTool();
