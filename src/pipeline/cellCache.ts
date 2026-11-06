import { registerMemoryCounter } from '../core/memory';
import { cellBudget } from '../core/budget';
import { inIdle } from '../core/idle';
import { intersect, intersects, rect, roundOut, union, type Rect } from '../core/rect';
import type { Codec } from './codecs';
import type { ParamValues } from '../core/types';
import { encodeCell, type CellSource } from './crunch';

export const CELL = 512;
/** `dirty`: what changed in the cell since the pixels `bitmap` was encoded from. */
interface Entry { bitmap: ImageBitmap; valid: boolean; used: number; area: Rect; dirty: Rect | null }
export class CellCache {
  private entries = new Map<number, Entry>();
  // Hard invalidation (settings, document, resolution): in-flight results are discarded.
  private generation = 0;
  // Soft invalidation per cell: an edit bumps the cell's version; a result encoded from an
  // older version is still shown (one encode behind) and the cell is redone — but not
  // where the cell changed since: there the clean composite shows through, or a moved
  // layer would stand in its old place inside every cell not yet redone.
  private versions = new Map<number, number>();
  /** Per cell, what changed since its running or next encode read the source. */
  private changedSince = new Map<number, Rect>();
  private completed = new Map<number, Rect>();
  private failed = new Set<number>();
  private key = '';
  private source: HTMLCanvasElement | CellSource | null = null;
  private codec: Codec | null = null;
  private values: ParamValues = {};
  private passes = 1;
  private visible: Rect = rect(0, 0, 1, 1);
  private running = false;
  private resolution = 1;
  private clock = 0;
  private cancelIdle: (() => void) | null = null;
  private active = true;
  setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    if (!active) { this.generation++; this.cancelIdle?.(); this.cancelIdle = null; }
    else void this.pump();
  }
  constructor(private onReady: () => void) {
    const weak = new WeakRef(this); registerMemoryCounter('crunch', () => weak.deref()?.bytes ?? 0);
  }
  purge(): void {
    this.generation++; this.cancelIdle?.(); this.cancelIdle = null;
    for (const e of this.entries.values()) e.bitmap.close(); this.entries.clear(); this.completed.clear(); this.failed.clear(); this.versions.clear(); this.changedSince.clear(); this.source = null; this.codec = null; this.key = '';
  }
  get bytes(): number { let bytes = 0; for (const e of this.entries.values()) bytes += e.bitmap.width * e.bitmap.height * 4; return bytes; }
  update(source: HTMLCanvasElement | CellSource, codec: Codec, values: ParamValues, passes: number, key: string, changed: Rect | null, visible: Rect, displayScale = 1): void {
    const nextKey = `${source.width}:${source.height}:${key}`;
    if (this.key !== nextKey) { this.purge(); this.key = nextKey; }
    else if (changed) {
      this.failed.clear();
      const affected = roundOut(changed, (codec.block ?? 16) * passes), cols = Math.ceil(source.width / CELL);
      for (let y = Math.max(0, Math.floor(affected.y / CELL)); y < Math.ceil((affected.y + affected.h) / CELL); y++)
        for (let x = Math.max(0, Math.floor(affected.x / CELL)); x < Math.min(cols, Math.ceil((affected.x + affected.w) / CELL)); x++) {
          const index = y * cols + x;
          this.versions.set(index, (this.versions.get(index) ?? 0) + 1);
          this.changedSince.set(index, union(this.changedSince.get(index) ?? null, intersect(affected, rect(x * CELL, y * CELL, CELL, CELL)))!);
        }
      for (const [index, area] of this.completed) if (intersects(area, affected)) this.completed.delete(index);
      for (const e of this.entries.values()) {
        const hit = intersect(e.area, affected);
        if (hit) { e.valid = false; e.dirty = union(e.dirty, hit); }
      }
    }
    const resolution = Math.min(1,2**Math.ceil(Math.log2(Math.max(.001,displayScale))));
    if (resolution !== this.resolution) { this.generation++; this.completed.clear(); for(const entry of this.entries.values())entry.valid=false; this.resolution=resolution; }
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
    if (!this.active || this.running || !this.source || !this.codec) return;
    const job = this.next(true) ?? (background ? this.next(false) : null);
    if (!job) {
      if (!background && this.next(false)) this.cancelIdle = inIdle(() => { this.cancelIdle = null; void this.pump(true); });
      return;
    }
    this.running = true; const generation = this.generation, version = this.versions.get(job.index) ?? 0;
    // The encode reads the source as it is now: only edits from here on are newer than it.
    this.changedSince.delete(job.index);
    try {
      let bitmap = await encodeCell(this.codec, this.values, this.source, this.passes, job.area, () => generation !== this.generation);
      if (!bitmap) return;
      if (generation !== this.generation) { bitmap.close(); return; }
      if(this.resolution<1){const reduced=await createImageBitmap(bitmap,{resizeWidth:Math.max(1,Math.ceil(job.area.w*this.resolution)),resizeHeight:Math.max(1,Math.ceil(job.area.h*this.resolution)),resizeQuality:'high'});bitmap.close();bitmap=reduced;if(generation!==this.generation){bitmap.close();return;}}
      this.entries.get(job.index)?.bitmap.close();
      const current = (this.versions.get(job.index) ?? 0) === version;
      this.entries.set(job.index, { bitmap, valid: current, used: ++this.clock, area: job.area, dirty: current ? null : this.changedSince.get(job.index) ?? null });
      if (current) this.completed.set(job.index, job.area);
      this.trim(); this.onReady();
    } catch { this.failed.add(job.index); /* Keep the clean fallback after a failed encode. */ }
    finally {
      this.running = false;
      if (!this.active) return;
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
    // Above 100% each JPEG pixel is shown whole and square, as the clean view shows it.
    const sharp = view.scale > 1;
    c.save(); c.setTransform(view.scale, 0, 0, view.scale, -view.rect.x * view.scale, -view.rect.y * view.scale); c.imageSmoothingEnabled = !sharp;
    c.clearRect(view.rect.x, view.rect.y, view.rect.w, view.rect.h);
    if ('drawView' in source) { c.restore(); source.drawView(c, view); c.save(); c.setTransform(view.scale, 0, 0, view.scale, -view.rect.x * view.scale, -view.rect.y * view.scale); c.imageSmoothingEnabled = !sharp; }
    else c.drawImage(source, 0, 0);
    for (const e of this.entries.values()) if (intersect(e.area, view.rect)) {
      if (e.dirty) {
        // The cell minus what changed since its encode (even-odd: the inner rect is a hole).
        c.save(); c.beginPath(); c.rect(e.area.x, e.area.y, e.area.w, e.area.h); c.rect(e.dirty.x, e.dirty.y, e.dirty.w, e.dirty.h); c.clip('evenodd');
        c.drawImage(e.bitmap, e.area.x, e.area.y, e.area.w, e.area.h); c.restore();
      } else c.drawImage(e.bitmap, e.area.x, e.area.y, e.area.w, e.area.h);
      e.used = ++this.clock;
    }
    c.restore();
  }
}
