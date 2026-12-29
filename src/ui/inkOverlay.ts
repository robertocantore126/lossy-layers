import { flag } from '../core/flags';

/**
 * N8: Zero-latency ink-ahead overlay canvas (`desynchronized: true`).
 *
 * Renders the newest Normal-mode brush dabs (plus optional predicted pointer
 * samples from `PointerEvent.getPredictedEvents()`) directly on a hardware-
 * composited low-latency canvas over the viewport, then clears the overlay in
 * the exact frame the GPU engine presents those dabs — cutting 1-2 frames of
 * perceived pen latency without ever double-darkening soft strokes.
 */

export interface InkStamp {
  x: number;
  y: number;
  radius: number;
  color: string;
  opacity: number;
  hardness: number;
}

export class InkAheadOverlay {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null = null;
  private committed: InkStamp[] = [];
  private predicted: InkStamp[] = [];
  private active = false;
  private dpr = 1;
  private viewOriginX = 0;
  private viewOriginY = 0;
  private viewScale = 1;
  private dirty = false;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.id = 'ink-ahead-canvas';
    this.canvas.style.position = 'absolute';
    this.canvas.style.inset = '0';
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.pointerEvents = 'none';
    this.canvas.style.zIndex = '4';
    this.canvas.hidden = true;
  }

  private ensureContext(): CanvasRenderingContext2D | null {
    if (this.ctx) return this.ctx;
    try {
      this.ctx = this.canvas.getContext('2d', { desynchronized: true, alpha: true });
    } catch {
      this.ctx = this.canvas.getContext('2d', { alpha: true });
    }
    return this.ctx;
  }

  /** Sync overlay backing size and document-to-viewport transform. */
  syncViewport(widthCss: number, heightCss: number, originX: number, originY: number, scale: number, dpr = devicePixelRatio || 1): void {
    this.dpr = dpr;
    this.viewOriginX = originX;
    this.viewOriginY = originY;
    this.viewScale = scale;
    const w = Math.max(1, Math.round(widthCss * dpr));
    const h = Math.max(1, Math.round(heightCss * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.dirty = true;
    }
  }

  get isActive(): boolean { return this.active; }
  get committedCount(): number { return this.committed.length; }
  get predictedCount(): number { return this.predicted.length; }

  begin(): void {
    if (!flag('inkAhead')) return;
    this.active = true;
    this.committed.length = 0;
    this.predicted.length = 0;
    this.canvas.hidden = false;
    this.ensureContext();
  }

  /** Record real pointer dabs and optional predicted dabs, repainting immediately. */
  push(realDabs: readonly InkStamp[], predictedDabs: readonly InkStamp[] = []): void {
    if (!this.active || !flag('inkAhead')) return;
    for (const d of realDabs) this.committed.push(d);
    // Cap buffered ink-ahead dabs so a stalled engine never grows unbounded.
    if (this.committed.length > 256) this.committed.splice(0, this.committed.length - 256);
    this.predicted = flag('inkAheadPredict') ? predictedDabs.slice(0, 4) : [];
    this.redraw();
  }

  /** Called when the engine lands a frame containing the stroke: clear overlay cleanly. */
  onEngineFrame(): void {
    if (!this.committed.length && !this.predicted.length && !this.dirty) return;
    this.committed.length = 0;
    this.predicted.length = 0;
    this.clearCanvas();
  }

  end(): void {
    this.active = false;
    this.committed.length = 0;
    this.predicted.length = 0;
    this.clearCanvas();
    this.canvas.hidden = true;
  }

  private clearCanvas(): void {
    const ctx = this.ctx;
    if (ctx) ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.dirty = false;
  }

  private redraw(): void {
    const ctx = this.ensureContext();
    if (!ctx) return;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const s = this.viewScale * this.dpr;
    const ox = this.viewOriginX * this.dpr;
    const oy = this.viewOriginY * this.dpr;
    ctx.save();
    for (const list of [this.committed, this.predicted]) {
      for (const d of list) {
        const sx = ox + d.x * s;
        const sy = oy + d.y * s;
        const sr = Math.max(0.75, d.radius * s);
        ctx.globalAlpha = Math.max(0, Math.min(1, d.opacity));
        if (d.hardness >= 0.95 || sr <= 1.5) {
          ctx.fillStyle = d.color;
          ctx.beginPath();
          ctx.arc(sx, sy, sr, 0, Math.PI * 2);
          ctx.fill();
        } else {
          const inner = sr * Math.max(0, Math.min(0.95, d.hardness));
          const grad = ctx.createRadialGradient(sx, sy, inner, sx, sy, sr);
          grad.addColorStop(0, d.color);
          grad.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(sx, sy, sr, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    ctx.restore();
    this.dirty = true;
  }
}
