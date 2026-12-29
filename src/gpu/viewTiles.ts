import { memoryBudgetMb } from '../core/budget';
import { flagNumber } from '../core/flags';
import { intersect, rect, roundOut, type Rect } from '../core/rect';
import type { Layer } from '../core/types';
import { styleIsActive } from '../effects/style';
import { styleReach } from '../effects/render';
import { Arena, viewOf } from './arena';
import { createTexture, destroyTexture } from './resources';

export const VIEW_TILE = 256;
/** The pieces a view covers, from its origin and size in view pixels. */
const first = (at: number): number => Math.floor(Math.floor(at) / VIEW_TILE);
const end = (at: number, size: number): number => Math.ceil((Math.ceil(at) + Math.ceil(size) + 1) / VIEW_TILE);

/** The document area of every piece this view touches: what a kept piece must be drawn from. */
export function pieceArea(view: { rect: Rect; scale: number }): Rect {
  const s = view.scale, r = view.rect, x0 = first(r.x * s), y0 = first(r.y * s);
  return rect(x0 * VIEW_TILE / s, y0 * VIEW_TILE / s, (end(r.x * s, r.w * s) - x0) * VIEW_TILE / s, (end(r.y * s, r.h * s) - y0) * VIEW_TILE / s);
}

/**
 * Per-256px-document-cell bitset index of which layers reach each cell (Part 7.12).
 *
 * Also tracks per-layer effect reach (Part 7.14) and supports O(1) point queries
 * for `layerAt` (Part 8.5).
 */
export class CellLayerIndex {
  cols = 0;
  rows = 0;
  layerCount = 0;
  private wordsPerCell = 0;
  private cells = new Map<number, Uint32Array>();
  private unbounded = new Uint32Array(0);
  private reaches: Float32Array = new Float32Array(0);
  private boundsByIndex: (Rect | null)[] = [];

  rebuild(layers: readonly Layer[], docW: number, docH: number, boundsOf: (l: Layer) => Rect | null): void {
    this.cols = Math.max(1, Math.ceil(docW / VIEW_TILE));
    this.rows = Math.max(1, Math.ceil(docH / VIEW_TILE));
    this.layerCount = layers.length;
    this.wordsPerCell = Math.max(1, Math.ceil(layers.length / 32));
    this.cells.clear();
    this.unbounded = new Uint32Array(this.wordsPerCell);
    this.reaches = new Float32Array(layers.length);
    this.boundsByIndex = new Array(layers.length).fill(null);

    for (let i = 0; i < layers.length; i++) {
      const l = layers[i]!;
      const reach = styleIsActive(l.styles) ? styleReach(l.styles) : 0;
      this.reaches[i] = reach;
      const b = boundsOf(l);
      const isUnbounded = !b || l.kind === 'adjustment' || (l.maskSurface && l.maskSurface.fill >>> 24 !== 0);
      if (isUnbounded) {
        this.unbounded[i >>> 5]! |= 1 << (i & 31);
        continue;
      }
      const grown = reach > 0 ? roundOut(b, reach) : b;
      this.boundsByIndex[i] = grown;
      this.setBits(i, grown, true);
    }
  }

  /** Update a single layer's cell bits after a move/edit without rebuilding the whole index. */
  updateLayer(index: number, newBounds: Rect | null, reach = 0): void {
    if (index < 0 || index >= this.layerCount) return;
    const old = this.boundsByIndex[index];
    if (old) this.setBits(index, old, false);
    this.unbounded[index >>> 5]! &= ~(1 << (index & 31));
    this.reaches[index] = reach;
    if (!newBounds) {
      this.boundsByIndex[index] = null;
      this.unbounded[index >>> 5]! |= 1 << (index & 31);
      return;
    }
    const grown = reach > 0 ? roundOut(newBounds, reach) : newBounds;
    this.boundsByIndex[index] = grown;
    this.setBits(index, grown, true);
  }

  private setBits(layerIdx: number, r: Rect, on: boolean): void {
    const c0 = Math.max(0, Math.floor(r.x / VIEW_TILE));
    const r0 = Math.max(0, Math.floor(r.y / VIEW_TILE));
    const c1 = Math.min(this.cols, Math.ceil((r.x + r.w) / VIEW_TILE));
    const r1 = Math.min(this.rows, Math.ceil((r.y + r.h) / VIEW_TILE));
    const word = layerIdx >>> 5;
    const bit = 1 << (layerIdx & 31);
    for (let cy = r0; cy < r1; cy++) {
      for (let cx = c0; cx < c1; cx++) {
        const key = cy * this.cols + cx;
        let arr = this.cells.get(key);
        if (on) {
          if (!arr) this.cells.set(key, arr = new Uint32Array(this.wordsPerCell));
          arr[word]! |= bit;
        } else if (arr) {
          arr[word]! &= ~bit;
        }
      }
    }
  }

  /** Return sorted layer indices touching `docRect`, plus the widest effect reach among them. */
  queryRect(docRect: Rect): { indices: number[]; maxReach: number } {
    const c0 = Math.max(0, Math.floor(docRect.x / VIEW_TILE));
    const r0 = Math.max(0, Math.floor(docRect.y / VIEW_TILE));
    const c1 = Math.min(this.cols, Math.ceil((docRect.x + docRect.w) / VIEW_TILE));
    const r1 = Math.min(this.rows, Math.ceil((docRect.y + docRect.h) / VIEW_TILE));
    const acc = new Uint32Array(this.unbounded);
    for (let cy = r0; cy < r1; cy++) {
      for (let cx = c0; cx < c1; cx++) {
        const cell = this.cells.get(cy * this.cols + cx);
        if (!cell) continue;
        for (let w = 0; w < this.wordsPerCell; w++) acc[w]! |= cell[w]!;
      }
    }
    const indices: number[] = [];
    let maxReach = 0;
    for (let w = 0; w < this.wordsPerCell; w++) {
      let bits = acc[w]!;
      while (bits !== 0) {
        const lsb = bits & -bits;
        const idx = (w << 5) + (31 - Math.clz32(lsb));
        if (idx < this.layerCount) {
          indices.push(idx);
          const r = this.reaches[idx]!;
          if (r > maxReach) maxReach = r;
        }
        bits ^= lsb;
      }
    }
    return { indices, maxReach };
  }

  /** Layer indices touching a single document point `(x, y)` from top down (Part 8.5). */
  queryPointTopDown(x: number, y: number): number[] {
    const cx = Math.floor(x / VIEW_TILE), cy = Math.floor(y / VIEW_TILE);
    const cell = cx >= 0 && cy >= 0 && cx < this.cols && cy < this.rows ? this.cells.get(cy * this.cols + cx) : undefined;
    const out: number[] = [];
    for (let w = this.wordsPerCell - 1; w >= 0; w--) {
      let bits = (this.unbounded[w] ?? 0) | (cell?.[w] ?? 0);
      while (bits !== 0) {
        const msb = 31 - Math.clz32(bits);
        const idx = (w << 5) + msb;
        if (idx < this.layerCount) out.push(idx);
        bits ^= 1 << msb;
      }
    }
    return out;
  }

  clear(): void {
    this.cells.clear();
    this.layerCount = 0;
    this.unbounded = new Uint32Array(0);
    this.reaches = new Float32Array(0);
    this.boundsByIndex = [];
  }
}

export interface ViewTileEntry {
  key: string;
  step: number;
  tx: number;
  ty: number;
  slot: number;
  editSerial: number;
  dirty: boolean;
  used: number;
  prev: ViewTileEntry | null;
  next: ViewTileEntry | null;
}

const PRESENT_WGSL = `
struct PresentParams { origin: vec2f, base: vec2i, size: vec2i, pad: vec2i }
@group(0) @binding(0) var pool: texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read> slots: array<i32>;
@group(0) @binding(2) var<uniform> u: PresentParams;
@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}
fn fetchTile(p: vec2i) -> vec4f {
  let cell = vec2i(floor(vec2f(p) / 256.0));
  let at = cell - u.base;
  if (any(at < vec2i(0)) || any(at >= u.size)) { return vec4f(0.0); }
  let slot = slots[at.y * u.size.x + at.x];
  if (slot < 0) { return vec4f(0.0); }
  return textureLoad(pool, p - cell * 256, slot, 0);
}
fn hasTile(p: vec2i) -> bool {
  let cell = vec2i(floor(vec2f(p) / 256.0));
  let at = cell - u.base;
  if (any(at < vec2i(0)) || any(at >= u.size)) { return false; }
  return slots[at.y * u.size.x + at.x] >= 0;
}
// Supports both exact integer-aligned views (1:1 textureLoad) and arbitrary fractional pan offsets (bilinear).
@fragment fn fragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let pf = u.origin + floor(pos.xy);
  let p0 = vec2i(floor(pf));
  let f = pf - vec2f(p0);
  if (u.pad.x != 0 && !hasTile(p0)) { discard; }
  if (f.x < 1e-3 && f.y < 1e-3) {
    return fetchTile(p0);
  }
  let c00 = fetchTile(p0);
  let c10 = fetchTile(p0 + vec2i(1, 0));
  let c01 = fetchTile(p0 + vec2i(0, 1));
  let c11 = fetchTile(p0 + vec2i(1, 1));
  return mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
}
`;

/**
 * Finished 256×256 px pieces of the flattened view, on a grid that starts at
 * the document's corner, per zoom (`step` is the view's scale): a pan at the
 * same zoom only draws the pieces that come in. At most 512 MB, and a quarter
 * of the GPU budget.
 */
export class ViewTilePool {
  readonly capacity: number;
  private texture: GPUTexture | null = null;
  private allocated = 0;
  private entries = new Map<string, ViewTileEntry>();
  /** O(1) intrusive doubly-linked LRU list (head = oldest, tail = newest). */
  private lruHead: ViewTileEntry | null = null;
  private lruTail: ViewTileEntry | null = null;
  private freeSlots: number[] = [];
  private nextSlot = 0;
  private pinned = new Set<string>();
  private clock = 0;
  editSerial = 1;
  private pipeline: GPURenderPipeline | null = null;
  constructor(private device: GPUDevice, private format: GPUTextureFormat) {
    const gpuMb = flagNumber('gpuMemMb', 0) || memoryBudgetMb() * 0.75;
    const budgetBytes = Math.min(512 * 1048576, Math.floor(gpuMb * 1048576 * 0.25));
    const tileBytes = VIEW_TILE * VIEW_TILE * 4;
    this.capacity = Math.max(16, Math.min(device.limits.maxTextureArrayLayers, Math.floor(budgetBytes / tileBytes)));
  }

  get bytes(): number {
    return this.allocated * VIEW_TILE * VIEW_TILE * 4;
  }

  get count(): number {
    return this.entries.size;
  }

  private key(step: number, tx: number, ty: number): string {
    return `${step}:${tx}:${ty}`;
  }

  /** Deferred texture retirement while recording into an unsubmitted command encoder. */
  retire: ((t: GPUTexture) => void) | null = null;

  /** Pre-grow the pool before recording encoder commands so `storeTile` never destroys a referenced texture mid-encoder. */
  reserve(additional: number): void {
    this.ensureCapacity(this.entries.size + additional);
  }

  private ensureCapacity(want: number, encoder?: GPUCommandEncoder): void {
    const target = Math.min(this.capacity, Math.max(16, want));
    if (this.texture && target <= this.allocated) return;
    const nextAlloc = Math.min(this.capacity, Math.max(target, this.allocated * 2 || 32));
    const next = createTexture(this.device, {
      size: [VIEW_TILE, VIEW_TILE, nextAlloc],
      format: this.format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    if (this.texture) {
      if (encoder) {
        encoder.copyTextureToTexture({ texture: this.texture }, { texture: next }, [VIEW_TILE, VIEW_TILE, this.allocated]);
      } else {
        const enc = this.device.createCommandEncoder();
        enc.copyTextureToTexture({ texture: this.texture }, { texture: next }, [VIEW_TILE, VIEW_TILE, this.allocated]);
        this.device.queue.submit([enc.finish()]);
      }
      const old = this.texture;
      if (encoder && this.retire) {
        this.retire(old);
      } else {
        // Defer destruction until queued GPU work referencing `old` has been submitted.
        void this.device.queue.onSubmittedWorkDone().then(() => destroyTexture(old));
      }
    }
    this.texture = next;
    this.allocated = nextAlloc;
  }

  private lruAppend(e: ViewTileEntry): void {
    e.prev = this.lruTail;
    e.next = null;
    if (this.lruTail) this.lruTail.next = e; else this.lruHead = e;
    this.lruTail = e;
  }

  private lruTouch(e: ViewTileEntry): void {
    e.used = ++this.clock;
    if (this.lruTail === e) return;
    if (e.prev) e.prev.next = e.next; else this.lruHead = e.next;
    if (e.next) e.next.prev = e.prev;
    e.prev = this.lruTail;
    e.next = null;
    if (this.lruTail) this.lruTail.next = e; else this.lruHead = e;
    this.lruTail = e;
  }

  private lruRemove(e: ViewTileEntry): void {
    if (e.prev) e.prev.next = e.next; else this.lruHead = e.next;
    if (e.next) e.next.prev = e.prev; else this.lruTail = e.prev;
    e.prev = null;
    e.next = null;
  }

  private allocSlot(encoder?: GPUCommandEncoder): number {
    if (this.freeSlots.length) return this.freeSlots.pop()!;
    if (this.nextSlot < this.allocated) return this.nextSlot++;
    if (this.allocated < this.capacity) {
      this.ensureCapacity(this.allocated + 32, encoder);
      if (this.nextSlot < this.allocated) return this.nextSlot++;
    }
    // Evict oldest unpinned entry in O(1) amortized via intrusive LRU list.
    for (let cur = this.lruHead; cur; cur = cur.next) {
      if (this.pinned.has(cur.key)) continue;
      this.lruRemove(cur);
      this.entries.delete(cur.key);
      return cur.slot;
    }
    throw new Error('Every view tile is in use');
  }

  /** Keep the pieces of this view; false when they do not all fit in the pool. */
  pinVisible(step: number, viewRect: Rect): boolean {
    this.pinned.clear();
    const tx0 = first(viewRect.x * step);
    const ty0 = first(viewRect.y * step);
    const tx1 = end(viewRect.x * step, viewRect.w * step);
    const ty1 = end(viewRect.y * step, viewRect.h * step);
    for (let ty = ty0; ty < ty1; ty++) {
      for (let tx = tx0; tx < tx1; tx++) {
        this.pinned.add(this.key(step, tx, ty));
      }
    }
    return this.pinned.size <= this.capacity;
  }

  get(step: number, tx: number, ty: number): ViewTileEntry | undefined {
    const e = this.entries.get(this.key(step, tx, ty));
    if (e) this.lruTouch(e);
    return e;
  }

  /** Mark intersecting tiles across ALL zoom levels dirty (keep old pixels until redrawn). */
  damage(docArea: Rect | 'all'): void {
    this.editSerial++;
    if (docArea === 'all') {
      for (const e of this.entries.values()) e.dirty = true;
      return;
    }
    for (const e of this.entries.values()) {
      const tileDoc = rect((e.tx * VIEW_TILE) / e.step, (e.ty * VIEW_TILE) / e.step, VIEW_TILE / e.step, VIEW_TILE / e.step);
      if (intersect(tileDoc, docArea)) e.dirty = true;
    }
  }

  /** Copy a rendered 256×256 tile region into the pool. */
  storeTile(encoder: GPUCommandEncoder, step: number, tx: number, ty: number, src: GPUTexture, srcX: number, srcY: number): ViewTileEntry {
    this.ensureCapacity(this.entries.size + 1, encoder);
    const k = this.key(step, tx, ty);
    let entry = this.entries.get(k);
    if (!entry) {
      const slot = this.allocSlot(encoder);
      entry = { key: k, step, tx, ty, slot, editSerial: this.editSerial, dirty: false, used: ++this.clock, prev: null, next: null };
      this.entries.set(k, entry);
      this.lruAppend(entry);
    } else {
      entry.editSerial = this.editSerial;
      entry.dirty = false;
      this.lruTouch(entry);
    }
    const cw = Math.min(VIEW_TILE, src.width - srcX);
    const ch = Math.min(VIEW_TILE, src.height - srcY);
    if (cw > 0 && ch > 0 && this.texture) {
      encoder.copyTextureToTexture(
        { texture: src, origin: [srcX, srcY, 0] },
        { texture: this.texture, origin: [0, 0, entry.slot] },
        [cw, ch, 1],
      );
    }
    return entry;
  }

  /** True if every visible tile at `step` is present and clean. */
  covers(step: number, viewRect: Rect): boolean {
    if (!this.texture) return false;
    const tx0 = first(viewRect.x * step);
    const ty0 = first(viewRect.y * step);
    const tx1 = end(viewRect.x * step, viewRect.w * step);
    const ty1 = end(viewRect.y * step, viewRect.h * step);
    for (let ty = ty0; ty < ty1; ty++) {
      for (let tx = tx0; tx < tx1; tx++) {
        const e = this.entries.get(this.key(step, tx, ty));
        if (!e || e.dirty) return false;
      }
    }
    return true;
  }

  /** Return all visible `(tx, ty)` pieces at `step` that are missing or dirty. */
  missingVisible(step: number, viewRect: Rect): { tx: number; ty: number }[] {
    const tx0 = first(viewRect.x * step);
    const ty0 = first(viewRect.y * step);
    const tx1 = end(viewRect.x * step, viewRect.w * step);
    const ty1 = end(viewRect.y * step, viewRect.h * step);
    const out: { tx: number; ty: number }[] = [];
    for (let ty = ty0; ty < ty1; ty++) {
      for (let tx = tx0; tx < tx1; tx++) {
        const e = this.entries.get(this.key(step, tx, ty));
        if (!e || e.dirty) out.push({ tx, ty });
      }
    }
    return out;
  }

  /** Mark these pieces to be drawn again. */
  touch(step: number, tiles: readonly { tx: number; ty: number }[]): void {
    for (const t of tiles) { const e = this.entries.get(this.key(step, t.tx, t.ty)); if (e) e.dirty = true; }
  }

  /** Present visible tiles in one pass onto `target`. When `preserveMissing` is true, unbuilt tiles are discarded so previous pixels stay visible during progressive settling (3.2). */
  present(encoder: GPUCommandEncoder, arena: Arena, target: GPUTexture, view: { rect: Rect; scale: number }, preserveMissing = false): void {
    if (!this.texture) return;
    const step = view.scale;
    if (!this.pipeline) {
      const module = this.device.createShaderModule({ code: PRESENT_WGSL });
      this.pipeline = this.device.createRenderPipeline({
        layout: 'auto',
        vertex: { module, entryPoint: 'vertex' },
        fragment: { module, entryPoint: 'fragment', targets: [{ format: target.format }] },
      });
    }
    const tx0 = first(view.rect.x * step);
    const ty0 = first(view.rect.y * step);
    const tx1 = end(view.rect.x * step, view.rect.w * step);
    const ty1 = end(view.rect.y * step, view.rect.h * step);
    const cols = Math.max(1, tx1 - tx0);
    const rows = Math.max(1, ty1 - ty0);
    const slots = new Int32Array(cols * rows);
    for (let ly = 0; ly < rows; ly++) {
      for (let lx = 0; lx < cols; lx++) {
        const e = this.get(step, tx0 + lx, ty0 + ly);
        slots[ly * cols + lx] = e ? e.slot : -1;
      }
    }
    const paramBuf = new ArrayBuffer(32);
    const pf = new Float32Array(paramBuf), pi = new Int32Array(paramBuf);
    pf[0] = view.rect.x * step; pf[1] = view.rect.y * step;
    pi[2] = tx0; pi[3] = ty0; pi[4] = cols; pi[5] = rows; pi[6] = preserveMissing ? 1 : 0; pi[7] = 0;
    const bg = this.device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.texture.createView({ dimension: '2d-array' }) },
        { binding: 1, resource: arena.alloc(slots) },
        { binding: 2, resource: arena.alloc(new Uint8Array(paramBuf)) },
      ],
    });
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(target), loadOp: preserveMissing ? 'load' : 'clear', storeOp: 'store' }] });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  /** Evict non-visible zoom level pieces under memory pressure (Part 10). */
  evictOtherLevels(keepStep: number): number {
    let freed = 0;
    for (const [k, e] of this.entries) {
      if (e.step !== keepStep && !this.pinned.has(k)) {
        this.lruRemove(e);
        this.entries.delete(k);
        this.freeSlots.push(e.slot);
        freed += VIEW_TILE * VIEW_TILE * 4;
      }
    }
    return freed;
  }

  clear(): void {
    this.entries.clear();
    this.lruHead = null;
    this.lruTail = null;
    this.freeSlots = [];
    this.nextSlot = 0;
    this.pinned.clear();
  }

  destroy(): void {
    this.clear();
    destroyTexture(this.texture);
    this.texture = null;
    this.allocated = 0;
    this.pipeline = null;
  }
}
