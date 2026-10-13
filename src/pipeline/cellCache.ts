import { registerMemoryCounter } from '../core/memory';
import { cellBudget } from '../core/budget';
import { inIdle } from '../core/idle';
import { intersect, intersects, rect, roundOut, type Rect } from '../core/rect';
import type { Codec } from './codecs';
import type { ParamValues } from '../core/types';
import { encodeCell } from './crunch';

export const CELL = 512;
interface Entry { bitmap: ImageBitmap; valid: boolean; used: number; area: Rect }
export class CellCache {
  private entries = new Map<number, Entry>();
  private generation = 0;
  private completed = new Map<number, Rect>();
  private failed = new Set<number>();
  private key = '';
  private source: HTMLCanvasElement | null = null;
  private codec: Codec | null = null;
  private values: ParamValues = {};
  private passes = 1;
  private visible: Rect = rect(0, 0, 1, 1);
  private running = false;
  private clock = 0;
  private cancelIdle: (() => void) | null = null;
  constructor(private onReady: () => void) {
    const weak = new WeakRef(this); registerMemoryCounter('crunch', () => weak.deref()?.bytes ?? 0);
  }
  purge(): void {
    this.generation++; this.cancelIdle?.(); this.cancelIdle = null;
    for (const e of this.entries.values()) e.bitmap.close(); this.entries.clear(); this.completed.clear(); this.failed.clear(); this.source = null; this.codec = null; this.key = '';
  }
  get bytes(): number { let bytes = 0; for (const e of this.entries.values()) bytes += e.bitmap.width * e.bitmap.height * 4; return bytes; }
  update(source: HTMLCanvasElement, codec: Codec, values: ParamValues, passes: number, key: string, changed: Rect | null, visible: Rect): void {
    const nextKey = `${source.width}:${source.height}:${key}`;
    if (this.key !== nextKey) { this.purge(); this.key = nextKey; }
    else if (changed) {
      this.generation++; this.failed.clear();
      const affected = roundOut(changed, (codec.block ?? 16) * passes);
      for (const [index, area] of this.completed) if (intersects(area, affected)) this.completed.delete(index);
      for (const e of this.entries.values()) if (intersects(e.area, affected)) e.valid = false;
    }
    this.source = source; this.codec = codec; this.values = { ...values }; this.passes = passes; this.visible = visible;
    this.cancelIdle?.(); this.cancelIdle = null; void this.pump();
  }
  private next(visibleOnly: boolean): { index: number; area: Rect } | null {
    const source = this.source; if (!source) return null;
    const cols = Math.ceil(source.width / CELL), rows = Math.ceil(source.height / CELL);
    const x0 = visibleOnly ? Math.max(0, Math.floor(this.visible.x / CELL)) : 0;
    const y0 = visibleOnly ? Math.max(0, Math.floor(this.visible.y / CELL)) : 0;
    const x1 = visibleOnly ? Math.min(cols, Math.ceil((this.visible.x + this.visible.w) / CELL)) : cols;
    const y1 = visibleOnly ? Math.min(rows, Math.ceil((this.visible.y + this.visible.h) / CELL)) : rows;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const index = y * cols + x;
      if (this.failed.has(index) || this.entries.get(index)?.valid || (!visibleOnly && this.completed.has(index))) continue;
      const area = rect(x * CELL, y * CELL, Math.min(CELL, source.width - x * CELL), Math.min(CELL, source.height - y * CELL));
      if (visibleOnly && !intersects(area, this.visible)) continue;
      return { index, area };
    }
    return null;
  }
  private async pump(background = false): Promise<void> {
    if (this.running || !this.source || !this.codec) return;
    const job = this.next(true) ?? (background ? this.next(false) : null);
    if (!job) {
      if (!background && this.next(false)) this.cancelIdle = inIdle(() => { this.cancelIdle = null; void this.pump(true); });
      return;
    }
    this.running = true; const generation = this.generation;
    try {
      const bitmap = await encodeCell(this.codec, this.values, this.source, this.passes, job.area, () => generation !== this.generation);
      if (!bitmap) return;
      if (generation !== this.generation) { bitmap.close(); return; }
      this.entries.get(job.index)?.bitmap.close();
      this.entries.set(job.index, { bitmap, valid: true, used: ++this.clock, area: job.area });
      this.completed.set(job.index, job.area);
      this.trim(); this.onReady();
    } catch { this.failed.add(job.index); /* Keep the clean fallback after a failed encode. */ }
    finally {
      this.running = false;
      if (this.next(true)) void this.pump();
      else if (this.next(false)) this.cancelIdle = inIdle(() => { this.cancelIdle = null; void this.pump(true); });
    }
  }
  private trim(): void {
    let bytes = this.bytes;
    for (const [index, e] of [...this.entries].sort((a, b) => a[1].used - b[1].used)) {
      if (bytes <= cellBudget()) break;
      if (intersects(e.area, this.visible)) continue;
      bytes -= e.bitmap.width * e.bitmap.height * 4; e.bitmap.close(); this.entries.delete(index);
    }
  }
  draw(c: CanvasRenderingContext2D, view: { rect: Rect; scale: number }): void {
    const source = this.source; if (!source) return;
    c.save(); c.setTransform(view.scale, 0, 0, view.scale, -view.rect.x * view.scale, -view.rect.y * view.scale);
    c.clearRect(view.rect.x, view.rect.y, view.rect.w, view.rect.h);
    c.drawImage(source, 0, 0);
    for (const e of this.entries.values()) if (intersect(e.area, view.rect)) { c.drawImage(e.bitmap, e.area.x, e.area.y); e.used = ++this.clock; }
    c.restore();
  }
}
