import { ctx2d, newCanvas } from '../core/canvas';
import { boundsOf, drawPlaced, layerToDoc, placementOf, scaleXOf, scaleYOf } from '../core/transform';
import { forgetLayerShape, maskRef, prepareLayers, rasterRef, snapshotLayer } from '../core/tiles/layer';
import { TiledSurface } from '../core/tiles/surface';
import type { StrokeSample } from '../core/brush';
import type { Layer, PointerMods } from '../core/types';
import { button, hint, row, sign } from '../ui/controls';
import { GRID, gridOf, patchLine, patchUV, patchWeights, puppetBounds, type Pin, type Pt, type WarpParams, type WarpRect, type WarpSource } from '../core/warp';
import { warpFull, warpPreview } from './warpRender';
import type { SelectionGuide, Tool, ToolContext } from './types';

/**
 * Perspective, Distort and Puppet Warp.
 *
 * The frame lives here, in document space; nothing about it enters the layer
 * until Apply. A drag renders a proxy through the same inverse map the bake
 * uses and shows it as a pixel preview, so what is on screen is what gets
 * written, at whatever resolution the drag can afford.
 */
const PREVIEW_PIXELS = 420_000;
/** The most source pixels a preview reads. One proxy serves the whole drag. */
const PREVIEW_SOURCE_PIXELS = 2_000_000;
const LIMIT = 16384;
const MAX_PIXELS = 32_000_000;

export type WarpMode = 'perspective' | 'distort' | 'puppet' | 'warp';
type Mode = WarpMode;

const MODES: readonly [Mode, string][] = [
  ['warp', 'Warp'],
  ['perspective', 'Perspective'],
  ['distort', 'Distort'],
  ['puppet', 'Puppet Warp'],
];

/** Grid corners, and for each the two edge handles and the inside point that travel with it. */
const CORNERS: readonly [number, readonly number[]][] = [
  [0, [1, 4, 5]], [3, [2, 7, 6]], [12, [8, 13, 9]], [15, [11, 14, 10]],
];
/** The edge handles, which are what Photoshop shows besides the corners. */
const HANDLES = [1, 2, 4, 7, 8, 11, 13, 14];

interface Grab {
  kind: 'corner' | 'pin' | 'quad' | 'grid' | 'surface';
  /** Corner or pin index; -1 for the whole frame. */
  i: number;
  start: Pt;
  quad: Pt[];
  pins: Pin[];
  /** Warp: the control points at the press, and where on the patch it landed. */
  grid?: Pt[];
  uv?: Pt;
}

export class WarpTool implements Tool {
  readonly id = 'warp';
  readonly label = 'Warp';
  readonly group = 'move';
  readonly icon = '<path d="M4 7l16-3v16L4 17z"/><path d="M4 7v10M20 4v16"/>';
  readonly hint = 'Warp the active layer: perspective and distort its four corners, or pull puppet pins. Enter applies, Escape cancels.';
  private mode: Mode = 'perspective';
  private layer: Layer | null = null;
  private original: Layer | null = null;
  private base: Pt[] = [];
  private quad: Pt[] = [];
  private pins: Pin[] = [];
  /** Warp's sixteen control points, and where they started. */
  private grid: Pt[] = [];
  private baseGrid: Pt[] = [];
  private grab: Grab | null = null;
  private note = '';
  private notice: HTMLElement | null = null;
  private cache: { k: number; local: boolean; serial: number; src: WarpSource & { rect: WarpRect } } | null = null;
  private cacheSerial = 0;
  /** The latest preview nobody has rendered yet; only one is ever being rendered. */
  private previewWanted: { out: WarpRect; k: number; params: WarpParams } | null = null;
  private previewBusy = false;
  /** Bumped when a preview on its way back no longer applies. */
  private previewToken = 0;
  private applying = false;

  onActivate(ctx: ToolContext): void { this.arm(ctx); }

  /**
   * Edit › Puppet Warp, Edit › Transform › Distort and › Perspective: the same
   * tool, opened in that mode. A frame already pending is redrawn in it.
   */
  setMode(mode: WarpMode, ctx: ToolContext): void {
    this.arm(ctx);
    if (this.mode !== mode) {
      this.mode = mode;
      this.grab = null;
      this.refreshPreview(ctx);
    }
    ctx.refreshOptions();
  }

  /** Follow the active layer when nothing is pending. */
  sync(ctx: ToolContext): void {
    const l = ctx.store.activeLayer();
    if (this.layer && l !== this.layer) this.onCancel(ctx);
    this.arm(ctx);
  }

  private setNote(message: string): void {
    this.note = message;
    if (this.notice) { this.notice.textContent = message; this.notice.hidden = !message; }
  }

  private arm(ctx: ToolContext): void {
    const l = ctx.store.activeLayer();
    if (this.layer === l && this.quad.length) return;
    this.drop(ctx);
    if (!l) return;
    // A group has no pixels of its own, and a locked layer is not ours to move.
    if (l.kind === 'group' || ctx.store.lockReason(l, 'position') || ctx.store.lockReason(l, 'pixels')) return;
    ctx.store.uncrop(l);
    this.layer = l;
    this.original = snapshotLayer(l);
    this.cache = null;
    const raster = rasterRef(l), w = raster.width, h = raster.height, place = placementOf(l);
    this.base = [
      layerToDoc(place, 0, 0), layerToDoc(place, w, 0),
      layerToDoc(place, w, h), layerToDoc(place, 0, h),
    ];
    this.quad = this.base.map((q) => ({ ...q }));
    this.pins = [];
    this.baseGrid = gridOf(this.base);
    this.grid = this.baseGrid.map((q) => ({ ...q }));
    ctx.requestOverlay();
  }

  /** Put the layer back and forget the frame. */
  private drop(ctx: ToolContext): void {
    if (this.layer && this.original) this.restore(this.layer, this.original);
    ctx.setPixelPreview?.(null);
    this.previewToken++; this.previewWanted = null;
    this.layer = null; this.original = null;
    this.base = []; this.quad = []; this.pins = []; this.grid = []; this.baseGrid = []; this.grab = null; this.cache = null;
  }

  private changed(): boolean {
    // No frame (a group, a locked layer, nothing armed): nothing pending.
    if (this.quad.length !== 4 || this.base.length !== 4) return false;
    if (this.mode === 'warp') return this.grid.some((q, i) => Math.abs(q.x - this.baseGrid[i]!.x) > 0.01 || Math.abs(q.y - this.baseGrid[i]!.y) > 0.01);
    for (let i = 0; i < 4; i++) {
      const q = this.quad[i]!, b = this.base[i]!;
      if (Math.abs(q.x - b.x) > 0.01 || Math.abs(q.y - b.y) > 0.01) return true;
    }
    return this.pins.some((p) => p.dx !== 0 || p.dy !== 0);
  }

  /**
   * The layer's pixels as the current mode samples them, at `k` pixels per
   * document pixel.
   *
   * Perspective and Distort map the unit square onto the dragged quad, whose
   * corners are the layer's own corners in document space, so they read the
   * raster in its own grid: rotation and flips are already in the quad.
   * Puppet pulls document points, so it reads the layer as placed on the
   * document; the layer's own grid there would put the picture at 0,0 and
   * every pin would sample nothing.
   */
  private placed(k: number): WarpSource & { rect: WarpRect } {
    const local = this.mode !== 'puppet';
    if (this.cache && this.cache.k === k && this.cache.local === local) return this.cache.src;
    const src = this.sourceOf(this.pixelsOf(this.original!, false)!, k, local);
    this.cache = { k, local, serial: ++this.cacheSerial, src };
    return src;
  }

  /** How finely a preview reads the layer: fixed for the layer, not for the drag. */
  private previewSourceScale(): number {
    const o = this.original!, raster = o.surface ?? rasterRef(o);
    const area = raster.width * Math.abs(scaleXOf(o)) * raster.height * Math.abs(scaleYOf(o));
    return area <= PREVIEW_SOURCE_PIXELS ? 1 : Math.sqrt(PREVIEW_SOURCE_PIXELS / area);
  }

  /**
   * The layer's pixels, or its mask's, as a canvas that holds them. For a
   * tiled layer `rasterRef` is the surface's identity, a cache key with no
   * pixels in it: drawn as a source it is empty, and so was every warp of an
   * imported picture. The tiles are drawn out instead.
   */
  private pixelsOf(layer: Layer, mask: boolean): HTMLCanvasElement | null {
    const surface = mask ? layer.maskSurface : layer.surface;
    if (surface) return surface.materialize({ x: 0, y: 0, w: surface.width, h: surface.height });
    return mask ? maskRef(layer) : rasterRef(layer);
  }

  /** `image` (the raster or its mask) in the layer's own grid, or placed on the document. */
  private sourceOf(image: HTMLCanvasElement, k: number, local: boolean): WarpSource & { rect: WarpRect } {
    const o = this.original!;
    if (local) {
      const rect = { x: 0, y: 0, w: image.width * Math.abs(scaleXOf(o)), h: image.height * Math.abs(scaleYOf(o)) };
      const canvas = newCanvas(Math.max(1, Math.round(rect.w * k)), Math.max(1, Math.round(rect.h * k)));
      const c = ctx2d(canvas);
      c.drawImage(image, 0, 0, canvas.width, canvas.height);
      return { img: c.getImageData(0, 0, canvas.width, canvas.height), x: 0, y: 0, unit: 1 / k, rect };
    }
    const place = placementOf(o);
    const rect = boundsOf(place, 0, 0, image.width, image.height);
    const canvas = newCanvas(Math.max(1, Math.round(rect.w * k)), Math.max(1, Math.round(rect.h * k)));
    const c = ctx2d(canvas);
    c.setTransform(k, 0, 0, k, -rect.x * k, -rect.y * k);
    drawPlaced(c, place, image);
    return { img: c.getImageData(0, 0, canvas.width, canvas.height), x: rect.x, y: rect.y, unit: 1 / k, rect };
  }

  /** Where the warp lands: the moved corners, or the layer as the pins carry it. */
  private outRect(): WarpRect {
    const xs = this.base.map((p) => p.x), ys = this.base.map((p) => p.y);
    if (this.mode === 'warp') {
      // A Bézier patch stays inside the hull of its control points.
      const gx = this.grid.map((p) => p.x), gy = this.grid.map((p) => p.y);
      const x = Math.floor(Math.min(...gx)), y = Math.floor(Math.min(...gy));
      return { x, y, w: Math.max(1, Math.ceil(Math.max(...gx)) - x), h: Math.max(1, Math.ceil(Math.max(...gy)) - y) };
    }
    if (this.mode === 'puppet') {
      const x = Math.min(...xs), y = Math.min(...ys);
      return puppetBounds(this.pins, { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y });
    }
    const qx = this.quad.map((p) => p.x), qy = this.quad.map((p) => p.y);
    const x = Math.floor(Math.min(...qx)), y = Math.floor(Math.min(...qy));
    return { x, y, w: Math.max(1, Math.ceil(Math.max(...qx)) - x), h: Math.max(1, Math.ceil(Math.max(...qy)) - y) };
  }

  /** The warp as it stands, copied: the drag goes on while a worker renders it. */
  private paramsFor(source: WarpRect, out: WarpRect, k: number): WarpParams {
    return {
      kind: this.mode === 'puppet' ? 'puppet' : this.mode === 'warp' ? 'mesh' : 'quad',
      source, out, k,
      pins: this.pins.map((p) => ({ ...p })), quad: this.quad.map((p) => ({ ...p })), grid: this.grid.map((p) => ({ ...p })),
    };
  }

  private preview(ctx: ToolContext): void {
    const l = this.layer;
    if (!l || !this.original) return;
    const out = this.outRect();
    const area = out.w * out.h;
    if (area > MAX_PIXELS || out.w > LIMIT || out.h > LIMIT) {
      this.setNote('The warp is too large. Pull it back towards the layer.');
      return;
    }
    this.setNote('');
    const k = area <= PREVIEW_PIXELS ? 1 : Math.sqrt(PREVIEW_PIXELS / area);
    this.previewWanted = { out, k, params: this.paramsFor({ x: 0, y: 0, w: 0, h: 0 }, out, k) };
    ctx.requestOverlay();
    if (!this.previewBusy) void this.pumpPreview(ctx);
  }

  /**
   * Render off the main thread, always the newest state: moves that arrive
   * during a render replace each other, so a slow warp shows fewer steps
   * instead of queueing them up and locking the app.
   */
  private async pumpPreview(ctx: ToolContext): Promise<void> {
    this.previewBusy = true;
    try {
      while (this.previewWanted && this.layer && this.original) {
        const wanted = this.previewWanted, token = this.previewToken, l = this.layer;
        this.previewWanted = null;
        // The proxy reads this layer's tiles; the other layers are not its business.
        const o = this.original;
        if (o.surface || o.maskSurface) await prepareLayers([o]);
        if (token !== this.previewToken || this.layer !== l) continue;
        const src = this.placed(this.previewSourceScale()), serial = this.cache!.serial;
        const image = await warpPreview(src, serial, { ...wanted.params, source: src.rect });
        if (token !== this.previewToken || this.layer !== l) continue;
        const canvas = newCanvas(image.width, image.height);
        ctx2d(canvas).putImageData(image, 0, 0);
        // The preview stands in for the raster, so the layer is placed at the
        // result's own origin and one raster pixel is `1 / k` document pixels.
        l.x = wanted.out.x; l.y = wanted.out.y; l.scaleX = 1 / wanted.k; l.scaleY = 1 / wanted.k; l.rotation = 0;
        ctx.setPixelPreview?.({ layerId: l.id, canvas, replace: true });
        ctx.requestRender(true);
        ctx.requestOverlay();
      }
    } catch (error) {
      this.setNote(`The warp preview failed: ${String(error)}`);
    } finally { this.previewBusy = false; }
  }

  private inside(p: Pt): boolean {
    let hit = false;
    for (let i = 0, j = 3; i < 4; j = i++) {
      const a = this.quad[i]!, b = this.quad[j]!;
      if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) hit = !hit;
    }
    return hit;
  }

  hit(p: Pt, ctx: ToolContext): { kind: 'corner' | 'pin' | 'quad' | 'grid' | 'surface'; i: number } | null {
    if (!this.quad.length) return null;
    const tol = 10 / Math.max(0.01, ctx.docScale());
    if (this.mode === 'warp') {
      // The nearest corner or edge handle in reach (the first one in reach
      // took a far corner when zoomed out); else anywhere on the envelope.
      let best = -1, bestD = tol;
      for (const i of [0, 3, 12, 15, ...HANDLES]) {
        const q = this.grid[i]!, d = Math.hypot(q.x - p.x, q.y - p.y);
        if (d <= bestD) { best = i; bestD = d; }
      }
      if (best >= 0) return { kind: 'grid', i: best };
      return patchUV(this.grid, p) ? { kind: 'surface', i: -1 } : null;
    }
    if (this.mode === 'puppet') {
      let i = -1, bestD = tol;
      this.pins.forEach((pin, k) => { const d = Math.hypot(pin.x + pin.dx - p.x, pin.y + pin.dy - p.y); if (d <= bestD) { i = k; bestD = d; } });
      if (i >= 0) return { kind: 'pin', i };
      return this.inside(p) ? { kind: 'quad', i: -1 } : null;
    }
    let corner = -1, nearest = tol;
    this.quad.forEach((q, k) => { const d = Math.hypot(q.x - p.x, q.y - p.y); if (d <= nearest) { corner = k; nearest = d; } });
    if (corner >= 0) return { kind: 'corner', i: corner };
    return this.inside(p) ? { kind: 'quad', i: -1 } : null;
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    if (this.applying) return;
    this.arm(ctx);
    const hit = this.hit(p, ctx);
    if (!hit) return;
    if (hit.kind === 'pin' && mods?.alt) {
      // Photoshop: Alt+click on a pin takes it out.
      this.pins.splice(hit.i, 1);
      this.refreshPreview(ctx);
      ctx.refreshOptions();
      return;
    }
    if (hit.kind === 'quad' && this.mode === 'puppet') {
      // A click inside plants a pin and starts pulling it.
      this.pins.push({ x: p.x, y: p.y, dx: 0, dy: 0 });
      this.grab = { kind: 'pin', i: this.pins.length - 1, start: { x: p.x, y: p.y }, quad: this.quad.map((q) => ({ ...q })), pins: this.pins.map((q) => ({ ...q })) };
      this.preview(ctx);
      return;
    }
    this.grab = {
      kind: hit.kind, i: hit.i, start: { x: p.x, y: p.y }, quad: this.quad.map((q) => ({ ...q })), pins: this.pins.map((q) => ({ ...q })),
      grid: this.grid.map((q) => ({ ...q })), uv: hit.kind === 'surface' ? patchUV(this.grid, p) ?? undefined : undefined,
    };
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext, _mods?: PointerMods): void {
    const g = this.grab;
    if (!g) return;
    if (g.kind === 'grid' || g.kind === 'surface') {
      this.grid = this.dragGrid(g, p.x - g.start.x, p.y - g.start.y);
      this.preview(ctx);
      return;
    }
    if (g.kind === 'pin') {
      const pin = this.pins[g.i];
      if (!pin) return;
      pin.dx = p.x - pin.x;
      pin.dy = p.y - pin.y;
    } else if (g.kind === 'quad') {
      const dx = p.x - g.start.x, dy = p.y - g.start.y;
      this.quad = g.quad.map((q) => ({ x: q.x + dx, y: q.y + dy }));
    } else {
      const q = g.quad.map((c) => ({ ...c }));
      if (this.mode === 'perspective') {
        // Photoshop's Perspective: a corner moves along one axis only, the
        // one the drag mostly follows, and the corner sharing that edge moves
        // the other way by as much, so the frame stays a symmetric trapezoid.
        // Corners run TL, TR, BR, BL: i ^ 1 shares the top or bottom edge,
        // 3 - i the left or right one.
        const dx = p.x - g.start.x, dy = p.y - g.start.y;
        const c = g.quad[g.i]!;
        if (Math.abs(dx) >= Math.abs(dy)) {
          const partner = g.i ^ 1, m = g.quad[partner]!;
          q[g.i] = { x: c.x + dx, y: c.y };
          q[partner] = { x: m.x - dx, y: m.y };
        } else {
          const partner = 3 - g.i, m = g.quad[partner]!;
          q[g.i] = { x: c.x, y: c.y + dy };
          q[partner] = { x: m.x, y: m.y - dy };
        }
      } else {
        q[g.i] = { x: p.x, y: p.y };
      }
      this.quad = q;
    }
    this.preview(ctx);
  }

  /**
   * Warp's drags. A corner carries its two handles and the inside point next
   * to it, as Photoshop's corner carries its handles; a handle moves alone.
   * The envelope itself moves under the pointer: the inner points and the
   * handles shift by their share of the patch there, scaled so the point that
   * was pressed follows the pointer exactly. The corners stay put.
   */
  private dragGrid(g: Grab, dx: number, dy: number): Pt[] {
    const from = g.grid!, out = from.map((q) => ({ ...q }));
    if (g.kind === 'grid') {
      const corner = CORNERS.find(([c]) => c === g.i);
      for (const i of corner ? [g.i, ...corner[1]] : [g.i]) out[i] = { x: from[i]!.x + dx, y: from[i]!.y + dy };
      return out;
    }
    const uv = g.uv;
    if (!uv) return out;
    const w = patchWeights(uv.x, uv.y), corners = new Set([0, GRID - 1, GRID * (GRID - 1), GRID * GRID - 1]);
    let sum = 0;
    for (let i = 0; i < w.length; i++) if (!corners.has(i)) sum += w[i]! * w[i]!;
    // Pressed right by a corner, the movable points carry almost none of the
    // patch there: a floor keeps them from flying off.
    sum = Math.max(sum, 0.02);
    for (let i = 0; i < w.length; i++) {
      if (corners.has(i)) continue;
      const f = w[i]! / sum;
      out[i] = { x: from[i]!.x + f * dx, y: from[i]!.y + f * dy };
    }
    return out;
  }

  onPointerUp(_p: StrokeSample, ctx: ToolContext): void {
    this.grab = null;
    ctx.requestOverlay();
    ctx.refreshOptions();
  }

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    this.arm(ctx);
    host.append(sign('Warp'));
    if (!this.quad.length) { host.append(hint('Select a pixel layer to warp.')); return; }
    const modes = row();
    for (const [mode, label] of MODES) {
      const b = button(label, () => {
        this.mode = mode;
        this.grab = null;
        this.refreshPreview(ctx);
        ctx.refreshOptions();
      });
      b.setAttribute('aria-pressed', this.mode === mode ? 'true' : 'false');
      modes.append(b);
    }
    host.append(modes);
    host.append(hint(this.mode === 'warp'
      ? 'Drag a corner or a handle, or drag anywhere on the envelope to bend it there. Enter applies, Escape cancels.'
      : this.mode === 'puppet'
      ? 'Click to plant a pin, drag a pin to pull the picture: one pin moves it, two turn it, pins left in place hold their part still. Alt+click a pin to remove it. Enter applies, Escape cancels.'
      : this.mode === 'perspective'
        ? 'Drag a corner across or up and down: the corner on the same edge moves the other way, as in Photoshop. Drag inside to move the frame. Enter applies, Escape cancels.'
        : 'Drag any corner on its own; drag inside to move the frame. Enter applies, Escape cancels.'));
    host.append(row(
      button('Apply', () => { void this.commit(ctx); }),
      button('Reset', () => {
        this.quad = this.base.map((q) => ({ ...q }));
        this.pins = [];
        this.grid = this.baseGrid.map((q) => ({ ...q }));
        this.grab = null;
        this.drop(ctx);
        this.arm(ctx);
        ctx.requestRender(false);
        ctx.refreshOptions();
      }),
      button('Cancel', () => { this.onCancel(ctx); this.arm(ctx); ctx.refreshOptions(); }),
    ));
    this.notice = hint(this.note);
    this.notice.hidden = !this.note;
    this.notice.setAttribute('role', 'status');
    host.append(this.notice);
  }

  /** Re-render the pending frame, or put the layer back when nothing is pending. */
  private refreshPreview(ctx: ToolContext): void {
    const l = this.layer, o = this.original;
    if (!l || !o) return;
    if (!this.changed()) {
      this.previewToken++; this.previewWanted = null;
      this.restore(l, o);
      ctx.setPixelPreview?.(null);
      ctx.requestRender(false);
      ctx.requestOverlay();
      return;
    }
    this.preview(ctx);
  }

  guide(): SelectionGuide | null {
    if (!this.quad.length) return null;
    return {
      shape: null,
      preview: null,
      warp: {
        base: this.base,
        quad: this.quad,
        pins: this.pins.map((p, i) => ({ x: p.x + p.dx, y: p.y + p.dy, active: i === this.grab?.i && this.grab.kind === 'pin' })),
        ...(this.mode === 'warp' && this.grid.length === GRID * GRID ? { mesh: this.meshGuide() } : {}),
      },
    };
  }

  /** The envelope as Photoshop draws it: its grid of curves, the corners and their handles. */
  private meshGuide(): { lines: Pt[][]; corners: Pt[]; handles: { at: Pt; from: Pt }[] } {
    const lines: Pt[][] = [];
    for (const t of [0, 1 / 3, 2 / 3, 1]) { lines.push(patchLine(this.grid, t, true), patchLine(this.grid, t, false)); }
    const corners = [0, 3, 12, 15].map((i) => this.grid[i]!);
    const handles = CORNERS.flatMap(([c, carried]) => carried.slice(0, 2).map((h) => ({ at: this.grid[h]!, from: this.grid[c]! })));
    return { lines, corners, handles };
  }

  private async commit(ctx: ToolContext): Promise<void> {
    if (this.applying) return;
    this.applying = true;
    try { await this.apply(ctx); } finally { this.applying = false; }
  }

  private async apply(ctx: ToolContext): Promise<void> {
    const l = this.layer, o = this.original;
    if (!l || !o || !ctx.store.doc.layers.includes(l)) { this.setNote('That layer is gone.'); return; }
    // The bake reads every tile at full size: a cold one would come out empty.
    if (o.surface || o.maskSurface) {
      await prepareLayers([o]);
      if (this.layer !== l || this.original !== o) return;
      this.cache = null;
    }
    if (!this.changed()) { this.onCancel(ctx); this.arm(ctx); ctx.refreshOptions(); return; }
    const out = this.outRect();
    if (out.w * out.h > MAX_PIXELS || out.w > LIMIT || out.h > LIMIT) {
      this.setNote('The result is larger than this app can hold. Pull the warp back.');
      return;
    }
    // Nothing can change the frame from here: a preview still out is void, and
    // the app stays live while the workers bake it.
    this.previewToken++; this.previewWanted = null;
    this.setNote('Applying…');
    const src = this.placed(1), params = this.paramsFor(src.rect, out, 1);
    const image = await warpFull(src, params);
    // The mask goes through the same map, or it stays where the layer was.
    const maskImage = maskRef(o) ? await warpFull(this.sourceOf(this.pixelsOf(o, true)!, 1, this.mode !== 'puppet'), params) : null;
    // Cancelled, or the layer changed, while they were working.
    if (this.layer !== l || this.original !== o) return;
    this.setNote('');
    const canvas = newCanvas(image.width, image.height);
    ctx2d(canvas).putImageData(image, 0, 0);
    let mask: HTMLCanvasElement | null = null;
    if (maskImage) {
      mask = newCanvas(maskImage.width, maskImage.height);
      ctx2d(mask).putImageData(maskImage, 0, 0);
    }
    ctx.setPixelPreview?.(null);
    this.assign(l, canvas, mask, out);
    const after = snapshotLayer(l);
    this.restore(l, o);
    ctx.history.push(this.mode === 'puppet' ? 'Puppet Warp' : this.mode === 'perspective' ? 'Perspective' : this.mode === 'warp' ? 'Warp' : 'Distort');
    Object.defineProperties(l, Object.getOwnPropertyDescriptors(after));
    forgetLayerShape(l);
    ctx.store.settle(l);
    this.layer = null; this.original = null; this.base = []; this.quad = []; this.pins = []; this.grid = []; this.baseGrid = []; this.grab = null; this.cache = null;
    this.note = '';
    ctx.store.emit();
    ctx.requestRender(false);
    this.arm(ctx);
    ctx.refreshOptions();
  }

  private assign(l: Layer, canvas: HTMLCanvasElement, mask: HTMLCanvasElement | null, out: WarpRect): void {
    if (l.surface) l.surface = TiledSurface.fromCanvas(canvas); else l.canvas = canvas;
    if (mask) {
      if (l.maskSurface) l.maskSurface = TiledSurface.fromCanvas(mask);
      else l.mask = mask;
    }
    l.x = out.x;
    l.y = out.y;
    l.scaleX = 1;
    l.scaleY = 1;
    l.rotation = 0;
    l.frame = { x: 0, y: 0, w: canvas.width, h: canvas.height };
  }

  private restore(l: Layer, source: Layer): void {
    if (source.surface) { l.surface = source.surface; l.maskSurface = source.maskSurface; }
    else { l.canvas = source.canvas; l.mask = source.mask; }
    l.frame = source.frame;
    l.x = source.x; l.y = source.y;
    l.scaleX = source.scaleX; l.scaleY = source.scaleY;
    l.rotation = source.rotation;
  }

  /** Another edit is about to happen: the pending frame is not worth keeping. */
  commitPending(ctx: ToolContext): void {
    if (this.grab || this.applying) return;
    this.onCancel(ctx);
    this.arm(ctx);
  }

  onCancel(ctx: ToolContext): void {
    const pending = this.changed();
    this.drop(ctx);
    if (pending) ctx.requestRender(false);
    ctx.requestOverlay();
    ctx.history.abandonIfUnchanged();
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (e.key === 'Enter') { void this.commit(ctx); return true; }
    if (e.key === 'Escape') { this.onCancel(ctx); this.arm(ctx); ctx.refreshOptions(); return true; }
    return false;
  }
}

export const warpTool = new WarpTool();
