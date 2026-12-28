import { clamp, ctx2d } from '../core/canvas';
import { flag } from '../core/flags';
import {
  arrowRoute,
  arrowWidth,
  bendHandles,
  connectHandles,
  drawArrow,
  resolveEndpointRect,
  worldWaypoints,
  type ArrowPt,
  type ArrowRect,
} from '../core/arrows';
import type { CropFrame, DocAnnotation, DocArrow, DocState, MarqueeShape, PromptPoint } from '../core/types';
import { el } from './controls';
import type { TransformFrame, WarpGuide } from '../tools/types';

export interface ArrowOverlayChrome {
  doc: DocState;
  /** 4 blue connect handles around the currently selected single unlocked layer. */
  connectLayerBox?: ArrowRect | null;
  hoverConnect?: number;
  selectedArrowId?: string | null;
  draftArrow?: DocArrow | null;
  snapTargetBox?: ArrowRect | null;
  snapAnchorPt?: ArrowPt | null;
}

/** What the canvas should wear over it, in document space. */
/** Color Range's on-canvas preview: the mask already turned into pixels. */
export interface RangePreview {
  canvas: HTMLCanvasElement | null;
  contours: readonly (readonly number[])[];
  /** Bumped whenever the pixels change, so the overlay can skip redrawing. */
  key: number;
  mode: string;
}

export interface SelectionChrome {
  annotations?: readonly DocAnnotation[];
  arrowsChrome?: ArrowOverlayChrome | null;
  transform?: TransformFrame | null;
  /** True when the GPU engine is already drawing the transform box/handles on the swapchain (8.3). */
  transformGpu?: boolean;
  warp?: WarpGuide | null;
  docWidth: number;
  docHeight: number;
  /** The committed selection's outline, already in document coordinates. */
  contours: readonly (readonly number[])[] | null;
  /** The object under the pointer, opaque where it covers. */
  preview: { canvas: HTMLCanvasElement; width: number; height: number; key: number } | null;
  /** A marquee still being dragged. */
  shape: MarqueeShape | null;
  /**
   * Points the object finder was given, in document coordinates.
   *
   * The marks are drawn at a fixed size on screen, so what they say is "this
   * point is here" rather than "this much of the picture", which is the same
   * thing the click that placed them said.
   */
  points: readonly PromptPoint[] | null;
  /**
   * Color Range's Selection Preview, painted over the picture while the
   * dialog is open: grayscale, a black or white matte, or Quick Mask. The
   * dialog owns the canvas; the overlay only places it.
   */
  range?: RangePreview | null;
  /**
   * The crop frame, in document coordinates, or null when nothing is cropping.
   *
   * Its own field rather than a `shape`, because the frame is allowed to reach
   * past the document — that is how canvas is added — and a marquee that did
   * the same thing would be a bug in the selection. It is drawn on its own
   * layer for the same reason a scrim is drawn at all: it is chrome that covers
   * everything, not a border around something.
   */
  crop: CropFrame | null;
}

/** Photoshop's hover mask. The request was for this exact colour and weight. */
const TINT = 'rgba(0, 162, 255, 0.3)';

/** A point that keeps what it is on, filled so the two kinds never look alike. */
const KEEP = 'rgba(0, 162, 255, 0.95)';

/** A point that rejects what it is on, drawn as a bar: the minus it stands for. */
const REJECT = '#ff5d5d';

/** Dash and gap length, in display pixels. */
const DASH = 4;

/** Selection chrome is UI feedback, so 20 updates per second are sufficient. */
const ANT_FRAME_MS = 50;

/** Largest overlay bitmap to allocate per side. */
const MAX_SIDE = 4096;

/**
 * Where the document sits in the overlay's box: its top-left corner, in CSS
 * pixels from the box's own corner, and CSS pixels per document pixel.
 */
export interface OverlayView { x: number; y: number; scale: number }

/** Document space to bitmap pixels: `bitmap = origin + doc * s`. */
interface Mapping { s: number; ox: number; oy: number }

/**
 * What the crop frame dims the picture with.
 *
 * Opaque enough that the kept and the discarded side of the frame can be told
 * apart at a glance on any picture, faint enough to still compose on the part
 * being thrown away, which is what the frame is usually dragged over.
 */
const SCRIM = 'rgba(8, 10, 13, 0.62)';

/** Half the side of a crop handle square, in display pixels. */
const HANDLE = 5;

/**
 * The selection drawn over a canvas: a tinted hover mask and a marching-ants
 * border.
 *
 * This is deliberately not part of the composite. The composite is what gets
 * encoded, and a marquee baked into it would show up in the compressed pane
 * and in the exported JPEG — the one thing an editor must never do is let its
 * own chrome leak into the artwork.
 *
 * The bitmaps are sized to the *displayed* box rather than the document. A
 * 3000 square document would otherwise cost a 36 MB texture that gets cleared
 * and redrawn sixty times a second, for a border four pixels wide.
 */
export class SelectionOverlay {
  readonly root: HTMLElement;

  private tintCanvas: HTMLCanvasElement;
  private antsCanvas: HTMLCanvasElement;
  private cropCanvas: HTMLCanvasElement;
  private rangeCanvas: HTMLCanvasElement;
  private source: (() => SelectionChrome | null) | null = null;
  private view: (() => OverlayView) | null = null;
  private running = false;
  /**
   * Which preview the tint was last built from, so it is not rebuilt per frame.
   *
   * Both halves are needed. The mask canvases are pooled and rewritten in
   * place, so the same object can hold different pixels — that is what `key`
   * catches. And switching to another candidate hands over a *different*
   * canvas without a new decode — that is what the reference catches.
   */
  private tintFrom: HTMLCanvasElement | null = null;
  private tintKey = -1;
  /** The mapping the tint was drawn with; a pan or zoom has to redraw it. */
  private tintView = '';
  /** The Color Range preview the range layer was last drawn from. */
  private rangeFrom: HTMLCanvasElement | null = null;
  private rangeKey = -1;
  private rangeView = '';
  private antsContours: SelectionChrome['contours'] = null;
  private antsPath: Path2D | null = null;
  private antsPathScale = -1;
  private animationTimer: number | null = null;
  private size = { w: 0, h: 0 };

  constructor() {
    this.tintCanvas = el('canvas');
    this.tintCanvas.className = 'sel-layer sel-tint';
    this.antsCanvas = el('canvas');
    this.antsCanvas.className = 'sel-layer sel-ants';
    this.cropCanvas = el('canvas');
    this.cropCanvas.className = 'sel-layer sel-crop';
    this.rangeCanvas = el('canvas');
    this.rangeCanvas.className = 'sel-layer sel-range';

    this.root = el('div', 'sel-overlay');
    // Crop chrome last, so its scrim sits over the marching ants rather than
    // under them: while a frame is being drawn, the new edge is the question
    // being asked and the selection is context.
    this.root.append(this.rangeCanvas, this.tintCanvas, this.antsCanvas, this.cropCanvas);

    // The overlay covers the whole view, not just the document, so handles and
    // crop frames that reach past the picture's edge are still drawn. Where the
    // document sits inside it comes from the camera, through `setView`.
    new ResizeObserver(() => this.sync()).observe(this.root);
  }

  setSource(fn: () => SelectionChrome | null): void {
    this.source = fn;
  }

  setView(fn: () => OverlayView): void {
    this.view = fn;
  }

  private mapping(): Mapping {
    const v = this.view?.() ?? { x: 0, y: 0, scale: 1 };
    // One ratio for both axes; the bitmap keeps the box's aspect.
    const r = this.size.w / Math.max(1, this.root.clientWidth);
    return { s: v.scale * r, ox: v.x * r, oy: v.y * r };
  }

  /** Ask for a redraw now. Cheap: no compositing, no encoding. */
  request(): void {
    if (this.running) return;
    if (this.animationTimer !== null) {
      clearTimeout(this.animationTimer);
      this.animationTimer = null;
    }
    this.running = true;
    if (flag('instantInputDispatch')) {
      queueMicrotask(() => this.tick());
    } else {
      requestAnimationFrame(() => this.tick());
    }
  }

  private sync(): void {
    const cw = Math.max(1, this.root.clientWidth), ch = Math.max(1, this.root.clientHeight);
    const dpr = Math.min(2, window.devicePixelRatio || 1, MAX_SIDE / cw, MAX_SIDE / ch);
    const w = Math.max(1, Math.round(cw * dpr));
    const h = Math.max(1, Math.round(ch * dpr));
    if (w === this.size.w && h === this.size.h) return;
    this.size = { w, h };
    for (const c of [this.rangeCanvas, this.tintCanvas, this.antsCanvas, this.cropCanvas]) {
      c.width = w;
      c.height = h;
    }
    // A resize invalidates the tint, which was drawn at the old size.
    this.tintFrom = null;
    this.tintKey = -1;
    this.rangeFrom = null;
    this.rangeKey = -1;
    this.request();
  }

  private tick(): void {
    this.running = false;
    // Keep going only while there is an animated outline or a dragged marquee.
    if (this.draw()) {
      this.animationTimer = window.setTimeout(() => {
        this.animationTimer = null;
        this.request();
      }, ANT_FRAME_MS);
    }
  }

  /** Redraw, and report whether there is anything left worth animating. */
  private draw(): boolean {
    this.sync();
    // A view that is switched off has no box to draw into, and asking to be
    // redrawn forever for nothing would be a loop that runs the whole time
    // somebody is in the other view.
    if (!this.root.clientWidth || !this.root.clientHeight) return false;
    const chrome = this.source?.() ?? null;
    const { w, h } = this.size;
    const m = this.mapping();
    this.drawRange(chrome, w, h, m);
    this.drawTint(chrome, w, h, m);
    this.drawAnts(chrome, w, h, m);
    this.drawCrop(chrome, w, h, m);
    this.drawTransform(chrome, m);
    this.drawArrowsChrome(chrome, m);
    this.drawWarp(chrome, m);
    this.drawAnnotations(chrome, w, h, m);
    // Static selection outline (no marching-ants animation timer).
    return false;
  }

  private drawTransform(chrome: SelectionChrome | null, m: Mapping): void {
    const f = chrome?.transform;
    if (!f || !chrome) return;
    const c = ctx2d(this.cropCanvas);
    const unit = 1 / m.s;
    const aw = Math.abs(f.width), ah = Math.abs(f.height);
    if (!chrome.transformGpu) {
      const showMidX = aw * m.s >= 36, showMidY = ah * m.s >= 36;
      const accent = '#3b9eff';
      c.save();
      c.setTransform(m.s, 0, 0, m.s, m.ox, m.oy);
      c.translate(f.cx, f.cy);
      c.rotate(f.angle);

      // Crisp cphoto/Photoshop-style bounding box: subtle dark halo + 1.25px accent line.
      c.strokeStyle = 'rgba(0, 0, 0, 0.45)';
      c.lineWidth = 2.5 * unit;
      c.strokeRect(-f.width / 2, -f.height / 2, f.width, f.height);
      c.strokeStyle = accent;
      c.lineWidth = 1.25 * unit;
      c.strokeRect(-f.width / 2, -f.height / 2, f.width, f.height);

      // Subtle center pivot reticle when the box is large enough on screen.
      if (Math.min(aw, ah) * m.s >= 28) {
        const r = 4 * unit, tick = 6.5 * unit;
        c.strokeStyle = 'rgba(0, 0, 0, 0.5)';
        c.lineWidth = 2.2 * unit;
        c.beginPath();
        c.arc(0, 0, r, 0, Math.PI * 2);
        c.moveTo(-tick, 0); c.lineTo(tick, 0);
        c.moveTo(0, -tick); c.lineTo(0, tick);
        c.stroke();
        c.strokeStyle = '#fff';
        c.lineWidth = 1.1 * unit;
        c.beginPath();
        c.arc(0, 0, r, 0, Math.PI * 2);
        c.moveTo(-tick, 0); c.lineTo(tick, 0);
        c.moveTo(0, -tick); c.lineTo(0, tick);
        c.stroke();
      }

      // Crisp 7x7 square handles (corners always shown; midpoints hidden on tight boxes).
      const handles: [number, number][] = [
        [-1, -1], [0, -1], [1, -1],
        [1, 0], [1, 1], [0, 1],
        [-1, 1], [-1, 0],
      ];
      const half = 3.5 * unit, size = 7 * unit;
      for (let i = 0; i < handles.length; i++) {
        const [hx, hy] = handles[i]!;
        if (hx === 0 && !showMidX) continue;
        if (hy === 0 && !showMidY) continue;
        const x = hx * f.width / 2, y = hy * f.height / 2;
        const active = f.activeHandle === i;
        c.fillStyle = 'rgba(0, 0, 0, 0.35)';
        c.fillRect(x - half - 0.5 * unit, y - half + 0.75 * unit, size + unit, size + unit);
        c.fillStyle = active ? accent : '#fff';
        c.strokeStyle = active ? '#fff' : accent;
        c.lineWidth = 1.4 * unit;
        c.fillRect(x - half, y - half, size, size);
        c.strokeRect(x - half, y - half, size, size);
      }
      c.restore();
    }

    // Live dimension / angle HUD pill in screen pixels while dragging a handle.
    if (f.hud) {
      const sx = f.cx * m.s + m.ox;
      const sy = f.cy * m.s + m.oy + (ah * m.s) / 2 + 18;
      c.save();
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.font = '600 11px system-ui, -apple-system, sans-serif';
      const tw = c.measureText(f.hud).width;
      const pw = tw + 14, ph = 20;
      const px = Math.max(8, Math.min(this.cropCanvas.width - pw - 8, sx - pw / 2));
      const py = Math.max(8, Math.min(this.cropCanvas.height - ph - 8, sy));
      c.fillStyle = 'rgba(18, 20, 24, 0.88)';
      c.strokeStyle = 'rgba(255, 255, 255, 0.16)';
      c.lineWidth = 1;
      c.beginPath();
      c.roundRect(px, py, pw, ph, 4);
      c.fill();
      c.stroke();
      c.fillStyle = '#fff';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(f.hud, px + pw / 2, py + ph / 2 + 0.5);
      c.restore();
    }
  }

  private drawArrowsChrome(chrome: SelectionChrome | null, m: Mapping): void {
    const ac = chrome?.arrowsChrome;
    if (!ac) return;
    const c = ctx2d(this.cropCanvas);
    const unit = 1 / m.s;
    c.save();
    c.setTransform(m.s, 0, 0, m.s, m.ox, m.oy);

    if (ac.snapTargetBox) {
      const sb = ac.snapTargetBox;
      c.save();
      c.strokeStyle = '#3b82f6';
      c.lineWidth = 2 * unit;
      c.setLineDash([5 * unit, 3 * unit]);
      c.strokeRect(sb.x - 3 * unit, sb.y - 3 * unit, sb.w + 6 * unit, sb.h + 6 * unit);
      c.restore();
      if (ac.snapAnchorPt) {
        c.beginPath();
        c.arc(ac.snapAnchorPt.x, ac.snapAnchorPt.y, 5.5 * unit, 0, Math.PI * 2);
        c.fillStyle = '#2563eb';
        c.fill();
        c.strokeStyle = '#ffffff';
        c.lineWidth = 1.8 * unit;
        c.stroke();
      }
    }

    if (ac.connectLayerBox) {
      const handles = connectHandles(ac.connectLayerBox, m.s / (this.root.clientWidth ? Math.min(2, window.devicePixelRatio || 1) : 1));
      handles.forEach((h, idx) => {
        const hover = idx === ac.hoverConnect;
        const r = (hover ? 6.5 : 5) * unit;
        c.beginPath();
        c.arc(h.x, h.y, r, 0, Math.PI * 2);
        c.fillStyle = hover ? '#1d4ed8' : '#2563eb';
        c.fill();
        c.strokeStyle = '#ffffff';
        c.lineWidth = 1.6 * unit;
        c.stroke();
      });
    }

    if (ac.draftArrow) {
      c.save();
      c.globalAlpha = 0.85;
      drawArrow(c, ac.doc, ac.draftArrow);
      c.restore();
    }

    if (ac.selectedArrowId) {
      const arrow = ac.doc.arrows?.find((a) => a.id === ac.selectedArrowId);
      if (arrow) {
        const route = arrowRoute(ac.doc, arrow);
        const wps = worldWaypoints(arrow, resolveEndpointRect(ac.doc, arrow.from), resolveEndpointRect(ac.doc, arrow.to));
        const bends = bendHandles(arrow, route, wps);

        c.save();
        c.strokeStyle = 'rgba(37, 99, 235, 0.28)';
        c.lineWidth = (arrowWidth(arrow) + 6) * unit;
        c.lineCap = 'round';
        c.lineJoin = 'round';
        c.beginPath();
        if (route.path.kind === 'curve') {
          const b = route.path.b;
          c.moveTo(b.p0.x, b.p0.y);
          c.bezierCurveTo(b.p1.x, b.p1.y, b.p2.x, b.p2.y, b.p3.x, b.p3.y);
        } else {
          const pts = route.path.pts;
          c.moveTo(pts[0]!.x, pts[0]!.y);
          for (let i = 1; i < pts.length; i++) c.lineTo(pts[i]!.x, pts[i]!.y);
        }
        c.stroke();
        c.restore();

        for (const ep of [route.start.tip, route.end.tip]) {
          c.beginPath();
          c.arc(ep.x, ep.y, 5.5 * unit, 0, Math.PI * 2);
          c.fillStyle = '#ffffff';
          c.fill();
          c.strokeStyle = '#2563eb';
          c.lineWidth = 2 * unit;
          c.stroke();
        }

        for (const bh of bends) {
          if (bh.kind === 'segment') {
            const bw = (bh.horizontal ? 12 : 6) * unit;
            const bhh = (bh.horizontal ? 6 : 12) * unit;
            c.fillStyle = '#ffffff';
            c.strokeStyle = '#2563eb';
            c.lineWidth = 1.6 * unit;
            c.fillRect(bh.at.x - bw / 2, bh.at.y - bhh / 2, bw, bhh);
            c.strokeRect(bh.at.x - bw / 2, bh.at.y - bhh / 2, bw, bhh);
          } else if (bh.kind === 'point') {
            c.beginPath();
            c.arc(bh.at.x, bh.at.y, 5 * unit, 0, Math.PI * 2);
            c.fillStyle = '#2563eb';
            c.fill();
            c.strokeStyle = '#ffffff';
            c.lineWidth = 1.6 * unit;
            c.stroke();
          } else {
            c.beginPath();
            c.arc(bh.at.x, bh.at.y, 4.5 * unit, 0, Math.PI * 2);
            c.fillStyle = 'rgba(37, 99, 235, 0.72)';
            c.fill();
            c.strokeStyle = '#ffffff';
            c.lineWidth = 1.2 * unit;
            c.stroke();
          }
        }
      }
    }

    c.restore();
  }

  /**
   * The warp frame: the layer's own quad as a dashed reference, the moved one
   * solid, and the puppet pins where they are now.
   */
  private drawWarp(chrome: SelectionChrome | null, m: Mapping): void {
    const w = chrome?.warp;
    if (!w || !chrome) return;
    const c = ctx2d(this.cropCanvas);
    const unit = 1 / m.s;
    const path = (q: readonly { x: number; y: number }[]): void => {
      c.beginPath();
      if (q.length < 2) return;
      c.moveTo(q[0]!.x, q[0]!.y);
      for (let i = 1; i < q.length; i++) c.lineTo(q[i]!.x, q[i]!.y);
      c.closePath();
    };
    c.save();
    c.setTransform(m.s, 0, 0, m.s, m.ox, m.oy);
    c.lineJoin = 'round';
    c.setLineDash([6 * unit, 4 * unit]);
    c.strokeStyle = 'rgba(255,255,255,.55)';
    c.lineWidth = unit;
    path(w.base);
    c.stroke();
    c.setLineDash([]);
    if (w.mesh) {
      // Warp: the envelope's curves, the corner squares, and each handle on
      // its line from the corner, as Photoshop draws them.
      const line = (pts: readonly { x: number; y: number }[]): void => {
        c.beginPath(); c.moveTo(pts[0]!.x, pts[0]!.y);
        for (let i = 1; i < pts.length; i++) c.lineTo(pts[i]!.x, pts[i]!.y);
      };
      for (const pts of w.mesh.lines) {
        line(pts); c.strokeStyle = 'rgba(0,0,0,.6)'; c.lineWidth = 3 * unit; c.stroke();
        c.strokeStyle = '#fff'; c.lineWidth = unit; c.stroke();
      }
      for (const h of w.mesh.handles) {
        line([h.from, h.at]); c.strokeStyle = '#53c5ff'; c.lineWidth = unit; c.stroke();
        c.beginPath(); c.arc(h.at.x, h.at.y, 4 * unit, 0, Math.PI * 2);
        c.fillStyle = '#fff'; c.fill(); c.strokeStyle = '#000'; c.stroke();
      }
      for (const q of w.mesh.corners) {
        c.fillStyle = '#fff'; c.strokeStyle = '#000';
        c.fillRect(q.x - 4 * unit, q.y - 4 * unit, 8 * unit, 8 * unit);
        c.strokeRect(q.x - 4 * unit, q.y - 4 * unit, 8 * unit, 8 * unit);
      }
      c.restore();
      return;
    }
    path(w.quad);
    c.strokeStyle = '#000';
    c.lineWidth = 3 * unit;
    c.stroke();
    c.strokeStyle = '#fff';
    c.lineWidth = unit;
    c.stroke();
    for (const q of w.quad) {
      c.fillStyle = '#fff';
      c.strokeStyle = '#000';
      c.fillRect(q.x - 4 * unit, q.y - 4 * unit, 8 * unit, 8 * unit);
      c.strokeRect(q.x - 4 * unit, q.y - 4 * unit, 8 * unit, 8 * unit);
    }
    for (const p of w.pins) {
      c.beginPath();
      c.arc(p.x, p.y, 5 * unit, 0, Math.PI * 2);
      c.fillStyle = p.active ? '#53c5ff' : '#fff';
      c.fill();
      c.strokeStyle = '#000';
      c.lineWidth = unit;
      c.stroke();
    }
    c.restore();
  }

  private drawAnnotations(chrome: SelectionChrome | null, w: number, h: number, m: Mapping): void {
    if (!chrome?.annotations?.length) return;
    const c = ctx2d(this.cropCanvas);
    c.save();
    c.font = 'bold 12px sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    let count = 0;
    for (const mark of chrome.annotations) {
      if (mark.kind === 'count') count++;
      if (mark.x < 0 || mark.y < 0 || mark.x > chrome.docWidth || mark.y > chrome.docHeight) continue;
      const x = clamp(m.ox + mark.x * m.s, 10, w - 10);
      const y = clamp(m.oy + mark.y * m.s, 10, h - 10);
      c.beginPath();
      if (mark.kind === 'count') c.arc(x, y, 10, 0, Math.PI * 2);
      else c.rect(x - 9, y - 9, 18, 18);
      c.fillStyle = mark.kind === 'count' ? '#53c5ff' : '#ffe095';
      c.strokeStyle = '#15171c'; c.lineWidth = 1.5; c.fill(); c.stroke();
      c.fillStyle = '#15171c'; c.fillText(mark.kind === 'count' ? String(count) : 'N', x, y + 0.5);
    }
    c.restore();
  }

  /**
   * The crop frame, and everything it would leave behind, dimmed.
   *
   * Nothing here animates, so it costs one draw per change: the tool asks for
   * one on every pointer move and the app asks for one whenever the document
   * or the tool changes, which covers the frame arriving and going away.
   */
  private drawCrop(chrome: SelectionChrome | null, w: number, h: number, m: Mapping): void {
    const c = ctx2d(this.cropCanvas);
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, w, h);
    const frame = chrome?.crop ?? null;
    if (!frame || !chrome || chrome.docWidth <= 0 || chrome.docHeight <= 0) return;

    const x0 = m.ox + frame.x * m.s;
    const y0 = m.oy + frame.y * m.s;
    const fw = Math.max(0, frame.width * m.s);
    const fh = Math.max(0, frame.height * m.s);

    // The picture outside the frame is dimmed by covering the document and then
    // punching the frame back out of the scrim. One `clearRect` rather than
    // four fills, and it stays exact when the frame reaches past the edge of
    // the picture; the pasteboard around the document is left as it is.
    c.fillStyle = SCRIM;
    c.fillRect(m.ox, m.oy, chrome.docWidth * m.s, chrome.docHeight * m.s);
    c.clearRect(x0, y0, fw, fh);

    c.save();
    // Thirds inside the frame, the same guides a camera viewfinder offers.
    c.strokeStyle = 'rgba(255,255,255,.4)';
    c.lineWidth = 1;
    c.beginPath();
    for (let i = 1; i <= 2; i++) {
      const gx = Math.round(x0 + (fw * i) / 3) + 0.5;
      const gy = Math.round(y0 + (fh * i) / 3) + 0.5;
      c.moveTo(gx, y0);
      c.lineTo(gx, y0 + fh);
      c.moveTo(x0, gy);
      c.lineTo(x0 + fw, gy);
    }
    c.stroke();

    // The frame itself: black under white, the same pair the ants use, so it
    // reads on a bright sky and on a black shirt without a third colour.
    c.beginPath();
    c.rect(x0 + 0.5, y0 + 0.5, Math.max(0, fw - 1), Math.max(0, fh - 1));
    c.strokeStyle = 'rgba(0,0,0,.85)';
    c.lineWidth = 3;
    c.stroke();
    c.strokeStyle = '#ffffff';
    c.lineWidth = 1;
    c.stroke();

    // Handles last, centred on the frame's corners and edges. The overlay
    // covers the whole view, so one on the document's edge is drawn whole.
    c.fillStyle = '#ffffff';
    c.strokeStyle = 'rgba(0,0,0,.85)';
    c.lineWidth = 1;
    for (const [hx, hy] of handleCentres(x0, y0, fw, fh)) {
      const left = Math.round(hx) - HANDLE;
      const top = Math.round(hy) - HANDLE;
      c.beginPath();
      c.rect(left + 0.5, top + 0.5, HANDLE * 2 - 1, HANDLE * 2 - 1);
      c.fill();
      c.stroke();
    }
    c.restore();
  }

  /** Color Range's Selection Preview, under the hover tint and the ants. */
  private drawRange(chrome: SelectionChrome | null, w: number, h: number, m: Mapping): void {
    const range = chrome?.range ?? null;
    const view = `${m.s},${m.ox},${m.oy}`;
    if (range && range.canvas === this.rangeFrom && range.key === this.rangeKey && view === this.rangeView) return;
    if (!range && !this.rangeFrom) return;
    this.rangeFrom = range?.canvas ?? null;
    this.rangeKey = range?.key ?? -1;
    this.rangeView = view;
    const c = ctx2d(this.rangeCanvas);
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, w, h);
    if (!range?.canvas || !chrome) return;
    c.imageSmoothingQuality = 'high';
    c.drawImage(range.canvas, 0, 0, range.canvas.width, range.canvas.height,
      m.ox, m.oy, chrome.docWidth * m.s, chrome.docHeight * m.s);
  }

  private drawTint(chrome: SelectionChrome | null, w: number, h: number, m: Mapping): void {
    const preview = chrome?.preview ?? null;
    const view = `${m.s},${m.ox},${m.oy}`;
    if (preview && preview.canvas === this.tintFrom && preview.key === this.tintKey && view === this.tintView) return;
    if (!preview && !this.tintFrom) return;
    this.tintFrom = preview?.canvas ?? null;
    this.tintKey = preview?.key ?? -1;
    this.tintView = view;

    const c = ctx2d(this.tintCanvas);
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, w, h);
    if (!preview) return;

    // Draw the mask in its own scale, then recolour through it, so the tint
    // picks up the mask's soft edges instead of gaining a hard one.
    c.imageSmoothingQuality = 'high';
    c.globalCompositeOperation = 'source-over';
    c.drawImage(preview.canvas, 0, 0, preview.width, preview.height,
      m.ox, m.oy, chrome!.docWidth * m.s, chrome!.docHeight * m.s);
    c.globalCompositeOperation = 'source-in';
    c.fillStyle = TINT;
    c.fillRect(0, 0, w, h);
    c.globalCompositeOperation = 'source-over';
  }

  private drawAnts(chrome: SelectionChrome | null, w: number, h: number, m: Mapping): void {
    const a = ctx2d(this.antsCanvas);
    a.setTransform(1, 0, 0, 1, 0, 0);
    a.clearRect(0, 0, w, h);
    if (!chrome || chrome.docWidth <= 0 || chrome.docHeight <= 0) return;

    a.save();
    a.setTransform(m.s, 0, 0, m.s, m.ox, m.oy);
    a.lineJoin = 'round';

    // Everything below is written in document units, so a stroke width of one
    // display pixel has to be divided back out of the scale.
    const unit = 1 / m.s;
    a.lineWidth = 1.4 * unit;
    const dash = DASH * unit;
    a.setLineDash([dash, dash]);

    // Static black-and-white dashed selection outline (no moving/marching phase).
    const phase = 0;

    const contours = chrome.range?.contours ?? chrome.contours ?? [];
    if (contours !== this.antsContours || m.s !== this.antsPathScale) {
      this.antsContours = contours;
      this.antsPathScale = m.s;
      this.antsPath = null;
      if (contours.length) {
        const path = new Path2D();
        const minArea = 1.5 / (m.s * m.s);
        const minSpacing = 1 / m.s;
        for (const loop of contours) {
          let area = 0;
          for (let i = 0; i < loop.length - 2; i += 2) {
            area += loop[i]! * loop[i + 3]! - loop[i + 2]! * loop[i + 1]!;
          }
          if (Math.abs(area) * 0.5 < minArea) continue;

          const x0 = loop[0]!, y0 = loop[1]!;
          path.moveTo(x0, y0);
          let lastX = x0, lastY = y0;
          for (let i = 2; i < loop.length - 2; i += 2) {
            const x = loop[i]!, y = loop[i + 1]!;
            if ((x - lastX) ** 2 + (y - lastY) ** 2 < minSpacing ** 2) continue;
            path.lineTo(x, y);
            lastX = x;
            lastY = y;
          }
          path.closePath();
        }
        this.antsPath = path;
      }
    }

    const shapePath = (): void => {
      a.beginPath();
      const shape = chrome.shape;
      if (shape?.kind === 'rect') {
        a.rect(shape.x, shape.y, shape.width, shape.height);
      } else if (shape?.kind === 'polygon' && shape.points.length >= 4) {
        a.moveTo(shape.points[0]!, shape.points[1]!);
        for (let i = 2; i < shape.points.length - 1; i += 2) a.lineTo(shape.points[i]!, shape.points[i + 1]!);
        if (!shape.open) a.closePath();
      }
    };

    // Two dashed strokes half a period apart. Neither is visible on its own —
    // on a light photo the white dashes vanish, on a dark one the black do —
    // and together they read on anything.
    a.strokeStyle = 'rgba(0, 0, 0, 0.85)';
    a.lineDashOffset = -phase;
    if (this.antsPath) a.stroke(this.antsPath);
    shapePath();
    if (chrome.shape) a.stroke();

    a.strokeStyle = '#ffffff';
    a.lineDashOffset = -phase + dash;
    if (this.antsPath) a.stroke(this.antsPath);
    shapePath();
    if (chrome.shape) a.stroke();

    // Draw open-lasso checkpoint dots (first point highlighted as the close target).
    if (chrome.shape?.kind === 'polygon' && chrome.shape.checkpoints?.length) {
      const cps = chrome.shape.checkpoints;
      a.setLineDash([]);
      for (let i = 0; i < cps.length - 1; i += 2) {
        const isFirst = i === 0;
        const r = (isFirst ? 4 : 3) * unit;
        a.beginPath();
        a.arc(cps[i]!, cps[i + 1]!, r, 0, Math.PI * 2);
        a.fillStyle = isFirst ? '#3b9eff' : '#ffffff';
        a.fill();
        a.lineWidth = 1.4 * unit;
        a.strokeStyle = isFirst ? '#ffffff' : '#000000';
        a.stroke();
      }
    }

    // Prompt points last, over the marquee they produced. Sized in display
    // pixels rather than document pixels, so a point is the same mark at 25 %
    // and at 400 %: it records a gesture, not a distance in the picture.
    const marks = chrome.points ?? [];
    if (marks.length) {
      a.setLineDash([]);
      const r = 5 * unit;
      for (const m of marks) {
        a.beginPath();
        a.arc(m.x, m.y, r, 0, Math.PI * 2);
        if (m.positive) {
          a.fillStyle = KEEP;
          a.fill();
        }
        a.lineWidth = 1.5 * unit;
        a.strokeStyle = '#ffffff';
        a.stroke();
        if (!m.positive) {
          a.beginPath();
          a.moveTo(m.x - r * 0.55, m.y);
          a.lineTo(m.x + r * 0.55, m.y);
          a.lineWidth = 2 * unit;
          a.strokeStyle = REJECT;
          a.stroke();
        }
      }
    }

    a.restore();
  }
}

/** The eight grab points of a frame: four corners and four edge midpoints. */
function handleCentres(
  x: number,
  y: number,
  w: number,
  h: number,
): readonly (readonly [number, number])[] {
  const cx = x + w / 2;
  const cy = y + h / 2;
  return [
    [x, y], [cx, y], [x + w, y],
    [x, cy], [x + w, cy],
    [x, y + h], [cx, y + h], [x + w, y + h],
  ];
}
