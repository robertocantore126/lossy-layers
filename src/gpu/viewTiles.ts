import { memoryBudgetMb } from '../core/budget';
import { flag, flagNumber } from '../core/flags';
import { intersect, rect, roundOut, type Rect } from '../core/rect';
import type { Layer } from '../core/types';
import { styleIsActive } from '../effects/style';
import { styleReach } from '../effects/render';
import { Arena, viewOf } from './arena';
import { createTexture, destroyTexture } from './resources';

export const VIEW_TILE = 256;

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
}

const PRESENT_WGSL = `
struct PresentParams {
  origin: vec2f,
  scale: f32,
  step: f32,
  cols: u32,
  rows: u32,
  baseTx: i32,
  baseTy: i32,
  nearest: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}
@group(0) @binding(0) var pool: texture_2d_array<f32>;
@group(0) @binding(1) var sampLin: sampler;
@group(0) @binding(2) var sampNear: sampler;
@group(0) @binding(3) var<storage, read> slots: array<i32>;
@group(0) @binding(4) var<uniform> u: PresentParams;

@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let docPos = u.origin + pos.xy / u.scale;
  let stepPos = docPos * u.step;
  let tx = i32(floor(stepPos.x / 256.0));
  let ty = i32(floor(stepPos.y / 256.0));
  let lx = tx - u.baseTx;
  let ly = ty - u.baseTy;
  if (lx < 0 || ly < 0 || u32(lx) >= u.cols || u32(ly) >= u.rows) { return vec4f(0.0); }
  let slot = slots[u32(ly) * u.cols + u32(lx)];
  if (slot < 0) { return vec4f(0.0); }
  let uv = fract(stepPos / 256.0);
  if (u.nearest != 0u) {
    return textureSampleLevel(pool, sampNear, uv, slot, 0.0);
  }
  return textureSampleLevel(pool, sampLin, uv, slot, 0.0);
}
`;

/**
 * Pool of finished, flattened 256×256 px document-aligned view tiles (Part 7).
 *
 * Keeps up to 512 MB (capped at 1/4 of GPU budget) of view tiles across
 * power-of-two zoom steps, plus up to 2 recent undo state snapshots (128 MB).
 */
export class ViewTilePool {
  readonly capacity: number;
  private texture: GPUTexture | null = null;
  private allocated = 0;
  private entries = new Map<string, ViewTileEntry>();
  private freeSlots: number[] = [];
  private nextSlot = 0;
  private pinned = new Set<string>();
  private clock = 0;
  editSerial = 1;
  private pipeline: GPURenderPipeline | null = null;
  private sampLin: GPUSampler | null = null;
  private sampNear: GPUSampler | null = null;
  /** Last two undo states' visible tile snapshots (fingerprint -> tile map). */
  private undoSnapshots: { fingerprint: string; slots: Map<string, { step: number; tx: number; ty: number; texture: GPUTexture }>; bytes: number }[] = [];

  constructor(private device: GPUDevice, private format: GPUTextureFormat) {
    const gpuMb = flagNumber('gpuMemMb', 0) || memoryBudgetMb() * 0.75;
    const budgetBytes = Math.min(512 * 1048576, Math.floor(gpuMb * 1048576 * 0.25));
    const tileBytes = VIEW_TILE * VIEW_TILE * 4;
    this.capacity = Math.max(16, Math.min(device.limits.maxTextureArrayLayers, Math.floor(budgetBytes / tileBytes)));
  }

  get bytes(): number {
    let n = this.allocated * VIEW_TILE * VIEW_TILE * 4;
    for (const s of this.undoSnapshots) n += s.bytes;
    return n;
  }

  get count(): number {
    return this.entries.size;
  }

  private key(step: number, tx: number, ty: number): string {
    return `${step}:${tx}:${ty}`;
  }

  /** Pre-grow the pool before recording encoder commands so `storeTile` never destroys a referenced texture mid-encoder. */
  reserve(additional: number): void {
    this.ensureCapacity(this.entries.size + additional);
  }

  private ensureCapacity(want: number): void {
    const target = Math.min(this.capacity, Math.max(16, want));
    if (this.texture && target <= this.allocated) return;
    const nextAlloc = Math.min(this.capacity, Math.max(target, this.allocated * 2 || 32));
    const next = createTexture(this.device, {
      size: [VIEW_TILE, VIEW_TILE, nextAlloc],
      format: this.format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    if (this.texture) {
      const enc = this.device.createCommandEncoder();
      enc.copyTextureToTexture({ texture: this.texture }, { texture: next }, [VIEW_TILE, VIEW_TILE, this.allocated]);
      this.device.queue.submit([enc.finish()]);
      const old = this.texture;
      // Defer destruction until queued GPU work referencing `old` has been submitted.
      void this.device.queue.onSubmittedWorkDone().then(() => destroyTexture(old));
    }
    this.texture = next;
    this.allocated = nextAlloc;
  }

  private allocSlot(): number {
    if (this.freeSlots.length) return this.freeSlots.pop()!;
    if (this.nextSlot < this.allocated) return this.nextSlot++;
    if (this.allocated < this.capacity) {
      this.ensureCapacity(this.allocated + 32);
      if (this.nextSlot < this.allocated) return this.nextSlot++;
    }
    // Evict oldest unpinned entry
    let victim: ViewTileEntry | null = null;
    for (const e of this.entries.values()) {
      if (this.pinned.has(e.key)) continue;
      if (!victim || e.used < victim.used) victim = e;
    }
    if (!victim) return 0;
    this.entries.delete(victim.key);
    return victim.slot;
  }

  pinVisible(step: number, viewRect: Rect): void {
    this.pinned.clear();
    const tx0 = Math.floor((viewRect.x * step) / VIEW_TILE);
    const ty0 = Math.floor((viewRect.y * step) / VIEW_TILE);
    const tx1 = Math.ceil(((viewRect.x + viewRect.w) * step) / VIEW_TILE);
    const ty1 = Math.ceil(((viewRect.y + viewRect.h) * step) / VIEW_TILE);
    for (let ty = ty0; ty < ty1; ty++) {
      for (let tx = tx0; tx < tx1; tx++) {
        this.pinned.add(this.key(step, tx, ty));
      }
    }
  }

  get(step: number, tx: number, ty: number): ViewTileEntry | undefined {
    const e = this.entries.get(this.key(step, tx, ty));
    if (e) e.used = ++this.clock;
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
    this.ensureCapacity(this.entries.size + 1);
    const k = this.key(step, tx, ty);
    let entry = this.entries.get(k);
    if (!entry) {
      const slot = this.allocSlot();
      entry = { key: k, step, tx, ty, slot, editSerial: this.editSerial, dirty: false, used: ++this.clock };
      this.entries.set(k, entry);
    } else {
      entry.editSerial = this.editSerial;
      entry.dirty = false;
      entry.used = ++this.clock;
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
    const tx0 = Math.floor((viewRect.x * step) / VIEW_TILE);
    const ty0 = Math.floor((viewRect.y * step) / VIEW_TILE);
    const tx1 = Math.ceil(((viewRect.x + viewRect.w) * step) / VIEW_TILE);
    const ty1 = Math.ceil(((viewRect.y + viewRect.h) * step) / VIEW_TILE);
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
    const tx0 = Math.floor((viewRect.x * step) / VIEW_TILE);
    const ty0 = Math.floor((viewRect.y * step) / VIEW_TILE);
    const tx1 = Math.ceil(((viewRect.x + viewRect.w) * step) / VIEW_TILE);
    const ty1 = Math.ceil(((viewRect.y + viewRect.h) * step) / VIEW_TILE);
    const out: { tx: number; ty: number }[] = [];
    for (let ty = ty0; ty < ty1; ty++) {
      for (let tx = tx0; tx < tx1; tx++) {
        const e = this.entries.get(this.key(step, tx, ty));
        if (!e || e.dirty) out.push({ tx, ty });
      }
    }
    return out;
  }

  /** Save visible clean tiles for `fingerprint` into the 2-state undo snapshot cache (Part 7.13, <= 128 MB). */
  saveUndoSnapshot(encoder: GPUCommandEncoder, fingerprint: string, step: number, viewRect: Rect): void {
    if (!this.texture || !fingerprint) return;
    if (this.undoSnapshots.some(s => s.fingerprint === fingerprint)) return;
    const tx0 = Math.floor((viewRect.x * step) / VIEW_TILE);
    const ty0 = Math.floor((viewRect.y * step) / VIEW_TILE);
    const tx1 = Math.ceil(((viewRect.x + viewRect.w) * step) / VIEW_TILE);
    const ty1 = Math.ceil(((viewRect.y + viewRect.h) * step) / VIEW_TILE);
    const count = Math.max(0, tx1 - tx0) * Math.max(0, ty1 - ty0);
    const tileBytes = VIEW_TILE * VIEW_TILE * 4;
    if (count === 0 || count * tileBytes > 64 * 1048576) return;
    const slots = new Map<string, { step: number; tx: number; ty: number; texture: GPUTexture }>();
    for (let ty = ty0; ty < ty1; ty++) {
      for (let tx = tx0; tx < tx1; tx++) {
        const k = this.key(step, tx, ty);
        const e = this.entries.get(k);
        if (!e || e.dirty) continue;
        const tex = createTexture(this.device, {
          size: [VIEW_TILE, VIEW_TILE],
          format: this.format,
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
        });
        encoder.copyTextureToTexture(
          { texture: this.texture, origin: [0, 0, e.slot] },
          { texture: tex },
          [VIEW_TILE, VIEW_TILE, 1],
        );
        slots.set(k, { step, tx, ty, texture: tex });
      }
    }
    if (!slots.size) return;
    const bytes = slots.size * tileBytes;
    this.undoSnapshots.push({ fingerprint, slots, bytes });
    while (this.undoSnapshots.length > 2 || this.undoSnapshots.reduce((n, s) => n + s.bytes, 0) > 128 * 1048576) {
      const old = this.undoSnapshots.shift()!;
      for (const t of old.slots.values()) destroyTexture(t.texture);
    }
  }

  /** Restore a saved undo snapshot into the live view-tile pool. */
  restoreUndoSnapshot(encoder: GPUCommandEncoder, fingerprint: string): boolean {
    const idx = this.undoSnapshots.findIndex(s => s.fingerprint === fingerprint);
    if (idx < 0) return false;
    const snap = this.undoSnapshots[idx]!;
    this.ensureCapacity(this.entries.size + snap.slots.size);
    if (!this.texture) return false;
    for (const [k, item] of snap.slots) {
      let entry = this.entries.get(k);
      if (!entry) {
        const slot = this.allocSlot();
        entry = { key: k, step: item.step, tx: item.tx, ty: item.ty, slot, editSerial: this.editSerial, dirty: false, used: ++this.clock };
        this.entries.set(k, entry);
      } else {
        entry.editSerial = this.editSerial;
        entry.dirty = false;
        entry.used = ++this.clock;
      }
      encoder.copyTextureToTexture(
        { texture: item.texture },
        { texture: this.texture, origin: [0, 0, entry.slot] },
        [VIEW_TILE, VIEW_TILE, 1],
      );
    }
    return true;
  }

  /** Present visible tiles in ONE drawing pass onto `target` at the real view scale. */
  present(encoder: GPUCommandEncoder, arena: Arena, target: GPUTexture, view: { rect: Rect; scale: number }, step: number): void {
    if (!this.texture) return;
    if (!this.pipeline) {
      const module = this.device.createShaderModule({ code: PRESENT_WGSL });
      this.pipeline = this.device.createRenderPipeline({
        layout: 'auto',
        vertex: { module, entryPoint: 'vertex' },
        fragment: { module, entryPoint: 'fragment', targets: [{ format: target.format }] },
      });
      this.sampLin = this.device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
      this.sampNear = this.device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' });
    }
    const tx0 = Math.floor((view.rect.x * step) / VIEW_TILE);
    const ty0 = Math.floor((view.rect.y * step) / VIEW_TILE);
    const tx1 = Math.ceil(((view.rect.x + view.rect.w) * step) / VIEW_TILE);
    const ty1 = Math.ceil(((view.rect.y + view.rect.h) * step) / VIEW_TILE);
    const cols = Math.max(1, tx1 - tx0);
    const rows = Math.max(1, ty1 - ty0);
    const slots = new Int32Array(cols * rows);
    for (let ly = 0; ly < rows; ly++) {
      for (let lx = 0; lx < cols; lx++) {
        const e = this.get(step, tx0 + lx, ty0 + ly);
        slots[ly * cols + lx] = e ? e.slot : -1;
      }
    }
    const ubuf = new ArrayBuffer(48);
    new Float32Array(ubuf).set([view.rect.x, view.rect.y, view.scale, step]);
    const u32 = new Uint32Array(ubuf);
    const i32 = new Int32Array(ubuf);
    u32[4] = cols; u32[5] = rows;
    i32[6] = tx0; i32[7] = ty0;
    u32[8] = view.scale > 1 && flag('pixelZoom') ? 1 : 0;

    const bg = this.device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.texture.createView({ dimension: '2d-array' }) },
        { binding: 1, resource: this.sampLin! },
        { binding: 2, resource: this.sampNear! },
        { binding: 3, resource: arena.alloc(slots) },
        { binding: 4, resource: arena.alloc(new Uint8Array(ubuf)) },
      ],
    });
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(target), loadOp: 'clear', storeOp: 'store' }] });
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
        this.entries.delete(k);
        this.freeSlots.push(e.slot);
        freed += VIEW_TILE * VIEW_TILE * 4;
      }
    }
    return freed;
  }

  clear(): void {
    this.entries.clear();
    this.freeSlots = [];
    this.nextSlot = 0;
    this.pinned.clear();
    for (const s of this.undoSnapshots) for (const t of s.slots.values()) destroyTexture(t.texture);
    this.undoSnapshots = [];
  }

  destroy(): void {
    this.clear();
    destroyTexture(this.texture);
    this.texture = null;
    this.allocated = 0;
    this.pipeline = null;
  }
}
