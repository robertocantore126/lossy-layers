import type { Compositor } from '../core/compositor';
import { draggedDoc } from '../core/layerDrag';
import { snapshotLayer } from '../core/tiles/layer';
import { ctx2d, newReadableCanvas } from '../core/canvas';
import { flag, flagNumber, flagRegistry } from '../core/flags';
import { intersect, rect, type Rect } from '../core/rect';
import { heapMb, tracer } from '../core/trace';
import type { Affine } from '../core/transform';
import { styleIsActive } from '../effects/style';
import type { DocState } from '../core/types';

/**
 * Everything a trace needs to be read without asking the person who made it.
 *
 * A timeline says how long things took; it does not say how the screen
 * looked, which zoom or browser zoom was in use, which layer was active or
 * whether the picture on screen was the exact one. While a trace records,
 * this keeps that too, in the same file under `metadata.diagnostics`:
 *
 * - `environment`: browser, devicePixelRatio, window and screen, GPU, flags;
 * - `start` and `stop`: the document, the view, the tool and the renderer's
 *   own state (worker, kept zoom levels, caches);
 * - `markers`: what the person marked as wrong, each with a screenshot of the
 *   view and the same state at that instant (also a `marker` event on the
 *   timeline);
 * - `console`: warnings and errors, also as `console` events;
 * - `check`: the view on screen against the exact document drawn down to the
 *   same size, with mean and worst channel error and a difference map.
 */
export interface DiagnosticsHost {
  doc(): DocState;
  compositor: Compositor;
  view(): { rect: Rect; scale: number };
  canvas(): HTMLCanvasElement | null;
  state(): Record<string, unknown>;
}

const MAX_MARKERS = 24;
const MAX_CONSOLE = 300;
/** Above this, the exact check would hold too large a full-size picture. */
const CHECK_PIXELS = 20_000_000;
/** N1: Keep at most 8 mid-drag frames per drag (about 1 in 10). */
const MAX_DRAG_FRAMES = 8;
const DRAG_SAMPLE_STRIDE = 10;

interface DragCapture {
  serial: number;
  ids: readonly number[];
  frozenDoc: DocState;
  baseline: { canvas: HTMLCanvasElement; view: { rect: Rect; scale: number } } | null;
  seen: number;
  frames: { at: number; matrix: Affine; view: { rect: Rect; scale: number }; canvas: HTMLCanvasElement }[];
}

type Restore = () => void;

export class Diagnostics {
  private markers: unknown[] = [];
  private consoleLog: unknown[] = [];
  private restore: Restore[] = [];
  private dragCaptures: DragCapture[] = [];
  private activeDrag: DragCapture | null = null;

  constructor(private host: DiagnosticsHost) {}

  begin(): void {
    this.markers = [];
    this.consoleLog = [];
    this.dragCaptures = [];
    this.activeDrag = null;
    tracer.attach('environment', environment());
    tracer.attach('start', this.snapshot());
    tracer.attach('markers', this.markers);
    tracer.attach('console', this.consoleLog);
    this.hookConsole();
    this.hookDragFrames();
  }

  /** The person says "this looks wrong, now": state and a screenshot. */
  mark(note = ''): number {
    if (!tracer.enabled) return 0;
    const n = this.markers.length + 1;
    if (n > MAX_MARKERS) return 0;
    tracer.instant('marker', 'diagnostics', { n, note });
    this.markers.push({ n, note, at: performance.now(), state: this.snapshot(), screenshot: this.host.canvas()?.toDataURL('image/png') ?? null });
    return n;
  }

  /** After the tracer stopped: final state, then the exact check and any N1 drag checks. */
  async end(progress: (text: string) => void): Promise<void> {
    for (const r of this.restore.splice(0)) r();
    tracer.attach('stop', this.snapshot());
    progress('Checking the view against the exact document…');
    try {
      tracer.attach('check', await this.check());
    } catch (error) {
      tracer.attach('check', { error: String(error) });
    }
    if (this.dragCaptures.length && flag('dragFrameCheck')) {
      progress(`Checking ${this.dragCaptures.reduce((n, d) => n + d.frames.length, 0)} mid-drag frames…`);
      try {
        tracer.attach('dragCheck', await this.checkDragCaptures());
      } catch (error) {
        tracer.attach('dragCheck', { error: String(error) });
      }
    }
    this.dragCaptures = [];
    this.activeDrag = null;
  }

  private snapshot(): Record<string, unknown> {
    const doc = this.host.doc();
    return {
      at: performance.now(),
      app: this.host.state(),
      view: this.host.view(),
      canvas: (() => { const c = this.host.canvas(); return c ? { width: c.width, height: c.height, cssWidth: c.clientWidth, cssHeight: c.clientHeight } : null; })(),
      document: documentStats(doc),
      renderer: this.host.compositor.diagnostics(),
      heapMb: heapMb(),
    };
  }

  /**
   * Shared comparison helper (N1): compare a captured view canvas against the
   * exact composite of `doc` over `viewRect` at `scale`, respecting `CHECK_PIXELS`.
   */
  private async compareCanvas(
    doc: DocState,
    shown: HTMLCanvasElement,
    r: Rect,
    scale: number,
    includeViewAndExact = true,
  ): Promise<Record<string, unknown>> {
    if (!shown.width || !shown.height) return { skipped: 'empty canvas' };
    const span = { w: shown.width / scale, h: shown.height / scale };
    const x0 = Math.floor(r.x), y0 = Math.floor(r.y);
    const area = intersect(rect(x0, y0, Math.ceil(r.x + span.w) - x0, Math.ceil(r.y + span.h) - y0), rect(0, 0, doc.width, doc.height));
    if (!area) return { skipped: 'view outside the document' };
    if (area.w * area.h > CHECK_PIXELS) return { skipped: `visible area ${area.w}×${area.h} is too large to compose exactly` };
    const started = performance.now();
    const full = newReadableCanvas(area.w, area.h);
    await this.host.compositor.compositeBandAsync(doc, area, full);
    const W = shown.width, H = shown.height;
    let cur = full;
    while (cur.width / 2 >= W && cur.height / 2 >= H) {
      const next = newReadableCanvas(Math.round(cur.width / 2), Math.round(cur.height / 2)), g = ctx2d(next);
      g.imageSmoothingQuality = 'high'; g.drawImage(cur, 0, 0, next.width, next.height); cur = next;
    }
    const exact = newReadableCanvas(W, H), e = ctx2d(exact);
    const f = cur.width / area.w;
    e.imageSmoothingQuality = 'high'; e.drawImage(cur, (r.x - area.x) * f, (r.y - area.y) * f, span.w * f, span.h * f, 0, 0, W, H);
    const a = ctx2d(shown).getImageData(0, 0, W, H).data, b = e.getImageData(0, 0, W, H).data;
    const heat = newReadableCanvas(W, H), h = ctx2d(heat), map = h.createImageData(W, H);
    let sum = 0, worst = 0, over8 = 0;
    for (let p = 0; p < W * H; p++) {
      let d = 0;
      for (let c = 0; c < 4; c++) { const x = Math.abs(a[p * 4 + c]! - b[p * 4 + c]!); sum += x; if (x > d) d = x; }
      if (d > worst) worst = d;
      if (d > 8) over8++;
      const v = Math.min(255, d * 6);
      map.data[p * 4] = v; map.data[p * 4 + 1] = v > 40 ? 0 : v; map.data[p * 4 + 3] = 255;
    }
    h.putImageData(map, 0, 0);
    return {
      area, scale, size: [W, H], ms: Math.round(performance.now() - started),
      meanChannelError: +(sum / (W * H * 4)).toFixed(3), maxChannelError: worst, pixelsOff8: +(over8 / (W * H)).toFixed(4),
      ...(includeViewAndExact ? { view: shown.toDataURL('image/png'), exact: exact.toDataURL('image/png') } : {}),
      difference: heat.toDataURL('image/png'),
    };
  }

  /**
   * The view canvas against the exact composite of the same document area,
   * drawn down to the canvas size in halving steps (what a careful
   * downscale of the full-size picture looks like).
   */
  private async check(): Promise<Record<string, unknown>> {
    const view = this.host.canvas(), live = this.host.doc(), { rect: r, scale } = this.host.view();
    if (!view || !view.width || !view.height) return { skipped: 'no view canvas' };
    // A frozen copy: the person may keep editing while the exact render runs.
    const doc = { ...live, layers: live.layers.map(snapshotLayer) };
    const shown = newReadableCanvas(view.width, view.height);
    ctx2d(shown).drawImage(view, 0, 0);
    return this.compareCanvas(doc, shown, r, scale, true);
  }

  /** N1: Capture ~1 in 10 drag frames without reading back pixels during the drag. */
  private hookDragFrames(): void {
    if (!flag('dragFrameCheck')) return;
    const onDragFrame = (ev: Event): void => {
      if (!tracer.enabled) return;
      const d = (ev as CustomEvent<{ serial: number; ids?: readonly number[]; matrix: Affine; view: { rect: Rect; scale: number }; doc: DocState; at: number }>).detail;
      if (!d) return;
      const viewCanvas = this.host.canvas();
      if (!viewCanvas || !viewCanvas.width || !viewCanvas.height) return;
      if (!this.activeDrag || this.activeDrag.serial !== d.serial) {
        if (this.dragCaptures.length >= 3) return;
        const frozenDoc: DocState = { ...d.doc, layers: d.doc.layers.map(snapshotLayer) };
        const baseCopy = newReadableCanvas(viewCanvas.width, viewCanvas.height);
        ctx2d(baseCopy).drawImage(viewCanvas, 0, 0);
        this.activeDrag = {
          serial: d.serial,
          ids: d.ids ?? [],
          frozenDoc,
          baseline: { canvas: baseCopy, view: { rect: { ...d.view.rect }, scale: d.view.scale } },
          seen: 0,
          frames: [],
        };
        this.dragCaptures.push(this.activeDrag);
      }
      const cap = this.activeDrag;
      const idx = cap.seen++;
      if (cap.frames.length >= MAX_DRAG_FRAMES) return;
      if (idx > 0 && idx % DRAG_SAMPLE_STRIDE !== 0) return;
      const copy = newReadableCanvas(viewCanvas.width, viewCanvas.height);
      ctx2d(copy).drawImage(viewCanvas, 0, 0);
      cap.frames.push({ at: d.at, matrix: [...d.matrix], view: { rect: { ...d.view.rect }, scale: d.view.scale }, canvas: copy });
    };
    window.addEventListener('lossy-drag-frame', onDragFrame);
    this.restore.push(() => window.removeEventListener('lossy-drag-frame', onDragFrame));
  }

  /** N1: After release / trace stop, compare each kept drag frame against exact draggedDoc() and still baseline. */
  private async checkDragCaptures(): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const cap of this.dragCaptures) {
      const idSet = new Set(cap.ids);
      let baselineOff8 = 0;
      if (cap.baseline) {
        const baseRes = await this.compareCanvas(cap.frozenDoc, cap.baseline.canvas, cap.baseline.view.rect, cap.baseline.view.scale, false);
        if (typeof baseRes.pixelsOff8 === 'number') baselineOff8 = baseRes.pixelsOff8;
      }
      const frames: unknown[] = [];
      for (const f of cap.frames) {
        const exactDoc = draggedDoc(cap.frozenDoc, idSet, f.matrix);
        const res = await this.compareCanvas(exactDoc, f.canvas, f.view.rect, f.view.scale, false);
        const off8 = typeof res.pixelsOff8 === 'number' ? res.pixelsOff8 : null;
        frames.push({
          at: Math.round(f.at),
          matrix: f.matrix,
          ...res,
          baselinePixelsOff8: baselineOff8,
          deltaOverBaseline: off8 !== null ? +(off8 - baselineOff8).toFixed(4) : null,
        });
      }
      out.push({ serial: cap.serial, layerCount: cap.ids.length, baselinePixelsOff8: baselineOff8, frames });
    }
    return out;
  }

  private hookConsole(): void {
    const log = (level: string, parts: unknown[]): void => {
      const message = parts.map((p) => (p instanceof Error ? `${p.message}\n${p.stack ?? ''}` : typeof p === 'string' ? p : safeJson(p))).join(' ').slice(0, 2000);
      tracer.instant('console', 'diagnostics', { level, message: message.slice(0, 300) });
      if (this.consoleLog.length < MAX_CONSOLE) this.consoleLog.push({ at: performance.now(), level, message });
    };
    for (const level of ['warn', 'error'] as const) {
      const original = console[level];
      console[level] = (...parts: unknown[]) => { log(level, parts); original.apply(console, parts); };
      this.restore.push(() => { console[level] = original; });
    }
    const listen = <K extends string>(type: K, f: (e: Event) => void): void => {
      window.addEventListener(type, f); this.restore.push(() => window.removeEventListener(type, f));
    };
    listen('error', (e) => log('uncaught', [(e as ErrorEvent).error ?? (e as ErrorEvent).message]));
    listen('unhandledrejection', (e) => log('unhandled rejection', [(e as PromiseRejectionEvent).reason]));
    listen('lossy-perf-warning', (e) => log('perf warning', [(e as CustomEvent).detail]));
  }
}

function safeJson(v: unknown): string {
  try { return JSON.stringify(v); } catch { return String(v); }
}

function environment(): Record<string, unknown> {
  const nav = navigator as Navigator & { deviceMemory?: number };
  let gpu: Record<string, unknown> | null = null;
  try {
    const gl = document.createElement('canvas').getContext('webgl2') ?? document.createElement('canvas').getContext('webgl');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    if (gl) gpu = { vendor: info ? gl.getParameter(info.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR), renderer: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER), maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE) };
  } catch { /* no WebGL */ }
  return {
    userAgent: nav.userAgent,
    devicePixelRatio: globalThis.devicePixelRatio ?? 1,
    window: { inner: [innerWidth, innerHeight], outer: [outerWidth, outerHeight] },
    screen: { size: [screen.width, screen.height], avail: [screen.availWidth, screen.availHeight] },
    cores: nav.hardwareConcurrency, deviceMemoryGb: nav.deviceMemory ?? null, gpu,
    webgpu: 'gpu' in navigator,
    flags: Object.fromEntries(Object.keys(flagRegistry).map((name) => [name, typeof flagRegistry[name]!.default === 'number' ? flagNumber(name, Number(flagRegistry[name]!.default)) : flag(name)])),
    url: location.href,
  };
}

function documentStats(doc: DocState): Record<string, unknown> {
  const kinds: Record<string, number> = {}, blends: Record<string, number> = {};
  let styled = 0, clipped = 0, masked = 0, hidden = 0;
  for (const l of doc.layers) {
    kinds[l.kind] = (kinds[l.kind] ?? 0) + 1;
    if (l.blend !== 'source-over') blends[l.blend] = (blends[l.blend] ?? 0) + 1;
    if (styleIsActive(l.styles)) styled++;
    if (l.clip) clipped++;
    if (l.mask || l.maskSurface) masked++;
    if (!l.visible) hidden++;
  }
  const active = doc.layers.find((l) => l.id === doc.activeId);
  return {
    width: doc.width, height: doc.height, layers: doc.layers.length, kinds, blends, styled, clipped, masked, hidden,
    active: active ? { id: active.id, name: active.name, kind: active.kind, parent: active.parent ?? null, blend: active.blend, opacity: active.opacity, clip: !!active.clip, styled: styleIsActive(active.styles), x: active.x, y: active.y, scaleX: active.scaleX, scaleY: active.scaleY, rotation: active.rotation } : null,
  };
}
