import { intersect, type Rect } from '../core/rect';
import type { Layer } from '../core/types';
import { viewOf } from './arena';
import type { DisplayStep } from './displayList';
import { createTexture, destroyTexture } from './resources';
import { canFoldOver } from './sections';

/**
 * N3: Sections of the layer stack (replaces item 1.7).
 *
 * Cuts large top-level stacks (>= 128 display steps) into ~64-step sections.
 * For each section & view tile, caches either:
 *  - 'affine': (A, B) where result = A + B * below (Normal, and over opaque
 *    backdrops Multiply/Screen) — changes below do not invalidate this section.
 *  - 'snapshot': cumulative picture up to the end of the section (any other
 *    blend mode, adjustment, or over transparent).
 *
 * Cached by the fingerprint of ONLY the layers in the section that reach that
 * tile (using N2's content fingerprints), with O(1) LRU eviction.
 */

export const SECTION_TARGET_SIZE = 64;

export interface StackSection {
  index: number;
  start: number;
  end: number; // exclusive
  kind: 'affine' | 'snapshot';
  steps: readonly DisplayStep[];
}

/**
 * Partition a flat DisplayStep[] into ~64-step sections.
 * DisplayStep already bundles clipped children with their base, so a section
 * border never splits a clipping pair.
 */
export function partitionSections(
  steps: readonly DisplayStep[],
  opaqueBackdrop: boolean,
  targetSize = SECTION_TARGET_SIZE,
): StackSection[] {
  const out: StackSection[] = [];
  for (let start = 0, idx = 0; start < steps.length; start += targetSize, idx++) {
    const end = Math.min(steps.length, start + targetSize);
    const slice = steps.slice(start, end);
    let affine = true;
    for (const s of slice) {
      // Only plain leaves can safely use A + B * below without risking multiply/screen
      // layer effects, clipped adjustment children, or isolated group blends reading clear().
      if (s.kind !== 'plain') {
        affine = false;
        break;
      }
      const mode = canFoldOver(s.layer, opaqueBackdrop);
      // Over transparency, only Normal (mode === 0) can use A + B * below.
      if (mode < 0 || (!opaqueBackdrop && mode !== 0)) {
        affine = false;
        break;
      }
    }
    out.push({ index: idx, start, end, kind: affine ? 'affine' : 'snapshot', steps: slice });
  }
  return out;
}

/**
 * Fingerprint of a section restricted to ONLY the layers whose bounds intersect
 * `tileDoc`. Changes to layers outside this tile keep the exact same fingerprint.
 */
export function sectionTileFingerprint(
  section: StackSection,
  tileDoc: Rect,
  boundsOf: (id: number) => Rect | null,
  fingerprintOf: (id: number) => string,
  prevSectionFp = '',
): string {
  let h1 = 0x811c9dc5, h2 = 0x050c5d1f;
  const mix = (v: number) => {
    const x = v >>> 0;
    h1 = Math.imul(h1 ^ x, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((x >>> 16) | (x << 16)), 0x01000193) >>> 0;
  };
  const mixStr = (s: string) => {
    mix(s.length);
    for (let i = 0; i < s.length; i++) mix(s.charCodeAt(i));
  };
  mix(section.kind === 'affine' ? 1 : 2);
  if (section.kind === 'snapshot') mixStr(prevSectionFp);
  const hashLayer = (l: Layer) => {
    mix(l.id);
    mixStr(fingerprintOf(l.id));
    mix(Math.round(l.x * 100) | 0);
    mix(Math.round(l.y * 100) | 0);
    mix(Math.round(l.opacity * 10000) | 0);
    mixStr(l.blend);
  };
  for (const s of section.steps) {
    const base = s.kind === 'clipped' ? s.base : s.layer;
    const b = boundsOf(base.id);
    if (b && !intersect(b, tileDoc)) continue;
    hashLayer(base);
    if (s.kind === 'clipped') {
      mix(s.clipped.length);
      for (const c of s.clipped) if (c.visible && c.opacity > 0) hashLayer(c);
    }
  }
  return `${h1.toString(36)}:${h2.toString(36)}`;
}

const APPLY_AFFINE_WGSL = `
@group(0) @binding(0) var texA: texture_2d<f32>;
@group(0) @binding(1) var texB: texture_2d<f32>;
@group(0) @binding(2) var belowTex: texture_2d<f32>;
@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let ip = vec2i(pos.xy);
  let A = textureLoad(texA, ip, 0);
  let B = textureLoad(texB, ip, 0);
  let below = textureLoad(belowTex, ip, 0);
  return A + B * below;
}
`;

export interface CachedSectionEntry {
  key: string;
  kind: 'affine' | 'snapshot';
  texA: GPUTexture;
  texB: GPUTexture | null;
  bytes: number;
  prev: CachedSectionEntry | null;
  next: CachedSectionEntry | null;
}

/**
 * Bounded LRU pool for N3 per-tile section textures (128 MB cap).
 */
export class StackSectionPool {
  private entries = new Map<string, CachedSectionEntry>();
  private lruHead: CachedSectionEntry | null = null;
  private lruTail: CachedSectionEntry | null = null;
  bytes = 0;
  private readonly budgetBytes = 128 * 1048576;
  private applyPipe: GPURenderPipeline | null = null;
  /** Deferred texture retirement while a command encoder is recording (never destroy a texture still referenced by unsubmitted commands). */
  retire: ((texture: GPUTexture) => void) | null = null;
  private drop(t: GPUTexture | null): void { if (!t) return; if (this.retire) this.retire(t); else destroyTexture(t); }

  constructor(private device: GPUDevice, private format: GPUTextureFormat) {}

  private lruAttach(e: CachedSectionEntry): void {
    e.prev = this.lruTail; e.next = null;
    if (this.lruTail) this.lruTail.next = e; else this.lruHead = e;
    this.lruTail = e;
  }
  private lruTouch(e: CachedSectionEntry): void {
    if (e === this.lruTail) return;
    if (e.prev) e.prev.next = e.next; else this.lruHead = e.next;
    if (e.next) e.next.prev = e.prev;
    e.prev = this.lruTail; e.next = null;
    if (this.lruTail) this.lruTail.next = e; else this.lruHead = e;
    this.lruTail = e;
  }
  private lruUnlink(e: CachedSectionEntry): void {
    if (e.prev) e.prev.next = e.next; else this.lruHead = e.next;
    if (e.next) e.next.prev = e.prev; else this.lruTail = e.prev;
    e.prev = null; e.next = null;
  }

  get(key: string): CachedSectionEntry | undefined {
    const e = this.entries.get(key);
    if (e) this.lruTouch(e);
    return e;
  }

  put(key: string, kind: 'affine' | 'snapshot', texA: GPUTexture, texB: GPUTexture | null): CachedSectionEntry | null {
    const old = this.entries.get(key);
    if (old) {
      this.lruUnlink(old);
      this.entries.delete(key);
      this.drop(old.texA);
      this.drop(old.texB);
      this.bytes -= old.bytes;
    }
    const bpp = this.format === 'rgba32float' ? 16 : 8;
    const bytes = texA.width * texA.height * bpp * (texB ? 2 : 1);
    if (bytes > this.budgetBytes / 4) return null;
    while (this.bytes + bytes > this.budgetBytes && this.lruHead) {
      const victim = this.lruHead;
      this.lruUnlink(victim);
      this.entries.delete(victim.key);
      this.drop(victim.texA);
      this.drop(victim.texB);
      this.bytes -= victim.bytes;
    }
    const entry: CachedSectionEntry = { key, kind, texA, texB, bytes, prev: null, next: null };
    this.entries.set(key, entry);
    this.lruAttach(entry);
    this.bytes += bytes;
    return entry;
  }

  allocTexture(w: number, h: number): GPUTexture {
    return createTexture(this.device, {
      size: [w, h],
      format: this.format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
    });
  }

  /** Compute `out = A + B * below` in one GPU render pass. */
  applyAffine(encoder: GPUCommandEncoder, texA: GPUTexture, texB: GPUTexture, below: GPUTexture, out: GPUTexture): void {
    if (!this.applyPipe) {
      const mod = this.device.createShaderModule({ code: APPLY_AFFINE_WGSL });
      this.applyPipe = this.device.createRenderPipeline({
        layout: 'auto',
        vertex: { module: mod, entryPoint: 'vertex' },
        fragment: { module: mod, entryPoint: 'fragment', targets: [{ format: this.format }] },
      });
    }
    const bg = this.device.createBindGroup({
      layout: this.applyPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: viewOf(texA) },
        { binding: 1, resource: viewOf(texB) },
        { binding: 2, resource: viewOf(below) },
      ],
    });
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: viewOf(out), loadOp: 'clear', storeOp: 'store' }] });
    pass.setPipeline(this.applyPipe);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  /** Evict oldest cached sections to free at least `needBytes`. Returns bytes freed. */
  evict(needBytes: number): number {
    let freed = 0;
    while (freed < needBytes && this.lruHead) {
      const victim = this.lruHead;
      this.lruUnlink(victim);
      this.entries.delete(victim.key);
      this.drop(victim.texA);
      this.drop(victim.texB);
      this.bytes -= victim.bytes;
      freed += victim.bytes;
    }
    return freed;
  }

  clear(): void {
    for (const e of this.entries.values()) {
      destroyTexture(e.texA);
      destroyTexture(e.texB);
    }
    this.entries.clear();
    this.lruHead = null;
    this.lruTail = null;
    this.bytes = 0;
  }

  destroy(): void {
    this.clear();
    this.applyPipe = null;
  }
}
