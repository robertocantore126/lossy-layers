import type { StrokeSample } from '../core/brush';
import { ctx2d, newCanvas } from '../core/canvas';
import { MAX_DOC } from '../core/store';
import type { Layer, PointerMods } from '../core/types';
import { button, el, hint, row, sign } from '../ui/controls';
import type { SelectionGuide, Tool, ToolContext, TransformFrame } from './types';

type Frame = TransformFrame;
type Grab = { start: StrokeSample; from: Frame; handle: number; shift: boolean };
const HANDLES = [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]] as const;

function restoreGeometry(layer: Layer, source: Layer): void {
  layer.canvas = source.canvas; layer.mask = source.mask;
  layer.x = source.x; layer.y = source.y; layer.scale = source.scale; layer.kind = source.kind;
}

/** Free transform, with an immutable source throughout the entire preview. */
export class TransformTool implements Tool {
  readonly id = 'transform';
  readonly label = 'Transform';
  readonly group = 'move';
  readonly icon = '<rect x="5" y="5" width="14" height="14"/><path d="M3 3h4v4H3zM17 3h4v4h-4zM3 17h4v4H3zM17 17h4v4h-4z"/>';
  readonly hint = 'Transform the whole active layer. Drag handles to resize, blue circle to rotate. Enter applies; Escape cancels.';
  private layer: Layer | null = null;
  private original: Layer | null = null;
  private frame: Frame | null = null;
  private grab: Grab | null = null;
  private changed = false;
  private note = '';
  private notice: HTMLElement | null = null;

  private setNote(message: string): void {
    this.note = message;
    if (this.notice) { this.notice.textContent = message; this.notice.hidden = !message; }
  }

  onActivate(ctx: ToolContext): void { this.arm(ctx); }

  private arm(ctx: ToolContext): void {
    const l = ctx.store.activeLayer();
    if (this.layer === l && this.frame) return;
    this.onCancel(ctx);
    if (!l) return;
    this.layer = l;
    this.original = { ...l };
    this.frame = {
      cx: l.x + l.canvas.width * l.scale / 2,
      cy: l.y + l.canvas.height * l.scale / 2,
      width: l.canvas.width * l.scale, height: l.canvas.height * l.scale,
      angle: 0, rotateInset: Math.min(l.canvas.height * l.scale / 3, 25 / ctx.docScale()),
    };
    this.note = '';
    ctx.requestOverlay();
  }

  buildOptions(host: HTMLElement, ctx: ToolContext): void {
    this.arm(ctx);
    host.append(sign('Free transform'));
    if (!this.frame) { host.append(hint('Add or select a layer first.')); return; }
    host.append(hint('Whole active layer, including its mask. A pixel selection does not limit this tool.'));
    host.append(hint('Drag inside to move. Corner and edge squares resize. Shift locks aspect ratio; Shift + rotate snaps to 15°. Enter applies; Escape cancels.'));
    const fields = row();
    for (const [label, key, factor] of [['Width', 'width', 1], ['Height', 'height', 1], ['Angle', 'angle', 180 / Math.PI]] as const) {
      const wrap = el('label', 'field');
      wrap.append(el('span', '', label));
      const input = el('input'); input.type = 'number'; input.step = key === 'angle' ? '1' : '0.1';
      input.value = String(Math.round(this.frame[key] * factor * 10) / 10);
      input.setAttribute('aria-label', `Transform ${label.toLowerCase()}`);
      input.style.width = '70px';
      if (key !== 'angle') { input.min = '1'; input.max = String(MAX_DOC); }
      input.addEventListener('input', () => {
        const n = input.valueAsNumber;
        if (!this.frame || !Number.isFinite(n) || (key !== 'angle' && (n < 1 || n > MAX_DOC))) return;
        this.frame = { ...this.frame, [key]: n / factor };
        this.preview(ctx);
      });
      input.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.onKey(e, ctx); } });
      wrap.append(input); fields.append(wrap);
    }
    host.append(fields, row(button('Apply', () => this.commit(ctx)), button('Cancel', () => { this.onCancel(ctx); this.arm(ctx); ctx.refreshOptions(); })));
    this.notice = hint(this.note); this.notice.hidden = !this.note;
    this.notice.setAttribute('role', 'status'); host.append(this.notice);
  }

  guide(): SelectionGuide | null { return this.frame ? { shape: null, preview: null, transform: this.frame } : null; }

  private local(p: StrokeSample, f: Frame): [number, number] {
    const dx = p.x - f.cx, dy = p.y - f.cy, c = Math.cos(f.angle), s = Math.sin(f.angle);
    return [dx * c + dy * s, -dx * s + dy * c];
  }

  onPointerDown(p: StrokeSample, ctx: ToolContext, mods?: PointerMods): void {
    this.arm(ctx);
    const f = this.frame; if (!f) return;
    f.rotateInset = Math.min(f.height / 3, 25 / ctx.docScale());
    const [x, y] = this.local(p, f), tolerance = 9 / ctx.docScale();
    let handle = -1;
    if (Math.hypot(x, y + f.height / 2 - f.rotateInset) <= tolerance) handle = 8;
    else {
      handle = HANDLES.findIndex(([hx, hy]) => Math.hypot(x - hx * f.width / 2, y - hy * f.height / 2) <= tolerance);
      if (handle < 0 && (Math.abs(x) > f.width / 2 || Math.abs(y) > f.height / 2)) return;
    }
    this.grab = { start: p, from: { ...f }, handle, shift: !!mods?.shift };
  }

  onPointerMove(p: StrokeSample, ctx: ToolContext): void {
    const g = this.grab; if (!g) return;
    const f = g.from;
    if (g.handle === -1) {
      let dx = p.x - g.start.x, dy = p.y - g.start.y;
      if (g.shift) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
      this.frame = { ...f, cx: f.cx + dx, cy: f.cy + dy };
    } else if (g.handle === 8) {
      let angle = f.angle + Math.atan2(p.y - f.cy, p.x - f.cx) - Math.atan2(g.start.y - f.cy, g.start.x - f.cx);
      if (g.shift) angle = Math.round(angle / (Math.PI / 12)) * Math.PI / 12;
      this.frame = { ...f, angle };
    } else {
      const [hx, hy] = HANDLES[g.handle]!;
      const [x, y] = this.local(p, f), [sx, sy] = this.local(g.start, f);
      let width = hx ? Math.max(1, f.width + hx * (x - sx)) : f.width;
      let height = hy ? Math.max(1, f.height + hy * (y - sy)) : f.height;
      if (g.shift) {
        const ratio = !hx ? height / f.height : !hy ? width / f.width : Math.abs(width / f.width - 1) > Math.abs(height / f.height - 1) ? width / f.width : height / f.height;
        width = f.width * ratio; height = f.height * ratio;
      }
      width = Math.min(MAX_DOC, width); height = Math.min(MAX_DOC, height);
      const dx = hx * (width - f.width) / 2, dy = hy * (height - f.height) / 2;
      this.frame = { ...f, width, height, cx: f.cx + dx * Math.cos(f.angle) - dy * Math.sin(f.angle), cy: f.cy + dx * Math.sin(f.angle) + dy * Math.cos(f.angle) };
    }
    this.preview(ctx);
  }

  onPointerUp(_p: StrokeSample, ctx: ToolContext): void {
    if (!this.grab) return;
    this.grab = null; ctx.requestRender(false); ctx.refreshOptions();
  }

  private preview(ctx: ToolContext): void {
    const l = this.layer, o = this.original, f = this.frame;
    if (!l || !o || !f) return;
    // Avoid a fractional sliver adding a bitmap row at exact quarter turns.
    const rawC = Math.cos(f.angle), rawS = Math.sin(f.angle);
    const c = Math.abs(rawC) < 1e-10 ? 0 : rawC, s = Math.abs(rawS) < 1e-10 ? 0 : rawS;
    const bw = Math.abs(c) * f.width + Math.abs(s) * f.height;
    const bh = Math.abs(s) * f.width + Math.abs(c) * f.height;
    if (bw > MAX_DOC || bh > MAX_DOC || bw * bh > 32_000_000) {
      this.setNote('Transform exceeds the supported bitmap size. Reduce width or height.');
      ctx.requestOverlay(); return;
    }
    this.setNote('');
    const sx = f.width / o.canvas.width, sy = f.height / o.canvas.height;
    // Translation and uniform scale keep the original bitmap losslessly.
    if (Math.abs(f.angle % (Math.PI * 2)) < 1e-10 && Math.abs(sx - sy) < 1e-8) {
      l.canvas = o.canvas; l.mask = o.mask;
      l.x = f.cx - f.width / 2; l.y = f.cy - f.height / 2; l.scale = sx;
      l.kind = o.kind;
    } else {
      const left = Math.floor(f.cx - bw / 2), top = Math.floor(f.cy - bh / 2);
      const width = Math.ceil(f.cx + bw / 2) - left, height = Math.ceil(f.cy + bh / 2) - top;
      const render = (source: HTMLCanvasElement): HTMLCanvasElement => {
        const out = newCanvas(width, height), outCtx = ctx2d(out);
        outCtx.imageSmoothingQuality = 'high';
        outCtx.translate(f.cx - left, f.cy - top); outCtx.rotate(f.angle);
        outCtx.drawImage(source, -f.width / 2, -f.height / 2, f.width, f.height);
        return out;
      };
      l.canvas = render(o.canvas); l.mask = o.mask ? render(o.mask) : null;
      l.x = left; l.y = top; l.scale = 1;
      // A transformed paint bitmap must not be re-materialized to document size.
      l.kind = 'image';
    }
    this.changed = l.canvas !== o.canvas || l.x !== o.x || l.y !== o.y || l.scale !== o.scale;
    ctx.requestRender(true); ctx.requestOverlay();
  }

  private commit(ctx: ToolContext): void {
    const l = this.layer, o = this.original;
    if (!l || !o || this.note) { ctx.refreshOptions(); return; }
    if (this.changed && ctx.store.doc.layers.includes(l)) {
      const after = { ...l };
      restoreGeometry(l, o);
      ctx.history.push();
      Object.assign(l, after);
    }
    this.layer = null; this.original = null; this.frame = null; this.grab = null; this.changed = false;
    ctx.store.emit(); this.arm(ctx); ctx.requestRender(false); ctx.refreshOptions();
  }

  /** Resolve a valid pending transform before another edit changes its source. */
  commitPending(ctx: ToolContext): void {
    if (this.changed && !this.note) this.commit(ctx);
    else if (this.changed) this.onCancel(ctx);
  }

  onCancel(ctx: ToolContext): void {
    const wasChanged = this.changed;
    if (this.changed && this.layer && this.original && ctx.store.doc.layers.includes(this.layer)) restoreGeometry(this.layer, this.original);
    this.layer = null; this.original = null; this.frame = null; this.grab = null; this.changed = false; this.note = '';
    if (wasChanged) ctx.requestRender(false);
    ctx.requestOverlay();
  }

  onKey(e: KeyboardEvent, ctx: ToolContext): boolean {
    if (e.key === 'Enter') { this.commit(ctx); return true; }
    if (e.key === 'Escape') { this.onCancel(ctx); this.arm(ctx); ctx.refreshOptions(); return true; }
    return false;
  }
}

export const transformTool = new TransformTool();
