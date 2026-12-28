import { gpuBudgetShare, memoryBudgetMb } from '../core/budget';
import { intersect, rect, type Rect } from '../core/rect';
import { Arena, viewOf } from './arena';
import { createTexture, destroyTexture } from './resources';

/**
 * Shared 256×256 tile pool for large cached groups (1.4).
 *
 * Instead of allocating one 72 MB texture for a 3779×2378 group when only
 * 25% of it is visible, large unstyled groups are cached as 256px tiles in
 * one `texture_2d_array`. Only visible tiles are rendered, kept, and evicted
 * (O(1) doubly-linked LRU), and local edits only dirty the tiles they touch.
 */

export const GROUP_TILE = 256;

interface GroupTileEntry {
  key: string;
  layerId: number;
  step: number;
  tx: number;
  ty: number;
  slot: number;
  version: string;
  dirty: boolean;
  prev: GroupTileEntry | null;
  next: GroupTileEntry | null;
}

const PRESENT_GROUP_WGSL = `
struct GroupTileParams {
  bounds: vec4f,    // (x0, y0, x1, y1) in target pixels
  origin: vec2f,    // grid.x, grid.y
  vs: f32,          // grid.scale
  alpha: f32,
  step: f32,        // group cache resolution step
  hwMode: u32,      // 0=normal, 1=screen, 2=multiply
  snap: u32,
  pad0: u32,
  targetSize: vec2f,
  base: vec2i,      // (tx0, ty0)
  gridSize: vec2i,  // (cols, rows)
  clipDoc: vec4f,   // (x0, y0, x1, y1) group bounds in doc space
}
@group(0) @binding(0) var pool: texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read> slots: array<i32>;
@group(0) @binding(2) var<uniform> p: GroupTileParams;

@vertex fn vertex(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
  var uv = vec2f(0.0);
  switch vid {
    case 0u: { uv = vec2f(0.0, 0.0); }
    case 1u: { uv = vec2f(1.0, 0.0); }
    case 2u: { uv = vec2f(0.0, 1.0); }
    case 3u: { uv = vec2f(1.0, 0.0); }
    case 4u: { uv = vec2f(1.0, 1.0); }
    default: { uv = vec2f(0.0, 1.0); }
  }
  let px = mix(p.bounds.xy, p.bounds.zw, uv);
  let ndc = vec2f(px.x / p.targetSize.x * 2.0 - 1.0, 1.0 - px.y / p.targetSize.y * 2.0);
  return vec4f(ndc, 0.0, 1.0);
}

fn sampleGroupTexel(gp: vec2i) -> vec4f {
  let tile = vec2i(floor(vec2f(gp) / 256.0));
  let at = tile - p.base;
  if (any(at < vec2i(0)) || any(at >= p.gridSize)) { return vec4f(0.0); }
  let slot = slots[at.y * p.gridSize.x + at.x];
  if (slot < 0) { return vec4f(0.0); }
  let local = gp - tile * 256;
  return textureLoad(pool, local, slot, 0);
}

@fragment fn fragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  var d = p.origin + pos.xy / p.vs;
  if (p.snap == 1u && p.vs > 1.0) { d = floor(d) + vec2f(0.5); }
  if (d.x < p.clipDoc.x || d.y < p.clipDoc.y || d.x > p.clipDoc.z || d.y > p.clipDoc.w) {
    return select(vec4f(0.0), vec4f(1.0), p.hwMode == 2u);
  }
  let f = d * p.step - vec2f(0.5);
  let a = vec2i(floor(f));
  let t = fract(f);
  let s = mix(
    mix(sampleGroupTexel(a), sampleGroupTexel(a + vec2i(1, 0)), t.x),
    mix(sampleGroupTexel(a + vec2i(0, 1)), sampleGroupTexel(a + vec2i(1, 1)), t.x),
    t.y
  ) * p.alpha;
  if (p.hwMode == 2u) {
    return vec4f(vec3f(1.0 - s.a) + s.rgb, 1.0);
  }
  return s;
}
`;

const HW_BLENDS: Record<'normal' | 'screen' | 'multiply', GPUBlendState> = {
  normal: {
    color: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
  },
  screen: {
    color: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src' },
    alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
  },
  multiply: {
    color: { operation: 'add', srcFactor: 'dst', dstFactor: 'zero' },
    alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
  },
};

/** How many tiles the pool may hold. */
export function groupTileCapacity(device: GPUDevice, format: GPUTextureFormat): number {
  const tileBytes = GROUP_TILE * GROUP_TILE * (format === 'rgba32float' ? 16 : 8);
  const budgetBytes = Math.min(512 * 1048576, Math.floor(memoryBudgetMb() * 1048576 * 0.25)) * gpuBudgetShare();
  return Math.max(16, Math.min(device.limits.maxTextureArrayLayers, Math.floor(budgetBytes / tileBytes)));
}

export class GroupTilePool {
  readonly capacity: number;
  private texture: GPUTexture | null = null;
  private allocated = 0;
  private entries = new Map<string, GroupTileEntry>();
  private byLayer = new Map<number, Set<GroupTileEntry>>();
  private freeSlots: number[] = [];
  private nextSlot = 0;
  private lruHead: GroupTileEntry | null = null;
  private lruTail: GroupTileEntry | null = null;
  private pinned = new Set<string>();
  /** Optional deferred texture retirement callback so textures are destroyed after queue.submit(). */
  retire: ((t: GPUTexture) => void) | null = null;
  private layout: GPUBindGroupLayout | null = null;
  private pipes: Record<'normal' | 'screen' | 'multiply', GPURenderPipeline> | null = null;

  constructor(private device: GPUDevice, private format: GPUTextureFormat) {
    this.capacity = groupTileCapacity(device, format);
  }

  get bytes(): number {
    const bpp = this.format === 'rgba32float' ? 16 : 8;
    return this.allocated * GROUP_TILE * GROUP_TILE * bpp;
  }

  private key(layerId: number, step: number, tx: number, ty: number): string {
    return `${layerId}:${step}:${tx}:${ty}`;
  }

  private lruAttach(e: GroupTileEntry): void {
    e.prev = this.lruTail;
    e.next = null;
    if (this.lruTail) this.lruTail.next = e; else this.lruHead = e;
    this.lruTail = e;
  }

  private lruTouch(e: GroupTileEntry): void {
    if (e === this.lruTail) return;
    if (e.prev) e.prev.next = e.next; else this.lruHead = e.next;
    if (e.next) e.next.prev = e.prev;
    e.prev = this.lruTail;
    e.next = null;
    if (this.lruTail) this.lruTail.next = e; else this.lruHead = e;
    this.lruTail = e;
  }

  private lruUnlink(e: GroupTileEntry): void {
    if (e.prev) e.prev.next = e.next; else this.lruHead = e.next;
    if (e.next) e.next.prev = e.prev; else this.lruTail = e.prev;
    e.prev = null;
    e.next = null;
  }

  private ensureCapacity(encoder: GPUCommandEncoder, want: number): void {
    const target = Math.min(this.capacity, Math.max(16, want));
    if (this.texture && target <= this.allocated) return;
    const nextAlloc = Math.min(this.capacity, Math.max(target, this.allocated * 2 || 32));
    const next = createTexture(this.device, {
      size: [GROUP_TILE, GROUP_TILE, nextAlloc],
      format: this.format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    if (this.texture) {
      // Copy on the caller's active encoder so prior storeTile() writes in the same
      // frame are preserved in order before swapping the backing texture.
      encoder.copyTextureToTexture({ texture: this.texture }, { texture: next }, [GROUP_TILE, GROUP_TILE, this.allocated]);
      const old = this.texture;
      if (this.retire) this.retire(old);
      else void this.device.queue.onSubmittedWorkDone().then(() => destroyTexture(old));
    }
    this.texture = next;
    this.allocated = nextAlloc;
  }

  private allocSlot(encoder: GPUCommandEncoder): number | null {
    if (this.freeSlots.length) return this.freeSlots.pop()!;
    if (this.nextSlot < this.allocated) return this.nextSlot++;
    if (this.allocated < this.capacity) {
      this.ensureCapacity(encoder, this.allocated + 32);
      if (this.nextSlot < this.allocated) return this.nextSlot++;
    }
    for (let cur = this.lruHead; cur; cur = cur.next) {
      if (this.pinned.has(cur.key)) continue;
      this.removeEntry(cur);
      return cur.slot;
    }
    return null;
  }

  private removeEntry(e: GroupTileEntry): void {
    this.lruUnlink(e);
    this.entries.delete(e.key);
    const set = this.byLayer.get(e.layerId);
    if (set) {
      set.delete(e);
      if (!set.size) this.byLayer.delete(e.layerId);
    }
  }

  unpinAll(): void {
    this.pinned.clear();
  }

  /** Number of slots currently available without evicting a pinned tile. */
  availableSlots(): number {
    let n = this.freeSlots.length + Math.max(0, this.capacity - this.nextSlot);
    for (let cur = this.lruHead; cur; cur = cur.next) {
      if (!this.pinned.has(cur.key)) n++;
    }
    return n;
  }

  /** Mark specific tiles of `layerId` at `step` dirty so draft/stand-in tiles are rebuilt next frame. */
  markDirty(layerId: number, step: number, tiles: readonly { tx: number; ty: number }[]): void {
    for (const t of tiles) {
      const e = this.entries.get(this.key(layerId, step, t.tx, t.ty));
      if (e) e.dirty = true;
    }
  }

  /** Return visible `(tx, ty)` tile coords for a group's bounds clipped to `visibleDoc`. */
  visibleTiles(bounds: Rect, visibleDoc: Rect, step: number): { tx0: number; ty0: number; tx1: number; ty1: number; tiles: { tx: number; ty: number }[] } | null {
    const vis = intersect(bounds, visibleDoc);
    if (!vis || vis.w <= 0 || vis.h <= 0) return null;
    const tx0 = Math.floor((vis.x * step) / GROUP_TILE);
    const ty0 = Math.floor((vis.y * step) / GROUP_TILE);
    const tx1 = Math.ceil(((vis.x + vis.w) * step) / GROUP_TILE);
    const ty1 = Math.ceil(((vis.y + vis.h) * step) / GROUP_TILE);
    const tiles: { tx: number; ty: number }[] = [];
    for (let ty = ty0; ty < ty1; ty++) {
      for (let tx = tx0; tx < tx1; tx++) {
        tiles.push({ tx, ty });
      }
    }
    return { tx0, ty0, tx1, ty1, tiles };
  }

  /** Pin visible tiles of this group for the current frame and return those missing or stale. */
  missingTiles(layerId: number, step: number, version: string, tiles: readonly { tx: number; ty: number }[]): { tx: number; ty: number }[] {
    const missing: { tx: number; ty: number }[] = [];
    for (const t of tiles) {
      const k = this.key(layerId, step, t.tx, t.ty);
      this.pinned.add(k);
      const e = this.entries.get(k);
      if (!e || e.dirty || e.version !== version) {
        missing.push(t);
      } else {
        this.lruTouch(e);
      }
    }
    return missing;
  }

  reserve(encoder: GPUCommandEncoder, additional: number): void {
    this.ensureCapacity(encoder, this.entries.size + additional);
  }

  storeTile(encoder: GPUCommandEncoder, layerId: number, step: number, version: string, tx: number, ty: number, src: GPUTexture, srcX: number, srcY: number): boolean {
    this.ensureCapacity(encoder, this.entries.size + 1);
    const k = this.key(layerId, step, tx, ty);
    let entry = this.entries.get(k);
    if (!entry) {
      const slot = this.allocSlot(encoder);
      if (slot === null) return false;
      entry = { key: k, layerId, step, tx, ty, slot, version, dirty: false, prev: null, next: null };
      this.entries.set(k, entry);
      this.lruAttach(entry);
      let set = this.byLayer.get(layerId);
      if (!set) this.byLayer.set(layerId, set = new Set());
      set.add(entry);
    } else {
      entry.version = version;
      entry.dirty = false;
      this.lruTouch(entry);
    }
    const cw = Math.min(GROUP_TILE, src.width - srcX);
    const ch = Math.min(GROUP_TILE, src.height - srcY);
    if (cw > 0 && ch > 0 && this.texture) {
      encoder.copyTextureToTexture(
        { texture: src, origin: [srcX, srcY, 0] },
        { texture: this.texture, origin: [0, 0, entry.slot] },
        [cw, ch, 1],
      );
    }
    return true;
  }

  /** Mark only tiles of `layerId` intersecting `docArea` dirty. */
  damageLayer(layerId: number, docArea: Rect | null): void {
    const set = this.byLayer.get(layerId);
    if (!set) return;
    for (const e of set) {
      if (!docArea) { e.dirty = true; continue; }
      const tileDoc = rect((e.tx * GROUP_TILE) / e.step, (e.ty * GROUP_TILE) / e.step, GROUP_TILE / e.step, GROUP_TILE / e.step);
      if (intersect(tileDoc, docArea)) e.dirty = true;
    }
  }

  /** Drop all tiles for layers no longer in the scene. */
  prune(hasLayer: (id: number) => boolean): void {
    for (const [id, set] of this.byLayer) {
      if (hasLayer(id)) continue;
      for (const e of [...set]) {
        this.freeSlots.push(e.slot);
        this.removeEntry(e);
      }
    }
  }

  /** Present the cached tiles of a group directly onto `target` in ONE HW-blended render pass. */
  presentGroup(
    encoder: GPUCommandEncoder,
    arena: Arena,
    target: GPUTexture,
    layerId: number,
    step: number,
    bounds: Rect,
    tx0: number,
    ty0: number,
    tx1: number,
    ty1: number,
    alpha: number,
    hwMode: 0 | 1 | 2,
    snap: boolean,
    grid: { x: number; y: number; scale: number; w: number; h: number; dirty: Rect | null },
    scissor: (p: GPURenderPassEncoder) => void,
  ): boolean {
    if (!this.texture) return false;
    const margin = 2;
    const x0 = Math.floor((bounds.x - grid.x) * grid.scale) - margin;
    const y0 = Math.floor((bounds.y - grid.y) * grid.scale) - margin;
    const x1 = Math.ceil((bounds.x + bounds.w - grid.x) * grid.scale) + margin;
    const y1 = Math.ceil((bounds.y + bounds.h - grid.y) * grid.scale) + margin;
    const clip = grid.dirty ?? rect(0, 0, grid.w, grid.h);
    const cx0 = Math.max(clip.x, x0);
    const cy0 = Math.max(clip.y, y0);
    const cx1 = Math.min(clip.x + clip.w, x1);
    const cy1 = Math.min(clip.y + clip.h, y1);
    if (cx1 <= cx0 || cy1 <= cy0) return true;

    if (!this.pipes) {
      const layout = this.device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array', sampleType: 'unfilterable-float' } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        ],
      });
      const pl = this.device.createPipelineLayout({ bindGroupLayouts: [layout] });
      const mod = this.device.createShaderModule({ code: PRESENT_GROUP_WGSL });
      const mk = (m: 'normal' | 'screen' | 'multiply') => this.device.createRenderPipeline({
        layout: pl,
        vertex: { module: mod, entryPoint: 'vertex' },
        fragment: { module: mod, entryPoint: 'fragment', targets: [{ format: target.format, blend: HW_BLENDS[m] }] },
      });
      this.layout = layout;
      this.pipes = { normal: mk('normal'), screen: mk('screen'), multiply: mk('multiply') };
    }

    const cols = Math.max(1, tx1 - tx0);
    const rows = Math.max(1, ty1 - ty0);
    const slots = new Int32Array(cols * rows);
    for (let ly = 0; ly < rows; ly++) {
      for (let lx = 0; lx < cols; lx++) {
        const e = this.entries.get(this.key(layerId, step, tx0 + lx, ty0 + ly));
        if (!e || e.dirty) return false;
        this.lruTouch(e);
        slots[ly * cols + lx] = e.slot;
      }
    }

    const buf = new ArrayBuffer(96);
    const f = new Float32Array(buf), i = new Int32Array(buf), u = new Uint32Array(buf);
    f[0] = cx0; f[1] = cy0; f[2] = cx1; f[3] = cy1;
    f[4] = grid.x; f[5] = grid.y; f[6] = grid.scale; f[7] = alpha;
    f[8] = step; u[9] = hwMode; u[10] = snap ? 1 : 0; u[11] = 0;
    f[12] = target.width; f[13] = target.height;
    i[14] = tx0; i[15] = ty0;
    i[16] = cols; i[17] = rows;
    // padding 2 u32s before vec4f clipDoc (16-byte aligned at byte 80 = float index 20)
    f[20] = bounds.x; f[21] = bounds.y; f[22] = bounds.x + bounds.w; f[23] = bounds.y + bounds.h;

    const bg = this.device.createBindGroup({
      layout: this.layout!,
      entries: [
        { binding: 0, resource: this.texture.createView({ dimension: '2d-array' }) },
        { binding: 1, resource: arena.alloc(slots) },
        { binding: 2, resource: arena.alloc(new Uint8Array(buf)) },
      ],
    });
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: viewOf(target), loadOp: 'load', storeOp: 'store' }],
    });
    scissor(pass);
    pass.setPipeline(hwMode === 1 ? this.pipes.screen : hwMode === 2 ? this.pipes.multiply : this.pipes.normal);
    pass.setBindGroup(0, bg);
    pass.draw(6);
    pass.end();
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.byLayer.clear();
    this.freeSlots = [];
    this.nextSlot = 0;
    this.lruHead = null;
    this.lruTail = null;
    this.pinned.clear();
  }

  destroy(): void {
    this.clear();
    destroyTexture(this.texture);
    this.texture = null;
    this.allocated = 0;
    this.layout = null;
    this.pipes = null;
  }
}
